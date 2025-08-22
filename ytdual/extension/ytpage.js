


const YTDUAL_PAGE_REQ = "ytdual-get-page-data";
const YTDUAL_PAGE_RES = "ytdual-page-data";
const YTDUAL_PAGE_CANCEL = "ytdual-cancel-page-data";

const PAGE_POLL_MS = 4000;
const POLL_STEP_MS = 50;


function inferVideoId() {
  return new URLSearchParams(location.search).get("v") || undefined;
}

function readPlayerResponse(videoId) {
  const p = window.ytInitialPlayerResponse;
  return p?.videoDetails?.videoId === videoId ? p : null;    // I28
}

async function runtimeTracks(videoId, signal) {
  const deadline = Date.now() + PAGE_POLL_MS;
  let seen = [];                 // I29: pot 이 없어도 본 것은 그대로 실어 보낸다
  let why = "no-player";
  for (;;) {
    if (signal?.aborted) return { tracks: [], reason: "cancelled" };
    if (inferVideoId() !== videoId) return { tracks: [], reason: "video-changed" };

    const p = document.querySelector("#movie_player");
    const raw = typeof p?.getAudioTrack === "function" ? p.getAudioTrack()?.captionTracks : null;
    if (!Array.isArray(raw) || !raw.length) {
      why = p ? "no-tracks" : "no-player";
    } else {
      seen = raw.map((t) => {
        const url = t.url || t.baseUrl || "";
        let hasPot = false;
        try { hasPot = new URL(url, location.href).searchParams.has("pot"); } catch {}
        return {
          url, baseUrl: t.baseUrl, languageCode: t.languageCode,
          vssId: t.vssId, kind: t.kind, trackName: t.trackName,
          translatedLanguage: t.translatedLanguage, hasPot,
        };
      });
      if (seen.some((t) => t.hasPot)) return { tracks: seen, reason: "ok" };
      why = "no-pot";
    }

    if (Date.now() >= deadline) {
      return { tracks: seen, reason: why === "no-player" ? "timeout" : why };
    }
    await new Promise((r) => setTimeout(r, POLL_STEP_MS));
  }
}

async function collectPageData(signal) {
  const videoId = inferVideoId();
  const blank = { videoId: videoId || "", title: "", tracks: [], player: null, client: "" };
  if (!videoId) return { ...blank, reason: "no-player" };
  if (signal?.aborted) return { ...blank, reason: "cancelled" };

  const { tracks, reason } = await runtimeTracks(videoId, signal);
  if (signal?.aborted) return { ...blank, reason: "cancelled" };
  if (inferVideoId() !== videoId) return { ...blank, reason: "video-changed" };

  const player = readPlayerResponse(videoId);
  return {
    videoId,
    title: player?.videoDetails?.title || "",
    tracks,
    player,
    client: window.ytcfg?.get?.("INNERTUBE_CLIENT_NAME") || "WEB",
    reason,
  };
}

function installBridge() {
  const pending = new Map();
  document.addEventListener(YTDUAL_PAGE_CANCEL, (event) => {
    if (typeof event.detail === "string") pending.get(event.detail)?.abort();
  });
  document.addEventListener(YTDUAL_PAGE_REQ, (event) => {
    const requestId = typeof event.detail === "string" ? event.detail : "";
    if (!requestId || pending.has(requestId)) return;
    const ctl = new AbortController();
    pending.set(requestId, ctl);
    collectPageData(ctl.signal)
      .catch((e) => ({
        videoId: "", title: "", tracks: [], player: null, client: "",
        reason: "no-player", error: String((e && e.message) || e),
      }))
      .then((data) => {
        if (ctl.signal.aborted) return;
        const responseEvent = `${YTDUAL_PAGE_RES}:${requestId}`;
        document.dispatchEvent(new CustomEvent(responseEvent, { detail: JSON.stringify(data) }));
      })
      .finally(() => pending.delete(requestId));
  });
}

installBridge();
