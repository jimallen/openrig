// workspaces-q0ygw.5: Standalone stdio JSON-RPC 2.0 MCP server exposing the read-only `openrig_code_exec` tool
// for Codex and Agy seats when Code Mode is enabled.
// Compiled to `dist/adapters/code-mode-mcp-server.js` (zero external MCP SDK dependencies).
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { CODE_MODE_LIMITS, type CodeModeExecutorPort } from "../domain/code-mode-exec/ports.js";
import { NodeCodeModeExecutor } from "./code-mode-executor.js";
import { ownedCodeModeWorktrees } from "./code-mode-owned-worktrees.js";
import {
  codeModeTelemetryContextFromEnv,
  reportCodeModeExecInvocation,
  type ReportCodeModeExecInput,
} from "./code-mode-telemetry-reporter.js";

export const OPENRIG_CODE_EXEC_TOOL_NAME = "openrig_code_exec";
export const OPENRIG_CODE_MODE_MCP_SERVER_NAME = "openrig_code_mode";

export interface CodeModeMcpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, { readonly type: string; readonly description: string }>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
}

export const OPENRIG_CODE_EXEC_TOOL_SPEC: CodeModeMcpToolSpec = {
  name: OPENRIG_CODE_EXEC_TOOL_NAME,
  description:
    "Run short read-only JavaScript to batch workspace reads, searches, and git/rig inspections. " +
    "No writes, shell, network, or secrets. Paths address the seat root; for a seat in <repository>/.workspaces/<seat>, also that repository " +
    "and its .rig-worktrees trees; and, when seat identity is projected, its owned worktrees. Relative paths start at the seat root.\n" +
    'ws.readText(path: string) — read one file; example: await ws.readText("README.md")\n' +
    'ws.listFiles(dir?: string) — list files; example: await ws.listFiles(".")\n' +
    'ws.grep(pattern: string, dir?: string) — search files; example: await ws.grep("needle", ".")\n' +
    'ws.listFiles gives at most 2000 files and ws.grep at most 500 matches, from files up to 256 KiB. When one stopped at a limit or passed ' +
    'something over, the result has incompleteReads beside the value: truncated and limit, and what was skipped by reason. ' +
    'With truncated true, name a smaller directory.\n' +
    'ws.gitRead(args: string[]) — read confined git state; example: await ws.gitRead(["status", "--porcelain"]); it takes one array of string arguments, ' +
    'status needs --porcelain or -s (the long format is not read), and it reads the repository of the seat, ' +
    'or the one a leading -C names: ["-C", "../../.rig-worktrees/<name>", "log", "--oneline"]\n' +
    'ws.rigRead(args: string[]) — run an allowlisted read-only rig query; example: await ws.rigRead(["ps"])',
  inputSchema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description: `Async JavaScript body (max ${String(CODE_MODE_LIMITS.maxCodeBytes)} bytes). Return a JSON-serializable summary.`,
      },
      timeoutMs: {
        type: "number",
        description: `Optional timeout in milliseconds (${String(CODE_MODE_LIMITS.minTimeoutMs)}..${String(CODE_MODE_LIMITS.maxTimeoutMs)}, default ${String(CODE_MODE_LIMITS.defaultTimeoutMs)}).`,
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
};

export interface CodeModeMcpServerArgs {
  readonly workspaceRoot: string;
  readonly sessionName?: string | undefined;
}

export function parseCodeModeMcpServerArgs(argv: readonly string[]): CodeModeMcpServerArgs {
  let workspaceRoot: string | undefined;
  let sessionName: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === undefined) throw new Error(`missing argument at index ${String(i)}`);
    if (flag === "--workspace") {
      const value = argv[++i];
      if (!value) throw new Error("--workspace requires a path value");
      workspaceRoot = value;
    } else if (flag === "--seat") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--seat requires a value");
      sessionName = value || undefined;
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw new Error("--workspace must be an absolute path");
  }
  return sessionName ? { workspaceRoot, sessionName } : { workspaceRoot };
}

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

export interface HandleCodeModeMcpOpts {
  /** Best-effort fire-and-forget telemetry sink for real `openrig_code_exec` invocations (never blocks or throws). */
  readonly reportTelemetry?: (input: ReportCodeModeExecInput) => unknown;
  readonly runtime?: string | null | undefined;
}

export async function handleCodeModeMcpMessage(
  msg: JsonRpcRequest,
  workspaceRoot: string,
  executor: CodeModeExecutorPort,
  opts?: HandleCodeModeMcpOpts,
): Promise<Record<string, unknown> | null> {
  const id = msg.id;
  if (msg.method === "notifications/initialized") return null;

  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: OPENRIG_CODE_MODE_MCP_SERVER_NAME, version: "1.0.0" },
      },
    };
  }

  if (msg.method === "ping") {
    return { jsonrpc: "2.0", id: id ?? null, result: {} };
  }

  if (msg.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: { tools: [OPENRIG_CODE_EXEC_TOOL_SPEC] },
    };
  }

  if (msg.method === "tools/call") {
    const params = msg.params ?? {};
    const name = params["name"];
    if (name !== OPENRIG_CODE_EXEC_TOOL_NAME) {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: -32601, message: `Unknown tool: ${String(name)}` },
      };
    }
    const toolArgs = (params["arguments"] ?? {}) as Record<string, unknown>;
    const code = toolArgs["code"];
    const timeoutMs = typeof toolArgs["timeoutMs"] === "number" ? toolArgs["timeoutMs"] : undefined;
    if (typeof code !== "string") {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ ok: false, code: "ast_guard_blocked", error: "arguments.code must be a string" }) }],
        },
      };
    }
    const execResult = await executor.execute({ code, workspaceRoot, timeoutMs });
    if (opts?.reportTelemetry) {
      try {
        const pending = opts.reportTelemetry({
          result: execResult,
          ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
        });
        void Promise.resolve(pending).catch(() => undefined);
      } catch {
        // Telemetry reporting is best-effort and must never fail or delay tool execution.
      }
    }
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        isError: !execResult.ok,
        content: [{ type: "text", text: JSON.stringify(execResult) }],
      },
    };
  }

  if (id === undefined) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  };
}

export async function runCodeModeMcpServer(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let args: CodeModeMcpServerArgs;
  try {
    args = parseCodeModeMcpServerArgs(argv);
  } catch (err) {
    process.stderr.write(`[openrig-code-mode-mcp] ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const seat = args.sessionName;
  const executor = new NodeCodeModeExecutor({ ownedWorktreeRoots: (root) => ownedCodeModeWorktrees(root, seat) });
  const envTelemetry = codeModeTelemetryContextFromEnv(process.env);
  const telemetryContext = {
    ...envTelemetry,
    ownerSession: seat ?? envTelemetry.ownerSession,
    runtime: envTelemetry.runtime ?? "agy",
  };
  const mcpOpts: HandleCodeModeMcpOpts = {
    runtime: telemetryContext.runtime,
    reportTelemetry: (input) => reportCodeModeExecInvocation(input, { context: telemetryContext }),
  };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const writeResponse = (payload: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  let chain = Promise.resolve();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as Record<string, unknown>)["method"] !== "string") {
      return;
    }
    chain = chain.then(async () => {
      const response = await handleCodeModeMcpMessage(parsed as JsonRpcRequest, args.workspaceRoot, executor, mcpOpts);
      if (response) writeResponse(response);
    });
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => {
      void chain.finally(() => { resolve(); });
    });
  });
  return 0;
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  void runCodeModeMcpServer().then((code) => {
    process.exitCode = code;
  });
}
