import { createServer } from "node:http";
import { readFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, extname, normalize } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = Number(process.env.PORT || 8788);
const WORKER = process.env.YTDUAL_WORKER || "http://127.0.0.1:8787";
const FIXTURES = join(ROOT, ".local/youtube-transcripts");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function safeJoin(base, rel) {
  const p = join(base, normalize(rel).replace(/^(\.\.[/\\])+/, ""));
  return p.startsWith(base) ? p : null;
}

const send = (res, status, body, type = "application/json; charset=utf-8") => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

const STATIC = {
  "/": "devtools/index.html",
  "/index.html": "devtools/index.html",
  "/app.js": "devtools/app.js",
  "/app.css": "devtools/app.css",
  "/content.js": "ytdual/extension/content.js",
  "/overlay.css": "ytdual/extension/overlay.css",
};

async function listFixtures() {
  if (!existsSync(FIXTURES)) return [];
  const out = [];
  for (const id of (await readdir(FIXTURES)).sort()) {
    const mPath = join(FIXTURES, id, "manifest.json");
    if (!existsSync(mPath)) continue;
    const m = JSON.parse(await readFile(mPath, "utf8"));
    const t = JSON.parse(await readFile(join(FIXTURES, id, "transcript.json"), "utf8"));
    out.push({
      id,
      title: m.source.title,
      lang: m.capture.language,
      subtitleKind: m.capture.subtitleKind,
      durationSeconds: m.source.durationSeconds,
      count: t.segments.length,
    });
  }
  return out;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    if (p.startsWith("/api/subtitle") || p.startsWith("/api/word")) {
      const body = await new Promise((ok, no) => {
        const bits = [];
        req.on("data", (c) => bits.push(c));
        req.on("end", () => ok(Buffer.concat(bits)));
        req.on("error", no);
      });
      const t0 = performance.now();
      try {
        const up = await fetch(`${WORKER}${p}`, {
          method: req.method,
          headers: { "content-type": "application/json" },
          body: req.method === "POST" ? body : undefined,
          signal: AbortSignal.timeout(600_000),
        });
        const text = await up.text();
        res.writeHead(up.status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-upstream-ms": String(Math.round(performance.now() - t0)),
        });
        return res.end(text);
      } catch (e) {
        return send(res, 502, JSON.stringify({
          error: `워커(${WORKER})에 닿지 못했습니다: ${e.message}`,
        }));
      }
    }

    if (p === "/api/health") {
      let worker = false;
      try {
        worker = (await fetch(`${WORKER}/`, { signal: AbortSignal.timeout(1500) })).ok;
      } catch { /* 꺼져 있음 */ }
      return send(res, 200, JSON.stringify({ worker, workerUrl: WORKER }));
    }

    if (p === "/api/fixtures") {
      return send(res, 200, JSON.stringify(await listFixtures()));
    }

    if (p.startsWith("/api/fixtures/")) {
      const id = decodeURIComponent(p.slice("/api/fixtures/".length));
      if (!/^[\w-]{1,64}$/.test(id)) return send(res, 400, JSON.stringify({ error: "잘못된 id" }));
      const f = join(FIXTURES, id, "transcript.json");
      if (!existsSync(f)) return send(res, 404, JSON.stringify({ error: "없는 fixture" }));
      const t = JSON.parse(await readFile(f, "utf8"));
      return send(res, 200, JSON.stringify({ id, segments: t.segments }));
    }

    const rel = STATIC[p];
    if (rel) {
      const file = safeJoin(ROOT, rel);
      if (!file || !existsSync(file)) return send(res, 404, "not found", "text/plain");
      const buf = await readFile(file);
      return send(res, 200, buf, MIME[extname(file)] || "application/octet-stream");
    }

    send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (e) {
    send(res, 500, JSON.stringify({ error: String(e && e.message) }));
  }
});

server.listen(PORT, "127.0.0.1", async () => {
  const fx = await listFixtures();
  console.log(`\n  YT Dual 테스트 하네스`);
  console.log(`  → http://127.0.0.1:${PORT}`);
  console.log(`  워커   ${WORKER}`);
  console.log(`  자막   ${fx.length}개 fixture` + (fx.length ? "" : "  ⚠ .local/youtube-transcripts 없음"));
  console.log(`\n  워커가 꺼져 있으면: npm run dev  (다른 터미널)\n`);
});
