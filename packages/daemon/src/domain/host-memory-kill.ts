// workspaces-goc1 U2 (lane=irreversible): Pure domain kill authority for the host memory/swap watch.
// Enforces Jim's two narrow kill rules, the never-kill barrier on BOTH root and every descendant (whole-subtree veto),
// verified OS executable witness requirement, PID + descendant-tree-only targeting (never PGID), and always-on kill alerts.
// Pure domain core: zero OS, filesystem, child_process, or database imports.
import {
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
  const ancestors = new Set<number>();
  let curPid = startPid;
  while (curPid > 0 && !ancestors.has(curPid)) {
    ancestors.add(curPid);
    const row = rowsByPid.get(curPid);
    if (!row || row.ppid <= 0) break;
    curPid = row.ppid;
  }
  return ancestors;
}

/** Cycle-guarded BFS collecting all descendant PIDs of `rootPid` (excluding `rootPid` itself). */
export function collectDescendantPids(
  rootPid: number,
  childrenByPpid: ReadonlyMap<number, readonly number[]>,
): number[] {
  const descendants: number[] = [];
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const kids = childrenByPpid.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (kid <= 1 || visited.has(kid)) continue;
      visited.add(kid);
      descendants.push(kid);
      queue.push(kid);
    }
  }
  return descendants;
}

/** Build the protected PID set: daemonPid + all its ancestors + all live seat pane PIDs + their ancestors. */
export function buildProtectedPidSet(
  daemonPid: number,
  liveSeatPanePids: readonly number[],
  rowsByPid: ReadonlyMap<number, Pick<ProcessMemoryRow, "pid" | "ppid">>,
): Set<number> {
  const protectedPids = computeAncestorPids(daemonPid, rowsByPid);
  for (const panePid of liveSeatPanePids) {
    if (panePid <= 1) continue;
    for (const anc of computeAncestorPids(panePid, rowsByPid)) {
      protectedPids.add(anc);
    }
  }
  return protectedPids;
}

/** Check whether a process hits ANY never-kill rule.
 *  IMPORTANT: Checks executable basenames (not substring "Xcode.app"), so macOS toolchain test helpers at
 *  `/Applications/Xcode.app/Contents/Developer/Toolchains/.../swiftpm-testing-helper` remain eligible for rules (a)/(b),
 *  while `Xcode`, `SWBBuildService`, `XCBBuildService`, simulators, `omlx-server`, agents, and daemon are strictly protected. */
export function classifyNeverKill(
  row: { readonly pid: number; readonly uid: number; readonly ucomm: string; readonly executablePath?: string | null },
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

  const candidateNames = new Set<string>();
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
  if (currentUid === null) return [];
  const childrenByPpid = buildChildrenMap(rows);
  const pids = new Set<number>();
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
  const rowsByPid = new Map<number, ProcessMemoryRow>();
  for (const row of input.rows) rowsByPid.set(row.pid, row);
  const protectedPids = buildProtectedPidSet(input.daemonPid, input.liveSeatPanePids, rowsByPid);

  if (!input.processTableOk || input.currentUid === null || !Number.isSafeInteger(input.daemonPid) || input.daemonPid <= 1) {
    return { plans: [], refusals: [], protectedPids };
  }

  const currentUid = input.currentUid;
  const childrenByPpid = buildChildrenMap(input.rows);
  const refusals: KillRefusalRecord[] = [];

  interface RawCandidate {
    readonly row: ProcessMemoryRow;
    readonly rules: KillRuleId[];
    readonly verifiedExe: string;
    readonly memoryHeldBytes: number;
    readonly firedMetric: MemoryHeldMetric;
    readonly ageMs: number | null;
    readonly owner: ProcessOwnerAttribution;
  }

  const rawCandidates = new Map<number, RawCandidate>();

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
      const rules: KillRuleId[] = [];
      if (matchesRuleAByWitness) rules.push("orphan_gt_10m");
      if (matchesRuleBByWitness) rules.push("helper_gt_16gb");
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
        reason: "executable_unverified",
        rssBytes: row.rssBytes,
        memoryHeldBytes,
        firedMetric,
        ageMs,
        owner: attributeProcessOwner(row, input.attributionContext),
      });
    }
  }

  // Merge overlapping candidate trees: if candidate B descends from candidate A, absorb B's rules into A.
  const absorbed = new Set<number>();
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

    // Whole-subtree never-kill barrier: if root OR ANY descendant is protected, veto the entire candidate.
    let blocked: { pid: number; reason: NeverKillReason } | null = null;
    for (const treeRow of treeRows) {
      const verdict = classifyNeverKill(treeRow, protectedPids, currentUid);
      if (verdict.protected) {
        blocked = { pid: treeRow.pid, reason: verdict.reason };
        break;
      }
    }
    if (blocked) {
      refusals.push({
        rule: cand.rules[0]!,
        rootPid,
        ucomm: cand.row.ucomm,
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

    const targets: KillTargetPid[] = treeRows.map((r) => ({
      pid: r.pid,
      ppid: r.ppid,
      uid: r.uid,
      ucomm: r.ucomm,
      startedAt: r.startedAt,
      executablePath: r.executablePath ?? null,
    }));
    plans.push({
      rule: cand.rules[0]!,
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

/** Build always-on queue alerts for executed kills and never-kill subtree vetoes.
 *  Routes to owning rig's CoS AND owning seat (when known & distinct), fallback human@kernel.
 *  Never echoes raw command-line arguments. */
export function planHostMemoryKillAlerts(input: {
  readonly host: string;
  readonly kills: readonly KillExecutionRecord[];
  readonly refusals: readonly KillRefusalRecord[];
  readonly chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult;
}): readonly PlannedKillAlert[] {
  const alerts: PlannedKillAlert[] = [];

  for (const kill of input.kills) {
    const routing = resolveOwnerAlertRecipients(kill.owner, input.chiefOfStaff);
    const ruleLabel = kill.rules.join("+");
    const metricLabel = kill.rule === "helper_gt_16gb"
      ? `fired_by=${kill.firedMetric} held=${formatGiB(kill.memoryHeldBytes)} rss=${formatGiB(kill.rssBytes)}`
      : `age=${kill.ageMs !== null ? `${Math.floor(kill.ageMs / 60_000)}m` : "unknown"} rss=${formatGiB(kill.rssBytes)} held=${formatGiB(kill.memoryHeldBytes)}(${kill.firedMetric})`;
    const outcomeLines = kill.outcomes.map((o) =>
      `  pid=${o.pid} ${o.signal} -> ${o.result}${o.detail ? ` (${escapeSweepField(o.detail)})` : ""}`,
    );
    alerts.push({
      kind: "kill",
      recipients: routing.recipients,
      routingNote: routing.routingNote,
      summary: `host-memory-watch (${input.host}): killed ${kill.targetExecutable} pid=${kill.rootPid} (${ruleLabel})`,
      body: [
        `Host memory watch killed pid=${kill.rootPid} (${escapeSweepField(kill.targetExecutable)}) on ${escapeSweepField(input.host)}.`,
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
    if (refusal.reason !== "never_kill_in_subtree") continue;
    const routing = resolveOwnerAlertRecipients(refusal.owner, input.chiefOfStaff);
    alerts.push({
      kind: "kill_refused",
      recipients: routing.recipients,
      routingNote: routing.routingNote,
      summary: `host-memory-watch (${input.host}): vetoed kill of pid=${refusal.rootPid} (${refusal.blockedReason ?? "never_kill"})`,
      body: [
        `Host memory watch matched ${refusal.rule} on pid=${refusal.rootPid} (${escapeSweepField(refusal.ucomm)}) on ${escapeSweepField(input.host)}, but VETOED the kill.`,
        `Reason: ${refusal.reason} (protected pid=${refusal.blockedPid ?? "unknown"}, ${refusal.blockedReason ?? "never_kill"})`,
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
  const recipients = new Set<string>();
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
  const map = new Map<number, number[]>();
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
