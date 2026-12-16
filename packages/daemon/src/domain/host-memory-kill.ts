// workspaces-goc1 U2 (lane=irreversible): Pure domain kill authority for the host memory/swap watch.
// Enforces Jim's two narrow kill rules, the never-kill barrier on BOTH root and every descendant (whole-subtree veto),
// verified OS executable witness requirement, PID + descendant-tree-only targeting (never PGID), and always-on kill alerts.
// Pure domain core: zero OS, filesystem, child_process, or database imports.
import {
  ALERT_REMINDER_INTERVAL_MS,
  HOST_MEMORY_WATCH_HUMAN,
  ORPHAN_MIN_AGE_MS,
  ORPHAN_WATCH_EXECUTABLES,
  RUNAWAY_HELPER_EXECUTABLES,
  RUNAWAY_HELPER_MIN_BYTES,
  attributeProcessOwner,
  executableBasename,
  formatGiB,
  isInterestingForTargetedProbes,
  type AttributionContext,
  type MemoryHeldMetric,
  type ProcessMemoryHeldSample,
  type ProcessMemoryRow,
  type ProcessOwnerAttribution,
  type RigChiefOfStaffResult,
} from "./host-memory-watch.js";
import { parsePsLstartMs } from "./process-start-clock.js";
import type { RigId } from "./rig-id.js";
import { RUNTIME_PROGRAMS } from "./runtime.js";
import { escapeSweepField } from "./worktree-sweep.js";

export const HOST_MEMORY_WATCH_KILL_ENV = "OPENRIG_HOST_MEMORY_WATCH_KILL";
export const KILL_GRACE_MS = 5_000;
export const KILL_POLL_INTERVAL_MS = 250;

export type KillRuleId = "orphan_gt_10m" | "helper_gt_16gb";
export type HostMemoryKillMode = "enabled" | "disabled_by_env" | "report_only";

export type NeverKillReason =
  | "init_or_invalid_pid"
  | "foreign_uid"
  | "daemon_or_ancestor_or_live_seat"
  | "never_kill_omlx_server"
  | "never_kill_simulator"
  | "never_kill_xcode"
  | "never_kill_agent_or_daemon";

const NEVER_KILL_OMLX: ReadonlySet<string> = new Set(["omlx-server"]);
const NEVER_KILL_SIMULATORS: ReadonlySet<string> = new Set([
  "simulator",
  "simctl",
  "launchd_sim",
  "coresimulatorservice",
  "simulatortrampoline",
]);
const NEVER_KILL_XCODE: ReadonlySet<string> = new Set([
  "xcode",
  "swbbuildservice",
  "xcbbuildservice",
]);
const NEVER_KILL_AGENTS_AND_DAEMON: ReadonlySet<string> = new Set([
  ...Object.values(RUNTIME_PROGRAMS)
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .map((p) => p.toLowerCase()),
  "omp",
  "openrig",
  "tmux",
  "hc",
]);

export interface KillTargetPid {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly ucomm: string;
  readonly startedAt: string;
  readonly executablePath: string | null;
}

export interface KillPlan {
  readonly rule: KillRuleId;
  readonly rules: readonly KillRuleId[];
  readonly rootPid: number;
  readonly targetExecutable: string;
  readonly rssBytes: number;
  readonly memoryHeldBytes: number;
  readonly firedMetric: MemoryHeldMetric;
  readonly ageMs: number | null;
  readonly owner: ProcessOwnerAttribution;
  /** Ordered root first, then descendants (individual PIDs only — never negative PGID). */
  readonly targets: readonly KillTargetPid[];
}

export interface KillRefusalRecord {
  readonly rule: KillRuleId;
  readonly rootPid: number;
  readonly ucomm: string;
  readonly startedAt?: string | undefined;
  readonly reason: "executable_unverified" | "never_kill_in_subtree" | "disabled_by_env";
  readonly blockedPid?: number;
  readonly blockedReason?: NeverKillReason;
  readonly rssBytes: number;
  readonly memoryHeldBytes: number;
  readonly firedMetric: MemoryHeldMetric;
  readonly ageMs: number | null;
  readonly owner: ProcessOwnerAttribution;
}

export type SignalStepResult =
  | "signaled"
  | "already_exited"
  | "refused_identity_changed"
  | "refused_unreadable"
  | "refused_never_kill"
  | "refused_foreign_uid"
  | "eperm"
  | "error";

export interface SignalOutcome {
  readonly pid: number;
  readonly signal: "SIGTERM" | "SIGKILL";
  readonly result: SignalStepResult;
  readonly detail?: string;
}

export interface KillExecutionRecord {
  readonly rule: KillRuleId;
  readonly rules: readonly KillRuleId[];
  readonly rootPid: number;
  readonly descendantPids: readonly number[];
  readonly targetExecutable: string;
  readonly rssBytes: number;
  readonly memoryHeldBytes: number;
  readonly firedMetric: MemoryHeldMetric;
  readonly ageMs: number | null;
  readonly owner: ProcessOwnerAttribution;
  readonly outcomes: readonly SignalOutcome[];
}

export type ProcessLivenessProbe = "alive_same" | "exited" | "identity_changed" | "unreadable";

/** Outbound port: re-verifies live per-PID identity (startedAt, uid, executable, never-kill) immediately
 *  before sending SIGTERM or SIGKILL to that individual positive PID (never kill(-pgid)). */
export interface VerifiedProcessSignaler {
  reverifyAndSignal(
    target: KillTargetPid,
    signal: "SIGTERM" | "SIGKILL",
    expectedUid: number,
    protectedPids: ReadonlySet<number>,
  ): Promise<SignalOutcome>;
  isStillSameProcess(target: KillTargetPid, expectedUid: number): Promise<ProcessLivenessProbe>;
}

export interface PlannedKillAlert {
  readonly kind: "kill" | "kill_refused";
  readonly dedupKey?: string;
  readonly recipients: readonly string[];
  readonly routingNote: string;
  readonly summary: string;
  readonly body: string;
}

/** Whether kill authority is enabled (on by default per Jim's spec; OPENRIG_HOST_MEMORY_WATCH_KILL=0 disables). */
export function isHostMemoryKillEnabled(envValue: string | undefined): boolean {
  return envValue?.trim() !== "0";
}

/** Cycle-guarded ancestor walk from `pid` up to (but not including) PID 0. Includes `pid` itself. */
export function computeAncestorPids(
  startPid: number,
  rowsByPid: ReadonlyMap<number, Pick<ProcessMemoryRow, "pid" | "ppid">>,
): Set<number> {
  const ancestors: Set<number> = new Set();
  let curPid = startPid;
  while (curPid > 0 && !ancestors.has(curPid)) {
    ancestors.add(curPid);
    const row = rowsByPid.get(curPid);
    if (!row || row.ppid <= 0) break;
    curPid = row.ppid;
  }
  return ancestors;
}

/** Cycle-guarded BFS collecting descendant PIDs of `rootPid` (excluding `rootPid` itself),
 *  optionally stopping at any PID in `stopAtPids` (without including the stopped PID or its descendants). */
export function collectDescendantPids(
  rootPid: number,
  childrenByPpid: ReadonlyMap<number, readonly number[]>,
  stopAtPids?: ReadonlySet<number>,
): number[] {
  const descendants: number[] = [];
  const visited: Set<number> = new Set([rootPid]);
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    const kids = childrenByPpid.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (kid <= 1 || visited.has(kid) || stopAtPids?.has(kid)) continue;
      visited.add(kid);
      descendants.push(kid);
      queue.push(kid);
    }
  }
  return descendants;
}

/** Build the protected PID set:
 *  - daemonPid + all its ancestors
 *  - every live seat pane PID + all its ancestors
 *  - every descendant of every live seat pane PID (seat-pane descendant lineage protects agents such as
 *    node-run pi regardless of process name), stopping only at optional `excludedSubtreeRoots`
 *    (explicit verified rule-(b) runaway helpers > 16 GiB that are not themselves a daemon/pane ancestor). */
export function buildProtectedPidSet(
  daemonPid: number,
  liveSeatPanePids: readonly number[],
  rowsByPid: ReadonlyMap<number, Pick<ProcessMemoryRow, "pid" | "ppid">>,
  excludedSubtreeRoots?: ReadonlySet<number>,
): Set<number> {
  const protectedPids = computeAncestorPids(daemonPid, rowsByPid);
  const childrenByPpid = buildChildrenMapFromValues(rowsByPid.values());
  for (const panePid of liveSeatPanePids) {
    if (panePid <= 1) continue;
    for (const anc of computeAncestorPids(panePid, rowsByPid)) {
      protectedPids.add(anc);
    }
    for (const desc of collectDescendantPids(panePid, childrenByPpid, excludedSubtreeRoots)) {
      protectedPids.add(desc);
    }
  }
  return protectedPids;
}

/** Check whether a process hits ANY never-kill rule.
 *  IMPORTANT: Checks executable basenames (not substring "Xcode.app"), so macOS toolchain test helpers at
 *  `/Applications/Xcode.app/Contents/Developer/Toolchains/.../swiftpm-testing-helper` remain eligible for rules (a)/(b),
 *  while `Xcode`, `SWBBuildService`, `XCBBuildService`, simulators, `omlx-server`, agents, and daemon are strictly protected. */
export function classifyNeverKill(
  row: { readonly pid: number; readonly uid: number; readonly ucomm: string; readonly executablePath?: string | null | undefined },
  protectedPids: ReadonlySet<number>,
  currentUid: number,
): { readonly protected: false } | { readonly protected: true; readonly reason: NeverKillReason } {
  if (!Number.isSafeInteger(row.pid) || row.pid <= 1) {
    return { protected: true, reason: "init_or_invalid_pid" };
  }
  if (row.uid !== currentUid) {
    return { protected: true, reason: "foreign_uid" };
  }
  if (protectedPids.has(row.pid)) {
    return { protected: true, reason: "daemon_or_ancestor_or_live_seat" };
  }

  const candidateNames: Set<string> = new Set();
  candidateNames.add(executableBasename(row.ucomm).toLowerCase());
  if (row.executablePath && row.executablePath.trim().length > 0) {
    candidateNames.add(executableBasename(row.executablePath).toLowerCase());
  }

  for (const name of candidateNames) {
    if (NEVER_KILL_OMLX.has(name) || name.startsWith("omlx-server")) {
      return { protected: true, reason: "never_kill_omlx_server" };
    }
    if (NEVER_KILL_SIMULATORS.has(name) || name.startsWith("com.apple.coresimulator")) {
      return { protected: true, reason: "never_kill_simulator" };
    }
    if (NEVER_KILL_XCODE.has(name)) {
      return { protected: true, reason: "never_kill_xcode" };
    }
    if (NEVER_KILL_AGENTS_AND_DAEMON.has(name)) {
      return { protected: true, reason: "never_kill_agent_or_daemon" };
    }
  }

  // Secondary path check for macOS CoreSimulator XPC services whose basename may vary.
  if (row.executablePath && /\/CoreSimulator\.framework\//i.test(row.executablePath)) {
    return { protected: true, reason: "never_kill_simulator" };
  }

  return { protected: false };
}

/** Collect PIDs of all candidate roots AND their descendants so the caller can fetch OS executable witnesses
 *  for every PID in every candidate subtree before invoking `planHostMemoryKills`. */
export function collectKillCandidateSubtreePids(
  rows: readonly ProcessMemoryRow[],
  currentUid: number | null,
): number[] {
  if (currentUid === null || !Number.isSafeInteger(currentUid) || currentUid < 0) return [];
  const childrenByPpid = buildChildrenMap(rows);
  const pids: Set<number> = new Set();
  for (const row of rows) {
    if (row.uid !== currentUid || row.pid <= 1) continue;
    if (!isInterestingForTargetedProbes(row)) continue;
    pids.add(row.pid);
    for (const desc of collectDescendantPids(row.pid, childrenByPpid)) {
      pids.add(desc);
    }
  }
  return [...pids];
}

export interface PlanHostMemoryKillsInput {
  readonly processTableOk: boolean;
  readonly nowMs: number;
  readonly currentUid: number | null;
  readonly daemonPid: number;
  readonly liveSeatPanePids: readonly number[];
  readonly rows: readonly ProcessMemoryRow[];
  readonly memoryHeldByPid: ReadonlyMap<number, ProcessMemoryHeldSample>;
  readonly attributionContext: AttributionContext;
}

export interface PlanHostMemoryKillsResult {
  readonly plans: readonly KillPlan[];
  readonly refusals: readonly KillRefusalRecord[];
  readonly protectedPids: ReadonlySet<number>;
}

/** Pure fail-closed kill planner implementing rules (a) and (b) + never-kill subtree veto. */
export function planHostMemoryKills(input: PlanHostMemoryKillsInput): PlanHostMemoryKillsResult {
  const rowsByPid: Map<number, ProcessMemoryRow> = new Map();
  for (const row of input.rows) rowsByPid.set(row.pid, row);

  if (
    !input.processTableOk
    || input.currentUid === null
    || !Number.isSafeInteger(input.currentUid)
    || input.currentUid < 0
    || !Number.isSafeInteger(input.daemonPid)
    || input.daemonPid <= 1
  ) {
    const protectedPids = buildProtectedPidSet(input.daemonPid, input.liveSeatPanePids, rowsByPid);
    return { plans: [], refusals: [], protectedPids };
  }

  const currentUid = input.currentUid;
  // First compute daemon + live seat pane anchors and their ancestors (never excluded from protection).
  const anchorProtectedPids = computeAncestorPids(input.daemonPid, rowsByPid);
  for (const panePid of input.liveSeatPanePids) {
    if (panePid <= 1) continue;
    for (const anc of computeAncestorPids(panePid, rowsByPid)) {
      anchorProtectedPids.add(anc);
    }
  }
  // Verified rule (b) runaway helpers (>16 GiB swiftpm-testing-helper/xctest) that are NOT daemon/pane ancestors
  // may still be killed even when spawned by a live seat, while the seat's pane + agent descendants stay protected.
  const verifiedRuleBRoots: Set<number> = new Set();
  for (const row of input.rows) {
    if (row.uid !== currentUid || row.pid <= 1 || anchorProtectedPids.has(row.pid)) continue;
    const held = input.memoryHeldByPid.get(row.pid);
    const memoryHeldBytes = held ? Math.max(row.rssBytes, held.memoryHeldBytes) : row.rssBytes;
    const witnessName = row.executablePath && row.executablePath.trim().length > 0
      ? executableBasename(row.executablePath)
      : null;
    if (memoryHeldBytes > RUNAWAY_HELPER_MIN_BYTES && witnessName !== null && RUNAWAY_HELPER_EXECUTABLES.has(witnessName)) {
      verifiedRuleBRoots.add(row.pid);
    }
  }
  const protectedPids = buildProtectedPidSet(input.daemonPid, input.liveSeatPanePids, rowsByPid, verifiedRuleBRoots);

  const childrenByPpid = buildChildrenMap(input.rows);
  const refusals: KillRefusalRecord[] = [];

  interface RawCandidate {
    readonly row: ProcessMemoryRow;
    readonly rules: [KillRuleId, ...KillRuleId[]];
    readonly verifiedExe: string;
    readonly memoryHeldBytes: number;
    readonly firedMetric: MemoryHeldMetric;
    readonly ageMs: number | null;
    readonly owner: ProcessOwnerAttribution;
  }

  const rawCandidates: Map<number, RawCandidate> = new Map();

  for (const row of input.rows) {
    if (row.uid !== currentUid || row.pid <= 1) continue;
    const held = input.memoryHeldByPid.get(row.pid);
    const memoryHeldBytes = held ? Math.max(row.rssBytes, held.memoryHeldBytes) : row.rssBytes;
    const firedMetric: MemoryHeldMetric =
      held && held.memoryHeldBytes >= row.rssBytes ? held.metric : "rss";
    const startMs = parsePsLstartMs(row.startedAt);
    const ageMs = !Number.isNaN(startMs) && startMs <= input.nowMs ? input.nowMs - startMs : null;

    const ucommName = executableBasename(row.ucomm);
    const witnessName = row.executablePath && row.executablePath.trim().length > 0
      ? executableBasename(row.executablePath)
      : null;

    // Check rule (a): strictly ppid === 1 AND verified age > 10 min AND allowlisted executable witness.
    const matchesRuleAByWitness = row.ppid === 1
      && ageMs !== null
      && ageMs > ORPHAN_MIN_AGE_MS
      && witnessName !== null
      && ORPHAN_WATCH_EXECUTABLES.has(witnessName);

    const looksLikeRuleAWithoutWitness = !matchesRuleAByWitness
      && row.ppid === 1
      && ageMs !== null
      && ageMs > ORPHAN_MIN_AGE_MS
      && (ORPHAN_WATCH_EXECUTABLES.has(ucommName) || ucommName === "swiftpm-testing");

    // Check rule (b): memoryHeldBytes > 16 GiB AND allowlisted executable witness.
    const matchesRuleBByWitness = memoryHeldBytes > RUNAWAY_HELPER_MIN_BYTES
      && witnessName !== null
      && RUNAWAY_HELPER_EXECUTABLES.has(witnessName);

    const looksLikeRuleBWithoutWitness = !matchesRuleBByWitness
      && memoryHeldBytes > RUNAWAY_HELPER_MIN_BYTES
      && (RUNAWAY_HELPER_EXECUTABLES.has(ucommName) || ucommName === "swiftpm-testing");

    if (matchesRuleAByWitness || matchesRuleBByWitness) {
      const rules: [KillRuleId, ...KillRuleId[]] = matchesRuleAByWitness
        ? (matchesRuleBByWitness ? ["orphan_gt_10m", "helper_gt_16gb"] : ["orphan_gt_10m"])
        : ["helper_gt_16gb"];
      rawCandidates.set(row.pid, {
        row,
        rules,
        verifiedExe: witnessName,
        memoryHeldBytes,
        firedMetric,
        ageMs,
        owner: attributeProcessOwner(row, input.attributionContext),
      });
    } else if (looksLikeRuleAWithoutWitness || looksLikeRuleBWithoutWitness) {
      refusals.push({
        rule: looksLikeRuleBWithoutWitness ? "helper_gt_16gb" : "orphan_gt_10m",
        rootPid: row.pid,
        ucomm: row.ucomm,
        startedAt: row.startedAt,
        reason: "executable_unverified",
        blockedPid: row.pid,
        rssBytes: row.rssBytes,
        memoryHeldBytes,
        firedMetric,
        ageMs,
        owner: attributeProcessOwner(row, input.attributionContext),
      });
    }
  }

  // Merge overlapping candidate trees: if candidate B descends from candidate A, absorb B's rules into A.
  const absorbed: Set<number> = new Set();
  for (const [pid, cand] of rawCandidates) {
    const ancestors = computeAncestorPids(cand.row.ppid, rowsByPid);
    for (const ancPid of ancestors) {
      const parentCand = rawCandidates.get(ancPid);
      if (parentCand && ancPid !== pid) {
        for (const r of cand.rules) {
          if (!parentCand.rules.includes(r)) parentCand.rules.push(r);
        }
        absorbed.add(pid);
        break;
      }
    }
  }

  const plans: KillPlan[] = [];
  for (const [rootPid, cand] of rawCandidates) {
    if (absorbed.has(rootPid)) continue;
    const descPids = collectDescendantPids(rootPid, childrenByPpid);
    const treeRows: ProcessMemoryRow[] = [cand.row];
    for (const dPid of descPids) {
      const dRow = rowsByPid.get(dPid);
      if (dRow) treeRows.push(dRow);
    }

    // Whole-subtree never-kill barrier AND fail-closed executable witness check on EVERY target (root + every descendant).
    let blocked: { pid: number; reason: NeverKillReason } | null = null;
    let unverifiedPid: number | null = null;
    const targets: KillTargetPid[] = [];
    for (const treeRow of treeRows) {
      const verdict = classifyNeverKill(treeRow, protectedPids, currentUid);
      if (verdict.protected) {
        blocked = { pid: treeRow.pid, reason: verdict.reason };
        break;
      }
      const trimmedExecutablePath = treeRow.executablePath?.trim() ?? "";
      if (trimmedExecutablePath.length === 0) {
        if (unverifiedPid === null) unverifiedPid = treeRow.pid;
      } else {
        targets.push({
          pid: treeRow.pid,
          ppid: treeRow.ppid,
          uid: treeRow.uid,
          ucomm: treeRow.ucomm,
          startedAt: treeRow.startedAt,
          executablePath: trimmedExecutablePath,
        });
      }
    }
    if (blocked) {
      refusals.push({
        rule: cand.rules[0],
        rootPid,
        ucomm: cand.row.ucomm,
        startedAt: cand.row.startedAt,
        reason: "never_kill_in_subtree",
        blockedPid: blocked.pid,
        blockedReason: blocked.reason,
        rssBytes: cand.row.rssBytes,
        memoryHeldBytes: cand.memoryHeldBytes,
        firedMetric: cand.firedMetric,
        ageMs: cand.ageMs,
        owner: cand.owner,
      });
      continue;
    }
    if (unverifiedPid !== null) {
      refusals.push({
        rule: cand.rules[0],
        rootPid,
        ucomm: cand.row.ucomm,
        startedAt: cand.row.startedAt,
        reason: "executable_unverified",
        blockedPid: unverifiedPid,
        rssBytes: cand.row.rssBytes,
        memoryHeldBytes: cand.memoryHeldBytes,
        firedMetric: cand.firedMetric,
        ageMs: cand.ageMs,
        owner: cand.owner,
      });
      continue;
    }

    plans.push({
      rule: cand.rules[0],
      rules: cand.rules,
      rootPid,
      targetExecutable: cand.verifiedExe,
      rssBytes: cand.row.rssBytes,
      memoryHeldBytes: cand.memoryHeldBytes,
      firedMetric: cand.firedMetric,
      ageMs: cand.ageMs,
      owner: cand.owner,
      targets,
    });
  }

  plans.sort((a, b) => (b.memoryHeldBytes - a.memoryHeldBytes) || (a.rootPid - b.rootPid));
  refusals.sort((a, b) => a.rootPid - b.rootPid);
  return { plans, refusals, protectedPids };
}

/** Stable dedup key for a standing kill refusal so hourly sweeps do not spam identical refusal alerts. */
export function refusalAlertDedupKey(refusal: KillRefusalRecord): string {
  return [
    refusal.reason,
    String(refusal.rootPid),
    refusal.startedAt ?? "",
    refusal.rule,
    refusal.blockedPid !== undefined ? String(refusal.blockedPid) : "",
    refusal.blockedReason ?? "",
  ].join("|");
}

interface KillOutcomeSummary {
  readonly verdict: "killed" | "partly_killed" | "nothing_signaled";
  readonly alertKind: "kill" | "kill_refused";
  readonly countsText: string;
}

const OUTCOME_DISPLAY_ORDER: readonly SignalStepResult[] = [
  "signaled",
  "already_exited",
  "refused_identity_changed",
  "refused_unreadable",
  "refused_never_kill",
  "refused_foreign_uid",
  "eperm",
  "error",
];

function summarizeKillOutcomes(kill: KillExecutionRecord): KillOutcomeSummary {
  const targetedCount = 1 + kill.descendantPids.length;
  const signaledPids: Set<number> = new Set();
  const counts: Map<SignalStepResult, number> = new Map();
  let hasRefusal = false;
  let hasNonSignaledProblem = false;

  for (const outcome of kill.outcomes) {
    counts.set(outcome.result, (counts.get(outcome.result) ?? 0) + 1);
    if (outcome.result === "signaled") {
      signaledPids.add(outcome.pid);
    } else if (
      outcome.result === "refused_identity_changed"
      || outcome.result === "refused_unreadable"
      || outcome.result === "refused_never_kill"
      || outcome.result === "refused_foreign_uid"
    ) {
      hasRefusal = true;
      hasNonSignaledProblem = true;
    } else if (outcome.result === "eperm" || outcome.result === "error") {
      hasNonSignaledProblem = true;
    }
  }

  const parts: string[] = [`signaled=${String(signaledPids.size)}`];
  for (const resultKind of OUTCOME_DISPLAY_ORDER) {
    if (resultKind === "signaled") continue;
    const count = counts.get(resultKind) ?? 0;
    if (count > 0) parts.push(`${resultKind}=${String(count)}`);
  }
  const countsText = parts.join(", ");

  if (signaledPids.size === 0) {
    return {
      verdict: "nothing_signaled",
      alertKind: hasRefusal || hasNonSignaledProblem ? "kill_refused" : "kill",
      countsText,
    };
  }
  if (signaledPids.size < targetedCount || hasNonSignaledProblem) {
    return {
      verdict: "partly_killed",
      alertKind: "kill",
      countsText,
    };
  }
  return {
    verdict: "killed",
    alertKind: "kill",
    countsText,
  };
}

/** Build queue alerts for executed kill attempts (truthfully worded from outcomes) and EVERY refusal kind
 *  (never_kill_in_subtree, executable_unverified, disabled_by_env, plus signal-time refused_identity_changed).
 *  Standing plan-time refusals deduplicate via `previousRefusalAlerts` + `nowMs` (6h reminder interval).
 *  Routes to owning rig's CoS AND owning seat (when known & distinct), fallback human@kernel.
 *  Never echoes raw command-line arguments. */
export function planHostMemoryKillAlerts(input: {
  readonly host: string;
  readonly kills: readonly KillExecutionRecord[];
  readonly refusals: readonly KillRefusalRecord[];
  readonly chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult;
  readonly nowMs?: number;
  readonly previousRefusalAlerts?: Readonly<Record<string, number>> | undefined;
}): readonly PlannedKillAlert[] {
  const alerts: PlannedKillAlert[] = [];

  for (const kill of input.kills) {
    const routing = resolveOwnerAlertRecipients(kill.owner, input.chiefOfStaff);
    const ruleLabel = kill.rules.join("+");
    const metricLabel = kill.rule === "helper_gt_16gb"
      ? `fired_by=${kill.firedMetric} held=${formatGiB(kill.memoryHeldBytes)} rss=${formatGiB(kill.rssBytes)}`
      : `age=${kill.ageMs !== null ? `${String(Math.floor(kill.ageMs / 60_000))}m` : "unknown"} rss=${formatGiB(kill.rssBytes)} held=${formatGiB(kill.memoryHeldBytes)}(${kill.firedMetric})`;
    const outcomeSummary = summarizeKillOutcomes(kill);
    const outcomeLines = kill.outcomes.map((o) =>
      `  pid=${String(o.pid)} ${o.signal} -> ${o.result}${o.detail ? ` (${escapeSweepField(o.detail)})` : ""}`,
    );
    const safeExe = escapeSweepField(kill.targetExecutable);
    const safeHost = escapeSweepField(input.host);
    const summaryAction = outcomeSummary.verdict === "killed"
      ? `killed ${kill.targetExecutable} pid=${String(kill.rootPid)}`
      : outcomeSummary.verdict === "partly_killed"
        ? `partly killed ${kill.targetExecutable} pid=${String(kill.rootPid)}`
        : `nothing signaled for ${kill.targetExecutable} pid=${String(kill.rootPid)}`;
    const bodyHeadline = outcomeSummary.verdict === "killed"
      ? `Host memory watch killed pid=${String(kill.rootPid)} (${safeExe}) on ${safeHost} (${outcomeSummary.countsText}).`
      : outcomeSummary.verdict === "partly_killed"
        ? `Host memory watch partly killed pid=${String(kill.rootPid)} (${safeExe}) on ${safeHost} (${outcomeSummary.countsText}).`
        : `Host memory watch signaled 0 processes for pid=${String(kill.rootPid)} (${safeExe}) on ${safeHost} (${outcomeSummary.countsText}).`;
    alerts.push({
      kind: outcomeSummary.alertKind,
      recipients: routing.recipients,
      routingNote: routing.routingNote,
      summary: `host-memory-watch (${input.host}): ${summaryAction} (${outcomeSummary.countsText}; ${ruleLabel})`,
      body: [
        bodyHeadline,
        `Rule: ${ruleLabel} | ${metricLabel}`,
        `Descendants targeted: ${kill.descendantPids.length > 0 ? kill.descendantPids.join(", ") : "none"}`,
        `Owner: ${formatOwnerLabel(kill.owner)}`,
        "Signal outcomes:",
        ...outcomeLines,
        `Routing: ${escapeSweepField(routing.routingNote)}`,
      ].join("\n"),
    });
  }

  for (const refusal of input.refusals) {
    const dedupKey = refusalAlertDedupKey(refusal);
    const prevAt = input.previousRefusalAlerts?.[dedupKey];
    if (
      prevAt !== undefined
      && input.nowMs !== undefined
      && input.nowMs - prevAt < ALERT_REMINDER_INTERVAL_MS
    ) {
      continue;
    }
    const routing = resolveOwnerAlertRecipients(refusal.owner, input.chiefOfStaff);
    const safeUcomm = escapeSweepField(refusal.ucomm);
    const safeHost = escapeSweepField(input.host);
    let summary: string;
    let headline: string;
    let reasonLine: string;
    if (refusal.reason === "never_kill_in_subtree") {
      summary = `host-memory-watch (${input.host}): vetoed kill of pid=${String(refusal.rootPid)} (${refusal.blockedReason ?? "never_kill"})`;
      headline = `Host memory watch matched ${refusal.rule} on pid=${String(refusal.rootPid)} (${safeUcomm}) on ${safeHost}, but VETOED the kill.`;
      reasonLine = `Reason: ${refusal.reason} (protected pid=${String(refusal.blockedPid ?? "unknown")}, ${refusal.blockedReason ?? "never_kill"})`;
    } else if (refusal.reason === "executable_unverified") {
      const targetDetail = refusal.blockedPid !== undefined ? ` pid=${String(refusal.blockedPid)}` : "";
      summary = `host-memory-watch (${input.host}): refused kill of pid=${String(refusal.rootPid)} (executable_unverified${targetDetail})`;
      headline = `Host memory watch matched ${refusal.rule} on pid=${String(refusal.rootPid)} (${safeUcomm}) on ${safeHost}, but REFUSED because executable witness could not be verified.`;
      reasonLine = `Reason: ${refusal.reason} (unverified pid=${String(refusal.blockedPid ?? refusal.rootPid)})`;
    } else {
      summary = `host-memory-watch (${input.host}): kill disabled_by_env for pid=${String(refusal.rootPid)} (${refusal.rule})`;
      headline = `Host memory watch matched ${refusal.rule} on pid=${String(refusal.rootPid)} (${safeUcomm}) on ${safeHost}, but kill authority is disabled (${HOST_MEMORY_WATCH_KILL_ENV}=0).`;
      reasonLine = `Reason: ${refusal.reason}`;
    }
    alerts.push({
      kind: "kill_refused",
      dedupKey,
      recipients: routing.recipients,
      routingNote: routing.routingNote,
      summary,
      body: [
        headline,
        reasonLine,
        `Memory: rss=${formatGiB(refusal.rssBytes)} held=${formatGiB(refusal.memoryHeldBytes)}(${refusal.firedMetric})`,
        `Owner: ${formatOwnerLabel(refusal.owner)}`,
        `Routing: ${escapeSweepField(routing.routingNote)}`,
      ].join("\n"),
    });
  }

  return alerts;
}

function resolveOwnerAlertRecipients(
  owner: ProcessOwnerAttribution,
  chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult,
): { readonly recipients: readonly string[]; readonly routingNote: string } {
  const recipients: Set<string> = new Set();
  if (owner.seat) recipients.add(owner.seat);
  if (owner.rigId) {
    const cos = chiefOfStaff(owner.rigId);
    if (cos.ok) {
      recipients.add(cos.session);
      return {
        recipients: [...recipients],
        routingNote: `${owner.rigName ?? owner.rigId} -> ${cos.session} (${cos.basis})${owner.seat ? ` + seat ${owner.seat}` : ""}`,
      };
    }
    recipients.add(HOST_MEMORY_WATCH_HUMAN);
    return {
      recipients: [...recipients],
      routingNote: `${owner.rigName ?? owner.rigId} -> ${HOST_MEMORY_WATCH_HUMAN} (${cos.reason})${owner.seat ? ` + seat ${owner.seat}` : ""}`,
    };
  }
  return {
    recipients: [HOST_MEMORY_WATCH_HUMAN],
    routingNote: `Sent to ${HOST_MEMORY_WATCH_HUMAN}: process owner unowned (${owner.basis})`,
  };
}

function formatOwnerLabel(owner: ProcessOwnerAttribution): string {
  if (owner.seat) return `${escapeSweepField(owner.seat)} (${owner.basis})`;
  if (owner.rigName) return `rig:${escapeSweepField(owner.rigName)} (${owner.basis})`;
  return "unowned";
}

function buildChildrenMap(rows: readonly ProcessMemoryRow[]): Map<number, number[]> {
  return buildChildrenMapFromValues(rows);
}

function buildChildrenMapFromValues(
  rows: Iterable<Pick<ProcessMemoryRow, "pid" | "ppid">>,
): Map<number, number[]> {
  const map: Map<number, number[]> = new Map();
  for (const row of rows) {
    let list = map.get(row.ppid);
    if (!list) {
      list = [];
      map.set(row.ppid, list);
    }
    list.push(row.pid);
  }
  return map;
}
