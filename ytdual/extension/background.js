
const DEFAULT_ENDPOINT = "https://sub.example.workers.dev";
const ALLOWED = /^\/api\/(page|subtitle|word|cards)$/;

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "ytdual-open-options") {
    browser.runtime.openOptionsPage();
    return;
  }
  if (!msg || msg.type !== "ytdual-fetch") return;
  return (async () => {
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
  })();
});
