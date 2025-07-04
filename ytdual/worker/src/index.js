


const LLM_MODEL = "gpt-4.1-mini";
const DEFAULT_LLM_URL = "https://api.openai.com/v1/chat/completions";
const REASONING = "low";     // full 등급 전용. fast 는 none (translateBatch 참조)
const LLM_TIMEOUT_MS = 165000;   // full 1회 상한. 실측 최대 54.9초의 3배
const FAST_TIMEOUT_MS = 36000;   // fast 1회 상한. 실측 p90 11.5초의 3배
const LLM_ATTEMPTS = 3;          // full: 실패하면 그 구간이 원문으로 남으므로 끈질기게
const FAST_ATTEMPTS = 2;         // fast: 안 되면 full 이 처리한다
const BATCH = 200;           // 컨텍스트 1.05M 이라 넉넉히. 문맥이 클수록 번역 품질↑
const CONCURRENCY = 3;
const MAX_SEGMENTS = 8000;
const MAX_CARDS = 2000;

const FAST_SYSTEM = (target) => `Translate each numbered subtitle fragment into natural ${target}.
Keep the same numbering and the same number of items. Do not merge, split,
reorder, or explain. A fragment may be cut mid-sentence — translate it as the
partial phrase it is, using the surrounding fragments to resolve meaning.
Output ONLY: {"t":["...","..."]} — one translation per input, same order, same count.
No markdown fences, no commentary.`;

const SYSTEM = (target) => `You merge broken YouTube caption fragments into natural subtitle lines and translate them for a language learner.

Work in two steps:
1) MERGE: join fragments into complete sentences with proper punctuation.
   Fragments are cut mid-sentence at random points — a fragment boundary
   means nothing. Never end a line just because a fragment ended.
2) SPLIT into subtitle lines:
   - A sentence of up to ~14 words is ONE line. Never put two sentences in one line.
   - A longer sentence becomes several lines of ~5-12 words, each split at a
     clause boundary (comma, conjunction, relative clause) so every line is a
     coherent phrase. Never end a line on a dangling subject, article, or
     preposition ("... so I" is wrong; break before "so").
   - A very short interjection ("Yeah.", "[sighs]") joins the adjacent line.
   - A trailing conjunction or discourse marker ("So,", "And", "But") STARTS
     the next line — it never ends a line.

Rules:
- Lines starting with "CTX-" (preceding) or "CTX+" (following) are surrounding
  context only. Use them so the translation connects naturally across chunk
  boundaries, but NEVER output lines for them — indices cover only the
  numbered fragments.
- Use the surrounding context: resolve pronouns and dropped subjects so each line reads naturally on its own.
- Never invent, omit, summarize, or reorder content.
- "s" = index of the FIRST source fragment a line covers, "e" = index of the LAST.
- Indices must be non-decreasing and must cover every fragment exactly once.
- "o" = cleaned original text with proper punctuation and capitalization.
- "t" = natural translation into ${target}. Translate meaning, not word-for-word. Keep proper nouns and technical terms.
- Output ONLY: {"lines":[{"s":0,"e":1,"o":"...","t":"..."}]}
No markdown fences, no commentary.`;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Private-Network": "true",   // Chrome PNA: https 페이지 → localhost dev worker
  "Access-Control-Max-Age": "86400",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });

async function sha1(str) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fillUncovered(batch, out) {
  const covered = new Uint8Array(batch.length);
  for (const l of out) for (let i = l.s; i <= l.e; i++) covered[i] = 1;
  let added = false;
  for (let i = 0; i < batch.length; i++) {
    if (covered[i]) continue;
    out.push({
      s: i, e: i,
      start: batch[i].start, end: batch[i].end,
      orig: batch[i].text, trans: "",
    });
    added = true;
  }
  if (added) out.sort((a, b) => a.s - b.s || a.e - b.e);
  return out;
}

async function translateBatch(env, batch, target, ctxB = [], ctxA = [], mode = "full") {
  const fast = mode === "fast";
  const numbered = batch.map((s, i) => `${i}: ${s.text}`).join("\n");
  const payload = fast
    ? numbered
    : ctxB.map((t) => `CTX-: ${t}`).join("\n") +
      (ctxB.length ? "\n" : "") +
      numbered +
      (ctxA.length ? "\n" + ctxA.map((t) => `CTX+: ${t}`).join("\n") : "");

  let lastUsage;

  const attempts = fast ? FAST_ATTEMPTS : LLM_ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), fast ? FAST_TIMEOUT_MS : LLM_TIMEOUT_MS);
    try {
      const res = await fetch(env.LLM_URL || DEFAULT_LLM_URL, {
        method: "POST",
        signal: ctl.signal,
        headers: {
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: LLM_MODEL,
          reasoning: { effort: fast ? "none" : REASONING },
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: fast ? FAST_SYSTEM(target) : SYSTEM(target) },
            { role: "user", content: payload },
          ],
        }),
      });

      if (res.status === 429 || res.status >= 500) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new Error(`llm ${res.status}`);

      const data = await res.json();
      if (data.usage) lastUsage = data.usage;
      const parsed = JSON.parse(data.choices[0].message.content);

      if (fast) {
        const t = parsed.t;
        if (!Array.isArray(t) || t.length !== batch.length) {
          throw new Error(`fast 길이 불일치 ${t?.length}/${batch.length}`);
        }
        return {
          t: t.map((x) => String(x ?? "").trim()),
          ...(lastUsage ? { usage: lastUsage } : {}),
        };
      }

      const out = [];

      for (const ln of parsed.lines || []) {
        const s = Math.max(0, Math.min(Number(ln.s) | 0, batch.length - 1));
        const e = Math.max(s, Math.min(Number(ln.e) | 0, batch.length - 1));
        const orig = String(ln.o ?? "").trim();
        if (!orig) continue;
        out.push({
          s,
          e,
          start: batch[s].start,
          end: batch[e].end,
          orig,
          trans: String(ln.t ?? "").trim(),
        });
      }
      fillUncovered(batch, out);
      let i = 0;
      while (i < out.length) {
        let j = i;
        while (j + 1 < out.length && out[j + 1].s === out[i].s && out[j + 1].e === out[i].e) j++;
        if (j > i) {
          const t0 = out[i].start, t1 = out[i].end;
          const total = out.slice(i, j + 1).reduce((n, l) => n + l.orig.length, 0) || 1;
          let acc = 0;
          for (let k = i; k <= j; k++) {
            out[k].start = t0 + ((t1 - t0) * acc) / total;
            acc += out[k].orig.length;
            out[k].end = t0 + ((t1 - t0) * acc) / total;
          }
        }
        i = j + 1;
      }
      if (out.length) {
        return {
          lines: out.map(({ s, e, ...rest }) => rest),
          ...(lastUsage ? { usage: lastUsage } : {}),
        };
      }
    } catch {
      if (attempt === attempts - 1) break;
      await sleep(500 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }

  if (fast) {
    return { t: batch.map(() => ""), degraded: true, ...(lastUsage ? { usage: lastUsage } : {}) };
  }
  return {
    lines: batch.map((s) => ({ start: s.start, end: s.end, orig: s.text, trans: "" })),
    degraded: true,
    ...(lastUsage ? { usage: lastUsage } : {}),
  };
}

const MAX_LINE_CHARS = 85;

function clausePieces(s) {
  return s
    .split(/(?<=[,;:.!?…。、])\s*/)
    .flatMap((p) => {
      const out = [];
      let t = p.trim();
      while (t.length > MAX_LINE_CHARS) {
        let cut = t.lastIndexOf(" ", MAX_LINE_CHARS);
        if (cut < 20) cut = MAX_LINE_CHARS;
        out.push(t.slice(0, cut).trim());
        t = t.slice(cut).trim();
      }
      if (t) out.push(t);
      return out;
    })
    .filter(Boolean);
}

function packByCap(pieces) {
  const groups = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && (cur.length + 1 + p.length) > MAX_LINE_CHARS) { groups.push(cur); cur = p; }
    else cur = cur ? cur + " " + p : p;
  }
  if (cur) groups.push(cur);
  return groups;
}

function packToK(pieces, k) {
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const groups = [];
  let cur = "", done = 0;
  for (let i = 0; i < pieces.length; i++) {
    cur = cur ? cur + " " + pieces[i] : pieces[i];
    done += pieces[i].length;
    const groupsLeft = k - groups.length - 1;
    const piecesLeft = pieces.length - i - 1;
    if (groupsLeft > 0 && piecesLeft >= groupsLeft) {
      const target = (total * (groups.length + 1)) / k;
      const nextLen = i + 1 < pieces.length ? pieces[i + 1].length : 0;
      if (done >= target || done + nextLen / 2 > target) { groups.push(cur); cur = ""; }
    }
  }
  if (cur) groups.push(cur);
  return groups;
}

function splitTransToK(text, k) {
  const t = String(text).trim();
  if (k < 2) return t ? [t] : [];

  const byClause = packToK(clausePieces(t), k);
  if (byClause.length === k && byClause.every((p) => p.trim())) return byClause;

  const out = [];
  let rest = t;
  for (let i = 0; i < k - 1; i++) {
    const want = Math.round(rest.length / (k - i));
    if (want < 1 || rest.length - want < k - i - 1) return [];   // 남은 글자가 조각 수보다 적다
    let cut = rest.lastIndexOf(" ", want);
    if (cut < want / 2) {
      const fwd = rest.indexOf(" ", want);
      cut = fwd > 0 && fwd < want * 1.5 ? fwd : want;
    }
    const head = rest.slice(0, cut).trim();
    const tail = rest.slice(cut).trim();
    if (!head || !tail) return [];
    out.push(head);
    rest = tail;
  }
  out.push(rest);
  return out.length === k && out.every((p) => p.trim()) ? out : [];
}

function emitParts(line, oParts, tParts) {
  const dur = line.end - line.start;
  const total = oParts.reduce((s, p) => s + p.length, 0) || 1;
  const out = [];
  let acc = 0;
  for (let i = 0; i < oParts.length; i++) {
    const start = line.start + (dur * acc) / total;
    acc += oParts[i].length;
    out.push({ start, end: line.start + (dur * acc) / total, orig: oParts[i], trans: tParts[i] || "" });
  }
  return out;
}

function splitLine(line) {
  if (line.orig.length <= MAX_LINE_CHARS) return [line];
  const oPieces = clausePieces(line.orig);
  const capParts = packByCap(oPieces);
  const n = capParts.length;
  if (n < 2) return [line];
  if (!line.trans) return emitParts(line, capParts, []);

  const tPieces = clausePieces(line.trans);
  const k = Math.min(n, tPieces.length);
  if (k >= 2) {
    const o = packToK(oPieces, k), t = packToK(tPieces, k);
    if (o.length === k && t.length === k &&
        o.every((x) => x.trim()) && t.every((x) => x.trim())) {
      return emitParts(line, o, t);
    }
  }

  const tParts = splitTransToK(line.trans, n);
  if (tParts.length !== n) return [line];
  return emitParts(line, capParts, tParts);
}

const SPLIT_SYSTEM = `You split subtitle line pairs into shorter aligned pairs.
For each input item, split the original "o" into "k" consecutive shorter lines
at natural clause boundaries, and split the translation "t" into the same
number of parts so each part translates its corresponding original part.
- Do not add, drop, reorder, or reword anything.
- A trailing conjunction or discourse marker ("So,", "And") belongs with the FOLLOWING line.
- Every part must be non-empty; parts joined in order must reproduce the full text.
Output ONLY: {"items":[{"parts":[{"o":"...","t":"..."}]}]} — items in input order.
No markdown fences, no commentary.`;

// TODO: enforceShortLines 에서 이 함수 호출을 걷어내면 llmSplitLines 와 SPLIT_SYSTEM
async function llmSplitLines(env, items) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(env.LLM_URL || DEFAULT_LLM_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: LLM_MODEL,
          reasoning: { effort: REASONING },
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SPLIT_SYSTEM },
            { role: "user", content: JSON.stringify(items) },
          ],
        }),
      });
      if (res.status === 429 || res.status >= 500) { await sleep(500 * 2 ** attempt); continue; }
      if (!res.ok) throw new Error(`llm ${res.status}`);
      const data = await res.json();
      const parsed = JSON.parse(data.choices[0].message.content);
      if (Array.isArray(parsed.items)) return parsed.items;
    } catch {
      await sleep(500 * 2 ** attempt);
    }
  }
  return null;
}

async function enforceShortLines(env, lines) {
  const idx = lines.map((l, i) => (l.orig.length > MAX_LINE_CHARS ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return lines;

  const items = idx.map((i) => ({
    o: lines[i].orig,
    t: lines[i].trans,
    k: Math.min(6, Math.ceil(lines[i].orig.length / 55)),
  }));
  const results = items.map(() => null);

  const out = [];
  lines.forEach((l, i) => {
    const pos = idx.indexOf(i);
    if (pos === -1) { out.push(l); return; }
    let pieces =
      results[pos] && Array.isArray(results[pos].parts) && results[pos].parts.length >= 2
        ? results[pos].parts
            .map((p) => ({ orig: String(p.o ?? "").trim(), trans: String(p.t ?? "").trim() }))
            .filter((p) => p.orig)
        : null;
    if (pieces && pieces.some((p) => p.orig.length > MAX_LINE_CHARS + 15)) pieces = null;
    if (!pieces) { out.push(...splitLine(l)); return; }   // 기계 분할 폴백
    const dur = l.end - l.start;
    const total = pieces.reduce((n, p) => n + p.orig.length, 0) || 1;
    let acc = 0;
    for (const p of pieces) {
      const start = l.start + (dur * acc) / total;
      acc += p.orig.length;
      out.push({ start, end: l.start + (dur * acc) / total, orig: p.orig, trans: p.trans });
    }
  });
  return out;
}

async function translateAll(env, segments, target, ctxB = [], ctxA = [], mode = "full") {
  const batches = [];
  for (let i = 0; i < segments.length; i += BATCH) {
    batches.push(segments.slice(i, i + BATCH));
  }

  const fast = mode === "fast";
  const results = new Array(batches.length);
  const usages = [];
  let cursor = 0, degraded = 0;

  const runner = async () => {
    while (cursor < batches.length) {
      const my = cursor++;
      const r = await translateBatch(
        env, batches[my], target,
        my === 0 ? ctxB : [],
        my === batches.length - 1 ? ctxA : [],
        mode
      );
      if (r.usage) usages.push(r.usage);      // 합이 "이 요청이 쓴 토큰"이다
      if (r.degraded) degraded++;
      results[my] = fast ? r.t : r.lines;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, batches.length) }, runner)
  );

  const usage = usages.length
    ? {
        prompt_tokens: usages.reduce((n, u) => n + (u.prompt_tokens || 0), 0),
        completion_tokens: usages.reduce((n, u) => n + (u.completion_tokens || 0), 0),
        completion_tokens_details: {
          reasoning_tokens: usages.reduce(
            (n, u) => n + (u.completion_tokens_details?.reasoning_tokens || 0), 0),
        },
      }
    : undefined;
  const merged = fast
    ? { t: results.flat() }
    : { lines: results.flat().sort((a, b) => a.start - b.start) };
  return { ...merged, degraded, ...(usage ? { usage } : {}) };
}

async function handleSubtitle(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }

  const { videoId, lang = "", target = "Korean", segments, ctxBefore, ctxAfter } = body;
  const mode = body.mode === "fast" ? "fast" : "full";
  if (!videoId || !Array.isArray(segments) || !segments.length) {
    return json({ error: "videoId 와 segments 가 필요합니다" }, 400);
  }
  if (segments.length > MAX_SEGMENTS) {
    return json({ error: `자막이 너무 깁니다 (${segments.length}줄)` }, 413);
  }

  const ctxB = (Array.isArray(ctxBefore) ? ctxBefore : []).map((t) => String(t).slice(0, 400)).slice(-12);
  const ctxA = (Array.isArray(ctxAfter) ? ctxAfter : []).map((t) => String(t).slice(0, 400)).slice(0, 12);

  const fingerprint = await sha1(
    [...ctxB, "\u0002", ...segments.map((s) => s.text), "\u0002", ...ctxA].join("\u0001")
  );
  const key = `sub:v8:${mode}:${videoId}:${lang}:${target}:${fingerprint.slice(0, 12)}`;

  const hit = env.SUBS && (await env.SUBS.get(key, "json"));
  if (hit) return json(mode === "fast" ? { t: hit, cached: true } : { lines: hit, cached: true });

  if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 미설정" }, 500);

  const clean = segments
    .filter((s) => typeof s.text === "string" && s.text.trim())
    .map((s) => ({
      start: Number(s.start) || 0,
      end: Number(s.end) || Number(s.start) || 0,
      text: s.text.trim().slice(0, 400),
    }));

  if (mode === "fast" && clean.length !== segments.length) {
    return json({ error: "fast 는 빈 조각을 허용하지 않습니다" }, 400);
  }

  let { lines, t, degraded, usage } = await translateAll(env, clean, target, ctxB, ctxA, mode);

  if (mode === "fast") {
    if (!t?.length) return json({ error: "번역 실패" }, 502);
    if (env.SUBS && !degraded) ctx.waitUntil(env.SUBS.put(key, JSON.stringify(t)));
    return json({ t, cached: false, degraded: degraded > 0, ...(usage ? { usage } : {}) });
  }

  lines = await enforceShortLines(env, lines);   // 캐시에도 분할된 형태로 저장된다
  if (!lines.length) return json({ error: "번역 실패" }, 502);

  if (env.SUBS && !degraded) ctx.waitUntil(env.SUBS.put(key, JSON.stringify(lines)));

  return json({ lines, cached: false, degraded: degraded > 0, ...(usage ? { usage } : {}) });
}

const ASR_MODEL = "whisper-large-v3";
const ASR_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

async function handleTranscribe(request, env) {
  if (!env.GROQ_API_KEY) return json({ error: "GROQ_API_KEY 미설정" }, 500);

  let form;
  try { form = await request.formData(); } catch { return json({ error: "multipart form 필요" }, 400); }

  const file = form.get("file");
  if (!file || typeof file === "string") return json({ error: "file 필드 필요" }, 400);
  if (file.size > MAX_AUDIO_BYTES) return json({ error: `오디오가 너무 큽니다 (${file.size}B)` }, 413);

  const out = new FormData();
  out.append("file", file, file.name || "chunk.webm");
  out.append("model", ASR_MODEL);
  out.append("response_format", "verbose_json");
  const lang = form.get("language");
  if (lang && typeof lang === "string" && /^[a-z]{2}$/.test(lang)) out.append("language", lang);

  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(ASR_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: out,
    });
    if (res.status === 429 || res.status >= 500) { await sleep(500 * 2 ** attempt); continue; }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return json({ error: `groq ${res.status} ${detail.slice(0, 200)}` }, 502);
    }
    const data = await res.json();
    const segments = (data.segments || [])
      .map((s) => ({
        start: Number(s.start) || 0,
        end: Number(s.end) || 0,
        text: String(s.text || "").trim(),
      }))
      .filter((s) => s.text);
    return json({ segments });
  }
  return json({ error: "groq 재시도 초과" }, 502);
}

const WORD_SYSTEM = (target) => `You are a dictionary for a language learner. Given a word and the sentence it appears in, explain it in ${target}.
- "meaning": what the word means IN THIS SENTENCE, in ${target}, one short phrase.
- "base": dictionary form with part of speech and 1-2 core senses, one short line in ${target}.
Output ONLY: {"meaning":"...","base":"..."}
No markdown fences, no commentary.`;

async function handleWord(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
  const { word, sentence = "", target = "Korean" } = body;
  if (!word || typeof word !== "string") return json({ error: "word 필요" }, 400);

  const fp = await sha1(`${word}${sentence}${target}`);
  const key = `word:v1:${fp.slice(0, 16)}`;
  const hit = env.SUBS && (await env.SUBS.get(key, "json"));
  if (hit) return json({ ...hit, cached: true });
  if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 미설정" }, 500);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(env.LLM_URL || DEFAULT_LLM_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: LLM_MODEL,
          reasoning: { effort: REASONING },
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: WORD_SYSTEM(target) },
            { role: "user", content: JSON.stringify({ word: word.slice(0, 60), sentence: sentence.slice(0, 400) }) },
          ],
        }),
      });
      if (res.status === 429 || res.status >= 500) { await sleep(500 * 2 ** attempt); continue; }
      if (!res.ok) throw new Error(`llm ${res.status}`);
      const data = await res.json();
      const parsed = JSON.parse(data.choices[0].message.content);
      const out = {
        meaning: String(parsed.meaning ?? "").trim(),
        base: String(parsed.base ?? "").trim(),
      };
      if (out.meaning) {
        if (env.SUBS) ctx.waitUntil(env.SUBS.put(key, JSON.stringify(out)));
        return json({ ...out, cached: false });
      }
    } catch {
      await sleep(500 * 2 ** attempt);
    }
  }
  return json({ error: "사전 실패" }, 502);
}

const PAGE_SYSTEM = (target) => `Translate each numbered text into ${target}, as a professional translator would for a published ${target} edition of this web page.
- Translate meaning, not words: rephrase into what a native ${target} writer
  would naturally say. Never leave stiff, word-for-word phrasing.
- Keep the register consistent: documentation in plain declarative style,
  casual writing in a casual voice.
- Keep proper nouns, code, commands, and technical identifiers untranslated.
- If a text is already in ${target}, return it unchanged.
- Texts may contain inline markers like <t0>…</t0> (links, bold, code spans).
  Keep each marker pair, with the SAME number, around the corresponding
  translated words. Never drop, add, nest, or renumber markers.
Output ONLY: {"t":["...","..."]} — one translation per input, same order, same count.
No markdown fences, no commentary.`;

async function handlePage(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
  const { texts, target = "Korean" } = body;
  if (!Array.isArray(texts) || !texts.length) return json({ error: "texts 필요" }, 400);
  if (texts.length > 200) return json({ error: `texts 너무 많음 (${texts.length})` }, 413);
  const clean = texts.map((t) => String(t).slice(0, 2000));

  const fp = await sha1(clean.join("") + "" + target);
  const key = `page:v2:${fp.slice(0, 16)}`;
  const hit = env.SUBS && (await env.SUBS.get(key, "json"));
  if (hit) return json({ t: hit, cached: true });
  if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 미설정" }, 500);

  const payload = clean.map((t, i) => `${i}: ${t}`).join("\n");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(env.LLM_URL || DEFAULT_LLM_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: LLM_MODEL,
          reasoning: { effort: "medium" },   // 페이지 번역은 실시간성이 덜해 품질 우선
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: PAGE_SYSTEM(target) },
            { role: "user", content: payload },
          ],
        }),
      });
      if (res.status === 429 || res.status >= 500) { await sleep(500 * 2 ** attempt); continue; }
      if (!res.ok) throw new Error(`llm ${res.status}`);
      const data = await res.json();
      const parsed = JSON.parse(data.choices[0].message.content);
      const t = Array.isArray(parsed.t) ? parsed.t.map((x) => String(x ?? "")) : null;
      if (t && t.length === clean.length) {
        if (env.SUBS) ctx.waitUntil(env.SUBS.put(key, JSON.stringify(t)));
        return json({ t, cached: false });
      }
    } catch {
      await sleep(500 * 2 ** attempt);
    }
  }
  return json({ error: "번역 실패" }, 502);
}

const cardsKey = (uid) => `cards:${uid}`;

async function handleCardsGet(url, env) {
  const uid = url.searchParams.get("uid");
  if (!uid) return json({ error: "uid 필요" }, 400);
  const list = (env.SUBS && (await env.SUBS.get(cardsKey(uid), "json"))) || [];
  return json({ cards: list });
}

async function handleCardsPost(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }

  const { uid, cards } = body;
  if (!uid || !Array.isArray(cards) || !cards.length) {
    return json({ error: "uid 와 cards 필요" }, 400);
  }
  if (!env.SUBS) return json({ error: "KV 미설정" }, 500);

  const existing = (await env.SUBS.get(cardsKey(uid), "json")) || [];
  const seen = new Set(existing.map((c) => c.id));
  let added = 0;

  for (const c of cards) {
    const id = String(c.id || "").slice(0, 80);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    existing.push({
      id,
      word: String(c.word || "").slice(0, 120),
      sentence: String(c.sentence || "").slice(0, 600),
      translation: String(c.translation || "").slice(0, 600),
      videoId: String(c.videoId || "").slice(0, 20),
      title: String(c.title || "").slice(0, 200),
      start: Number(c.start) || 0,
      savedAt: Date.now(),
    });
    added++;
  }

  const trimmed = existing.slice(-MAX_CARDS);
  await env.SUBS.put(cardsKey(uid), JSON.stringify(trimmed));
  return json({ ok: true, added, total: trimmed.length });
}

async function handleCardsAck(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }

  const { uid, ids } = body;
  if (!uid) return json({ error: "uid 필요" }, 400);
  if (!env.SUBS) return json({ error: "KV 미설정" }, 500);

  if (!Array.isArray(ids)) {
    await env.SUBS.delete(cardsKey(uid));
    return json({ ok: true, remaining: 0 });
  }

  const done = new Set(ids);
  const list = (await env.SUBS.get(cardsKey(uid), "json")) || [];
  const rest = list.filter((c) => !done.has(c.id));
  await env.SUBS.put(cardsKey(uid), JSON.stringify(rest));
  return json({ ok: true, remaining: rest.length });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;

    if (p === "/") return new Response("YT Dual worker v2 ok", { headers: CORS });
    if (p === "/api/subtitle" && m === "POST") return handleSubtitle(request, env, ctx);
    if (p === "/api/transcribe" && m === "POST") return handleTranscribe(request, env);
    if (p === "/api/word" && m === "POST") return handleWord(request, env, ctx);
    if (p === "/api/page" && m === "POST") return handlePage(request, env, ctx);
    if (p === "/api/cards" && m === "GET") return handleCardsGet(url, env);
    if (p === "/api/cards" && m === "POST") return handleCardsPost(request, env);
    if (p === "/api/cards/ack" && m === "POST") return handleCardsAck(request, env);

    return json({ error: "not found" }, 404);
  },
};
