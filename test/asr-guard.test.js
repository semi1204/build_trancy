import test from "node:test";
import assert from "node:assert/strict";
import { loadContent } from "./harness.js";

const y = loadContent();
const choose = y.chooseSource;

const withTracks = {
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [{ languageCode: "en", baseUrl: "https://x/timedtext" }],
    },
  },
};
const noTracks = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
const live = { videoDetails: { isLive: true }, ...withTracks };

const ok = (n = 3) => ({ segments: Array.from({ length: n }, (_, i) => ({ start: i, end: i + 1, text: `s${i}` })), reason: "ok" });
const fail = (reason) => ({ segments: [], reason });

test("★ 자막 트랙이 있는데 수집이 실패하면 전사로 넘어가지 않는다", () => {
  for (const [a, b] of [
    ["empty-body", "no-panel"],
    ["http-error", "no-panel"],
    ["parse-error", "parse-error"],
    ["http-error", "http-error"],
  ]) {
    const d = choose(withTracks, fail(a), fail(b));
    assert.equal(d.kind, "fail", `${a}/${b} 에서 kind=${d.kind} — 전사가 돌 뻔했다`);
    assert.ok(d.reason, "실패 사유가 비어 있다 — 사용자에게 보여줄 게 없다");
  }
});

test("★ 자막 트랙 자체가 없을 때만 전사를 허용한다", () => {
  const d = choose(noTracks, fail("no-track"), fail("no-track"));
  assert.equal(d.kind, "asr");
});

test("라이브는 완결된 트랙이 없으므로 전사로 간다", () => {
  assert.equal(choose(live, fail("no-track"), fail("no-track")).kind, "asr");
  assert.equal(choose(live, ok(), fail("no-panel")).kind, "asr");
});

test("timedtext 가 성공하면 그 조각을 쓴다", () => {
  const d = choose(withTracks, ok(5), fail("no-panel"));
  assert.equal(d.kind, "captions");
  assert.equal(d.segments.length, 5);
});

test("timedtext 가 막히고 패널이 성공하면 패널 조각을 쓴다", () => {
  const d = choose(withTracks, fail("empty-body"), ok(4));
  assert.equal(d.kind, "captions");
  assert.equal(d.segments.length, 4);
});

test("captions 필드가 아예 없는 응답도 전사로 간다 (자막 없는 영상)", () => {
  assert.equal(choose({}, fail("no-track"), fail("no-track")).kind, "asr");
  assert.equal(choose(null, fail("no-track"), fail("no-track")).kind, "asr");
});

test("startAsr 호출부는 한 곳뿐이다 — 우회 경로가 생기면 이 검사가 깨진다", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(
    fileURLToPath(new URL("../ytdual/extension/content.js", import.meta.url)), "utf8");
  const hits = src.match(/\bstartAsr\s*\(/g) || [];
  assert.equal(hits.length, 2, `startAsr( 가 ${hits.length}회 — 정의 1 + 호출 1 이어야 한다`);
});

function player(tracks, videoDetails = {}, audioTracks) {
  return {
    videoDetails,
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: tracks,
        ...(audioTracks ? { audioTracks } : {}),
      },
    },
  };
}

const VBMU = {
  audioTracks: [{ defaultCaptionTrackIndex: 1 }],
  tracks: [
    { vssId: "a.en", languageCode: "en", kind: "asr", trackName: "", baseUrl: "u" },
    { vssId: ".en-US._5Vp3ULVrJE", languageCode: "en-US", trackName: "Twitch Chat", baseUrl: "u" },
  ],
};

test("★ 패널이 보여줄 트랙을 유튜브 기본값으로 계산한다", () => {
  const p = player(VBMU.tracks, {}, VBMU.audioTracks);
  assert.equal(y.panelTrack(p).trackName, "Twitch Chat", "기본 트랙을 잘못 짚었다");
});

test("기본 인덱스가 없으면 첫 트랙", () => {
  assert.equal(y.panelTrack(player(VBMU.tracks)).vssId, "a.en");
});

test("트랙이 없으면 null", () => {
  assert.equal(y.panelTrack(player([])), null);
  assert.equal(y.panelTrack(null), null);
});

test("★ 패널이 다른 트랙을 보여주면 그 내용을 자막으로 받지 않는다", () => {
  const chat = { segments: [{ start: 0, end: 2, text: "RoboChris_: we back rantos9: is it back?" }], reason: "ok" };
  const d = choose(player(VBMU.tracks, {}, VBMU.audioTracks), fail("empty-body"),
    { segments: [], reason: "panel-other-track" });
  assert.equal(d.kind, "fail", "다른 트랙 내용을 자막으로 받았다");
  assert.match(d.reason, /채팅|다른 트랙/, "이유가 사용자에게 도움이 안 된다");
  assert.notEqual(chat.segments[0].text, d.segments?.[0]?.text);
});

test("패널이 고른 트랙과 같으면 정상적으로 쓴다", () => {
  const one = [{ vssId: ".en", languageCode: "en", trackName: "", baseUrl: "u" }];
  const p = player(one);
  assert.equal(y.panelTrack(p), p.captions.playerCaptionsTracklistRenderer.captionTracks[0]);
  const d = choose(p, fail("empty-body"), ok(5));
  assert.equal(d.kind, "captions");
  assert.equal(d.reason, "panel");
});

test("★ 패널 폴백은 panelTrack 이 고른 트랙과 같을 때만 시도된다 (호출부 검사)", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(fileURLToPath(new URL("../ytdual/extension/content.js", import.meta.url)), "utf8");
  const call = src.indexOf("await scrapeTranscriptPanel()");   // 정의부 말고 호출부
  assert.ok(call > 0, "패널 호출부를 못 찾았다");
  const before = src.slice(Math.max(0, call - 600), call);
  assert.match(before, /panelTrack\(player\)\s*!==\s*track/,
    "패널을 트랙 확인 없이 긁는다 — 다른 트랙 자막이 올 수 있다");
});
