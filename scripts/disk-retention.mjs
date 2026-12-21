#!/usr/bin/env node
// workspaces-xdez: Safe, dry-run-by-default disk retention tool for OpenRig hosts.
//
// Bounded context: host disk housekeeping (scripts/ edge).
// - Domain core (pure, zero I/O): parseArgs, parseSectionSelection, parseRigPsNodesJson, parseLiveInstallCommit,
//   parseLsofFieldNames, extractDeployRecordMeta, sanitizeSessionForPath, isProtectedVerdictFile,
//   isReferencedByActiveProcess, classifyDeployEntries, classifyRuntimeSeatDirs,
//   classifyWorkspaceEntries, classifyGateEntries, buildRetentionPlan, formatBytes,
//   formatHumanPlan, executeRetentionPlan.
// - Adapters (filesystem, process, rig liveness, deploy pointer, trash): readLiveSeatsFromRig,
//   readActiveProcessPathsFromHost, readLiveDeployInfo, verifyNoSymlinkEscape, scanFlatDir,
//   scanVerdictSafeNode, scanWorkspacesDir, makeTrashAdapter.
//
// Invariants:
// - DryRunByDefault: never moves or deletes anything unless `--apply` is passed.
// - RollbackPreserved: always keeps the newest `keepDeploys` entries in `rsi/deploys` and
//   `handover`, anything younger than the minimum age window, AND the live installed deploy
//   plus its rollback target (from `rig --version`, `release-record.json`, and `current` pointers).
// - VerdictsPreserved: never selects any `.md` or `.json` file inside `rsi/deploys/`,
//   `handover/`, `.workspaces/`, or `exec-cos/gates/` (verdicts, receipts, reports, release
//   records, SKILL.md, CLAUDE.md, AGENTS.md); descends into directories containing receipts/verdicts
//   to prune only non-receipt bulk subdirs/files, and never lets receipt-only deploys steal rollback slots.
// - LiveSeatAndProcessProtection: never selects state belonging to ANY seat name present in `rig ps`
//   regardless of its current runtime (matching sanitized Codex seat names via sanitizeSessionForPath)
//   or referenced by a running process (cwd, cmdline, or open file descriptors via readlink / lsof);
//   fails closed (exit 3) when live-seat or process inspection is unavailable, and refuses empty
//   `--live-seats` overrides.
// - RetiredByAbsenceDisclosure: groups folders judged retired solely by absence from `rig ps`
//   (not by an explicit retirement record) in their own section with the explicit reason.
// - NoSymlinkEscape: lstat-checks every path component from the NAMED root (`--openrig-home` or
//   `--workspaces-dir`) down to each scanned folder and candidate before scanning or trashing;
//   refuses fail-closed if a named root or intermediate category folder is a symlink.
// - UnreadableFailClosed: any path under a candidate that cannot be read (`readdirSync` or
//   `lstatSync` error) marks that candidate unknown — it is kept, never selected, and reported
//   in its own section with the unreadable path and error.
// - SectionSelection (workspaces-leig): `--sections a,b` plans and applies only candidates whose category is
//   named; unknown or empty names are a usage error before anything is read; every refusal still covers the
//   whole tree; without `--sections` the plan and its output are unchanged.
// - TrashFirst: `--apply` moves targets via `gio trash` or `--trash-dir` (atomic rename
//   preserving relative path from the named root), never calling recursive `rmSync`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const DEFAULT_KEEP_DEPLOYS = 10;
export const DEFAULT_DEPLOY_MIN_AGE_HOURS = 24;
export const DEFAULT_MIN_AGE_DAYS = 7;
export const DEFAULT_GATES_MIN_AGE_DAYS = 7;
export const DEFAULT_KEEP_GATES = 20;
export const DEFAULT_HUMAN_CANDIDATE_LIMIT = 40;
export const MAX_VERDICT_DESCEND_DEPTH = 4;
export const MIN_COMMIT_SHA_LEN = 7;
export const FULL_COMMIT_SHA_LEN = 40;
const MAX_SESSION_DIR_CHARS = 24;

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

/** Protected file extensions inside `rsi/deploys/`, `handover/`, `.workspaces/`, and `exec-cos/gates/` (verdicts, receipts, docs). */
export const PROTECTED_VERDICT_EXTS = new Set([".md", ".json"]);

/**
 * Every retention section (plan category) the classifiers emit, in plan order. `--sections` accepts only these
 * names; the last three are scanned only under `--workspaces-dir`.
 */
export const RETENTION_SECTIONS = Object.freeze([
  "rsi-deploys",
  "handover",
  "codex-seats",
  "pi-state",
  "agy-state",
  "live-seat-bulk-evidence",
  "retired-seat-workspaces",
  "cos-gates",
]);

/** Sections that exist only when `--workspaces-dir` is given. */
export const WORKSPACE_SECTIONS = new Set(["live-seat-bulk-evidence", "retired-seat-workspaces", "cos-gates"]);

/** Explicit reason attached to seat/workspace folders judged retired only by absence from `rig ps`. */
export const RETIRED_BY_ABSENCE_REASON = "absent from rig ps (judged by absence, not a retirement record)";

/** Top-level `.workspaces/` entries that are infrastructure/shared and NEVER pruned as seats. */
export const PROTECTED_WORKSPACE_TOP_NAMES = new Set([
  ".beads",
  ".agents",
  ".claude",
  ".codex",
  ".git",
  ".gitignore",
  "AGENTS.md",
  "CLAUDE.md",
  "handoffs",
  "heavy-queue",
  "heavy-run",
  "heavy-run.log",
  "exec-cos",
]);

/** Patterns for disposable bulk evidence/temp-home/npm-cache subdirectories inside a live seat workspace. */
export const BULK_SEAT_SUBDIR_RE = /(?:^|[-_])(?:evidence|home|private|npm[-_]?cache)(?:$|[-_0-9a-z]*)/i;

/**
 * Mirror of `sanitizeSessionForPath` from
 * `packages/daemon/src/domain/provider/codex/codex-seat-home.ts`.
 * Codex seat dirs longer than 24 chars are shortened to `<member>@<rigPrefix>-<sha8>`.
 */
export function sanitizeSessionForPath(sessionName) {
  const safe = sessionName.replace(/[^A-Za-z0-9._@-]+/g, "_");
  if (safe.length <= MAX_SESSION_DIR_CHARS) return safe;
  const at = safe.indexOf("@");
  const member = at > 0 ? safe.slice(0, at) : safe.slice(0, 12);
  const rig = at > 0 ? safe.slice(at + 1) : undefined;
  const hash = createHash("sha256").update(sessionName).digest("hex").slice(0, 8);
  if (!rig) return `${member}-${hash}`;
  const rigBudget = Math.max(4, MAX_SESSION_DIR_CHARS - member.length - 10);
  return `${member}@${rig.slice(0, rigBudget)}-${hash}`;
}

/** Parse CLI flags purely from argv + env + injected defaultHome (zero I/O, HEX-005). */
export function parseArgs(argv, env = {}, defaultHome = "") {
  let openrigHome = env.OPENRIG_HOME || (defaultHome ? join(defaultHome, ".openrig") : "");
  let workspacesDir = null;
  let keepDeploys = DEFAULT_KEEP_DEPLOYS;
  let deployMinAgeHours = DEFAULT_DEPLOY_MIN_AGE_HOURS;
  let minAgeDays = DEFAULT_MIN_AGE_DAYS;
  let gatesMinAgeDays = DEFAULT_GATES_MIN_AGE_DAYS;
  let keepGates = DEFAULT_KEEP_GATES;
  let apply = false;
  let json = false;
  let verbose = false;
  let trashDir = null;
  let liveSeatsOverride = null;
  let sections = null;

  const nextVal = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} requires a value`);
    return v;
  };
  const parseNonNegInt = (flag, raw, min = 0) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) throw new Error(`${flag} must be an integer >= ${min}, got ${raw}`);
    return n;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--openrig-home") { openrigHome = nextVal(arg, i); i += 1; }
    else if (arg === "--workspaces-dir") { workspacesDir = nextVal(arg, i); i += 1; }
    else if (arg === "--keep-deploys") { keepDeploys = parseNonNegInt(arg, nextVal(arg, i), 1); i += 1; }
    else if (arg === "--deploy-min-age-hours") { deployMinAgeHours = parseNonNegInt(arg, nextVal(arg, i), 0); i += 1; }
    else if (arg === "--min-age-days") { minAgeDays = parseNonNegInt(arg, nextVal(arg, i), 0); i += 1; }
    else if (arg === "--gates-min-age-days") { gatesMinAgeDays = parseNonNegInt(arg, nextVal(arg, i), 0); i += 1; }
    else if (arg === "--keep-gates") { keepGates = parseNonNegInt(arg, nextVal(arg, i), 0); i += 1; }
    else if (arg === "--trash-dir") { trashDir = nextVal(arg, i); i += 1; }
    else if (arg === "--live-seats") {
      const raw = nextVal(arg, i);
      i += 1;
      const parsed = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("--live-seats requires at least one non-empty seat name (cannot bypass live-seat protection with an empty list)");
      }
      liveSeatsOverride = parsed;
    }
    else if (arg === "--sections") {
      sections = parseSectionSelection(nextVal(arg, i));
      i += 1;
    }
    else if (arg === "--apply") { apply = true; }
    else if (arg === "--json") { json = true; }
    else if (arg === "--verbose") { verbose = true; }
    else if (arg === "-h" || arg === "--help") { return { help: true }; }
    else { throw new Error(`unknown argument: ${arg}`); }
  }

  if (!openrigHome) {
    throw new Error("--openrig-home (or OPENRIG_HOME) is required");
  }
  if (sections && !workspacesDir) {
    const needsWorkspaces = sections.filter((s) => WORKSPACE_SECTIONS.has(s));
    if (needsWorkspaces.length > 0) {
      throw new Error(`--sections ${needsWorkspaces.join(",")} requires --workspaces-dir (those sections are only scanned under it)`);
    }
  }

  return {
    help: false,
    openrigHome: resolve(openrigHome),
    workspacesDir: workspacesDir ? resolve(workspacesDir) : null,
    keepDeploys,
    deployMinAgeHours,
    minAgeDays,
    gatesMinAgeDays,
    keepGates,
    apply,
    json,
    verbose,
    trashDir: trashDir ? resolve(trashDir) : null,
    liveSeatsOverride,
    ...(sections ? { sections } : {}),
  };
}

/**
 * Parse a `--sections` value into the selected section names, in the order given, without duplicates (pure).
 * Refuses an empty selection and any name that is not a retention section, so a typo can never widen or empty the plan.
 */
export function parseSectionSelection(raw) {
  const names = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) {
    throw new Error(`--sections requires at least one section name (one of: ${RETENTION_SECTIONS.join(", ")})`);
  }
  const unknown = names.filter((n) => !RETENTION_SECTIONS.includes(n));
  if (unknown.length > 0) {
    throw new Error(`--sections: unknown section(s) ${unknown.join(", ")} (valid: ${RETENTION_SECTIONS.join(", ")})`);
  }
  return [...new Set(names)];
}

/** Parse `rig ps --nodes -A --json` output into active/recoverable seat records (pure, fail-closed on malformed JSON). */
export function parseRigPsNodesJson(rawJson) {
  let rows;
  try {
    rows = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  return rows
    .filter((row) => row && typeof row === "object")
    .filter((row) => {
      const lifecycle = String(row.lifecycleState ?? "").toLowerCase();
      const status = String(row.sessionStatus ?? row.status ?? "").toLowerCase();
      return lifecycle !== "retired" && lifecycle !== "deleted" && status !== "retired" && status !== "deleted";
    })
    .map((row) => ({
      session: String(row.canonicalSessionName ?? row.sessionName ?? row.session ?? row.name ?? ""),
      runtime: String(row.runtime ?? ""),
    }))
    .filter((row) => row.session.length > 0);
}

/** Extract the installed commit SHA from `rig --version` output (e.g. `0.6.10 (542a1e4e)` -> `"542a1e4e"`). */
export function parseLiveInstallCommit(versionOutput) {
  if (!versionOutput || typeof versionOutput !== "string") return null;
  const m = versionOutput.match(/\(([0-9a-f]{7,40})\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** Parse a deploy pointer file body (`current.json` or plain text) into a non-empty target string, or `null` if malformed/empty (pure). */
export function parseDeployPointerContent(raw, isJson = false) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isJson) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const candidate = parsed.deploy ?? parsed.current ?? parsed.path ?? parsed.name;
      return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

/** Parse `lsof -Fn` output into absolute file paths held open by processes (pure). */
export function parseLsofFieldNames(stdout) {
  if (!stdout || typeof stdout !== "string") return [];
  const paths = [];
  for (const line of stdout.split("\n")) {
    if (line.startsWith("n/")) {
      const p = line.slice(1);
      paths.push(p);
      if (p.startsWith("/private/tmp/") || p.startsWith("/private/var/")) {
        paths.push(p.slice("/private".length));
      }
    }
  }
  return paths;
}

/** Extract deployed target commit and rollback backup paths from `release-record.json` (pure). */
export function extractDeployRecordMeta(rawJson) {
  try {
    const rec = JSON.parse(rawJson);
    if (!rec || typeof rec !== "object") return { targetCommit: null, rollbackPaths: [] };
    const targetRaw = rec.target ?? rec.commit ?? rec.sha ?? rec.steps?.after_install?.snapshot?.healthz?.commit ?? null;
    const targetCommit = typeof targetRaw === "string" && /^[0-9a-f]{7,40}$/i.test(targetRaw.trim())
      ? targetRaw.trim().toLowerCase()
      : null;
    const rollbackPaths = [];
    const rb = rec.steps?.before_install?.rollback;
    if (rb && typeof rb === "object") {
      for (const key of ["cliBackup", "dbBackup"]) {
        const p = rb[key]?.path;
        if (typeof p === "string" && p.length > 0) rollbackPaths.push(resolve(p));
      }
    }
    return { targetCommit, rollbackPaths };
  } catch {
    return { targetCommit: null, rollbackPaths: [] };
  }
}

export function isProtectedVerdictFile(name) {
  return PROTECTED_VERDICT_EXTS.has(extname(name).toLowerCase());
}

/** Check whether `candidatePath` is equal to or a prefix of any active process cwd, open fd, or argv path token. */
export function isReferencedByActiveProcess(candidatePath, activePaths) {
  const norm = resolve(candidatePath);
  const withSep = norm.endsWith(sep) ? norm : `${norm}${sep}`;
  for (const active of activePaths) {
    if (!active) continue;
    if (active === norm || active.startsWith(withSep)) return true;
    // Also inspect whitespace/equals-delimited tokens in process cmdlines (e.g. `--cwd=/path/to/x`).
    for (const token of active.split(/[\s"']+/).flatMap((part) => part.split("="))) {
      if (token === norm || token.startsWith(withSep)) return true;
    }
  }
  return false;
}

/** Check whether a deploy entry matches the live installed commit (release record or full 40-char SHA) or explicit deploy pointer. */
function isLiveDeployEntry(entry, { liveInstallCommit, protectedDeployNames, protectedDeployPaths }) {
  if (protectedDeployNames.has(entry.name)) return true;
  const normEntry = resolve(entry.path);
  const withSep = normEntry.endsWith(sep) ? normEntry : `${normEntry}${sep}`;
  for (const p of protectedDeployPaths) {
    if (p === normEntry || p.startsWith(withSep)) return true;
  }
  if (liveInstallCommit) {
    const commitLower = liveInstallCommit.toLowerCase();
    if (commitLower.length < MIN_COMMIT_SHA_LEN) return false;
    // Authoritative match: `release-record.json` target commit.
    // Never fall through to folder-name token matching when a release record already declares a target commit.
    if (entry.targetCommit) {
      const tc = entry.targetCommit.toLowerCase();
      return tc.length >= MIN_COMMIT_SHA_LEN && (tc.startsWith(commitLower) || commitLower.startsWith(tc));
    }
    // Without a release record, require a full-length 40-hex commit SHA token in the folder name
    // so a coincidental short hex token (e.g. 5-hex or 8-hex) can never keep or mask the live deploy.
    const nameTokens = entry.name.toLowerCase().split(/[^0-9a-z]+/);
    for (const tok of nameTokens) {
      if (tok.length === FULL_COMMIT_SHA_LEN && /^[0-9a-f]{40}$/.test(tok) && tok.startsWith(commitLower)) {
        return true;
      }
    }
  }
  return false;
}

/** Verify every declared deploy pointer target matches at least one real (non-symlink) deploy entry (pure, fail-closed). */
function findMissingDeployPointerRefusals(snapshot, liveDeployInfo) {
  const refusals = [];
  const realEntries = [...snapshot.rsiDeploys, ...snapshot.handover].filter((e) => !e.isSymlink);
  for (const name of liveDeployInfo.protectedDeployNames ?? []) {
    if (!realEntries.some((e) => e.name === name)) {
      refusals.push(`live deploy pointer target missing: "${name}" matched 0 entries in rsi/deploys or handover (refusing to prune)`);
    }
  }
  for (const rawPath of liveDeployInfo.protectedDeployPaths ?? []) {
    const p = resolve(rawPath);
    const matched = realEntries.some((e) => {
      const normEntry = resolve(e.path);
      const withSep = normEntry.endsWith(sep) ? normEntry : `${normEntry}${sep}`;
      return p === normEntry || p.startsWith(withSep);
    });
    if (!matched) {
      refusals.push(`live deploy pointer target missing: "${p}" matched 0 entries in rsi/deploys or handover (refusing to prune)`);
    }
  }
  return refusals;
}

function formatFsError(err) {
  return err instanceof Error ? err.message : String(err);
}

function dedupeUnreadable(items) {
  const seen = new Map();
  for (const item of items) {
    if (!seen.has(item.path)) {
      seen.set(item.path, item);
    }
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function hasPrunableNonVerdictContent(node) {
  if (node.isSymlink) return false;
  if ((node.unreadable?.length ?? 0) > 0) return false;
  if (!node.isDir) return !isProtectedVerdictFile(node.name);
  if (!node.containsProtectedVerdicts) return true;
  if (!Array.isArray(node.children) || node.children.length === 0) return false;
  return node.children.some((child) => hasPrunableNonVerdictContent(child));
}

/**
 * Pure verdict-preserving node classifier:
 * - Never selects symlinks, unreadable paths/subtrees, `.md`/`.json` files, or active-process paths.
 * - If a directory contains `.md`/`.json` verdicts, descends into its scanned children
 *   (or keeps the directory fail-closed if children were not scanned / max depth reached).
 * - Otherwise selects the file/directory if older than `minAgeMs`.
 */
function collectVerdictSafeTargets(node, { category, minAgeMs, nowMs, activePaths, candidates, kept, unreadable = [], retiredByAbsence = null }) {
  if (node.isSymlink) {
    kept.push({ ...node, category, reason: "symlink-never-touched" });
    return;
  }
  if ((node.unreadable?.length ?? 0) > 0) {
    kept.push({ ...node, category, reason: "unreadable-path" });
    for (const u of node.unreadable) {
      unreadable.push({ category, candidatePath: node.path, path: u.path, error: u.error });
    }
    return;
  }
  if (isProtectedVerdictFile(node.name)) {
    kept.push({ ...node, category, reason: "protected-verdict-file" });
    return;
  }
  if (isReferencedByActiveProcess(node.path, activePaths)) {
    kept.push({ ...node, category, reason: "in-use-by-process" });
    return;
  }
  if (node.isDir && node.containsProtectedVerdicts) {
    if (Array.isArray(node.children) && node.children.length > 0) {
      for (const child of [...node.children].sort((a, b) => a.name.localeCompare(b.name))) {
        collectVerdictSafeTargets(child, { category, minAgeMs, nowMs, activePaths, candidates, kept, unreadable, retiredByAbsence });
      }
    } else {
      kept.push({ ...node, category, reason: "contains-protected-verdicts" });
    }
    return;
  }
  const ageMs = nowMs - node.mtimeMs;
  if (ageMs < minAgeMs) {
    kept.push({ ...node, category, reason: "within-age-window" });
    return;
  }
  candidates.push({
    ...node,
    category,
    ageDays: Math.floor(ageMs / DAY_MS),
    ...(retiredByAbsence ? { retiredByAbsence } : {}),
  });
}

/**
 * Pure classifier for deploy/handover directories (`rsi/deploys` and `handover`):
 * keeps the live installed deploy and its rollback target, the newest `keepCount` deploys with
 * prunable payload, anything newer than `minAgeMs`, symlinks, every `.md`/`.json` receipt/verdict
 * (descending inside older deploy dirs to remove only non-receipt bulk), and anything in use by
 * an active process. Receipt-only deploy dirs never steal `keepCount` rollback slots.
 */
export function classifyDeployEntries(entries, {
  category,
  keepCount,
  minAgeMs,
  nowMs,
  activePaths,
  liveInstallCommit = null,
  protectedDeployNames = [],
  protectedDeployPaths = [],
}) {
  const candidates = [];
  const kept = [];
  const unreadable = [];
  const eligible = [];

  const nameSet = new Set(protectedDeployNames);
  const pathSet = new Set(protectedDeployPaths.map((p) => resolve(p)));

  // First pass: identify live deploy entries and collect their rollback paths separately (order-independent).
  const liveEntries = new Set();
  const rollbackPathSet = new Set();
  for (const e of entries) {
    if (!e.isSymlink && isLiveDeployEntry(e, { liveInstallCommit, protectedDeployNames: nameSet, protectedDeployPaths: pathSet })) {
      liveEntries.add(e.path);
      for (const rbPath of e.rollbackPaths ?? []) {
        rollbackPathSet.add(resolve(rbPath));
      }
    }
  }

  for (const e of entries) {
    if (e.isSymlink) {
      kept.push({ ...e, category, reason: "symlink-never-touched" });
      continue;
    }
    if (!e.isDir && isProtectedVerdictFile(e.name)) {
      kept.push({ ...e, category, reason: "protected-verdict-file" });
      continue;
    }
    if (liveEntries.has(e.path)) {
      kept.push({ ...e, category, reason: "live-install-deploy" });
      continue;
    }
    if (isLiveDeployEntry(e, { liveInstallCommit: null, protectedDeployNames: new Set(), protectedDeployPaths: rollbackPathSet })) {
      kept.push({ ...e, category, reason: "live-install-rollback" });
      continue;
    }
    if (isReferencedByActiveProcess(e.path, activePaths)) {
      kept.push({ ...e, category, reason: "in-use-by-process" });
      continue;
    }
    if ((e.unreadable?.length ?? 0) > 0) {
      kept.push({ ...e, category, reason: "unreadable-path" });
      for (const u of e.unreadable) {
        unreadable.push({ category, candidatePath: e.path, path: u.path, error: u.error });
      }
      continue;
    }
    if (e.isDir && e.containsProtectedVerdicts && !hasPrunableNonVerdictContent(e)) {
      collectVerdictSafeTargets(e, { category, minAgeMs, nowMs, activePaths, candidates, kept, unreadable });
      continue;
    }
    eligible.push(e);
  }

  // Sort newest first by subtree mtime, tie-break by name descending for determinism.
  eligible.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  for (let idx = 0; idx < eligible.length; idx += 1) {
    const e = eligible[idx];
    const ageMs = nowMs - e.mtimeMs;
    if (idx < keepCount) {
      kept.push({ ...e, category, reason: `keep-newest-${keepCount}` });
    } else if (ageMs < minAgeMs) {
      kept.push({ ...e, category, reason: "within-age-window" });
    } else {
      collectVerdictSafeTargets(e, { category, minAgeMs, nowMs, activePaths, candidates, kept, unreadable });
    }
  }
  return { candidates, kept, unreadable };
}

/**
 * Pure classifier for runtime-specific seat state dirs (`codex-seats`, `state/pi`, `state/agy`).
 * Never selects state belonging to ANY seat name present in `rig ps`, whatever its current runtime
 * (matching both raw names and `sanitizeSessionForPath` names for Codex), nor any path
 * referenced by a running process, nor anything newer than `minAgeMs`.
 */
export function classifyRuntimeSeatDirs(entries, { category, runtimeName, liveSeats, minAgeMs, nowMs, activePaths }) {
  const candidates = [];
  const kept = [];
  const unreadable = [];
  const liveSameRuntime = new Set();
  const liveAnyRuntime = new Set();
  for (const s of liveSeats) {
    const names = runtimeName === "codex"
      ? [s.session, sanitizeSessionForPath(s.session)]
      : [s.session];
    for (const n of names) {
      liveAnyRuntime.add(n);
      if (s.runtime === runtimeName || s.runtime === "*") {
        liveSameRuntime.add(n);
      }
    }
  }

  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isSymlink) {
      kept.push({ ...e, category, reason: "symlink-never-touched" });
      continue;
    }
    if (liveSameRuntime.has(e.name)) {
      kept.push({ ...e, category, reason: `live-${runtimeName}-seat` });
      continue;
    }
    if (liveAnyRuntime.has(e.name)) {
      kept.push({ ...e, category, reason: "live-seat-other-runtime" });
      continue;
    }
    if (isReferencedByActiveProcess(e.path, activePaths)) {
      kept.push({ ...e, category, reason: "in-use-by-process" });
      continue;
    }
    if ((e.unreadable?.length ?? 0) > 0) {
      kept.push({ ...e, category, reason: "unreadable-path" });
      for (const u of e.unreadable) {
        unreadable.push({ category, candidatePath: e.path, path: u.path, error: u.error });
      }
      continue;
    }
    const ageMs = nowMs - e.mtimeMs;
    if (ageMs < minAgeMs) {
      kept.push({ ...e, category, reason: "within-age-window" });
      continue;
    }
    candidates.push({
      ...e,
      category,
      ageDays: Math.floor(ageMs / DAY_MS),
      retiredByAbsence: {
        folderName: e.name,
        folderPath: e.path,
        reason: RETIRED_BY_ABSENCE_REASON,
      },
    });
  }
  return { candidates, kept, unreadable };
}

/**
 * Pure classifier for `.workspaces/<seat>` bulk artifacts & retired surge seat folders.
 * Preserves ALL `.md` and `.json` files (descending into verdict-bearing subdirs to prune
 * only non-verdict bulk subtrees), ALL infrastructure entries, ALL live seats' non-bulk files,
 * and anything newer than `minAgeMs` or referenced by a running process.
 */
export function classifyWorkspaceEntries(seatEntries, { liveSeatBareNames, minAgeMs, nowMs, activePaths }) {
  const candidates = [];
  const kept = [];
  const unreadable = [];
  const liveSet = new Set(liveSeatBareNames);

  for (const seat of [...seatEntries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (seat.isSymlink) {
      kept.push({ ...seat, category: "retired-seat-workspaces", reason: "symlink-never-touched" });
      continue;
    }
    if (PROTECTED_WORKSPACE_TOP_NAMES.has(seat.name) || seat.name.startsWith("heavy")) {
      kept.push({ ...seat, category: "retired-seat-workspaces", reason: "protected-workspace-infra" });
      continue;
    }
    const isLive = liveSet.has(seat.name);
    const category = isLive ? "live-seat-bulk-evidence" : "retired-seat-workspaces";
    if ((seat.unreadable?.length ?? 0) > 0) {
      kept.push({ ...seat, category, reason: "unreadable-path" });
      for (const u of seat.unreadable) {
        unreadable.push({ category, candidatePath: seat.path, path: u.path, error: u.error });
      }
      continue;
    }
    if (!seat.isDir) {
      kept.push({ ...seat, category: "retired-seat-workspaces", reason: "top-level-file-protected" });
      continue;
    }

    const retiredByAbsence = isLive
      ? null
      : { folderName: seat.name, folderPath: seat.path, reason: RETIRED_BY_ABSENCE_REASON };
    for (const child of [...(seat.children ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      // For live seats, only inspect clearly disposable bulk subdirs (*evidence*, *-home, *-private, *npm-cache*).
      if (isLive && (!child.isDir || !BULK_SEAT_SUBDIR_RE.test(child.name))) {
        kept.push({ ...child, category, reason: "live-seat-non-bulk" });
        continue;
      }
      collectVerdictSafeTargets(child, { category, minAgeMs, nowMs, activePaths, candidates, kept, unreadable, retiredByAbsence });
    }
  }
  return { candidates, kept, unreadable };
}

/**
 * Pure classifier for `.workspaces/exec-cos/gates/*`:
 * keeps newest `keepGates`, anything newer than `minAgeMs`, every `.md`/`.json` verdict/receipt
 * (descending if a gate dir contains `.md`/`.json`), symlinks, unreadable paths, and anything in use by a running process.
 */
export function classifyGateEntries(entries, { keepGates, minAgeMs, nowMs, activePaths }) {
  const candidates = [];
  const kept = [];
  const unreadable = [];
  const eligible = [];

  for (const e of entries) {
    if (e.isSymlink) {
      kept.push({ ...e, category: "cos-gates", reason: "symlink-never-touched" });
      continue;
    }
    if (!e.isDir && isProtectedVerdictFile(e.name)) {
      kept.push({ ...e, category: "cos-gates", reason: "protected-verdict-file" });
      continue;
    }
    if (isReferencedByActiveProcess(e.path, activePaths)) {
      kept.push({ ...e, category: "cos-gates", reason: "in-use-by-process" });
      continue;
    }
    if ((e.unreadable?.length ?? 0) > 0) {
      kept.push({ ...e, category: "cos-gates", reason: "unreadable-path" });
      for (const u of e.unreadable) {
        unreadable.push({ category: "cos-gates", candidatePath: e.path, path: u.path, error: u.error });
      }
      continue;
    }
    eligible.push(e);
  }

  eligible.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  for (let idx = 0; idx < eligible.length; idx += 1) {
    const e = eligible[idx];
    if (idx < keepGates) {
      kept.push({ ...e, category: "cos-gates", reason: `keep-newest-${keepGates}` });
      continue;
    }
    collectVerdictSafeTargets(e, {
      category: "cos-gates",
      minAgeMs,
      nowMs,
      activePaths,
      candidates,
      kept,
      unreadable,
    });
  }
  return { candidates, kept, unreadable };
}

/** Build the complete retention plan purely from scanned snapshots (zero I/O). */
export function buildRetentionPlan({
  snapshot,
  options,
  liveSeats,
  activePaths,
  liveDeployInfo = { liveInstallCommit: null, liveDeployError: null, protectedDeployNames: [], protectedDeployPaths: [] },
  scanRefusals = [],
  nowMs,
}) {
  const allCandidates = [];
  const allKept = [];
  const allUnreadable = [];
  const refusals = [...scanRefusals];

  if (liveSeats === null) {
    refusals.push("live-seat discovery unavailable (refusing to classify seat directories)");
  }
  if (activePaths === null) {
    refusals.push("active-process inspection unavailable (refusing to classify active paths)");
  }
  const hasDeployEntries = snapshot.rsiDeploys.length > 0 || snapshot.handover.length > 0;
  for (const e of [...snapshot.rsiDeploys, ...snapshot.handover]) {
    if (e.recordError) refusals.push(e.recordError);
  }
  for (const pointerErr of liveDeployInfo.pointerErrors ?? []) {
    refusals.push(pointerErr);
  }
  refusals.push(...findMissingDeployPointerRefusals(snapshot, liveDeployInfo));
  if (
    hasDeployEntries
    && !liveDeployInfo.liveInstallCommit
    && (liveDeployInfo.protectedDeployNames ?? []).length === 0
    && (liveDeployInfo.protectedDeployPaths ?? []).length === 0
  ) {
    refusals.push(
      liveDeployInfo.liveDeployError
      || "live deploy unknown (no installed commit from rig --version and no current deploy pointer)",
    );
  }
  if (refusals.length > 0) {
    return { refused: true, refusals, candidates: [], kept: [], totalBytes: 0, byCategory: {}, retiredByAbsence: [], unreadable: [] };
  }

  const merge = ({ candidates, kept, unreadable = [] }) => {
    allCandidates.push(...candidates);
    allKept.push(...kept);
    allUnreadable.push(...unreadable);
  };

  const rsiDeploysResult = classifyDeployEntries(snapshot.rsiDeploys, {
    category: "rsi-deploys",
    keepCount: options.keepDeploys,
    minAgeMs: options.deployMinAgeHours * HOUR_MS,
    nowMs,
    activePaths,
    liveInstallCommit: liveDeployInfo.liveInstallCommit,
    protectedDeployNames: liveDeployInfo.protectedDeployNames,
    protectedDeployPaths: liveDeployInfo.protectedDeployPaths,
  });

  // R8 + d70j: whenever rsi/deploys is non-empty, at least one real entry MUST be identified
  // as the live deploy (by matching pointer, release-record target, or full 40-char SHA).
  // Applies to rsi/deploys only (not handover).
  if (
    snapshot.rsiDeploys.length > 0
    && !rsiDeploysResult.kept.some((k) => k.reason === "live-install-deploy")
  ) {
    return {
      refused: true,
      refusals: [
        liveDeployInfo.liveInstallCommit
          ? `live deploy unmatched: installed commit ${liveDeployInfo.liveInstallCommit} matched 0 entries in rsi/deploys (refusing to prune without identifying the live deploy)`
          : "live deploy unmatched: no live deploy pointer or commit matched any entry in rsi/deploys (refusing to prune without identifying the live deploy)",
      ],
      candidates: [],
      kept: [],
      totalBytes: 0,
      byCategory: {},
      retiredByAbsence: [],
      unreadable: [],
    };
  }

  merge(rsiDeploysResult);

  merge(classifyDeployEntries(snapshot.handover, {
    category: "handover",
    keepCount: options.keepDeploys,
    minAgeMs: options.minAgeDays * DAY_MS,
    nowMs,
    activePaths,
    liveInstallCommit: liveDeployInfo.liveInstallCommit,
    protectedDeployNames: liveDeployInfo.protectedDeployNames,
    protectedDeployPaths: liveDeployInfo.protectedDeployPaths,
  }));

  merge(classifyRuntimeSeatDirs(snapshot.codexSeats, {
    category: "codex-seats",
    runtimeName: "codex",
    liveSeats,
    minAgeMs: options.minAgeDays * DAY_MS,
    nowMs,
    activePaths,
  }));

  merge(classifyRuntimeSeatDirs(snapshot.piState, {
    category: "pi-state",
    runtimeName: "pi",
    liveSeats,
    minAgeMs: options.minAgeDays * DAY_MS,
    nowMs,
    activePaths,
  }));

  merge(classifyRuntimeSeatDirs(snapshot.agyState ?? [], {
    category: "agy-state",
    runtimeName: "agy",
    liveSeats,
    minAgeMs: options.minAgeDays * DAY_MS,
    nowMs,
    activePaths,
  }));

  if (options.workspacesDir) {
    const liveSeatBareNames = liveSeats.map((s) => s.session.split("@")[0]);
    merge(classifyWorkspaceEntries(snapshot.workspaceSeats, {
      liveSeatBareNames,
      minAgeMs: options.minAgeDays * DAY_MS,
      nowMs,
      activePaths,
    }));

    merge(classifyGateEntries(snapshot.cosGates, {
      keepGates: options.keepGates,
      minAgeMs: options.gatesMinAgeDays * DAY_MS,
      nowMs,
      activePaths,
    }));
  }

  // `--sections`: plan (and therefore apply) only the selected sections. Every classifier and every
  // refusal above still ran over the whole tree, so a guard never weakens because its section is unselected.
  const selected = options.sections ? new Set(options.sections) : null;
  const inSelection = (item) => selected === null || selected.has(item.category);
  const plannedCandidates = allCandidates.filter(inSelection);
  const plannedKept = allKept.filter(inSelection);
  const plannedUnreadable = allUnreadable.filter(inSelection);

  const byCategory = {};
  const absenceMap = new Map();
  let totalBytes = 0;
  for (const c of plannedCandidates) {
    totalBytes += c.sizeBytes;
    if (!byCategory[c.category]) byCategory[c.category] = { count: 0, bytes: 0 };
    byCategory[c.category].count += 1;
    byCategory[c.category].bytes += c.sizeBytes;
    if (c.retiredByAbsence) {
      const key = `${c.category}\0${c.retiredByAbsence.folderPath}`;
      const prev = absenceMap.get(key);
      if (prev) {
        prev.candidateCount += 1;
        prev.sizeBytes += c.sizeBytes;
      } else {
        absenceMap.set(key, {
          category: c.category,
          folderName: c.retiredByAbsence.folderName,
          folderPath: c.retiredByAbsence.folderPath,
          candidateCount: 1,
          sizeBytes: c.sizeBytes,
          reason: c.retiredByAbsence.reason,
        });
      }
    }
  }
  const retiredByAbsence = [...absenceMap.values()].sort(
    (a, b) => (b.sizeBytes - a.sizeBytes) || a.folderPath.localeCompare(b.folderPath),
  );
  const unreadableSorted = [...plannedUnreadable].sort(
    (a, b) => a.category.localeCompare(b.category) || a.path.localeCompare(b.path) || a.candidatePath.localeCompare(b.candidatePath),
  );

  return {
    refused: false,
    refusals: [],
    candidates: plannedCandidates,
    kept: plannedKept,
    totalBytes,
    byCategory,
    retiredByAbsence,
    unreadable: unreadableSorted,
    ...(options.sections ? { sections: [...options.sections] } : {}),
  };
}

export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatHumanPlan(plan, { apply, verbose = false, results = null }) {
  const lines = [];
  if (plan.refused) {
    lines.push("REFUSED (fail-closed):");
    for (const r of plan.refusals) lines.push(`  - ${r}`);
    return lines.join("\n");
  }
  const mode = apply ? "APPLY (moved to trash)" : "DRY-RUN (no files modified; pass --apply to move to trash)";
  lines.push(`OpenRig disk retention — ${mode}`);
  if (plan.sections) {
    lines.push(`Sections: ${plan.sections.join(", ")} (only these are planned and applied)`);
  }
  lines.push(`Candidates: ${plan.candidates.length} (${formatBytes(plan.totalBytes)}) | Kept: ${plan.kept.length}`);
  if (Object.keys(plan.byCategory).length > 0) {
    lines.push("By category:");
    for (const [cat, stats] of Object.entries(plan.byCategory).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${cat.padEnd(26)} ${String(stats.count).padStart(4)} item(s)  ${formatBytes(stats.bytes)}`);
    }
  }
  const retiredFolders = plan.retiredByAbsence ?? [];
  if (retiredFolders.length > 0) {
    lines.push("Retired-by-absence folders (judged by absence from `rig ps`, not by a retirement record):");
    for (const r of retiredFolders) {
      lines.push(
        `  [${r.category}] ${formatBytes(r.sizeBytes).padStart(10)}  ${String(r.candidateCount).padStart(4)} item(s)  ${r.folderPath}  — ${r.reason}`,
      );
    }
  }
  const unreadableEntries = plan.unreadable ?? [];
  if (unreadableEntries.length > 0) {
    lines.push("Unreadable paths (kept fail-closed; could not inspect subtree):");
    for (const u of unreadableEntries) {
      lines.push(`  [${u.category}]  ${u.path}  (kept: ${u.candidatePath})  — ${u.error}`);
    }
  }
  const listPool = retiredFolders.length > 0 && !verbose
    ? plan.candidates.filter((c) => !c.retiredByAbsence)
    : plan.candidates;
  const ordered = [...listPool].sort((a, b) => (b.sizeBytes - a.sizeBytes) || a.path.localeCompare(b.path));
  if (retiredFolders.length > 0 && ordered.length > 0) {
    lines.push(verbose ? "All candidates (--verbose):" : "Other candidates:");
  }
  const limit = verbose ? ordered.length : Math.min(ordered.length, DEFAULT_HUMAN_CANDIDATE_LIMIT);
  for (let i = 0; i < limit; i += 1) {
    const c = ordered[i];
    lines.push(`  [${c.category}] ${formatBytes(c.sizeBytes).padStart(10)}  ${String(c.ageDays).padStart(3)}d  ${c.path}`);
  }
  if (ordered.length > limit) {
    lines.push(`  ... and ${ordered.length - limit} smaller candidate(s) (pass --verbose or --json to list all)`);
  }
  if (results) {
    const failed = results.filter((r) => !r.ok);
    lines.push(`Applied: ${results.length - failed.length}/${results.length} trashed, ${failed.length} failed.`);
    for (const f of failed) lines.push(`  FAIL ${f.path}: ${f.error}`);
  }
  return lines.join("\n");
}

/**
 * Execute a validated retention plan via injected `trashPath(candidate)` port (HEX-005).
 * Refuses when `plan.refused` is true; does zero work when `apply` is false.
 */
export function executeRetentionPlan(plan, { apply, trashPath }) {
  if (plan.refused) return { exitCode: EXIT_REFUSED, results: [] };
  if (!apply) return { exitCode: EXIT_OK, results: [] };
  const results = [];
  for (const candidate of plan.candidates) {
    try {
      trashPath(candidate);
      results.push({ path: candidate.path, category: candidate.category, sizeBytes: candidate.sizeBytes, ok: true });
    } catch (error) {
      results.push({
        path: candidate.path,
        category: candidate.category,
        sizeBytes: candidate.sizeBytes,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const anyFailed = results.some((r) => !r.ok);
  return { exitCode: anyFailed ? EXIT_ERROR : EXIT_OK, results };
}

// --- Adapters (filesystem, process, rig liveness, live deploy pointer, trash) ---

/** Verify every component from the NAMED `rootDir` down to `targetPath` is a real (non-symlink) path inside `rootDir`. */
export function verifyNoSymlinkEscape(rootDir, targetPath) {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  const parts = rel ? rel.split(sep) : [];
  if (parts.length === 0 || parts.some((p) => p === ".." || p === "")) {
    throw new Error(`target escapes root: ${absTarget} outside ${absRoot}`);
  }
  let cur = absRoot;
  if (lstatSync(cur).isSymbolicLink()) {
    throw new Error(`root is a symlink: ${cur}`);
  }
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`symlink component refused: ${cur}`);
    }
  }
  return absTarget;
}

/** Verify a directory path (which may equal `namedRoot` or lie below it) has no symlink components from `namedRoot`. */
function verifyScanDirUnderNamedRoot(namedRoot, scanDir) {
  const absRoot = resolve(namedRoot);
  const absScan = resolve(scanDir);
  let rootSt;
  try {
    rootSt = lstatSync(absRoot);
  } catch {
    return { exists: false };
  }
  if (rootSt.isSymbolicLink()) {
    throw new Error(`named root is a symlink: ${absRoot}`);
  }
  if (absScan === absRoot) return { exists: true };
  const rel = relative(absRoot, absScan);
  const parts = rel ? rel.split(sep) : [];
  if (parts.length === 0 || parts.some((p) => p === ".." || p === "")) {
    throw new Error(`scan path escapes named root: ${absScan} outside ${absRoot}`);
  }
  let cur = absRoot;
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return { exists: false };
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symlink component refused: ${cur}`);
    }
  }
  return { exists: true };
}

/**
 * Measure size and newest mtime of a path without following symlinks, detect any `.md`/`.json` inside,
 * and record every unreadable path (`readdirSync` or `lstatSync` error) so callers fail closed.
 */
function measureNoFollow(targetPath) {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    return {
      sizeBytes: 0,
      mtimeMs: 0,
      isDir: false,
      isSymlink: false,
      containsProtectedVerdicts: false,
      unreadable: [{ path: targetPath, error: formatFsError(err) }],
    };
  }
  if (st.isSymbolicLink()) {
    return { sizeBytes: st.size, mtimeMs: st.mtimeMs, isDir: false, isSymlink: true, containsProtectedVerdicts: false, unreadable: [] };
  }
  if (!st.isDirectory()) {
    return {
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      isDir: false,
      isSymlink: false,
      containsProtectedVerdicts: isProtectedVerdictFile(basename(targetPath)),
      unreadable: [],
    };
  }
  let totalBytes = 0;
  let newestMtime = st.mtimeMs;
  let hasVerdicts = false;
  const unreadable = [];
  const stack = [targetPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch (err) {
      unreadable.push({ path: dir, error: formatFsError(err) });
      continue;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let cst;
      try {
        cst = lstatSync(full);
      } catch (err) {
        unreadable.push({ path: full, error: formatFsError(err) });
        continue;
      }
      if (cst.mtimeMs > newestMtime) newestMtime = cst.mtimeMs;
      if (cst.isSymbolicLink()) continue;
      if (cst.isDirectory()) {
        stack.push(full);
      } else {
        totalBytes += cst.size;
        if (isProtectedVerdictFile(name)) hasVerdicts = true;
      }
    }
  }
  return {
    sizeBytes: totalBytes,
    mtimeMs: newestMtime,
    isDir: true,
    isSymlink: false,
    containsProtectedVerdicts: hasVerdicts,
    unreadable: dedupeUnreadable(unreadable),
  };
}

/**
 * Scan a path into a tree node anchored at `namedRoot`; only expands `children` when
 * `containsProtectedVerdicts` is true, `unreadable` is empty, and `depth < MAX_VERDICT_DESCEND_DEPTH`.
 */
function scanVerdictSafeNode(targetPath, namedRoot, depth = 0) {
  const name = basename(targetPath);
  const relPath = relative(namedRoot, targetPath);
  const m = measureNoFollow(targetPath);
  const node = { name, path: targetPath, rootDir: namedRoot, relPath, ...m };
  if (m.isDir && m.containsProtectedVerdicts && m.unreadable.length === 0 && depth < MAX_VERDICT_DESCEND_DEPTH) {
    let entries;
    try {
      entries = readdirSync(targetPath);
    } catch (err) {
      node.unreadable = dedupeUnreadable([...(node.unreadable ?? []), { path: targetPath, error: formatFsError(err) }]);
      return node;
    }
    node.children = entries.map((childName) =>
      scanVerdictSafeNode(join(targetPath, childName), namedRoot, depth + 1),
    );
    const childUnreadable = node.children.flatMap((c) => c.unreadable ?? []);
    if (childUnreadable.length > 0) {
      node.unreadable = dedupeUnreadable([...(node.unreadable ?? []), ...childUnreadable]);
    }
  }
  return node;
}

/** Read `release-record.json` inside a real deploy directory without following symlinks; report unreadable/corrupt records fail-closed. */
function readDeployRecordMetaFromDir(entryPath) {
  const recordPath = join(entryPath, "release-record.json");
  let st;
  try {
    st = lstatSync(recordPath);
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : null;
    if (code === "ENOENT") return { targetCommit: null, rollbackPaths: [], recordError: null };
    return {
      targetCommit: null,
      rollbackPaths: [],
      recordError: `live deploy record unreadable (${recordPath}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      targetCommit: null,
      rollbackPaths: [],
      recordError: `live deploy record is not a regular file (${recordPath})`,
    };
  }
  let raw;
  try {
    raw = readFileSync(recordPath, "utf8");
  } catch (err) {
    return {
      targetCommit: null,
      rollbackPaths: [],
      recordError: `live deploy record unreadable (${recordPath}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const meta = extractDeployRecordMeta(raw);
  if (!meta.targetCommit) {
    return {
      targetCommit: null,
      rollbackPaths: meta.rollbackPaths,
      recordError: `live deploy record has no readable target commit (${recordPath})`,
    };
  }
  return { ...meta, recordError: null };
}

function scanFlatDir(namedRoot, dirPath, { descendVerdicts = false, readDeployMeta = false, refusals = [] } = {}) {
  try {
    const check = verifyScanDirUnderNamedRoot(namedRoot, dirPath);
    if (!check.exists) return [];
  } catch (error) {
    refusals.push(error instanceof Error ? error.message : String(error));
    return [];
  }
  let names;
  try {
    names = readdirSync(dirPath);
  } catch (err) {
    refusals.push(`category directory unreadable (${dirPath}): ${formatFsError(err)}`);
    return [];
  }
  const results = [];
  for (const name of names) {
    const full = join(dirPath, name);
    const baseNode = descendVerdicts
      ? scanVerdictSafeNode(full, namedRoot, 0)
      : { name, path: full, rootDir: namedRoot, relPath: relative(namedRoot, full), ...measureNoFollow(full) };
    const extra = readDeployMeta && baseNode.isDir && !baseNode.isSymlink ? readDeployRecordMetaFromDir(full) : {};
    results.push({ ...baseNode, ...extra });
  }
  return results;
}

function scanWorkspacesDir(workspacesDir, { refusals = [] } = {}) {
  if (!workspacesDir) return [];
  try {
    const check = verifyScanDirUnderNamedRoot(workspacesDir, workspacesDir);
    if (!check.exists) return [];
  } catch (error) {
    refusals.push(error instanceof Error ? error.message : String(error));
    return [];
  }
  let names;
  try {
    names = readdirSync(workspacesDir);
  } catch (err) {
    refusals.push(`workspaces directory unreadable (${workspacesDir}): ${formatFsError(err)}`);
    return [];
  }
  const seats = [];
  for (const name of names) {
    const full = join(workspacesDir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch (err) {
      seats.push({
        name,
        path: full,
        rootDir: workspacesDir,
        relPath: name,
        sizeBytes: 0,
        mtimeMs: 0,
        isDir: false,
        isSymlink: false,
        children: [],
        unreadable: [{ path: full, error: formatFsError(err) }],
      });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory() || PROTECTED_WORKSPACE_TOP_NAMES.has(name) || name.startsWith("heavy")) {
      seats.push({
        name,
        path: full,
        rootDir: workspacesDir,
        relPath: name,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        isDir: st.isDirectory(),
        isSymlink: st.isSymbolicLink(),
        children: [],
        unreadable: [],
      });
      continue;
    }
    let childNames;
    try {
      childNames = readdirSync(full);
    } catch (err) {
      seats.push({
        name,
        path: full,
        rootDir: workspacesDir,
        relPath: name,
        sizeBytes: 0,
        mtimeMs: st.mtimeMs,
        isDir: true,
        isSymlink: false,
        children: [],
        unreadable: [{ path: full, error: formatFsError(err) }],
      });
      continue;
    }
    const children = [];
    for (const childName of childNames) {
      const childPath = join(full, childName);
      children.push(scanVerdictSafeNode(childPath, workspacesDir, 0));
    }
    seats.push({
      name,
      path: full,
      rootDir: workspacesDir,
      relPath: name,
      sizeBytes: children.reduce((sum, c) => sum + c.sizeBytes, 0),
      mtimeMs: st.mtimeMs,
      isDir: true,
      isSymlink: false,
      children,
      unreadable: [],
    });
  }
  return seats;
}

function readLiveSeatsFromRig() {
  const r = spawnSync("rig", ["ps", "--nodes", "-A", "--json"], { encoding: "utf8", timeout: 15_000 });
  if (r.error || r.status !== 0) return null;
  return parseRigPsNodesJson(r.stdout);
}

/** Read live deploy commit (`rig --version`) and any `current` pointer symlinks/files under `openrigHome` (fail-closed on missing/broken pointers). */
export function readLiveDeployInfoFromHost(
  openrigHome,
  { runRigVersion = () => spawnSync("rig", ["--version"], { encoding: "utf8", timeout: 10_000 }) } = {},
) {
  const protectedDeployNames = [];
  const protectedDeployPaths = [];
  const pointerErrors = [];

  // Read optional pointer symlinks or pointer files under rsi/ and handover/.
  const pointerCandidates = [
    { path: join(openrigHome, "rsi", "current"), scope: "rsi-deploys" },
    { path: join(openrigHome, "rsi", "deploys", "current"), scope: "rsi-deploys" },
    { path: join(openrigHome, "rsi", "current.txt"), scope: "rsi-deploys" },
    { path: join(openrigHome, "rsi", "current.json"), scope: "rsi-deploys" },
    { path: join(openrigHome, "handover", "current"), scope: "handover" },
  ];
  for (const { path: ptr, scope } of pointerCandidates) {
    let st;
    try {
      st = lstatSync(ptr);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : null;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      pointerErrors.push(`live deploy pointer unreadable (${ptr}): ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    let resolvedTarget;
    if (st.isSymbolicLink()) {
      try {
        const rawTarget = readlinkSync(ptr);
        resolvedTarget = resolve(dirname(ptr), rawTarget);
      } catch (err) {
        pointerErrors.push(`live deploy pointer symlink unreadable (${ptr}): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    } else if (st.isFile()) {
      let raw;
      try {
        raw = readFileSync(ptr, "utf8");
      } catch (err) {
        pointerErrors.push(`live deploy pointer file unreadable (${ptr}): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const val = parseDeployPointerContent(raw, ptr.endsWith(".json"));
      if (!val) {
        pointerErrors.push(`live deploy pointer file malformed or empty (${ptr})`);
        continue;
      }
      if (val.startsWith("/")) {
        resolvedTarget = resolve(val);
      } else if (val.includes("/")) {
        resolvedTarget = resolve(dirname(ptr), val);
      } else if (scope === "handover") {
        resolvedTarget = resolve(join(openrigHome, "handover", val));
      } else {
        resolvedTarget = resolve(join(openrigHome, "rsi", "deploys", val));
      }
    } else {
      pointerErrors.push(`live deploy pointer is not a file or symlink (${ptr})`);
      continue;
    }

    let targetSt;
    try {
      targetSt = lstatSync(resolvedTarget);
    } catch {
      pointerErrors.push(`live deploy pointer target missing (${ptr} -> ${resolvedTarget})`);
      continue;
    }
    if (targetSt.isSymbolicLink() || !targetSt.isDirectory()) {
      pointerErrors.push(`live deploy pointer target is not a real directory (${ptr} -> ${resolvedTarget})`);
      continue;
    }
    protectedDeployPaths.push(resolvedTarget);
  }

  let liveInstallCommit = null;
  let liveDeployError = null;
  const ver = runRigVersion();
  if (ver.error) {
    liveDeployError = `live deploy unknown: rig --version unavailable (${ver.error.message})`;
  } else if (ver.status !== 0) {
    liveDeployError = `live deploy unknown: rig --version exited ${ver.status}`;
  } else {
    liveInstallCommit = parseLiveInstallCommit(ver.stdout);
    if (!liveInstallCommit) {
      liveDeployError = "live deploy unknown: rig --version output contained no commit SHA";
    }
  }
  return { liveInstallCommit, liveDeployError, protectedDeployNames, protectedDeployPaths, pointerErrors };
}

/**
 * Purely injectable Linux `/proc` reader: collects cwd, cmdline, and open fd symlink targets
 * (readlink ONLY, never opens an fd). Fails closed (`null`) if `/proc/self/fd` or any dumpable
 * own-uid process's `/proc/<pid>/fd` directory cannot be listed.
 */
export function readProcActivePaths({
  procDir = "/proc",
  myUid = typeof process.getuid === "function" ? process.getuid() : null,
  myPid = process.pid,
  fsOps = { lstatSync, readdirSync, readFileSync, readlinkSync },
} = {}) {
  const paths = [];
  try {
    // Fail closed if even our own /proc/self/fd cannot be read (e.g. restricted /proc mount).
    fsOps.readdirSync(join(procDir, "self", "fd"));
    for (const entry of fsOps.readdirSync(procDir)) {
      if (!/^\d+$/.test(entry)) continue;
      if (Number(entry) === myPid) continue;
      const pidDir = join(procDir, entry);
      let procUid = null;
      try {
        procUid = fsOps.lstatSync(pidDir).uid;
      } catch {
        continue; // Process exited between readdir and lstat
      }
      try { paths.push(fsOps.readlinkSync(join(pidDir, "cwd"))); } catch { /* EACCES on other users or exited */ }
      try {
        const cmd = fsOps.readFileSync(join(pidDir, "cmdline"), "utf8").replace(/\0/g, " ").trim();
        if (cmd) paths.push(cmd);
      } catch { /* exited or EACCES */ }
      // Inspect open file descriptors via readlink only (never open an fd!).
      const fdDir = join(pidDir, "fd");
      let fdDirUid = null;
      try {
        fdDirUid = fsOps.lstatSync(fdDir).uid;
      } catch {
        continue; // Exited or inaccessible
      }
      let fds;
      try {
        fds = fsOps.readdirSync(fdDir);
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : null;
        if (code === "ENOENT" || code === "ESRCH") continue;
        // Non-dumpable processes (sshd, ssh-agent, sd-pam) have root-owned /proc/<pid>/fd even when procUid === myUid.
        // Fail closed if a dumpable own-uid process's fd directory cannot be read.
        if (myUid !== null && procUid === myUid && fdDirUid === myUid) return null;
        continue;
      }
      for (const fd of fds) {
        try {
          const target = fsOps.readlinkSync(join(fdDir, fd));
          if (target.startsWith("/")) {
            // Strip Linux's " (deleted)" suffix so parent dir stays protected while open.
            paths.push(target.replace(/ \(deleted\)$/, ""));
          }
        } catch { /* fd closed concurrently */ }
      }
    }
    return paths;
  } catch {
    return null;
  }
}

/**
 * Collect paths in use by running processes: cwd, cmdline, AND open file descriptors.
 * - Linux: delegates to `readProcActivePaths()`.
 * - macOS: runs `ps -eo args` AND `lsof -Fn`; fails closed (`null`) if either fails.
 */
export function readActiveProcessPathsFromHost() {
  if (existsSync("/proc")) {
    return readProcActivePaths();
  }
  const paths = [];
  // macOS fallback: read argv via ps AND open file descriptors via lsof -Fn.
  const psRes = spawnSync("ps", ["-eo", "args"], { encoding: "utf8", timeout: 10_000, maxBuffer: 128 * 1024 * 1024 });
  if (psRes.error || psRes.status !== 0) return null;
  for (const line of psRes.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) paths.push(trimmed);
  }
  const lsofArgs = typeof process.getuid === "function"
    ? ["-Fn", "-n", "-P", "-u", String(process.getuid())]
    : ["-Fn", "-n", "-P"];
  const lsofRes = spawnSync("lsof", lsofArgs, { encoding: "utf8", timeout: 30_000, maxBuffer: 128 * 1024 * 1024 });
  if (lsofRes.error || (lsofRes.status !== 0 && !lsofRes.stdout.trim())) return null;
  paths.push(...parseLsofFieldNames(lsofRes.stdout));
  return paths;
}

function makeTrashAdapter(trashDir, nowMs) {
  if (trashDir) {
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
    return (candidate) => {
      const safePath = verifyNoSymlinkEscape(candidate.rootDir, candidate.path);
      const rel = candidate.relPath || basename(safePath);
      const dest = join(trashDir, stamp, candidate.category, rel);
      mkdirSync(dirname(dest), { recursive: true });
      renameSync(safePath, dest);
    };
  }
  const hasGio = spawnSync("gio", ["version"], { encoding: "utf8" }).status === 0;
  if (!hasGio) {
    throw new Error("gio trash is unavailable on this host; pass --trash-dir <dir> for recoverable trash moves");
  }
  return function trashWithGio(candidate) {
    const safePath = verifyNoSymlinkEscape(candidate.rootDir, candidate.path);
    const r = spawnSync("gio", ["trash", "--", safePath], { encoding: "utf8" });
    if (r.error || r.status !== 0) {
      throw new Error(`gio trash failed (status ${r.status}): ${(r.stderr || r.error?.message || "").trim()}`);
    }
  };
}

export function main(argv, {
  env = process.env,
  defaultHome = homedir(),
  nowMs = Date.now(),
  readLiveSeats = readLiveSeatsFromRig,
  readActivePaths = readActiveProcessPathsFromHost,
  readLiveDeployInfo = readLiveDeployInfoFromHost,
  trashAdapterFactory = makeTrashAdapter,
  log = console.log,
  logErr = console.error,
} = {}) {
  let options;
  try {
    options = parseArgs(argv, env, defaultHome);
  } catch (error) {
    logErr(`disk-retention: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }
  if (options.help) {
    log("Usage: node scripts/disk-retention.mjs [--openrig-home <dir>] [--workspaces-dir <dir>] [--keep-deploys N] [--deploy-min-age-hours H] [--min-age-days D] [--gates-min-age-days D] [--keep-gates N] [--trash-dir <dir>] [--live-seats csv] [--sections csv] [--verbose] [--json] [--apply]");
    log(`  --sections csv  plan and apply only these sections (${RETENTION_SECTIONS.join(", ")}); every refusal still checks the whole tree`);
    return EXIT_OK;
  }

  const liveSeats = options.liveSeatsOverride !== null
    ? options.liveSeatsOverride.map((s) => ({ session: s, runtime: "*" }))
    : readLiveSeats();
  const activePaths = readActivePaths();
  const liveDeployInfo = readLiveDeployInfo(options.openrigHome);

  const scanRefusals = [];
  const snapshot = {
    rsiDeploys: scanFlatDir(options.openrigHome, join(options.openrigHome, "rsi", "deploys"), {
      descendVerdicts: true,
      readDeployMeta: true,
      refusals: scanRefusals,
    }),
    handover: scanFlatDir(options.openrigHome, join(options.openrigHome, "handover"), {
      descendVerdicts: true,
      readDeployMeta: true,
      refusals: scanRefusals,
    }),
    codexSeats: scanFlatDir(options.openrigHome, join(options.openrigHome, "codex-seats"), {
      refusals: scanRefusals,
    }),
    piState: scanFlatDir(options.openrigHome, join(options.openrigHome, "state", "pi"), {
      refusals: scanRefusals,
    }),
    agyState: scanFlatDir(options.openrigHome, join(options.openrigHome, "state", "agy"), {
      refusals: scanRefusals,
    }),
    workspaceSeats: options.workspacesDir
      ? scanWorkspacesDir(options.workspacesDir, { refusals: scanRefusals })
      : [],
    cosGates: options.workspacesDir
      ? scanFlatDir(options.workspacesDir, join(options.workspacesDir, "exec-cos", "gates"), {
        descendVerdicts: true,
        refusals: scanRefusals,
      })
      : [],
  };

  const plan = buildRetentionPlan({
    snapshot,
    options,
    liveSeats,
    activePaths,
    liveDeployInfo,
    scanRefusals,
    nowMs,
  });
  let trashPath = null;
  if (options.apply && !plan.refused) {
    try {
      trashPath = trashAdapterFactory(options.trashDir, nowMs);
    } catch (error) {
      logErr(`disk-retention: ${error instanceof Error ? error.message : String(error)}`);
      return EXIT_REFUSED;
    }
  }

  const { exitCode, results } = executeRetentionPlan(plan, { apply: options.apply, trashPath });
  if (options.json) {
    log(JSON.stringify({
      apply: options.apply,
      ...(options.sections ? { sections: options.sections } : {}),
      refused: plan.refused,
      refusals: plan.refusals,
      totalBytes: plan.totalBytes,
      byCategory: plan.byCategory,
      retiredByAbsence: plan.retiredByAbsence,
      unreadable: plan.unreadable,
      candidates: plan.candidates.map((c) => ({ category: c.category, path: c.path, sizeBytes: c.sizeBytes, ageDays: c.ageDays })),
      keptCount: plan.kept.length,
      ...(options.apply ? { results } : {}),
    }, null, 2));
  } else {
    log(formatHumanPlan(plan, { apply: options.apply, verbose: options.verbose, results: options.apply ? results : null }));
  }
  return exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
