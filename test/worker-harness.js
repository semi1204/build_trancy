import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const WORKER_JS = fileURLToPath(
  new URL("../ytdual/worker/src/index.js", import.meta.url),
);

const EPILOGUE = `
;globalThis.__ytdualWorker__ = {
  clausePieces,
  packByCap,
  packToK,
  splitLine,
  splitTransToK,
  groupSegments,
  splitBySentence,
  buildPayload,
  enforceShortLines,
  translateAll,
  MAX_LINE_CHARS,
  BATCH,
  SYSTEM,
  LLM_MODEL,
  REASONING,
};
`;

function makeSandbox() {
  const sandbox = {
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Response: globalThis.Response,
    Request: globalThis.Request,
    Headers: globalThis.Headers,
    FormData: globalThis.FormData,
    URL,
    setTimeout,
    clearTimeout,
    fetch: () => Promise.reject(new Error("테스트에서 네트워크 금지")),
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

export function loadWorker() {
  const raw = readFileSync(WORKER_JS, "utf8");
  if (!raw.includes("export default {")) {
    throw new Error("index.js 에 `export default {` 가 없다 — 하네스를 갱신하세요");
  }
  const src = raw.replace("export default {", "const __workerDefault = {");

  const sandbox = makeSandbox();
  vm.createContext(sandbox);
  new vm.Script(src + EPILOGUE, { filename: "worker/index.js" }).runInContext(sandbox);

  const api = sandbox.__ytdualWorker__;
  if (!api) throw new Error("에필로그가 붙지 않았다 — index.js 구조가 바뀌었나?");
  return api;
}
