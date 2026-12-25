import { findQueueRecovery, recoveryId, recoveryTag } from "./queue-recovery.js";
import { classifyDestinationNodeViaDirectory, isPriorNodeDestination, type DestinationNodeStatus } from "./queue-destination-node.js";
import { orderInTurns } from "./order-in-turns.js";
import { queueWaitNotice } from "./queue-wait-backoff.js";
import { BOOKKEEPING_ACTORS, actionableSince } from "./queue-waiting.js";
import { resolvePickupThresholdMinutes } from "./queue-pickup.js";
// S02 (OPR.0.5.5.2) — STANDING STUCK SWEEP. `queue overdue` and `queue undelivered` are the
// two halves of "is anything silently stuck" — and they were verbs someone had to remember to
// run. This module makes the sweep a standing daemon loop's body: both halves swept on a
// config-keyed cadence, findings routed as durable rows to the owning seats, quiet sweeps
// cheap (one observable heartbeat, never a row), failures loud (named on the status surface).
//
// The verbs themselves are UNCHANGED — findOverdue/findUndelivered become this loop's
// library. Selection is by DESTINATION + obligation shape across ALL states, never by tag
// (the 0.5.3 custody-sweep lesson: tag sweeps miss founding rows; terminal states are read,
// not skipped). Sweep-finding rows self-exclude by their own stamp tag — exclusion, not
// selection.
//
// S01 seam (spec Amendment A1, cross-cited in both specs): the undelivered half SKIPS rows
// carrying a LIVE S01 wake-retry ladder — S01 records its ladder on the row's transitions
// exactly so this filter is derivable — and remains the net for what S01 excludes: the
// laddered-then-exhausted handback (exactly one finding, never double-reported) and
// created-with-destination obligations (S01's baton filter excludes them; the unclaimed
// net below sweeps them). S01 imports the marker vocabulary from HERE so the two slices
// share one contract instead of two guesses. S03 owns park/wake honesty: state=blocked rows
// legitimately wait and are never findings.

import type { QueueTransitions } from "../queue-transition-log.js";
import type { QueueItems, SweepPageRequest, SweepSelection } from "../queue-items.js";
import { deriveCrossHostSuccessorId, matchesRecordedHandoffTarget, overdueDeadlineMs, type QueueItem, type QueueRepository } from "../queue-repository.js";
import { stalledPickupFinding } from "./queue-pickup.js";
import { requireLoopYield, type LoopYield } from "../loop-yield.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "../user-settings/ports.js";
import { loadHostRegistry } from "../hosts/ports.js";
import type { CredentialFileReader } from "../credential-file.js";
import { isUnreadableRowError } from "../unreadable-row.js";
import { namedRows } from "../named-rows.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { SeatDirectory } from "../seat-messaging/pump-ports.js";
import { storedInstantMs, storedTimeOf, type Clock } from "../time-values.js";

export const STUCK_SWEEP_INTERVAL_KEY = "queue.stuck_sweep_interval_seconds";
export const DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS = 300;
export const STUCK_SWEEP_UNCLAIMED_AGE_KEY = "queue.stuck_sweep_unclaimed_age_minutes";
export const DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES = 60;
export const STUCK_SWEEP_CUSTODY_WINDOW_HOURS = 24;
/** Rows one scan of the pass looks at in one turn of the daemon. */
export const STUCK_SWEEP_PAGE_ROWS = 200;

/** Stamp tag on every routed finding row: the sweep's self-exclusion mark. */
export const STUCK_SWEEP_FINDING_TAG = "stuck-sweep-finding";

/** Tag stamped on findings for orphaned prior-seat qitems (removed/replaced destination node). */
export const STUCK_SWEEP_PRIOR_SEAT_TAG = "prior-seat";

/** Durable non-replacement sink used when an orphaned prior-node row has neither an orchestrator nor a distinct sender.
 *  Accepted unconditionally by topologyValidateRig (isHumanSeatSessionRef), resolves to noLocalNode (never stamps a live
 *  node or credits rig parked / rig remove), and is always written with nudge: false so no one is woken. */
export const STUCK_SWEEP_ORPHAN_SINK = "human@kernel";

import { LADDER_ATTEMPT_PREFIX, LADDER_EXHAUSTED_PREFIX, LADDER_RUNG_PREFIX } from "./queue-ladder-notes.js";
export { LADDER_ATTEMPT_PREFIX, LADDER_EXHAUSTED_PREFIX, LADDER_RUNG_PREFIX } from "./queue-ladder-notes.js";

export type StuckFindingKind =
  | "unconsumed-wait"
  | "overdue-claim"
  | "stalled-after-claim"
  | "undelivered-wake"
  | "unclaimed-obligation"
  | "dangling-closure";

const STUCK_FINDING_KINDS: ReadonlySet<string> = new Set<StuckFindingKind>(["unconsumed-wait", "overdue-claim", "stalled-after-claim", "undelivered-wake", "unclaimed-obligation", "dangling-closure"]);
const isStuckFindingKind = (kind: string | undefined): kind is StuckFindingKind => kind !== undefined && STUCK_FINDING_KINDS.has(kind);

/** Idempotency key: one open finding row per (stuck row, finding kind). */
export function findingDedupTag(kind: StuckFindingKind, qitemId: QitemId): string {
  return `stuck-sweep:${kind}:${qitemId}`;
}

export interface StuckSweepStatusSnapshot {
  lastSweepAt: string | null;
  lastOutcome: "clean" | "findings" | "failed" | null;
  lastError: string | null;
  consecutiveFailures: number;
  findingsRouted: number;
}

export interface StuckSweepStatus {
  record(outcome: "clean" | "findings" | "failed", detail?: { error?: string; findings?: number }): void;
  snapshot(): StuckSweepStatusSnapshot;
}

/** The loop's observable heartbeat — surfaced on /healthz so a quiet sweep is cheap but
 *  never invisible, and a failing sweep is loud without needing a row. */
export function createStuckSweepStatus(clock: Clock): StuckSweepStatus {
  const state: StuckSweepStatusSnapshot = {
    lastSweepAt: null,
    lastOutcome: null,
    lastError: null,
    consecutiveFailures: 0,
    findingsRouted: 0,
  };
  return {
    record(outcome, detail) {
      state.lastSweepAt = clock.now();
      state.lastOutcome = outcome;
      state.lastError = outcome === "failed" ? (detail?.error ?? "unknown error") : null;
      state.consecutiveFailures = outcome === "failed" ? state.consecutiveFailures + 1 : 0;
      if (detail?.findings) state.findingsRouted += detail.findings;
    },
    snapshot() {
      return { ...state };
    },
  };
}

/** Cadence, fresh-read with fail-open defaults (the queue-pickup precedent: a config flip
 *  applies to the next tick, and a settings error never silences the sweep). */
export function resolveStuckSweepIntervalSeconds(settings: SettingsReader): number {
  try {
    const v = settings.resolveOne(STUCK_SWEEP_INTERVAL_KEY).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS;
  } catch {
    return DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS;
  }
}

export function resolveStuckSweepUnclaimedAgeMinutes(settings: SettingsReader): number {
  try {
    const v = settings.resolveOne(STUCK_SWEEP_UNCLAIMED_AGE_KEY).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES;
  } catch {
    return DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES;
  }
}

export interface StuckSweepDeps {
  queueRepo: QueueRepository;
  status?: StuckSweepStatus;
  /** Route resolution for obligations nobody holds: the destination seat's orchestrator
   *  (delegates_to parentage). null = no orchestrator known → the finding stays with the
   *  destination (the row is durable there even if the seat is dead — S01 is the wake
   *  layer). Injectable for tests; default derives from topology. */
  resolveOrchestrator?: (session: string) => string | null;
  unclaimedAgeMinutes?: number;
  /** The daemon's settings (the unclaimed age and the pickup threshold); DEFAULT_SETTINGS when absent (workspaces-6ul). */
  settings?: SettingsReader;
  custodyWindowHours?: number;
  clock: Clock;
  log?: (line: string) => void;
  /** Is this host id (or observed self-id) present in the operator's hosts registry?
   *  One of TWO conjunct conditions for the proof-at-write disposition — the other is
   *  that the successor id recomputes through `deriveCrossHostSuccessorId` from the
   *  row's own fields, because the cross-host close (routes/queue.ts) creates the
   *  successor on that host FIRST and records the derived `<id>@<host>` only after that
   *  create succeeded, while the generic update path can store any string. Registry
   *  membership alone never suppresses. Injectable for tests; default reads the local
   *  hosts.yaml once per sweep pass, and an unavailable registry degrades honestly to
   *  verification-required (more indeterminate findings, never a false verdict). */
  isRegisteredHost?: (hostId: string) => boolean;
  /** workspaces-o9o.151: reads hosts.yaml under the credential rule (bearer files too, before workspaces-06u5) (required: wired in startup.ts). */
  credentialFiles: CredentialFileReader;
  /** The daemon's turn between two rows: a pass reads every claimed, unclaimed and recently closed row, and nothing else runs until it
   *  yields (workspaces-bh7w0: 7.6 s on one host). */
  loopYield: LoopYield;
  /** Optional SeatDirectory override for classifying prior-node rows (defaults to queueRepo.classifyDestinationTarget). */
  seatDirectory?: SeatDirectory;
  /** Where hosts.yaml is: the host's answer, named by the composition root (hostRegistryPath). */
  hostRegistryPath: () => string;
}

export interface StuckSweepFindingAction {
  kind: StuckFindingKind;
  qitemId: QitemId;
  findingQitemId: QitemId;
  action: "created" | "refreshed" | "closed" | "close-failed" | "unreadable";
}

export interface StuckSweepResult {
  outcome: "clean" | "findings" | "failed";
  findings: StuckSweepFindingAction[];
  error?: string;
}

export { resolveSessionNodeId } from "../queue-owner.js";

/** The latest ladder marker is authoritative: a retry after exhaustion makes the
 *  ladder live again. Unrelated transitions do not change the latest marker. */
/** Durable custody-verification disposition: a transition note on the CLOSED source row,
 *  written by whoever performed the registered-host read (never by this detector),
 *  `custody-verified: <exact-target> <free-form how/where>`. Prefix-anchored parse; the
 *  target is the first whitespace-delimited token after the prefix, matched exactly.
 *  Read from the ACTIVE table AND the retention archive: the daily archiver MOVES every
 *  transition of an aged terminal qitem into `queue_transitions_archive` (the exact class
 *  custody rows belong to) while the row itself keeps participating in this sweep, so an
 *  active-only read would forget the disposition after the retention window and re-mint
 *  the very finding the verifier already answered. The archive is never deleted, so the
 *  union is the complete audit history. */
export const CUSTODY_VERIFIED_PREFIX = "custody-verified:";

type QueueTransitionReads = Omit<QueueTransitions, "append">;

function custodyVerifiedTargets(transitions: QueueTransitionReads, qitemId: QitemId): Set<string> {
  const notes = transitions.custodyVerificationNotesOf(qitemId, CUSTODY_VERIFIED_PREFIX);
  const verified: Set<string> = new Set();
  for (const note of notes) {
    if (!note) continue;
    const token = note.slice(CUSTODY_VERIFIED_PREFIX.length).trim().split(/\s+/)[0];
    if (token) {
      verified.add(token);
      for (const t of token.split(",")) {
        if (t.trim()) verified.add(t.trim());
      }
    }
  }
  return verified;
}

/** Default registry view for the proof-at-write arm: the operator's hosts.yaml, read
 *  lazily once per sweep pass. Registry unavailable → NO host is registered → every
 *  host-qualified target stays verification-required (honest degradation, logged once). */
function defaultIsRegisteredHost(log: (line: string) => void, credentialFiles: CredentialFileReader, hostRegistryPath: () => string): (hostId: string) => boolean {
  let known: Set<string> | null | undefined;
  return (hostId: string) => {
    if (known === undefined) {
      const loaded = loadHostRegistry(credentialFiles, hostRegistryPath());
      if (loaded.ok) {
        known = new Set<string>();
        for (const host of loaded.registry.hosts) {
          known.add(host.id);
          if (host.hostId) known.add(host.hostId);
        }
      } else {
        known = null;
        log(`[stuck-sweep] host registry unavailable — host-qualified custody targets stay verification-required (${loaded.error})`);
      }
    }
    return known?.has(hostId) ?? false;
  };
}

function hasSeatTargetSuccessor(items: Pick<QueueItems, "hasSweepSeatSuccessor">, sourceQitemId: QitemId, target: string): boolean {
  try {
    return items.hasSweepSeatSuccessor(sourceQitemId, target);
  } catch {
    return false;
  }
}

/** Name unreadable candidate lineage; an unreadable successor is not proof of a match. */
function unreadableSeatTargetSuccessors(items: Pick<QueueItems, "unreadableSweepSeatSuccessors">, sourceQitemId: QitemId, target: string): string[] {
  try {
    return items.unreadableSweepSeatSuccessors(sourceQitemId, target);
  } catch {
    return [];
  }
}

function hasLiveLadder(transitions: QueueTransitionReads, qitemId: QitemId): boolean {
  const notes = transitions.sweepLadderNotesOf(qitemId);
  for (const note of notes) {
    if (!note) continue;
    if (note.startsWith(LADDER_EXHAUSTED_PREFIX)) return false;
    if (note.startsWith(LADDER_ATTEMPT_PREFIX) || note.startsWith(LADDER_RUNG_PREFIX)) return true;
  }
  return false;
}

function minutesSince(iso: string | null | undefined, now: Date): number {
  if (!iso) return 0;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 0;
  return Math.max(0, Math.round((now.getTime() - then) / 60_000));
}

function lastTransitionLine(transitions: QueueTransitionReads, qitemId: QitemId): string {
  const row = transitions.sweepLastTransitionOf(qitemId, BOOKKEEPING_ACTORS);
  return row ? `${row.note ?? "(no note)"} at ${row.at.text}` : "(no transitions)";
}

type Judge = (qitemId: QitemId, at: Date) => Omit<Candidate, "kind"> | null;

interface Candidate {
  kind: StuckFindingKind;
  row: QueueItem;
  route: string;
  ageMinutes: number;
  /** Per-kind evidence watermark, as the moment (ms) it names; null when no evidence time can be read. A closed finding suppresses
   *  only evidence at or below its close; newer evidence earns one new finding (workspaces-8vpk S13: compared as Instants). */
  evidenceMs: number | null;
  why: string;
  verificationTargets?: string[];
  priorSeat?: boolean;
  suppressWake?: boolean;
}

function isFindingRow(item: QueueItem): boolean {
  return (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG);
}

/** The latest moment (ms) among stored times, each read through the mint; null when none can be read (workspaces-8vpk S13). */
function latestStoredMs(...values: (string | null | undefined)[]): number | null {
  let latest: number | null = null;
  for (const text of values) {
    const time = storedInstantMs(text);
    if (time !== null && (latest === null || time > latest)) latest = time;
  }
  return latest;
}

/** Evidence after a closed finding's stored close time; either side unreadable is not newer (workspaces-8vpk S13). */
function evidenceIsNewer(evidenceMs: number | null, closedAt: string): boolean {
  const closed = storedInstantMs(closedAt);
  return evidenceMs !== null && closed !== null && evidenceMs > closed;
}

/** Whether a row read again still carries the obligation it was found stuck with: the same state, holder, claim, closure and wake. */
function holdsSameObligation(found: QueueItem, current: QueueItem): boolean {
  return found.state === current.state && found.destinationSession === current.destinationSession && found.claimedAt === current.claimedAt
    && found.closureTarget === current.closureTarget && found.lastNudgeWireResult === current.lastNudgeWireResult;
}

export function verificationCommand(target: string): string {
  if (target.startsWith("qitem-")) {
    const successorId = target.split("@", 1)[0] ?? target;
    return `OPENRIG_URL=<registered-host> rig queue show ${successorId}`;
  }
  if (target === "(unspecified)") {
    return "OPENRIG_URL=<registered-host> rig queue list";
  }
  return `OPENRIG_URL=<registered-host> rig queue list --destination ${target}`;
}

function evidenceBody(transitions: QueueTransitionReads, c: Candidate): string {
  if (c.verificationTargets?.length) {
    const checks = c.verificationTargets
      .map((target) => `- ${target}\n  ${verificationCommand(target)}`)
      .join("\n");
    return (
      `STUCK SWEEP FINDING (successor-verification-required)\n` +
      `row: ${c.row.qitemId}\n` +
      `destination: ${c.row.destinationSession} (source ${c.row.sourceSession}, state ${c.row.state})\n` +
      `age: ${String(c.ageMinutes)} min\n` +
      `last transition: ${lastTransitionLine(transitions, c.row.qitemId)}\n` +
      `why: ${c.why}\n` +
      `verification targets (indeterminate until checked on the registered host):\n${checks}\n` +
      `After a registered-host read confirms a target, record it durably on the closed row so the sweep stops asking:\n` +
      `  rig queue update ${c.row.qitemId} --note "custody-verified: <target> <how verified>"\n` +
      `Do not rewrite historical custody from this local observation; record the verification result separately.`
    );
  }
  return (
    `STUCK SWEEP FINDING (${c.kind})\n` +
    `row: ${c.row.qitemId}\n` +
    `destination: ${c.row.destinationSession} (source ${c.row.sourceSession}, state ${c.row.state})\n` +
    `age: ${String(c.ageMinutes)} min\n` +
    `last transition: ${lastTransitionLine(transitions, c.row.qitemId)}\n` +
    `why: ${c.why}\n` +
    `Resolve the underlying row; the sweep closes this finding itself once the row is no longer stuck.`
  );
}

/**
 * One sweep pass. Instance-wide (no rig scope — the loop is the net for every rig the
 * daemon carries). Never throws: a sweep that cannot run reports outcome=failed loudly
 * on the status surface and the log, because a silent skip is exactly the class this
 * slice exists to kill.
 */
export async function runStuckSweep(deps: StuckSweepDeps): Promise<StuckSweepResult> {
  const log = deps.log ?? ((line: string) => { console.error(line); });
  const status = deps.status;
  const settings = deps.settings ?? DEFAULT_SETTINGS;
  try {
    const loopYield = requireLoopYield(deps.loopYield, "runStuckSweep");
    const watchdogJobs = deps.queueRepo.requireWatchdogJobs();
    const now = new Date(deps.clock.now());
    const ageMinutes = deps.unclaimedAgeMinutes ?? resolveStuckSweepUnclaimedAgeMinutes(settings);
    const resolveOrch =
      deps.resolveOrchestrator ?? ((session: string) => deps.queueRepo.waitingRecoveryOwner.resolve(session));
    const isRegisteredHost = deps.isRegisteredHost ?? defaultIsRegisteredHost(log, deps.credentialFiles, deps.hostRegistryPath);
    const items = deps.queueRepo.itemReads;
    const logged: Set<string> = new Set();
    const logOnce = (line: string): void => {
      if (logged.has(line)) return;
      logged.add(line);
      log(line);
    };

    // OF-117: a row whose saved JSON columns are damaged is named and left out of THIS sweep (its tags, chain and questions
    // are what the routing and the finding rest on); it does not end the sweep for the rows beside it.
    // An unreadable row is also remembered: a row the sweep could not read is not a row that stopped being stuck, so its open
    // finding is left open below instead of being closed as "no longer detected".
    const unreadableIds: Set<string> = new Set();
    const nameUnreadable = (qitemId: QitemId, columns: readonly string[]): void => {
      // A row is read again before a finding on it is filed or closed: it is named once in a pass.
      if (unreadableIds.has(qitemId)) return;
      unreadableIds.add(qitemId);
      log(`[stuck-sweep] ${qitemId} skipped: its saved ${columns.join(", ")} is not readable JSON (repair or remove the row)`);
    };
    // Asked of the one destination resolver, so a real pane or a registered human of that name keeps its own class.
    const isLocalHumanInbox = (destination: string): boolean => deps.queueRepo.classifyDestinationOf(destination).class === "local-human-inbox";
    // The same for every loop below that reads a row by id (claimed, unclaimed, wait-notice, custody) and for the lookups that
    // read a related row: a damaged row is named and skipped (null), never a failed tick for every other row.
    const readRow = (qitemId: QitemId, at: Date) => {
      try {
        return deps.queueRepo.getById(qitemId, at);
      } catch (err) {
        if (!isUnreadableRowError(err)) throw err;
        nameUnreadable(qitemId, err.columns);
        return null;
      }
    };
    const rowExists = (qitemId: QitemId): boolean => {
      try {
        return deps.queueRepo.getById(qitemId) !== null;
      } catch (err) {
        if (!isUnreadableRowError(err)) throw err;
        nameUnreadable(qitemId, err.columns);
        return true;
      }
    };

    // Is this row stuck in this way at this moment? Each kind has one judge, and it reads everything the answer rests on: the row and its
    // saved conditions, its history, its owner, its wake, its successors. The pass asks it when it finds the row, again in the same turn of the
    // loop as the write that files a finding, and again before it closes one: other work runs between those moments (workspaces-bh7w0).
    const stuckRow = (selection: SweepSelection, qitemId: QitemId, at: Date): QueueItem | null => {
      if (!deps.queueRepo.itemReads.isSweepCandidate(selection, qitemId)) return null;
      const row = readRow(qitemId, at);
      return row === null || isFindingRow(row) ? null : row;
    };

    // Half 1 — claimed-never-closed. The claimant holds the obligation; the finding routes to them.
    const judgeOverdue: Judge = (qitemId, at) => {
      const row = stuckRow("overdue", qitemId, at);
      if (row === null || overdueDeadlineMs(row.closureRequiredAt, at.getTime()) === null) return null;
      return {
        row,
        route: row.destinationSession,
        ageMinutes: minutesSince(row.closureRequiredAt ?? row.claimedAt, at),
        evidenceMs: latestStoredMs(deps.queueRepo.transitionLog.lastMeaningfulOf(row.qitemId)?.at.text, row.closureRequiredAt, row.claimedAt),
        why: "claimed and past closure_required_at with no closure",
      };
    };

    // S04 seam — a claimed row with no later motion past the pickup threshold. The
    // pickup module remains the ONE derivation rule; this judge only asks it and routes.
    const judgeStalled: Judge = (qitemId, at) => {
      const row = stuckRow("claimed", qitemId, at);
      const stalled = row && stalledPickupFinding(row);
      if (!stalled) return null;
      // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
      // it is the first honest row-scoped writer, and wiring reopens only in that slice.
      return {
        row,
        route: resolveOrch(stalled.target) ?? stalled.target,
        ageMinutes: stalled.ageMinutes ?? minutesSince(row.claimedAt, at),
        evidenceMs: stalled.anchorMs,
        why: stalled.evidence,
      };
    };

    // The timer delivered one transition-specific notice (or recorded a failed
    // attempt). This existing sweep owns its bounded recovery, not another full
    // packet or a parked-owner replay. A real owner response ends the occurrence.
    const judgeWait: Judge = (qitemId, at) => {
      const row = readRow(qitemId, at);
      const ref = row?.state === "blocked" ? deps.queueRepo.getParkWakeStatus(row.qitemId)?.ref : null;
      if (!row || !ref || deps.queueRepo.wakeReads.newestArmedQitemForRef(ref) !== row.qitemId) return null;
      const job = watchdogJobs.getById(ref);
      const notice = job?.state === "active" && job.policy === "periodic-reminder" ? queueWaitNotice(job.specYaml) : null;
      if (!notice || at.getTime() - Date.parse(notice.at) <= resolvePickupThresholdMinutes(settings) * 60_000) return null;
      const response = deps.queueRepo.transitionLog.lastMeaningfulOf(row.qitemId);
      // workspaces-hxz2 S22: the response is a stored transition time, read through the mint. A response the mint cannot read is never
      // "after" the notice, so it does not consume it; the finding still surfaces.
      const responseMs = response ? storedInstantMs(response.at.text) : null;
      if (responseMs !== null && responseMs > Date.parse(notice.at)) return null;
      const ownerActivity = deps.queueRepo.ownerActivity(row.destinationSession);
      if (ownerActivity?.activity === "working" && !ownerActivity.needsInput.count && notice.deliveryStatus === "ok") return null;
      return { row, route: resolveOrch(row.destinationSession) ?? row.sourceSession,
        ageMinutes: minutesSince(notice.at, at), evidenceMs: Number.isNaN(Date.parse(notice.at)) ? null : Date.parse(notice.at),
        why: `wait notice delivery=${notice.deliveryStatus}; no later owner response; activity=${ownerActivity?.activity ?? "unknown"}; ${row.blockedOn === null ? "no exact blocker is recorded" : `inspect exact blocker ${row.blockedOn}`}` };
    };

    // Half 2 — sender-believed-delivered-never-woken. Nobody holds it (the wake failed),
    // so it routes to the destination's orchestrator when one is derivable. Rows with a
    // live S01 ladder are S01's territory; an exhausted ladder is the handback and lands
    // here exactly once (the dedup tag keeps it to one finding).
    const judgeUndelivered: Judge = (qitemId, at) => {
      const row = stuckRow("undelivered", qitemId, at);
      if (row === null || !deps.queueRepo.isUndelivered(row)) return null;
      if (hasLiveLadder(deps.queueRepo.transitionLog, row.qitemId)) return null;
      // Jim's inbox is a held destination: an older row still carrying the pre-inbox "unroutable:" literal
      // is not undelivered, and a recovery item routed back to the same inbox is only noise.
      if (isLocalHumanInbox(row.destinationSession)) return null;
      return {
        row,
        route: resolveOrch(row.destinationSession) ?? row.destinationSession,
        ageMinutes: minutesSince(row.tsCreated, at),
        evidenceMs: latestStoredMs(row.tsUpdated, row.lastNudgeAttempt),
        why: `wake failed (${row.lastNudgeResult ?? "failed"}) and nothing retried it`,
      };
    };

    // The A1 net — created-with-destination rows carrying real obligations, unclaimed past
    // the config-keyed age. Parks (state=blocked) legitimately wait and never appear here;
    // failed-nudge rows already surfaced in half 2; laddered rows are S01's.
    // The SQL selects by state only and makes no time decision: the grace is the domain's, read from the Instants below. A time filter
    // in SQL would read the stored text by SQLite's rules, which accept spellings the mint rejects, so a row whose grace start mints to
    // null could be dropped before the null branch surfaces it (workspaces-j4r2: DDD Q001, then verify-qa F001).
    const judgeUnclaimed: Judge = (qitemId, at) => {
      const row = stuckRow("unclaimed", qitemId, at);
      if (row === null) return null;
      const cutoff = new Date(at.getTime() - ageMinutes * 60_000).toISOString();
      // A creation inside its grace is never a finding, whatever its grace start says (the clock may have moved back between creation
      // and a hand-back). Only a creation the mint reads goes this way; one it cannot read goes on to the decision below
      // (workspaces-j4r2: verify-qa F002, CoS ruling).
      const createdAt = storedTimeOf(row.tsCreated).at;
      if (createdAt !== null && Date.parse(createdAt) > Date.parse(cutoff)) return null;
      // The grace decision reads the Instant of the stored time (workspaces-j4r2), never its text.
      const graceStart = actionableSince(deps.queueRepo.transitionLog, row.qitemId, storedTimeOf(row.tsCreated));
      const actionableAt = graceStart.at;
      if (actionableAt !== null && Date.parse(actionableAt) > Date.parse(cutoff)) return null;
      if (hasLiveLadder(deps.queueRepo.transitionLog, row.qitemId)) return null;
      // #514 — an ask already posted to its registered human in the current delivery episode waits on
      // that human; it is not stuck, and a finding would post the human again. Unposted, failed,
      // legacy and non-human rows keep this net.
      if (deps.queueRepo.humanNotificationPostedThisEpisode(row.qitemId)) return null;
      // Jim's inbox: an item waiting on the operator is not stuck; `rig health` flags it after 24 h (rsi/human-inbox-waiting-health.ts).
      if (isLocalHumanInbox(row.destinationSession)) return null;
      if (actionableAt === null) {
        // A grace start no reading can parse (CoS ruling, workspaces-j4r2): the sweep cannot judge the grace, and failing closed
        // means telling someone, so the row is surfaced with a reason that names the stored text. Its age is from its creation
        // when that reads; the watermark is its last update, so a closed finding reopens only after the row changes.
        const created = storedTimeOf(row.tsCreated).at;
        return {
          row,
          route: resolveOrch(row.destinationSession) ?? row.destinationSession,
          ageMinutes: minutesSince(created, at),
          evidenceMs: latestStoredMs(row.tsUpdated),
          why: `actionable with a destination and unclaimed; its grace start ${JSON.stringify(graceStart.text)} is unparseable, so the sweep cannot judge its grace (threshold ${String(ageMinutes)} min); repair the stored time`,
        };
      }
      return {
        row,
        route: resolveOrch(row.destinationSession) ?? row.destinationSession,
        ageMinutes: minutesSince(actionableAt, at),
        evidenceMs: storedInstantMs(actionableAt),
        why: `actionable with a destination and unclaimed for ${String(minutesSince(actionableAt, at))} min (threshold ${String(ageMinutes)})`,
      };
    };

    // The custody class — a terminal row whose closure names one or more successor
    // qitems or seat-address targets (closure_reason = 'handed_off_to'). A local miss is
    // never proof of absence: the successor may live in another registered host's database.
    // Comma fan-out is checked member-by-member and only unresolved members are reported.
    // Three dispositions satisfy a member without a local hit / check:
    // (1) proof-at-write — a REGISTERED host qualifier whose successor id RECOMPUTES
    // from this row's own (qitem_id, handed_off_to, host) through the same deterministic
    // derivation the cross-host close uses. The close path records that key only AFTER
    // its forwarded successor-create succeeded, and the generic update path (which
    // accepts arbitrary closure targets) cannot accidentally synthesize the sha256-derived
    // id — registered-host SYNTAX alone is never trusted;
    // (2) linked local successor for seat targets — a row in the local store whose
    // destination matches the target seat and carries this source row's lineage (either
    // handed_off_from or chain_of_record); and
    // (3) a durable `custody-verified:` transition note written on the source row by
    // whoever performed the registered-host read (read from active + archived transitions).
    // Historical source rows are never mutated by this detector — the disposition note is the
    // verifier's act, not ours.
    // Internal handoffs record handed_off_to. A generic reclose can retain an old
    // owner, so skip only recorded handoffs whose current target still matches (#341).
    // Closures outside the recent 24-hour window without open findings are skipped so upgrading
    // a real queue history does not raise a flood of historical findings.
    const judgeCustody: Judge = (qitemId, at) => {
      const row = stuckRow("custody", qitemId, at);
      if (row === null) return null;
      // Local recorded targets were filtered in SQL; remote keys use the same
      // derivation as the cross-host close, without reading successor history.
      if (row.state === "handed-off" && matchesRecordedHandoffTarget(row.qitemId, row.handedOffTo, row.closureTarget)) return null;
      const targets = (row.closureTarget ?? row.handedOffTo ?? "")
        .split(",")
        .map((target) => target.trim())
        .filter(Boolean);
      if (targets.length === 0 && row.closureReason === "handed_off_to") {
        targets.push("(unspecified)");
      }
      const verified = custodyVerifiedTargets(deps.queueRepo.transitionLog, row.qitemId);
      const unreadableSuccessors: Set<string> = new Set();
      const verificationTargets = targets.filter((target) => {
        if (verified.has(target)) return false;
        if (target.startsWith("qitem-")) {
          const at = target.indexOf("@");
          if (at !== -1) {
            const hostId = target.slice(at + 1);
            const successorId = target.slice(0, at);
            return !(
              isRegisteredHost(hostId) &&
              row.handedOffTo !== null &&
              successorId === deriveCrossHostSuccessorId(row.qitemId, row.handedOffTo, hostId)
            );
          }
          // A successor row that exists but cannot be read is still a local successor (named in the log, not a failed tick).
          return !rowExists(mintQitemId(target));
        }
        if (hasSeatTargetSuccessor(deps.queueRepo.itemReads, row.qitemId, target)) return false;
        for (const id of unreadableSeatTargetSuccessors(deps.queueRepo.itemReads, row.qitemId, target)) unreadableSuccessors.add(id);
        return true;
      });
      if (verificationTargets.length === 0) return null;
      const unreadableNote = unreadableSuccessors.size > 0
        ? ` (candidate successor row${unreadableSuccessors.size === 1 ? "" : "s"} ${namedRows([...unreadableSuccessors])} could not be read: saved chain_of_record is not JSON)`
        : "";
      if (unreadableNote) logOnce(`[stuck-sweep] ${row.qitemId}: successor check inconclusive${unreadableNote}; repair or remove the row`);
      return {
        row,
        route: row.destinationSession,
        ageMinutes: minutesSince(row.tsUpdated, at),
        evidenceMs: latestStoredMs(row.tsUpdated),
        why: `closed (${row.closureReason ?? "?"}) with successor custody that this local store cannot fully verify${unreadableNote}`,
        verificationTargets,
      };
    };

    const judges: Record<StuckFindingKind, Judge> = {
      "overdue-claim": judgeOverdue, "stalled-after-claim": judgeStalled, "unconsumed-wait": judgeWait,
      "undelivered-wake": judgeUndelivered, "unclaimed-obligation": judgeUnclaimed, "dangling-closure": judgeCustody,
    };

    // What the pass found, a row once: the ways it is stuck, in the order the halves below look for them.
    const found: Map<QitemId, { row: QueueItem; kinds: StuckFindingKind[] }> = new Map();
    const detect = (kind: StuckFindingKind, qitemId: QitemId): boolean => {
      const candidate = judges[kind](qitemId, now);
      if (candidate === null) return false;
      found.set(qitemId, { row: candidate.row, kinds: [...(found.get(qitemId)?.kinds ?? []), kind] });
      return true;
    };
    /** Every row of a scan, a bounded page at a time. The daemon gets its turn before each page. */
    async function* rowsOf<T, C>(read: (page: { after: C | null; limit: number }) => { readonly rows: readonly T[]; readonly next: C | null }): AsyncGenerator<T, void, undefined> {
      let after: C | null = null;
      do {
        await loopYield.yieldToLoop();
        const page: { readonly rows: readonly T[]; readonly next: C | null } = read({ after, limit: STUCK_SWEEP_PAGE_ROWS });
        yield* page.rows;
        after = page.next;
      } while (after !== null);
    }
    const detectEach = async (kind: StuckFindingKind, ids: Iterable<QitemId> | AsyncIterable<QitemId>): Promise<void> => {
      for await (const qitemId of ids) {
        await loopYield.yieldToLoop();
        detect(kind, qitemId);
      }
    };

    // Earliest deadline first. Only the ids and deadlines are kept here; each row is read in its own turn.
    async function* overdue(): AsyncGenerator<{ qitemId: QitemId; due: number }, void, undefined> {
      for await (const { qitemId, closureRequiredAt } of rowsOf((page: SweepPageRequest) => items.overdueSweepCandidates(page))) {
        const due = overdueDeadlineMs(closureRequiredAt.text, now.getTime());
        if (due !== null) yield { qitemId, due };
      }
    }
    for (const { qitemId } of await orderInTurns(overdue(), (a, b) => a.due - b.due, STUCK_SWEEP_PAGE_ROWS, loopYield)) {
      await loopYield.yieldToLoop();
      if (!detect("overdue-claim", qitemId)) continue;
      try {
        deps.queueRepo.recordClosureOverdue(qitemId, { now: now.toISOString() });
      } catch (err) {
        log(`[stuck-sweep] failed to record closure-overdue for ${qitemId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await detectEach("stalled-after-claim", rowsOf((page: SweepPageRequest) => items.claimedSweepCandidates(page)));

    for await (const job of rowsOf((page: { after: number | null; limit: number }) => watchdogJobs.activePeriodicReminders(page))) {
      await loopYield.yieldToLoop();
      const waiting = queueWaitNotice(job.specYaml) ? deps.queueRepo.wakeReads.newestArmedQitemForRef(job.jobId) : null;
      if (waiting) detect("unconsumed-wait", waiting);
    }

    // Oldest first, a creation time that cannot be read last.
    async function* undelivered(): AsyncGenerator<{ qitemId: QitemId; created: number }, void, undefined> {
      for await (const { qitemId, createdAt } of rowsOf((page: SweepPageRequest) => items.undeliveredSweepCandidates(page))) yield { qitemId, created: storedInstantMs(createdAt.text) ?? Number.POSITIVE_INFINITY };
    }
    for (const { qitemId } of await orderInTurns(undelivered(), (a, b) => (a.created === b.created ? (a.qitemId < b.qitemId ? -1 : 1) : a.created - b.created), STUCK_SWEEP_PAGE_ROWS, loopYield)) {
      await loopYield.yieldToLoop();
      detect("undelivered-wake", qitemId);
    }

    await detectEach("unclaimed-obligation", rowsOf((page: SweepPageRequest) => items.unclaimedSweepCandidates(page)));

    const custodyHours = deps.custodyWindowHours ?? STUCK_SWEEP_CUSTODY_WINDOW_HOURS;
    const custodyCutoffMs = now.getTime() - custodyHours * 3_600_000;
    // workspaces-8vpk S14: the SQL bound is the cutoff's UTC date, a prefix that sorts at or before both stored forms of every time on
    // or after that day (SQLite's "YYYY-MM-DD HH:MM:SS" sorts before ISO's "YYYY-MM-DDT..."), so the index still bounds the scan;
    // the window itself is decided below on the Instant. A time the mint cannot read is not inside the window.
    const custodyBoundDay = new Date(custodyCutoffMs).toISOString().slice(0, 10);
    const custodyIds: Set<QitemId> = new Set();
    for await (const c of rowsOf((page: SweepPageRequest) => items.custodySweepCandidates(custodyBoundDay, page))) {
      const updated = storedInstantMs(c.updatedAt.text);
      if (updated !== null && updated >= custodyCutoffMs) custodyIds.add(c.qitemId);
    }
    // A row with an open finding stays in scope whatever its age.
    const danglingPrefix = "stuck-sweep:dangling-closure:";
    for await (const tags of rowsOf((page: SweepPageRequest) => items.openDanglingSweepTagTexts(danglingPrefix, page))) {
      try {
        for (const tag of JSON.parse(tags) as string[]) {
          if (tag.startsWith(danglingPrefix)) {
            custodyIds.add(mintQitemId(tag.slice(danglingPrefix.length)));
          }
        }
      } catch {
        // Skip malformed tags
      }
    }
    await detectEach("dangling-closure", custodyIds);

    const rowDestStatus = (row: QueueItem): DestinationNodeStatus => {
      const target = deps.queueRepo.destinationTargetOf(row.qitemId);
      return deps.seatDirectory
        ? classifyDestinationNodeViaDirectory(deps.seatDirectory, row.destinationSession, target)
        : deps.queueRepo.classifyDestinationTarget(row.destinationSession, target);
    };
    const applyPriorSeatRouting = (candidate: Candidate): Candidate => {
      const status = rowDestStatus(candidate.row);
      if (!isPriorNodeDestination(status)) return candidate;
      const dest = candidate.row.destinationSession;
      const orch = resolveOrch(dest);
      const safeRoute = (orch && orch !== dest)
        ? orch
        : (candidate.row.sourceSession !== dest ? candidate.row.sourceSession : null);
      return {
        ...candidate,
        route: safeRoute ?? STUCK_SWEEP_ORPHAN_SINK,
        priorSeat: true,
        suppressWake: safeRoute === null,
        why: `${candidate.why} [prior-seat (${status}): run rig queue fallback or cancel]`,
      };
    };

    // Route: idempotent per (row, kind). An existing open finding refreshes its age; a
    // new one is created durable + waking (the create path's default nudge).
    const findings: StuckSweepFindingAction[] = [];
    let routedCount = 0; // counted as they come: a pass over all findings at the end would be one more step that grows with them
    const report = (finding: StuckSweepFindingAction): void => {
      findings.push(finding);
      if (finding.action === "created" || finding.action === "refreshed") routedCount++;
    };
    const liveDedupTags: Set<string> = new Set();
    const stillStuck: Set<string> = new Set();
    for (const [qitemId, { row: foundRow, kinds }] of found) {
      await loopYield.yieldToLoop();
      // Other work ran since the pass found this row. Its last kind that still holds now is the one to file, and from here to the write of
      // the finding nothing awaits: create commits before its first await, so no transition can come between the judgement and the write.
      const at = new Date(deps.clock.now());
      let current: Candidate | null = null;
      for (const kind of [...kinds].reverse()) {
        const judged = judges[kind](qitemId, at);
        if (judged === null) continue;
        current = { kind, ...judged };
        break;
      }
      if (current === null) continue;
      stillStuck.add(qitemId);
      const c = applyPriorSeatRouting(current);
      const dedupTag = findingDedupTag(c.kind, c.row.qitemId);
      const shared = findQueueRecovery(deps.queueRepo.itemReads, deps.queueRepo.transitionLog, c.row.qitemId);
      if (shared) {
        const sharedRow = readRow(shared.qitemId, at);
        for (const tag of sharedRow?.tags ?? []) if (tag.startsWith("stuck-sweep:")) liveDedupTags.add(tag);
        // OF-159: a shared recovery that cannot be read (readRow named it) was not refreshed: nothing about it was read or written.
        // It is reported as `unreadable`, still holding the original, rather than labelled with an action that did not happen.
        if (["pending", "in-progress", "blocked"].includes(shared.state)) report({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: shared.qitemId, action: sharedRow ? "refreshed" : "unreadable" });
        continue;
      }
      liveDedupTags.add(dedupTag);
      const existing = deps.queueRepo.itemReads.sweepFindingByDedupTag(dedupTag);
      const existingIsOpen = existing && ["pending", "in-progress", "blocked"].includes(existing.state);
      if (existing && existingIsOpen) {
        // Age is derived at read time; an unchanged scan is not a transition.
        report({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: existing.qitemId, action: "refreshed" });
      } else if (!existing || evidenceIsNewer(c.evidenceMs, existing.updatedAt.text)) {
        // Still stuck, but under another holder, claim, closure or wake: a new obligation, which the next pass finds for itself.
        if (!holdsSameObligation(foundRow, c.row)) continue;
        const created = await deps.queueRepo.create({
          qitemId: recoveryId(deps.queueRepo.itemReads, deps.queueRepo.transitionLog, c.row.qitemId),
          // The detector is machinery, not a seat: the obligation's own creator is the
          // finding's source (the workflow-exception precedent).
          sourceSession: c.row.sourceSession,
          destinationSession: c.route,
          body: evidenceBody(deps.queueRepo.transitionLog, c),
          summary: `Stuck sweep: ${c.verificationTargets ? "successor-verification-required" : c.kind} on ${c.row.qitemId} (${String(c.ageMinutes)} min)`,
          evidenceRef: `rig queue show ${c.row.qitemId}`,
          tags: [
            STUCK_SWEEP_FINDING_TAG,
            dedupTag,
            recoveryTag(c.row.qitemId),
            ...(c.priorSeat ? [STUCK_SWEEP_PRIOR_SEAT_TAG] : []),
          ],
          ...(c.suppressWake ? { nudge: false } : {}),
        });
        report({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: created.qitemId, action: "created" });
      }
    }

    // Resolution: an open finding whose underlying condition is no longer detected closes
    // with its reason — the sweep cleans up after itself, no human unwind. Each close is
    // isolated so one failing finding never aborts remaining closures; failures are still
    // reported loudly on the tick outcome and status surface (workspaces-ldf4.5 F3).
    const resolutionErrors: string[] = [];
    for await (const f of rowsOf((page: SweepPageRequest) => items.openSweepFindings(STUCK_SWEEP_FINDING_TAG, page))) {
      await loopYield.yieldToLoop();
      if (!items.isSweepCandidate("open", f.qitemId)) continue; // its owner closed it since this scan read it
      let tags: string[] = [];
      try {
        tags = JSON.parse(f.tags) as string[];
      } catch {
        continue;
      }
      // A finding row whose tags are valid JSON of the wrong shape cannot be read either: leave it, do not end the tick on it.
      if (!Array.isArray(tags)) {
        log(`[stuck-sweep] ${f.qitemId} skipped: its saved tags is not a readable list (repair or remove the row)`);
        continue;
      }
      const dedupTag = tags.find((t) => typeof t === "string" && t.startsWith("stuck-sweep:"));
      if (!dedupTag || liveDedupTags.has(dedupTag)) continue;
      const [, kind, stuckId] = (/^stuck-sweep:([a-z-]+):(.+)$/.exec(dedupTag)) ?? [];
      // Not found by this pass is not the same as not stuck: the row may have become stuck, or may have been changing, after the scan passed it.
      // So it is judged now. A row filed above under another kind keeps only that finding.
      if (isStuckFindingKind(kind) && stuckId && !stillStuck.has(stuckId) && judges[kind](mintQitemId(stuckId), new Date(deps.clock.now())) !== null) continue;
      if (stuckId && unreadableIds.has(stuckId)) continue; // not detected because unreadable: the finding stays open
      try {
        deps.queueRepo.update({
          qitemId: f.qitemId,
          actorSession: f.sourceSession,
          viaDaemonInternal: true,
          state: "done",
          closureReason: "no-follow-on",
          transitionNote: `stuck-sweep resolved: ${kind ?? "finding"} on ${stuckId ?? "row"} no longer detected`,
        });
        if (kind && stuckId) {
          report({
            kind: kind as StuckFindingKind,
            qitemId: mintQitemId(stuckId),
            findingQitemId: f.qitemId,
            action: "closed",
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`[stuck-sweep] ${f.qitemId} close failed (continuing tick): ${message}`);
        resolutionErrors.push(`${f.qitemId}: ${message}`);
        if (kind && stuckId) {
          report({
            kind: kind as StuckFindingKind,
            qitemId: mintQitemId(stuckId),
            findingQitemId: f.qitemId,
            action: "close-failed",
          });
        }
      }
    }

    if (resolutionErrors.length > 0) {
      const error = `failed to close ${String(resolutionErrors.length)} resolved finding(s): ${resolutionErrors.join("; ")}`;
      status?.record("failed", { error, findings: routedCount });
      return { outcome: "failed", findings, error };
    }
    const outcome = findings.length > 0 ? "findings" : "clean";
    status?.record(outcome, { findings: routedCount });
    return { outcome, findings };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Loud, never silent: the failure lands on the log AND the status surface (healthz).
    log(`[stuck-sweep] SWEEP FAILED (skipping this tick loudly): ${message}`);
    status?.record("failed", { error: message });
    return { outcome: "failed", findings: [], error: message };
  }
}
