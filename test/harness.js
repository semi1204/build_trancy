import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const CONTENT_JS = fileURLToPath(
  new URL("../ytdual/extension/content.js", import.meta.url),
);

const EPILOGUE = `
;globalThis.__ytdual__ = {
  get state() { return state; },
  set state(v) { state = v; },
  get cfg() { return cfg; },
  set cfg(v) { cfg = v; },
  mergeTranslated,
  seedRawLines,
  findLine,
  sliceBalancedJSON,
  parseJson3Segments,
  normalizeSegments,
  makeJobs,
  pickJob,
  splitJobAt,
  isPlayingJob,
  chooseSource,
  panelTrack,
  pickTrack,
  runtimeUrlFor,
  parseTimestamp,
  requestPageData,
  get document() { return document; },
};
`;

function makeSandbox() {
  const noop = () => {};
  let uuidSeq = 0;
  const el = {
    classList: { add: noop, remove: noop, contains: () => false },
    style: {},
    remove: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
    append: noop,
    appendChild: noop,
  };
  const sandbox = {
    console,
    CustomEvent: class {
      constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
    },
    crypto: {
      randomUUID: () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, "0")}`,
    },
    performance: { now: () => 0 },
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
    fetch: () => Promise.reject(new Error("테스트에서 네트워크 금지")),
    document: {
      documentElement: el,
      body: el,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ ...el, dataset: {}, textContent: "" }),
      createDocumentFragment: () => ({ append: noop }),
      addEventListener: noop,
    },
    location: { href: "https://www.youtube.com/", search: "" },
    navigator: { userAgent: "node" },
    browser: {
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener: noop },
      },
      runtime: { sendMessage: async () => ({}), onMessage: { addListener: noop } },
    },
  };
  sandbox.addEventListener = noop;
  sandbox.removeEventListener = noop;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 720;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

export function loadContent(overrides = {}) {
  const src = readFileSync(CONTENT_JS, "utf8");
  const sandbox = Object.assign(makeSandbox(), overrides);
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  new vm.Script(src + EPILOGUE, { filename: "content.js" }).runInContext(sandbox);
  const api = sandbox.__ytdual__;
  if (!api) throw new Error("에필로그가 붙지 않았다 — content.js 구조가 바뀌었나?");
  return api;
}
