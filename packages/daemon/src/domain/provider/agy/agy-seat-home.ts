// workspaces-dlno.4: pure domain model for Antigravity CLI (`agy`) per-seat HOME isolation
// (1A hardened BASH_ENV child-HOME restore + 2A lazy one-time per-<cid> copy-in on resume).
// Zero node:fs, node:os, process, or adapter imports.

import nodePath from "node:path";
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
 *  so launch/resume-time seeding of these 3 read-only metadata files is sufficient for multi-day seats. */
export const AGY_AUTH_SEED_REL_PATHS: readonly [string, string, string] = [
  nodePath.join(".gemini", "antigravity-cli", "jetski_state.pbtxt"),
  nodePath.join(".gemini", "antigravity-cli", "installation_id"),
  nodePath.join(".config", "antigravity", "credential-user-scope"),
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

/** Mutual-exclusion gate: per-seat HOME isolation is active ONLY when explicitly enabled, running on a
 *  supported platform (`linux`), and given an absolute `daemonHome`. Otherwise the caller MUST keep the
 *  full oc6z/dlno.1 fail-closed ambient refusal fence active (never both off). */
export function isAgyPerSeatHomeActive(opts: {
  perSeatHome?: boolean | undefined;
  platform: string;
  daemonHome?: string | undefined;
}): boolean {
  return opts.perSeatHome === true
    && isAgyPerSeatHomeSupported(opts.platform)
    && typeof opts.daemonHome === "string"
    && opts.daemonHome.trim().length > 0
    && nodePath.isAbsolute(opts.daemonHome);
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
