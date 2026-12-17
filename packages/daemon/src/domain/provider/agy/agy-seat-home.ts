// workspaces-dlno.4: pure domain model for Antigravity CLI (`agy`) per-seat HOME isolation
// (1A hardened BASH_ENV child-HOME restore + 2A lazy one-time per-<cid> copy-in on resume).
// Zero node:fs, node:os, process, or adapter imports.

import nodePath from "node:path";
import { isInside } from "../../confined-ref.js";
import { validateResumeToken } from "../../resume-token-validation.js";
import { shellQuote } from "../../shell-quote.js";

/** Relative path under `<seatHome>` where agy 1.5.26 gates interactive PTY first-run onboarding
 *  (settled by workspaces-dlno.3 Probes A1–A4; `.gemini/config/config.json` is ignored). */
export const AGY_PER_SEAT_HOME_ONBOARDING_REL: string = nodePath.join(".gemini", "antigravity-cli", "cache", "onboarding.json");

/** Minimal daemon-authored onboarding suppression payload covering both consumer and enterprise tiers. */
export const AGY_PER_SEAT_HOME_ONBOARDING_JSON: string = `${JSON.stringify({
  consumerOnboardingComplete: true,
  enterpriseOnboardingComplete: true,
  onboardingComplete: true,
}, null, 2)}\n`;

/** Auth/account-scope seed files copied 0600 from `<daemonHome>` into `<seatHome>` at launch/resume.
 *  On Linux, OAuth access/refresh tokens live in the shared OS Secret Service keyring (dlno.3 Probes B1–B3),
 *  so launch/resume-time seeding of these read-only metadata files is sufficient for multi-day seats.
 *  A source that does not exist is skipped, not refused: agy 1.5.30/1.5.31's login writes no credential-user-scope.
 *  workspaces-dlno.7: agy 1.5.30/1.5.31 mark a signed-in HOME with a 0-byte `.gemini/antigravity-unified-session`; without it
 *  `agy login --status` reports "not signed in" and a seat launches to the login screen (measured 2026-12-15 in the dlno.6
 *  private instance: the two .gemini seeds alone = not signed in, plus the marker = signed in). */
export const AGY_AUTH_SEED_REL_PATHS: readonly [string, string, string, string] = [
  nodePath.join(".gemini", "antigravity-cli", "jetski_state.pbtxt"),
  nodePath.join(".gemini", "antigravity-cli", "installation_id"),
  nodePath.join(".config", "antigravity", "credential-user-scope"),
  nodePath.join(".gemini", "antigravity-unified-session"),
] as const;

/** Shared operator files under `<daemonHome>/.gemini/antigravity-cli/` that MUST NEVER be copied or symlinked
 *  into any seat home (cross-seat conversation leakage and concurrent SQLite WAL hazard). */
export const AGY_FORBIDDEN_SHARED_CONVERSATION_FILES: ReadonlySet<string> = new Set([
  "conversation_summaries.db",
  "conversation_summaries.db-wal",
  "conversation_summaries.db-shm",
  "history.jsonl",
  "jetbox_summaries_proto.pb",
]);

/** Per-seat HOME isolation is supported on Linux only in workspaces-dlno.4; macOS (`stu`) bash/zsh
 *  and Keychain behavior under HOME=<seatHome> remains unverified (dlno.3), so darwin retains the
 *  dlno.1 fail-closed ambient fence. */
export function isAgyPerSeatHomeSupported(platform: string): boolean {
  return platform === "linux";
}

/** Default-on per-seat HOME policy on supported platforms (`linux`); callers may still pass `false` to opt out explicitly (workspaces-dlno.5). */
export function defaultAgyPerSeatHomeEnabled(platform: string): boolean {
  return isAgyPerSeatHomeSupported(platform);
}

/** Mutual-exclusion gate: per-seat HOME isolation is active when enabled (defaulting to true on supported
 *  platforms since workspaces-dlno.5, explicit `false` opts out), running on a supported platform (`linux`),
 *  and given an absolute `daemonHome`. Otherwise the caller MUST keep the full oc6z/dlno.1 fail-closed
 *  ambient refusal fence active (never both off). */
export function isAgyPerSeatHomeActive(opts: {
  perSeatHome?: boolean | undefined;
  platform: string;
  daemonHome?: string | undefined;
}): boolean {
  const enabled = opts.perSeatHome ?? defaultAgyPerSeatHomeEnabled(opts.platform);
  return enabled
    && isAgyPerSeatHomeSupported(opts.platform)
    && typeof opts.daemonHome === "string"
    && opts.daemonHome.trim().length > 0
    && nodePath.isAbsolute(opts.daemonHome);
}

/** Explicit opt-in skill-projection source for Option 3B (workspaces-dlno.5): projects validated
 *  `<skillName>/SKILL.md` directories from `sourceRoot` into `<seatDir>/workspace/.agents/skills/`
 *  (zero symlinks; `$SEAT_HOME/.gemini/config/skills/` stays strictly empty). */
export interface AgyExplicitSkillSource {
  /** Absolute directory path containing `<skillName>/SKILL.md` skill directories. */
  readonly sourceRoot: string;
  /** Optional explicit allowlist of skill directory names; omitted projects every valid skill directory under `sourceRoot`. */
  readonly skillNames?: readonly string[];
}

/**
 * Explicit agy skill projection bounds (workspaces-dlno.5 F1c).
 * Measured on ~/.agents-release/current/skills (agents main be1388b, 2026-12-08):
 *   65 skills, 498 regular files, 3,086,215 bytes (2.94 MiB), max subdir depth 4 (file depth 5),
 *   largest single file 61,540 bytes, 0 symlinks, 0 hard links.
 * Caps give ~4x file-count, ~5.4x total-byte, ~17x per-file, and 3x depth headroom while failing
 * closed in preflight (and again on opened copy descriptors) against runaway trees.
 */
export const AGY_EXPLICIT_SKILLS_MAX_FILES = 2_000;
export const AGY_EXPLICIT_SKILLS_MAX_TOTAL_BYTES: number = 16 * 1024 * 1024;
export const AGY_EXPLICIT_SKILLS_MAX_FILE_BYTES: number = 1 * 1024 * 1024;
export const AGY_EXPLICIT_SKILLS_MAX_DEPTH = 12;

export interface AgyExplicitSkillLimits {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  readonly maxDepth: number;
}

export const DEFAULT_AGY_EXPLICIT_SKILL_LIMITS: AgyExplicitSkillLimits = {
  maxFiles: AGY_EXPLICIT_SKILLS_MAX_FILES,
  maxTotalBytes: AGY_EXPLICIT_SKILLS_MAX_TOTAL_BYTES,
  maxFileBytes: AGY_EXPLICIT_SKILLS_MAX_FILE_BYTES,
  maxDepth: AGY_EXPLICIT_SKILLS_MAX_DEPTH,
};

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True iff `name` is a single safe directory segment for a projected agy skill (no separators, traversal, or control chars). */
export function isSafeAgySkillName(name: string): boolean {
  if (name.length === 0 || name !== name.trim() || name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return !hasControlChars(name);
}

/** Validate an Option 3B explicit skill-projection source descriptor fail-closed (pure domain check). */
export function validateAgyExplicitSkillSource(
  source: AgyExplicitSkillSource,
): { ok: true; sourceRoot: string; skillNames?: readonly string[] } | { ok: false; error: string } {
  const root = source.sourceRoot;
  if (typeof root !== "string" || root.trim().length === 0 || root !== root.trim() || hasControlChars(root)) {
    return { ok: false, error: `Refused: explicit agy skill source root ${JSON.stringify(root)} must be a non-empty path without control characters` };
  }
  if (!nodePath.isAbsolute(root)) {
    return { ok: false, error: `Refused: explicit agy skill source root "${root}" must be an absolute path` };
  }
  const segments = root.split(/[\\/]+/);
  if (segments.includes("..")) {
    return { ok: false, error: `Refused: explicit agy skill source root "${root}" must not contain ".." traversal segments` };
  }
  if (source.skillNames !== undefined) {
    const seen: Set<string> = new Set();
    const deduped: string[] = [];
    for (const name of source.skillNames) {
      if (typeof name !== "string" || !isSafeAgySkillName(name)) {
        return { ok: false, error: `Refused: explicit agy skill name ${JSON.stringify(name)} under "${root}" is not a safe skill directory name` };
      }
      if (!seen.has(name)) {
        seen.add(name);
        deduped.push(name);
      }
    }
    return { ok: true, sourceRoot: root, skillNames: deduped };
  }
  return { ok: true, sourceRoot: root };
}

/** Pure h07j physical-containment predicate for an explicit skill-source entry: the entry's real physical path
 *  must stay within the declared source root's real physical path (refusing escaping symlinks fail-closed). */
export function validateAgySkillEntryContainment(opts: {
  sourceRealRoot: string;
  entryLabel: string;
  nominalPath: string;
  entryRealPath: string;
}): { ok: true } | { ok: false; error: string } {
  const contained = opts.sourceRealRoot.length > 0 && opts.entryRealPath.length > 0 && isInside(opts.sourceRealRoot, opts.entryRealPath);
  if (!contained) {
    return {
      ok: false,
      error: `Refused: explicit agy skill ${opts.entryLabel} at "${opts.nominalPath}" resolves outside declared source root "${opts.sourceRealRoot}" to "${opts.entryRealPath}"`,
    };
  }
  return { ok: true };
}

/** Parse a delimiter-separated explicit skill-source root list (e.g. `OPENRIG_AGY_SKILL_SOURCES`).
 *  Empty/unset returns `[]` (strict lean-seat default); non-empty invalid entries are preserved so
 *  `validateAgyExplicitSkillSource` refuses them fail-closed rather than silently dropping misconfiguration. */
export function parseAgySkillSourceDirs(raw: string | undefined): readonly AgyExplicitSkillSource[] {
  if (!raw || raw.trim().length === 0) return [];
  return raw
    .split(nodePath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((sourceRoot) => ({ sourceRoot }));
}

export interface AgyAuthSeedPair {
  readonly relativePath: string;
  readonly sourcePath: string;
  readonly targetPath: string;
}

export interface AgyPerSeatHomePaths {
  /** Confined per-seat HOME (`<seatDir>/home`, mode 0700), OUTSIDE `--add-dir` and `trustedWorkspaces`. */
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly onboardingPath: string;
  /** Daemon-private BASH_ENV restore script (`<seatDir>/daemon/restore-child-home.sh`, mode 0600). */
  readonly childHomeRestoreScriptPath: string;
  readonly authSeeds: readonly AgyAuthSeedPair[];
}

export function agyPerSeatHomePaths(seatDir: string, daemonDir: string, daemonHome: string): AgyPerSeatHomePaths {
  const homeDir = nodePath.join(seatDir, "home");
  return {
    homeDir,
    xdgConfigHome: nodePath.join(homeDir, ".config"),
    onboardingPath: nodePath.join(homeDir, AGY_PER_SEAT_HOME_ONBOARDING_REL),
    childHomeRestoreScriptPath: nodePath.join(daemonDir, "restore-child-home.sh"),
    authSeeds: AGY_AUTH_SEED_REL_PATHS.map((relativePath) => ({
      relativePath,
      sourcePath: nodePath.join(daemonHome, relativePath),
      targetPath: nodePath.join(homeDir, relativePath),
    })),
  };
}

/** Render `<seatDir>/daemon/restore-child-home.sh` (Condition C1, Option 1A):
 *  - Uses `shellQuote(...)` literals exclusively (zero unescaped interpolation).
 *  - Unconditionally runs `unset BASH_ENV` first so nested shells and child test runners never inherit it.
 *  - Restores `HOME` ONLY when `"${HOME:-}"` equals `<seatHome>` (leaving hermetic test `HOME=/tmp/...` intact).
 *  - Restores `XDG_CONFIG_HOME` ONLY when `"${XDG_CONFIG_HOME:-}"` equals `<seatXdgConfigHome>`
 *    (restoring the daemon's original `XDG_CONFIG_HOME` if set, otherwise unsetting it). */
export function renderChildHomeRestoreScript(opts: {
  seatHome: string;
  seatXdgConfigHome: string;
  daemonHome: string;
  daemonXdgConfigHome?: string | undefined;
}): string {
  const xdgRestoreLine = opts.daemonXdgConfigHome && opts.daemonXdgConfigHome.length > 0
    ? `  export XDG_CONFIG_HOME=${shellQuote(opts.daemonXdgConfigHome)}`
    : "  unset XDG_CONFIG_HOME";

  return [
    "#!/bin/sh",
    "unset BASH_ENV",
    `if [ "\${HOME:-}" = ${shellQuote(opts.seatHome)} ]; then`,
    `  export HOME=${shellQuote(opts.daemonHome)}`,
    "fi",
    `if [ "\${XDG_CONFIG_HOME:-}" = ${shellQuote(opts.seatXdgConfigHome)} ]; then`,
    xdgRestoreLine,
    "fi",
    "",
  ].join("\n");
}

/** Build the Option 1A launch/resume environment block for an isolated `agy` seat:
 *  `HOME` and `XDG_CONFIG_HOME` stay confined inside `<seatHome>`; cache/state/data, `HEAVY_RUN_DIR`,
 *  and optional `GIT_CONFIG_GLOBAL` stay shared with `<daemonHome>` (0 agy file touches proved in dlno P1);
 *  `BASH_ENV` points at the guarded daemon-private restore script. */
export function buildAgyPerSeatHomeEnv(opts: {
  seatHome: string;
  seatXdgConfigHome: string;
  childHomeRestoreScriptPath: string;
  daemonHome: string;
  gitConfigGlobal?: string | undefined;
}): Record<string, string> {
  const env: Record<string, string> = {
    HOME: opts.seatHome,
    XDG_CONFIG_HOME: opts.seatXdgConfigHome,
    XDG_CACHE_HOME: nodePath.join(opts.daemonHome, ".cache"),
    XDG_STATE_HOME: nodePath.join(opts.daemonHome, ".local", "state"),
    XDG_DATA_HOME: nodePath.join(opts.daemonHome, ".local", "share"),
    HEAVY_RUN_DIR: nodePath.join(opts.daemonHome, ".local", "state", "heavy-run"),
    BASH_ENV: opts.childHomeRestoreScriptPath,
  };
  if (opts.gitConfigGlobal && opts.gitConfigGlobal.trim().length > 0) {
    env["GIT_CONFIG_GLOBAL"] = opts.gitConfigGlobal;
  }
  return env;
}

/** Canonical full UUID form that `agy` writes for conversation IDs (8-4-4-4-12 hex). */
export const AGY_CONVERSATION_ID_RE: RegExp = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Strict safe extension pattern for `<cid>.<ext>` entries under `annotations/` and `implicit/`. */
const AGY_CONVERSATION_ENTRY_EXT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Return true iff `value` is a canonical full `agy` conversation UUID (never `.`, `..`, or a short prefix). */
export function isAgyConversationId(value: string): boolean {
  return AGY_CONVERSATION_ID_RE.test(value);
}

/** Match an `annotations/` or `implicit/` directory entry against a validated `agy` conversation ID:
 *  strictly `<cid>` or `<cid>.<ext>` (non-empty safe extension without path separators or `..`),
 *  never a prefix match such as `<cid>-sibling.pbtxt` or `<cid>2.pb`. */
export function matchesAgyConversationEntry(entry: string, cid: string): boolean {
  if (!isAgyConversationId(cid)) return false;
  if (entry === cid) return true;
  const dotPrefix = `${cid}.`;
  if (!entry.startsWith(dotPrefix)) return false;
  const ext = entry.slice(dotPrefix.length);
  if (ext.length === 0 || ext.includes("..") || ext.includes("/") || ext.includes("\\") || ext.includes("\0")) {
    return false;
  }
  return AGY_CONVERSATION_ENTRY_EXT_RE.test(ext);
}

export interface AgyConversationMigrationPlan {
  readonly cid: string;
  readonly sourceCliDir: string;
  readonly targetCliDir: string;
  /** If any sentinel file already exists in `<seatHome>`, the one-time copy-in is skipped. */
  readonly sentinelTargetPaths: readonly string[];
  /** Per-conversation exact files under `antigravity-cli/` to copy non-destructively when present. */
  readonly exactFileRelPaths: readonly string[];
  /** Per-conversation directories under `antigravity-cli/` to copy recursively when present. */
  readonly directoryRelPaths: readonly string[];
  /** Folders whose direct entries are matched strictly via `matchesAgyConversationEntry(entry, cid)` (`<cid>` or `<cid>.<ext>`). */
  readonly exactOrExtDirRelPaths: readonly string[];
}

/** Validate `resumeToken` as a full canonical `agy` conversation UUID before constructing any path and return
 *  the exact Option 2A per-`<cid>` copy-in manifest. Rejects `.`, short prefixes, and any non-UUID token fail-closed. */
export function agyConversationMigrationEntries(opts: {
  resumeToken: string;
  daemonHome: string;
  seatHome: string;
}): { ok: true; plan: AgyConversationMigrationPlan } | { ok: false; error: string } {
  const validation = validateResumeToken("agy", opts.resumeToken);
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }
  const cid = validation.token;
  if (!isAgyConversationId(cid)) {
    return { ok: false, error: "Invalid agy conversation ID for migration: expected canonical UUID (8-4-4-4-12 hex)" };
  }
  const sourceCliDir = nodePath.join(opts.daemonHome, ".gemini", "antigravity-cli");
  const targetCliDir = nodePath.join(opts.seatHome, ".gemini", "antigravity-cli");
  return {
    ok: true,
    plan: {
      cid,
      sourceCliDir,
      targetCliDir,
      sentinelTargetPaths: [
        nodePath.join(targetCliDir, "conversations", `${cid}.db`),
        nodePath.join(targetCliDir, "conversations", `${cid}.pb`),
      ],
      exactFileRelPaths: [
        nodePath.join("conversations", `${cid}.db`),
        nodePath.join("conversations", `${cid}.db-wal`),
        nodePath.join("conversations", `${cid}.db-shm`),
        nodePath.join("conversations", `${cid}.pb`),
      ],
      directoryRelPaths: [
        nodePath.join("brain", cid),
      ],
      exactOrExtDirRelPaths: ["annotations", "implicit"],
    },
  };
}
