"use strict";

// workspaces-q0ygw.5: Isolated read-only Code Mode worker launched under Node's `--permission` model (C3).
// - Layer 2 (C3): Fail-closed permission-model startup check (refuses if inactive or write/child/worker/root-read/cwd-read granted)
//   plus `--disallow-code-generation-from-strings`. Documented C3 residual: network sockets and same-UID `process.kill`.
// - Layer 3 & 4 (C4/C5): All `ws.*` capabilities (readText, listFiles, grep, gitRead, rigRead) relay over IPC
//   to the parent host executor, which enforces O_RDONLY|O_NOFOLLOW|O_NONBLOCK+fstat+/proc/self/fd readlink +
//   secret denylist (C4), the in-process confined git reader with no git process (q0ygw.9b), and the closed
//   rigRead allowlist + redaction (C5) outside the worker.
// - Null-prototype node:vm context with codeGeneration { strings: false, wasm: false }, frozen ws + bounded console (16 KiB cap).
//
// Zero external dependencies (Node built-ins only) so `--allow-fs-read` is scoped strictly to this script alone.

/** @param {string} spec */
const loadBuiltin = (spec) => (
  typeof process.getBuiltinModule === "function"
    ? process.getBuiltinModule(spec)
    : module.require(spec)
);

// C3: Fail closed IMMEDIATELY if Node's permission model is inactive or over-broad (including workspace fs.read).
function assertPermissionModelActive() {
  const perm = process.permission;
  const cwd = typeof process.cwd === "function" ? process.cwd() : "/";
  if (
    typeof perm !== "object" ||
    perm === null ||
    typeof perm.has !== "function" ||
    perm.has("fs.write") ||
    perm.has("child") ||
    perm.has("worker") ||
    perm.has("fs.read", "/") ||
    perm.has("fs.read", cwd)
  ) {
    process.stderr.write(
      "code_mode_permission_model_inactive: Node --permission model with worker-script-only fs.read and no workspace-read/write/child/worker is required\n",
    );
    process.exit(78);
  }
}

assertPermissionModelActive();

/** @type {typeof import("node:vm")} */
const vm = loadBuiltin("node:vm");

const DEFAULT_MAX_OUTPUT_BYTES = 16_384;

/**
 * @typedef {object} BridgeWaiter
 * @property {(value: unknown) => void} resolve
 * @property {(error: Error) => void} reject
 */

/** Keyed by the id sent to the host; a reply names its request by the same id, unchecked.
 * @type {Map<unknown, BridgeWaiter>} */
const pendingBridge = new Map();
let nextBridgeId = 1;

/**
 * @param {string} kind
 * @param {Record<string, unknown>} payload
 * @returns {Promise<unknown>}
 */
function callHostBridge(kind, payload) {
  return new Promise((resolve, reject) => {
    if (typeof process.send !== "function") {
      reject(new Error("host_bridge_unavailable"));
      return;
    }
    const id = nextBridgeId++;
    pendingBridge.set(id, { resolve, reject });
    process.send({ type: "bridge_req", id, kind, payload });
  });
}

/** @param {unknown} value */
function serializeResult(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/**
 * @param {unknown} msg
 * @returns {msg is Record<string, unknown>}
 */
function isMessageRecord(msg) {
  return typeof msg === "object" && msg !== null;
}

/** @param {Record<string, unknown>} msg */
async function runCodeMessage(msg) {
  const timeoutMs = typeof msg["timeoutMs"] === "number" ? msg["timeoutMs"] : 10_000;
  const maxOutputBytes =
    typeof msg["maxOutputBytes"] === "number" && Number.isFinite(msg["maxOutputBytes"]) && msg["maxOutputBytes"] > 0
      ? Math.floor(msg["maxOutputBytes"])
      : DEFAULT_MAX_OUTPUT_BYTES;
  const code = msg["code"];

  /** @type {string[]} */
  const logs = [];
  let logBytes = 0;
  let truncated = false;

  /** @param {unknown[]} parts */
  const appendLog = (...parts) => {
    const line = parts.map((p) => (typeof p === "string" ? p : (() => {
      try { return JSON.stringify(p); } catch { return String(p); }
    })())).join(" ");
    const b = Buffer.byteLength(line, "utf8");
    if (logBytes + b > maxOutputBytes) {
      truncated = true;
      const remaining = Math.max(0, maxOutputBytes - logBytes);
      if (remaining > 0) {
        logs.push(Buffer.from(line, "utf8").subarray(0, remaining).toString("utf8"));
        logBytes = maxOutputBytes;
      }
      return;
    }
    logs.push(line);
    logBytes += b;
  };

  const ws = Object.freeze({
    /** @param {unknown} relPath */
    readText: (relPath) => callHostBridge("readText", { relPath }),
    /** @param {unknown} relDir */
    listFiles: (relDir) => callHostBridge("listFiles", { relDir: relDir ?? "." }),
    /**
     * @param {unknown} pattern
     * @param {unknown} relDir
     */
    grep: (pattern, relDir) => callHostBridge("grep", { pattern, relDir: relDir ?? "." }),
    /** @param {unknown} args */
    gitRead: (args) => callHostBridge("gitRead", { args }),
    /** @param {unknown} args */
    rigRead: (args) => callHostBridge("rigRead", { args }),
  });

  const safeConsole = Object.freeze({
    log: appendLog,
    info: appendLog,
    warn: appendLog,
    error: appendLog,
  });

  const sandbox = Object.create(null);
  sandbox.ws = ws;
  sandbox.console = safeConsole;

  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  try {
    const wrapped = `(async () => {\n"use strict";\n${code}\n})()`;
    const script = new vm.Script(wrapped, { filename: "openrig-code-exec.js" });
    const promise = script.runInContext(context, { timeout: timeoutMs });
    const rawValue = await promise;
    let value = serializeResult(rawValue);
    const valStr = JSON.stringify(value) || "";
    const remainingForVal = Math.max(0, maxOutputBytes - logBytes);
    if (Buffer.byteLength(valStr, "utf8") > remainingForVal) {
      truncated = true;
      value = Buffer.from(valStr, "utf8").subarray(0, remainingForVal).toString("utf8");
    }
    if (typeof process.send === "function") {
      process.send({ type: "exec_result", ok: true, value, logs, truncated });
    }
  } catch (err) {
    if (typeof process.send === "function") {
      process.send({
        type: "exec_result",
        ok: false,
        code: "runtime_error",
        error: err instanceof Error ? err.message : String(err),
        logs,
      });
    }
  }
}

process.on("message", (msg) => {
  if (!isMessageRecord(msg)) return;
  if (msg["type"] === "bridge_res") {
    const waiter = pendingBridge.get(msg["id"]);
    if (!waiter) return;
    pendingBridge.delete(msg["id"]);
    if (msg["ok"]) waiter.resolve(msg["value"]);
    else waiter.reject(new Error(String(msg["error"] || "bridge_denied")));
    return;
  }
  if (msg["type"] === "exec") {
    void runCodeMessage(msg).finally(() => {
      process.exit(0);
    });
  }
});
