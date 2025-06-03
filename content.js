
let overlayEl = null;

function findPlayer() {
  return document.getElementById("movie_player");
}

function mountOverlay(player) {
  if (overlayEl && overlayEl.isConnected) return overlayEl; // I1
  overlayEl = document.createElement("div");
  overlayEl.className = "trancy-overlay";
  overlayEl.style.display = "none";
  player.appendChild(overlayEl);
  return overlayEl;
}

function observeCaptions(onText) {
  let lastText = "";
  const observer = new MutationObserver(() => {
    const segs = document.querySelectorAll(".ytp-caption-segment"); // I2: 읽기만
    const text = Array.from(segs).map((s) => s.textContent).join(" ").trim();
    if (text !== lastText) {
      lastText = text;
      onText(text);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
}

function render(text) {
  if (!overlayEl) return;
  overlayEl.textContent = text;
  overlayEl.style.display = text ? "" : "none";
}

(function main() {
  try {
    let observing = false;
    function setup() {
      const player = findPlayer();
      if (!player) return false;
      mountOverlay(player);
      if (!observing) {
        observeCaptions(render); // I5: 문서당 1개
        observing = true;
      }
      return true;
    }
    const poll = setInterval(() => {
      if (setup()) clearInterval(poll);
    }, 500);
    window.addEventListener("yt-navigate-finish", () => {
      try {
        setup();
      } catch (e) {
      }
    });
  } catch (e) {
  }
})();
