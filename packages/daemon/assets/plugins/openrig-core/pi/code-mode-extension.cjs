"use strict";

// workspaces-q0ygw.5: Pi extension registering the read-only `openrig_code_exec` tool when a Pi seat runs in Code Mode.
// Loaded AFTER `pi/rig-body-guard.cjs` (which enforces the shared Acorn 8.19.0 AST guard on `tool_call` as defence in depth).
// Executes scripts through the host NodeCodeModeExecutor (Acorn AST guard + Node --permission worker + C2-C5 host bridge).
//
// Zero external dependencies; Node 22.0-22.2 compatible (`loadLocal` fallback); zero eval/Function identifiers.

// TypeScript leaves module.require out of the type of module in JavaScript, so its call is narrowed.
/** @param {string} spec */
const loadLocal = (spec) => (
  typeof process.getBuiltinModule === "function"
    ? process.getBuiltinModule("node:module").createRequire(__filename)(spec)
    : "require" in module && typeof module.require === "function" ? module.require(spec) : undefined
);

/** @type {typeof import("node:path")} */
const path = loadLocal("node:path");
/** @type {typeof import("node:url")} */
const { pathToFileURL } = loadLocal("node:url");

/**
 * The parts of the Pi API this extension uses.
 * @typedef {{ content: { type: "text", text: string }[], isError: boolean }} PiToolResult
 * @typedef {(toolCallId: string, params: { code?: unknown, timeoutMs?: unknown } | undefined, signal: unknown, onUpdate: unknown, ctx: { cwd?: unknown } | undefined) => Promise<PiToolResult>} PiToolExecute
 * @typedef {{ registerTool?: (tool: typeof TOOL_DEFINITION & { execute: PiToolExecute }) => void }} PiApi
 */

/** @type {Promise<import("../../../../src/domain/code-mode-exec/ports.js").CodeModeExecutorPort> | null} */
let executorPromise = null;
function loadExecutor() {
  if (!executorPromise) {
    const distExecutor = path.resolve(__dirname, "../../../../dist/adapters/code-mode-executor.js");
    executorPromise = import(pathToFileURL(distExecutor).href).then((mod) => new mod.NodeCodeModeExecutor());
  }
  return executorPromise;
}

/** @type {Promise<typeof import("../../../../src/adapters/code-mode-telemetry-reporter.js") | null> | null} */
let reporterPromise = null;
function loadReporter() {
  if (!reporterPromise) {
    const distReporter = path.resolve(__dirname, "../../../../dist/adapters/code-mode-telemetry-reporter.js");
    reporterPromise = import(pathToFileURL(distReporter).href).catch(() => null);
  }
  return reporterPromise;
}

const TOOL_DEFINITION = {
  name: "openrig_code_exec",
  label: "OpenRig Code Mode (read-only)",
  description:
    "Run a short read-only JavaScript snippet inside a confined OpenRig workspace sandbox with async `ws` helpers " +
    "(`ws.readText`, `ws.listFiles`, `ws.grep`, `ws.gitRead`, `ws.rigRead`) to inspect multiple files and git/rig state in one turn. " +
    "Paths start at the seat root; a seat in <repository>/.workspaces/<seat> also reads that repository (../../) and its .rig-worktrees " +
    "trees. `ws.gitRead` takes one array of string arguments, for example ['status', '--porcelain'], with an optional leading " +
    "`-C <repository or tree>`; status needs --porcelain or -s (the long format is not read). " +
    "`ws.listFiles` gives at most 2000 files and `ws.grep` at most 500 matches, from files up to 256 KiB. When one stopped at a limit or " +
    "passed something over, the result has incompleteReads beside the value: truncated and limit, and what was skipped by reason. " +
    "With truncated true, name a smaller directory.",
  parameters: {
    type: "object",
    properties: {
      code: { type: "string", description: "Async JavaScript body (max 65536 bytes). Return a JSON-serializable summary." },
      timeoutMs: { type: "number", description: "Optional timeout in milliseconds (1000..30000, default 10000)." },
    },
    required: ["code"],
    additionalProperties: false,
  },
};

/** @param {PiApi | undefined} pi */
module.exports = function openrigCodeModeExtension(pi) {
  if (!pi || typeof pi.registerTool !== "function") return;
  pi.registerTool({
    ...TOOL_DEFINITION,
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const code = params && typeof params.code === "string" ? params.code : "";
      const timeoutMs = params && typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const workspaceRoot = (ctx && typeof ctx.cwd === "string" && ctx.cwd.length > 0) ? ctx.cwd : process.cwd();
      const executor = await loadExecutor();
      const result = await executor.execute({ code, workspaceRoot, timeoutMs });
      void loadReporter().then((mod) => {
        if (!mod || typeof mod.reportCodeModeExecInvocation !== "function") return;
        const context = mod.codeModeTelemetryContextFromEnv(process.env);
        return mod.reportCodeModeExecInvocation({ result, runtime: context.runtime ?? "pi" }, { context });
      }).catch(() => undefined);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    },
  });
};

module.exports.TOOL_DEFINITION = TOOL_DEFINITION;
