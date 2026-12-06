// Antigravity CLI (`agy`) seat paths, settings/hooks generators, launch command builder,
// sidecar parser, and TUI readiness / attention classifiers.
// Pure helpers (no I/O) so unit tests exercise every launch and status edge deterministically.

import nodePath from "node:path";
import { shellQuote } from "./shell-quote.js";

export const AGY_RUNTIME = "agy" as const;

export interface AgySeatPaths {
  seatDir: string;
  agentsDir: string;
  skillsDir: string;
  hooksPath: string;
  skillsManifestPath: string;
  pluginsManifestPath: string;
  rulesManifestPath: string;
  agentsManifestPath: string;
  mcpConfigPath: string;
  agentsMdPath: string;
  settingsPath: string;
  statusPath: string;
  logPath: string;
}

export interface AgyStatusState {
  version: 1;
  sessionName: string;
  launchId: string;
  ready: boolean;
  pending?: boolean;
  event?: string;
  state?: "busy" | "idle" | "error";
  busy?: boolean;
  conversationId?: string | null;
  transcriptPath?: string | null;
  modelName?: string | null;
  terminationReason?: string;
  fullyIdle?: boolean;
  error?: string;
  updatedAt: string;
  statusUpdatedAt: number;
}

/** Reject path-traversal characters in a session name before turning it into a directory component. */
function safeAgySeatSegment(sessionName: string): string {
  const trimmed = sessionName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error(`Invalid agy session name for state directory: "${sessionName}"`);
  }
  return trimmed;
}

export function agySeatPaths(stateRoot: string, sessionName: string): AgySeatPaths {
  const seatDir = nodePath.join(stateRoot, safeAgySeatSegment(sessionName));
  const agentsDir = nodePath.join(seatDir, ".agents");
  return {
    seatDir,
    agentsDir,
    skillsDir: nodePath.join(agentsDir, "skills"),
    hooksPath: nodePath.join(agentsDir, "hooks.json"),
    skillsManifestPath: nodePath.join(agentsDir, "skills.json"),
    pluginsManifestPath: nodePath.join(agentsDir, "plugins.json"),
    rulesManifestPath: nodePath.join(agentsDir, "rules.json"),
    agentsManifestPath: nodePath.join(agentsDir, "agents.json"),
    mcpConfigPath: nodePath.join(agentsDir, "mcp_config.json"),
    agentsMdPath: nodePath.join(seatDir, "AGENTS.md"),
    settingsPath: nodePath.join(seatDir, "settings.json"),
    statusPath: nodePath.join(seatDir, "status.json"),
    logPath: nodePath.join(seatDir, "agy.log"),
  };
}

export function buildPendingAgyStatusState(
  launchId: string,
  sessionName: string,
  nowMs: number,
  prior?: AgyStatusState | null,
): AgyStatusState {
  return {
    version: 1,
    sessionName,
    launchId,
    ready: false,
    pending: true,
    conversationId: prior?.conversationId ?? null,
    transcriptPath: prior?.transcriptPath ?? null,
    modelName: prior?.modelName ?? null,
    updatedAt: new Date(nowMs).toISOString(),
    statusUpdatedAt: nowMs,
  };
}

export function parseAgyStatusState(raw: string): AgyStatusState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj["version"] !== 1) return null;
    if (typeof obj["launchId"] !== "string" || typeof obj["updatedAt"] !== "string") return null;
    const statusUpdatedAt = typeof obj["statusUpdatedAt"] === "number" && Number.isFinite(obj["statusUpdatedAt"])
      ? obj["statusUpdatedAt"]
      : Date.parse(obj["updatedAt"]);
    if (Number.isNaN(statusUpdatedAt)) return null;
    const stateVal = obj["state"];
    const state = stateVal === "busy" || stateVal === "idle" || stateVal === "error" ? stateVal : undefined;
    return {
      version: 1,
      sessionName: typeof obj["sessionName"] === "string" ? obj["sessionName"] : "",
      launchId: obj["launchId"],
      ready: obj["ready"] === true,
      ...(obj["pending"] === true ? { pending: true } : {}),
      ...(typeof obj["event"] === "string" ? { event: obj["event"] } : {}),
      ...(state ? { state } : {}),
      ...(typeof obj["busy"] === "boolean" ? { busy: obj["busy"] } : {}),
      conversationId: typeof obj["conversationId"] === "string" ? obj["conversationId"] : null,
      transcriptPath: typeof obj["transcriptPath"] === "string" ? obj["transcriptPath"] : null,
      modelName: typeof obj["modelName"] === "string" ? obj["modelName"] : null,
      ...(typeof obj["terminationReason"] === "string" ? { terminationReason: obj["terminationReason"] } : {}),
      ...(typeof obj["fullyIdle"] === "boolean" ? { fullyIdle: obj["fullyIdle"] } : {}),
      ...(typeof obj["error"] === "string" ? { error: obj["error"] } : {}),
      updatedAt: obj["updatedAt"],
      statusUpdatedAt,
    };
  } catch {
    return null;
  }
}

export function buildAgySettingsJson(cwd: string, seatDir: string): string {
  const trustedWorkspaces = [...new Set([cwd, seatDir].filter((p) => p.trim().length > 0))];
  return `${JSON.stringify({ trustedWorkspaces, allowNonWorkspaceAccess: true }, null, 2)}\n`;
}

/** Build a lean-seat customization manifest (`skills.json`, `plugins.json`, `rules.json`, `agents.json`)
 *  that explicitly excludes ambient personal entries from `~/.gemini/config/` not projected into this seat. */
export function buildAgyExcludeManifest(ambientNames: readonly string[], keepNames: ReadonlySet<string> = new Set()): string {
  const exclude = [...new Set(ambientNames.filter((name) => name.trim().length > 0 && !keepNames.has(name)))].sort();
  return `${JSON.stringify({ exclude }, null, 2)}\n`;
}

/** Build a lean-seat `.agents/mcp_config.json` that disables ambient personal MCP servers from
 *  `~/.gemini/config/mcp_config.json` not explicitly allowed for this seat. Returns null if none need disabling. */
export function buildAgyDisabledMcpConfig(ambientMcpJson: string | null, keepServerNames: ReadonlySet<string> = new Set()): string | null {
  if (!ambientMcpJson || ambientMcpJson.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(ambientMcpJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const servers = (parsed as Record<string, unknown>)["mcpServers"];
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
    const disabledEntries: Record<string, { disabled: true }> = {};
    for (const name of Object.keys(servers).sort()) {
      if (!keepServerNames.has(name)) {
        disabledEntries[name] = { disabled: true };
      }
    }
    if (Object.keys(disabledEntries).length === 0) return null;
    return `${JSON.stringify({ mcpServers: disabledEntries }, null, 2)}\n`;
  } catch {
    return null;
  }
}

export function buildAgyHooksJson(opts: {
  hookScriptPath: string;
  statusPath: string;
  launchId: string;
  sessionName: string;
  nodeExecPath?: string;
}): string {
  const nodeBin = opts.nodeExecPath && opts.nodeExecPath.trim().length > 0 ? opts.nodeExecPath : "node";
  const command = [
    shellQuote(nodeBin),
    shellQuote(opts.hookScriptPath),
    "--status",
    shellQuote(opts.statusPath),
    "--launch-id",
    shellQuote(opts.launchId),
    "--session",
    shellQuote(opts.sessionName),
  ].join(" ");
  const handler = [{ type: "command", command, timeout: 10 }];
  const doc = {
    "openrig-status": {
      SessionStart: handler,
      PreInvocation: handler,
      PostInvocation: handler,
      Stop: handler,
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export type AgyPermissionPosture = "floor" | "full_bypass" | "auto";

export interface BuildAgyCommandOptions {
  seatDir: string;
  settingsPath: string;
  logPath: string;
  model?: string;
  effort?: string;
  posture: AgyPermissionPosture;
  resumeToken?: string;
  binary?: string;
}

export function resolveAgyPosture(opts: {
  launchPosture?: "floor" | "full_bypass" | "auto";
  yolo?: boolean;
  kernelAuthority?: boolean;
  teamPermissionDefault?: boolean;
}): AgyPermissionPosture {
  if (opts.launchPosture) return opts.launchPosture;
  if (opts.yolo || opts.kernelAuthority || opts.teamPermissionDefault) return "full_bypass";
  return "auto";
}

export function buildAgyCommand(opts: BuildAgyCommandOptions): string {
  const bin = opts.binary && opts.binary.trim().length > 0 ? shellQuote(opts.binary) : "agy";
  const parts: string[] = [
    bin,
    "--settings",
    shellQuote(opts.settingsPath),
    "--add-dir",
    shellQuote(opts.seatDir),
    "--log-file",
    shellQuote(opts.logPath),
  ];
  if (opts.posture === "full_bypass") {
    parts.push("--dangerously-skip-permissions");
  } else if (opts.posture === "auto") {
    parts.push("--mode", "auto");
  }
  if (opts.model && opts.model.trim().length > 0) {
    parts.push("--model", shellQuote(opts.model.trim()));
  }
  if (opts.effort && opts.effort.trim().length > 0) {
    parts.push("--effort", shellQuote(opts.effort.trim()));
  }
  if (opts.resumeToken && opts.resumeToken.trim().length > 0) {
    parts.push("--resume", shellQuote(opts.resumeToken.trim()));
  }
  return parts.join(" ");
}

export interface AgyPaneAttention {
  code: "login_required" | "trust_gate";
  reason: string;
}

const LOGIN_PATTERNS = [
  /select your login method/i,
  /google oauth/i,
  /authentication required/i,
  /paste.*authorization code/i,
  /sign in with google/i,
  /not signed in/i,
];

const TRUST_PATTERNS = [
  /do you trust/i,
  /trust this (workspace|folder|directory)/i,
];

export function classifyAgyPaneAttention(paneContent: string): AgyPaneAttention | null {
  // During silent keyring sign-in, agy briefly displays "You are currently not signed in."
  // alongside a "Signing in..." spinner before entering the prompt; never abort early.
  if (/signing in\.{2,3}/i.test(paneContent)) {
    return null;
  }
  for (const re of LOGIN_PATTERNS) {
    if (re.test(paneContent)) {
      return { code: "login_required", reason: "Antigravity CLI requires interactive Google sign-in (run `agy` or `agy acp --login`)." };
    }
  }
  for (const re of TRUST_PATTERNS) {
    if (re.test(paneContent)) {
      return { code: "trust_gate", reason: "Antigravity CLI is waiting for workspace trust confirmation." };
    }
  }
  return null;
}

const MISSING_CONVERSATION_PATTERNS = [
  /conversation\s+.*\s+not found/i,
  /no conversation found/i,
  /invalid conversation id/i,
  /unable to load conversation/i,
];

export function isAgyMissingConversationPane(paneContent: string): boolean {
  return MISSING_CONVERSATION_PATTERNS.some((re) => re.test(paneContent));
}

/** True when the agy TUI has finished backend/model init and is showing its live prompt + model status bar.
 *  During early boot agy paints `? for shortcuts` with an empty right-hand footer before `loadCodeAssist`
 *  finishes; waiting for the loaded model footer avoids pasting before the input loop accepts Enter. */
const AGY_MODEL_FOOTER_RE = /(?:^|\s)(?:auto|accept-edits|plan|default)\s+·\s+\S|·\s+(?:Gemini|Claude|Orchestrator)\b/i;

export function isAgyPaneReady(paneContent: string): boolean {
  if (!paneContent || classifyAgyPaneAttention(paneContent)) return false;
  if (AGY_MODEL_FOOTER_RE.test(paneContent) && (/\?\s+for shortcuts/i.test(paneContent) || /^>\s*/m.test(paneContent))) {
    return true;
  }
  return false;
}
