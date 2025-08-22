
const DEFAULTS = {
  endpoint: "http://127.0.0.1:8787",
  target: "Korean",
  prefer: "en",
  fontSize: 22,
  showOriginal: true,
  showTranslation: true,
  autoStart: true,
  origColor: "#ffffff",
  transColor: "#ffe27a",
  uid: "",
};


let cfg = { ...DEFAULTS };
let state = {
  videoId: null,
  title: "",
  lines: [],
  idx: -1,
  active: false,
  loop: false,
  rafId: null,
  queue: [],      // 아직 Worker 로 못 보낸 카드
  flushing: false,
  asr: null,      // 전사 모드 세션 (자막 트랙 없는 영상)
  gen: 0,         // start() 세대 번호. 같은 영상을 재시작해도 지난 세대 응답을 가려낸다 (I6)
  abort: null,
  cleanups: [],
  perf: {
    t0: 0, tPlayer: 0, tSegs: 0, tFirstPaint: 0, tFirstTrans: 0,
    chunkMs: [], segsPerChunk: 0, tokens: [],
  },
};

const $ = (s, r = document) => r.querySelector(s);
const log = (...a) => console.log("[YT Dual]", ...a);

function make(tag, props = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "text") n.textContent = v;
    else if (k === "on") for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
    else n.setAttribute(k, v);
  }
  for (const c of kids) n.append(c);
  return n;
}

async function loadConfig() {
  const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
  cfg = { ...DEFAULTS, ...stored };
  cfg.endpoint = cfg.endpoint.replace(/\/+$/, "");
  if (!cfg.uid) {
    cfg.uid = crypto.randomUUID();
    await browser.storage.local.set({ uid: cfg.uid });
  }
}

function sliceBalancedJSON(src, openIdx) {
  let depth = 0, inStr = false, esc = false;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return src.slice(openIdx, i + 1);
  }
  return null;
}


async function fetchPlayerResponse(videoId) {
  const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
    credentials: "include",
  });
  if (!res.ok) throw new Error(`watch 페이지 ${res.status}`);
  const html = await res.text();

  const marker = html.indexOf("ytInitialPlayerResponse");
  if (marker === -1) throw new Error("플레이어 데이터를 찾지 못했습니다");
  const raw = sliceBalancedJSON(html, html.indexOf("{", marker));
  if (!raw) throw new Error("플레이어 데이터 파싱 실패");
  return JSON.parse(raw);
}

function parseJson3Segments(data) {
  return (data.events || [])
    .filter((e) => e.segs)
    .map((e) => ({
      start: e.tStartMs / 1000,
      end: (e.tStartMs + (e.dDurationMs || 0)) / 1000,
      text: e.segs.map((s) => s.utf8).join("").replace(/\s+/g, " ").trim(),
    }))
    .filter((s) => s.text);
}

const MIN_SEG_SEC = 0.2;   // 겹침 제거 후에도 조각이 사라지지 않게 하는 하한
const TAIL_SEG_SEC = 8;    // 끝을 알 수 없는 마지막 조각의 기본 길이 (패널 수집용)
function normalizeSegments(segments, duration) {
  const limit = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  const out = segments
    .filter((s) => Number.isFinite(s.start) && s.text)
    .filter((s) => s.start < limit)
    .map((s) => ({ ...s, start: Math.max(0, s.start), end: Number(s.end) }))
    .sort((a, b) => a.start - b.start);

  for (let i = 0; i < out.length;) {
    let j = i;
    while (j + 1 < out.length && out[j + 1].start === out[i].start) j++;
    if (j > i) {
      const t0 = out[i].start;
      const n = j - i + 1;
      const room = Math.min(out[j + 1]?.start ?? Infinity, limit) - t0;
      const step = (Number.isFinite(room) && room > 0 ? room : n * MIN_SEG_SEC) / n;
      for (let k = i + 1; k <= j; k++) out[k].start = t0 + step * (k - i);
    }
    i = j + 1;
  }

  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1];
    let end = Number.isNaN(out[i].end) ? out[i].start : out[i].end;
    if (next) end = Math.min(end, next.start);   // rolling 겹침 제거
    end = Math.min(end, limit);
    if (!Number.isFinite(end)) end = out[i].start + TAIL_SEG_SEC;   // 뒤도 길이도 모를 때
    if (end <= out[i].start) {
      const room = Math.min(next ? next.start : Infinity, limit) - out[i].start;
      end = out[i].start + (room > 0 ? Math.min(MIN_SEG_SEC, room) : MIN_SEG_SEC);
    }
    out[i].end = end;
  }
  return out;
}

function sameLang(a, b) {
  if (!a || !b) return false;
  const base = (x) => String(x).toLowerCase().split("-")[0];
  return base(a) === base(b);
}

function pickTrack(player) {
  const renderer = player?.captions?.playerCaptionsTracklistRenderer;
  const tracks = renderer?.captionTracks || [];
  if (!tracks.length) return null;

  const pool = tracks.filter((t) => !t.translatedLanguage);
  const cands = pool.length ? pool : tracks;

  const audioDefault = renderer?.audioTracks?.[0]?.defaultCaptionTrackIndex;
  const origin =
    player?.videoDetails?.defaultAudioLanguage ||
    tracks.find((t) => t.kind === "asr")?.languageCode ||
    (Number.isInteger(audioDefault) ? tracks[audioDefault]?.languageCode : null) ||
    cfg.prefer ||
    null;

  const score = (t) =>
    (sameLang(t.languageCode, origin) ? 8 : 0) +
    (t.trackName ? 0 : 4) +
    (t.kind === "asr" ? 0 : 2) +
    (sameLang(t.languageCode, cfg.prefer) ? 1 : 0);

  return cands.slice().sort((a, b) => score(b) - score(a))[0];
}

function panelTrack(player) {
  const r = player?.captions?.playerCaptionsTracklistRenderer;
  const tracks = r?.captionTracks || [];
  if (!tracks.length) return null;
  const i = r?.audioTracks?.[0]?.defaultCaptionTrackIndex;
  return Number.isInteger(i) ? (tracks[i] ?? null) : tracks[0];
}

const PAGE_REQ = "ytdual-get-page-data";
const PAGE_RES = "ytdual-page-data";
const PAGE_CANCEL = "ytdual-cancel-page-data";

const PAGE_DATA_TIMEOUT_MS = 5000;

async function requestPageData(signal) {
  const requestId = crypto.randomUUID();
  const responseEvent = `${PAGE_RES}:${requestId}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;                    // 응답·중단·타임아웃이 겹칠 수 있다
      settled = true;
      clearTimeout(timer);
      document.removeEventListener(responseEvent, onRes);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    };
    const onRes = (e) => { try { finish(JSON.parse(e.detail)); } catch { finish(null); } };
    const cancelPage = () => {
      document.dispatchEvent(new CustomEvent(PAGE_CANCEL, { detail: requestId }));
    };
    const onAbort = () => { cancelPage(); finish(null); };
    const timer = setTimeout(() => { cancelPage(); finish(null); }, PAGE_DATA_TIMEOUT_MS);   // I26
    document.addEventListener(responseEvent, onRes);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { finish(null); return; }
    document.dispatchEvent(new CustomEvent(PAGE_REQ, { detail: requestId }));
  });
}

function runtimeUrlFor(track, rawTracks) {
  if (!track || !Array.isArray(rawTracks)) return null;
  const pool = rawTracks.filter((t) => t && t.url && t.hasPot);
  if (!pool.length) return null;

  if (track.vssId) {
    const m = pool.filter((t) => t.vssId === track.vssId);
    if (m.length) return m.length === 1 ? m[0].url : null;      // I27
  }

  const isAsr = (x) => x.kind === "asr" || String(x.vssId || "").startsWith("a.");
  const m = pool.filter((t) => sameLang(t.languageCode, track.languageCode) && isAsr(t) === isAsr(track));
  return m.length === 1 ? m[0].url : null;                       // I27
}

async function fetchSegments(track, runtimeUrl = null, client = "WEB") {
  const via = runtimeUrl ? "runtime" : "static";               // I25
  let res;
  try {
    const url = new URL(runtimeUrl || track.baseUrl);
    url.searchParams.set("fmt", "json3");
    url.searchParams.set("c", client || "WEB");                // I30
    res = await fetch(url.toString(), { credentials: "include" });
  } catch (e) {
    return { segments: [], reason: "http-error", via };
  }
  if (!res.ok) return { segments: [], reason: "http-error", via };
  const body = await res.text();
  if (!body.trim()) return { segments: [], reason: "empty-body", via };
  try {
    const segments = parseJson3Segments(JSON.parse(body));
    return segments.length
      ? { segments, reason: "ok", via }
      : { segments: [], reason: "empty-body", via };
  } catch {
    return { segments: [], reason: "parse-error", via };
  }
}

function parseTimestamp(t) {
  const p = t.trim().split(":").map(Number);
  if (p.some(isNaN)) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + (p[1] || 0);
}

async function scrapeTranscriptPanel() {
  const wasOpen = !!$("transcript-segment-view-model, ytd-transcript-segment-renderer");
  if (!wasOpen) {
    const expand = $("tp-yt-paper-button#expand, #description-inline-expander #expand");
    if (expand) { expand.click(); await new Promise((r) => setTimeout(r, 500)); }
    const btn = $("ytd-video-description-transcript-section-renderer button");
    if (!btn) return { segments: [], reason: "no-panel" };
    btn.click();
  }

  let nodes = [];
  for (let i = 0; i < 40 && !nodes.length; i++) {
    await new Promise((r) => setTimeout(r, 250));
    nodes = [...document.querySelectorAll("transcript-segment-view-model, ytd-transcript-segment-renderer")];
  }

  const video = $("video");
  const dur = video && isFinite(video.duration) ? video.duration : null;
  const segments = [];
  for (const n of nodes) {
    const tsEl = n.querySelector(".ytwTranscriptSegmentViewModelTimestamp, .segment-timestamp");
    const txtEl = n.querySelector("span.ytAttributedStringHost, .segment-text, yt-formatted-string.segment-text");
    if (!tsEl || !txtEl) continue;
    const start = parseTimestamp(tsEl.textContent);
    const text = txtEl.textContent.replace(/\s+/g, " ").trim();
    if (start == null || !text) continue;
    segments.push({ start, end: Infinity, text });
  }
  if (segments.length) {
    const last = segments[segments.length - 1];
    last.end = dur || last.start + 8;      // 마지막 조각만 뒤가 없어 따로 정한다
  }

  if (!wasOpen) {
    $('ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"] #visibility-button button')?.click();
  }
  return segments.length
    ? { segments, reason: "ok" }
    : { segments: [], reason: "no-panel" };
}

function chooseSource(player, cap, panel) {
  if (player?.videoDetails?.isLive) return { kind: "asr", reason: "live" };

  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (cap.reason === "ok") return { kind: "captions", segments: cap.segments, reason: "timedtext" };
  if (panel.reason === "ok") return { kind: "captions", segments: panel.segments, reason: "panel" };
  if (!tracks.length) return { kind: "asr", reason: "no-track" };

  if (cap.via === "static" && cap.reason === "empty-body") {
    return {
      kind: "fail",
      reason: "자막 주소를 준비하지 못했습니다. 영상을 재생한 뒤 자막 버튼을 다시 눌러 주세요",
    };
  }
  if (panel.reason === "panel-other-track") {
    return {
      kind: "fail",
      reason: "유튜브가 이 영상의 자막 직접 내려받기를 막고 있고, " +
        "스크립트 패널은 다른 트랙을 보여줍니다 (이 영상은 채팅 로그가 기본 자막입니다)",
    };
  }
  return {
    kind: "fail",
    reason: `자막 트랙은 있는데 수집에 실패했습니다 (timedtext: ${cap.reason}` +
      `${cap.via ? "/" + cap.via : ""}, 패널: ${panel.reason})`,
  };
}

const REQUEST_TIMEOUT_MS = 510000;   // I12: 워커 최대 소요(498초)보다 크게

const inExtension = () => !!globalThis.browser?.runtime?.id;

async function apiPost(path, body, signal = null) {
  if (!inExtension()) {
    const res = await fetch(`${cfg.endpoint}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`서버 ${res.status} ${detail.slice(0, 120)}`);
    }
    return res.json();
  }

  const sent = browser.runtime.sendMessage({ type: "ytdual-fetch", path, body });
  const r = await (signal
    ? Promise.race([sent, new Promise((_, rej) => {
        if (signal.aborted) return rej(new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort",
          () => rej(new DOMException("Aborted", "AbortError")), { once: true });
      })])
    : sent);
  if (!r) throw new Error("background 무응답");
  if (!r.ok) throw new Error(r.error ? `요청 실패 ${r.error}` : `서버 ${r.status}`);
  return r.data;
}

async function requestTranslation(videoId, lang, segments, ctx = {}, signal = null) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error("timeout")), REQUEST_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) ctl.abort();
    else signal.addEventListener("abort", onAbort);
  }
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };

  try {
    const payload = await apiPost("/api/subtitle", {
      videoId,
      lang,
      target: cfg.target,
      segments,
      ctxBefore: ctx.before || [],   // 청크 경계에서도 번역이 이어지게
      ctxAfter: ctx.after || [],
    }, ctl.signal);
    const lines = payload?.lines;
    if (!Array.isArray(lines) || !lines.length) throw new Error("빈 응답");
    return { lines, usage: payload.usage };
  } finally {
    cleanup();
  }
}

const ASR_CHUNK_MS = 45000;

const audioTaps = new WeakMap();
function tapAudio(video) {
  let t = audioTaps.get(video);
  if (!t) {
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(video);
    src.connect(ctx.destination);          // 소리는 계속 스피커로
    t = { ctx, src };
    audioTaps.set(video, t);
  }
  if (t.ctx.state === "suspended") t.ctx.resume().catch(() => {});
  return t;
}

async function transcribeChunk(blob, chunkStart, rate) {
  const form = new FormData();
  form.append("file", blob, "chunk.webm");
  if (/^[a-z]{2}$/.test(cfg.prefer)) form.append("language", cfg.prefer);
  const res = await fetch(`${cfg.endpoint}/api/transcribe`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`전사 ${res.status}`);
  const { segments } = await res.json();
  return (segments || []).map((s) => ({
    start: chunkStart + s.start * rate,
    end: chunkStart + s.end * rate,
    text: s.text,
  }));
}

async function appendAsrLines(segments) {
  if (!segments.length) return;
  segments = normalizeSegments(segments, null);   // 전사분도 같은 규칙을 통과시킨다
  let lines;
  try {
    ({ lines } = await requestTranslation(`${state.videoId}#asr`, cfg.prefer || "auto", segments, {
      before: state.lines.slice(-8).map((l) => l.orig),   // 직전 자막을 문맥으로
    }));
    lines = lines.map((l) => ({ ...l, translated: true }));
  } catch (e) {
    log("전사분 번역 실패, 원문만 표시", e.message);
    lines = segments.map((s) => ({
      start: s.start, end: s.end, orig: s.text, trans: "", translated: false,
    }));
  }
  state.lines = state.lines.concat(lines).sort((a, b) => a.start - b.start);
  state.idx = -2;                          // 다음 render 에서 다시 그리게
}

function startAsr() {
  const video = $("video");
  if (!video) { showStatus("영상 요소를 찾지 못했습니다"); return; }
  if (!window.MediaRecorder || !window.AudioContext) {
    showStatus("이 브라우저는 전사 모드를 지원하지 않습니다");
    return;
  }

  const tap = tapAudio(video);
  const dest = tap.ctx.createMediaStreamDestination();
  tap.src.connect(dest);

  const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")
      ? "audio/ogg;codecs=opus"
      : "";

  const a = (state.asr = { tap, dest, recorder: null, timer: null });

  const cycle = () => {
    if (state.asr !== a) return;
    const rec = new MediaRecorder(dest.stream, mime ? { mimeType: mime } : undefined);
    a.recorder = rec;
    const chunkStart = video.currentTime;
    const rate = video.playbackRate;
    rec.addEventListener("dataavailable", async (e) => {
      if (state.asr !== a || e.data.size < 2000) return;   // 중지됐거나 무음 청크
      try {
        await appendAsrLines(await transcribeChunk(e.data, chunkStart, rate));
      } catch (err) {
        log("전사 실패", err.message);
      }
    });
    rec.start();
    a.timer = setTimeout(rotate, ASR_CHUNK_MS);
  };
  const rotate = () => {
    if (state.asr !== a) return;
    clearTimeout(a.timer);
    if (a.recorder && a.recorder.state !== "inactive") a.recorder.stop();
    cycle();
  };

  video.addEventListener("pause", (a.onPause = () => {
    if (a.recorder?.state === "recording") a.recorder.pause();
  }));
  video.addEventListener("play", (a.onPlay = () => {
    if (tap.ctx.state === "suspended") tap.ctx.resume().catch(() => {});
    if (a.recorder?.state === "paused") a.recorder.resume();
  }));
  video.addEventListener("seeked", (a.onSeek = rotate));
  video.addEventListener("ended", (a.onEnded = rotate));   // 마지막 부분 청크 즉시 전사
  a.video = video;

  showStatus("자막 트랙 없음 → Whisper 전사 모드. 재생하면 자막이 따라옵니다");
  if (!state.rafId) loop();
  cycle();
}

function stopAsr() {
  const a = state.asr;
  if (!a) return;
  state.asr = null;                        // dataavailable 가드가 이걸 본다
  clearTimeout(a.timer);
  if (a.recorder && a.recorder.state !== "inactive") a.recorder.stop();
  a.video?.removeEventListener("pause", a.onPause);
  a.video?.removeEventListener("play", a.onPlay);
  a.video?.removeEventListener("seeked", a.onSeek);
  a.video?.removeEventListener("ended", a.onEnded);
  try { a.tap.src.disconnect(a.dest); } catch {}   // 스피커 연결은 유지
}

async function flushQueue() {
  if (state.flushing || !state.queue.length) return;
  state.flushing = true;
  const batch = state.queue.splice(0, state.queue.length);

  try {
    await apiPost("/api/cards", { uid: cfg.uid, cards: batch });
  } catch (e) {
    state.queue.unshift(...batch);   // 실패하면 되돌려서 다음에 재시도
    log("카드 전송 실패, 큐에 보관", e.message);
  } finally {
    state.flushing = false;
  }
}

function saveCard(word) {
  const line = state.lines[state.idx];
  if (!line) return;
  const video = $("video");

  state.queue.push({
    id: `${state.videoId}-${line.start.toFixed(2)}-${word}`,
    word,
    sentence: line.orig,
    translation: line.trans,
    videoId: state.videoId,
    title: state.title,
    start: video ? Math.max(0, line.start) : line.start,
  });

  toast(`저장: ${word}`);
  flushQueue();
}

let popEl = null;
let popResume = false;

function closeWordPop() {
  if (!popEl) return;
  popEl.remove();
  popEl = null;
  if (popResume) {
    $("video")?.play();
    popResume = false;
  }
}

async function openWordPop(wEl) {
  const word = wEl.dataset.word;
  const line = state.lines[state.idx];
  const sentence = line ? line.orig : "";
  closeWordPop();

  const video = $("video");
  if (video && !video.paused) { video.pause(); popResume = true; }   // 읽는 동안 정지

  popEl = make("div", { id: "ytdual-pop", on: { click: (e) => e.stopPropagation() } }, [
    make("div", { id: "ytdual-pop-word", text: word }),
    make("div", { id: "ytdual-pop-meaning", text: "⏳ 뜻 찾는 중…" }),
    make("div", { id: "ytdual-pop-base" }),
    make("div", { id: "ytdual-pop-actions" }, [
      make("button", {
        id: "ytdual-pop-save", text: "문장과 함께 저장",
        on: { click: () => { saveCard(word); wEl.classList.add("saved"); closeWordPop(); } },
      }),
      make("button", { id: "ytdual-pop-close", text: "닫기", on: { click: closeWordPop } }),
    ]),
  ]);
  document.body.appendChild(popEl);

  const place = () => {
    const r = wEl.getBoundingClientRect();
    popEl.style.left =
      Math.max(8, Math.min(window.innerWidth - popEl.offsetWidth - 8, r.left + r.width / 2 - popEl.offsetWidth / 2)) + "px";
    popEl.style.top = Math.max(8, r.top - popEl.offsetHeight - 10) + "px";
  };
  place();

  try {
    const d = await apiPost("/api/word", { word, sentence, target: cfg.target });
    if (!popEl) return;                    // 그 사이에 닫힘
    popEl.querySelector("#ytdual-pop-meaning").textContent = d.meaning || "—";
    popEl.querySelector("#ytdual-pop-base").textContent = d.base || "";
    place();                               // 내용이 늘었을 수 있으니 재배치
  } catch (e) {
    if (popEl) popEl.querySelector("#ytdual-pop-meaning").textContent = "사전 요청 실패";
  }
}

document.addEventListener(
  "click",
  (e) => {
    if (popEl && !e.target.closest("#ytdual-pop") && !e.target.closest(".ytdual-w")) closeWordPop();
  },
  true
);

let toastTimer = null;
function toast(msg) {
  let t = $("#ytdual-toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "ytdual-toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 1200);
}

function applyColors() {
  const box = $("#ytdual-box");
  if (!box) return;
  box.style.setProperty("--ytdual-orig-color", cfg.origColor);
  box.style.setProperty("--ytdual-trans-color", cfg.transColor);
}

function ensureOverlay() {
  let box = $("#ytdual-box");
  if (box) return box;
  box = make("div", { id: "ytdual-box" }, [
    make("div", { id: "ytdual-orig" }),
    make("div", { id: "ytdual-trans" }),
  ]);

  box.addEventListener("click", (e) => {
    const w = e.target.closest(".ytdual-w");
    if (!w) return;
    e.preventDefault();
    e.stopPropagation();
    openWordPop(w);
  });

  document.body.appendChild(box);

  const video = $("video");
  if (video && window.ResizeObserver) {
    new ResizeObserver(positionOverlay).observe(video);
  }
  applyColors();
  return box;
}

function positionOverlay() {
  const video = $("video"), box = $("#ytdual-box");
  if (!video || !box) return;
  const r = video.getBoundingClientRect();
  if (!r.width) return;
  const player = document.getElementById("movie_player");
  const controlsVisible = player && !player.classList.contains("ytp-autohide");
  const lift = controlsVisible ? 72 : 14;
  box.style.left = `${r.left}px`;
  box.style.width = `${r.width}px`;
  box.style.top = `${r.top + r.height - lift - box.offsetHeight}px`;
  box.style.fontSize = `${cfg.fontSize}px`;
}


function seedRawLines(segments) {
  state.lines = segments.map((s) => ({
    start: s.start, end: s.end, orig: s.text, trans: "", translated: false,
  }));
  state.idx = -2;                 // 다음 render 가 다시 계산하게
  state.perf.tFirstPaint = performance.now() - state.perf.t0;
  if (!state.rafId) loop();       // 여기서부터 I1 이 성립한다
}

function mergeTranslated(lines, t0, t1) {
  const kept = state.lines.filter((l) => !(!l.translated && l.start >= t0 && l.end <= t1));
  const stamped = lines.map((l) => ({ ...l, translated: true }));
  state.lines = kept.concat(stamped).sort((a, b) => a.start - b.start);  // I2
  state.idx = -2;
}


function makeJob(i0, segs) {
  return { i0, segs, t0: segs[0].start, t1: segs[segs.length - 1].end };
}

const JOB_SENTENCE_END = /[.!?…。？！]["'”’)\]]?$/;

function makeJobs(segments, size) {
  const jobs = [];
  const near = Math.max(1, Math.round(size * 0.4));
  let i = 0;
  while (i < segments.length) {
    let end = Math.min(i + size, segments.length);
    if (end < segments.length) {
      for (let d = 0; d <= near; d++) {
        const cands = d === 0 ? [i + size] : [i + size - d, i + size + d];
        const hit = cands.find((c) =>
          c > i && c <= segments.length && JOB_SENTENCE_END.test(segments[c - 1].text));
        if (hit) { end = hit; break; }
      }
    }
    jobs.push(makeJob(i, segments.slice(i, end)));
    i = end;
  }
  return jobs;
}

function isPlayingJob(j, t) {
  return t >= j.t0 - 5 && t <= j.t1;
}

function pickJob(pending, t) {
  let best = null, bestScore = Infinity;
  for (const j of pending) {
    const sc = isPlayingJob(j, t) ? -1     // 지금 재생 중인 작업 최우선
      : j.t0 >= t ? j.t0 - t               // 앞쪽은 가까운 순서
      : 1e6 + (t - j.t0);                  // 지나간 쪽은 맨 뒤
    if (sc < bestScore) { bestScore = sc; best = j; }
  }
  return best && { job: best, playing: bestScore === -1 };
}

function splitJobAt(job, t, size) {
  if (job.segs.length <= size) return { head: job, rest: [] };
  let p = job.segs.findIndex((s) => s.end >= t);
  if (p < 0) p = 0;
  const head = makeJob(job.i0 + p, job.segs.slice(p, p + size));
  const rest = [];
  if (p > 0) rest.push(makeJob(job.i0, job.segs.slice(0, p)));
  if (p + size < job.segs.length) rest.push(makeJob(job.i0 + p + size, job.segs.slice(p + size)));
  return { head, rest };
}

function findLine(t) {
  const L = state.lines;
  let lo = 0, hi = L.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (L[mid].start <= t) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best >= 0 && t <= L[best].end + 0.3 ? best : -1;
}

function renderWords(text) {
  const frag = document.createDocumentFragment();
  for (const tok of text.split(/(\s+)/)) {
    if (!tok) continue;
    if (/^\s+$/.test(tok)) { frag.append(tok); continue; }
    const clean = tok.replace(/^[^\p{L}\p{N}'-]+|[^\p{L}\p{N}'-]+$/gu, "");
    if (!clean) { frag.append(tok); continue; }
    const span = document.createElement("span");
    span.className = "ytdual-w";
    span.dataset.word = clean;
    span.textContent = tok;
    frag.append(span);
  }
  return frag;
}

function render() {
  const video = $("video"), box = $("#ytdual-box");
  if (!video || !box) return;
  positionOverlay();

  if (state.loop && state.idx >= 0) {
    const cur = state.lines[state.idx];
    if (video.currentTime > cur.end) video.currentTime = cur.start;
  }

  const i = findLine(video.currentTime);
  if (i === state.idx) return;
  state.idx = i;

  const line = i >= 0 ? state.lines[i] : null;
  const orig = $("#ytdual-orig"), trans = $("#ytdual-trans");
  orig.textContent = "";
  if (line && cfg.showOriginal) orig.append(renderWords(line.orig));
  trans.textContent = line && cfg.showTranslation ? line.trans || "" : "";
  box.classList.toggle("empty", !line);
}

function loop() {
  render();
  state.rafId = requestAnimationFrame(loop);
}

function showStatus(msg, spin = false) {
  const box = ensureOverlay();
  box.classList.remove("empty");
  $("#ytdual-orig").textContent = spin ? `⏳ ${msg}` : msg;
  $("#ytdual-trans").textContent = "";
  positionOverlay();
}

const currentVideoId = () => (location.href.match(/[?&]v=([\w-]{11})/) || [])[1] || null;

async function start() {
  const videoId = currentVideoId();
  if (!videoId) return;

  stop({ keepBox: true });
  state.videoId = videoId;
  state.active = true;
  const myGen = ++state.gen;                  // I6
  state.abort = new AbortController();
  for (const fn of state.cleanups.splice(0)) { try { fn(); } catch {} }
  const cleanups = state.cleanups;
  const sig = state.abort.signal;             // I8: 지역 캡처 (stop() 이 state.abort 를 비운다)
  state.perf = {
    t0: performance.now(), tPlayer: 0, tSegs: 0, tFirstPaint: 0, tFirstTrans: 0,
    chunkMs: [], segsPerChunk: 0, tokens: [],
  };
  syncBar();

  try {
    showStatus("자막 트랙 확인 중", true);
    const page = await requestPageData(sig);
    if (myGen !== state.gen) return;                            // I24
    const pageOk = !!page && page.videoId === videoId;
    if (page && !pageOk) log("페이지 자료가 다른 영상의 것이라 버림", page.videoId);

    const player = (pageOk && page.player) || await fetchPlayerResponse(videoId);
    if (myGen !== state.gen) return;                            // I24
    state.perf.tPlayer = performance.now() - state.perf.t0;
    state.title = player?.videoDetails?.title || document.title;

    const live = !!player?.videoDetails?.isLive;
    const track = live ? null : pickTrack(player);
    let cap = { segments: [], reason: "no-track" };
    let panel = { segments: [], reason: "no-panel" };
    if (track) {
      showStatus("자막 불러오는 중", true);
      const rurl = pageOk ? runtimeUrlFor(track, page.tracks || []) : null;
      log(`트랙 ${track.vssId || track.languageCode} → ` +
        (rurl ? "런타임 URL(pot)" : `정적 baseUrl (페이지 세계: ${page ? page.reason : "무응답"})`));
      cap = await fetchSegments(track, rurl, pageOk ? page.client : "WEB")
        .catch((e) => (log("timedtext 실패", e.message),
          { segments: [], reason: "http-error", via: rurl ? "runtime" : "static" }));
      if (myGen !== state.gen) return;                          // I24
      if (cap.reason !== "ok") {
        if (panelTrack(player) !== track) {
          log(`timedtext 실패(${cap.reason}) → 패널은 다른 트랙이라 건너뜀`);
          panel = { segments: [], reason: "panel-other-track" };
        } else {
          log(`timedtext 실패(${cap.reason}) → 스크립트 패널에서 수집`);
          panel = await scrapeTranscriptPanel()
            .catch((e) => (log("패널 수집 실패", e.message), { segments: [], reason: "no-panel" }));
          if (myGen !== state.gen) return;                      // I24
        }
      }
    }

    const src = chooseSource(player, cap, panel);
    if (src.kind === "asr") { startAsr(); return; }
    if (src.kind === "fail") {
      log("자막 수집 실패", src.reason);
      showStatus(`오류: ${src.reason}`);
      state.active = false;
      syncBar();
      return;
    }
    let segments = src.segments;

    {
      const v = $("video");
      segments = normalizeSegments(segments, v && isFinite(v.duration) ? v.duration : null);
    }

    state.perf.tSegs = performance.now() - state.perf.t0;
    seedRawLines(segments);        // I1: 이 시점부터 화면은 비지 않는다
    document.documentElement.classList.add("ytdual-on");

    const TRANSLATE_CHUNK = 12;
    const PRIORITY_SLICE = 4;     // 재생 지점을 덮는 몇 조각을 먼저 번역할지
    state.perf.segsPerChunk = TRANSLATE_CHUNK;
    const CTX_N = 8;

    const pending = new Set(makeJobs(segments, TRANSLATE_CHUNK));
    let total = pending.size;
    const playhead = () => $("video")?.currentTime || 0;

    const inflight = new Map();
    const onSeek = () => {
      const t = playhead();
      for (const [j, ctl] of inflight) if (!isPlayingJob(j, t)) ctl.abort();
    };
    $("video")?.addEventListener("seeked", onSeek);
    cleanups.push(() => $("video")?.removeEventListener("seeked", onSeek));

    let done = 0, failed = 0;
    const retried = new Set();     // 작업당 실패 재큐 1회 한정 (I5)
    const runner = async () => {
      for (;;) {
        if (state.gen !== myGen || !state.active) return;   // I6
        const picked = pickJob(pending, playhead());
        if (!picked) return;
        let j = picked.job;
        pending.delete(j);
        if (picked.playing) {
          const { head, rest } = splitJobAt(j, playhead(), PRIORITY_SLICE);
          for (const r of rest) { pending.add(r); total++; }
          j = head;
        }
        const ctl = new AbortController();
        const onAbort = () => ctl.abort();
        sig.addEventListener("abort", onAbort);
        inflight.set(j, ctl);
        const tReq = performance.now();
        try {
          const res = await requestTranslation(videoId, track.languageCode, j.segs, {
            before: segments.slice(Math.max(0, j.i0 - CTX_N), j.i0).map((s) => s.text),
            after: segments.slice(j.i0 + j.segs.length, j.i0 + j.segs.length + CTX_N).map((s) => s.text),
          }, ctl.signal);
          if (state.gen !== myGen || !state.active) return;   // I6
          state.perf.chunkMs.push(Math.round(performance.now() - tReq));
          state.perf.tokens.push(res.usage?.completion_tokens ?? null);
          mergeTranslated(res.lines, j.t0, j.t1);            // I2·I4·I5·I23
          done++;
          if (!state.perf.tFirstTrans) state.perf.tFirstTrans = performance.now() - state.perf.t0;
          log(`번역 ${done}/${total} (${state.lines.length}줄)`);
        } catch (e) {
          if (sig.aborted || state.gen !== myGen) return;     // 세션 종료는 실패가 아니다
          if (ctl.signal.aborted) { pending.add(j); continue; }
          if (!retried.has(j)) { retried.add(j); pending.add(j); continue; }
          failed++;
          log(`번역 작업 실패 (${failed}번째)`, e.message);
        } finally {
          inflight.delete(j);
          sig.removeEventListener("abort", onAbort);
        }
      }
    };
    const RUNNERS = 8;
    await Promise.all(Array.from({ length: RUNNERS }, runner));
    if (state.gen !== myGen || !state.active) return;   // I6
    if (!done) throw new Error("번역 실패");             // lines 는 raw 로 항상 차 있다 (I1)
    if (failed) toast(`번역 ${failed}개 구간 실패`);
    const p = state.perf;
    log(`준비 완료: ${state.lines.length}줄`, {
      tPlayer: Math.round(p.tPlayer), tSegs: Math.round(p.tSegs),
      tFirstPaint: Math.round(p.tFirstPaint), tFirstTrans: Math.round(p.tFirstTrans),
      chunkMedian: p.chunkMs.slice().sort((a, b) => a - b)[p.chunkMs.length >> 1],
      tAllDone: Math.round(performance.now() - p.t0), jobs: total, failed,
      segsPerChunk: p.segsPerChunk,
      tokMedian: p.tokens.filter((t) => t != null).sort((a, b) => a - b)[p.tokens.length >> 1] ?? null,
    });
  } catch (e) {
    console.error("[YT Dual]", e);
    showStatus(`오류: ${e.message}`);
    state.active = false;
    syncBar();
  }
}

function stop({ keepBox = false } = {}) {
  stopAsr();
  if (state.rafId) cancelAnimationFrame(state.rafId);
  document.documentElement.classList.remove("ytdual-on");
  for (const fn of state.cleanups.splice(0)) { try { fn(); } catch {} }
  state.abort?.abort();   // I7: 진행 중인 요청을 실제로 끊는다
  state.gen++;            // I6: 이 세대의 남은 응답을 무효화
  Object.assign(state, { rafId: null, lines: [], idx: -1, loop: false, active: false, abort: null });
  syncBar();
  if (!keepBox) $("#ytdual-box")?.remove();
}

const toggle = () => (state.active ? stop() : start());

document.addEventListener("keydown", (e) => {
  const el = document.activeElement;
  if (el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.isContentEditable) return;

  if (e.code === "Escape" && popEl) { e.preventDefault(); closeWordPop(); return; }
  if (e.altKey && e.code === "KeyY") { e.preventDefault(); toggle(); return; }
  if (e.altKey && e.code === "KeyA") {
    e.preventDefault();
    cfg.showTranslation = !cfg.showTranslation;
    state.idx = -2;
    return;
  }
  if (!state.active) return;
  if (!e.ctrlKey || e.metaKey || e.altKey) return;

  const video = $("video");
  switch (e.code) {
    case "KeyR":
      state.loop = !state.loop;
      $("#ytdual-box")?.classList.toggle("looping", state.loop);
      break;
    case "KeyS":                       // 현재 문장 통째로 저장
      if (state.idx >= 0) saveCard(state.lines[state.idx].orig.split(/\s+/)[0] || "—");
      break;
    case "Equal":
      cfg.fontSize = Math.min(48, cfg.fontSize + 2);
      browser.storage.local.set({ fontSize: cfg.fontSize });
      break;
    case "Minus":
      cfg.fontSize = Math.max(12, cfg.fontSize - 2);
      browser.storage.local.set({ fontSize: cfg.fontSize });
      break;
    case "ArrowLeft":
      if (state.idx > 0 && video) video.currentTime = state.lines[state.idx - 1].start;
      break;
    case "ArrowRight":
      if (video && state.idx >= 0 && state.idx < state.lines.length - 1)
        video.currentTime = state.lines[state.idx + 1].start;
      break;
    default:
      return;
  }
  e.preventDefault();
});

function addButton() {
  if ($("#ytdual-bar")) return;
  const bar = make("div", { id: "ytdual-bar" }, [
    make("button", {
      id: "ytdual-btn-toggle", title: "이중 자막 켜기/끄기 (Alt+Y)", text: "자막",
      on: { click: toggle },
    }),
    make("button", {
      id: "ytdual-btn-opts", title: "설정", text: "⚙",
      on: { click: () => browser.runtime.sendMessage({ type: "ytdual-open-options" }) },
    }),
  ]);
  document.body.appendChild(bar);
  syncBar();
}

function syncBar() {
  $("#ytdual-btn-toggle")?.classList.toggle("on", state.active);
}

let lastId = null;
function watchNavigation() {
  const id = currentVideoId();
  if (id === lastId) return;
  lastId = id;
  stop();
  if (id) {
    addButton();
    if (cfg.autoStart) start();
  }
}

(async function init() {
  await loadConfig();
  browser.storage.onChanged.addListener(async () => {
    await loadConfig();
    applyColors();
    state.idx = -2;
  });

  window.addEventListener("yt-navigate-finish", watchNavigation);
  setInterval(watchNavigation, 700);
  setInterval(flushQueue, 8000);        // 실패분 주기적 재전송
  window.addEventListener("resize", positionOverlay);
  watchNavigation();
})();
