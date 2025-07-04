import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const DIR = fileURLToPath(new URL("../.local/youtube-transcripts", import.meta.url));


export function loadRealFixtures() {
  if (!existsSync(DIR)) return [];
  const out = [];
  for (const id of readdirSync(DIR).sort()) {
    const dir = join(DIR, id);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const transcript = JSON.parse(readFileSync(join(dir, "transcript.json"), "utf8"));
    const capPath = join(dir, manifest.files.captions.path);
    out.push({
      id,
      lang: manifest.capture.language,
      subtitleKind: manifest.capture.subtitleKind,
      title: manifest.source.title,
      durationSeconds: manifest.source.durationSeconds,
      segments: transcript.segments,
      captions: JSON.parse(readFileSync(capPath, "utf8")),
    });
  }
  return out;
}

export function skipReason(fixtures) {
  return fixtures.length
    ? false
    : ".local/youtube-transcripts 없음 (npm run fixture:transcript 로 수집)";
}

export function makeChunks(segments, size = 12) {
  const chunks = [];
  for (let i = 0; i < segments.length; i += size) {
    const segs = segments.slice(i, i + size);
    chunks.push({ i0: i, segs, t0: segs[0].start, t1: segs[segs.length - 1].end });
  }
  return chunks;
}

export function pickPlaying(chunks, t) {
  let best = null, bestScore = Infinity;
  for (const c of chunks) {
    const s0 = c.segs[0].start, e0 = c.segs[c.segs.length - 1].end;
    const sc = t >= s0 - 5 && t <= e0 ? -1
      : s0 >= t ? s0 - t
        : 1e6 + (t - s0);
    if (sc < bestScore) { bestScore = sc; best = c; }
  }
  return best && { chunk: best, playing: bestScore === -1 };
}
