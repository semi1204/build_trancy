
let overlayEl = null;

function findPlayer() {
  // TODO: YouTube 플레이어 컨테이너(#movie_player)를 DOM에서 조회해 반환. 로드 타이밍상 없으면 null.
  throw new Error("unimplemented");
}

function mountOverlay(player) {
  // TODO: overlayEl이 이미 있으면 그대로 반환(불변식 1: 오버레이 최대 1개).
  throw new Error("unimplemented");
}

function observeCaptions(onText) {
  // TODO: 네이티브 자막 영역(.ytp-caption-window-container 계열)을 MutationObserver로 감시
  throw new Error("unimplemented");
}

function render(text) {
  // TODO: overlayEl.textContent에 text 반영. 빈 문자열이면 오버레이 숨김(display:none 토글).
  throw new Error("unimplemented");
}

// TODO: 진입점 와이어링 — findPlayer 폴링/대기 → mountOverlay → observeCaptions(rende
