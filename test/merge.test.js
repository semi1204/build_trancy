import test from "node:test";
import assert from "node:assert/strict";
import { loadContent } from "./harness.js";
import {
  makeSegments, makeChunks, fullLinesFor, holes, isSorted, shuffled,
} from "./fixtures.js";

function fresh(n = 240) {
  const y = loadContent();
  const segments = makeSegments(n);
  y.seedRawLines(segments);
  return { y, segments };
}

test("I2·I5 — 청크 하나만 도착한 중간 상태에서 구멍이 없다", () => {
  const { y, segments } = fresh();
  const chunks = makeChunks(segments, 12);

  y.mergeTranslated(fullLinesFor(chunks[3]), chunks[3].t0, chunks[3].t1);

  assert.deepEqual(holes(segments, y.state.lines), [], "화면이 비는 시각이 있다");
  assert.ok(isSorted(y.state.lines), "start 정렬이 깨졌다");
});

test("I5 — 무작위 도착 순서에서 매 단계마다 구멍이 없다", () => {
  const { y, segments } = fresh();
  const chunks = makeChunks(segments, 12);

  for (const c of shuffled(chunks)) {
    y.mergeTranslated(fullLinesFor(c), c.t0, c.t1);
    const h = holes(segments, y.state.lines);
    assert.deepEqual(h, [], `청크 ${c.i0} 직후 구멍: ${JSON.stringify(h)}`);
    assert.ok(isSorted(y.state.lines), `청크 ${c.i0} 직후 정렬 깨짐`);
  }
});

test("I4 — 뒤섞인 순서로 전부 도착해도 모든 청크의 번역이 살아남는다", () => {
  const { y, segments } = fresh();
  const chunks = makeChunks(segments, 12);

  for (const c of shuffled(chunks, 7)) {
    y.mergeTranslated(fullLinesFor(c), c.t0, c.t1);
  }

  const untranslated = y.state.lines.filter((l) => !l.translated);
  assert.equal(untranslated.length, 0, "남의 번역을 지운 청크가 있다");
  assert.deepEqual(holes(segments, y.state.lines), []);
});

test("I4 — 이미 번역된 줄은 다른 청크가 지우지 않는다", () => {
  const { y, segments } = fresh();
  const chunks = makeChunks(segments, 12);

  y.mergeTranslated(fullLinesFor(chunks[5]), chunks[5].t0, chunks[5].t1);
  const before = y.state.lines.filter((l) => l.translated).map((l) => l.trans);
  assert.ok(before.length > 0);

  y.mergeTranslated(fullLinesFor(chunks[4]), chunks[4].t0, chunks[4].t1);
  y.mergeTranslated(fullLinesFor(chunks[6]), chunks[6].t0, chunks[6].t1);

  for (const t of before) {
    assert.ok(y.state.lines.some((l) => l.trans === t), `사라진 번역: ${t}`);
  }
  assert.deepEqual(holes(segments, y.state.lines), []);
});

test("mergeTranslated 는 멱등이 아니다 — 호출자가 청크당 1회를 지켜야 한다", () => {
  const { y, segments } = fresh();
  const [chunk] = makeChunks(segments, 12);

  y.mergeTranslated(fullLinesFor(chunk), chunk.t0, chunk.t1);
  const n1 = y.state.lines.length;
  y.mergeTranslated(fullLinesFor(chunk), chunk.t0, chunk.t1);

  assert.ok(y.state.lines.length > n1, "중복이 안 생겼다면 I4 가 약해진 것이다");
});

test("seedRawLines 는 번역 전 상태로 전 구간을 덮는다 (I1)", () => {
  const { y, segments } = fresh(60);
  assert.equal(y.state.lines.length, segments.length);
  assert.equal(y.state.lines.every((l) => l.translated === false), true);
  assert.equal(y.state.lines.every((l) => l.trans === ""), true);
  assert.deepEqual(holes(segments, y.state.lines), []);
});
