import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { holes } from "../test/fixtures.js";

const BASE = process.env.YTDUAL_WORKER ?? "http://127.0.0.1:8787";
const TARGET = process.env.YTDUAL_TARGET ?? "Korean";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE_DIR = join(ROOT, ".local/youtube-transcripts");
const OUT_DIR = join(ROOT, ".local/bench");

const FIXTURES = [
  { id: "M7lc1UVf-VE", kind: "수동", lang: "en" },
  { id: "gIwvFMiJNVU", kind: "수동", lang: "es" },
  { id: "R2vXbFp5C9o", kind: "자동", lang: "en" },
  { id: "D8A2q3awnsU", kind: "자동", lang: "ja" },
];

const CELLS = [
  { id: "A", mode: "fast", n: 8, label: "fast N=8" },
  { id: "B", mode: "full", n: 8, label: "full N=8" },
  { id: "C", mode: "full", n: 12, label: "full N=12" },
];

const CTX_N = 8;          // content.js 와 동일
const MAX_LINE_CHARS = 85; // 워커 index.js:327 과 같은 값. 넘으면 enforceShortLines 발동(W4 위반)
const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const onlyCells = (process.argv.find((a) => a.startsWith("--cells="))?.slice(8) ?? "")
  .split(",").filter(Boolean);
const ACTIVE = onlyCells.length ? CELLS.filter((c) => onlyCells.includes(c.id)) : CELLS;

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const pad = (s, n) => String(s ?? "").padEnd(n);
const padL = (s, n) => String(s ?? "").padStart(n);

async function loadFixture(f) {
  const dir = join(FIXTURE_DIR, f.id);
  const transcript = JSON.parse(await readFile(join(dir, "transcript.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  return {
    ...f,
    segments: transcript.segments,
    title: manifest.source.title,
    subtitleKind: manifest.capture.subtitleKind,
  };
}

function buildBody(fx, i0, cell) {
  const segments = fx.segments.slice(i0, i0 + cell.n);
  return {
    videoId: `bench-${runId}-${cell.id}-${fx.id}-${i0}`,   // 캐시 확실히 미스
    lang: fx.lang,
    target: TARGET,
    segments,
    ctxBefore: fx.segments.slice(Math.max(0, i0 - CTX_N), i0).map((s) => s.text),
    ctxAfter: fx.segments.slice(i0 + cell.n, i0 + cell.n + CTX_N).map((s) => s.text),
    mode: cell.mode,
  };
}

async function post(body, timeoutMs = 180_000) {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE}/api/subtitle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, status: 0, json: { error: e.message }, ms: Math.round(performance.now() - t0) };
  }
}

function measure(cell, segments, json) {
  const u = json.usage;
  const rec = {
    ms: null,
    outTokens: u?.completion_tokens ?? null,
    promptTokens: u?.prompt_tokens ?? null,
    reasoning: u?.completion_tokens_details?.reasoning_tokens ?? null,
    degraded: json.degraded === true,
    cached: json.cached === true,
    violations: [],
  };

  if (cell.mode === "fast") {
    const t = json.t;
    if (!Array.isArray(t)) rec.violations.push("t 가 배열이 아님");
    else {
      if (t.length !== segments.length) rec.violations.push(`I18 길이 ${t.length}/${segments.length}`);
      rec.emptyTrans = t.filter((x) => !String(x).trim()).length;
      rec.samples = segments.slice(0, 2).map((s, i) => ({ orig: s.text, trans: t[i] ?? "" }));
    }
    if (json.lines !== undefined) rec.violations.push("fast 인데 lines 가 왔다");
  } else {
    const lines = json.lines;
    if (!Array.isArray(lines) || !lines.length) rec.violations.push("lines 가 비었음");
    else {
      const gap = holes(segments, lines);
      rec.lineCount = lines.length;
      rec.holes = gap.length;
      rec.holeSec = +gap.reduce((n, [a, b]) => n + (b - a), 0).toFixed(2);
      rec.maxOrig = Math.max(...lines.map((l) => String(l.orig ?? "").length));
      if (rec.maxOrig > MAX_LINE_CHARS) rec.violations.push(`W4 최장 ${rec.maxOrig}자`);

      const empty = lines.map((l, i) => ({ l, i })).filter(({ l }) => !String(l.trans ?? "").trim());
      rec.emptyTrans = empty.length;
      rec.emptyTail = empty.filter(({ i }) =>
        i > 0 && String(lines[i - 1].trans ?? "").trim() &&
        Math.abs(Number(lines[i - 1].end) - Number(lines[i].start)) < 1e-6).length;
      rec.emptySolo = rec.emptyTrans - rec.emptyTail;

      rec.lines = lines.map((l) => ({ o: l.orig, t: l.trans, s: l.start, e: l.end }));
      const mid = Math.max(0, (lines.length >> 1) - 1);
      rec.samples = lines.slice(mid, mid + 2).map((l) => ({ orig: l.orig, trans: l.trans }));
    }
    if (json.t !== undefined) rec.violations.push("full 인데 t 가 왔다");
  }
  return rec;
}

async function main() {
  console.log(`# fast/full 번역 벤치마크  run=${runId}`);
  console.log(`  worker=${BASE}  target=${TARGET}\n`);

  const fixtures = [];
  for (const f of FIXTURES) {
    try { fixtures.push(await loadFixture(f)); }
    catch (e) { console.error(`✗ fixture ${f.id} 없음: ${e.message}`); process.exit(1); }
  }
  console.log("fixture:");
  for (const f of fixtures) {
    console.log(`  ${pad(f.id, 13)} ${f.kind} ${pad(f.lang, 3)} ${padL(f.segments.length, 4)}조각  ${f.title.slice(0, 42)}`);
  }

  process.stdout.write("\n카나리아(fast N=2) … ");
  const canary = await post({
    videoId: `bench-${runId}-canary`, lang: "en", target: TARGET,
    segments: fixtures[0].segments.slice(0, 2), mode: "fast",
  }, 120_000);
  if (!canary.ok || !Array.isArray(canary.json.t)) {
    console.log("실패");
    console.error(`  status=${canary.status} ${JSON.stringify(canary.json).slice(0, 300)}`);
    console.error("  → 워커(:8787) 와 CLIProxyAPI(:8317) 상태를 확인하세요. 중단합니다.");
    process.exit(1);
  }
  console.log(`ok ${canary.ms}ms`);

  const results = [];
  const total = fixtures.length * 3 * ACTIVE.length;
  let done = 0;

  for (const fx of fixtures) {
    const maxN = Math.max(...CELLS.map((c) => c.n));
    const last = Math.max(0, fx.segments.length - maxN);
    const positions = [...new Set([0, Math.max(0, (fx.segments.length >> 1) - (maxN >> 1)), last])];

    for (const i0 of positions) {
      for (const cell of ACTIVE) {
        const body = buildBody(fx, i0, cell);
        const { ok, status, json, ms } = await post(body);
        done++;

        if (json.cached === true) {
          console.error(`\n✗ 캐시 히트 발생 (${cell.id} ${fx.id} @${i0}). 수치가 무의미해집니다. 중단.`);
          process.exit(1);
        }

        const rec = ok
          ? { ...measure(cell, body.segments, json), ms }
          : { ms, error: `${status} ${String(json.error).slice(0, 120)}`, violations: [] };

        results.push({ fixture: fx.id, kind: fx.kind, lang: fx.lang, i0, cell: cell.id, mode: cell.mode, n: cell.n, ...rec });

        const mark = rec.error ? "✗" : rec.violations.length ? "!" : "·";
        process.stdout.write(
          `\r[${padL(done, 2)}/${total}] ${mark} ${pad(fx.id, 13)} @${padL(i0, 4)} ${pad(cell.label, 10)} ${padL(ms, 6)}ms` +
          (rec.error ? ` ${rec.error}` : "") + "   ",
        );
        if (rec.error || rec.violations.length) process.stdout.write("\n");
      }
    }
  }
  console.log("\n");

  const clean = (rows) => rows.filter((r) => !r.error && !r.degraded);

  console.log("① 등급 효과 — 같은 입력(N=8)에 mode 만 다르게");
  console.log(`  ${pad("종류", 6)} ${pad("셀", 11)} ${padL("n", 3)} ${padL("중앙ms", 8)} ${padL("최소", 7)} ${padL("최대", 7)} ${padL("out토큰", 8)} ${padL("reason", 7)} ${padL("degr", 5)}`);
  for (const kind of ["수동", "자동"]) {
    for (const cell of ACTIVE.filter((c) => c.n === 8)) {
      const rows = results.filter((r) => r.kind === kind && r.cell === cell.id);
      const c = clean(rows);
      console.log(`  ${pad(kind, 6)} ${pad(cell.label, 11)} ${padL(c.length, 3)} ${padL(median(c.map((r) => r.ms)) ?? "-", 8)} ${padL(Math.min(...c.map((r) => r.ms)) || "-", 7)} ${padL(Math.max(...c.map((r) => r.ms)) || "-", 7)} ${padL(median(c.map((r) => r.outTokens).filter((x) => x != null)) ?? "-", 8)} ${padL(median(c.map((r) => r.reasoning).filter((x) => x != null)) ?? "-", 7)} ${padL(rows.filter((r) => r.degraded).length, 5)}`);
    }
  }

  console.log("\n② 크기 효과 — full N=8 vs N=12");
  console.log(`  ${pad("종류", 6)} ${pad("셀", 11)} ${padL("n", 3)} ${padL("중앙ms", 8)} ${padL("out토큰", 8)} ${padL("reason", 7)}`);
  for (const kind of ["수동", "자동"]) {
    for (const cell of ACTIVE.filter((c) => c.mode === "full")) {
      const c = clean(results.filter((r) => r.kind === kind && r.cell === cell.id));
      console.log(`  ${pad(kind, 6)} ${pad(cell.label, 11)} ${padL(c.length, 3)} ${padL(median(c.map((r) => r.ms)) ?? "-", 8)} ${padL(median(c.map((r) => r.outTokens).filter((x) => x != null)) ?? "-", 8)} ${padL(median(c.map((r) => r.reasoning).filter((x) => x != null)) ?? "-", 7)}`);
    }
  }

  console.log("\n③ full 조각 커버리지 — 반환 줄이 입력 구간을 덮는가 (mergeTranslated I5 의 전제)");
  console.log(`  ${pad("fixture", 13)} ${pad("셀", 11)} ${padL("요청", 5)} ${padL("구멍발생", 9)} ${padL("구멍초", 8)} ${padL("최장줄", 7)} ${padL("줄수중앙", 9)}`);
  for (const fx of fixtures) {
    for (const cell of ACTIVE.filter((c) => c.mode === "full")) {
      const rows = results.filter((r) => r.fixture === fx.id && r.cell === cell.id && !r.error);
      if (!rows.length) continue;
      console.log(`  ${pad(fx.id, 13)} ${pad(cell.label, 11)} ${padL(rows.length, 5)} ${padL(rows.filter((r) => r.holes > 0).length, 9)} ${padL(rows.reduce((n, r) => n + (r.holeSec || 0), 0).toFixed(2), 8)} ${padL(Math.max(...rows.map((r) => r.maxOrig || 0)), 7)} ${padL(median(rows.map((r) => r.lineCount).filter((x) => x != null)) ?? "-", 9)}`);
    }
  }

  const fastRows = results.filter((r) => r.mode === "fast" && !r.error);
  console.log(`\n  fast 길이 계약(I18) 위반 ${fastRows.filter((r) => r.violations.some((v) => v.startsWith("I18"))).length}/${fastRows.length},  빈 번역 총 ${fastRows.reduce((n, r) => n + (r.emptyTrans || 0), 0)}개`);

  console.log("\n③-2 full 빈 번역 — mergeTranslated 가 tier:\"full\" 로 찍으면 I21 때문에 영영 안 채워진다");
  console.log(`  ${pad("셀", 11)} ${padL("요청", 5)} ${padL("빈줄있는요청", 13)} ${padL("빈줄", 6)} ${padL("전체줄", 7)} ${padL("비율", 7)} ${padL("꼬리유실", 9)} ${padL("단독", 5)}`);
  for (const cell of ACTIVE.filter((c) => c.mode === "full")) {
    const rows = results.filter((r) => r.cell === cell.id && !r.error && r.lineCount);
    if (!rows.length) continue;
    const empty = rows.reduce((n, r) => n + (r.emptyTrans || 0), 0);
    const totalLines = rows.reduce((n, r) => n + r.lineCount, 0);
    console.log(`  ${pad(cell.label, 11)} ${padL(rows.length, 5)} ${padL(rows.filter((r) => r.emptyTrans > 0).length, 13)} ${padL(empty, 6)} ${padL(totalLines, 7)} ${padL((100 * empty / totalLines).toFixed(1) + "%", 7)} ${padL(rows.reduce((n, r) => n + (r.emptyTail || 0), 0), 9)} ${padL(rows.reduce((n, r) => n + (r.emptySolo || 0), 0), 5)}`);
  }
  const badLines = results.filter((r) => r.lines)
    .flatMap((r) => r.lines.map((l, i) => ({ r, l, prev: r.lines[i - 1] })))
    .filter(({ l }) => !String(l.t ?? "").trim());
  if (badLines.length) {
    console.log("\n  빈 번역 줄 실례 (최대 6개):");
    for (const { r, l, prev } of badLines.slice(0, 6)) {
      console.log(`    ${r.fixture} ${r.cell}@${r.i0}  원문: ${String(l.o).slice(0, 72)}`);
      if (prev) console.log(`      직전줄 번역: ${String(prev.t ?? "").slice(0, 60) || "(비어있음)"}`);
    }
  }

  console.log("\n④ 샘플 — 자동 자막에서 fast 조각 번역이 뜻이 통하는가");
  for (const fx of fixtures) {
    console.log(`\n  ── ${fx.id} (${fx.kind} ${fx.lang}) ──`);
    for (const cell of ACTIVE) {
      const row = results.find((r) => r.fixture === fx.id && r.cell === cell.id && r.samples?.length);
      if (!row) continue;
      console.log(`  [${cell.label}]`);
      for (const s of row.samples) {
        console.log(`    원문: ${s.orig}`);
        console.log(`    번역: ${s.trans}`);
      }
    }
  }

  await mkdir(OUT_DIR, { recursive: true });
  const outPath = join(OUT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(outPath, JSON.stringify({ runId, base: BASE, target: TARGET, cells: ACTIVE, results }, null, 2));
  console.log(`\n원시 기록 → ${outPath}`);

  const errs = results.filter((r) => r.error);
  if (errs.length) console.log(`\n⚠ 실패 ${errs.length}/${results.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
