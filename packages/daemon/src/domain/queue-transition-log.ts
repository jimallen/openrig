// pocg.9.10 Q1: the queue's append-only transition log is a port. This file holds the Queue aggregate's transition
// vocabulary, the QueueTransitions port and the pure projection of the "recent" product events; the SQL lives in
// adapters/sqlite-queue-transitions.ts.
import type { ClosureReason } from "./hot-potato-enforcer.js";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import type { QitemId } from "./qitem-id.js";
import { storedInstantOf, type Instant, type StoredTime, type TimeText } from "./time-values.js";

export const OWNER_NOTIFICATION_LEVELS = ["RECORD", "NOTICE", "ALERT"] as const;
export type OwnerNotificationLevel = (typeof OWNER_NOTIFICATION_LEVELS)[number];

export function ownerNotificationLevelAtLeast(
  level: OwnerNotificationLevel,
  minimum: OwnerNotificationLevel,
): boolean {
  return OWNER_NOTIFICATION_LEVELS.indexOf(level) >= OWNER_NOTIFICATION_LEVELS.indexOf(minimum);
}

export interface QueueTransition {
  transitionId: number;
  qitemId: QitemId;
  /** The stored time as a moment: canonical ISO text or SQLite's UTC datetime text. null when the stored text is neither (a damaged row still lists; `tsText` is what it holds). */
  ts: Instant | null;
  /** The stored text as the row holds it: what a display shows, as it did before `ts` was a moment. */
  tsText: string;
  state: string;
  transitionNote: string | null;
  actorSession: string;
  closureReason: ClosureReason | null;
  closureTarget: string | null;
  /** P21 §4 era-stamp: how actorSession was established. `transport:v1` = derived from the
   *  transport chokepoint; null/absent = claimed-era (pre-verification), never re-labeled. */
  identityProvenance: string | null;
  ownerNotificationKind: string | null;
  ownerNotificationLevel: OwnerNotificationLevel;
}

export interface QueueTransitionInput {
  qitemId: QitemId;
  state: string;
  actorSession: string;
  transitionNote?: string | undefined;
  closureReason?: ClosureReason | undefined;
  closureTarget?: string | undefined;
  /** P21 §4 era-stamp: the route passes `transport:v1` when actorSession came from the transport
   *  header chokepoint; omit (null) for system/claimed-era transitions — absence is the marker. */
  identityProvenance?: string | null;
  ownerNotificationKind?: string | null | undefined;
  ownerNotificationLevel?: OwnerNotificationLevel | null | undefined;
}

/** What the execution view shows of a qitem's newest transition. */
export interface LastQueueTransition {
  ts: Instant | null;
  tsText: string;
  state: string;
  transitionNote: string | null;
  actorSession: string;
  /** workspaces-imsb (additive): provenance stamp from queue_transitions.identity_provenance when stored; omitted when null/absent. */
  identityProvenance?: string;
}

/** What a surface says when the transition history exists but cannot be read. Fixed text: the error's own message names tables and columns. */
export const TRANSITIONS_UNREADABLE_REASON = "the transition history could not be read";

/** One transition as a slice's story shows it (workspaces-b5qy): what changed, who changed it, and why it closed. */
export interface StoryTransition {
  qitemId: QitemId;
  ts: string;
  state: string;
  transitionNote: string | null;
  actorSession: string;
  closureReason: string | null;
  /** workspaces-ztzw (additive): provenance stamp from queue_transitions.identity_provenance when stored; omitted when null/absent. */
  identityProvenance?: string | null;
}

/** One qitem and how many live-log transitions it has in a window (the passive-ceremony health source's discovery read). */
export interface TouchedQitem {
  qitemId: QitemId;
  count: number;
}

/** The first transition a qitem's live log holds. `ts` is null when the stored text is not a time the strict reader accepts; `tsText` is always the stored text. */
export interface FirstQueueTransition {
  ts: Instant | null;
  tsText: string;
}

export type RecentQueueTransitionTargetKind = "qitem" | "slice" | "mission";
export type RecentQueueTransitionScope = { kind: "instance" } | { kind: "rig"; rig: string };

/** A compact product event derived only from typed queue state and closure fields.
 * The authored queue summary is presentation only; it never participates in
 * event normalization. transition_note and body remain excluded so prose cannot
 * silently become event semantics. */
export interface RecentQueueTransition {
  transitionId: number;
  qitemId: QitemId;
  ts: Instant | null;
  tsText: string;
  actorSession: string;
  change: string;
  summary: string | null;
  rig: string;
  targetKind: RecentQueueTransitionTargetKind;
  target: string;
  /** OF-146: set (to the column) only when the item's saved `tags` are not a readable list. The target is then the qitem
   *  because the slice/mission tag could not be read, not because the item has none: a listing marks it, never presents it
   *  as an ordinary untagged item. */
  unreadable?: string[];
  /** workspaces-ztzw (additive): provenance stamp from queue_transitions.identity_provenance when stored (e.g. "relay:v1"); omitted when null/absent. */
  identityProvenance?: string | null;
}

/** One qualifying transition as the store reads it, before it is projected into a product event. */
export interface RecentQueueTransitionFact {
  transitionId: number;
  qitemId: QitemId;
  ts: Instant | null;
  tsText: string;
  state: string;
  actorSession: string;
  closureReason: string | null;
  closureTarget: string | null;
  tags: string | null;
  summary: string | null;
  previousState: string | null;
  destinationSession: string;
  sourceSession: string;
  /** workspaces-ztzw (additive): provenance stamp from queue_transitions.identity_provenance when stored; omitted when null/absent. */
  identityProvenance?: string | null;
}

function sessionRig(session: string, knownRigs: ReadonlySet<string>): string | null {
  if (isHumanSeatSessionRef(session)) return null;
  const parsed = parseSessionName(session);
  return parsed.kind === "canonical" && knownRigs.has(parsed.rig) ? parsed.rig : null;
}

function recentTarget(row: RecentQueueTransitionFact): Pick<RecentQueueTransition, "targetKind" | "target" | "unreadable"> {
  let tags: string[] = [];
  let unreadable = false;
  if (row.tags) {
    try {
      const parsed: unknown = JSON.parse(row.tags);
      if (Array.isArray(parsed) && parsed.every((tag) => typeof tag === "string")) tags = parsed;
      else unreadable = true;
    } catch {
      unreadable = true;
    }
  }
  // An unreadable tag field cannot turn prose into a target; the qitem identity is kept and the row is marked.
  const marker = unreadable ? { unreadable: ["tags"] } : {};
  const slice = tags.find((tag) => tag.startsWith("slice:"))?.slice("slice:".length).trim();
  if (slice) return { targetKind: "slice", target: slice };
  const mission = tags.find((tag) => tag.startsWith("mission:"))?.slice("mission:".length).trim();
  if (mission) return { targetKind: "mission", target: mission };
  return { targetKind: "qitem", target: row.qitemId, ...marker };
}

function recentChange(row: RecentQueueTransitionFact): string | null {
  if (row.closureReason === "handed_off_to") {
    return row.closureTarget ? `handed off to ${row.closureTarget}` : "handed off";
  }
  if (["failed", "denied", "canceled"].includes(row.state)) return row.state;
  if (["denied", "canceled", "escalation"].includes(row.closureReason ?? "")) return row.closureReason;
  if (row.state === "done" && row.closureReason === "no-follow-on") return "completed";
  if (row.state === "in-progress" && row.previousState === "blocked") return "resumed";
  if (row.state === "in-progress" && row.previousState === "pending") return "claimed";
  if (row.state === "blocked" && row.previousState != null && row.previousState !== "blocked") {
    return row.closureTarget ? `blocked on ${row.closureTarget}` : "blocked";
  }
  return null;
}

/**
 * The product events the qualifying transitions project to. Pure: `facts` is newest first (the order the store reads
 * them in) and the result is chronological, newest last. A transition that names no change, or whose seats belong to no
 * known rig, is dropped.
 */
export function projectRecentTransitions(
  facts: readonly RecentQueueTransitionFact[],
  knownRigs: ReadonlySet<string>,
): RecentQueueTransition[] {
  return [...facts].reverse().flatMap((row) => {
    const change = recentChange(row);
    if (!change) return [];
    const rig = sessionRig(row.destinationSession, knownRigs)
      ?? sessionRig(row.sourceSession, knownRigs)
      ?? sessionRig(row.actorSession, knownRigs);
    if (!rig) return [];
    return [{
      transitionId: row.transitionId,
      qitemId: row.qitemId,
      ts: row.ts,
      tsText: row.tsText,
      actorSession: row.actorSession,
      change,
      summary: (() => { const s = row.summary?.trim(); return s !== undefined && s.length > 0 ? s : null; })(),
      rig,
      ...recentTarget(row),
      ...(row.identityProvenance != null ? { identityProvenance: row.identityProvenance } : {}),
    }];
  });
}

/**
 * A stored transition time as a moment: canonical ISO text, or SQLite's own UTC datetime text (lossless: UTC by definition);
 * anything else is null, so a damaged row still lists and reading history never throws (CoS ruling 2026-11-24, as U9b and R3b-1).
 */
export function storedTransitionInstant(text: string): Instant | null {
  return storedInstantOf(text);
}

/** Whether a transition falls in a window, both ends inclusive (workspaces-hxz2 S19). A transition with an Instant is decided on it, never on
 *  the stored text: SQLite's UTC datetime text sorts before any ISO time on its day. A transition whose time the mint cannot read has no
 *  Instant to decide on; it keeps the lexical admission it always had (`text` between the window's ends as text), so a damaged row inside a
 *  window still lists with `ts: null` and its reader can say its time is unavailable (workspaces-pocg.9.10, b7px). */
export function inTransitionWindow(at: Instant | null, text: string, startedAt: Instant, endedAt: Instant): boolean {
  if (at === null) return text >= startedAt && text <= endedAt;
  const ms = Date.parse(at);
  return ms >= Date.parse(startedAt) && ms <= Date.parse(endedAt);
}

/** The prefix `rig queue block --continuation` writes on the park transition, matched exactly. */
export const CONTINUATION_MARKER = "continuation: ";

/**
 * Append-only transition log (the Queue aggregate's audit trail for queue state evolution). Domain code MUST NOT update
 * or delete rows here. An adapter implements it over the queue's own tables.
 */
/** Transition and Queue identity facts for the activity view, in newest-first order. */
export interface QueueActivityRow {
  transitionId: number;
  qitemId: QitemId;
  ts: StoredTime;
  state: string;
  actorSession: string;
  transitionNote: string | null;
  destinationSession: string;
  sourceSession: string;
  /** workspaces-ztzw (additive): provenance stamp from queue_transitions.identity_provenance when stored; omitted when null/absent. */
  identityProvenance?: string | null;
}

/** A wake-ladder episode marker, preserving the stored timestamp and note. */
export interface QueueLadderMarker { ts: StoredTime; note: string | null }

export interface ReviewSettledCandidate {
  qitemId: QitemId; at: StoredTime; actorSession: string; closureTarget: string | null; summary: string | null;
}

/** Candidate trail for retention: stored times are preserved for the age decision. */
export interface RetentionTransitionCandidate {
  qitemId: QitemId;
  trail: [number, string][];
  /** The status of every workflow instance whose current frontier names this qitem, as stored; the queue decides what they mean. */
  frontierHolderStatuses: readonly string[];
}

/** Domain-level transition log features whose absence changes a public Queue outcome. */
export type QueueTransitionFeature = "transition-history";

export interface QueueTransitions {
  /** Archive selected terminal items, committing each item separately. */
  archiveSelected(ids: readonly QitemId[], archivedAt: TimeText): number;
  /** Whether the archive is currently available; failed lookup means absent. */
  archivePresent(): boolean;
  /** Whether the store offers the named domain transition feature (probed once at adapter construction). */
  offers(feature: QueueTransitionFeature): boolean;
  /** Stream terminal items with old stored trails, each with the statuses of the workflow instances whose frontier holds it. */
  retentionCandidates(states: readonly string[], dayCeiling: string): Iterable<RetentionTransitionCandidate>;
  /** Number of transitions in the live history. */
  retentionTransitionCount(): number;
  /** Stored closure-overdue transition times for one item, from the selected log. */
  closureOverdueTimesOf(id: QitemId, source: "live" | "archive"): Iterable<StoredTime | null>;
  /** Most recent transition into pending, ignoring consecutive pending rows. */
  latestPendingEntryOf(id: QitemId): number | undefined;
  /** Whether a trusted actor recorded this exact reply thread (the adapter enforces provenance when supported and returns false on pre-transition stores). */
  hasReplyThreadChoice(note: string, actor: string): boolean;
  /** Whether a fallback route was recorded after the specified transition. */
  hasFallbackRoutedAfter(id: QitemId, transitionId: number): boolean;
  /** Human owner notification receipt notes, newest transition first. */
  ownerNotificationNotesOf(id: QitemId): string[];
  /** Latest live marker excluding notes beginning with the supplied machinery prefixes. */
  idleGateSubstantiveMarker(id: QitemId, excludedPrefixes: readonly string[]): number;
  /** Live handoffs at or after a stored-text floor, in stored-text descending order. */
  reviewSettledCandidates(floor: string): ReviewSettledCandidate[];
  /** Custody verification notes from the live and archived logs, with store errors propagated. */
  custodyVerificationNotesOf(qitemId: QitemId, prefix: string): (string | null)[];
  /** Live transition notes for stuck-sweep ladder classification, newest first. */
  sweepLadderNotesOf(qitemId: QitemId): (string | null)[];
  /** The latest non-bookkeeping transition, or the latest transition if all are bookkeeping. */
  sweepLastTransitionOf(qitemId: QitemId, bookkeepingActors: readonly string[]): { note: string | null; at: StoredTime } | null;
  /** The moments, at or after `sinceMs`, of the live transitions with this note prefix on any item of a destination. A stored time that
   *  cannot be read is left out; storage errors propagate. */
  transitionTimesForDestination(destination: string, notePrefix: string, sinceMs: number): Instant[];
  /** Whether the live log records a parked-owner wake delivery failure; an unreadable or absent table throws. */
  hasParkedOwnerWakeFailure(qitemId: QitemId): boolean;
  /** All live transition notes of an item for pickup classification; absent table is empty. */
  pickupNotesOf(qitemId: QitemId): (string | null)[];
  /** Live-log markers for one qitem after an exclusive transition id, oldest first; absent table is empty. */
  ladderHistoryAfter(qitemId: QitemId, after: number): QueueLadderMarker[];
  /** The activity view; absent transition history is empty, unreadable history throws. */
  activityForView(opts: { rig?: string | undefined; includeFixtures: boolean; limit: number }): QueueActivityRow[];
  /**
   * Append a transition. Designed to be called inside an outer caller-managed transaction so the transition row is
   * atomic with the queue_items UPDATE that produced it.
   */
  append(input: QueueTransitionInput): QueueTransition;
  listForQitem(qitemId: QitemId): QueueTransition[];
  /**
   * The continuation `rig queue block --continuation` recorded for the row's CURRENT park: the trailing run of
   * `blocked` transitions, never an earlier park's plan.
   */
  currentParkContinuation(qitemId: QitemId): string | null;
  /** Bounded source adapter: SQL narrows to the window's days, inTransitionWindow decides, and the limit counts only the rows it admits. */
  listForQitemWindow(qitemId: QitemId, startedAt: Instant, endedAt: Instant, limit: number): QueueTransition[];
  /** Follow declared handoffs only. Bound the family before materializing its transitions; overflow refuses explicitly. */
  listForHandoffWindow(qitemId: QitemId, startedAt: Instant, endedAt: Instant, limit: number): QueueTransition[];
  listForActor(actorSession: string, limit?: number): QueueTransition[];
  /** Latest high-signal transitions for one topology scope, chronological with newest last. */
  listRecent(scope: RecentQueueTransitionScope, requestedLimit?: number): RecentQueueTransition[];
  /** The newest transition of a qitem in the live log (the archive is not read: an archived qitem is terminal), or null when it has none or the log does not exist. */
  lastTransitionOf(qitemId: QitemId): LastQueueTransition | null;
  /**
   * Qitems with at least one live-log transition in [startedAt, endedAt], with their counts, ordered by qitem id, at most `limit` rows
   * (a caller that must refuse a truncated window asks for one row more than it allows). The archive is not read.
   */
  touchedQitemsInWindow(startedAt: Instant, endedAt: Instant, limit: number): TouchedQitem[];
  /**
   * The newest change of a qitem that is progress rather than bookkeeping (a state change, or any actor but the daemon's own), or null when it has none
   * or the log does not exist. A log that exists but cannot be read throws, so a reader can name the failure (workspaces-b5qy).
   */
  lastMeaningfulOf(qitemId: QitemId): { id: number; at: StoredTime } | null;
  /** Whether the named transition on `qitemId` satisfies the domain's `isClaimStep` rule (not post-claim progress); false when absent or no live log exists. */
  isClaimTransition(qitemId: QitemId, transitionId: number): boolean;
  /**
   * When a qitem last came back to pending from another state (its newest transition to pending whose previous logged state is not
   * pending), as the store holds that time; null when it never left pending since it was created (the first transition is the creation),
   * has no transitions, or the log does not exist. A log that exists but cannot be read throws. workspaces-m0u9: the domain's grace
   * window starts here, falling back to the item's creation.
   */
  lastReturnToPendingOf(qitemId: QitemId): StoredTime | null;
  /** How many transitions a qitem logged after `claimedAt`, not counting the claim itself, compared as Instants (a transition whose time cannot be read is not counted); 0 when the log does not exist. A log that cannot be read throws. */
  motionAfterClaim(qitemId: QitemId, claimedAt: Instant): number;
  /** Every transition of the named qitems in time then id order (a slice's story); empty when the log does not exist. A log that cannot be read throws. */
  listForStory(qitemIds: readonly QitemId[]): StoryTransition[];
  /** The oldest live-log transition of a qitem (lowest transition id), or null when it has none. */
  firstTransitionOf(qitemId: QitemId): FirstQueueTransition | null;
  latestOwnerNotificationForQitem(qitemId: QitemId): QueueTransition | null;
  hasOwnerNotificationReceipt(qitemId: QitemId, notificationKey: string): boolean;
  /** Whether the legacy event history already recorded this item as overdue since the claim. */
  hasLegacyClosureOverdue(qitemId: QitemId, since: Instant): boolean;
}
