// Antigravity CLI (`agy`) seat paths, symlink-confinement helpers, settings/hooks/lean-seat
// manifest generators, launch command builder, sidecar parsers, and TUI readiness / attention classifiers.
// Pure helpers (filesystem ops injected) so unit tests exercise every security boundary deterministically.

import nodePath from "node:path";
import { shellQuote } from "./shell-quote.js";

export const AGY_RUNTIME = "agy" as const;

/** Maximum age of an agy hook status sidecar before self-report expires and falls back to sampling. */
export const AGY_STATUS_STALE_MS = 10 * 60_000;

export type AgyLstatKind = "file" | "directory" | "symlink" | "other" | null;

export interface AgyConfinementFsOps {
  exists(path: string): boolean;
  mkdirp(path: string): void;
  writeFile(path: string, content: string): void;
  lstat?(path: string): AgyLstatKind;
  mkdir0700?(path: string): void;
  writeFileAtomic?(path: string, content: string, mode?: number): void;
}

export interface AgySeatPaths {
  /** Top-level per-seat state folder (<stateRoot>/<sessionName>), NOT passed to --add-dir. */
  seatDir: string;
  /** Isolated workspace folder (<seatDir>/workspace), the ONLY state dir passed to --add-dir & trustedWorkspaces. */
  workspaceDir: string;
  agentsDir: string;
  skillsDir: string;
  hooksPath: string;
  skillsManifestPath: string;
  pluginsManifestPath: string;
  rulesManifestPath: string;
  agentsManifestPath: string;
  mcpConfigPath: string;
  agentsMdPath: string;
  /** Daemon-private sibling dir (<seatDir>/daemon), OUTSIDE --add-dir and trustedWorkspaces. */
  daemonDir: string;
  settingsPath: string;
  statusPath: string;
  launchPath: string;
  logPath: string;
}

export interface AgyLaunchState {
  version: 1;
  sessionName: string;
  launchId: string;
  startedAt: string;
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
  const workspaceDir = nodePath.join(seatDir, "workspace");
  const agentsDir = nodePath.join(workspaceDir, ".agents");
  const daemonDir = nodePath.join(seatDir, "daemon");
  return {
    seatDir,
    workspaceDir,
    agentsDir,
    skillsDir: nodePath.join(agentsDir, "skills"),
    hooksPath: nodePath.join(agentsDir, "hooks.json"),
    skillsManifestPath: nodePath.join(agentsDir, "skills.json"),
    pluginsManifestPath: nodePath.join(agentsDir, "plugins.json"),
    rulesManifestPath: nodePath.join(agentsDir, "rules.json"),
    agentsManifestPath: nodePath.join(agentsDir, "agents.json"),
    mcpConfigPath: nodePath.join(agentsDir, "mcp_config.json"),
    agentsMdPath: nodePath.join(workspaceDir, "AGENTS.md"),
    daemonDir,
    settingsPath: nodePath.join(daemonDir, "settings.json"),
    statusPath: nodePath.join(daemonDir, "status.json"),
    launchPath: nodePath.join(daemonDir, "launch.json"),
    logPath: nodePath.join(daemonDir, "agy.log"),
  };
}

/** Ensure `targetDir` is strictly inside `root` with NO symlinked ancestor (including `root` itself),
 *  creating missing directories with mode 0700. Follows OpenRig's o9o.17 confinement rule. */
export function ensureConfinedDir(fsOps: AgyConfinementFsOps, root: string, targetDir: string): void {
  const resolvedRoot = nodePath.resolve(root);
  const resolvedTarget = nodePath.resolve(targetDir);
  const rel = nodePath.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || nodePath.isAbsolute(rel)) {
    throw new Error(`Refused: path "${targetDir}" escapes state root "${root}"`);
  }
  if (!fsOps.lstat) {
    fsOps.mkdirp(resolvedTarget);
    return;
  }
  const rootKind = fsOps.lstat(resolvedRoot);
  if (rootKind === null) {
    fsOps.mkdirp(resolvedRoot);
  } else if (rootKind !== "directory") {
    throw new Error(`Refused: state root "${resolvedRoot}" is a ${rootKind}, not a real directory`);
  }
  const parts = rel ? rel.split(nodePath.sep).filter(Boolean) : [];
  let current = resolvedRoot;
  for (const part of parts) {
    current = nodePath.join(current, part);
    const kind = fsOps.lstat(current);
    if (kind === null) {
      if (fsOps.mkdir0700) fsOps.mkdir0700(current);
      else fsOps.mkdirp(current);
    } else if (kind !== "directory") {
      throw new Error(`Refused: ancestor "${current}" is a ${kind}, not a real directory`);
    }
  }
}

/** Write `filePath` strictly inside `root`: refuses any symlinked ancestor or symlink/directory target,
 *  and writes atomically with `mode` (default 0600) when atomic writes are wired. */
export function writeConfinedFile(
  fsOps: AgyConfinementFsOps,
  root: string,
  filePath: string,
  content: string,
  mode = 0o600,
): void {
  const resolvedRoot = nodePath.resolve(root);
  const resolvedFile = nodePath.resolve(filePath);
  const rel = nodePath.relative(resolvedRoot, resolvedFile);
  if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel)) {
    throw new Error(`Refused: file "${filePath}" escapes state root "${root}"`);
  }
  ensureConfinedDir(fsOps, resolvedRoot, nodePath.dirname(resolvedFile));
  if (fsOps.lstat) {
    const kind = fsOps.lstat(resolvedFile);
    if (kind !== null && kind !== "file") {
      throw new Error(`Refused: target "${resolvedFile}" is a ${kind}, not a regular file`);
    }
  }
  if (fsOps.writeFileAtomic) {
    fsOps.writeFileAtomic(resolvedFile, content, mode);
  } else {
    fsOps.writeFile(resolvedFile, content);
  }
}

export function buildAgyLaunchState(launchId: string, sessionName: string, nowMs: number): AgyLaunchState {
  return {
    version: 1,
    sessionName,
    launchId,
    startedAt: new Date(nowMs).toISOString(),
  };
}

export function parseAgyLaunchState(raw: string): AgyLaunchState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj["version"] !== 1) return null;
    if (typeof obj["launchId"] !== "string" || !obj["launchId"].trim()) return null;
    if (typeof obj["sessionName"] !== "string" || !obj["sessionName"].trim()) return null;
    if (typeof obj["startedAt"] !== "string" || Number.isNaN(Date.parse(obj["startedAt"]))) return null;
    return {
      version: 1,
      sessionName: obj["sessionName"],
      launchId: obj["launchId"],
      startedAt: obj["startedAt"],
    };
  } catch {
    return null;
  }
}

export function buildPendingAgyStatusState(
  launchId: string,
  sessionName: string,
  nowMs: number,
): AgyStatusState {
  return {
    version: 1,
    sessionName,
    launchId,
    ready: false,
    pending: true,
    conversationId: null,
    transcriptPath: null,
    modelName: null,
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
    if (typeof obj["launchId"] !== "string" || !obj["launchId"].trim() || typeof obj["updatedAt"] !== "string") return null;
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

/** True only when `status` belongs to BOTH this exact seat (`sessionName`) AND its daemon-authored current `launch`. */
export function isAgyStatusBound(
  status: AgyStatusState | null,
  launch: AgyLaunchState | null,
  sessionName: string,
): status is AgyStatusState {
  if (!status || !launch) return false;
  return launch.sessionName === sessionName
    && status.sessionName === sessionName
    && status.launchId === launch.launchId;
}

export type AgyPermissionPosture = "floor" | "accept_edits" | "auto" | "full_bypass";

/** Session-only settings.json passed via `--settings`: trusts ONLY `cwd` and `<seatDir>/workspace`
 *  (never `<seatDir>/daemon`), explicitly disables `allowNonWorkspaceAccess`, and pins explicit
 *  `agentMode` (`accept-edits` | `auto`, the valid agy 1.5.25 values) + `toolPermission` (`strict` for
 *  `floor`, `request-review` for `accept_edits`/`auto`) so ambient operator settings never widen a seat. */
export function buildAgySettingsJson(
  cwd: string,
  workspaceDir: string,
  posture: AgyPermissionPosture = "accept_edits",
): string {
  const trustedWorkspaces = [...new Set([cwd, workspaceDir].filter((p) => p.trim().length > 0))];
  const agentMode = posture === "floor" || posture === "accept_edits" ? "accept-edits" : "auto";
  const settings: Record<string, unknown> = {
    trustedWorkspaces,
    allowNonWorkspaceAccess: false,
    agentMode,
  };
  if (posture === "floor") {
    settings["toolPermission"] = "strict";
  } else if (posture !== "full_bypass") {
    settings["toolPermission"] = "request-review";
  }
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/** Build a lean-seat customization manifest (`skills.json`, `plugins.json`, `rules.json`, `agents.json`)
 *  that explicitly excludes ambient personal entries from `~/.gemini/config/` not projected into this seat.
 *  Note (documented residual): agy's manifest discovery covers skills, plugins, rules (incl. GEMINI.md/AGENTS.md),
 *  and agents; mcp_config.json disables ambient MCP servers (fail-closed) and ambient hooks.json is fenced
 *  fail-closed at launch/resume; global config.json permission rules and global_workflows/*.md have no
 *  per-workspace exclude manifest in agy 1.5.25. */
export function buildAgyExcludeManifest(ambientNames: readonly string[], keepNames: ReadonlySet<string> = new Set()): string {
  const exclude = [...new Set(ambientNames.filter((name) => name.trim().length > 0 && !keepNames.has(name)))].sort();
  return `${JSON.stringify({ exclude }, null, 2)}\n`;
}

export type AgyMcpDisableResult =
  | { ok: true; content: string | null }
  | { ok: false; error: string };

/** Build a lean-seat `.agents/mcp_config.json` that disables ambient personal MCP servers from
 *  `~/.gemini/config/mcp_config.json` not explicitly allowed for this seat.
 *  FAILS CLOSED when an ambient `mcp_config.json` is non-empty and unparseable or malformed so
 *  personal MCP servers can never silently leak into a seat. */
export function buildAgyDisabledMcpConfig(
  ambientMcpJson: string | null,
  keepServerNames: ReadonlySet<string> = new Set(),
): AgyMcpDisableResult {
  if (ambientMcpJson === null || ambientMcpJson.trim().length === 0) {
    return { ok: true, content: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ambientMcpJson);
  } catch (err) {
    return { ok: false, error: `ambient mcp_config.json is invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "ambient mcp_config.json must be a JSON object" };
  }
  const servers = (parsed as Record<string, unknown>)["mcpServers"];
  if (servers === undefined) {
    return { ok: true, content: null };
  }
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { ok: false, error: "ambient mcp_config.json has a non-object mcpServers field" };
  }
  const disabledEntries: Record<string, { disabled: true }> = {};
  for (const name of Object.keys(servers).sort()) {
    if (!keepServerNames.has(name)) {
      disabledEntries[name] = { disabled: true };
    }
  }
  if (Object.keys(disabledEntries).length === 0) {
    return { ok: true, content: null };
  }
  return { ok: true, content: `${JSON.stringify({ mcpServers: disabledEntries }, null, 2)}\n` };
}

export type AgyAmbientHooksCheck =
  | { ok: true }
  | { ok: false; error: string };

function hasDeclaredHookEntries(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) => hasDeclaredHookEntries(entry, depth + 1));
  }
  return value !== null && value !== undefined;
}

/** Fail closed when an operator's ambient `~/.gemini/config/hooks.json` is malformed or declares
 *  personal hooks, since agy 1.5.25 has no per-workspace exclude manifest for global hooks. */
export function checkAmbientAgyHooksConfig(ambientHooksJson: string | null): AgyAmbientHooksCheck {
  if (ambientHooksJson === null || ambientHooksJson.trim().length === 0) {
    return { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ambientHooksJson);
  } catch (err) {
    return {
      ok: false,
      error: `ambient hooks.json is invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "ambient hooks.json must be a JSON object" };
  }
  if (hasDeclaredHookEntries(parsed)) {
    return {
      ok: false,
      error: "ambient hooks.json declares personal hooks that agy cannot exclude per workspace; clear or remove ~/.gemini/config/hooks.json before launching isolated agy seats",
    };
  }
  return { ok: true };
}

export function buildAgyHooksJson(opts: {
  hookScriptPath: string;
  statusPath: string;
  stateRoot: string;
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
    "--state-root",
    shellQuote(opts.stateRoot),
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

export interface BuildAgyCommandOptions {
  workspaceDir: string;
  settingsPath: string;
  logPath: string;
  model?: string;
  effort?: string;
  posture: AgyPermissionPosture;
  resumeToken?: string;
  binary?: string;
}

/** Resolve agy permission posture cleanly. Unset, `teamPermissionDefault`, and `kernelAuthority`
 *  default to `accept_edits` (parity with Claude's `--permission-mode acceptEdits` and Codex's
 *  `workspace-write` floor), never silently widening to `full_bypass` or `auto`. */
export function resolveAgyPosture(opts: {
  launchPosture?: "floor" | "full_bypass" | "auto";
  yolo?: boolean;
  kernelAuthority?: boolean;
  teamPermissionDefault?: boolean;
}): AgyPermissionPosture {
  if (opts.launchPosture) return opts.launchPosture;
  if (opts.yolo) return "full_bypass";
  return "accept_edits";
}

export function buildAgyCommand(opts: BuildAgyCommandOptions): string {
  const bin = opts.binary && opts.binary.trim().length > 0 ? shellQuote(opts.binary) : "agy";
  // Unset SSH_* so agy on Linux does not skip silent host keyring auth when launched from an SSH-started daemon.
  const parts: string[] = [
    "env", "-u", "SSH_CONNECTION", "-u", "SSH_CLIENT", "-u", "SSH_TTY",
    bin,
    "--settings",
    shellQuote(opts.settingsPath),
    "--add-dir",
    shellQuote(opts.workspaceDir),
    "--log-file",
    shellQuote(opts.logPath),
  ];
  if (opts.posture === "full_bypass") {
    parts.push("--dangerously-skip-permissions");
  } else if (opts.posture === "auto") {
    parts.push("--mode", "auto");
  } else {
    // Both `floor` and `accept_edits` pin `--mode accept-edits` explicitly on the CLI so an operator's
    // ambient `defaultMode: auto` never widens them; `floor` further tightens `toolPermission: "strict"` in --settings.
    parts.push("--mode", "accept-edits");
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
  /select login method/i,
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
      return { code: "login_required", reason: "Antigravity CLI requires interactive Google sign-in (run `agy` interactively to sign in)." };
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
