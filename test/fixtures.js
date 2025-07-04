
export function makeSegments(n, { dur = 3.4, gap = 3.0 } = {}) {
  return Array.from({ length: n }, (_, i) => ({
    start: +(i * gap).toFixed(3),
    end: +(i * gap + dur).toFixed(3),
    text: `frag ${i}`,
  }));
}

export function makeChunks(segments, size) {
  const chunks = [];
  for (let i = 0; i < segments.length; i += size) {
    const segs = segments.slice(i, i + size);
    chunks.push({
      i0: i,
      segs,
      t0: segs[0].start,
      t1: segs[segs.length - 1].end,
    });
  }
  return chunks;
}

export function fullLinesFor(chunk, per = 3) {
  const out = [];
  for (let i = 0; i < chunk.segs.length; i += per) {
    const group = chunk.segs.slice(i, i + per);
    out.push({
      start: group[0].start,
      end: group[group.length - 1].end,
      orig: group.map((s) => s.text).join(" "),
      trans: `정확[${group.map((s) => s.text.split(" ")[1]).join(",")}]`,
    });
  }
  return out;
}


export function union(intervals) {
  const iv = intervals
    .map((x) => [x.start, x.end])
    .filter(([a, b]) => b > a)
    .sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const [a, b] of iv) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1e-9) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export function holes(original, current) {
  const cur = union(current);
  const out = [];
  for (let [a, b] of union(original)) {
    for (const [c, d] of cur) {
      if (d <= a || c >= b) continue;
      if (c > a) out.push([a, Math.min(c, b)]);
      a = Math.max(a, d);
      if (a >= b) break;
    }
    if (b - a > 1e-9) out.push([a, b]);
  }
  return out.filter(([a, b]) => b - a > 1e-6);
}

export function isSorted(lines) {
  return lines.every((l, i) => i === 0 || lines[i - 1].start <= l.start);
}

export function shuffled(arr, seed = 42) {
  const a = [...arr];
  let s = seed;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
