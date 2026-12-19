// workspaces-q0ygw.5: Runtime-agnostic Code Mode capability & driver classification.
// - claude-code -> native_claude (CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, requires claude_config_dir, incompatible with remote_control)
// - codex, agy  -> mcp_code_exec (projects read-only openrig_code_mode stdio MCP server exposing openrig_code_exec)
// - pi          -> pi_code_exec  (projects Pi extension openrig-core/pi/code-mode-extension.cjs guarded by pi/rig-body-guard.cjs)
// - terminal, stub, omp, unknown -> null (unsupported, fail closed)

export type CodeModeDriver = "native_claude" | "mcp_code_exec" | "pi_code_exec";

export const CODE_MODE_SUPPORTED_RUNTIMES: readonly string[] = [
  "claude-code",
  "codex",
  "pi",
  "agy",
];

export function codeModeDriverOf(runtime: string | null | undefined): CodeModeDriver | null {
  switch (runtime) {
    case "claude-code":
      return "native_claude";
    case "codex":
    case "agy":
      return "mcp_code_exec";
    case "pi":
      return "pi_code_exec";
    default:
      return null;
  }
}

export function supportsCodeMode(runtime: string | null | undefined): boolean {
  return codeModeDriverOf(runtime) !== null;
}

/**
 * Apply the resolved effective Code Mode boolean to a launch binding.
 * Deletes `codeMode` when false so undeclared launches remain byte-identical.
 */
export function applyCodeModeToLaunch<T extends { codeMode?: boolean | undefined }>(binding: T, codeMode: boolean): T {
  if (codeMode) return { ...binding, codeMode: true };
  if (binding.codeMode === undefined) return binding;
  const copy = { ...binding };
  delete copy.codeMode;
  return copy;
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Render Codex's `-c 'mcp_servers.openrig_code_mode=...'` CLI override when Code Mode is active.
 * Returns `""` when `codeMode !== true` so standard Codex launches remain byte-identical.
 */
export function renderCodexCodeModeMcpArg(
  codeMode: boolean | undefined,
  opts: {
    readonly nodeBinary: string;
    readonly mcpServerPath: string;
    readonly workspaceRoot: string;
    readonly sessionName?: string | undefined;
    readonly quote: (value: string) => string;
  },
): string {
  if (codeMode !== true) return "";
  const args = [opts.mcpServerPath, "--workspace", opts.workspaceRoot];
  if (opts.sessionName) args.push("--seat", opts.sessionName);
  const argsToml = args.map(escapeTomlString).join(",");
  const inline = `mcp_servers.openrig_code_mode={command=${escapeTomlString(opts.nodeBinary)},args=[${argsToml}],enabled_tools=["openrig_code_exec"]}`;
  return ` -c ${opts.quote(inline)}`;
}

/**
 * Merge the read-only `openrig_code_mode` MCP server entry into an Agy `mcp_config.json` document.
 * Preserves any existing disabled-ambient entries in `existingJson`.
 */
export function buildAgyCodeModeMcpConfigJson(
  existingJson: string | null,
  opts: {
    readonly nodeBinary: string;
    readonly mcpServerPath: string;
    readonly workspaceRoot: string;
  },
): string {
  let base: Record<string, unknown> = {};
  if (existingJson && existingJson.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(existingJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  }
  const existingServers =
    base["mcpServers"] && typeof base["mcpServers"] === "object" && !Array.isArray(base["mcpServers"])
      ? { ...(base["mcpServers"] as Record<string, unknown>) }
      : {};
  existingServers["openrig_code_mode"] = {
    command: opts.nodeBinary,
    args: [opts.mcpServerPath, "--workspace", opts.workspaceRoot],
  };
  return `${JSON.stringify({ ...base, mcpServers: existingServers }, null, 2)}\n`;
}

/**
 * Strip any previously projected `openrig_code_mode` entry from an Agy `mcp_config.json` document
 * when Code Mode is toggled off. Returns `null` when no change is needed so untouched launches stay byte-identical.
 */
export function stripAgyCodeModeMcpConfigJson(existingJson: string | null): string | null {
  if (!existingJson || existingJson.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const base = { ...(parsed as Record<string, unknown>) };
  const servers = base["mcpServers"];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
  if (!("openrig_code_mode" in servers)) return null;
  const nextServers = { ...(servers as Record<string, unknown>) };
  delete nextServers["openrig_code_mode"];
  return `${JSON.stringify({ ...base, mcpServers: nextServers }, null, 2)}\n`;
}
