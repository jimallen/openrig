#!/usr/bin/env node
// workspaces-xdez: Safe, dry-run-by-default disk retention tool for OpenRig hosts (Sparky/stu).
//
// Bounded context: host disk housekeeping (scripts/ edge).
// - Domain core (pure, zero I/O): parseArgs, parseRigPsNodesJson, isProtectedVerdictFile,
//   isReferencedByActiveProcess, classifyDeployEntries, classifyRuntimeSeatDirs,
//   classifyWorkspaceEntries, classifyGateEntries, buildRetentionPlan, formatBytes,
//   formatHumanPlan, executeRetentionPlan.
// - Adapters (filesystem, process, rig liveness, trash): readLiveSeatsFromRig,
//   readActiveProcessPathsFromHost, scanFlatDir, scanTreeNode, scanWorkspacesDir,
//   verifyNoSymlinkEscape, makeTrashAdapter.
//
// Invariants:
// - DryRunByDefault: never moves or deletes anything unless `--apply` is passed.
// - RollbackPreserved: always keeps the newest `keepDeploys` entries in `rsi/deploys` and
//   `handover`, plus anything younger than the minimum age window.
// - VerdictsPreserved: never selects any `.md` or `.json` file inside `.workspaces/` or
//   `exec-cos/gates/` (verdicts, receipts, reports, CLAUDE.md, AGENTS.md); descends into
//   directories containing verdicts to prune only non-verdict bulk subdirs/files.
// - LiveSeatAndProcessProtection: never selects anything belonging to a live/recoverable seat
//   of that runtime or referenced by a running process; fails closed (exit 3) when live-seat
//   or process inspection is unavailable.
// - NoSymlinkEscape: lstat-checks every path component from the validated root down to the
//   target before scanning or trashing; symlinks are never followed or selected.
// - TrashFirst: `--apply` moves targets via `gio trash` or `--trash-dir` (atomic rename
//   preserving relative path), never calling recursive `rmSync`.
import { spawnSync } from "node:child_process";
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

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

/** Protected file extensions inside `.workspaces/` and `exec-cos/gates/` (verdicts, receipts, docs). */
export const PROTECTED_VERDICT_EXTS = new Set([".md", ".json"]);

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

/** Parse CLI flags purely from argv + env (zero I/O). */
export function parseArgs(argv, env = {}) {
  let openrigHome = env.OPENRIG_HOME || join(homedir(), ".openrig");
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
      liveSeatsOverride = raw === "" ? [] : raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
    else if (arg === "--apply") { apply = true; }
    else if (arg === "--json") { json = true; }
    else if (arg === "--verbose") { verbose = true; }
    else if (arg === "-h" || arg === "--help") { return { help: true }; }
    else { throw new Error(`unknown argument: ${arg}`); }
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
  };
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

export function isProtectedVerdictFile(name) {
  return PROTECTED_VERDICT_EXTS.has(extname(name).toLowerCase());
}

/** Check whether `candidatePath` is equal to or a prefix of any active process cwd or argv path token. */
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

/**
 * Pure verdict-preserving node classifier:
 * - Never selects symlinks, `.md`/`.json` files, or active-process paths.
 * - If a directory contains `.md`/`.json` verdicts, descends into its scanned children
 *   (or keeps the directory fail-closed if children were not scanned / max depth reached).
 * - Otherwise selects the file/directory if older than `minAgeMs`.
 */
function collectVerdictSafeTargets(node, { category, minAgeMs, nowMs, activePaths, candidates, kept }) {
  if (node.isSymlink) {
    kept.push({ ...node, category, reason: "symlink-never-touched" });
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
        collectVerdictSafeTargets(child, { category, minAgeMs, nowMs, activePaths, candidates, kept });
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
  candidates.push({ ...node, category, ageDays: Math.floor(ageMs / DAY_MS) });
}

/**
 * Pure classifier for deploy/handover directories (`rsi/deploys` and `handover`):
 * keeps the newest `keepCount` entries (rollback) and anything newer than `minAgeMs`,
 * skips symlinks, top-level verdicts/receipts (.md/.json), and anything in use by an active process.
 */
export function classifyDeployEntries(entries, { category, keepCount, minAgeMs, nowMs, activePaths }) {
  const candidates = [];
  const kept = [];
  const eligible = [];

  for (const e of entries) {
    if (e.isSymlink) {
      kept.push({ ...e, category, reason: "symlink-never-touched" });
      continue;
    }
    if (!e.isDir && isProtectedVerdictFile(e.name)) {
      kept.push({ ...e, category, reason: "protected-verdict-file" });
      continue;
    }
    if (isReferencedByActiveProcess(e.path, activePaths)) {
      kept.push({ ...e, category, reason: "in-use-by-process" });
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
      candidates.push({ ...e, category, ageDays: Math.floor(ageMs / DAY_MS) });
    }
  }
  return { candidates, kept };
}

/**
 * Pure classifier for runtime-specific seat state dirs (`codex-seats`, `state/pi`).
 * Never selects a seat that is currently live/recoverable with the matching runtime
 * (or any running process referencing its path), nor anything newer than `minAgeMs`.
 */
export function classifyRuntimeSeatDirs(entries, { category, runtimeName, liveSeats, minAgeMs, nowMs, activePaths }) {
  const candidates = [];
  const kept = [];
  const liveForRuntime = new Set(
    liveSeats
      .filter((s) => s.runtime === runtimeName || s.runtime === "*")
      .map((s) => s.session),
  );

  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isSymlink) {
      kept.push({ ...e, category, reason: "symlink-never-touched" });
      continue;
    }
    if (liveForRuntime.has(e.name)) {
      kept.push({ ...e, category, reason: `live-${runtimeName}-seat` });
      continue;
    }
    if (isReferencedByActiveProcess(e.path, activePaths)) {
      kept.push({ ...e, category, reason: "in-use-by-process" });
      continue;
    }
    const ageMs = nowMs - e.mtimeMs;
    if (ageMs < minAgeMs) {
      kept.push({ ...e, category, reason: "within-age-window" });
      continue;
    }
    candidates.push({ ...e, category, ageDays: Math.floor(ageMs / DAY_MS) });
  }
  return { candidates, kept };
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
    if (!seat.isDir) {
      kept.push({ ...seat, category: "retired-seat-workspaces", reason: "top-level-file-protected" });
      continue;
    }

    const isLive = liveSet.has(seat.name);
    const category = isLive ? "live-seat-bulk-evidence" : "retired-seat-workspaces";
    for (const child of [...(seat.children ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      // For live seats, only inspect clearly disposable bulk subdirs (*evidence*, *-home, *-private, *npm-cache*).
      if (isLive && (!child.isDir || !BULK_SEAT_SUBDIR_RE.test(child.name))) {
        kept.push({ ...child, category, reason: "live-seat-non-bulk" });
        continue;
      }
      collectVerdictSafeTargets(child, { category, minAgeMs, nowMs, activePaths, candidates, kept });
    }
  }
  return { candidates, kept };
}

/**
 * Pure classifier for `.workspaces/exec-cos/gates/*`:
 * keeps newest `keepGates`, anything newer than `minAgeMs`, every `.md`/`.json` verdict/receipt
 * (descending if a gate dir contains `.md`/`.json`), symlinks, and anything in use by a running process.
 */
export function classifyGateEntries(entries, { keepGates, minAgeMs, nowMs, activePaths }) {
  const candidates = [];
  const kept = [];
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
    });
  }
  return { candidates, kept };
}

/** Build the complete retention plan purely from scanned snapshots (zero I/O). */
export function buildRetentionPlan({ snapshot, options, liveSeats, activePaths, nowMs }) {
  const allCandidates = [];
  const allKept = [];
  const refusals = [];

  if (liveSeats === null) {
    refusals.push("live-seat discovery unavailable (refusing to classify seat directories)");
  }
  if (activePaths === null) {
    refusals.push("active-process inspection unavailable (refusing to classify active paths)");
  }
  if (refusals.length > 0) {
    return { refused: true, refusals, candidates: [], kept: [], totalBytes: 0, byCategory: {} };
  }

  const merge = ({ candidates, kept }) => {
    allCandidates.push(...candidates);
    allKept.push(...kept);
  };

  merge(classifyDeployEntries(snapshot.rsiDeploys, {
    category: "rsi-deploys",
    keepCount: options.keepDeploys,
    minAgeMs: options.deployMinAgeHours * HOUR_MS,
    nowMs,
    activePaths,
  }));

  merge(classifyDeployEntries(snapshot.handover, {
    category: "handover",
    keepCount: options.keepDeploys,
    minAgeMs: options.minAgeDays * DAY_MS,
    nowMs,
    activePaths,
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

  const byCategory = {};
  let totalBytes = 0;
  for (const c of allCandidates) {
    totalBytes += c.sizeBytes;
    if (!byCategory[c.category]) byCategory[c.category] = { count: 0, bytes: 0 };
    byCategory[c.category].count += 1;
    byCategory[c.category].bytes += c.sizeBytes;
  }

  return {
    refused: false,
    refusals: [],
    candidates: allCandidates,
    kept: allKept,
    totalBytes,
    byCategory,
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
  lines.push(`Candidates: ${plan.candidates.length} (${formatBytes(plan.totalBytes)}) | Kept: ${plan.kept.length}`);
  if (Object.keys(plan.byCategory).length > 0) {
    lines.push("By category:");
    for (const [cat, stats] of Object.entries(plan.byCategory).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${cat.padEnd(26)} ${String(stats.count).padStart(4)} item(s)  ${formatBytes(stats.bytes)}`);
    }
  }
  const ordered = [...plan.candidates].sort((a, b) => (b.sizeBytes - a.sizeBytes) || a.path.localeCompare(b.path));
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

// --- Adapters (filesystem, process, rig liveness, trash) ---

/** Verify every component from `rootDir` down to `targetPath` is a real (non-symlink) path inside `rootDir`. */
export function verifyNoSymlinkEscape(rootDir, targetPath) {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) {
    throw new Error(`target escapes root: ${absTarget} outside ${absRoot}`);
  }
  let cur = absRoot;
  if (lstatSync(cur).isSymbolicLink()) {
    throw new Error(`root is a symlink: ${cur}`);
  }
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`symlink component refused: ${cur}`);
    }
  }
  return absTarget;
}

/** Measure size and newest mtime of a path without following symlinks, and detect any `.md`/`.json` inside. */
function measureNoFollow(targetPath) {
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    return { sizeBytes: st.size, mtimeMs: st.mtimeMs, isDir: false, isSymlink: true, containsProtectedVerdicts: false };
  }
  if (!st.isDirectory()) {
    return {
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      isDir: false,
      isSymlink: false,
      containsProtectedVerdicts: isProtectedVerdictFile(basename(targetPath)),
    };
  }
  let totalBytes = 0;
  let newestMtime = st.mtimeMs;
  let hasVerdicts = false;
  const stack = [targetPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let cst;
      try {
        cst = lstatSync(full);
      } catch {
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
  return { sizeBytes: totalBytes, mtimeMs: newestMtime, isDir: true, isSymlink: false, containsProtectedVerdicts: hasVerdicts };
}

/**
 * Scan a path into a tree node; only expands `children` when `containsProtectedVerdicts` is true
 * and `depth < MAX_VERDICT_DESCEND_DEPTH`, avoiding unnecessary per-file expansion of pure bulk caches.
 */
function scanVerdictSafeNode(targetPath, rootDir, depth = 0) {
  const name = basename(targetPath);
  const relPath = relative(rootDir, targetPath);
  const m = measureNoFollow(targetPath);
  const node = { name, path: targetPath, rootDir, relPath, ...m };
  if (m.isDir && m.containsProtectedVerdicts && depth < MAX_VERDICT_DESCEND_DEPTH) {
    let entries;
    try {
      entries = readdirSync(targetPath);
    } catch {
      entries = [];
    }
    node.children = entries.map((childName) =>
      scanVerdictSafeNode(join(targetPath, childName), rootDir, depth + 1),
    );
  }
  return node;
}

function scanFlatDir(dirPath, { descendVerdicts = false } = {}) {
  if (!existsSync(dirPath)) return [];
  if (lstatSync(dirPath).isSymbolicLink()) return [];
  const results = [];
  for (const name of readdirSync(dirPath)) {
    const full = join(dirPath, name);
    if (descendVerdicts) {
      results.push(scanVerdictSafeNode(full, dirPath, 0));
    } else {
      const m = measureNoFollow(full);
      results.push({ name, path: full, rootDir: dirPath, relPath: name, ...m });
    }
  }
  return results;
}

function scanWorkspacesDir(workspacesDir) {
  if (!workspacesDir || !existsSync(workspacesDir)) return [];
  if (lstatSync(workspacesDir).isSymbolicLink()) return [];
  const seats = [];
  for (const name of readdirSync(workspacesDir)) {
    const full = join(workspacesDir, name);
    const st = lstatSync(full);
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
      });
      continue;
    }
    const children = [];
    for (const childName of readdirSync(full)) {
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
    });
  }
  return seats;
}

function readLiveSeatsFromRig() {
  const r = spawnSync("rig", ["ps", "--nodes", "-A", "--json"], { encoding: "utf8", timeout: 15_000 });
  if (r.error || r.status !== 0) return null;
  return parseRigPsNodesJson(r.stdout);
}

function readActiveProcessPathsFromHost() {
  const paths = [];
  // Linux /proc gives exact cwds and cmdlines without spawning a shell.
  if (existsSync("/proc")) {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try { paths.push(readlinkSync(`/proc/${entry}/cwd`)); } catch { /* EACCES on other users */ }
        try {
          const cmd = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ").trim();
          if (cmd) paths.push(cmd);
        } catch { /* exited */ }
      }
      return paths;
    } catch {
      return null;
    }
  }
  // macOS fallback: read argv via ps.
  const r = spawnSync("ps", ["-eo", "args"], { encoding: "utf8", timeout: 10_000 });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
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
  nowMs = Date.now(),
  readLiveSeats = readLiveSeatsFromRig,
  readActivePaths = readActiveProcessPathsFromHost,
  trashAdapterFactory = makeTrashAdapter,
  log = console.log,
  logErr = console.error,
} = {}) {
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    logErr(`disk-retention: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }
  if (options.help) {
    log("Usage: node scripts/disk-retention.mjs [--openrig-home <dir>] [--workspaces-dir <dir>] [--keep-deploys N] [--deploy-min-age-hours H] [--min-age-days D] [--gates-min-age-days D] [--keep-gates N] [--trash-dir <dir>] [--live-seats csv] [--verbose] [--json] [--apply]");
    return EXIT_OK;
  }

  const liveSeats = options.liveSeatsOverride !== null
    ? options.liveSeatsOverride.map((s) => ({ session: s, runtime: "*" }))
    : readLiveSeats();
  const activePaths = readActivePaths();

  const snapshot = {
    rsiDeploys: scanFlatDir(join(options.openrigHome, "rsi", "deploys")),
    handover: scanFlatDir(join(options.openrigHome, "handover")),
    codexSeats: scanFlatDir(join(options.openrigHome, "codex-seats")),
    piState: scanFlatDir(join(options.openrigHome, "state", "pi")),
    workspaceSeats: options.workspacesDir ? scanWorkspacesDir(options.workspacesDir) : [],
    cosGates: options.workspacesDir
      ? scanFlatDir(join(options.workspacesDir, "exec-cos", "gates"), { descendVerdicts: true })
      : [],
  };

  const plan = buildRetentionPlan({ snapshot, options, liveSeats, activePaths, nowMs });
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
      refused: plan.refused,
      refusals: plan.refusals,
      totalBytes: plan.totalBytes,
      byCategory: plan.byCategory,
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
