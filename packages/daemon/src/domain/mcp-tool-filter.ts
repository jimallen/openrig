// HarnessTax U8 F1: pure domain JSON-RPC tool-filter rules for the Claude Code
// stdio MCP proxy. Zero `node:fs` or `node:child_process` imports.
//
// Security contract:
// - `tools/list` responses from the target MCP server are filtered so ONLY tools
//   whose `name` is in `allowedTools` are ever offered to the model.
// - `tools/call` requests from the client for any tool NOT in `allowedTools` are
//   rejected immediately with JSON-RPC `-32601` and NEVER forwarded to the target server.
// - Notifications and other JSON-RPC methods (`initialize`, `ping`, etc.) pass through.

export type JsonRpcId = string | number;

export interface JsonRpcObject {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
  [key: string]: unknown;
}

export type ClientFilterDecision =
  | { readonly kind: "forward"; readonly trackToolsListId?: JsonRpcId }
  | { readonly kind: "reject"; readonly response: JsonRpcObject };

export function parseJsonRpcObject(raw: unknown): JsonRpcObject | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as JsonRpcObject;
}

/**
 * Decide whether a single client->server JSON-RPC message may be forwarded to the target server.
 * Any `tools/call` naming a tool outside `allowedTools` is refused immediately.
 */
export function filterMcpClientMessage(
  msg: JsonRpcObject,
  allowedTools: ReadonlySet<string>,
): ClientFilterDecision {
  if (msg.method === "tools/call") {
    const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : null;
    const toolName = typeof params?.["name"] === "string" ? params["name"] : "";
    if (!toolName || !allowedTools.has(toolName)) {
      return {
        kind: "reject",
        response: {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: {
            code: -32601,
            message: `Tool "${toolName || "(unnamed)"}" is not enabled for this OpenRig seat`,
          },
        },
      };
    }
    return { kind: "forward" };
  }
  if (msg.method === "tools/list" && (typeof msg.id === "string" || typeof msg.id === "number")) {
    return { kind: "forward", trackToolsListId: msg.id };
  }
  return { kind: "forward" };
}

/**
 * Filter a single server->client JSON-RPC message.
 * When `msg.id` matches a tracked `tools/list` request, removes every tool whose name
 * is not in `allowedTools` (fail-closed if an item is malformed or lacks a string name).
 */
export function filterMcpServerMessage(
  msg: JsonRpcObject,
  pendingToolsListIds: Set<JsonRpcId>,
  allowedTools: ReadonlySet<string>,
): JsonRpcObject {
  if ((typeof msg.id === "string" || typeof msg.id === "number") && pendingToolsListIds.has(msg.id)) {
    pendingToolsListIds.delete(msg.id);
    const result = msg.result;
    if (result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result["tools"])) {
      const filteredTools = (result["tools"] as unknown[]).filter((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
        const name = (entry as Record<string, unknown>)["name"];
        return typeof name === "string" && allowedTools.has(name);
      });
      return {
        ...msg,
        result: {
          ...result,
          tools: filteredTools,
        },
      };
    }
  }
  return msg;
}
