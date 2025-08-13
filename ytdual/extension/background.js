
globalThis.browser ??= globalThis.chrome;

const DEFAULT_ENDPOINT = "http://127.0.0.1:8787";
const ALLOWED = /^\/api\/(page|subtitle|word|cards)$/;

async function proxy(msg) {
  if (!ALLOWED.test(msg.path)) return { ok: false, status: 0, error: "bad path" };
  const { endpoint = DEFAULT_ENDPOINT } = await browser.storage.local.get("endpoint");
  const url = endpoint.replace(/\/+$/, "") + msg.path;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.body),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: e.message };
  }
}

browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "ytdual-open-options") {
    browser.runtime.openOptionsPage();
    return;                       // 응답이 필요 없는 메시지
  }
  if (msg.type !== "ytdual-fetch") return;
  proxy(msg).then(sendResponse);
  return true;                    // 응답이 비동기임을 알린다
});
