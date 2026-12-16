// Antigravity CLI (`agy`) seat paths, symlink-confinement helpers, settings/hooks/lean-seat
// manifest generators, launch command builder, sidecar parsers, and TUI readiness / attention classifiers.
// Pure helpers (filesystem ops injected) so unit tests exercise every security boundary deterministically.

import { createHash } from "node:crypto";
import nodePath from "node:path";
import type { GuardedReadOps } from "../domain/credential-file.js";
import {
  isWorkspaceFileGitTracked,
  stripManagedBlocksChecked,
  type ManagedBlockGitTrackingPort,
} from "../domain/managed-blocks.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../domain/workspace-repository.js";
import { postureFor } from "../domain/permission-policy/ports.js";
import type { AgyPermissionPosture } from "../domain/yolo-mode.js";
import {
  AGY_FORBIDDEN_SHARED_CONVERSATION_FILES,
  AGY_PER_SEAT_HOME_ONBOARDING_JSON,
  DEFAULT_AGY_EXPLICIT_SKILL_LIMITS,
  agyConversationMigrationEntries,
  agyPerSeatHomePaths,
  buildAgyPerSeatHomeEnv,
  isSafeAgySkillName,
  matchesAgyConversationEntry,
  renderChildHomeRestoreScript,
  validateAgyExplicitSkillSource,
  validateAgySkillEntryContainment,
  type AgyExplicitSkillLimits,
  type AgyExplicitSkillSource,
} from "../domain/provider/agy/agy-seat-home.js";
import {
  AGY_PRE_TOOL_USE_GUARD_HOOK_NAME,
  buildAgyPreToolUseGuardHookConfig,
  type AgyPreToolUseGuardLaunchSpec,
} from "../domain/provider/agy/agy-pre-tool-use-guard.js";
import { shellQuote } from "./shell-quote.js";
import { buildAgyCodeModeMcpConfigJson, stripAgyCodeModeMcpConfigJson } from "../domain/provider/code-mode.js";

export const AGY_RUNTIME = "agy" as const;

/** Maximum age of an agy hook status sidecar before self-report expires and falls back to sampling. */
export const AGY_STATUS_STALE_MS: number = 10 * 60_000;

export type AgyLstatKind = "file" | "directory" | "symlink" | "other" | null;

export interface AgyConfinementFsOps {
  exists(path: string): boolean;
  mkdirp(path: string): void;
  writeFile(path: string, content: string): void;
  lstat?(path: string): AgyLstatKind;
  mkdir0700?(path: string): void;
  writeFileAtomic?(path: string, content: string, mode?: number): void;
  writeFileBytesAtomic?(path: string, content: Uint8Array, mode?: number): void;
  statMode?(path: string): number;
  chmod?(path: string, mode: number): void;
}

export interface AgySeatPaths {
  /** Top-level per-seat state folder (<stateRoot>/<sessionName>), NOT passed to --add-dir. */
  seatDir: string;
  /** Isolated per-seat HOME (<seatDir>/home, mode 0700), OUTSIDE --add-dir and trustedWorkspaces. */
  homeDir: string;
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
  /** Daemon-private BASH_ENV script (<seatDir>/daemon/restore-child-home.sh, mode 0600), OUTSIDE --add-dir. */
  childHomeRestoreScriptPath: string;
  settingsPath: string;
  statusPath: string;
  launchPath: string;
  logPath: string;
  /** Daemon-private record of every explicit skill file the projector wrote (<seatDir>/daemon/explicit-skills.json), OUTSIDE --add-dir:
   *  the only list reconciliation may delete from (workspaces-dlno.5 F1, verify-sec round 2). */
  explicitSkillsManifestPath: string;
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
    homeDir: nodePath.join(seatDir, "home"),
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
    childHomeRestoreScriptPath: nodePath.join(daemonDir, "restore-child-home.sh"),
    settingsPath: nodePath.join(daemonDir, "settings.json"),
    statusPath: nodePath.join(daemonDir, "status.json"),
    launchPath: nodePath.join(daemonDir, "launch.json"),
    logPath: nodePath.join(daemonDir, "agy.log"),
    explicitSkillsManifestPath: nodePath.join(daemonDir, "explicit-skills.json"),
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

/** Write binary `content` strictly inside `root`: refuses any symlinked ancestor or symlink/directory target,
 *  and writes atomically with `mode` (default 0600). Fails closed when `writeFileBytesAtomic` is unavailable. */
export function writeConfinedBytes(
  fsOps: AgyConfinementFsOps,
  root: string,
  filePath: string,
  content: Uint8Array,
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
  if (!fsOps.writeFileBytesAtomic) {
    throw new Error(`Refused: atomic binary write unavailable for confined target "${resolvedFile}"`);
  }
  fsOps.writeFileBytesAtomic(resolvedFile, content, mode);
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

export type { AgyPermissionPosture };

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

/** Strict allowlist validator for ambient agy global JSON files (`~/.gemini/config/config.json` and
 *  `~/.gemini/antigravity-cli/settings.json`, fail-closed):
 *  - `$schema`: string only
 *  - `version`: string or number
 *  - `plugins`: map of plugin name -> boolean | `{ enabled?: boolean, disabled?: boolean }`
 *    (covers agy onboarding's default `{"plugins":{"swarm":{"enabled":true}}}` without allowing nested rules)
 *  - named benign UI keys (`theme`, `colorScheme`, `vimInsertFirst`, `pickerGrouping`, `queuedMessages`,
 *    `onboardingComplete`, `notifications`, `appearance`) with strictly typed scalar/UI shapes
 *  - `useG1Credits`: boolean only when `allowCreditPreference` is true (for `antigravity-cli/settings.json`)
 *  - `trustedWorkspaces`: string[] only when `allowTrustedWorkspaces` is true (for `antigravity-cli/settings.json`,
 *    where agy writes operator workspace trust and OpenRig overrides `trustedWorkspaces` via `--settings`).
 *  Every other key (top-level or nested) is refused and named in the returned list. */
function findDisallowedAmbientConfigKeys(
  obj: Record<string, unknown>,
  opts?: { allowTrustedWorkspaces?: boolean; allowCreditPreference?: boolean },
): string[] {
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
      case "useG1Credits":
        if (!opts?.allowCreditPreference || typeof value !== "boolean") disallowed.push(key);
        break;
      case "trustedWorkspaces":
        if (
          !opts?.allowTrustedWorkspaces
          || !Array.isArray(value)
          || !value.every((entry) => typeof entry === "string")
        ) {
          disallowed.push(key);
        }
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

function checkAmbientAgyJsonAllowlist(
  rawJson: string | null,
  filePath: string,
  opts?: { allowTrustedWorkspaces?: boolean; allowCreditPreference?: boolean },
): AgyAmbientFenceCheck {
  const cleaned = rawJson === null ? "" : stripUtf8Bom(rawJson);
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
  const disallowed = findDisallowedAmbientConfigKeys(parsed as Record<string, unknown>, opts);
  if (disallowed.length > 0) {
    const reasons = disallowed.flatMap((key) => {
      switch (key) {
        case "statusLine": return ["statusLine runs a command"];
        case "permissions": return ["permissions can widen authority"];
        default: return [];
      }
    });
    const explanation = reasons.length > 0 ? `; ${reasons.join("; ")}` : "";
    return {
      ok: false,
      error: `${filePath} contains disallowed global settings (${disallowed.join(", ")}) that agy cannot exclude per workspace${explanation}; inspect the file and, if you choose, remove only the blocking keys; keep all other settings`,
    };
  }
  return { ok: true };
}

/** Fail closed via strict allowlist when `~/.gemini/config/config.json` is malformed or contains any
 *  key outside `plugins` toggles and named benign UI preferences (so unrecognised or nested global
 *  permission rules/policies can never silently reach an isolated agy seat). Strips a leading UTF-8 BOM. */
export function checkAmbientAgyGlobalConfig(
  ambientConfigJson: string | null,
  filePath = "~/.gemini/config/config.json",
): AgyAmbientFenceCheck {
  return checkAmbientAgyJsonAllowlist(ambientConfigJson, filePath);
}

/** Fail closed via strict allowlist when `~/.gemini/antigravity-cli/settings.json` is malformed or
 *  contains `permissions` or any key outside benign UI preferences, boolean `useG1Credits`, and
 *  `trustedWorkspaces: string[]`
 *  (which OpenRig explicitly overrides via `--settings`). Strips a leading UTF-8 BOM. */
export function checkAmbientAgyCliSettings(
  ambientSettingsJson: string | null,
  filePath = "~/.gemini/antigravity-cli/settings.json",
): AgyAmbientFenceCheck {
  return checkAmbientAgyJsonAllowlist(ambientSettingsJson, filePath, {
    allowTrustedWorkspaces: true, allowCreditPreference: true,
  });
}

export interface AgyAmbientReadFsOps extends AgyConfinementFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Uint8Array;
  readdir?(dirPath: string): string[];
  removeFile?(path: string): void;
  /** rmdir of an EMPTY directory, never recursive: false when the directory still holds entries. */
  removeEmptyDir?(path: string): boolean;
  realpath?(path: string): string;
  /** Descriptor-based O_NOFOLLOW|O_NONBLOCK reader required for explicit agy skill preflight and copy (nlink/size/identity checks). */
  guardedRead?: GuardedReadOps;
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
    isSharedCwdAgents?: ((cwdAgentsPath: string) => boolean) | undefined;
    workspaceRepository?: ManagedBlockGitTrackingPort;
    warnings?: string[] | undefined;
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

/** Verify every ancestor from `root` down to `targetPath` (excluding the leaf) is a real directory
 *  (refusing any symlink or non-directory ancestor) and return the leaf's `lstat` kind (or `null` if absent). */
function inspectConfinedSourceLeaf(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat">,
  root: string,
  targetPath: string,
): AgyLstatKind {
  if (!fsOps.lstat) {
    throw new Error("Refused: lstat is required for symlink-safe per-seat HOME operations");
  }
  const resolvedRoot = nodePath.resolve(root);
  const resolvedTarget = nodePath.resolve(targetPath);
  const rel = nodePath.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel)) {
    throw new Error(`Refused: source path "${targetPath}" escapes source root "${root}"`);
  }
  const rootKind = fsOps.lstat(resolvedRoot);
  if (rootKind === null) return null;
  if (rootKind !== "directory") {
    throw new Error(`Refused: source root "${resolvedRoot}" is a ${rootKind}, not a real directory`);
  }
  const parts = rel.split(nodePath.sep).filter(Boolean);
  let current = resolvedRoot;
  for (const part of parts.slice(0, -1)) {
    current = nodePath.join(current, part);
    const kind = fsOps.lstat(current);
    if (kind === null) return null;
    if (kind !== "directory") {
      throw new Error(`Refused: source ancestor "${current}" is a ${kind}, not a real directory`);
    }
  }
  return fsOps.lstat(resolvedTarget);
}

function readBytesChecked(fsOps: AgyAmbientReadFsOps, filePath: string): Uint8Array {
  if (fsOps.readFileBytes) return fsOps.readFileBytes(filePath);
  return Buffer.from(fsOps.readFile(filePath), "utf-8");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Read-only confinement check: verifies `root` and every *existing* path segment down to `targetDir`
 *  is a real directory (never a symlink/file/other) without creating or mutating any path. */
function checkConfinedExistingDir(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat">,
  root: string,
  targetDir: string,
): void {
  if (!fsOps.lstat) {
    throw new Error("Refused: lstat is required for symlink-safe per-seat HOME operations");
  }
  const resolvedRoot = nodePath.resolve(root);
  const resolvedTarget = nodePath.resolve(targetDir);
  const rel = nodePath.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || nodePath.isAbsolute(rel)) {
    throw new Error(`Refused: path "${targetDir}" escapes state root "${root}"`);
  }
  const rootKind = fsOps.lstat(resolvedRoot);
  if (rootKind === null) return;
  if (rootKind !== "directory") {
    throw new Error(`Refused: state root "${resolvedRoot}" is a ${rootKind}, not a real directory`);
  }
  const parts = rel ? rel.split(nodePath.sep).filter(Boolean) : [];
  let current = resolvedRoot;
  for (const part of parts) {
    current = nodePath.join(current, part);
    const kind = fsOps.lstat(current);
    if (kind === null) return;
    if (kind !== "directory") {
      throw new Error(`Refused: path segment "${current}" is a ${kind}, not a real directory`);
    }
  }
}

/** Read-only preflight mirroring every symlink/confinement refusal of `prepareAgyPerSeatHome` and
 *  stale exclude-manifest cleanup (workspaces-2j5m). Writes NO files — safe to run BEFORE `--stop`. */
export function preflightAgyPerSeatHome(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat">,
  stateRoot: string,
  seat: AgySeatPaths | null,
  opts: { daemonHome: string },
): { ok: true } | { ok: false; error: string } {
  try {
    if (!fsOps.lstat) {
      return { ok: false, error: "Refused: lstat is required to prepare symlink-free agy per-seat HOME" };
    }
    const resolvedStateRoot = nodePath.resolve(stateRoot);
    const stateRootKind = fsOps.lstat(resolvedStateRoot);
    if (stateRootKind !== null && stateRootKind !== "directory") {
      return { ok: false, error: `Refused: state root "${resolvedStateRoot}" is a ${stateRootKind}, not a real directory` };
    }
    const seatForPaths = seat ?? agySeatPaths(stateRoot, "__preflight__");
    const homePaths = agyPerSeatHomePaths(seatForPaths.seatDir, seatForPaths.daemonDir, opts.daemonHome);

    if (seat) {
      checkConfinedExistingDir(fsOps, stateRoot, homePaths.homeDir);
      checkConfinedExistingDir(fsOps, stateRoot, seat.daemonDir);
      checkConfinedExistingDir(fsOps, stateRoot, seat.agentsDir);
      checkConfinedExistingDir(fsOps, stateRoot, nodePath.dirname(homePaths.onboardingPath));
    }

    for (const seed of homePaths.authSeeds) {
      const srcKind = inspectConfinedSourceLeaf(fsOps, opts.daemonHome, seed.sourcePath);
      if (srcKind === null) continue;
      if (srcKind !== "file") {
        return { ok: false, error: `Refused: auth seed source "${seed.sourcePath}" is a ${srcKind}, not a regular file` };
      }
      if (seat) {
        checkConfinedExistingDir(fsOps, stateRoot, nodePath.dirname(seed.targetPath));
        const dstKind = fsOps.lstat(seed.targetPath);
        if (dstKind !== null && dstKind !== "file") {
          return { ok: false, error: `Refused: auth seed target "${seed.targetPath}" is a ${dstKind}, not a regular file` };
        }
      }
    }

    if (seat) {
      const onboardingKind = fsOps.lstat(homePaths.onboardingPath);
      if (onboardingKind !== null && onboardingKind !== "file") {
        return { ok: false, error: `Refused: onboarding target "${homePaths.onboardingPath}" is a ${onboardingKind}, not a regular file` };
      }
      const restoreKind = fsOps.lstat(homePaths.childHomeRestoreScriptPath);
      if (restoreKind !== null && restoreKind !== "file") {
        return { ok: false, error: `Refused: restore script target "${homePaths.childHomeRestoreScriptPath}" is a ${restoreKind}, not a regular file` };
      }
      for (const manifestPath of [
        seat.skillsManifestPath,
        seat.pluginsManifestPath,
        seat.rulesManifestPath,
        seat.agentsManifestPath,
        seat.mcpConfigPath,
      ]) {
        const manifestKind = fsOps.lstat(manifestPath);
        if (manifestKind !== null && manifestKind !== "file") {
          return { ok: false, error: `Refused: stale ambient manifest target "${manifestPath}" is a ${manifestKind}, not a regular file` };
        }
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

interface ValidatedAgySkillFile {
  readonly skillName: string;
  readonly relativePath: string;
  readonly nominalPath: string;
  readonly sourceRealPath: string;
}

function inspectAgySkillFileOnFd(
  guardedRead: GuardedReadOps,
  fileLabel: string,
  sourceRealPath: string,
  limits: AgyExplicitSkillLimits,
  runningTotalBytes: number,
): number {
  let fd: number;
  try {
    fd = guardedRead.openNoFollow(sourceRealPath);
  } catch (err) {
    throw new Error(
      `Refused: explicit agy skill file "${fileLabel}" (${sourceRealPath}) could not be opened safely (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  try {
    const st = guardedRead.fstat(fd);
    if (!st.isFile) {
      throw new Error(`Refused: explicit agy skill file "${fileLabel}" (${sourceRealPath}) is not a regular file`);
    }
    if (st.nlink > 1) {
      throw new Error(
        `Refused: explicit agy skill file "${fileLabel}" (${sourceRealPath}) has ${String(st.nlink)} hard links; hard-linked files are refused`,
      );
    }
    if (st.size > limits.maxFileBytes) {
      throw new Error(
        `Refused: explicit agy skill file "${fileLabel}" (${sourceRealPath}) is ${String(st.size)} bytes, exceeding the ${String(limits.maxFileBytes)}-byte per-file limit`,
      );
    }
    if (runningTotalBytes + st.size > limits.maxTotalBytes) {
      throw new Error(
        `Refused: explicit agy skills exceed maximum total size (${String(limits.maxTotalBytes)} bytes) at "${fileLabel}"`,
      );
    }
    return st.size;
  } finally {
    guardedRead.close(fd);
  }
}

function assertCopyFdSingleLink(nlink: number, fileLabel: string, sourceRealPath: string): void {
  if (nlink > 1) {
    throw new Error(
      `Refused: explicit agy skill file "${fileLabel}" (${sourceRealPath}) has ${String(nlink)} hard links at copy time; hard-linked files are refused`,
    );
  }
}

function readAgySkillFileOnFd(
  guardedRead: GuardedReadOps,
  item: ValidatedAgySkillFile,
  limits: AgyExplicitSkillLimits,
  copiedBytes: number,
): Uint8Array {
  const fileLabel = `${item.skillName}/${item.relativePath}`;
  let fd: number;
  try {
    fd = guardedRead.openNoFollow(item.sourceRealPath);
  } catch (err) {
    throw new Error(
      `Refused: explicit agy skill file "${fileLabel}" (${item.sourceRealPath}) could not be opened safely at copy time (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  try {
    const st = guardedRead.fstat(fd);
    if (!st.isFile) {
      throw new Error(`Refused: explicit agy skill file "${fileLabel}" (${item.sourceRealPath}) is not a regular file at copy time`);
    }
    assertCopyFdSingleLink(st.nlink, fileLabel, item.sourceRealPath);
    if (st.size > limits.maxFileBytes) {
      throw new Error(
        `Refused: explicit agy skill file "${fileLabel}" (${item.sourceRealPath}) is ${String(st.size)} bytes, exceeding the ${String(limits.maxFileBytes)}-byte per-file limit at copy time`,
      );
    }
    const remaining = limits.maxTotalBytes - copiedBytes;
    if (st.size > remaining) {
      throw new Error(
        `Refused: explicit agy skills exceed maximum total size (${String(limits.maxTotalBytes)} bytes) at "${fileLabel}" at copy time`,
      );
    }
    const maxRead = Math.min(limits.maxFileBytes, remaining);
    const chunks: Uint8Array[] = [];
    let totalRead = 0;
    const chunkSize = Math.max(1, Math.min(64 * 1024, maxRead + 1));
    const scratch = Buffer.alloc(chunkSize);
    for (;;) {
      const want = Math.min(scratch.length, maxRead - totalRead + 1);
      const got = guardedRead.read(fd, scratch, 0, want);
      if (got === 0) break;
      totalRead += got;
      if (totalRead > maxRead) {
        const limitLabel = maxRead === limits.maxFileBytes
          ? `${String(limits.maxFileBytes)}-byte per-file limit`
          : `maximum total size (${String(limits.maxTotalBytes)} bytes)`;
        throw new Error(
          `Refused: explicit agy skill file "${fileLabel}" (${item.sourceRealPath}) grew past the ${limitLabel} while being copied`,
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, got)));
    }
    const stAfter = guardedRead.fstat(fd);
    assertCopyFdSingleLink(stAfter.nlink, fileLabel, item.sourceRealPath);
    let same = false;
    try {
      const againReal = guardedRead.realpath(item.nominalPath);
      const identity = guardedRead.pathIdentity(againReal);
      same = againReal === item.sourceRealPath && identity.dev === st.dev && identity.ino === st.ino;
    } catch {
      same = false;
    }
    if (!same) {
      throw new Error(
        `Refused: explicit agy skill file "${fileLabel}" (${item.sourceRealPath}) changed while being copied`,
      );
    }
    const [singleChunk] = chunks;
    return chunks.length === 1 && singleChunk !== undefined ? singleChunk : Buffer.concat(chunks);
  } finally {
    guardedRead.close(fd);
  }
}

function collectValidatedAgySkillFiles(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat" | "realpath" | "readdir" | "guardedRead">,
  stateRoot: string,
  seat: AgySeatPaths | null,
  sources: readonly AgyExplicitSkillSource[],
  limits: AgyExplicitSkillLimits = DEFAULT_AGY_EXPLICIT_SKILL_LIMITS,
): ValidatedAgySkillFile[] {
  if (sources.length === 0) return [];
  if (!fsOps.lstat || !fsOps.realpath || !fsOps.readdir) {
    throw new Error("Refused: lstat, realpath, and readdir are required for explicit agy skill projection");
  }
  const checkedFs = {
    lstat: fsOps.lstat.bind(fsOps),
    realpath: fsOps.realpath.bind(fsOps),
    readdir: fsOps.readdir.bind(fsOps),
  };
  if (!fsOps.guardedRead) {
    throw new Error("Refused: guardedRead (O_NOFOLLOW/fstat descriptor reader) is required for explicit agy skill projection");
  }
  const guardedRead = fsOps.guardedRead;
  if (seat) {
    checkConfinedExistingDir(fsOps, stateRoot, seat.skillsDir);
  }
  const files: ValidatedAgySkillFile[] = [];
  let totalBytes = 0;

  for (const rawSource of sources) {
    const validated = validateAgyExplicitSkillSource(rawSource);
    if (!validated.ok) throw new Error(validated.error);

    let sourceRealRoot: string;
    try {
      sourceRealRoot = fsOps.realpath(validated.sourceRoot);
    } catch (err) {
      throw new Error(
        `Refused: explicit agy skill source root "${validated.sourceRoot}" cannot be resolved (${err instanceof Error ? err.message : String(err)})`,
        { cause: err },
      );
    }
    const rootKind = fsOps.lstat(sourceRealRoot);
    if (rootKind !== "directory") {
      throw new Error(`Refused: explicit agy skill source root "${validated.sourceRoot}" is a ${String(rootKind)}, not a directory`);
    }

    const candidateNames = validated.skillNames
      ? [...validated.skillNames]
      : [...fsOps.readdir(validated.sourceRoot)].sort();

    for (const skillName of candidateNames) {
      if (!isSafeAgySkillName(skillName)) {
        throw new Error(`Refused: explicit agy skill entry "${skillName}" under "${validated.sourceRoot}" is not a safe directory name`);
      }
      const skillNominalDir = nodePath.join(validated.sourceRoot, skillName);
      let skillRealDir: string;
      try {
        skillRealDir = fsOps.realpath(skillNominalDir);
      } catch (err) {
        throw new Error(
          `Refused: explicit agy skill "${skillName}" at "${skillNominalDir}" cannot be resolved (${err instanceof Error ? err.message : String(err)})`,
          { cause: err },
        );
      }
      const dirContainment = validateAgySkillEntryContainment({
        sourceRealRoot,
        entryLabel: `directory "${skillName}"`,
        nominalPath: skillNominalDir,
        entryRealPath: skillRealDir,
      });
      if (!dirContainment.ok) throw new Error(dirContainment.error);

      const skillKind = fsOps.lstat(skillRealDir);
      if (skillKind !== "directory") {
        if (validated.skillNames) {
          throw new Error(`Refused: declared explicit agy skill "${skillName}" at "${skillNominalDir}" is a ${String(skillKind)}, not a directory`);
        }
        continue;
      }

      const skillMdNominal = nodePath.join(skillNominalDir, "SKILL.md");
      let skillMdExists = false;
      if (fsOps.lstat(skillMdNominal) !== null) {
        let skillMdReal: string;
        try {
          skillMdReal = fsOps.realpath(skillMdNominal);
        } catch (err) {
          throw new Error(
            `Refused: explicit agy skill file "${skillMdNominal}" cannot be resolved (${err instanceof Error ? err.message : String(err)})`,
            { cause: err },
          );
        }
        const mdContainment = validateAgySkillEntryContainment({
          sourceRealRoot,
          entryLabel: `file "${skillName}/SKILL.md"`,
          nominalPath: skillMdNominal,
          entryRealPath: skillMdReal,
        });
        if (!mdContainment.ok) throw new Error(mdContainment.error);
        skillMdExists = fsOps.lstat(skillMdReal) === "file";
      }
      if (!skillMdExists) {
        if (validated.skillNames) {
          throw new Error(`Refused: declared explicit agy skill "${skillName}" under "${validated.sourceRoot}" has no readable SKILL.md`);
        }
        continue;
      }

      const visitedRealDirs: Set<string> = new Set([skillRealDir]);
      const walk = (nominalDir: string, relPrefix: string, depth: number): void => {
        for (const entry of [...checkedFs.readdir(nominalDir)].sort()) {
          if (!isSafeAgySkillName(entry)) {
            throw new Error(`Refused: unsafe entry name "${entry}" inside explicit agy skill "${skillName}"`);
          }
          const childNominal = nodePath.join(nominalDir, entry);
          const childRel = relPrefix ? nodePath.join(relPrefix, entry) : entry;
          let childReal: string;
          try {
            childReal = checkedFs.realpath(childNominal);
          } catch (err) {
            throw new Error(
              `Refused: explicit agy skill entry "${childNominal}" cannot be resolved (${err instanceof Error ? err.message : String(err)})`,
              { cause: err },
            );
          }
          const containment = validateAgySkillEntryContainment({
            sourceRealRoot,
            entryLabel: `entry "${skillName}/${childRel}"`,
            nominalPath: childNominal,
            entryRealPath: childReal,
          });
          if (!containment.ok) throw new Error(containment.error);

          const kind = checkedFs.lstat(childReal);
          if (kind === "directory") {
            const nextDepth = depth + 1;
            if (nextDepth > limits.maxDepth) {
              throw new Error(
                `Refused: explicit agy skill "${skillName}/${childRel}" exceeds maximum directory depth (${String(limits.maxDepth)})`,
              );
            }
            if (visitedRealDirs.has(childReal)) {
              throw new Error(`Refused: cyclic directory link at "${childNominal}" inside explicit agy skill "${skillName}"`);
            }
            visitedRealDirs.add(childReal);
            walk(childNominal, childRel, nextDepth);
          } else if (kind === "file") {
            if (files.length + 1 > limits.maxFiles) {
              throw new Error(
                `Refused: explicit agy skills exceed maximum file count (${String(limits.maxFiles)}) at "${skillName}/${childRel}"`,
              );
            }
            const fileSize = inspectAgySkillFileOnFd(
              guardedRead,
              `${skillName}/${childRel}`,
              childReal,
              limits,
              totalBytes,
            );
            totalBytes += fileSize;
            if (seat) {
              const targetPath = nodePath.join(seat.skillsDir, skillName, childRel);
              checkConfinedExistingDir(fsOps, stateRoot, nodePath.dirname(targetPath));
              const dstKind = checkedFs.lstat(targetPath);
              if (dstKind !== null && dstKind !== "file") {
                throw new Error(`Refused: explicit agy skill target "${targetPath}" is a ${dstKind}, not a regular file`);
              }
            }
            files.push({ skillName, relativePath: childRel, nominalPath: childNominal, sourceRealPath: childReal });
          } else {
            throw new Error(`Refused: explicit agy skill entry "${childNominal}" resolves to unsupported file type ${String(kind)}`);
          }
        }
      };
      walk(skillNominalDir, "", 0);
    }
  }
  return files;
}

const AGY_EXPLICIT_SKILLS_MANIFEST_VERSION = 1;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** One file the projector wrote: its path under `<seatDir>/workspace/.agents/skills/` ("<skill>/<relative path>") and the sha256 of
 *  every byte content it wrote there that is not yet superseded. Only a file whose current bytes match one of them is still the
 *  projector's: anything else (a persona or startup skill written over it) is left alone. */
interface AgyExplicitSkillsManifestEntry {
  readonly path: string;
  readonly sha256: readonly string[];
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function managedSkillKey(skillName: string, relativePath: string): string {
  return [skillName, ...relativePath.split(nodePath.sep)].join("/");
}

/** The absolute target of a manifest path, refusing any path the projector could not have written (each segment a safe name). */
function managedSkillTarget(seat: AgySeatPaths, key: string): string {
  const parts = key.split("/");
  if (parts.length < 2 || !parts.every((part) => isSafeAgySkillName(part))) {
    throw new Error(`Refused: explicit agy skills manifest "${seat.explicitSkillsManifestPath}" names an unsafe path "${key}"`);
  }
  return nodePath.join(seat.skillsDir, ...parts);
}

function parseAgyExplicitSkillsManifest(raw: string, manifestPath: string): AgyExplicitSkillsManifestEntry[] {
  const invalid = (why: string): Error =>
    new Error(`Refused: explicit agy skills manifest "${manifestPath}" is invalid (${why}); remove it only after checking the seat's skills`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Refused: explicit agy skills manifest "${manifestPath}" is not valid JSON (${err instanceof Error ? err.message : String(err)})`, { cause: err });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid("not an object");
  const obj = parsed as Record<string, unknown>;
  if (obj["version"] !== AGY_EXPLICIT_SKILLS_MANIFEST_VERSION) throw invalid("unknown version");
  const files = obj["files"];
  if (!Array.isArray(files)) throw invalid("files is not a list");
  const entries: AgyExplicitSkillsManifestEntry[] = [];
  for (const item of files as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid("an entry is not an object");
    const entry = item as Record<string, unknown>;
    const path = entry["path"];
    const hashes = entry["sha256"];
    if (typeof path !== "string") throw invalid("an entry has no path");
    if (!Array.isArray(hashes) || hashes.length === 0 || !hashes.every((h) => typeof h === "string" && SHA256_HEX.test(h))) {
      throw invalid(`entry "${path}" has no sha256 list`);
    }
    entries.push({ path, sha256: hashes as string[] });
  }
  return entries;
}

/** Read the projector's own record without following a link: a missing manifest is an empty record; a link, a directory or
 *  unparsable content refuses (fail closed) rather than guessing what the projector wrote. */
function readAgyExplicitSkillsManifest(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat" | "readFile">,
  stateRoot: string,
  seat: AgySeatPaths,
): AgyExplicitSkillsManifestEntry[] {
  checkConfinedExistingDir(fsOps, stateRoot, seat.daemonDir);
  if (!fsOps.lstat) {
    throw new Error("Refused: lstat is required for symlink-safe per-seat HOME operations");
  }
  const kind = fsOps.lstat(seat.explicitSkillsManifestPath);
  if (kind === null) return [];
  if (kind !== "file") {
    throw new Error(`Refused: explicit agy skills manifest "${seat.explicitSkillsManifestPath}" is a ${kind}, not a regular file`);
  }
  const entries = parseAgyExplicitSkillsManifest(fsOps.readFile(seat.explicitSkillsManifestPath), seat.explicitSkillsManifestPath);
  for (const entry of entries) managedSkillTarget(seat, entry.path);
  return entries;
}

interface StaleAgySkillFile {
  readonly key: string;
  readonly target: string;
  readonly sha256: readonly string[];
}

/** Recorded files the current declaration no longer projects. Read-only: refuses (fail closed) when a recorded path, or any
 *  directory above it inside the state root, is now a link or another non-file, so no delete ever goes through a link. */
function planStaleAgySkillFiles(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat">,
  stateRoot: string,
  seat: AgySeatPaths,
  recorded: readonly AgyExplicitSkillsManifestEntry[],
  keep: ReadonlySet<string>,
): StaleAgySkillFile[] {
  const stale: StaleAgySkillFile[] = [];
  for (const entry of recorded) {
    if (keep.has(entry.path)) continue;
    const target = managedSkillTarget(seat, entry.path);
    checkConfinedExistingDir(fsOps, stateRoot, nodePath.dirname(target));
    if (!fsOps.lstat) {
      throw new Error("Refused: lstat is required for symlink-safe per-seat HOME operations");
    }
    const kind = fsOps.lstat(target);
    if (kind === null) continue;
    if (kind !== "file") {
      throw new Error(`Refused: managed explicit agy skill file "${target}" is now a ${kind}; it is not removed through a link or replaced type`);
    }
    stale.push({ key: entry.path, target, sha256: entry.sha256 });
  }
  return stale;
}

/** sha256 of a file's current bytes, read on an O_NOFOLLOW descriptor; null when it is no longer a regular file within the
 *  per-file limit (so it cannot be bytes the projector wrote). */
function currentAgySkillFileHash(guardedRead: GuardedReadOps, target: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = guardedRead.openNoFollow(target);
  } catch (err) {
    throw new Error(
      `Refused: managed explicit agy skill file "${target}" could not be opened safely for removal (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  try {
    const st = guardedRead.fstat(fd);
    if (!st.isFile || st.size > maxBytes) return null;
    const hash = createHash("sha256");
    const scratch = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const got = guardedRead.read(fd, scratch, 0, scratch.length);
      if (got === 0) break;
      total += got;
      if (total > maxBytes) return null;
      hash.update(scratch.subarray(0, got));
    }
    return hash.digest("hex");
  } finally {
    guardedRead.close(fd);
  }
}

function writeAgyExplicitSkillsManifest(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  files: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const entries = [...files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, hashes]) => ({ path, sha256: [...hashes].sort() }));
  ensureConfinedDir(fsOps, stateRoot, seat.daemonDir);
  writeConfinedFile(
    fsOps,
    stateRoot,
    seat.explicitSkillsManifestPath,
    `${JSON.stringify({ version: AGY_EXPLICIT_SKILLS_MANIFEST_VERSION, files: entries }, null, 2)}\n`,
  );
}

/** Remove directories the removal left empty, from the file's own directory up to (never including) the seat's skills dir.
 *  rmdir only: a directory still holding anything (a persona file) stops the walk. */
function pruneEmptyAgySkillDirs(fsOps: AgyAmbientReadFsOps, seat: AgySeatPaths, removedTarget: string): void {
  if (!fsOps.removeEmptyDir || !fsOps.lstat) return;
  const skillsDir = nodePath.resolve(seat.skillsDir);
  let dir = nodePath.dirname(nodePath.resolve(removedTarget));
  while (dir !== skillsDir && dir.startsWith(`${skillsDir}${nodePath.sep}`)) {
    if (fsOps.lstat(dir) !== "directory") return;
    if (!fsOps.removeEmptyDir(dir)) return;
    dir = nodePath.dirname(dir);
  }
}

/** dlno.5 F1: an empty declaration on a seat that holds no record has nothing to reconcile. Decided this way only for fs ops
 *  with no lstat, which cannot check links at all; with lstat the full checks run, so a record that is a link (dangling or
 *  not) or sits under one still refuses. A record that exists is never skipped, and nothing is written or deleted here. */
function agyExplicitSkillsHaveNothingToReconcile(
  fsOps: Pick<AgyConfinementFsOps, "exists" | "lstat">,
  seat: AgySeatPaths,
  sources: readonly AgyExplicitSkillSource[],
): boolean {
  return sources.length === 0 && !fsOps.lstat && !fsOps.exists(seat.explicitSkillsManifestPath);
}

/** Read-only preflight for Option 3B explicit agy skill projection (workspaces-dlno.5 + workspaces-2j5m).
 *  Validates every declared source root, skill entry, symlink containment (h07j), single hard-link
 *  descriptor check (nlink === 1), file-count / byte / depth caps, and target path without writing; and, for an existing seat,
 *  that the projector's own record is readable and that no file it would now withdraw has become a link (dlno.5 F1). */
export function preflightAgyExplicitSkills(
  fsOps: Pick<AgyAmbientReadFsOps, "lstat" | "realpath" | "readdir" | "guardedRead" | "readFile" | "exists">,
  stateRoot: string,
  seat: AgySeatPaths | null,
  sources: readonly AgyExplicitSkillSource[],
  limits: AgyExplicitSkillLimits = DEFAULT_AGY_EXPLICIT_SKILL_LIMITS,
): { ok: true } | { ok: false; error: string } {
  try {
    if (seat && agyExplicitSkillsHaveNothingToReconcile(fsOps, seat, sources)) return { ok: true };
    const files = collectValidatedAgySkillFiles(fsOps, stateRoot, seat, sources, limits);
    if (seat) {
      const recorded = readAgyExplicitSkillsManifest(fsOps, stateRoot, seat);
      planStaleAgySkillFiles(fsOps, stateRoot, seat, recorded, new Set(files.map((f) => managedSkillKey(f.skillName, f.relativePath))));
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Option 3B explicit agy skill projection (workspaces-dlno.5): validates every declared skill directory
 *  and nested entry against h07j physical containment inside its declared source root (refusing escaping
 *  symlinks, hard-linked files nlink > 1, and trees over file-count/byte/depth caps fail-closed), then
 *  re-checks nlink/kind/size/identity on a fresh O_NOFOLLOW descriptor for every file at copy time before
 *  writing regular files (zero symlinks) at mode 0600 into `<seatDir>/workspace/.agents/skills/<skillName>/...`.
 *  Never touches `<seatHome>/.gemini/config/skills/`.
 *
 *  Reconciles, on every launch, resume and handover and for an EMPTY declaration too (dlno.5 F1): the projected set becomes
 *  exactly the current declaration. It deletes only files recorded in its own manifest whose bytes are still the ones it
 *  wrote, never follows a link to delete (a recorded path that became a link refuses), and removes a directory only once
 *  empty. The manifest is widened to the union before any write and narrowed to the declaration after, so a crash between
 *  the two never leaves a projected file unrecorded. */
export function projectAgyExplicitSkills(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  sources: readonly AgyExplicitSkillSource[],
  limits: AgyExplicitSkillLimits = DEFAULT_AGY_EXPLICIT_SKILL_LIMITS,
): { projected: string[]; removed: string[] } {
  if (agyExplicitSkillsHaveNothingToReconcile(fsOps, seat, sources)) return { projected: [], removed: [] };
  const validatedFiles = collectValidatedAgySkillFiles(fsOps, stateRoot, seat, sources, limits);
  const recorded = readAgyExplicitSkillsManifest(fsOps, stateRoot, seat);
  if (validatedFiles.length === 0 && recorded.length === 0) return { projected: [], removed: [] };
  if (!fsOps.guardedRead) {
    throw new Error("Refused: guardedRead (O_NOFOLLOW/fstat descriptor reader) is required for explicit agy skill reconciliation");
  }
  const guardedRead = fsOps.guardedRead;
  const verifiedWrites: { key: string; skillName: string; targetPath: string; bytes: Uint8Array; sha256: string }[] = [];
  let copiedBytes = 0;
  for (const item of validatedFiles) {
    const bytes = readAgySkillFileOnFd(guardedRead, item, limits, copiedBytes);
    copiedBytes += bytes.length;
    verifiedWrites.push({
      key: managedSkillKey(item.skillName, item.relativePath),
      skillName: item.skillName,
      targetPath: nodePath.join(seat.skillsDir, item.skillName, item.relativePath),
      bytes,
      sha256: sha256Hex(bytes),
    });
  }
  const declared = new Set(verifiedWrites.map((w) => w.key));
  const stale = planStaleAgySkillFiles(fsOps, stateRoot, seat, recorded, declared);
  if (stale.length > 0 && !fsOps.removeFile) {
    throw new Error("Refused: removeFile is required to withdraw explicit agy skills no longer declared");
  }

  const widened: Map<string, Set<string>> = new Map(recorded.map((e) => [e.path, new Set(e.sha256)]));
  for (const write of verifiedWrites) {
    const hashes = widened.get(write.key) ?? new Set<string>();
    hashes.add(write.sha256);
    widened.set(write.key, hashes);
  }
  writeAgyExplicitSkillsManifest(fsOps, stateRoot, seat, widened);

  const projectedSkills: Set<string> = new Set();
  for (const entry of verifiedWrites) {
    writeConfinedBytes(fsOps, stateRoot, entry.targetPath, entry.bytes, 0o600);
    projectedSkills.add(entry.skillName);
  }

  const removed: string[] = [];
  for (const file of stale) {
    const current = currentAgySkillFileHash(guardedRead, file.target, limits.maxFileBytes);
    if (current === null || !file.sha256.includes(current)) continue;
    if (!fsOps.removeFile) {
      throw new Error("Refused: removeFile is required to withdraw explicit agy skills no longer declared");
    }
    fsOps.removeFile(file.target);
    removed.push(file.key);
    pruneEmptyAgySkillDirs(fsOps, seat, file.target);
  }

  writeAgyExplicitSkillsManifest(fsOps, stateRoot, seat, new Map(verifiedWrites.map((w) => [w.key, new Set([w.sha256])])));
  return { projected: [...projectedSkills].sort(), removed: removed.sort() };
}

/** Prepare the confined per-seat HOME (`<seatDir>/home`, mode 0700), seed the auth/account-scope files (AGY_AUTH_SEED_REL_PATHS)
 *  (0600 atomic, symlink-refusing, refreshed on source change or loosened permissions), write
 *  `<seatHome>/.gemini/antigravity-cli/cache/onboarding.json` (0600, per dlno.3 — NEVER config.json),
 *  write `<seatDir>/daemon/restore-child-home.sh` (0600, guarded self-unsetting BASH_ENV restore),
 *  and return the Option 1A launch/resume environment block. */
export function prepareAgyPerSeatHome(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  opts: { daemonHome: string; daemonXdgConfigHome?: string | undefined },
): Record<string, string> {
  if (!fsOps.lstat) {
    throw new Error("Refused: lstat is required to prepare symlink-free agy per-seat HOME");
  }
  const homePaths = agyPerSeatHomePaths(seat.seatDir, seat.daemonDir, opts.daemonHome);
  ensureConfinedDir(fsOps, stateRoot, homePaths.homeDir);
  ensureConfinedDir(fsOps, stateRoot, seat.daemonDir);
  if (fsOps.statMode && fsOps.chmod && (fsOps.statMode(homePaths.homeDir) & 0o077) !== 0) {
    fsOps.chmod(homePaths.homeDir, 0o700);
  }

  // 1. Seed the auth/account-scope files (never logged; 0600 atomic; symlink-refusing; an absent source is skipped).
  for (const seed of homePaths.authSeeds) {
    const srcKind = inspectConfinedSourceLeaf(fsOps, opts.daemonHome, seed.sourcePath);
    if (srcKind === null) continue;
    if (srcKind !== "file") {
      throw new Error(`Refused: auth seed source "${seed.sourcePath}" is a ${srcKind}, not a regular file`);
    }
    const srcBytes = readBytesChecked(fsOps, seed.sourcePath);
    ensureConfinedDir(fsOps, stateRoot, nodePath.dirname(seed.targetPath));
    const dstKind = fsOps.lstat(seed.targetPath);
    if (dstKind !== null && dstKind !== "file") {
      throw new Error(`Refused: auth seed target "${seed.targetPath}" is a ${dstKind}, not a regular file`);
    }
    const needsRefresh = dstKind === null
      || !bytesEqual(readBytesChecked(fsOps, seed.targetPath), srcBytes)
      || (fsOps.statMode !== undefined && (fsOps.statMode(seed.targetPath) & 0o077) !== 0);
    if (needsRefresh) {
      writeConfinedBytes(fsOps, stateRoot, seed.targetPath, srcBytes, 0o600);
    }
  }

  // 2. Seed interactive PTY onboarding suppression at cache/onboarding.json (dlno.3 verified; never config.json).
  ensureConfinedDir(fsOps, stateRoot, nodePath.dirname(homePaths.onboardingPath));
  const onboardingKind = fsOps.lstat(homePaths.onboardingPath);
  if (onboardingKind !== null && onboardingKind !== "file") {
    throw new Error(`Refused: onboarding target "${homePaths.onboardingPath}" is a ${onboardingKind}, not a regular file`);
  }
  const needsOnboardingWrite = onboardingKind === null
    || fsOps.readFile(homePaths.onboardingPath) !== AGY_PER_SEAT_HOME_ONBOARDING_JSON
    || (fsOps.statMode !== undefined && (fsOps.statMode(homePaths.onboardingPath) & 0o077) !== 0);
  if (needsOnboardingWrite) {
    writeConfinedFile(fsOps, stateRoot, homePaths.onboardingPath, AGY_PER_SEAT_HOME_ONBOARDING_JSON, 0o600);
  }

  // 3. Write daemon-private guarded BASH_ENV restore script (mode 0600, outside --add-dir).
  const restoreScript = renderChildHomeRestoreScript({
    seatHome: homePaths.homeDir,
    seatXdgConfigHome: homePaths.xdgConfigHome,
    daemonHome: opts.daemonHome,
    daemonXdgConfigHome: opts.daemonXdgConfigHome,
  });
  writeConfinedFile(fsOps, stateRoot, homePaths.childHomeRestoreScriptPath, restoreScript, 0o600);

  const gitConfigCandidate = nodePath.join(opts.daemonHome, ".gitconfig");
  const gitConfigGlobal = fsOps.exists(gitConfigCandidate) ? gitConfigCandidate : undefined;
  return buildAgyPerSeatHomeEnv({
    seatHome: homePaths.homeDir,
    seatXdgConfigHome: homePaths.xdgConfigHome,
    childHomeRestoreScriptPath: homePaths.childHomeRestoreScriptPath,
    daemonHome: opts.daemonHome,
    gitConfigGlobal,
  });
}

/** Option 2A lazy one-time per-`<cid>` copy-in on resume:
 *  Validates `<cid>`, checks whether `<seatHome>` already holds the conversation (no-op if present),
 *  refuses any symlink/FIFO/device at every source or target ancestor/entry, copies `<cid>.db`, `-wal`, `-shm`,
 *  `.pb`, `brain/<cid>/`, `annotations/<cid>[.<ext>]`, and `implicit/<cid>[.<ext>]` non-destructively at 0700/0600,
 *  and NEVER copies or symlinks `conversation_summaries.db` or `history.jsonl`. */
export function copyAgyConversationIntoSeatHome(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  opts: { daemonHome: string; resumeToken: string },
): { copied: boolean; filesCopied: number } {
  if (!fsOps.lstat) {
    throw new Error("Refused: lstat is required for symlink-safe agy conversation copy-in");
  }
  const lstat = fsOps.lstat.bind(fsOps);
  const planned = agyConversationMigrationEntries({
    resumeToken: opts.resumeToken,
    daemonHome: opts.daemonHome,
    seatHome: seat.homeDir,
  });
  if (!planned.ok) {
    throw new Error(`Refused: ${planned.error}`);
  }
  const { plan } = planned;

  // One-time check: if the seat already has conversations/<cid>.db or .pb, never overwrite it.
  for (const sentinel of plan.sentinelTargetPaths) {
    const sentinelDir = nodePath.dirname(sentinel);
    const sentinelKind = fsOps.lstat(sentinel);
    if (sentinelKind !== null) {
      ensureConfinedDir(fsOps, stateRoot, sentinelDir);
      if (sentinelKind !== "file") {
        throw new Error(`Refused: conversation target "${sentinel}" is a ${sentinelKind}, not a regular file`);
      }
      return { copied: false, filesCopied: 0 };
    }
  }

  const srcCliKind = inspectConfinedSourceLeaf(fsOps, opts.daemonHome, plan.sourceCliDir);
  if (srcCliKind === null) return { copied: false, filesCopied: 0 };
  if (srcCliKind !== "directory") {
    throw new Error(`Refused: conversation source root "${plan.sourceCliDir}" is a ${srcCliKind}, not a real directory`);
  }

  let filesCopied = 0;

  const copySingleFile = (srcPath: string, dstPath: string): void => {
    const kind = inspectConfinedSourceLeaf(fsOps, opts.daemonHome, srcPath);
    if (kind === null) return;
    if (kind !== "file") {
      throw new Error(`Refused: conversation source "${srcPath}" is a ${kind}, not a regular file`);
    }
    const bytes = readBytesChecked(fsOps, srcPath);
    writeConfinedBytes(fsOps, stateRoot, dstPath, bytes, 0o600);
    filesCopied += 1;
  };

  const copyTree = (srcDir: string, dstDir: string): void => {
    const dirKind = inspectConfinedSourceLeaf(fsOps, opts.daemonHome, srcDir);
    if (dirKind === null) return;
    if (dirKind !== "directory") {
      throw new Error(`Refused: conversation source directory "${srcDir}" is a ${dirKind}, not a real directory`);
    }
    ensureConfinedDir(fsOps, stateRoot, dstDir);
    if (!fsOps.readdir) {
      throw new Error(`Refused: readdir unavailable while copying conversation directory "${srcDir}"`);
    }
    for (const entry of [...fsOps.readdir(srcDir)].sort()) {
      if (!entry || entry === "." || entry === ".." || entry.includes("/") || entry.includes("\\") || entry.includes("\0")) {
        throw new Error(`Refused: unsafe entry name "${entry}" inside "${srcDir}"`);
      }
      if (AGY_FORBIDDEN_SHARED_CONVERSATION_FILES.has(entry)) {
        throw new Error(`Refused: shared file "${entry}" must never be copied into seat home`);
      }
      const childSrc = nodePath.join(srcDir, entry);
      const childDst = nodePath.join(dstDir, entry);
      const childKind = lstat(childSrc);
      if (childKind === "file") {
        const bytes = readBytesChecked(fsOps, childSrc);
        writeConfinedBytes(fsOps, stateRoot, childDst, bytes, 0o600);
        filesCopied += 1;
      } else if (childKind === "directory") {
        copyTree(childSrc, childDst);
      } else if (childKind !== null) {
        throw new Error(`Refused: conversation entry "${childSrc}" is a ${childKind}, not a regular file or directory`);
      }
    }
  };

  for (const rel of plan.exactFileRelPaths) {
    copySingleFile(nodePath.join(plan.sourceCliDir, rel), nodePath.join(plan.targetCliDir, rel));
  }
  for (const rel of plan.directoryRelPaths) {
    copyTree(nodePath.join(plan.sourceCliDir, rel), nodePath.join(plan.targetCliDir, rel));
  }
  for (const dirRelPath of plan.exactOrExtDirRelPaths) {
    const srcSubDir = nodePath.join(plan.sourceCliDir, dirRelPath);
    const subKind = inspectConfinedSourceLeaf(fsOps, opts.daemonHome, srcSubDir);
    if (subKind === null) continue;
    if (subKind !== "directory") {
      throw new Error(`Refused: conversation source directory "${srcSubDir}" is a ${subKind}, not a real directory`);
    }
    if (!fsOps.readdir) {
      throw new Error(`Refused: readdir unavailable while scanning "${srcSubDir}"`);
    }
    for (const entry of [...fsOps.readdir(srcSubDir)].sort()) {
      if (!matchesAgyConversationEntry(entry, plan.cid) || AGY_FORBIDDEN_SHARED_CONVERSATION_FILES.has(entry)) continue;
      const entrySrc = nodePath.join(srcSubDir, entry);
      const entryDst = nodePath.join(plan.targetCliDir, dirRelPath, entry);
      const entryKind = fsOps.lstat(entrySrc);
      if (entryKind === "file") {
        copySingleFile(entrySrc, entryDst);
      } else if (entryKind === "directory") {
        copyTree(entrySrc, entryDst);
      } else if (entryKind !== null) {
        throw new Error(`Refused: conversation entry "${entrySrc}" is a ${entryKind}, not a regular file or directory`);
      }
    }
  }

  return { copied: filesCopied > 0, filesCopied };
}

export type AgyAmbientFencePreflightResult =
  | { ok: true; disabledMcpContent?: string }
  | { ok: false; error: string };

/** Read-only fail-closed check of every ambient isolation fence (`hooks.json` across
 *  `~/.gemini/config/`, `~/.gemini/`, and `~/.gemini/antigravity-cli/`, `config.json` and
 *  `antigravity-cli/settings.json` permission rules, `global_workflows/`, and `mcp_config.json`).
 *  Writes NO files — safe to run BEFORE `--stop` takes a live occupant down (workspaces-q0o2).
 *  When `opts?.perSeatHomeActive` is strictly true (workspaces-dlno.4), the seat runs inside an isolated
 *  per-seat HOME and never reads operator `~/.gemini/*`, so the ambient refusal fence is lifted. */
export function checkAgyAmbientIsolationFences(
  fsOps: Pick<AgyAmbientReadFsOps, "exists" | "readFile" | "readdir">,
  operatorGeminiConfigDir: string | undefined,
  errorPrefix: string,
  opts?: { perSeatHomeActive?: boolean },
): AgyAmbientFencePreflightResult {
  if (opts?.perSeatHomeActive === true || !operatorGeminiConfigDir) return { ok: true };
  const cfgDir = operatorGeminiConfigDir;
  const geminiHome = nodePath.dirname(cfgDir);

  // 1. Ambient hooks.json across all 3 paths agy 1.5.25 probes (fail-closed)
  const hookPaths = [...new Set([
    nodePath.join(cfgDir, "hooks.json"),
    nodePath.join(geminiHome, "hooks.json"),
    nodePath.join(geminiHome, "antigravity-cli", "hooks.json"),
  ])];
  for (const ambientHooksPath of hookPaths) {
    if (!fsOps.exists(ambientHooksPath)) continue;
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

  // 2a. Ambient config.json global permission rules (fail-closed)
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

  // 2b. Ambient antigravity-cli/settings.json global permission rules (fail-closed)
  const ambientCliSettingsPath = nodePath.join(geminiHome, "antigravity-cli", "settings.json");
  if (fsOps.exists(ambientCliSettingsPath)) {
    let ambientCliSettingsRaw: string;
    try {
      ambientCliSettingsRaw = fsOps.readFile(ambientCliSettingsPath);
    } catch (err) {
      return {
        ok: false,
        error: `${errorPrefix}: unable to read ${ambientCliSettingsPath} (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    const settingsCheck = checkAmbientAgyCliSettings(ambientCliSettingsRaw, ambientCliSettingsPath);
    if (!settingsCheck.ok) {
      return { ok: false, error: `${errorPrefix}: ${settingsCheck.error}` };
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
    const [firstEntry] = entries;
    if (firstEntry !== undefined) {
      const sample = nodePath.join(wfDir, firstEntry);
      return {
        ok: false,
        error: `${errorPrefix}: ${wfDir} contains global workflow files (e.g. ${sample}) that agy cannot exclude per workspace; remove or move them before launching isolated agy seats`,
      };
    }
  }

  // 4. Ambient mcp_config.json (fail-closed disable manifest validation — read-only here)
  const ambientMcpPath = nodePath.join(cfgDir, "mcp_config.json");
  let disabledMcpContent: string | undefined;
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
      disabledMcpContent = disabledMcp.content;
    }
  }

  return disabledMcpContent ? { ok: true, disabledMcpContent } : { ok: true };
}

/** Write lean-seat exclude manifests into `<seatDir>/workspace/.agents/` and enforce all fail-closed
 *  ambient isolation fences (`hooks.json` across `~/.gemini/config/`, `~/.gemini/`, and
 *  `~/.gemini/antigravity-cli/`, `config.json` and `antigravity-cli/settings.json` permission rules,
 *  `global_workflows/`, and `mcp_config.json`) consistently for both launch and resume.
 *  When `opts?.perSeatHomeActive` is strictly true (workspaces-dlno.4), the seat runs inside an isolated
 *  per-seat HOME and never reads operator `~/.gemini/*`, so the ambient refusal fence is lifted. */
export function prepareAgyLeanSeatManifests(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  operatorGeminiConfigDir: string | undefined,
  errorPrefix: string,
  opts?: { perSeatHomeActive?: boolean },
): AgyAmbientFenceCheck {
  if (opts?.perSeatHomeActive === true) {
    // Per-seat HOME is genuinely active (workspaces-dlno.5): retire writing ambient exclude manifests
    // (skills.json / plugins.json / rules.json / agents.json / mcp_config.json) and remove any stale
    // regular-file manifests left behind by a pre-isolation launch without following symlinks.
    for (const staleManifestPath of [
      seat.skillsManifestPath,
      seat.pluginsManifestPath,
      seat.rulesManifestPath,
      seat.agentsManifestPath,
      seat.mcpConfigPath,
    ]) {
      const kind = fsOps.lstat ? fsOps.lstat(staleManifestPath) : (fsOps.exists(staleManifestPath) ? "file" : null);
      if (kind === null) continue;
      if (kind !== "file") {
        return { ok: false, error: `${errorPrefix}: stale ambient manifest "${staleManifestPath}" is a ${kind}, not a regular file` };
      }
      checkConfinedExistingDir(fsOps, stateRoot, nodePath.dirname(staleManifestPath));
      if (fsOps.removeFile) {
        fsOps.removeFile(staleManifestPath);
      }
    }
    return { ok: true };
  }
  const fenceCheck = checkAgyAmbientIsolationFences(fsOps, operatorGeminiConfigDir, errorPrefix, opts);
  if (!fenceCheck.ok) return fenceCheck;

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

  if (fenceCheck.disabledMcpContent) {
    writeConfinedFile(fsOps, stateRoot, seat.mcpConfigPath, fenceCheck.disabledMcpContent);
  }

  return { ok: true };
}

/**
 * workspaces-q0ygw.5: Project the read-only `openrig_code_mode` MCP server into the seat's confined
 * `<seatDir>/workspace/.agents/mcp_config.json` when `codeMode === true`. Preserves any disabled
 * ambient MCP entries already written by `prepareAgyLeanSeatManifests`. No-op when `codeMode !== true`.
 */
export function projectAgyCodeModeMcpConfig(
  fsOps: AgyAmbientReadFsOps,
  stateRoot: string,
  seat: AgySeatPaths,
  opts: {
    readonly codeMode?: boolean | undefined;
    readonly nodeBinary: string;
    readonly mcpServerPath: string;
    readonly workspaceRoot: string;
  },
): void {
  let existing: string | null = null;
  if (fsOps.exists(seat.mcpConfigPath)) {
    try {
      existing = fsOps.readFile(seat.mcpConfigPath);
    } catch {
      existing = null;
    }
  }
  if (opts.codeMode !== true) {
    const stripped = stripAgyCodeModeMcpConfigJson(existing);
    if (stripped !== null) {
      writeConfinedFile(fsOps, stateRoot, seat.mcpConfigPath, stripped);
    }
    return;
  }
  const merged = buildAgyCodeModeMcpConfigJson(existing, {
    nodeBinary: opts.nodeBinary,
    mcpServerPath: opts.mcpServerPath,
    workspaceRoot: opts.workspaceRoot,
  });
  writeConfinedFile(fsOps, stateRoot, seat.mcpConfigPath, merged);
}

export function buildAgyHooksJson(opts: {
  hookScriptPath: string;
  statusPath: string;
  stateRoot: string;
  launchId: string;
  sessionName: string;
  nodeExecPath?: string;
  preToolUseGuard?: AgyPreToolUseGuardLaunchSpec | null | undefined;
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
  const doc: Record<string, unknown> = {
    "openrig-status": {
      SessionStart: handler,
      PreInvocation: handler,
      PostInvocation: handler,
      Stop: handler,
    },
  };
  if (opts.preToolUseGuard) {
    doc[AGY_PRE_TOOL_USE_GUARD_HOOK_NAME] = buildAgyPreToolUseGuardHookConfig(opts.preToolUseGuard, nodeBin);
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export interface BuildAgyCommandOptions {
  workspaceDir: string;
  settingsPath: string;
  logPath: string;
  model?: string | undefined;
  effort?: string | undefined;
  posture: AgyPermissionPosture;
  resumeToken?: string | undefined;
  binary?: string | undefined;
  /** Option 1A per-seat HOME env assignments emitted via `env` when per-seat HOME isolation is active. */
  perSeatHomeEnv?: Readonly<Record<string, string>> | undefined;
}

/** Resolve agy permission posture via the domain PermissionPosture decision. Unset, `teamPermissionDefault`,
 *  and `kernelAuthority` default to `accept_edits` (parity with Claude's `--permission-mode acceptEdits` and
 *  Codex's `workspace-write` floor), never silently widening to `full_bypass` or `auto`. */
export function resolveAgyPosture(opts: {
  launchPosture?: "floor" | "full_bypass" | "auto" | undefined;
  yolo?: boolean;
  kernelAuthority?: boolean | undefined;
  teamPermissionDefault?: boolean | undefined;
}): AgyPermissionPosture {
  const decision = postureFor({
    runtime: AGY_RUNTIME,
    env: opts.yolo ? { OPENRIG_YOLO: "1" } : {},
    launchPosture: opts.launchPosture,
    kernelAuthority: opts.kernelAuthority,
    teamPermissionDefault: opts.teamPermissionDefault,
  });
  return decision.harness.runtime === "agy" ? decision.harness.posture : "accept_edits";
}

export function buildAgyCommand(opts: BuildAgyCommandOptions): string {
  const bin = opts.binary && opts.binary.trim().length > 0 ? shellQuote(opts.binary) : "agy";
  // Unset SSH_* so agy on Linux does not skip silent host keyring auth when launched from an SSH-started daemon.
  const envAssignments = opts.perSeatHomeEnv
    ? Object.entries(opts.perSeatHomeEnv).map(([key, value]) => shellQuote(`${key}=${value}`))
    : [];
  const parts: string[] = [
    "env", "-u", "SSH_CONNECTION", "-u", "SSH_CLIENT", "-u", "SSH_TTY",
    ...envAssignments,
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

export {
  classifyAgyPaneActivity,
  classifyAgyPaneAttention,
  isAgyMissingConversationPane,
  isAgyPaneReady,
  parseAgyPaneComposer,
  type AgyPaneActivityMatch,
  type AgyPaneAttention,
} from "../domain/provider/agy/agy-pane-patterns.js";
