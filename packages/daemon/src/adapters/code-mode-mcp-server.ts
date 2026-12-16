// workspaces-q0ygw.5: Standalone stdio JSON-RPC 2.0 MCP server exposing the read-only `openrig_code_exec` tool
// for Codex and Agy seats when Code Mode is enabled.
// Compiled to `dist/adapters/code-mode-mcp-server.js` (zero external MCP SDK dependencies).
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { CODE_MODE_LIMITS, type CodeModeExecutorPort } from "../domain/code-mode-exec/ports.js";
import { NodeCodeModeExecutor } from "./code-mode-executor.js";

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
    "Run a short read-only JavaScript snippet inside a confined OpenRig workspace sandbox with async `ws` helpers " +
    "(`ws.readText`, `ws.listFiles`, `ws.grep`, `ws.gitRead`, `ws.rigRead`) to batch multi-file reads, searches, " +
    "and git/rig inspections in a single turn. Strictly read-only (no writes, no shell, no network, no secrets).",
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
}

export function parseCodeModeMcpServerArgs(argv: readonly string[]): CodeModeMcpServerArgs {
  let workspaceRoot: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === undefined) throw new Error(`missing argument at index ${String(i)}`);
    if (flag === "--workspace") {
      const value = argv[++i];
      if (!value) throw new Error("--workspace requires a path value");
      workspaceRoot = value;
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw new Error("--workspace must be an absolute path");
  }
  return { workspaceRoot };
}

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

export async function handleCodeModeMcpMessage(
  msg: JsonRpcRequest,
  workspaceRoot: string,
  executor: CodeModeExecutorPort,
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

  const executor = new NodeCodeModeExecutor();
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
      const response = await handleCodeModeMcpMessage(parsed as JsonRpcRequest, args.workspaceRoot, executor);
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
