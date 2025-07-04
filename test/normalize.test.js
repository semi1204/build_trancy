import test from "node:test";
import assert from "node:assert/strict";
import { loadContent } from "./harness.js";
import { loadRealFixtures, skipReason } from "./real-fixtures.js";

const FIXTURES = loadRealFixtures();
const skip = skipReason(FIXTURES);

const manual = () => FIXTURES.filter((f) => f.subtitleKind === "manual");
const auto = () => FIXTURES.filter((f) => f.subtitleKind === "automatic");

function overlap(segments) {
  let count = 0, max = 0;
  for (let i = 1; i < segments.length; i++) {
    const d = segments[i - 1].end - segments[i].start;
    if (d > 1e-9) { count++; max = Math.max(max, d); }
  }
  return { count, max };
}

test("★ 자동생성 자막의 rolling 겹침이 사라진다", { skip }, () => {
  const y = loadContent();
  const before = [], after = [];
  for (const fx of auto()) {
    const raw = fx.segments;
    const norm = y.normalizeSegments(raw, fx.durationSeconds);
    const b = overlap(raw), a = overlap(norm);
    before.push(`${fx.id} ${b.count}쌍/${b.max.toFixed(2)}s`);
    if (a.count) after.push(`${fx.id} ${a.count}쌍/${a.max.toFixed(2)}s`);
  }
  assert.ok(before.length >= 4, "자동 자막 fixture 가 부족하다");
  assert.deepEqual(after, [], `정규화 후에도 겹침이 남았다 (전: ${before.join(", ")})`);
});

test("★ 수동 자막은 한 글자도 바뀌지 않는다", { skip }, () => {
  const y = loadContent();
  for (const fx of manual()) {
    const norm = y.normalizeSegments(fx.segments, fx.durationSeconds);
    assert.deepEqual(
      JSON.parse(JSON.stringify(norm)),
      JSON.parse(JSON.stringify(fx.segments)),
      `수동 자막이 변형됐다 — ${fx.id}`,
    );
  }
});

test("정규화가 조각을 잃거나 0초로 만들지 않는다", { skip }, () => {
  const y = loadContent();
  for (const fx of FIXTURES) {
    const norm = y.normalizeSegments(fx.segments, fx.durationSeconds);
    assert.equal(norm.length, fx.segments.length, `조각 수가 바뀌었다 — ${fx.id}`);
    for (const [i, s] of norm.entries()) {
      assert.ok(s.end > s.start, `${fx.id}[${i}] end <= start (${s.start}→${s.end})`);
      assert.equal(s.text, fx.segments[i].text, `${fx.id}[${i}] 본문이 바뀌었다`);
      assert.equal(s.start, fx.segments[i].start, `${fx.id}[${i}] start 가 움직였다`);
    }
  }
});

test("영상 길이를 넘는 end 는 잘린다", { skip }, () => {
  const y = loadContent();
  for (const fx of FIXTURES) {
    const norm = y.normalizeSegments(fx.segments, fx.durationSeconds);
    const over = norm.filter((s) => s.end > fx.durationSeconds + 1e-6);
    assert.deepEqual(over, [], `${fx.id}: 영상 길이(${fx.durationSeconds}s)를 넘는 줄`);
  }
});

test("start 오름차순이 보장된다", { skip }, () => {
  const y = loadContent();
  for (const fx of FIXTURES) {
    const norm = y.normalizeSegments(fx.segments, fx.durationSeconds);
    for (let i = 1; i < norm.length; i++) {
      assert.ok(norm[i - 1].start <= norm[i].start, `${fx.id}[${i}] 정렬 깨짐`);
    }
  }
});

test("길이를 모르면(라이브·측정 실패) 길이 클램프만 건너뛴다", { skip }, () => {
  const y = loadContent();
  const fx = auto()[0];
  const norm = y.normalizeSegments(fx.segments, null);
  assert.equal(overlap(norm).count, 0, "길이를 몰라도 겹침은 제거해야 한다");
  assert.equal(norm.length, fx.segments.length);
});

test("뒤섞이거나 망가진 입력에도 죽지 않는다", () => {
  const y = loadContent();
  assert.deepEqual(y.normalizeSegments([], 10), []);
  const out = y.normalizeSegments(
    [{ start: 5, end: 20, text: "b" }, { start: 1, end: 9, text: "a" }], 30,
  );
  assert.deepEqual(out.map((s) => s.text), ["a", "b"]);
  assert.equal(out[0].end, 5, "앞 조각이 뒤 조각 시작까지만 덮어야 한다");
  const zero = y.normalizeSegments([{ start: 3, end: 3, text: "x" }], 30);
  assert.equal(zero.length, 1);
  assert.ok(zero[0].end > zero[0].start);
});

test("패널 수집처럼 end 를 모르면 다음 조각 시작까지 늘린다", () => {
  const y = loadContent();
  const out = y.normalizeSegments([
    { start: 0, end: Infinity, text: "a" },
    { start: 4, end: Infinity, text: "b" },
    { start: 9, end: 17, text: "c" },
  ], 20);
  assert.deepEqual(out.map((s) => [s.start, s.end]), [[0, 4], [4, 9], [9, 17]]);

  const tail = y.normalizeSegments([{ start: 5, end: Infinity, text: "z" }], null);
  assert.ok(Number.isFinite(tail[0].end) && tail[0].end > 5, `end=${tail[0].end}`);
});

test("NaN 이나 없는 end 도 유한한 값으로 나온다", () => {
  const y = loadContent();
  const out = y.normalizeSegments([
    { start: 1, end: Number.NaN, text: "a" },
    { start: 6, text: "b" },
  ], 20);
  assert.equal(out.length, 2);
  for (const s of out) assert.ok(Number.isFinite(s.end) && s.end > s.start, JSON.stringify(s));
});
