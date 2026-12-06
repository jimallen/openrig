// Antigravity CLI (`agy`) seat paths, symlink-confinement helpers, settings/hooks/lean-seat
// manifest generators, launch command builder, sidecar parsers, and TUI readiness / attention classifiers.
// Pure helpers (filesystem ops injected) so unit tests exercise every security boundary deterministically.

import nodePath from "node:path";
import type { PaneComposerFrame } from "../domain/runtime-adapter.js";
import {
  isWorkspaceFileGitTracked,
  stripManagedBlocksChecked,
  type ManagedBlockGitTrackingPort,
} from "../domain/managed-blocks.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../domain/workspace-repository.js";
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
 *  Manifests cover skills, plugins, rules (incl. global GEMINI.md and AGENTS.md), and agents;
 *  `mcp_config.json` disables ambient MCP servers (fail-closed); and ambient `hooks.json`, global
 *  permission rules in `config.json`, and `global_workflows/` are fenced fail-closed at launch and resume. */
export function buildAgyExcludeManifest(ambientNames: readonly string[], keepNames: ReadonlySet<string> = new Set()): string {
  const exclude = [...new Set(ambientNames.filter((name) => name.trim().length > 0 && !keepNames.has(name)))].sort();
  return `${JSON.stringify({ exclude }, null, 2)}\n`;
}

export type AgyMcpDisableResult =
  | { ok: true; content: string | null }
  | { ok: false; error: string };

function stripUtf8Bom(raw: string): string {
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

/** Build a lean-seat `.agents/mcp_config.json` that disables ambient personal MCP servers from
 *  `~/.gemini/config/mcp_config.json` not explicitly allowed for this seat.
 *  FAILS CLOSED when an ambient `mcp_config.json` is non-empty and unparseable or malformed so
 *  personal MCP servers can never silently leak into a seat. */
export function buildAgyDisabledMcpConfig(
  ambientMcpJson: string | null,
  keepServerNames: ReadonlySet<string> = new Set(),
  filePath = "~/.gemini/config/mcp_config.json",
): AgyMcpDisableResult {
  const cleaned = ambientMcpJson === null ? "" : stripUtf8Bom(ambientMcpJson);
  if (cleaned.trim().length === 0) {
    return { ok: true, content: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return { ok: false, error: `${filePath} is invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `${filePath} must be a JSON object` };
  }
  const servers = (parsed as Record<string, unknown>)["mcpServers"];
  if (servers === undefined) {
    return { ok: true, content: null };
  }
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { ok: false, error: `${filePath} has a non-object mcpServers field` };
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

export type AgyAmbientFenceCheck =
  | { ok: true }
  | { ok: false; error: string };

export type AgyAmbientHooksCheck = AgyAmbientFenceCheck;

function hasNonEmptyValue(value: unknown, depth = 0, ignoreStringSchemaKey = false): boolean {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([key, entry]) => {
      if (ignoreStringSchemaKey && depth === 0 && key === "$schema" && typeof entry === "string") return false;
      return hasNonEmptyValue(entry, depth + 1, false);
    });
  }
  return value !== null && value !== undefined;
}

/** Fail closed when an operator's ambient `~/.gemini/config/hooks.json` is malformed or declares
 *  personal hooks, since agy 1.5.25 has no per-workspace exclude manifest for global hooks.
 *  Strips a leading UTF-8 BOM before parsing and ignores top-level `"$schema"` only when string-valued. */
export function checkAmbientAgyHooksConfig(
  ambientHooksJson: string | null,
  filePath = "~/.gemini/config/hooks.json",
): AgyAmbientHooksCheck {
  const cleaned = ambientHooksJson === null ? "" : stripUtf8Bom(ambientHooksJson);
  if (cleaned.trim().length === 0) {
    return { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      error: `${filePath} is invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `${filePath} must be a JSON object` };
  }
  if (hasNonEmptyValue(parsed, 0, true)) {
    return {
      ok: false,
      error: `${filePath} declares personal hooks that agy cannot exclude per workspace; clear or remove ${filePath} before launching isolated agy seats`,
    };
  }
  return { ok: true };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Strict allowlist validator for `~/.gemini/config/config.json` (fail-closed):
 *  - `$schema`: string only
 *  - `version`: string or number
 *  - `plugins`: map of plugin name -> boolean | `{ enabled?: boolean, disabled?: boolean }`
 *    (covers agy onboarding's default `{"plugins":{"swarm":{"enabled":true}}}` without allowing nested rules)
 *  - named benign UI keys (`theme`, `colorScheme`, `vimInsertFirst`, `pickerGrouping`, `queuedMessages`,
 *    `onboardingComplete`, `notifications`, `appearance`) with strictly typed scalar/UI shapes.
 *  Every other key (top-level or nested) is refused and named in the returned list. */
function findDisallowedAmbientConfigKeys(obj: Record<string, unknown>): string[] {
  const disallowed: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    switch (key) {
      case "$schema":
        if (typeof value !== "string") disallowed.push(key);
        break;
      case "version":
        if (typeof value !== "string" && typeof value !== "number") disallowed.push(key);
        break;
      case "theme":
      case "colorScheme":
      case "pickerGrouping":
        if (typeof value !== "string") disallowed.push(key);
        break;
      case "vimInsertFirst":
      case "onboardingComplete":
        if (typeof value !== "boolean") disallowed.push(key);
        break;
      case "queuedMessages":
        if (typeof value !== "string" && typeof value !== "boolean") disallowed.push(key);
        break;
      case "notifications":
        if (typeof value === "boolean") break;
        if (!isPlainObject(value)) {
          disallowed.push(key);
          break;
        }
        for (const [subKey, subVal] of Object.entries(value)) {
          if (subKey !== "enabled" || typeof subVal !== "boolean") {
            disallowed.push(`${key}.${subKey}`);
          }
        }
        break;
      case "appearance":
        if (typeof value === "string") break;
        if (!isPlainObject(value)) {
          disallowed.push(key);
          break;
        }
        for (const [subKey, subVal] of Object.entries(value)) {
          if ((subKey !== "theme" && subKey !== "colorScheme") || typeof subVal !== "string") {
            disallowed.push(`${key}.${subKey}`);
          }
        }
        break;
      case "plugins":
        if (!isPlainObject(value)) {
          disallowed.push(key);
          break;
        }
        for (const [pluginName, pluginVal] of Object.entries(value)) {
          if (typeof pluginVal === "boolean") continue;
          if (!isPlainObject(pluginVal)) {
            disallowed.push(`${key}.${pluginName}`);
            continue;
          }
          for (const [subKey, subVal] of Object.entries(pluginVal)) {
            if ((subKey !== "enabled" && subKey !== "disabled") || typeof subVal !== "boolean") {
              disallowed.push(`${key}.${pluginName}.${subKey}`);
            }
          }
        }
        break;
      default:
        disallowed.push(key);
        break;
    }
  }
  return disallowed;
}

/** Fail closed via strict allowlist when `~/.gemini/config/config.json` is malformed or contains any
 *  key outside `plugins` toggles and named benign UI preferences (so unrecognised or nested global
 *  permission rules/policies can never silently reach an isolated agy seat). Strips a leading UTF-8 BOM. */
export function checkAmbientAgyGlobalConfig(
  ambientConfigJson: string | null,
  filePath = "~/.gemini/config/config.json",
): AgyAmbientFenceCheck {
  const cleaned = ambientConfigJson === null ? "" : stripUtf8Bom(ambientConfigJson);
  if (cleaned.trim().length === 0) {
    return { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      error: `${filePath} is invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `${filePath} must be a JSON object` };
  }
  const disallowed = findDisallowedAmbientConfigKeys(parsed as Record<string, unknown>);
  if (disallowed.length > 0) {
    return {
      ok: false,
      error: `${filePath} contains disallowed global settings (${disallowed.join(", ")}) that agy cannot exclude per workspace; clear them before launching isolated agy seats`,
    };
  }
  return { ok: true };
}

export interface AgyAmbientReadFsOps extends AgyConfinementFsOps {
  readFile(path: string): string;
  readdir?(dirPath: string): string[];
}

export interface AgyCwdCleanupFsOps extends Pick<AgyConfinementFsOps, "exists" | "writeFile" | "lstat"> {
  readFile(path: string): string;
  removeFile?(path: string): void;
}

export type AgyCwdAgentsCleanupResult =
  | {
      cleaned: false;
      reason:
        | "no_cwd"
        | "same_as_workspace"
        | "shared_cwd"
        | "unsafe_cwd"
        | "absent"
        | "unsafe_target"
        | "git_tracked"
        | "git_status_unknown"
        | "unbalanced_markers"
        | "mismatched_markers"
        | "no_managed_blocks";
      detail?: string;
    }
  | { cleaned: true; action: "removed" | "cleared" | "stripped" };

/** Strip leftover OpenRig managed blocks from `<cwd>/AGENTS.md` for an `agy` seat so `agy` reads only
 *  its own isolated `<stateRoot>/<session>/workspace/AGENTS.md` culture (never a stale block left behind
 *  by a prior Codex/Pi launch). Once proved untracked, non-symlink, and not shared with another live
 *  non-agy seat, unlinks a block-only file (so Pi does not get shadowed by a 0-byte `AGENTS.md` over
 *  `CLAUDE.md` or a main-repo `AGENTS.md`), falling back to writing `""` only when unlink fails or is
 *  omitted. Refuses git-tracked files (and fails closed when git status is unknown), preserves
 *  user-authored bytes outside matched managed-block spans verbatim, refuses unbalanced or mismatched
 *  markers, and refuses symlinked directories or files. */
export function stripShadowingCwdAgentsManagedBlocks(
  fsOps: AgyCwdCleanupFsOps,
  opts: {
    cwd: string;
    workspaceAgentsMdPath: string;
    isSharedCwdAgents?: (cwdAgentsPath: string) => boolean;
    workspaceRepository?: ManagedBlockGitTrackingPort;
    warnings?: string[];
  },
): AgyCwdAgentsCleanupResult {
  if (!opts.cwd || !opts.cwd.trim()) {
    return { cleaned: false, reason: "no_cwd" };
  }
  const cwdAgentsPath = nodePath.join(opts.cwd, "AGENTS.md");
  if (nodePath.resolve(cwdAgentsPath) === nodePath.resolve(opts.workspaceAgentsMdPath)) {
    return { cleaned: false, reason: "same_as_workspace" };
  }
  if (opts.isSharedCwdAgents?.(cwdAgentsPath) === true) {
    return { cleaned: false, reason: "shared_cwd" };
  }
  if (fsOps.lstat) {
    if (fsOps.lstat(opts.cwd) !== "directory") {
      return { cleaned: false, reason: "unsafe_cwd" };
    }
    const kind = fsOps.lstat(cwdAgentsPath);
    if (kind === null) {
      return { cleaned: false, reason: "absent" };
    }
    if (kind !== "file") {
      return { cleaned: false, reason: "unsafe_target" };
    }
  } else if (!fsOps.exists(cwdAgentsPath)) {
    return { cleaned: false, reason: "absent" };
  }

  const tracked = isWorkspaceFileGitTracked(opts.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY, cwdAgentsPath);
  if (tracked === true) {
    return { cleaned: false, reason: "git_tracked" };
  }
  if (tracked === null) {
    return { cleaned: false, reason: "git_status_unknown" };
  }

  const original = fsOps.readFile(cwdAgentsPath);
  const parsed = stripManagedBlocksChecked(original);
  if (!parsed.ok) {
    opts.warnings?.push(`Left ${cwdAgentsPath} untouched (${parsed.reason}): ${parsed.detail}`);
    return { cleaned: false, reason: parsed.reason, detail: parsed.detail };
  }
  if (parsed.strippedCount === 0) {
    return { cleaned: false, reason: "no_managed_blocks" };
  }

  if (parsed.content.trim().length === 0) {
    if (fsOps.removeFile) {
      try {
        fsOps.removeFile(cwdAgentsPath);
        return { cleaned: true, action: "removed" };
      } catch {
        // Unlink failed (e.g. directory permissions); fall back to clearing so stale culture is neutralized.
      }
    }
    fsOps.writeFile(cwdAgentsPath, "");
    return { cleaned: true, action: "cleared" };
  }
  fsOps.writeFile(cwdAgentsPath, parsed.content);
  return { cleaned: true, action: "stripped" };
}

function readDirNamesSafe(fsOps: AgyAmbientReadFsOps, dirPath: string): string[] {
  if (!fsOps.readdir || !fsOps.exists(dirPath)) return [];
  try {
    return fsOps.readdir(dirPath);
  } catch {
    return [];
  }
}

/** Write lean-seat exclude manifests into `<seatDir>/workspace/.agents/` and enforce all fail-closed
 *  ambient isolation fences (`hooks.json`, `config.json` permission rules, `global_workflows/`, and
 *  `mcp_config.json`) consistently for both launch and resume. */
export function prepareAgyLeanSeatManifests(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  operatorGeminiConfigDir: string | undefined,
  errorPrefix: string,
): AgyAmbientFenceCheck {
  const cfgDir = operatorGeminiConfigDir;
  const seatSkills = new Set(readDirNamesSafe(fsOps, seat.skillsDir));
  const ambientSkills = cfgDir ? readDirNamesSafe(fsOps, nodePath.join(cfgDir, "skills")) : [];
  const ambientPlugins = cfgDir ? readDirNamesSafe(fsOps, nodePath.join(cfgDir, "plugins")) : [];
  const ambientRules = cfgDir ? [...readDirNamesSafe(fsOps, nodePath.join(cfgDir, "rules"))] : [];
  if (cfgDir) {
    const geminiHome = nodePath.dirname(cfgDir);
    if (fsOps.exists(nodePath.join(cfgDir, "GEMINI.md")) || fsOps.exists(nodePath.join(geminiHome, "GEMINI.md"))) {
      ambientRules.push("GEMINI.md");
    }
    if (fsOps.exists(nodePath.join(cfgDir, "AGENTS.md")) || fsOps.exists(nodePath.join(geminiHome, "AGENTS.md"))) {
      ambientRules.push("AGENTS.md");
    }
  }
  const ambientAgents = cfgDir ? readDirNamesSafe(fsOps, nodePath.join(cfgDir, "agents")) : [];

  writeConfinedFile(fsOps, stateRoot, seat.skillsManifestPath, buildAgyExcludeManifest(ambientSkills, seatSkills));
  writeConfinedFile(fsOps, stateRoot, seat.pluginsManifestPath, buildAgyExcludeManifest(ambientPlugins));
  writeConfinedFile(fsOps, stateRoot, seat.rulesManifestPath, buildAgyExcludeManifest(ambientRules));
  writeConfinedFile(fsOps, stateRoot, seat.agentsManifestPath, buildAgyExcludeManifest(ambientAgents));

  if (!cfgDir) return { ok: true };

  const geminiHome = nodePath.dirname(cfgDir);

  // 1. Ambient hooks.json (fail-closed)
  const ambientHooksPath = nodePath.join(cfgDir, "hooks.json");
  if (fsOps.exists(ambientHooksPath)) {
    let ambientHooksRaw: string;
    try {
      ambientHooksRaw = fsOps.readFile(ambientHooksPath);
    } catch (err) {
      return {
        ok: false,
        error: `${errorPrefix}: unable to read ${ambientHooksPath} (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    const hooksCheck = checkAmbientAgyHooksConfig(ambientHooksRaw, ambientHooksPath);
    if (!hooksCheck.ok) {
      return { ok: false, error: `${errorPrefix}: ${hooksCheck.error}` };
    }
  }

  // 2. Ambient config.json global permission rules (fail-closed)
  const ambientConfigPath = nodePath.join(cfgDir, "config.json");
  if (fsOps.exists(ambientConfigPath)) {
    let ambientConfigRaw: string;
    try {
      ambientConfigRaw = fsOps.readFile(ambientConfigPath);
    } catch (err) {
      return {
        ok: false,
        error: `${errorPrefix}: unable to read ${ambientConfigPath} (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    const configCheck = checkAmbientAgyGlobalConfig(ambientConfigRaw, ambientConfigPath);
    if (!configCheck.ok) {
      return { ok: false, error: `${errorPrefix}: ${configCheck.error}` };
    }
  }

  // 3. Ambient global_workflows directories (both agy binary's ~/.gemini/config/global_workflows and ~/.gemini/global_workflows; fail-closed)
  const workflowDirs = [...new Set([
    nodePath.join(cfgDir, "global_workflows"),
    nodePath.join(geminiHome, "global_workflows"),
  ])];
  for (const wfDir of workflowDirs) {
    if (!fsOps.exists(wfDir)) continue;
    if (!fsOps.readdir) {
      return {
        ok: false,
        error: `${errorPrefix}: unable to inspect ${wfDir} (readdir unavailable); remove or empty ${wfDir} before launching isolated agy seats`,
      };
    }
    let entries: string[];
    try {
      entries = fsOps.readdir(wfDir);
    } catch (err) {
      return {
        ok: false,
        error: `${errorPrefix}: unable to read ${wfDir} (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    if (entries.length > 0) {
      const sample = nodePath.join(wfDir, entries[0]!);
      return {
        ok: false,
        error: `${errorPrefix}: ${wfDir} contains global workflow files (e.g. ${sample}) that agy cannot exclude per workspace; remove or move them before launching isolated agy seats`,
      };
    }
  }

  // 4. Ambient mcp_config.json (fail-closed disable manifest)
  const ambientMcpPath = nodePath.join(cfgDir, "mcp_config.json");
  if (fsOps.exists(ambientMcpPath)) {
    let ambientMcpRaw: string;
    try {
      ambientMcpRaw = fsOps.readFile(ambientMcpPath);
    } catch (err) {
      return {
        ok: false,
        error: `${errorPrefix}: unable to read ${ambientMcpPath} (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    const disabledMcp = buildAgyDisabledMcpConfig(ambientMcpRaw, new Set(), ambientMcpPath);
    if (!disabledMcp.ok) {
      return { ok: false, error: `${errorPrefix}: ${disabledMcp.error}` };
    }
    if (disabledMcp.content) {
      writeConfinedFile(fsOps, stateRoot, seat.mcpConfigPath, disabledMcp.content);
    }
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
 *  finishes; waiting for the loaded model footer avoids pasting before the input loop accepts Enter.
 *  agy 1.5.25 omits the leading mode token when in `default` mode (e.g. Linux hosts where AppArmor blocks
 *  the terminal sandbox and `auto` falls back to `default`), rendering `<Model> · <effort>` such as
 *  `Gemini 4 Neon · high` instead of `auto · Gemini 4 Neon · high`.
 *  Shared between readiness (`isAgyPaneReady`) and framed composer parsing (`parseAgyPaneComposer`) so
 *  `agy 1.5.25` model/effort/orchestrator footers cannot drift between the two. */
const AGY_FOOTER_TAIL_LINES = 3;
const AGY_ORCHESTRATOR_LABEL_SRC = String.raw`Orchestrator\s+\([^)\n]+\)`;
const AGY_TASK_FOOTER_SUFFIX_SRC = String.raw`(?:\s+·\s+\d+\s+task\(s\)(?:\s+·\s+\/tasks)?)?`;
const AGY_MODEL_FOOTER_RE = new RegExp(
  String.raw`(?:^|\s)(?:auto|accept-edits|plan|default)\s+·\s+\S|·\s+(?:Gemini|Claude|GPT|Orchestrator)\b|(?:^|\s)(?:Gemini|Claude|GPT|Orchestrator)\b[^\n·]{0,40}\s+·\s+\S+${AGY_TASK_FOOTER_SUFFIX_SRC}$`,
  "im",
);
/** Readiness scans the last 3 non-empty lines (`agyFooterWindow`), which on a short early-boot screen still
 *  include the top banner (`▀▀▀▀▀▀▀▀  Orchestrator (Neon)`). Anchoring on `? for shortcuts` or `esc to cancel`
 *  plus 2+ spaces on the same line prevents matching the banner before boot finishes. */
const AGY_READY_ORCHESTRATOR_FOOTER_RE = new RegExp(
  String.raw`(?:\?\s+for shortcuts|esc\s+to\s+cancel)[^\n]*\s{2,}${AGY_ORCHESTRATOR_LABEL_SRC}${AGY_TASK_FOOTER_SUFFIX_SRC}$`,
  "im",
);
/** Framed composer parsing inspects only the single footer line directly below the lower `─{3,}` rule
 *  (never the top banner). While a draft is typed, agy 1.5.25 hides `? for shortcuts`, leaving only the
 *  right-aligned `[<mode> · ]Orchestrator (<model>)[ · N task(s) · /tasks]` label on that footer line. */
const AGY_COMPOSER_ORCHESTRATOR_FOOTER_RE = new RegExp(
  String.raw`^(?:(?:auto|accept-edits|plan|default)\s+·\s+)?${AGY_ORCHESTRATOR_LABEL_SRC}${AGY_TASK_FOOTER_SUFFIX_SRC}$`,
  "i",
);
const AGY_PROMPT_OR_SHORTCUT_RE = /\?\s+for shortcuts|esc\s+to\s+cancel|^>\s*/im;
const AGY_SHORTCUTS_FOOTER_RE = /^\?\s+for shortcuts(?:\s+.*)?$/;
const AGY_CANCEL_FOOTER_RE = /^esc\s+to\s+cancel(?:\s+.*)?$/i;
const AGY_TASKS_FOOTER_RE = /^\d+\s+task\(s\)(?:\s+·\s+\/tasks)?$/i;

function agyFooterWindow(paneContent: string): string {
  const nonEmpty = paneContent
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return nonEmpty.slice(-AGY_FOOTER_TAIL_LINES).join("\n");
}

export function isAgyPaneReady(paneContent: string): boolean {
  if (!paneContent || classifyAgyPaneAttention(paneContent)) return false;
  const footer = agyFooterWindow(paneContent);
  const hasModelFooter = AGY_MODEL_FOOTER_RE.test(footer) || AGY_READY_ORCHESTRATOR_FOOTER_RE.test(footer);
  return hasModelFooter && AGY_PROMPT_OR_SHORTCUT_RE.test(paneContent);
}

const AGY_HORIZONTAL_RULE_RE = /^([ \t]*)─{3,}$/;
const AGY_PROMPT_LINE_RE = /^>(?:\s|$)/;
const AGY_EMPTY_PROMPT_RE = /^>[\s\u00a0]*$/;
const AGY_NUMBERED_SELECTOR_RE = /^>\s*\d+\.\s/;
const AGY_TASK_TRAY_ROW_RE = /^\s*[●○✓✗⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\[\d{2}:\d{2}:\d{2}\]\s+\S/;
const AGY_TASK_TRAY_OVERFLOW_RE = /^\s*…\s+\d+\s+more\b/i;

function isMatchingAgyRule(line: string, indent: string, ruleLen: number): boolean {
  return line.startsWith(indent)
    && /^─{3,}$/.test(line.slice(indent.length))
    && line.slice(indent.length).length === ruleLen;
}

/** True when the lines framed between the composer's bottom rule and the footer's top rule form an
 *  `agy 1.5.25` background-task tray (`  ● [HH:MM:SS] <cmd> running`, plus optional wrapped rows or
 *  `… N more`). Never matches a block whose lines start with a `>` prompt. */
function isAgyBackgroundTaskTray(trayLines: readonly string[]): boolean {
  if (trayLines.length === 0) return false;
  if (!AGY_TASK_TRAY_ROW_RE.test(trayLines[0]!)) return false;
  return trayLines.every((line) => {
    const trimmed = line.trim();
    if (AGY_PROMPT_LINE_RE.test(trimmed)) return false;
    return AGY_TASK_TRAY_ROW_RE.test(line)
      || AGY_TASK_TRAY_OVERFLOW_RE.test(line)
      || /^\s{2,}\S/.test(line);
  });
}

function isAgyComposerFooterLine(trimmedLine: string): boolean {
  return AGY_SHORTCUTS_FOOTER_RE.test(trimmedLine)
    || AGY_CANCEL_FOOTER_RE.test(trimmedLine)
    || AGY_TASKS_FOOTER_RE.test(trimmedLine)
    || AGY_MODEL_FOOTER_RE.test(trimmedLine)
    || AGY_READY_ORCHESTRATOR_FOOTER_RE.test(trimmedLine)
    || AGY_COMPOSER_ORCHESTRATOR_FOOTER_RE.test(trimmedLine);
}

/** Locate a complete `agy` framed `>` composer at the bottom of a pane capture, or null.
 *  `agy 1.5.25` renders its input box as two matching horizontal rules (`─{3,}`) framing a `>` prompt
 *  line (plus any wrapped continuation lines) above an optional framed background-task tray
 *  (`  ● [HH:MM:SS] ... running` sharing the composer's lower rule) and an optional footer:
 *  - empty prompt: `? for shortcuts` (narrow <= ~35 cols) or `? for shortcuts   <model/orchestrator>[ · N task(s) · /tasks]` (wide)
 *  - typed draft: right-aligned `<model> · <effort>` / `Orchestrator (<model>)` / `Orchestrator · <token>`
 *    (with optional `· N task(s) · /tasks` and `? for shortcuts` hidden), or no footer at all when narrow. */
export function parseAgyPaneComposer(paneContent: string): PaneComposerFrame | null {
  const captured = paneContent.split("\n").slice(-50);
  const lines = captured.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  const lastIdx = lines.length - 1;
  if (lastIdx < 2) return null;

  let lowerAt: number;
  let indent: string;
  const lastRule = AGY_HORIZONTAL_RULE_RE.exec(lines[lastIdx]!);
  if (lastRule) {
    lowerAt = lastIdx;
    indent = lastRule[1]!;
  } else {
    const prevRule = AGY_HORIZONTAL_RULE_RE.exec(lines[lastIdx - 1]!);
    const lastTrimmed = lines[lastIdx]!.trim();
    if (!prevRule || !isAgyComposerFooterLine(lastTrimmed)) {
      return null;
    }
    lowerAt = lastIdx - 1;
    indent = prevRule[1]!;
  }

  const lowerRuleLen = lines[lowerAt]!.slice(indent.length).length;

  // workspaces-x3cp: when agy renders a framed background-task tray directly beneath the composer's
  // lower rule (3 rules total: composer top, shared middle, tray bottom), step `lowerAt` up to the
  // composer's own bottom rule so the tray rows are never read as composer draft lines.
  for (let mid = lowerAt - 2; mid >= 2; mid--) {
    if (!isMatchingAgyRule(lines[mid]!, indent, lowerRuleLen)) continue;
    if (isAgyBackgroundTaskTray(lines.slice(mid + 1, lowerAt))) {
      lowerAt = mid;
    }
    break;
  }

  let upperAt = -1;
  for (let idx = lowerAt - 2; idx >= 0; idx--) {
    if (!isMatchingAgyRule(lines[idx]!, indent, lowerRuleLen)) continue;
    const input = lines[idx + 1] ?? "";
    // Never span a composer box across an intermediate matching rule.
    if (input.startsWith(`${indent}>`) && AGY_PROMPT_LINE_RE.test(input.slice(indent.length))) {
      upperAt = idx;
    }
    break;
  }
  if (upperAt < 0) return null;

  const promptLines = lines
    .slice(upperAt + 1, lowerAt)
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()));
  if (promptLines.length === 1 && AGY_NUMBERED_SELECTOR_RE.test(promptLines[0]!)) return null;

  const hasDraft = promptLines.length > 1 || !AGY_EMPTY_PROMPT_RE.test(promptLines[0]!);
  return { text: promptLines.join("\n"), hasDraft };
}
