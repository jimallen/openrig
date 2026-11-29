import { findQueueRecovery, recoveryId, recoveryTag } from "./queue-recovery.js";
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

import { defaultResolveOrchestrator } from "./queue-owner.js";
import type Database from "better-sqlite3";
import { deriveCrossHostSuccessorId, matchesRecordedHandoffTarget, type QueueItem, type QueueRepository } from "./queue-repository.js";
import { stalledPickupFinding } from "./queue-pickup.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/settings-store.js";
import { loadHostRegistry } from "./hosts/hosts-registry-reader.js";
import type { CredentialFileReader } from "./credential-file.js";
import { isUnreadableRowError } from "./unreadable-row.js";
import { namedRows } from "./named-rows.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import { storedInstantMs, storedTimeOf } from "./time-values.js";

export const STUCK_SWEEP_INTERVAL_KEY = "queue.stuck_sweep_interval_seconds";
export const DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS = 300;
export const STUCK_SWEEP_UNCLAIMED_AGE_KEY = "queue.stuck_sweep_unclaimed_age_minutes";
export const DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES = 60;
export const STUCK_SWEEP_CUSTODY_WINDOW_HOURS = 24;

/** Stamp tag on every routed finding row: the sweep's self-exclusion mark. */
export const STUCK_SWEEP_FINDING_TAG = "stuck-sweep-finding";

// S01 ladder marker vocabulary (the seam contract). S01 writes these transition-note
// prefixes; the sweep derives "live ladder" from the latest marker. An attempt/rung is
// LIVE, an exhausted marker hands the row back, and a later attempt starts a live cycle
// again.
export const LADDER_ATTEMPT_PREFIX = "wake-attempt:";
export const LADDER_RUNG_PREFIX = "escalation-rung:";
export const LADDER_EXHAUSTED_PREFIX = "ladder-exhausted:";

export type StuckFindingKind =
  | "unconsumed-wait"
  | "overdue-claim"
  | "stalled-after-claim"
  | "undelivered-wake"
  | "unclaimed-obligation"
  | "dangling-closure";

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
export function createStuckSweepStatus(): StuckSweepStatus {
  const state: StuckSweepStatusSnapshot = {
    lastSweepAt: null,
    lastOutcome: null,
    lastError: null,
    consecutiveFailures: 0,
    findingsRouted: 0,
  };
  return {
    record(outcome, detail) {
      state.lastSweepAt = new Date().toISOString();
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
    const v = settings.resolveOne(STUCK_SWEEP_INTERVAL_KEY as never).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS;
  } catch {
    return DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS;
  }
}

export function resolveStuckSweepUnclaimedAgeMinutes(settings: SettingsReader): number {
  try {
    const v = settings.resolveOne(STUCK_SWEEP_UNCLAIMED_AGE_KEY as never).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES;
  } catch {
    return DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES;
  }
}

export interface StuckSweepDeps {
  db: Database.Database;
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
  now?: Date;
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
  /** workspaces-o9o.151: reads hosts.yaml and bearer files under the credential rule (required: wired in startup.ts). */
  credentialFiles: CredentialFileReader;
  /** Where hosts.yaml is: the host's answer, named by the composition root (hostRegistryPath). */
  hostRegistryPath: () => string;
}

export interface StuckSweepFindingAction {
  kind: StuckFindingKind;
  qitemId: QitemId;
  findingQitemId: QitemId;
  action: "created" | "refreshed" | "closed" | "unreadable";
}

export interface StuckSweepResult {
  outcome: "clean" | "findings" | "failed";
  findings: StuckSweepFindingAction[];
  error?: string;
}

export { resolveSessionNodeId, defaultResolveOrchestrator } from "./queue-owner.js";

interface TransitionNoteRow {
  transition_note: string | null;
}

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

function custodyVerifiedTargets(db: Database.Database, qitemId: QitemId): Set<string> {
  const notes = db
    .prepare(
      `SELECT transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ?
       UNION ALL
       SELECT transition_note FROM queue_transitions_archive WHERE qitem_id = ? AND transition_note LIKE ?`,
    )
    .all(qitemId, `${CUSTODY_VERIFIED_PREFIX}%`, qitemId, `${CUSTODY_VERIFIED_PREFIX}%`) as TransitionNoteRow[];
  const verified = new Set<string>();
  for (const { transition_note: note } of notes) {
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
    return known !== null && known.has(hostId);
  };
}

function hasSeatTargetSuccessor(db: Database.Database, sourceQitemId: QitemId, target: string): boolean {
  try {
    const successor = db
      .prepare(
        `SELECT 1 FROM queue_items s
          WHERE (s.destination_session = ? OR s.qitem_id = ?) AND s.qitem_id != ?
            AND (s.handed_off_from = ? OR (
              s.chain_of_record IS NOT NULL
              AND json_valid(s.chain_of_record)
              AND EXISTS (
                SELECT 1 FROM json_each(s.chain_of_record) WHERE value = ?
              )
            )) LIMIT 1`,
      )
      .get(target, target, sourceQitemId, sourceQitemId, sourceQitemId);
    return Boolean(successor);
  } catch {
    return false;
  }
}

/** OF-168: the rows that could be this closed row's successor on a seat target but whose `chain_of_record` is not JSON, so
 *  `hasSeatTargetSuccessor` cannot tell. Found by the quoted source id (instr: exact, no wildcards). The finding still opens
 *  (unknown is not "verified"); these rows are named in it and in the log so it does not read as "there is no successor". */
function unreadableSeatTargetSuccessors(db: Database.Database, sourceQitemId: QitemId, target: string): string[] {
  try {
    return (db.prepare(
      `SELECT s.qitem_id FROM queue_items s
        WHERE (s.destination_session = ? OR s.qitem_id = ?) AND s.qitem_id != ?
          AND s.chain_of_record IS NOT NULL AND NOT json_valid(s.chain_of_record)
          AND instr(s.chain_of_record, '"' || ? || '"') > 0
        ORDER BY s.qitem_id`,
    ).all(target, target, sourceQitemId, sourceQitemId) as Array<{ qitem_id: QitemId }>).map((row) => row.qitem_id);
  } catch {
    return [];
  }
}

function hasLiveLadder(db: Database.Database, qitemId: QitemId): boolean {
  const notes = db
    .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC")
    .all(qitemId) as TransitionNoteRow[];
  for (const { transition_note: note } of notes) {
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

function lastTransitionLine(db: Database.Database, qitemId: QitemId): string {
  const row = db
    .prepare(
      `SELECT ts, transition_note FROM queue_transitions
        WHERE qitem_id = ? AND actor_session NOT IN (${BOOKKEEPING_ACTORS.map(() => "?").join(", ")})
        ORDER BY transition_id DESC LIMIT 1`,
    )
    .get(qitemId, ...BOOKKEEPING_ACTORS) as { ts: string; transition_note: string | null } | undefined;
  if (row) return `${row.transition_note ?? "(no note)"} at ${row.ts}`;
  const anyRow = db
    .prepare("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1")
    .get(qitemId) as { ts: string; transition_note: string | null } | undefined;
  return anyRow ? `${anyRow.transition_note ?? "(no note)"} at ${anyRow.ts}` : "(no transitions)";
}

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
}

function isFindingRow(item: QueueItem): boolean {
  return (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG);
}

/** The latest moment (ms) among stored times, each read through the mint; null when none can be read (workspaces-8vpk S13). */
function latestStoredMs(...values: Array<string | null | undefined>): number | null {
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

function evidenceBody(db: Database.Database, c: Candidate): string {
  if (c.verificationTargets?.length) {
    const checks = c.verificationTargets
      .map((target) => `- ${target}\n  ${verificationCommand(target)}`)
      .join("\n");
    return (
      `STUCK SWEEP FINDING (successor-verification-required)\n` +
      `row: ${c.row.qitemId}\n` +
      `destination: ${c.row.destinationSession} (source ${c.row.sourceSession}, state ${c.row.state})\n` +
      `age: ${c.ageMinutes} min\n` +
      `last transition: ${lastTransitionLine(db, c.row.qitemId)}\n` +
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
    `age: ${c.ageMinutes} min\n` +
    `last transition: ${lastTransitionLine(db, c.row.qitemId)}\n` +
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
  const log = deps.log ?? ((line: string) => console.error(line));
  const status = deps.status;
  const settings = deps.settings ?? DEFAULT_SETTINGS;
  try {
    const watchdogJobs = deps.queueRepo.requireWatchdogJobs();
    if (!watchdogJobs.sharesConnectionWith(deps.db)) throw new Error("runStuckSweep: watchdog jobs must use the same database connection as db");
    const now = deps.now ?? new Date();
    const ageMinutes = deps.unclaimedAgeMinutes ?? resolveStuckSweepUnclaimedAgeMinutes(settings);
    const resolveOrch =
      deps.resolveOrchestrator ?? ((session: string) => defaultResolveOrchestrator(deps.db, session));
    const isRegisteredHost = deps.isRegisteredHost ?? defaultIsRegisteredHost(log, deps.credentialFiles, deps.hostRegistryPath);
    const candidates: Candidate[] = [];

    // Half 1 — claimed-never-closed. The claimant holds the obligation; the finding
    // routes to them.
    // OF-117: a row whose saved JSON columns are damaged is named and left out of THIS sweep (its tags, chain and questions
    // are what the routing and the finding rest on); it does not end the sweep for the rows beside it.
    // An unreadable row is also remembered: a row the sweep could not read is not a row that stopped being stuck, so its open
    // finding is left open below instead of being closed as "no longer detected".
    const unreadableIds = new Set<string>();
    const skipUnreadable = (row: { qitemId: QitemId; unreadable?: string[] }): boolean => {
      if (!row.unreadable) return false;
      unreadableIds.add(row.qitemId);
      log(`[stuck-sweep] ${row.qitemId} skipped: its saved ${row.unreadable.join(", ")} is not readable JSON (repair or remove the row)`);
      return true;
    };
    // Asked of the one destination resolver, so a real pane or a registered human of that name keeps its own class.
    const isLocalHumanInbox = (destination: string): boolean => deps.queueRepo.classifyDestinationOf(destination).class === "local-human-inbox";
    // The same for every loop below that reads a row by id (claimed, unclaimed, wait-notice, custody) and for the lookups that
    // read a related row: a damaged row is named and skipped (null), never a failed tick for every other row.
    const readRow = (qitemId: QitemId, existsIfUnreadable = false) => {
      try {
        return deps.queueRepo.getById(qitemId);
      } catch (err) {
        if (!isUnreadableRowError(err)) throw err;
        unreadableIds.add(qitemId);
        log(`[stuck-sweep] ${qitemId} skipped: its saved ${err.columns.join(", ")} is not readable JSON (repair or remove the row)`);
        return existsIfUnreadable ? ({ qitemId } as never) : null;
      }
    };
    for (const row of deps.queueRepo.findOverdue({ now: now.toISOString(), damage: "mark" })) {
      if (skipUnreadable(row)) continue;
      if (isFindingRow(row)) continue;
      candidates.push({
        kind: "overdue-claim",
        row,
        route: row.destinationSession,
        ageMinutes: minutesSince(row.closureRequiredAt ?? row.claimedAt, now),
        evidenceMs: latestStoredMs(deps.queueRepo.transitionLog.lastMeaningfulOf(row.qitemId)?.at, row.closureRequiredAt, row.claimedAt),
        why: "claimed and past closure_required_at with no closure",
      });
      try {
        deps.queueRepo.recordClosureOverdue(row.qitemId, { now: now.toISOString() });
      } catch (err) {
        log(`[stuck-sweep] failed to record closure-overdue for ${row.qitemId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // S04 seam — a claimed row with no later motion past the pickup threshold. The
    // pickup module remains the ONE derivation rule; this loop only enumerates and routes.
    const claimedRows = deps.db
      .prepare("SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_at IS NOT NULL")
      .all() as Array<{ qitem_id: QitemId }>;
    for (const { qitem_id } of claimedRows) {
      const row = readRow(qitem_id);
      if (!row || isFindingRow(row)) continue;
      const stalled = stalledPickupFinding(row);
      if (!stalled) continue;
      candidates.push({
        kind: stalled.kind,
        row,
        route: resolveOrch(stalled.target) ?? stalled.target,
        ageMinutes: minutesSince(row.claimedAt, now),
        // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
        // it is the first honest row-scoped writer, and wiring reopens only in that slice.
        evidenceMs: latestStoredMs(deps.queueRepo.transitionLog.lastMeaningfulOf(row.qitemId)?.at, row.lastHeartbeat, row.claimedAt),
        why: stalled.evidence,
      });
    }

    // The timer delivered one transition-specific notice (or recorded a failed
    // attempt). This existing sweep owns its bounded recovery, not another full
    // packet or a parked-owner replay. A real owner response ends the occurrence.
    const waitJobs = watchdogJobs.activePeriodicReminders();
    for (const job of waitJobs) {
      const notice = queueWaitNotice(job.specYaml);
      if (!notice || now.getTime() - Date.parse(notice.at) <= resolvePickupThresholdMinutes(settings) * 60_000) continue;
      const binding = deps.db.prepare("SELECT qitem_id FROM queue_transition_wakes WHERE wake_ref = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1").get(job.jobId) as { qitem_id: QitemId } | undefined;
      const row = binding ? readRow(binding.qitem_id) : null;
      if (!row || row.state !== "blocked" || deps.queueRepo.getParkWakeStatus(row.qitemId)?.ref !== job.jobId) continue;
      const response = deps.queueRepo.transitionLog.lastMeaningfulOf(row.qitemId);
      // workspaces-hxz2 S22: the response is a stored transition time, read through the mint. A response the mint cannot read is never
      // "after" the notice, so it does not consume it; the finding still surfaces.
      const responseMs = response ? storedInstantMs(response.at) : null;
      if (responseMs !== null && responseMs > Date.parse(notice.at)) continue;
      const ownerActivity = deps.queueRepo.ownerActivity(row.destinationSession);
      if (ownerActivity?.activity === "working" && !ownerActivity.needsInput.count && notice.deliveryStatus === "ok") continue;
      candidates.push({ kind: "unconsumed-wait", row, route: resolveOrch(row.destinationSession) ?? row.sourceSession,
        ageMinutes: minutesSince(notice.at, now), evidenceMs: Number.isNaN(Date.parse(notice.at)) ? null : Date.parse(notice.at),
        why: `wait notice delivery=${notice.deliveryStatus}; no later owner response; activity=${ownerActivity?.activity ?? "unknown"}; inspect exact blocker ${row.blockedOn}` });
    }

    // Half 2 — sender-believed-delivered-never-woken. Nobody holds it (the wake failed),
    // so it routes to the destination's orchestrator when one is derivable. Rows with a
    // live S01 ladder are S01's territory; an exhausted ladder is the handback and lands
    // here exactly once (the dedup tag keeps it to one finding).
    for (const row of deps.queueRepo.findUndelivered({ damage: "mark" })) {
      if (skipUnreadable(row)) continue;
      if (isFindingRow(row)) continue;
      if (hasLiveLadder(deps.db, row.qitemId)) continue;
      // Jim's inbox is a held destination: an older row still carrying the pre-inbox "unroutable:" literal
      // is not undelivered, and a recovery item routed back to the same inbox is only noise.
      if (isLocalHumanInbox(row.destinationSession)) continue;
      candidates.push({
        kind: "undelivered-wake",
        row,
        route: resolveOrch(row.destinationSession) ?? row.destinationSession,
        ageMinutes: minutesSince(row.tsCreated, now),
        evidenceMs: latestStoredMs(row.tsUpdated, row.lastNudgeAttempt),
        why: `wake failed (${row.lastNudgeResult ?? "failed"}) and nothing retried it`,
      });
    }

    // The A1 net — created-with-destination rows carrying real obligations, unclaimed past
    // the config-keyed age. Parks (state=blocked) legitimately wait and never appear here;
    // failed-nudge rows already surfaced in half 2; laddered rows are S01's.
    const cutoff = new Date(now.getTime() - ageMinutes * 60_000).toISOString();
    // The SQL selects by state only and makes no time decision: the grace is the domain's, read from the Instants below. A time filter
    // in SQL would read the stored text by SQLite's rules, which accept spellings the mint rejects, so a row whose grace start mints to
    // null could be dropped before the null branch surfaces it (workspaces-j4r2: DDD Q001, then verify-qa F001).
    const unclaimedRows = deps.db
      .prepare(
        `SELECT qitem_id FROM queue_items
          WHERE state = 'pending'
            AND claimed_at IS NULL
            AND destination_session IS NOT NULL AND destination_session != ''
            AND (last_nudge_result IS NULL OR last_nudge_result NOT LIKE 'failed:%')`,
      )
      .all() as Array<{ qitem_id: QitemId }>;
    for (const { qitem_id } of unclaimedRows) {
      const row = readRow(qitem_id);
      if (!row || isFindingRow(row)) continue;
      // A creation inside its grace is never a finding, whatever its grace start says (the clock may have moved back between creation
      // and a hand-back). Only a creation the mint reads goes this way; one it cannot read goes on to the decision below
      // (workspaces-j4r2: verify-qa F002, CoS ruling).
      const createdAt = storedTimeOf(row.tsCreated).at;
      if (createdAt !== null && Date.parse(createdAt) > Date.parse(cutoff)) continue;
      // The grace decision reads the Instant of the stored time (workspaces-j4r2), never its text.
      const graceStart = actionableSince(deps.queueRepo.transitionLog, row.qitemId, storedTimeOf(row.tsCreated));
      const actionableAt = graceStart.at;
      if (actionableAt !== null && Date.parse(actionableAt) > Date.parse(cutoff)) continue;
      if (hasLiveLadder(deps.db, row.qitemId)) continue;
      // #514 — an ask already posted to its registered human in the current delivery episode waits on
      // that human; it is not stuck, and a finding would post the human again. Unposted, failed,
      // legacy and non-human rows keep this net.
      if (deps.queueRepo.humanNotificationPostedThisEpisode(row.qitemId)) continue;
      // Jim's inbox: an item waiting on the operator is not stuck; `rig health` flags it after 24 h (rsi/human-inbox-waiting-health.ts).
      if (isLocalHumanInbox(row.destinationSession)) continue;
      if (actionableAt === null) {
        // A grace start no reading can parse (CoS ruling, workspaces-j4r2): the sweep cannot judge the grace, and failing closed
        // means telling someone, so the row is surfaced with a reason that names the stored text. Its age is from its creation
        // when that reads; the watermark is its last update, so a closed finding reopens only after the row changes.
        const created = storedTimeOf(row.tsCreated).at;
        candidates.push({
          kind: "unclaimed-obligation",
          row,
          route: resolveOrch(row.destinationSession) ?? row.destinationSession,
          ageMinutes: minutesSince(created, now),
          evidenceMs: latestStoredMs(row.tsUpdated),
          why: `actionable with a destination and unclaimed; its grace start ${JSON.stringify(graceStart.text)} is unparseable, so the sweep cannot judge its grace (threshold ${ageMinutes} min); repair the stored time`,
        });
        continue;
      }
      candidates.push({
        kind: "unclaimed-obligation",
        row,
        route: resolveOrch(row.destinationSession) ?? row.destinationSession,
        ageMinutes: minutesSince(actionableAt, now),
        evidenceMs: storedInstantMs(actionableAt),
        why: `actionable with a destination and unclaimed for ${minutesSince(actionableAt, now)} min (threshold ${ageMinutes})`,
      });
    }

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
    const custodyHours = deps.custodyWindowHours ?? STUCK_SWEEP_CUSTODY_WINDOW_HOURS;
    const custodyCutoffMs = now.getTime() - custodyHours * 3_600_000;
    // workspaces-8vpk S14: the SQL bound is the cutoff's UTC date, a prefix that sorts at or before both stored forms of every time on
    // or after that day (SQLite's "YYYY-MM-DD HH:MM:SS" sorts before ISO's "YYYY-MM-DDT..."), so the index still bounds the scan;
    // the window itself is decided below on the Instant. A time the mint cannot read is not inside the window.
    const custodyBoundDay = new Date(custodyCutoffMs).toISOString().slice(0, 10);
    const openDanglingIds: string[] = [];
    const danglingPrefix = "stuck-sweep:dangling-closure:";
    for (const { tags } of deps.db
      .prepare(`SELECT tags FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked') AND tags LIKE ?`)
      .all(`%"${danglingPrefix}%`) as Array<{ tags: string }>) {
      try {
        for (const tag of JSON.parse(tags) as string[]) {
          if (tag.startsWith(danglingPrefix)) {
            openDanglingIds.push(tag.slice(danglingPrefix.length));
          }
        }
      } catch {
        // Skip malformed tags
      }
    }
    const custodyRows = deps.db
      .prepare(
        // Bound candidates before checking state: including handed-off in the
        // state index scan would otherwise revisit all historical atomic handoffs.
        `WITH custody_candidates AS MATERIALIZED (
           SELECT qitem_id, state, handed_off_to, closure_target, closure_reason, ts_updated, 0 AS dangling
             FROM queue_items WHERE ts_updated >= ?
           UNION
           SELECT qitem_id, state, handed_off_to, closure_target, closure_reason, ts_updated, 1 AS dangling
             FROM queue_items WHERE qitem_id IN (SELECT value FROM json_each(?))
         )
         SELECT q.qitem_id, q.ts_updated, q.dangling FROM custody_candidates q
          WHERE (q.state IN ('done', 'canceled') OR (q.state = 'handed-off'
            AND (q.handed_off_to IS NULL OR q.closure_target IS NOT q.handed_off_to)))
            AND (q.closure_target LIKE 'qitem-%' OR q.closure_reason = 'handed_off_to')`,
      )
      .all(custodyBoundDay, JSON.stringify(openDanglingIds)) as Array<{ qitem_id: QitemId; ts_updated: string; dangling: number }>;
    const custodyIds = new Set<QitemId>();
    for (const c of custodyRows) {
      const updated = storedInstantMs(c.ts_updated);
      if (c.dangling === 1 || (updated !== null && updated >= custodyCutoffMs)) custodyIds.add(c.qitem_id);
    }
    for (const qitem_id of custodyIds) {
      const row = readRow(qitem_id);
      if (!row || isFindingRow(row)) continue;
      // Local recorded targets were filtered in SQL; remote keys use the same
      // derivation as the cross-host close, without reading successor history.
      if (row.state === "handed-off" && matchesRecordedHandoffTarget(row.qitemId, row.handedOffTo, row.closureTarget)) continue;
      const targets = (row.closureTarget ?? row.handedOffTo ?? "")
        .split(",")
        .map((target) => target.trim())
        .filter(Boolean);
      if (targets.length === 0 && row.closureReason === "handed_off_to") {
        targets.push("(unspecified)");
      }
      const verified = custodyVerifiedTargets(deps.db, row.qitemId);
      const unreadableSuccessors = new Set<string>();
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
          return readRow(mintQitemId(target), true) === null;
        }
        if (hasSeatTargetSuccessor(deps.db, row.qitemId, target)) return false;
        for (const id of unreadableSeatTargetSuccessors(deps.db, row.qitemId, target)) unreadableSuccessors.add(id);
        return true;
      });
      if (verificationTargets.length === 0) continue;
      const unreadableNote = unreadableSuccessors.size > 0
        ? ` (candidate successor row${unreadableSuccessors.size === 1 ? "" : "s"} ${namedRows([...unreadableSuccessors])} could not be read: saved chain_of_record is not JSON)`
        : "";
      if (unreadableNote) log(`[stuck-sweep] ${row.qitemId}: successor check inconclusive${unreadableNote}; repair or remove the row`);
      candidates.push({
        kind: "dangling-closure",
        row,
        route: row.destinationSession,
        ageMinutes: minutesSince(row.tsUpdated, now),
        evidenceMs: latestStoredMs(row.tsUpdated),
        why: `closed (${row.closureReason ?? "?"}) with successor custody that this local store cannot fully verify${unreadableNote}`,
        verificationTargets,
      });
    }

    // Route: idempotent per (row, kind). An existing open finding refreshes its age; a
    // new one is created durable + waking (the create path's default nudge).
    const findings: StuckSweepFindingAction[] = [];
    const liveDedupTags = new Set<string>();
    for (const c of [...new Map(candidates.map(c => [c.row.qitemId, c])).values()]) {
      const dedupTag = findingDedupTag(c.kind, c.row.qitemId);
      const shared = findQueueRecovery(deps.db, deps.queueRepo.transitionLog, c.row.qitemId);
      if (shared) {
        const sharedRow = readRow(shared.qitemId);
        for (const tag of sharedRow?.tags ?? []) if (tag.startsWith("stuck-sweep:")) liveDedupTags.add(tag);
        // OF-159: a shared recovery that cannot be read (readRow named it) was not refreshed: nothing about it was read or written.
        // It is reported as `unreadable`, still holding the original, rather than labelled with an action that did not happen.
        if (["pending", "in-progress", "blocked"].includes(shared.state)) findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: shared.qitemId, action: sharedRow ? "refreshed" : "unreadable" });
        continue;
      }
      liveDedupTags.add(dedupTag);
      const existing = deps.db
        .prepare(
          // The first term is implied by the second (its pattern starts with that literal); it lets
          // the planner use idx_queue_items_recovery_tags (migration 099) instead of a full scan.
          `SELECT qitem_id, source_session, state, ts_updated FROM queue_items
            WHERE (tags LIKE '%"stuck-sweep:%') AND tags LIKE ?
            ORDER BY CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END,
                     stored_instant_ms(ts_updated) DESC NULLS FIRST, stored_instant_ms(ts_created) DESC NULLS FIRST, qitem_id DESC
            LIMIT 1`,
        )
        .get(`%"${dedupTag}"%`) as
        | { qitem_id: QitemId; source_session: string; state: string; ts_updated: string }
        | undefined;
      const existingIsOpen = existing && ["pending", "in-progress", "blocked"].includes(existing.state);
      if (existing && existingIsOpen) {
        // Age is derived at read time; an unchanged scan is not a transition.
        findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: existing.qitem_id, action: "refreshed" });
      } else if (!existing || evidenceIsNewer(c.evidenceMs, existing.ts_updated)) {
        const created = await deps.queueRepo.create({
          qitemId: recoveryId(deps.db, deps.queueRepo.transitionLog, c.row.qitemId),
          // The detector is machinery, not a seat: the obligation's own creator is the
          // finding's source (the workflow-exception precedent).
          sourceSession: c.row.sourceSession,
          destinationSession: c.route,
          body: evidenceBody(deps.db, c),
          summary: `Stuck sweep: ${c.verificationTargets ? "successor-verification-required" : c.kind} on ${c.row.qitemId} (${c.ageMinutes} min)`,
          evidenceRef: `rig queue show ${c.row.qitemId}`,
          tags: [STUCK_SWEEP_FINDING_TAG, dedupTag, recoveryTag(c.row.qitemId)],
        });
        findings.push({ kind: c.kind, qitemId: c.row.qitemId, findingQitemId: created.qitemId, action: "created" });
      }
    }

    // Resolution: an open finding whose underlying condition is no longer detected closes
    // with its reason — the sweep cleans up after itself, no human unwind.
    const openFindings = deps.db
      .prepare(
        `SELECT qitem_id, source_session, tags FROM queue_items
          WHERE state IN ('pending', 'in-progress', 'blocked')
            AND tags LIKE ?`,
      )
      .all(`%"${STUCK_SWEEP_FINDING_TAG}"%`) as Array<{ qitem_id: QitemId; source_session: string; tags: string }>;
    for (const f of openFindings) {
      let tags: string[] = [];
      try {
        tags = JSON.parse(f.tags) as string[];
      } catch {
        continue;
      }
      // A finding row whose tags are valid JSON of the wrong shape cannot be read either: leave it, do not end the tick on it.
      if (!Array.isArray(tags)) {
        log(`[stuck-sweep] ${f.qitem_id} skipped: its saved tags is not a readable list (repair or remove the row)`);
        continue;
      }
      const dedupTag = tags.find((t) => typeof t === "string" && t.startsWith("stuck-sweep:"));
      if (!dedupTag || liveDedupTags.has(dedupTag)) continue;
      const [, kind, stuckId] = dedupTag.match(/^stuck-sweep:([a-z-]+):(.+)$/) ?? [];
      if (stuckId && unreadableIds.has(stuckId)) continue; // not detected because unreadable: the finding stays open
      await deps.queueRepo.update({
        qitemId: f.qitem_id,
        actorSession: f.source_session,
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: `stuck-sweep resolved: ${kind ?? "finding"} on ${stuckId ?? "row"} no longer detected`,
      });
      if (kind && stuckId) {
        findings.push({
          kind: kind as StuckFindingKind,
          qitemId: mintQitemId(stuckId),
          findingQitemId: f.qitem_id,
          action: "closed",
        });
      }
    }

    const outcome = findings.length > 0 ? "findings" : "clean";
    status?.record(outcome, { findings: findings.filter((f) => f.action !== "closed" && f.action !== "unreadable").length });
    return { outcome, findings };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Loud, never silent: the failure lands on the log AND the status surface (healthz).
    log(`[stuck-sweep] SWEEP FAILED (skipping this tick loudly): ${message}`);
    status?.record("failed", { error: message });
    return { outcome: "failed", findings: [], error: message };
  }
}
