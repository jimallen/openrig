import type { NodeId } from "./node-id.js";
import type { QitemId } from "./qitem-id.js";
import type { NudgeFailureClass } from "./nudge-failure-class.js";
import type { HumanAnswers, HumanQuestion } from "./human-questions.js";
import type { QueueState } from "./queue/ports.js";
import type { SeatDirectory, TargetNode } from "./seat-messaging/ports.js";
import type { Instant, StoredTime, TimeText } from "./time-values.js";

/** A queue item's own facts as the waiting view reads them: who asked whom, its state, what it is blocked on, its deadline and
 *  when it was created. The times are as the store holds them (StoredTime: the Instant, read from canonical ISO or SQLite's UTC text,
 *  and the text). */
export interface WaitingItem {
  qitemId: QitemId;
  sourceSession: string;
  destinationSession: string;
  state: string;
  blockedOn: string | null;
  closureRequiredAt: StoredTime | null;
  tsCreated: StoredTime;
  claimedAt?: StoredTime | null;
  lastHeartbeat?: StoredTime | null;
}

/**
 * The Queue aggregate's item port (workspaces-m0u9, DDD review F001): item facts and narrow wake-aggregate writes that the
 * transition and wake ports do not answer. Implemented over the repository's own connection (assertQueuePortsShare).
 */
/** Criteria for a creation-ordered queue listing. */
export interface QueueListQuery {
  states?: readonly string[] | undefined;
  activeOnly: boolean;
  destinationSession?: string | undefined;
  sourceSession?: string | undefined;
  involving?: string | undefined;
  rig?: string | undefined;
  tag?: string | undefined;
  targetRepo?: string | undefined;
  attention: boolean;
  limit: number;
  activeFirst: boolean;
}

/** Stored facts shared by the full and body-free queue projections. */
interface QueueListFacts {
  qitemId: QitemId;
  createdAt: StoredTime;
  updatedAt: StoredTime;
  sourceSession: string;
  destinationSession: string;
  state: string;
  priority: string;
  tier: string | null;
  tags: string | null;
  blockedOn: string | null;
  handedOffTo: string | null;
  handedOffFrom: string | null;
  expiresAt: StoredTime | null;
  summary: string | null;
  humanIntent: "decision" | "update" | null;
  closureReason: string | null;
  closureTarget: string | null;
  closureRequiredAt: StoredTime | null;
  claimedAt: StoredTime | null;
  lastNudgeAttempt: StoredTime | null;
  lastNudgeResult: string | null;
  /** The class stored with a recorded failure (workspaces-tb12y); null when none was stored. */
  lastNudgeFailureClass: NudgeFailureClass | null;
  lastHeartbeat: StoredTime | null;
  resolution: string | null;
  targetRepo: string | null;
}

export type QueueListRecord = QueueListFacts & (
  | { projection: "compact" }
  | { projection: "full"; body: string; evidenceRef: string | null; humanDetail: string | null;
      chainOfRecord: string | null; replyTo: QitemId | null; humanQuestions: string | null; humanAnswers: string | null }
);

/** Values of one validated Queue state change; the adapter preserves stored-field semantics. */
export interface QueueStateWrite {
  state: QueueState;
  updatedAt: Instant;
  reopen: boolean;
  closureReason: string | null;
  closureTarget: string | null;
  handedOffTo: string | null;
  blockedOn: string | null;
}

/** Values of one validated Queue item creation. */
export interface QueueItemCreation {
  id: QitemId;
  at: Instant;
  source: string;
  destination: string;
  priority: string;
  tier: string | null;
  tags: string | null;
  expiresAt: TimeText | null;
  chain: string | null;
  handedOffFrom: string | null;
  body: string;
  targetRepo: string | null;
  destinationTarget: TargetNode;
}

/** Queue-owned facts for a destination's currently active work. */
export interface CurrentQueueItem {
  qitemId: QitemId;
  destinationSession: string;
  body: string;
  tier: string | null;
}

/** An open queue item waiting on another item. */
export interface OpenQueueDependent {
  qitemId: QitemId;
  summary: string | null;
}

/** Queue-owned message facts for an item. */
export interface QueueMessage {
  qitemId: QitemId;
  sourceSession: string;
  destinationSession: string;
  tier: string | null;
  body: string;
}

/** Queue-owned source and destination session pair. */
export interface QueueSessionPair {
  sourceSession: string;
  destinationSession: string;
}

/** Queue-owned creation snapshot facts used by story projections. */
export interface QueueStorySnapshot {
  qitemId: QitemId;
  createdAt: StoredTime;
  sourceSession: string;
  destinationSession: string;
  state: string;
  body: string;
  tier: string | null;
  summary: string | null;
}

/** Raw queue identity facts used to establish operating context. */
export interface QueuePostureContext {
  destinationSession: string;
  tags: string | null;
}

/** Raw recovery owner and tags, including unreadable tag text. */
export interface QueueRecoveryDisposition { destinationSession: string; tags: string | null }

export interface QueueRecoveryCandidate { qitemId: QitemId; state: string; updatedAt: StoredTime }

/** The persisted facts the waiting backstop needs to evaluate one queue item. */
export interface WakeBackstopItem {
  qitemId: QitemId;
  state: QueueState;
  sourceSession: string;
  destinationSession: string;
  claimedAt: StoredTime | null;
  handedOffFrom: string | null;
  lastHeartbeat: StoredTime | null;
  lastNudgeResult: string | null;
  lastNudgeAttempt: StoredTime | null;
  tsCreated: StoredTime;
}

/** Queue facts for an active wake escalation. */
export interface OpenWakeEscalation {
  qitemId: QitemId;
  sourceSession: string;
  tags: string | null;
  createdAt: StoredTime;
}

/** Queue identity and destination for a persisted prompt refusal candidate. */
export interface PromptRefusalCandidate { qitemId: QitemId; destinationSession: string }

/** A damaged tag list whose quoted text still identifies the row. */
export interface DamagedTaggedItem { qitemId: QitemId; state: string; tsCreated: StoredTime }
export interface DamagedTagQuery { tags: readonly string[]; without?: string; states?: readonly string[] }

/** Where a scan of the stuck sweep goes on: the state it is in (an index of its list), and the last row it looked at. Only the adapter reads it. */
export interface SweepCursor { readonly state: number; readonly position: number; readonly at?: StoredTime }
/** One call of a sweep scan looks at `limit` rows at most, whether they match or not, so the caller can give the daemon its turn between calls. */
export interface SweepPageRequest { readonly after: SweepCursor | null; readonly limit: number }
/** What one call found. `next` is null when the scan is done; a page without rows may still have a next one. */
export interface SweepPage<T> { readonly rows: readonly T[]; readonly next: SweepCursor | null }
/** The saved conditions a row meets to be looked at by a half of the stuck sweep, or to be open at all. */
export type SweepSelection = "overdue" | "claimed" | "undelivered" | "unclaimed" | "custody" | "open";
export interface OverdueSweepCandidate { qitemId: QitemId; closureRequiredAt: StoredTime }
export interface UndeliveredSweepCandidate { qitemId: QitemId; createdAt: StoredTime }
/** A custody scan row and its stored update time. */
export interface CustodySweepCandidate { qitemId: QitemId; updatedAt: StoredTime }

/** Finding facts required for stuck-sweep deduplication and resolution. */
export interface SweepFinding { qitemId: QitemId; state: string; updatedAt: StoredTime }
export interface OpenSweepFinding { qitemId: QitemId; sourceSession: string; tags: string }

/** Lifecycle frontier Queue facts, including fields absent from older stores. */
export interface LifecyclePacketFacts { destinationSession: unknown; state: unknown; blockedOn: unknown; summary: unknown; evidenceRef: unknown }
export interface LifecycleBlockerFacts { qitemId: QitemId; destinationSession: unknown; state: unknown; summary: unknown; evidenceRef: unknown }
export interface ExecutionWaveMapFact { qitemId: QitemId; body: string | null; tags: string | null }
export interface ExecutionActiveMissionFact { tags: string | null; body: string | null }

/** Queue facts for the execution view's mission binding; stored times retain their original text. */
export interface ExecutionMissionRow {
  qitemId: QitemId;
  sourceSession: string;
  destinationSession: string;
  state: string;
  tags: string | null;
  body: string | null;
  summary: string | null;
  claimedAt: StoredTime | null;
  lastHeartbeat: StoredTime | null;
  blockedOn: string | null;
  tsCreated: StoredTime;
  tsUpdated: StoredTime;
}

/** Filter applied to Queue-backed built-in views. */
export interface QueueViewOptions { rig?: string | undefined; includeFixtures: boolean; limit: number }
export interface QueueViewItem { qitemId: QitemId; sourceSession: string; destinationSession: string; state: string; updatedAt: StoredTime }
export interface RecentQueueViewItem extends QueueViewItem { priority: string; tier: string | null; body: string | null }
export interface FounderQueueViewItem extends QueueViewItem { priority: string; tier: string | null }
export interface EscalationQueueViewItem extends QueueViewItem { closureReason: string | null; closureTarget: string | null }
export interface HeldQueueViewItem extends QueueViewItem { blockedOn: string | null; body: string | null }

export interface PickupQueueViewItem { qitemId: QitemId; sourceSession: string; destinationSession: string; state: string;
  claimedAt: StoredTime; lastHeartbeat: StoredTime | null; updatedAt: StoredTime }
export interface PodLoadView { pod: string; activeCount: number }

export interface SliceMembershipShape { tablePresent: boolean; tagsPresent: boolean }
export interface SliceTaggedMembershipRow { qitemId: QitemId; tags: string | null }
export interface SliceFallbackMembershipRow { qitemId: QitemId; body: string; tags: string | null | undefined }

export interface SliceMemberCreatedTime { qitemId: QitemId; createdAt: StoredTime | null }

export interface ReviewAttentionCandidate {
  qitemId: QitemId; createdAt: StoredTime | null; updatedAt: StoredTime | null;
  destinationSession: string; state: string; priority: string | null; tier: string | null;
  tags: string | null; summary: string | null; blockedOn: string | null;
  closureRequiredAt: StoredTime | null; evidenceRef: string | null;
}
export interface WorkflowExceptionObligationCandidate { qitemId: QitemId; createdAt: StoredTime | null }
export interface WorkflowStuckExceptionCandidate { qitemId: QitemId; tags: string }
export interface FleetRigQueueRow {
  destinationSession: string; state: string; updatedAt: StoredTime | null; blockedOn: string | null;
}
export interface IdleGateCandidate {
  qitemId: QitemId;
  tags: string | null;
  tier: string | null;
  destinationTarget?: TargetNode;
}
export interface IdleGateItemFacts { state: string; blockedOn: string; claimedAt: StoredTime; blockerState: string }

export interface ReviewFrontierPacket {
  qitemId: QitemId; state: string; destinationSession: string; createdAt: StoredTime | null;
  claimedAt: StoredTime | null; closureRequiredAt: StoredTime | null;
}
export interface ReviewWorkflowExceptionCandidate {
  qitemId: QitemId; destinationSession: string; tier: string | null; createdAt: StoredTime | null; summary: string | null;
}

export interface HistoricalStuckExceptionQuery { occurrence: string; instance: string; workflow: string; recovery: string }
export interface HistoricalStuckException { qitemId: QitemId; destinationSession: string }

export interface BlockedWaiterFact { qitemId: QitemId; destinationSession: string }

export interface HandoffSuccessorWrite {
  id: QitemId; at: Instant; source: string; destination: string; priority: string; tier: string | null;
  tags: string | null; handedOffFrom: QitemId; chain: string; body: string; targetRepo: string | null;
  destinationTarget: TargetNode;
}

/** Human exchange behavior a Queue can offer. */
export type HumanExchangeFeature = "notification" | "questions" | "reply-threading";

/** An ordered delivered-update receipt and the Queue item it belongs to. */
export interface DeliveredHumanUpdateReceipt { qitemId: QitemId; deliveredAt: TimeText; receipt: string }

export type FullQueueListRecord = Extract<QueueListRecord, { projection: "full" }>;

/**
 * workspaces-pocg.9.54 (S11): domain-typed duplicate-identity refusal raised by `QueueItems`
 * adapters when inserting a queue item whose `qitemId` already exists. Keeps SQLite driver
 * error codes and table/column strings at the adapter edge (HEX-002).
 */
export class QueueItemDuplicateIdError extends Error {
  readonly qitemId: QitemId;

  constructor(qitemId: QitemId, options?: { cause?: unknown }) {
    super(`queue item ${qitemId} already exists`, options);
    this.name = "QueueItemDuplicateIdError";
    this.qitemId = qitemId;
  }
}

/** An open obligation of a seat as the parked reads need it: no body, no waiting view, no history. */
export interface OpenObligation {
  qitemId: QitemId;
  state: "pending" | "in-progress" | "blocked";
  summary: string | null;
  destinationTarget: TargetNode;
}

export interface QueueItems {
  /** Select creation-ordered stored facts in the requested projection. */
  createdItems(query: QueueListQuery, projection: "full" | "compact"): QueueListRecord[];
  /** The open items of a seat, in the order of `createdItems`, at most `limit`. */
  openObligationsOf(destinationSession: string, limit: number): OpenObligation[];
  /** Read one complete item by identity. */
  itemById(id: QitemId): FullQueueListRecord | undefined;
  /** Select delivered human-update receipts in display order. */
  deliveredHumanUpdateReceipts(limit: number, includeArchive: boolean): DeliveredHumanUpdateReceipt[];
  /** Whether this Queue offers a human exchange feature. */
  offers(feature: HumanExchangeFeature): boolean;
  /** Candidates for overdue and undelivered Queue decisions. */
  overdueCandidates(rig: string | undefined, projection: "full" | "compact"): QueueListRecord[];
  undeliveredCandidates(rig: string | undefined, projection: "full" | "compact"): QueueListRecord[];
  /** Insert a validated new item inside the caller's transaction. Throws `QueueItemDuplicateIdError` if `item.id` already exists. */
  insertCreatedItem(item: QueueItemCreation): void;
  /** Persist a validated handoff successor in the caller's transaction. Throws `QueueItemDuplicateIdError` if `successor.id` already exists. */
  insertHandoffSuccessor(successor: HandoffSuccessorWrite): void;
  /** Whether a local target has recorded lineage from this handoff source. */
  hasHandoffAdvisorySuccessor(source: QitemId, target: string): boolean;
  /** Whether the review Queue store currently exists. */
  reviewQueuePresent(): boolean;
  /** Active holder candidates in stored row order. */
  reviewHolderCandidates(states: readonly string[]): ReviewAttentionCandidate[];
  /** Recently updated inactive slice candidates, narrowed by a stored day floor. */
  reviewRecentHolderCandidates(floor: string, states: readonly string[]): ReviewAttentionCandidate[];
  /** Active tag candidates for canonical slice membership, streamed without a limit. */
  reviewSliceTagCandidates(name: string, states: readonly string[]): Iterable<string | null>;
  /** In-progress items claimed by a specific occupant generation, in database order. */
  claimsOfGeneration(generation: string): QitemId[];
  /** Blocked items waiting on this blocker, in database order. */
  blockedWaitersOf(id: QitemId): BlockedWaiterFact[];
  /** Handoff successors addressed to the given destination, in database order. */
  handoffSuccessorIdsOf(id: QitemId, destination: string): QitemId[];
  /** Move a blocked waiter to its blocker's successor. */
  retargetBlocker(id: QitemId, successor: QitemId, updatedAt: Instant): void;
  /** Resume a blocked waiter after its blocker reaches a terminal state. */
  resumeBlockedItem(id: QitemId, updatedAt: Instant): void;
  /** Clear closure metadata when an item enters an active state. */
  clearActiveClosure(id: QitemId): void;
  /** Persist one delivery nudge attempt, its raw result and the failure class decided when it was written (null unless the
   *  result is a recorded failure; workspaces-tb12y). */
  recordNudgeAttempt(id: QitemId, attemptedAt: Instant, result: string, failureClass: NudgeFailureClass | null): void;
  /** Persist the source closure of a handoff inside the caller's transaction. */
  recordHandoff(id: QitemId, state: "handed-off" | "done", updatedAt: Instant, destination: string, closureTarget: string): void;
  /** Persist one fallback route in the caller's transaction. Re-stamps `(destination_node_id, destination_node_recorded)`
   *  from `destinationTarget`. When clearClaim is true (moving an in-progress row), returns state to 'pending' and clears
   *  claimed_at, closure_required_at, and claimed_by_generation_uuid. */
  recordFallbackRoute(
    id: QitemId,
    destination: string,
    updatedAt: Instant,
    chain: string,
    resolution: string,
    destinationTarget: TargetNode,
    clearClaim?: boolean,
  ): void;
  /** Persist a validated claim or release inside the caller's transaction. */
  recordClaim(id: QitemId, at: Instant, closureRequiredAt: Instant | null, claimant: () => string | null): void;
  recordUnclaim(id: QitemId, at: Instant): void;
  /** Release one retired generation's claim inside the caller's transaction. */
  releaseGenerationClaim(id: QitemId, at: Instant): void;
  /** Persist a validated state and closure update in the caller's transaction. */
  updateStateAndClosure(id: QitemId, change: QueueStateWrite): void;
  /** Re-stamp recorded destination target provenance inside an active transaction (workspaces-ldf4.5 --adopt). */
  updateDestinationTarget(id: QitemId, destinationTarget: TargetNode, updatedAt: Instant): void;
  /** Persisted state of a wake's item, or undefined when absent. */
  wakeItemStateOf(id: QitemId): string | undefined;
  /** Active items bearing this retained pump result, in database order. */
  pumpedWakeCandidateIds(result: string): QitemId[];
  /** Keepalive frontier facts in SQLite query order, omitting missing IDs. */
  keepaliveFrontierOf(ids: readonly QitemId[]): ReviewFrontierPacket[];
  /** First historical stuck exception for the occurrence, excluding the current recovery. */
  historicalStuckExceptionOf(query: HistoricalStuckExceptionQuery): HistoricalStuckException | null;
  /** Store the accepted human answers for this Queue item. */
  setHumanAnswers(qitemId: QitemId, answers: HumanAnswers): void;
  /** Store the creation's human notification metadata. */
  setHumanIntent(qitemId: QitemId, intent: "decision" | "update" | null, detail: string | null): void;
  /** Link a creation to its prior Queue item. */
  setReplyTo(qitemId: QitemId, replyTo: QitemId): void;
  /** Store the validated questions on a human decision. */
  setHumanQuestions(qitemId: QitemId, questions: HumanQuestion[]): void;
  /** Store the creation summary for this Queue item. */
  setSummary(qitemId: QitemId, summary: string): void;
  /** Store the creation evidence reference for this Queue item. */
  setEvidenceRef(qitemId: QitemId, evidenceRef: string): void;
  /** Store the source occupant generation that minted this Queue item. */
  setMintingGeneration(qitemId: QitemId, resolve: () => string | null): void;
  /** Counts for exact Queue participants and persisted state values. */
  countDestinationState(destination: string, state: string): number;
  /** Active work for one destination, newest update first, in stable store order. */
  recentActiveIdsForDestination(destination: string, limit: number): QitemId[];
  /** Read related Queue facts from one consistent store snapshot. */
  withReadSnapshot<T>(read: () => T): T;
  countDestinationStates(
    destination: string,
    states: readonly string[],
    opts?: { readonly liveNodeId?: NodeId; readonly seatDirectory?: SeatDirectory },
  ): number;
  /** All full records currently in-progress for one destination session. */
  inProgressForDestination(destination: string): FullQueueListRecord[];
  countSource(source: string): number;
  /** Human-routed active candidates, optionally prefiltered by tag, in store order. */
  reviewAttentionCandidates(tag: string | null): ReviewAttentionCandidate[];
  /** In-progress slice work with stored deadlines before the supplied ceiling. */
  reviewOverdueCandidates(ceiling: string): ReviewAttentionCandidate[];
  /** Readable workflow-exception identities and creation times for one instance. */
  workflowExceptionObligationCandidates(instanceId: string): WorkflowExceptionObligationCandidate[];
  /** Open readable stuck-exception facts, optionally scoped to one instance. */
  workflowStuckExceptionCandidates(instanceId?: string): WorkflowStuckExceptionCandidate[];
  /** Open readable exception identities for one failed occurrence. */
  workflowFailureExceptionIds(instanceId: string, occurrenceId: QitemId): QitemId[];
  /** Newest rig-associated queue facts by stored instant, up to limit. */
  fleetRigQueueRows(rigName: string, limit: number): FleetRigQueueRow[];
  /** Claimable destination candidates in creation-instant and ID order. */
  idleGateCandidates(destination: string): IdleGateCandidate[];
  /** Material item and blocker state used by an idle-gate fingerprint. */
  idleGateItemFacts(id: QitemId): IdleGateItemFacts | null;
  /** Recorded frontier packet, including terminal states, or null if absent. */
  reviewFrontierPacketOf(id: QitemId): ReviewFrontierPacket | null;
  /** Open exception candidates in physical row order for one workflow instance. */
  reviewWorkflowExceptionCandidates(instanceId: string): ReviewWorkflowExceptionCandidate[];
  /** Active item IDs addressed to the given sessions, in ID order. When `ownedNodeIds` is non-empty,
   *  excludes rows recorded for a different destination node (`destination_node_recorded = 1 AND destination_node_id IS NOT NULL
   *  AND destination_node_id NOT IN ownedNodeIds`), while retaining rows for `ownedNodeIds`, `noLocalNode`, and unrecorded legacy rows. */
  activeIdsForDestinations(sessionNames: readonly string[], ownedNodeIds?: readonly NodeId[]): QitemId[];
  /** Recorded destination `TargetNode` provenance for the requested qitem IDs (internal read, kept off public `QueueItem` JSON). */
  destinationTargetsByIds(ids: readonly QitemId[]): ReadonlyMap<QitemId, TargetNode>;
  /** Stored creation times for selected member IDs, omitting missing rows. */
  sliceMemberCreatedTimes(qitemIds: readonly QitemId[]): SliceMemberCreatedTime[];
  /** The latest readable update instant for selected members, or null when none is readable. */
  sliceMemberLatestUpdate(qitemIds: readonly QitemId[]): Instant | null;
  /** The current Queue table shape needed by the slice membership scan. */
  sliceMembershipShape(): SliceMembershipShape;
  /** Stream slice-tag candidates in creation-instant and ID descending order. */
  sliceTaggedMembership(): Iterable<SliceTaggedMembershipRow>;
  /** Stream fallback body facts, including tags only when the schema provides them. */
  sliceFallbackMembership(tagsPresent: boolean): Iterable<SliceFallbackMembershipRow>;
  /** Claimed active or blocked Queue rows, oldest claim first. */
  pickupQueueItemsForView(opts: QueueViewOptions): PickupQueueViewItem[];
  /** Active Queue item counts grouped by destination seat. */
  podLoadForView(opts: QueueViewOptions): PodLoadView[];
  recentQueueItemsForView(opts: QueueViewOptions): RecentQueueViewItem[];
  founderQueueItemsForView(opts: QueueViewOptions): FounderQueueViewItem[];
  escalationQueueItemsForView(opts: QueueViewOptions): EscalationQueueViewItem[];
  heldQueueItemsForView(opts: QueueViewOptions): HeldQueueViewItem[];
  /** Mission-bound queue rows in store order, using the supplied LIKE patterns for tags and body. */
  executionMissionRows(likes: readonly string[]): ExecutionMissionRow[];
  /** Mission-bound candidate identities, newest created instant first and ID descending for ties. */
  executionMissionCandidateIds(likes: readonly string[]): QitemId[];
  /** A lifecycle frontier packet's saved facts, or null when absent. */
  lifecyclePacketOf(qitemId: QitemId): LifecyclePacketFacts | null;
  /** The lifecycle blocker projection, or null when absent. */
  lifecycleBlockerOf(qitemId: QitemId): LifecycleBlockerFacts | null;
  /** Wave-map rows matching mission references in newest-created store order. */
  executionWaveMaps(missions: readonly string[]): ExecutionWaveMapFact[];
  /** In-progress facts for default mission selection, newest-updated first. */
  executionActiveMissionRows(): ExecutionActiveMissionFact[];
  /** Whether a seat or ID names a successor linked to the source item. */
  hasSweepSeatSuccessor(sourceQitemId: QitemId, target: string): boolean;
  /** IDs of matching candidate successors with unreadable lineage, sorted by ID. */
  unreadableSweepSeatSuccessors(sourceQitemId: QitemId, target: string): QitemId[];
  /** The best existing finding for a dedup tag, or null. */
  sweepFindingByDedupTag(dedupTag: string): SweepFinding | null;
  /** Open finding rows, including raw tags for the sweep to inspect. */
  openSweepFindings(findingTag: string, page: SweepPageRequest): SweepPage<OpenSweepFinding>;
  /** In-progress items with a closure deadline, before the domain decides whether it has passed. */
  overdueSweepCandidates(page: SweepPageRequest): SweepPage<OverdueSweepCandidate>;
  /** In-progress items carrying a non-null claim, in store order. */
  claimedSweepCandidates(page: SweepPageRequest): SweepPage<QitemId>;
  /** Active items with a failed wake or a delivery history, before the domain decides whether they were delivered. */
  undeliveredSweepCandidates(page: SweepPageRequest): SweepPage<UndeliveredSweepCandidate>;
  /** Pending, unclaimed destination items without a failed wake, in store order. */
  unclaimedSweepCandidates(page: SweepPageRequest): SweepPage<QitemId>;
  /** Open dangling-finding raw tag text; malformed text remains visible to the caller. */
  openDanglingSweepTagTexts(prefix: string, page: SweepPageRequest): SweepPage<string>;
  /** Closed items changed on or after a day whose custody may be open, before the domain time-window decision. */
  custodySweepCandidates(boundDay: string, page: SweepPageRequest): SweepPage<CustodySweepCandidate>;
  /** Whether one item meets the saved conditions of a selection now: the same conditions as the scan of that name. */
  isSweepCandidate(selection: SweepSelection, qitemId: QitemId): boolean;
  /** Damaged tag lists matching all quoted tags, optionally excluding a tag and limiting states. */
  damagedTaggedItems(query: DamagedTagQuery): DamagedTaggedItem[];
  /** Replace the saved tags of a wake aggregate on the Queue connection. */
  replaceWakeAggregateTags(qitemId: QitemId, tags: readonly string[]): void;
  /** Distinct refused work with open obligations or an open prompt recovery, in store order. */
  promptRefusalCandidates(refusedPrefix: string, alertTag: string): PromptRefusalCandidate[];
  /** Whether a terminal prompt disposition carries both exact tags. */
  hasClosedPromptDisposition(alertTag: string, episodeTag: string): boolean;
  /** Open items carrying the prompt aggregate tag, in store order. */
  openPromptAggregateIds(alertTag: string): QitemId[];
  /** Find the existing active provider usage blocker by its tags or producer/body evidence. */
  usageLimitBlockerId(blockerTag: string, poolTag: string, producer: string, bodyLead: string): QitemId | null;
  /** Active wake escalations in the store's order, including raw tags. */
  openWakeEscalationAggregates(tag: string): OpenWakeEscalation[];
  /** Count active wake escalations using the store's tag match. */
  openWakeEscalationCount(tag: string): number;
  /** The first active escalation with the given dedup tag, or null. */
  openWakeEscalationId(dedupTag: string): QitemId | null;
  /** Whether a recovery carries the prompt tag and its producer recorded the exact retirement note. */
  isRetiredPromptRecovery(qitemId: QitemId, promptTag: string, retirementNote: string): boolean;
  /** Recovery disposition facts for an item, or null if it is absent. */
  recoveryDispositionOf(qitemId: QitemId): QueueRecoveryDisposition | null;
  /** The item's waiting backstop facts, or null when the item does not exist. */
  wakeBackstopItemOf(qitemId: QitemId): WakeBackstopItem | null;
  /** Pending, unclaimed handed-off items eligible for wake-ladder examination, in store order. */
  pendingHandedOffWakeCandidates(): QitemId[];
  /** Rows whose tags hold the tag. Readable tags: the store may give only the row findQueueRecovery prefers among them (open first, then newest
   *  updated, a time that cannot be read last, then the last id in the store's own order). Unreadable tags: every row whose text holds it. */
  recoveryCandidatesOf(tag: string, readable: boolean): QueueRecoveryCandidate[];
  failedWakeAttemptOf(qitemId: QitemId): StoredTime | null;
  /** Claimed in-progress items with failed parked-owner wake delivery, in store order. */
  parkedOwnerWakeFailureCandidates(): QitemId[];
  /** Context facts for an item, or null when it does not exist. */
  postureContextOf(qitemId: QitemId): QueuePostureContext | null;
  /** Creation snapshots for the selected item IDs; missing IDs are omitted. */
  storySnapshotsOf(qitemIds: QitemId[]): QueueStorySnapshot[];
  /** Distinct source/destination pairs for the selected item IDs; empty input has no pairs. */
  sessionPairsOf(qitemIds: QitemId[]): QueueSessionPair[];
  /** Message facts for an existing item, or null when it does not exist. */
  messageOf(qitemId: QitemId): QueueMessage | null;
  /** Active queue item IDs, newest creation instant first and ID descending on ties, bounded by limit. */
  activeIdsNewestFirst(limit: number): QitemId[];
  /** Active items for these destinations, newest first; an empty input returns no rows.
   *  When `liveNodeBySession` is supplied, excludes rows whose recorded TargetNode is a prior/replaced
   *  node for that session (`isPriorNodeDestination`), applying `limit` after filtering. */
  currentInProgressForSessions(
    sessionNames: string[],
    limit?: number,
    liveNodeBySession?: ReadonlyMap<string, NodeId>,
  ): CurrentQueueItem[];
  /** Throws if the queue item store cannot be queried; an empty store is valid. */
  assertStoreQueryable(): void;
  /** Open dependents, newest first, with the 101st retained to signal truncation. */
  openDependentsOf(qitemId: QitemId): OpenQueueDependent[];
  /** The item's waiting facts; null when there is no such item. */
  waitingItemOf(qitemId: QitemId): WaitingItem | null;
  /** Handover timestamp for a node (used for wake-ladder post-swap grace); null when absent. */
  nodeHandoverAt(nodeId: NodeId): StoredTime | null;
}
