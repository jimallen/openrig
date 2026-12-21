// workspaces-q0ygw.5: Runtime-agnostic Code Mode capability & driver classification.
// - claude-code -> native_claude (CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, requires claude_config_dir, incompatible with remote_control)
// - codex       -> native_codex  (Codex's own code mode: its `exec` tool, served by codex-code-mode-host; workspaces-vf4pb.4)
// - agy         -> mcp_code_exec (projects read-only openrig_code_mode stdio MCP server exposing openrig_code_exec)
// - pi          -> pi_code_exec  (projects Pi extension openrig-core/pi/code-mode-extension.cjs guarded by pi/rig-body-guard.cjs)
// - terminal, stub, omp, unknown -> null (unsupported, fail closed)

export type CodeModeDriver = "native_claude" | "native_codex" | "mcp_code_exec" | "pi_code_exec";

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
      return "native_codex";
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
 * Keeps an explicit false (a pinned opt-out, workspaces-2cmxa) and removes codeMode only when nothing is pinned, so those launches
 * remain byte-identical.
 */
export function applyCodeModeToLaunch<T extends { codeMode?: boolean | undefined }>(binding: T, codeMode: boolean | undefined): T {
  // workspaces-2cmxa: true pins Code Mode on, false pins it off (an explicit opt-out), undefined pins nothing.
  if (codeMode !== undefined) return { ...binding, codeMode };
  if (binding.codeMode === undefined) return binding;
  const copy = { ...binding };
  delete copy.codeMode;
  return copy;
}

/** The Codex feature that runs Codex's native code mode: with it off, Codex says Code Mode "will fail closed"
 *  (measured, Codex 0.178.0). It is on by default; a code_mode seat pins it so a profile cannot turn it off. */
export const CODEX_NATIVE_CODE_MODE_FEATURE = "code_mode_host";

/**
 * Render a Codex seat's native code mode pin: ' --enable code_mode_host' for a Code Mode launch (Codex's own code mode; no openrig
 * MCP server is attached, since inside Codex's exec tool an MCP tool is deferred and was never called, workspaces-vf4pb.4);
 * ' --disable code_mode_host' for an explicit opt-out (workspaces-2cmxa: Codex 0.178.0 runs code_mode_host by default, so pinning
 * nothing would leave an opted-out seat in Code Mode; the flag was verified with 'codex --help' and
 * 'codex --disable code_mode_host features list'); and '' when nothing is pinned, so those launches stay byte-identical.
 */
export function renderCodexNativeCodeModeArg(codeMode: boolean | undefined): string {
  if (codeMode === true) return " --enable " + CODEX_NATIVE_CODE_MODE_FEATURE;
  if (codeMode === false) return " --disable " + CODEX_NATIVE_CODE_MODE_FEATURE;
  return "";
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
