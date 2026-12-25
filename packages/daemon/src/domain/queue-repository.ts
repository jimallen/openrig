import { setOff } from "./active-occupant.js";
import { storedClassForNudgeResult, wakeEndedEvidenceOf, type NudgeFailureEvidence } from "./nudge-failure-class.js";
import { TargetNodeAdmissionError, targetNode, targetNodeAtAdmission, type TargetNode, settleRetiredTarget, type MessageHandOff, markableIdPart, type MessageObligations, type SeatDirectory, isNonSeatSender, replacementReturnFields, admitSteeredWake } from "./seat-messaging/ports.js";
import { listingWakeAttempts, readWakeLadderBackstop, wakeAttemptReader, type WakeAttemptReader } from "./queue-wake-ladder.js";
import { createHash } from "node:crypto";
import { noHumanRegistry, resolveRegisteredHumanAddress, type LoadResult, resolveExternal, classifyDestination, terminalTransportFor, type DestinationClass } from "./gateway/ports.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { OwnerNotificationLevel, QueueTransition, QueueTransitions, RecentQueueTransitionScope } from "./queue-transition-log.js";
import type { QueueTransitionTelemetry } from "./finite-telemetry.js";
import type { QueueEventJournal, QueuePorts } from "./queue-ports.js";
import { WAKE_INTENT_PREFIX, daemonOutboxIdAuthority, isUnconfirmedHcSend, labelForTmuxSend, type DaemonOutboxIdAuthority, type DeliveryCustody, type OutboxCustody, type OutboxOutcomeLabel, type SeatMessageClass } from "./outbox-handler.js";
import { CLAIM_ADOPTED_NOTE_PREFIX, CLAIM_TRANSITION_NOTE, derivePickup, type PickupReceipt, classifyDestinationNodeViaDirectory, isPriorNodeDestination, listingDestinationClassifier, splitByDestinationNode, type DestinationClassifier, type DestinationNodeStatus, type QueueDestinationNodeMeta, deriveCrossHostSuccessorId, inheritHandoffSuccessor, planCrossHostHandoff, type HandoffSuccessorFields, type HandoffSuccessorOverrides, readWaitingView, type WaitingView, type WaitingActivityReader, renderQueueFallbackNudge, renderQueueHandoffNudge, USAGE_LIMIT_BLOCKER_TAG, type QueueWakes, type ParkWakeStatus, armQueueWait, backOffQueueWait, refreshQueueWaits, evaluateQueueWait, retargetQueueWait, QUEUE_STATES, TERMINAL_QUEUE_STATES, isOpenState, isTerminalState, type QueueState, type FallbackActor, decideTargetRepo, type SourceWorkspaces } from "./queue/ports.js";
import { isQueueWait } from "./watchdog-due.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import type { NodeId } from "./node-id.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
export { deriveCrossHostSuccessorId };
import { QueueItemDuplicateIdError, type OpenObligation, type QueueItems, type QueueListRecord } from "./queue-items.js";
import { wrapPaneEnvelope } from "../lib/pane-envelope.js";
import { inertStartupText } from "./packet-text.js";
import { getSelfHostId } from "./hosts/ports.js";
import { parseSessionName, isHumanSeatSessionRef } from "./session-name.js";
import { parseReplyToChoice, formatReplyToChoice, describeReplyToFallback, REPLY_TO_CHOICE_ACTOR, type ReplyToChoice } from "./reply-to-choice.js";
import type { SeatAttachmentQuery } from "./seat/ports.js";
import {
  computeClosureRequiredAt,
  validateClosure,
  type ClosureReason,
} from "./hot-potato-enforcer.js";
import { isHumanSeatSession, validateHumanPark, validateHumanRoute } from "./human-route-enforcer.js";
import type { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import { RowColumnReader } from "./unreadable-row.js";
import { namedRows, nameRowsThrottled } from "./named-rows.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import { parseHumanQuestions, decodeStoredHumanQuestions, decodeHumanAnswers, unansweredQuestions, describeTypedReplyPlacement, type HumanQuestion, type HumanAnswers, type TypedHumanReply, type RecordHumanAnswerResult } from "./human-questions.js";
import type { UnmatchedDestinationSeat } from "./seat-destination.js";

/**
 * OF-169: a queue nudge is a system sender whose pane envelope (From/To lines, built from session names the caller
 * supplied) is system text, so the two names lose C0/C1 controls except TAB/LF/CR. The BODY is untouched: a
 * `bodyOverride` is the sender's own words (the resolve verb's decision text) and keeps what the person wrote, as
 * `rig send` does; the default body is already one safe line (`boundSummary`). SessionTransport.send is unchanged.
 */
function wrapNudgeEnvelope(sender: string | undefined, recipient: string, body: string, meta: Parameters<typeof wrapPaneEnvelope>[3]): string {
  return wrapPaneEnvelope(sender === undefined ? undefined : inertStartupText(sender), inertStartupText(recipient), body, meta);
}

import { instantOf, storedInstantMs, storedInstantOf, timeTextOf, type Instant, type Clock } from "./time-values.js";
import type { PolicyEvaluation } from "./policies/ports.js";
// The state vocabulary and the terminal set live in queue-states.ts (workspaces-xmly); this module re-exports them for its importers.
export { QUEUE_STATES, TERMINAL_QUEUE_STATES, isTerminalState };
export type { QueueState };

/** 0.5.1-53 — the ACTIVE (still-progressing) states. A blocker is "live" iff active; any other
 *  state (done/handed-off/canceled/denied/failed) means the block will never lift. This is DISTINCT
 *  from the archiver's TERMINAL_QUEUE_STATES (done/handed-off) — a narrower concept — so it is named
 *  separately and derived from QUEUE_STATES (the `satisfies` guard fails if a state is removed). */
export const ACTIVE_QUEUE_STATES: readonly ["pending", "in-progress", "blocked"] = ["pending", "in-progress", "blocked"] as const satisfies readonly QueueState[];
export function isBlockerLive(state: string): boolean {
  return (ACTIVE_QUEUE_STATES as readonly string[]).includes(state);
}

/** workspaces-d8uw2 (F501): enforce admitSteeredWake inside the QueueRepository aggregate on every entry point. */
function assertSteeredWake(input: { steer?: unknown; nudge?: unknown }): void {
  const refusal = admitSteeredWake(input);
  if (refusal === "invalid_steer_type") throw new QueueRepositoryError("invalid_steer", "steer must be true or false");
  if (refusal === "steer_without_wake") throw new QueueRepositoryError("invalid_steer", "steer needs a wake, and nudge: false sends none");
}

/** The human-attention rule, owned here and nowhere else (workspaces-43k2.13): a request addressed to a human-class seat,
 *  or a row blocked on one, unless it is an explicit update (informational, never an obligation). A tier label alone
 *  never makes a row human attention. The state filter is the caller's: the attention listing runs this same function
 *  in SQL (`is_human_attention`, registered by sqliteQueuePorts) before its LIMIT, over the states it was asked for. */
export function isHumanAttention(item: {
  humanIntent?: string | null;
  state?: string;
  destinationSession: string;
  blockedOn?: string | null;
}): boolean {
  if (item.humanIntent === "update") return false;
  if (isHumanSeatSessionRef(item.destinationSession)) return true;
  return item.state === "blocked" && isHumanSeatSessionRef(item.blockedOn ?? "");
}

/** #96 — a Slack reply routes to the item that owns the thread root, so a later update may
 *  share that thread only while no reply there could answer a human decision. Deliberately
 *  BROADER than what makeHumanReplyResolver resolves today (it errs toward posting top-level): any
 *  active human-destined decision, or a row blocked on any human-class seat right now. A
 *  resolved park returns to in-progress; blocked_on alone (which the resolve verb documents
 *  keeping as provenance) is never a live gate. It is human attention while the row is still open. */
export function hasLiveHumanGate(item: {
  humanIntent?: string | null;
  state: string;
  destinationSession: string;
  blockedOn: string | null;
}): boolean {
  return isHumanAttention(item) && isBlockerLive(item.state);
}

const AUTO_UNPARK_WAKE_TAG = "queue:auto-unpark:blocker";
const AUTO_UNPARK_BLOCKER_TAG_PREFIX = "queue:auto-unpark:blocker-ref:";

/** 0.5.1-53 Atom 1a — typed non-qitem gate blocker prefixes. A park may be gated on a fold / auth /
 *  external condition that is NOT a qitem and NOT a human seat; these prefixes make such a gate a
 *  first-class, compact-visible, downstream-classifiable blocker (the ruling detail rides a transition). */
export const TYPED_GATE_BLOCKER_PREFIXES = ["fold:", "auth:", "external:"] as const;
export function typedGateBlockerPrefix(value: string): string | null {
  return TYPED_GATE_BLOCKER_PREFIXES.find((p) => value.startsWith(p)) ?? null;
}
/** A well-formed typed gate blocker: a recognized prefix AND a non-empty gate body. */
export function isTypedGateBlocker(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const p = typedGateBlockerPrefix(value);
  return p != null && value.slice(p.length).trim().length > 0;
}

/**
 * #165: a claim is the destination acting on the row, which is stronger evidence than
 * the wake send could get. While the row is claimed, an unconfirmed wire result
 * (`delivered-ack-pending` or `indeterminate:*`) is presented as `claimed`. The stored
 * result is never rewritten, so a re-wake or an unclaim reads the wire result again.
 */
export function presentedNudgeResult(wireResult: string | null, claimedAt: string | null): string | null {
  if (!claimedAt || wireResult === null) return wireResult;
  if (wireResult === "delivered-ack-pending" || wireResult === "native-ack-pending" || wireResult.startsWith("indeterminate:")) return "claimed";
  return wireResult;
}

export const QUEUE_PRIORITIES = ["routine", "urgent", "critical"] as const;
export type QueuePriority = (typeof QUEUE_PRIORITIES)[number];

export interface QueueItem {
  qitemId: QitemId;
  tsCreated: string;
  tsUpdated: string;
  sourceSession: string;
  destinationSession: string;
  state: QueueState;
  priority: QueuePriority;
  tier: string | null;
  /** OPR.0.5.6.14 — the delivery LEDGER verdict for gateway-routed rows
   *  (posted / transport-failed / never-posted), derived from the row's own
   *  transitions. Pane-bound rows carry null — the field never lies about a
   *  class it does not govern. Populated on getById and findUndelivered. */
  deliveryOutcome?: "posted" | "transport-failed" | "never-posted" | null;
  /** The undelivered surface's class for ledger-derived entries (the route
   *  prefers this over the nudge-literal regex when present). */
  deliveryFailureClass?: string;
  /** Exact gateway receipt/error evidence for an undelivered ledger verdict. */
  deliveryFailureDetail?: string;
  tags: string[] | null;
  /** OF-117: set on a row served by a listing when some of its saved JSON columns (tags, chain_of_record, human_questions,
   *  human_answers) are not readable. Those fields read as null BECAUSE of that, not because none were recorded. Reads a
   *  decision rests on refuse (UnreadableRowError) instead of serving the row. */
  unreadable?: string[];
  blockedOn: string | null;
  /** S04 — the DERIVED pickup receipt (unclaimed/working/stalled-after-claim/parked/terminal).
   *  Never stored: computed at projection time from state + claimed_at + the transition log
   *  + heartbeat; a closed row is terminal, never stalled. */
  pickup?: PickupReceipt;
  waiting?: WaitingView;
  handedOffTo: string | null;
  handedOffFrom: string | null;
  expiresAt: string | null;
  chainOfRecord: string[] | null;
  body: string;
  /** Explicit human delivery intent; null/omitted preserves legacy decisions. */
  humanIntent?: "decision" | "update" | null;
  /** One authored supplemental thread reply; the body remains a complete brief. */
  humanDetail?: string | null;
  /** #96 — the earlier qitem whose Slack thread this update posts into; null = own root. */
  replyTo?: QitemId | null;
  /** #96 — set on full reads of a replyTo row: why delivery posted top-level instead
   *  (e.g. `root-missing`), or null when it threaded / has not been delivered. */
  replyToFallback?: string | null;
  /** #193 — structured questions on a decision (clickable options in Slack). */
  humanQuestions?: HumanQuestion[] | null;
  /** #193 — answers recorded from clicks, questionId → optionId; null until the first click. */
  humanAnswers?: HumanAnswers | null;
  /** Short human-readable subject; null for callers that omit it. */
  summary: string | null;
  /** OPR.0.4.4.19 FR-5 — pointer to the durable artifact a human judges
   *  (convention C3). NULL for all non-human-routed items (BR-1); required
   *  at the domain write path only when the §5 predicate is true. */
  evidenceRef: string | null;
  /** Present only on compact list rows, which omit these fields entirely so omitted content
   *  can't be mistaken for an empty value. Full reads never carry this marker. */
  fieldsElided?: (typeof COMPACT_ELIDED_FIELDS)[number][];
  closureReason: ClosureReason | null;
  closureTarget: string | null;
  /** Reporting only: local absence never proves a foreign successor is missing.
   * A matching local row suppresses it; this is not a continuing-custody check. */
  handoffAdvisory?: {
    status: "unverified";
    target: string;
    reason: "no-live-local-successor";
    message: string;
  };
  closureRequiredAt: string | null;
  claimedAt: string | null;
  lastNudgeAttempt: string | null;
  /** #165: the wake result as presented. A claimed row whose wire result was never
   *  confirmed (`delivered-ack-pending`, `indeterminate:*`) reads `claimed`; see
   *  `lastNudgeWireResult` for the result as recorded. */
  lastNudgeResult: string | null;
  /** #165: the wake send's result exactly as recorded, never rewritten by a claim. */
  lastNudgeWireResult: string | null;
  lastHeartbeat: string | null;
  resolution: string | null;
  /** PL-007 Workspace Primitive — typed repo scope for the qitem. Validated
   *  by the route layer against the source rig's RigSpec.workspace.repos[].
   *  Null when the task is unambiguously the rig's default_repo or
   *  ambiguity is absent. Stored as a dedicated TEXT column (migration 038). */
  targetRepo: string | null;
}

/**
 * Async transport contract — exists in this domain module so QueueRepository
 * can do durable+waking handoffs (Phase A contract: queue create / handoff /
 * handoff-and-complete are nudging by default unless caller opts out).
 *
 * The wired-in implementation is `SessionTransport` (packages/daemon/src/
 * domain/session-transport.ts), but the repository depends only on this
 * minimal shape so test code can supply a stub.
 */
export interface QueueNudgeTransport {
  deliveryTarget?(session: string): import("./seat-delivery-guard.js").GuardTarget | null;
  retentionTarget?(session: string): import("./seat-delivery-guard.js").GuardTarget | null;
  send(
    sessionName: string,
    // (h): stampISO threads the nudge's compose time so the transport's delivered-latency calc can
    // measure the wait for a handoff nudge too (the real impl is SessionTransport, which accepts it).
    text: string,
    opts?: { verify?: boolean; stampISO?: string; actorSession?: string | undefined; committedOutboxIds?: string[] | undefined; deliveryCustody?: DeliveryCustody | undefined; deliveryId?: string | undefined; daemonIdAuthority?: DaemonOutboxIdAuthority | undefined; auditPointer?: string; messageClass?: SeatMessageClass; freezeBody?: boolean; expectedNodeId?: import("./node-id.js").NodeId | undefined }
  ): Promise<{ ok: boolean; sent?: boolean; verified?: boolean; error?: string; reason?: string; outcome?: string; path?: "native" | "hc"; hcPending?: unknown }>;
}

export interface QueueCreateInput {
  qitemId?: QitemId | undefined;
  sourceSession: string;
  destinationSession: string;
  body: string;
  priority?: QueuePriority | undefined;
  tier?: string | undefined;
  tags?: string[] | undefined;
  expiresAt?: string | undefined;
  chainOfRecord?: string[] | undefined;
  /** 0.5.1-53 Atom 2b — supersession back-link. When this qitem is the SUCCESSOR of a
   *  cancel-and-replace (the original recorded state=canceled + closure_reason=superseded +
   *  closure_target=<this>), handedOffFrom records the original so the successor is traversable
   *  back to what it replaced — the same lineage primitive handoff-and-complete already sets,
   *  now reachable from the raw create path so a supersession is not an unlinked orphan pair. */
  handedOffFrom?: string | null;
  /** PL-007 — typed repo scope for this qitem. Route validates against
   *  source rig's workspace.repos[]; unknown names rejected upstream. */
  targetRepo?: string | null | undefined;
  /** Explicit human delivery intent; omission preserves legacy decisions. */
  humanIntent?: "decision" | "update" | null | undefined;
  /** Explicit supplemental thread content, never an automatic split of the primary body. */
  humanDetail?: string | null | undefined;
  /** #96 — post this update into the named earlier qitem's Slack thread. Updates only; if
   *  that thread can't be used (e.g. a live human gate, see hasLiveHumanGate), it posts
   *  top-level and the row records why. */
  replyTo?: QitemId | null | undefined;
  /** #822 — Slack inbound only: the item whose OpenRig thread a person's reply was typed in.
   *  Stored as this row's replyTo, so an update that answers this row (--reply-to it) walks on
   *  to that thread. It never steers this row's own posts: delivery reads replyTo on updates
   *  only. An item that does not exist is dropped, never a reason to lose the message. */
  inboundReplyTo?: QitemId | null;
  /** #193 — 1–4 structured questions; accepted only with humanIntent "decision". */
  humanQuestions?: HumanQuestion[] | null | undefined;
  summary?: string | null | undefined;
  /** OPR.0.4.4.19 FR-5 — optional durable-artifact pointer. Persisted when
   *  present; required at the domain layer only for human-routed items. */
  evidenceRef?: string | null | undefined;
  /**
   * R1 fix (PL-004 Phase A revision): Phase A is durable + waking by default.
   * When true (or omitted), the repository nudges the destination after the
   * create transaction commits and persists last_nudge_attempt + last_nudge_result.
   * Operators opt out with `nudge: false` for cold-queue cases.
   */
  nudge?: boolean | undefined;
  /** workspaces-mn5k: the wake goes as an urgent seat message, so a working Codex seat takes it inside its current turn. Only the sender
   *  names it; the item's priority never does. Needs a wake: with `nudge: false` there is none to steer. */
  steer?: boolean;
  /** P21 §4 era-stamp: the route passes `transport:v1` (sourceSession derived from the transport
   *  header chokepoint). Threaded onto the 'created' transition; absence = claimed-era. */
  identityProvenance?: string | null;
}

export interface QueueUpdateInput {
  qitemId: QitemId;
  actorSession: string;
  state?: QueueState | undefined;
  /** Explicit acknowledgment for a deliberate terminal → active repair. */
  reopen?: boolean | undefined;
  /** workspaces-ldf4.5 (Option 3b): explicitly adopt a prior-node qitem onto the current live node. */
  adopt?: boolean;
  /**
   * workspaces-ldf4.5 (F1/F2): set ONLY by daemon-internal background/infrastructure callers
   * (stuck sweep, wake ladder, watchdog, delivery deferral, slack subsystem, health diagnosis
   * evaluation, workflow runtime commits) so they can annotate/retire prior-node rows without
   * string-matching actorSession. NEVER accepted over HTTP and NEVER inferred from actor spelling.
   */
  viaDaemonInternal?: boolean;
  /**
   * OPR.0.4.6.WF3 FR-6 — set ONLY by the workflow domain's own write
   * paths (projector close, route close): they hold the frontier
   * invariant, so the close-path guard exempts them. Not a security
   * boundary — a correctness foot-gun guard (pm ruling: prevention).
   */
  viaWorkflowVerb?: boolean;
  transitionNote?: string | undefined;
  closureReason?: string | undefined;
  closureTarget?: string | undefined;
  /**
   * PL-004 Phase D extension: when set, persists the queue_items.handed_off_to
   * column. Used by workflow-projector for state=handed-off transitions so
   * the canonical "next owner" pointer is recoverable from queue state alone.
   * Optional to preserve backward compatibility with existing update() callers.
   */
  handedOffTo?: string | undefined;
  /**
   * PL-004 Phase D extension: when set, persists the queue_items.blocked_on
   * column. Used by workflow-projector for state=blocked transitions so the
   * blocker reference (qitem id, gate name) is recoverable from queue state.
   */
  blockedOn?: string | undefined;
  /** OPR.0.5.5.03 — park continuation. Exactly one explicit wake form may
   *  accompany a blocked transition; a live qitem blocker is inferred. */
  wakeWatchdogId?: string | undefined;
  wakeAfterSeconds?: number | undefined;
  /** Internal opt-in to repeating, event-first park reminders. Evidence is
   * compared structurally; an acknowledgment note is never progress. */
  wakeMaxSeconds?: number | undefined;
  wakeProgressEvidence?: Record<string, unknown> | undefined;
  /** Internal caller-supplied text for an atomic timer. Public queue routes do
   *  not expose this; workflow projection uses it to re-present the exact
   *  occurrence-bound continuation action instead of a generic reminder. */
  wakeMessage?: string | undefined;
  /**
   * OPR.0.4.4.19 FR-6 — park-time inputs. summary + evidence_ref are
   * updatable with any state change, not create-only: `rig queue block
   * --summary --evidence-ref` persists them onto the EXISTING item so the
   * attention query + Packet 2 read them, and a done close leaves its
   * artifact on the finished row. A human-seat park still requires them.
   * A blank value is not stored (it would erase the row's subject or
   * evidence link); the update route reports any value
   * the stored row doesn't carry, so a caller never believes it was saved.
   */
  summary?: string | null | undefined;
  evidenceRef?: string | null | undefined;
  /** P21 §4 era-stamp: the route passes `transport:v1` (actorSession derived from the transport
   *  header chokepoint). Threaded onto the transition; absence = claimed-era. */
  identityProvenance?: string | null;
  /** System-owned ceremony kind. Never exposed as a free-form route field. */
  ownerNotificationKind?: "human-decision-resolved";
}

export interface QueueHandoffInput {
  qitemId: QitemId;
  fromSession: string;
  toSession: string;
  body?: string | undefined;
  transitionNote?: string | undefined;
  priority?: QueuePriority | undefined;
  tier?: string | undefined;
  tags?: string[] | undefined;
  /** Default true; nudge the destination after the close+create transaction. */
  nudge?: boolean | undefined;
  /** workspaces-mn5k: the wake goes as an urgent seat message, so a working Codex seat takes it inside its current turn. Only the sender
   *  names it; the item's priority never does. Needs a wake: with `nudge: false` there is none to steer. */
  steer?: boolean;
  /** PL-007 — typed repo scope for the new qitem. When omitted, the new
   *  qitem inherits the source's targetRepo. */
  targetRepo?: string | null | undefined;
  /** OPR.0.4.1.18 — optional ~1–2 sentence summary for the NEW qitem. NOT
   *  inherited from the source (a handoff authors its own summary); omitted
   *  → NULL → Story degrade. */
  summary?: string | null | undefined;
  /** OPR.0.4.4.19 FR-5 — optional durable-artifact pointer for the NEW qitem.
   *  NOT inherited from the source (same authorship semantics as summary). */
  evidenceRef?: string | null | undefined;
  /** P21 §4 era-stamp: the route passes `transport:v1` (fromSession derived from the transport
   *  header chokepoint). Threaded onto both the source-close and new-item transitions. */
  identityProvenance?: string | null;
}

/**
 * Like {@link QueueHandoffInput} but the source qitem is closed as `done`
 * (terminal) instead of `handed-off` (intermediate). Use when the source seat
 * is fully complete with the work and the new qitem is the canonical
 * follow-on. Closure_reason is recorded as `handed_off_to` and the new qitem
 * is created in the same atomic transaction.
 */
export type QueueHandoffAndCompleteInput = QueueHandoffInput;

/** Result of a handoff executed inside a caller-owned SQLite transaction (workspaces-q0ygw.3.3). */
export interface QueueHandoffTransactionResult {
  readonly closed: QueueItem;
  readonly created: QueueItem;
  readonly persistedEvents: PersistedEvent[];
  readonly wakeIntentOutboxId: string | null;
}

export interface QueueClaimInput {
  qitemId: QitemId;
  destinationSession: string;
  /** P21 §4 era-stamp: the route passes `transport:v1` (destinationSession derived from the
   *  transport header chokepoint). Threaded onto the claim transition; absence = claimed-era. */
  identityProvenance?: string | null;
  /** workspaces-ldf4.5 (Option 3b): explicitly adopt a prior-node qitem onto the current live node. */
  adopt?: boolean;
}

export interface QueueListOptions {
  /** Exact tag selection before the result bound (used by diagnostic occurrences). */
  tag?: string;
  destinationSession?: string | undefined;
  sourceSession?: string | undefined;
  state?: QueueState | QueueState[] | undefined;
  /** PL-007 — filter qitems by target_repo. Exact match. */
  targetRepo?: string | undefined;
  limit?: number | undefined;
  asSession?: string | undefined;
  compact?: boolean;
  rig?: string | undefined;
  activeOnly?: boolean;
}

export class QueueRepositoryError extends Error {
  readonly code: string;
  readonly meta: Record<string, unknown> | undefined;
  constructor(code: string, message: string, meta?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.meta = meta;
  }
}

/** OPR.0.4.6.WF5 (guard-named fix shape): exported so the workflow
 *  domain can PREALLOCATE a gate packet's id — the class-(c) exception
 *  identity tags need occurrence:<gatePacketId> ON the packet at create
 *  (one item, tagged in its own create — never a second item, never a
 *  post-create tag rewrite). The queue still mints ids for every caller
 *  that does not preallocate. */
/** What a wake's `last_nudge_result` says when no write happened: a durable row holds it, either the typing guard's or the pump's. */
export function retainedNudgeResult(reason: string | undefined): string {
  return reason === "handed_to_pump" ? PUMP_NUDGE_RESULT : "retained:typing_guard";
}

const PUMP_NUDGE_RESULT = "retained:pump";
/** The fixed id of a plain nudge. */
const PLAIN_NUDGE_PREFIX = "guard-nudge-";

/** A queue item's wake: its id carries the item's id, put into the alphabet a gate marker carries, since a caller may choose the item's id
 *  (`rig queue create --id`). Outside it the transport sends the wake past the pump (workspaces-d7l). Readers find the item by the row's
 *  `audit_pointer`, never by this id. */
export function wakeIntentIdOf(qitemId: QitemId): string {
  return `${WAKE_INTENT_PREFIX}${markableIdPart(qitemId)}`;
}

/** Stable per-message return identity: retries must address the same queue item. */
export function returnQitemId(id: string): QitemId {
  return mintQitemId(`qitem-returned-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`);
}

export function hasReturnQueue(sender: string): boolean {
  if (isNonSeatSender(sender)) return false;
  return /^[^@\s]+@[^@\s]+$/.test(sender) && !sender.endsWith("@system") && sender !== "daemon@kernel";
}

/** A wake the pump has. `open`: it goes on, whatever the ladder does. */
export type PumpedWake =
  | { readonly kind: "open"; readonly nudgeResult: string; readonly sinceMs: number }
  | { readonly kind: "received"; readonly nudgeResult: "verified" }
  | { readonly kind: "ended"; readonly nudgeResult: string; readonly failure: NudgeFailureEvidence };

export function newQitemId(at: Instant): QitemId {
  const ts = at.replace(/[-:T.Z]/g, "").slice(0, 14);
  const hex = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return mintQitemId(`qitem-${ts}-${hex}`);
}

/** The retained next owner must describe this closure, not a handoff before a reopen. */
export function matchesRecordedHandoffTarget(
  qitemId: QitemId, handedOffTo: string | null, closureTarget: string | null,
): boolean {
  if (!handedOffTo || !closureTarget) return false;
  if (closureTarget === handedOffTo) return true;
  // Cross-host re-drives preserve the pre-convention member@rig@host target.
  const legacy = /^(.+)@([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(closureTarget);
  if (legacy?.[1] === handedOffTo) return true;
  const foreign = /^(qitem-[^@]+)@([^@]+)$/.exec(closureTarget);
  return foreign?.[2] !== undefined && foreign[1] === deriveCrossHostSuccessorId(qitemId, handedOffTo, foreign[2]);
}

/**
 * L3 — Queue repository. Owns CRUD over `queue_items` plus the wired-in
 * append-only transition log and hot-potato strict-rejection contract.
 *
 * Pattern mirrors `chat-repository.ts` (single class, atomic transactions,
 * persist-event-then-notify). Cross-rig validation hook is `validateRig` —
 * Phase A wires no-op; Phase B can plug in the rig registry to reject
 * phantom-rig destinations. POC compatibility: `qitem_id` shape preserved.
 */
// Reduced column set for compact rows. `list`, `findOverdue` and `findUndelivered` all select it
// (including the optional summary) and pass each row through compactRow, so
// the compact projection is one thing: present text is shown, and what isn't selected is left out
// and named in fieldsElided, never backfilled as empty.
const COMPACT_ELIDED_FIELDS = [
  "body", "evidenceRef", "humanDetail", "waiting", "chainOfRecord", "replyTo", "humanQuestions", "humanAnswers",
] as const;

/** A compact listing row: the elided fields are absent, not empty, and `fieldsElided` names them. */
export type CompactQueueItem = Omit<QueueItem, (typeof COMPACT_ELIDED_FIELDS)[number] | "fieldsElided"> & {
  fieldsElided: (typeof COMPACT_ELIDED_FIELDS)[number][];
};

/** What the rows of one synchronous listing read once between them, never per row. */
interface ListingReads { readonly classify: DestinationClassifier; readonly attemptsSince: WakeAttemptReader }

/** OF-117: `damage` "mark" serves a row whose saved JSON column is damaged flagged `unreadable` (the listing routes and the stuck
 *  sweep, which names the row and moves on); the default "refuse" throws UnreadableRowError for the first damaged row. */
interface FindOverdueOptions { now?: string; rig?: string | undefined; limit?: number | undefined; compact?: boolean; damage?: "refuse" | "mark" }
interface FindUndeliveredOptions { rig?: string | undefined; limit?: number | undefined; compact?: boolean; damage?: "refuse" | "mark" }

const ISO_OFFSET_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?[+-](\d{2}):(\d{2})$/;

/** Legacy closure-overdue dedupe normalizes canonical ISO, no-ms ISO, SQLite UTC, and valid ISO-8601 UTC-offset spellings
 *  to canonical UTC Instant (matching SQLite julianday parity on offset claim times while leaving empty/unparseable null). */
function legacyClaimSinceInstant(text: string): Instant | null {
  const stored = storedInstantOf(text);
  if (stored !== null) return stored;
  const match = ISO_OFFSET_INSTANT.exec(text);
  if (!match) return null;
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const mi = Number(match[5]);
  const s = Number(match[6]);
  const oh = Number(match[7]);
  const om = Number(match[8]);
  const calendar = new Date(Date.UTC(y, mo - 1, d));
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== mo - 1 || calendar.getUTCDate() !== d) return null;
  if (h > 23 || mi > 59 || s > 59 || oh > 23 || om > 59) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? instantOf(new Date(ms)) : null;
}

/** A stored closure deadline at or before `cutoffMs`, as its moment in ms; null when it is later or unreadable, so it is never judged overdue (workspaces-8vpk S1, S2). */
export function overdueDeadlineMs(closureRequiredAt: string | null | undefined, cutoffMs: number): number | null {
  const due = storedInstantMs(closureRequiredAt);
  return due !== null && due <= cutoffMs ? due : null;
}

function compactRow(item: QueueItem): CompactQueueItem {
  type ElidedField = (typeof COMPACT_ELIDED_FIELDS)[number];
  const row: Omit<QueueItem, ElidedField | "fieldsElided"> & Partial<Pick<QueueItem, ElidedField | "fieldsElided">> = { ...item };
  delete row.body;
  delete row.evidenceRef;
  delete row.humanDetail;
  delete row.waiting;
  delete row.chainOfRecord;
  delete row.replyTo;
  delete row.humanQuestions;
  delete row.humanAnswers;
  delete row.fieldsElided;
  return { ...row, fieldsElided: [...COMPACT_ELIDED_FIELDS] };
}

/**
 * Stamp-at-FORWARD only (founder root invariant 2026-08-27, superseding 51-09 incr 4
 * stamp-at-write): a LOCAL write never calls this — local rows store the bare
 * member@rig. The cross-host forwarding routes (routes/queue.ts) call it so the
 * forwarding daemon stamps ITS OWN id as the origin before the remote create; the
 * remote's not-bare guard then stores the received triple verbatim (origin never
 * forged). FAIL-OPEN: no reconciled self-id, or a value that is not a bare
 * member@rig (already a triple / malformed), passes through unchanged.
 */
export function stampSelfHostSuffix(session: string): string;
export function stampSelfHostSuffix(session: undefined): undefined;
export function stampSelfHostSuffix(session: string | undefined): string | undefined;
export function stampSelfHostSuffix(session: string | undefined): string | undefined {
  if (session === undefined) return undefined;
  const selfId = getSelfHostId();
  if (!selfId) return session;
  if (session.split("@").length !== 2) return session; // not a bare member@rig — untouched
  return `${session}@${selfId}`;
}

/**
 * 51-09 increment 4b — additive TEACHING for the unknown_destination_rig refusal
 * (arch ruling c9964404, mechanism ii). 3-part destinations ALREADY refuse (BR-1:
 * member@rig@host greedy-folds to rig "rig@host", misses, rejects) — the code is
 * UNCHANGED (C1). When the rejected destination's greedy-parsed rig token CONTAINS
 * '@', return ADDITIVE structured fields (FR-7 precedent) teaching the out-of-band
 * path: the split echo + a hint naming `--host`. C4: a SELF-suffixed destination
 * names the self case and is NEVER auto-stripped/routed home (self-strip is option
 * (i), routed to arch). Returns undefined for 2-part / non-canonical tokens (the
 * refusal is byte-unchanged there). One helper, all four refusal sites (C2). Reads
 * the FR-8 parse contract; the parse family stays byte-identical (C3).
 */
export function destinationRigTeaching(session: string): Record<string, unknown> | undefined {
  const parsed = parseSessionName(session);
  if (parsed.kind !== "canonical" || !parsed.rig.includes("@")) return undefined;
  const at = parsed.rig.lastIndexOf("@");
  const rig = parsed.rig.slice(0, at);
  const host = parsed.rig.slice(at + 1);
  const bare = `${parsed.member}@${rig}`;
  const selfId = getSelfHostId();
  const selfHost = !!selfId && host === selfId;
  return {
    destinationSplit: { member: parsed.member, rig, host },
    selfHost,
    hint: selfHost
      ? `the host suffix '@${host}' is THIS host — the host never rides in the session string; resend the destination as ${bare}`
      : `host does not ride in the session string; use --host ${host} with destination ${bare}`,
  };
}

/**
 * M1 A4b — entity-level teaching for an UNREGISTERED <local>@external destination (the
 * ENTITY half of proof-2; the DOMAIN half is the closed-set fall-through to
 * unknown_destination_rig, A1/A2). A row addressed to a valid @external domain whose
 * entity is not in the registry refuses LOUDLY with the structured teaching from the
 * gateway resolver (how to register + "not an agent seat"). Loads the registry only for
 * the (rare) @external refusal path. Undefined for non-@external / registered / scheme.
 */
/** Refusal teachings issued because nobody is registered yet (the load result's `noHumans`), so the refusal's
 *  wording can say so. Kept off the teaching object itself, whose fields are unchanged. */
const NOBODY_REGISTERED_TEACHINGS: WeakSet<object> = new WeakSet();

export function externalAdmissionTeaching(
  session: string,
  loadRegistry: () => LoadResult,
): Record<string, unknown> | undefined {
  const parsed = parseSessionName(session);
  if (parsed.kind !== "external") return undefined;
  if (resolveExternal(parsed.local, []).kind === "scheme") return undefined;
  const reg = loadRegistry();
  if (!reg.ok && reg.noHumans) {
    // Nobody registered yet: not a broken registry. Same fields as below; the hint names the registration verb.
    const teaching = {
      externalDomain: parsed.domain,
      registryLoadError: true,
      registryError: reg.error,
      hint:
        `human registry admission is unavailable because no human is registered yet: ${reg.error}. ` +
        "Register the person with rig gateway human add; do not downgrade the destination to an agent seat.",
    };
    NOBODY_REGISTERED_TEACHINGS.add(teaching);
    return teaching;
  }
  if (!reg.ok) {
    return {
      externalDomain: parsed.domain,
      registryLoadError: true,
      registryError: reg.error,
      ...(/projection/i.test(reg.error) ? { registryProjectionError: true } : {}),
      hint:
        `human registry admission is unavailable because the registry/projection failed to load: ${reg.error}. ` +
        "Repair the existing registry projection from its fragments; do not re-add the human or downgrade the destination to an agent seat.",
    };
  }
  const entities = reg.entities.map((e) => ({ entityId: e.entityId, address: e.address }));
  const res = resolveExternal(parsed.local, entities);
  if (res.kind !== "unregistered") return undefined; // registered/scheme were admitted upstream
  return { externalDomain: parsed.domain, unregisteredEntity: parsed.local, hint: res.error };
}

/** The refusal teaching for ANY rejected destination: the @external entity teaching
 *  (A4b) OR the host-suffix teaching (4b). One helper, all four refusal sites. */
export function destinationRefusalTeaching(
  session: string,
  loadRegistry: () => LoadResult,
): Record<string, unknown> | undefined {
  return externalAdmissionTeaching(session, loadRegistry) ?? destinationRigTeaching(session);
}

function destinationValidationError(
  field: "destination_session" | "to_session",
  session: string,
  loadRegistry: () => LoadResult,
): QueueRepositoryError {
  const teaching = destinationRefusalTeaching(session, loadRegistry);
  if (teaching?.["registryLoadError"] === true) {
    return new QueueRepositoryError(
      "human_registry_unavailable",
      NOBODY_REGISTERED_TEACHINGS.has(teaching)
        ? `${field} ${session} cannot be admitted because no human is registered yet: ${String(teaching["registryError"])}`
        : `${field} ${session} cannot be admitted because the human registry failed to load: ${String(teaching["registryError"])}`,
      teaching,
    );
  }
  return new QueueRepositoryError(
    "unknown_destination_rig",
    `${field} ${session} references an unknown rig`,
    teaching,
  );
}

export interface QueueRepositoryOptions {
  validateRig?: (sessionRef: string) => boolean;
  destinationAdvisory?: ((sessionRef: string) => UnmatchedDestinationSeat | null) | undefined;
  /**
   * R1 fix (PL-004 Phase A revision): durable+waking-by-default transport
   * for create / handoff / handoff-and-complete. When provided, the
   * repository nudges the destination after the corresponding transaction
   * commits and records last_nudge_attempt + last_nudge_result via
   * recordNudgeAttempt(). When absent, no nudge is issued (caller is in
   * a test or daemon-bootstrap path where transport is not yet wired).
   */
  transport?: QueueNudgeTransport;
  /**
   * OPR.0.4.6.WF3 FR-6 — the frontier close-path guard's INJECTED
   * predicate (the validateRig injection precedent: the queue is
   * the lower primitive and NEVER imports the workflow domain;
   * startup wires the workflow domain's exported predicate in).
   * Absent (tests, bootstrap, pre-workflow schemas) = zero new
   * behavior.
   */
  workflowFrontierPredicate?: (qitemId: QitemId) => { instanceId: string; workflowName: string } | null;
  /**
   * GHOST-STAGE (h): resolve the SOURCE seat's atom-B occupant generation-uuid so a handoff
   * nudge carries the composing generation on its Sent: line (the injected-predicate precedent —
   * the queue is the lower primitive and never imports the session domain; startup wires
   * SessionRegistry.currentOccupantGenerationForSession in). Absent ⇒ UNKNOWN ⇒ the gen suffix
   * is omitted (never forged).
   */
  resolveOccupantGeneration?: ((sessionName: string) => string | null) | undefined;
  loadHumanRegistry?: () => LoadResult;
  /** The daemon's settings (pickup, waiting and wake-ladder timings); DEFAULT_SETTINGS when absent (workspaces-6ul). */
  settings?: SettingsReader;
  /** The operator's wake-suspend override, read once at the composition root (workspaces-egy6.13). */
  wakeSuspendOverride?: string | undefined;
  /** PL-007 (workspaces-pocg.34 F602): what each source rig's workspace declares, for the target_repo rule the queue applies to every write that
   *  authors one. Absent (tests, bootstrap) = no rig declares a workspace, so a target_repo stays a free-form tag. */
  sourceWorkspaces?: SourceWorkspaces | undefined;
}

/** Domain construction requires both clocks; the composition root passes them, and no adapter supplies a default (workspaces-43k2.76 C4). */
export interface QueueRepositoryDomainOptions extends QueueRepositoryOptions {
  clock: Clock;
  /** Elapsed-only intervals (the damaged-row naming throttle). */
  monotonicClock: MonotonicClock;
  settings?: SettingsReader;
}

export class QueueRepository {
  private readonly queuePorts: QueuePorts;
  private readonly transitions: QueueTransitions;
  /** Read-only view over this repository's transition log; transition writes go through QueueRepository methods (workspaces-43k2.25 F136). */
  readonly transitionLog: Omit<QueueTransitions, "append">;
  /** The finite-telemetry reader over the transition log, when the bundle carries one (Q2c-1). */
  readonly transitionTelemetry: QueueTransitionTelemetry | undefined;
  private readonly events: QueueEventJournal;
  /** The typed finding for a destination that names no seat of a locally known rig (domain/seat-destination.ts); the words an operator reads are the route's. */
  readonly destinationAdvisory: (sessionRef: string) => UnmatchedDestinationSeat | null;
  private readonly validateRig: (sessionRef: string) => boolean;
  private readonly sourceWorkspaces: SourceWorkspaces | undefined;
  private transport: QueueNudgeTransport | undefined;
  /** Absent: the pump is off, and every wake takes the ladder's old path. */
  private messageHandOff: MessageHandOff | undefined;
  /** W1 (transactional closure): the durable wake-intent store. A terminal act
   *  (handoff / handoff-and-complete) stages an outbox intent row INSIDE its
   *  db.transaction so close + transition + intent commit as one act or none;
   *  the delivery drains from that committed intent afterward. Wired post-
   *  construction by startup (dep-graph ordering, like transport).
   *
   *  ABSENT = the test/bootstrap path, and what that means differs by caller —
   *  it is NOT a blanket best-effort fallback:
   *   • a nudge-intended TERMINAL close+successor act FAILS CLOSED (MF2):
   *     {@link assertTerminalClosureHasIntent} throws `wake_intent_store_unavailable`
   *     rather than produce an executed-but-unwoken item (pass `nudge:false` for a
   *     wake-less close);
   *   • {@link deliverWakeForSuccessor} — and only it — falls back to the pre-W1
   *     best-effort {@link maybeNudge} when no store is attached (P34 made that
   *     fallback real code rather than a promise in a comment). */
  private outbox: OutboxCustody | undefined;
  private replacementReturns: import("./seat-messaging/ports.js").ReplacementReturns | undefined;
  private seatDirectory: SeatDirectory | undefined;
  /** Builds the pump's row reader over this repository's own connection, for use when no custody is attached (see pumpedWake). Handed in with the pump (attachMessagePump). */
  private pumpedNudgesReaderOf: (() => Pick<OutboxCustody, "pumpedNudgesFor">) | undefined;
  private pumpRowReader: Pick<OutboxCustody, "pumpedNudgesFor"> | undefined;
  private resolveOccupantGeneration: ((sessionName: string) => string | null) | undefined;
  private readonly wakeRepo: QueueWakes;
  private readonly proofFs: import("./proof/ports.js").ProofReadFs | undefined;
  /** Narrow wake reads for consumers on this repository's guarded connection. */
  readonly wakeReads: Pick<QueueWakes, "newestArmedQitemForRef">;
  /** The seat context's attachment answer (workspaces-egy6.14). */
  private readonly seats: SeatAttachmentQuery;
  readonly sessionNames: QueuePorts["sessionNames"];
  private readonly items: QueueItems;
  /** Narrow queue item reads for route compositions; backed by this repository's guarded connection. */
  /** Narrow wake-aggregate writes on this repository's guarded connection. */
  readonly itemWrites: Pick<QueueItems, "replaceWakeAggregateTags">;
  readonly itemReads: Pick<QueueItems, "historicalStuckExceptionOf" | "workflowExceptionObligationCandidates" | "workflowStuckExceptionCandidates" | "workflowFailureExceptionIds" | "activeIdsForDestinations" | "hasSweepSeatSuccessor" | "unreadableSweepSeatSuccessors" | "sweepFindingByDedupTag" | "openSweepFindings" | "overdueSweepCandidates" | "claimedSweepCandidates" | "undeliveredSweepCandidates" | "unclaimedSweepCandidates" | "isSweepCandidate" | "openDanglingSweepTagTexts" | "custodySweepCandidates" | "damagedTaggedItems" | "currentInProgressForSessions" | "assertStoreQueryable" | "openDependentsOf" | "activeIdsNewestFirst" | "parkedOwnerWakeFailureCandidates" | "pendingHandedOffWakeCandidates" | "wakeBackstopItemOf" | "recoveryDispositionOf" | "isRetiredPromptRecovery" | "promptRefusalCandidates" | "hasClosedPromptDisposition" | "openPromptAggregateIds" | "usageLimitBlockerId" | "openWakeEscalationAggregates" | "openWakeEscalationCount" | "openWakeEscalationId" | "recoveryCandidatesOf" | "failedWakeAttemptOf">;
  private watchdogJobsRepo: WatchdogJobsRepository | undefined;
  private readonly loadHumanRegistryFn: () => LoadResult;
  private readonly settings: SettingsReader;
  private readonly clock: Clock;
  private readonly monotonicClock: MonotonicClock;
  private readonly wakeSuspendOverride: string | undefined;
  readonly waitingRecoveryOwner: QueuePorts["recoveryOwner"];
  /** OPR.0.4.6.WF3 FR-6 — injected by startup (never imported): the
   *  workflow domain's is-live-frontier-packet predicate. */
  private readonly workflowFrontierPredicate:
    | ((qitemId: QitemId) => { instanceId: string; workflowName: string } | null)
    | undefined;

  constructor(
    events: QueueEventJournal,
    /** The Queue aggregate's persistence and unit-of-work ports (pocg.9.10 Q1 / U11 Slice 2). */
    queuePorts: QueuePorts,
    opts: QueueRepositoryDomainOptions,
  ) {
    this.queuePorts = queuePorts;
    this.clock = opts.clock;
    this.monotonicClock = opts.monotonicClock;
    this.events = events;
    this.watchdogJobsRepo = queuePorts.watchdogJobs;
    this.waitingRecoveryOwner = queuePorts.recoveryOwner;
    this.transitions = queuePorts.transitions;
    this.transitionLog = queuePorts.transitions;
    this.transitionTelemetry = queuePorts.telemetry;
    this.wakeRepo = queuePorts.wakes;
    this.proofFs = queuePorts.proofFs;
    this.wakeReads = queuePorts.wakes;
    this.items = queuePorts.items;
    this.itemReads = queuePorts.items;
    this.itemWrites = queuePorts.items;
    this.seats = queuePorts.seats;
    this.sessionNames = queuePorts.sessionNames;
    this.validateRig = opts.validateRig ?? (() => true);
    this.sourceWorkspaces = opts.sourceWorkspaces;
    this.destinationAdvisory = opts.destinationAdvisory ?? (() => null);
    this.transport = opts.transport;
    this.workflowFrontierPredicate = opts.workflowFrontierPredicate;
    this.resolveOccupantGeneration = opts.resolveOccupantGeneration;
    this.loadHumanRegistryFn = opts.loadHumanRegistry ?? noHumanRegistry;
    this.settings = opts.settings ?? DEFAULT_SETTINGS;
    this.wakeSuspendOverride = opts.wakeSuspendOverride;
  }

  private transaction<T>(fn: () => T): () => T {
    return () => this.queuePorts.unitOfWork.execute(fn);
  }

  /** Startup attaches the generation-aware port on the same connection (guarded by ComposedQueueRepository). */
  attachWatchdogJobsRepository(repo: WatchdogJobsRepository): void {
    this.watchdogJobsRepo = repo;
  }

  requireWatchdogJobs(): WatchdogJobsRepository {
    if (!this.watchdogJobsRepo) throw new Error("QueueRepository: watchdog jobs are not wired");
    return this.watchdogJobsRepo;
  }

  /** Startup wires this after queue/watchdog composition. Tests may also call
   * it after reconstruction; it only reconciles queue-owned repeating timers. */
  reconcileWaitReminders(changedQitem?: string, proofChanged = false): void {
    refreshQueueWaits(this.wakeRepo, this.transitionLog, this.requireWatchdogJobs(), changedQitem, proofChanged, this.proofFs, this.clock);
  }

  startWaitReminders(): () => void {
    this.reconcileWaitReminders();
    return this.events.subscribe((event) => {
      if (event.type.startsWith("queue.") && "qitemId" in event && typeof event.qitemId === "string") {
        this.reconcileWaitReminders(event.qitemId);
      } else if (event.type === "proof.judged" || event.type === "proof.sources_changed") {
        this.reconcileWaitReminders(undefined, true);
      }
    });
  }

  /**
   * Attach the wake-path transport AFTER construction. Used by daemon
   * startup, where SessionTransport is constructed later in the dep graph
   * than QueueRepository (because SessionTransport needs agentActivityStore
   * which itself needs eventBus). Calling this is safe at any time; create /
   * handoff / handoff-and-complete will start nudging on the next call.
   */
  /** The pump carries wakes to the seats it serves (S4d). Each wake family says what it stands for, read at every attempt, so a closed item
   *  ends its wake. Registered before the pump starts. */
  attachMessagePump(handOff: MessageHandOff, obligations: MessageObligations, pumpedNudgesReaderOf: () => Pick<OutboxCustody, "pumpedNudgesFor">): void {
    this.messageHandOff = handOff;
    // The pump's rows are the outbox's. With no custody attached the repository still reads them on its OWN connection (the base answer), through the
    // reader the composition root hands in with the pump: a pump without one does not compile, so no composition answers null where the base answered.
    this.pumpedNudgesReaderOf = pumpedNudgesReaderOf;
    obligations.register(WAKE_INTENT_PREFIX, ({ id, auditPointer }) => this.whyWakeNotWanted(id, auditPointer));
    // A plain nudge can carry a parked owner's decision, so a claim does not end it; only the item's close does.
    obligations.register(PLAIN_NUDGE_PREFIX, ({ auditPointer }) => {
      const state = auditPointer ? this.items.wakeItemStateOf(mintQitemId(auditPointer)) : undefined;
      return state !== undefined && isBlockerLive(state) ? null : `queue item ${auditPointer ?? "(none)"} is closed`;
    });
  }

  attachTransport(transport: QueueNudgeTransport): void {
    this.transport = transport;
  }

  /**
   * W1 (transactional closure): attach the durable wake-intent store AFTER
   * construction (same dep-graph reason as {@link attachTransport}). Once
   * attached, handoff / handoff-and-complete stage an outbox intent row inside
   * their terminal transaction, so the close and its wake intent are one commit.
   */
  attachOutbox(outbox: OutboxCustody, seatDirectory: SeatDirectory): void {
    this.outbox = outbox;
    this.seatDirectory = seatDirectory;
  }

  attachReplacementReturns(returns: import("./seat-messaging/ports.js").ReplacementReturns): void {
    this.replacementReturns = returns;
  }

  targetAtAdmission(seat: string): TargetNode {
    if (!this.seatDirectory) throw new Error("queue seat directory is unavailable");
    return targetNodeAtAdmission(this.seatDirectory, seat);
  }

  private resolveDestinationTarget(seat: string): TargetNode {
    if (!this.seatDirectory) return targetNode.unrecorded("no_seat_directory");
    return targetNodeAtAdmission(this.seatDirectory, seat);
  }

  /** Read recorded destination `TargetNode` provenance for the requested qitem IDs (internal read, off public `QueueItem` JSON). */
  destinationTargetsByIds(ids: readonly QitemId[]): ReadonlyMap<QitemId, TargetNode> {
    return this.items.destinationTargetsByIds(ids);
  }

  /** The open obligations of a seat in listing order, without the waiting view and pickup receipt that a full listing derives from the
   *  history of each row: the parked reads ask on every pass (workspaces-ay9ya). */
  openObligations(destinationSession: string, limit: number): OpenObligation[] {
    return this.items.openObligationsOf(destinationSession, limit);
  }

  /** Read recorded destination `TargetNode` provenance for a single qitem ID. */
  destinationTargetOf(qitemId: QitemId): TargetNode {
    return this.items.destinationTargetsByIds([qitemId]).get(qitemId) ?? targetNode.unrecorded("missing row");
  }

  /** Classify a queue item's recorded `TargetNode` against this repository's attached `SeatDirectory`. */
  classifyDestinationTarget(destinationSession: string, target: TargetNode): DestinationNodeStatus {
    if (!this.seatDirectory) {
      return target.kind === "unrecorded" ? "unrecorded" : target.kind === "noLocalNode" ? "no_local_node" : "current";
    }
    return classifyDestinationNodeViaDirectory(this.seatDirectory, destinationSession, target);
  }

  private predecessorTargetRepo(input: { handedOffFrom?: string | null }): string | null {
    return input.handedOffFrom ? this.getById(mintQitemId(input.handedOffFrom))?.targetRepo ?? null : null;
  }

  /** PL-007, decided by the queue (workspaces-pocg.34 F602): the refusal for a target_repo the source rig's workspace does not declare, or null.
   *  A caller that must answer before it writes (the HTTP route, a cross-host sender) asks here; every write that authors one is checked too. */
  targetRepoRefusal(sourceSession: string, targetRepo: string): QueueRepositoryError | null {
    const decision = decideTargetRepo({ sourceSession, targetRepo }, this.sourceWorkspaces);
    if (decision.kind === "allowed") return null;
    return new QueueRepositoryError(
      "unknown_target_repo",
      `target_repo "${decision.targetRepo}" does not match any repo in rig ${decision.rigName}'s workspace; check rig whoami --full --json | jq .workspace.repos to see declared repos`,
      { rigName: decision.rigName, knownRepos: decision.knownRepos },
    );
  }

  /** A target_repo is authored unless it is the one the row inherits from its predecessor (already admitted on the chain); an authored one is checked. */
  private assertTargetRepoAdmitted(sourceSession: string, targetRepo: string | null | undefined, inherited: string | null): void {
    if (typeof targetRepo !== "string" || targetRepo === inherited) return;
    const refusal = this.targetRepoRefusal(sourceSession, targetRepo);
    if (refusal) throw refusal;
  }

  /** The reads that the rows of one listing share: the seat directory once per distinct (seat, target), and the wake attempts of a
   *  seat once (workspaces-ay9ya). */
  private listingReads(): ListingReads {
    return { classify: this.listingDestinationClassifier(), attemptsSince: listingWakeAttempts(wakeAttemptReader(this.transitionLog)) };
  }

  /** A classifier for one listing: one seat-directory read per distinct (seat, target), not per row (workspaces-gw1w). */
  private listingDestinationClassifier(): DestinationClassifier {
    return listingDestinationClassifier((destinationSession, target) => this.classifyDestinationTarget(destinationSession, target));
  }

  /** Label a listing's rows with their recorded destination node and its status: one target read for the listing and one seat-directory read
   *  per distinct (seat, target) (workspaces-gw1w). Moved from routes/queue.ts (workspaces-pocg.34 F603): the ldf4 rule reads these labels. */
  labelDestinationNodes<T extends { qitemId: QitemId; destinationSession: string }>(items: readonly T[]): (T & QueueDestinationNodeMeta)[] {
    if (items.length === 0) return [];
    const targets = this.destinationTargetsByIds(items.map((item) => item.qitemId));
    const classify = this.listingDestinationClassifier();
    return items.map((item) => {
      const target = targets.get(item.qitemId) ?? targetNode.unrecorded("missing row");
      return { ...item, destinationNodeId: target.kind === "node" ? target.nodeId : null, destinationNodeStatus: classify(item.destinationSession, target) };
    });
  }

  /** The one transition-write classifier. It consumes structured state/action facts only. */
  private classifyOwnerNotification(input: {
    action: "create" | "update";
    destinationSession: string;
    previousState?: QueueState;
    previousBlockedOn?: string | null;
    nextState: QueueState;
    nextBlockedOn?: string | null;
    explicitKind?: QueueUpdateInput["ownerNotificationKind"];
    humanIntent?: "decision" | "update" | null | undefined;
  }): { kind: string; level: OwnerNotificationLevel } | null {
    if (input.explicitKind === "human-decision-resolved") {
      return { kind: input.explicitKind, level: "NOTICE" };
    }
    const registry = this.loadHumanRegistryFn();
    if (!registry.ok) return null;
    const blockedHuman = resolveRegisteredHumanAddress(input.nextBlockedOn, registry.entities);
    const previousBlockedHuman = resolveRegisteredHumanAddress(input.previousBlockedOn, registry.entities);
    const enteredHumanPark = input.nextState === "blocked" && blockedHuman !== null &&
      (input.previousState !== "blocked" || previousBlockedHuman !== blockedHuman);
    if (enteredHumanPark) return { kind: "human-required", level: "ALERT" };

    const destinationHuman = resolveRegisteredHumanAddress(input.destinationSession, registry.entities);
    if (input.action === "create" && destinationHuman !== null) {
      return input.humanIntent === "update"
        ? { kind: "human-update", level: "NOTICE" }
        : { kind: "human-required", level: "ALERT" };
    }
    return null;
  }

  /**
   * W1 (transactional closure) — the PUBLIC composable primitive (stage half).
   * Stage the durable WAKE INTENT for a successor qitem from INSIDE a terminal
   * act's `db.transaction` (the queue's own connection), so the intent commits
   * atomically with the close + transition. Public + composable so any
   * close+successor writer — handoff / handoff-and-complete today, Mission Control
   * / Workflow via the P34 follow-on — can call it within its own transaction (the
   * `createWithinTransaction` precedent), making that wiring pure EXTENSION, not
   * rework. Pair with {@link assertTerminalClosureHasIntent}, run as the LAST
   * statement of the same transaction.
   *
   * The pane nudge itself is a post-commit side effect (reversed-never — a pane
   * write inside the txn would make the transaction lie); what is durable is this
   * intent row, which the delivery drains afterward. Freezes the emitting envelope
   * (MF4); idempotent by a deterministic outbox id keyed on the successor.
   * `nudge:false` intends no wake ⇒ no intent. A missing outbox is enforced by the
   * guard (fail-closed, MF2), not silently skipped here.
   */
  stageWakeIntent(
    successorQitemId: QitemId,
    fromSession: string,
    toSession: string,
    identityProvenance: string | null,
    nudge: boolean | undefined,
    steer?: boolean,
    admittedTarget?: TargetNode,
  ): void {
    assertSteeredWake({ steer, nudge });
    // No wake intended (nudge:false) ⇒ no durable intent to make durable. The
    // W1-c guard is nudge-aware for the same reason: absence of an intent is a
    // defect only when a wake WAS intended.
    if (nudge === false) return;
    // The successor row is already written in this txn, so its stored summary is
    // read here rather than threaded through every staging caller.
    const successor = this.getById(successorQitemId);
    this.recordWakeIntent({
      outboxId: wakeIntentIdOf(successorQitemId),
      auditPointer: successorQitemId,
      fromSession,
      toSession,
      identityProvenance,
      bareBody: renderQueueHandoffNudge(successorQitemId, successor?.summary),
      tags: successor?.handedOffFrom ? [`queue:return:${successor.handedOffFrom}`] : undefined,
      ...(steer ? { steer } : {}),
      ...(admittedTarget ? { admittedTarget } : {}),
    });
  }

  private stageFallbackWakeIntent(input: {
    qitemId: QitemId;
    fallbackDestination: string;
    originalDestination: string;
    summary: string | null | undefined;
    fallbackTransitionId: number;
    admittedTarget: TargetNode;
  }): string | null {
    return this.recordWakeIntent({
      outboxId: `${WAKE_INTENT_PREFIX}fallback-${String(input.fallbackTransitionId)}`,
      auditPointer: input.qitemId,
      fromSession: "system:queue-fallback",
      toSession: input.fallbackDestination,
      identityProvenance: null,
      bareBody: renderQueueFallbackNudge(input.qitemId, input.summary, input.originalDestination),
      admittedTarget: input.admittedTarget,
    });
  }

  private recordWakeIntent(input: {
    outboxId: string;
    auditPointer: string;
    fromSession: string;
    toSession: string;
    identityProvenance: string | null;
    bareBody: string;
    tags?: string[] | undefined;
    steer?: boolean;
    admittedTarget?: TargetNode;
  }): string | null {
    if (!this.outbox) return null;
    // MF4: freeze the emitting envelope at stage time. Delivery and crash
    // recovery replay these exact bytes without re-resolving the occupant.
    const stampISO = this.clock.now();
    const genUuid = this.resolveOccupantGeneration?.(input.fromSession) ?? undefined;
    const frozenEnvelope = wrapNudgeEnvelope(
      input.fromSession,
      input.toSession,
      input.bareBody,
      { stampISO, genUuid },
    );
    const record = {
      outboxId: input.outboxId, senderSession: input.fromSession, destinationSession: input.toSession,
      body: frozenEnvelope, tags: input.tags, auditPointer: input.auditPointer, identityProvenance: input.identityProvenance,
      messageClass: "nudge" as const,
      ...(input.steer ? { urgency: "urgent" } : {}),
    };
    const admitted = input.admittedTarget ?? this.targetAtAdmission(input.toSession);
    const target = this.transport?.retentionTarget?.(input.toSession);
    if (target && (admitted.kind !== "node" || admitted.nodeId !== target.nodeId)) {
      throw new QueueRepositoryError("guard_target_changed", "The destination node changed before the wake could be retained.");
    }
    if (target) this.outbox.retain({ ...record, daemonIdAuthority: daemonOutboxIdAuthority(input.outboxId) }, target);
    else {
      this.outbox.record({ ...record, daemonIdAuthority: daemonOutboxIdAuthority(input.outboxId) }, admitted);
      const binding = this.transport?.deliveryTarget?.(input.toSession);
      if (binding) this.outbox.bindGuardIfUnbound(input.outboxId, binding);
    }
    return input.outboxId;
  }

  /** Stage a distinct wake for a pending item after its former target was retired. Caller holds the transaction. */
  stageReplacementWake(oldWakeId: string, qitem: string | null, seat: string): string | null {
    if (qitem === null || this.whyWakeNotWanted(oldWakeId, qitem) !== null) return null;
    const fate = this.seatDirectory?.fate(seat);
    if (fate?.kind !== "live" || fate.nodeId === undefined) return null;
    if (!this.outbox) throw new QueueRepositoryError("wake_intent_store_unavailable", "Cannot stage a replacement wake without its wake store.");
    if (this.outbox.openWakeIdsForTarget(qitem, fate.nodeId, oldWakeId).some((id) => this.whyWakeNotWanted(id, qitem) === null)) return null;
    const id = `${WAKE_INTENT_PREFIX}replacement-${createHash("sha256").update(`${oldWakeId}\0${fate.nodeId}`).digest("hex")}`;
    const item = this.getById(mintQitemId(qitem));
    if (!item) return null;
    return this.recordWakeIntent({ outboxId: id, auditPointer: qitem, fromSession: "daemon@kernel", toSession: seat,
      identityProvenance: null, bareBody: renderQueueHandoffNudge(mintQitemId(qitem), item.summary), admittedTarget: targetNode.node(fate.nodeId) });
  }

  replacementWakeCommitted(id: string): void { if (this.transport) this.deliverWakeIntentAfterCommit(id); }

  settleRetiredPumpWakeWithinTransaction(input: { id: string; seat: string; qitem: string | null; rewake: boolean; sender: string; reason: string }, settle: () => boolean): { changed: boolean; wake: string | null; event: PersistedEvent | null } {
    let wake: string | null = null;
    let event: PersistedEvent | null = null;
    if (!settle()) return { changed: false, wake, event };
    if (input.rewake) {
      if (input.sender.split("@").length === 3 && input.qitem !== null) {
        const qitemId = mintQitemId(input.qitem);
        const item = this.getById(qitemId);
        if (item) {
          this.transitions.append({ qitemId, state: item.state, actorSession: "queue@system", transitionNote:
            `Wake target replaced: ${input.reason}; no authenticated origin is recorded for the host-qualified sender, so no return was sent. Wake: ${input.id}` });
          event = this.events.recordInTransaction({ type: "queue.updated", qitemId, fromState: item.state, toState: item.state,
            closureReason: null, closureTarget: null, actorSession: "queue@system", summary: item.summary ?? null });
        }
      }
      wake = this.stageReplacementWake(input.id, input.qitem, input.seat);
    }
    return { changed: true, wake, event };
  }

  retiredPumpWakeCommitted(result: { wake: string | null; event: PersistedEvent | null }): void {
    if (result.event !== null) this.events.publishCommitted(result.event);
    if (result.wake !== null) this.replacementWakeCommitted(result.wake);
  }

  private stageAutoUnparkWakeIntent(input: {
    qitemId: QitemId;
    destinationSession: string;
    fromSession: string;
    identityProvenance: string | null;
    blockerQitemId: QitemId;
    resumeTransitionId: number;
  }): string | null {
    return this.recordWakeIntent({
      outboxId: `${WAKE_INTENT_PREFIX}blocker-${String(input.resumeTransitionId)}`,
      auditPointer: input.qitemId,
      fromSession: input.fromSession,
      toSession: input.destinationSession,
      identityProvenance: input.identityProvenance,
      bareBody: `Blocker ${input.blockerQitemId} resolved; parked qitem ${input.qitemId} is pending. Resume the recorded continuation and update the row.`,
      tags: [AUTO_UNPARK_WAKE_TAG, `${AUTO_UNPARK_BLOCKER_TAG_PREFIX}${input.blockerQitemId}`, `queue:return:${input.blockerQitemId}`],
    });
  }

  private deliverWakeIntentAfterCommit(outboxId: string): void {
    queueMicrotask(() => {
      void this.deliverWakeIntent(outboxId).catch((err: unknown) => {
        console.error(`Queue wake delivery failed for ${outboxId}:`, err);
      });
    });
  }

  /**
   * W1-c (transactional closure): the runtime SEAM GUARD. Called as the LAST
   * statement inside a terminal act's db.transaction, it makes an
   * executed-but-unwoken close UNWRITABLE: if this transaction wrote a terminal
   * close AND a wake was intended, a durable wake intent for the successor MUST
   * exist in the same transaction. If it does not, throw — the whole act rolls
   * back at the seam, not at review.
   *
   * Nudge-aware: nudge:false intends no wake, so no intent is required. MF2:
   * fail-closed when a wake IS intended but no intent store is attached (the
   * guarantee is then impossible). PUBLIC composable primitive (guard half): any
   * close+successor writer runs this as the LAST statement of its own transaction
   * — handoff / handoff-and-complete today, Mission Control / Workflow via P34.
   */
  assertTerminalClosureHasIntent(
    sourceQitemId: QitemId,
    successorQitemId: QitemId,
    nudge: boolean | undefined,
  ): void {
    if (nudge === false) return; // no wake intended ⇒ no intent required
    // MF2: fail CLOSED. A nudge-intended terminal act with no intent store cannot
    // make its wake durable, so the guarantee is impossible — refuse the close
    // rather than silently produce an executed-but-unwoken item (the exact class
    // W1 makes unwritable). Production always attaches an outbox at startup.
    if (!this.outbox) {
      throw new QueueRepositoryError(
        "wake_intent_store_unavailable",
        "a nudge-intended terminal act requires an attached wake-intent store to make its wake durable — none attached (pass nudge:false for a wake-less close, or attach an outbox)",
      );
    }
    // Reads the txn-visible (uncommitted) state on this connection.
    const src = this.getById(sourceQitemId);
    if (!src || !isTerminalState(src.state)) return; // not a terminal close
    const intent = this.outbox.getById(wakeIntentIdOf(successorQitemId));
    if (!intent) {
      throw new QueueRepositoryError(
        "terminal_close_without_wake_intent",
        `terminal closure of ${sourceQitemId} committed without staging its wake intent for ${successorQitemId} — one act or none is violated`,
      );
    }
  }


  /** Why a wake row no longer stands for anything, or null while its item waits on it. Reads only. */
  private whyWakeNotWanted(wakeId: string, auditPointer: string | null): string | null {
    const state = auditPointer ? this.items.wakeItemStateOf(mintQitemId(auditPointer)) : undefined;
    if (!auditPointer || state !== "pending") return `queue item ${auditPointer ?? "(none)"} is ${state ?? "gone"}`;
    const qitemId = mintQitemId(auditPointer);
    const resumePrefix = `${WAKE_INTENT_PREFIX}blocker-`;
    if (wakeId.startsWith(resumePrefix)) {
      const expected = Number(wakeId.slice(resumePrefix.length));
      if (this.transitionLog.hasFallbackRoutedAfter(qitemId, expected)) {
        return `queue item ${auditPointer} was fallback-routed after this wake`;
      }
      const latest = this.transitionLog.latestPendingEntryOf(qitemId);
      return expected === latest ? null : `queue item ${auditPointer} left the transition this wake was for`;
    }
    const fallbackPrefix = `${WAKE_INTENT_PREFIX}fallback-`;
    if (wakeId.startsWith(fallbackPrefix)) {
      const expected = Number(wakeId.slice(fallbackPrefix.length));
      if (this.transitionLog.hasFallbackRoutedAfter(qitemId, expected)) {
        return `queue item ${auditPointer} was fallback-routed again after this wake`;
      }
      const latest = this.transitionLog.latestPendingEntryOf(qitemId);
      return latest !== undefined && latest > expected
        ? `queue item ${auditPointer} left the transition this wake was for`
        : null;
    }
    if (this.transitionLog.hasFallbackRoutedAfter(qitemId, 0)) {
      return `queue item ${auditPointer} was fallback-routed after this wake`;
    }
    return null;
  }

  /**
   * Where the pump has this item's wake, in the nudge grammar, or null when it has none: the row is the record (S4d). `sinceMs` is when the
   * oldest open row committed. The pump's first attempt comes at once, and a pause gives its attempt back, so a row's commit time, not its
   * attempt count, is what still runs while a seat is stopped. A superseded row says nothing: it ended because something newer replaced it.
   * A row the typing guard holds counts, on a seat the pump serves: the pump takes it when the guard lifts.
   */
  pumpedWake(qitemId: QitemId): PumpedWake | null {
    const handOff = this.messageHandOff;
    const readerOf = this.pumpedNudgesReaderOf;
    if (!handOff || !readerOf) return null;
    // The pump's rows are the outbox's, and this repository reads them on its OWN connection whether or not custody is attached (the base answer): the question is
    // put to the outbox's reader, which is the attached custody or, with none, a reader over this same connection.
    const rows = (this.outbox ?? (this.pumpRowReader ??= readerOf())).pumpedNudgesFor(qitemId);
    const open = rows.find((row) => row.state === "accepted" || row.state === "attempting" || (row.delivery === "retained" && handOff.takes(row.seat)));
    if (open) return { kind: "open", nudgeResult: PUMP_NUDGE_RESULT, sinceMs: open.at.at !== null ? Date.parse(open.at.at) : Number.NaN };
    const last = rows.filter((row) => row.state !== null && row.evidence !== "superseded").at(-1);
    if (last?.state === "received") return { kind: "received", nudgeResult: "verified" };
    if (last?.state === "undeliverable") return { kind: "ended", nudgeResult: `failed:${last.reason ?? "the wake ended undelivered"}`, failure: { wakeEnded: wakeEndedEvidenceOf(last.evidence) } };
    return null;
  }

  /** What a tick reads first: `last_nudge_result` catches up with the rows, since the stuck sweep and a retiring escalation read that column. */
  settlePumpedWakes(): void {
    if (!this.messageHandOff) return;
    const items = this.items.pumpedWakeCandidateIds(PUMP_NUDGE_RESULT);
    for (const qitemId of items) {
      const wake = this.pumpedWake(qitemId);
      if (wake && wake.kind !== "open") this.recordNudgeAttempt(qitemId, wake.nudgeResult, wake.kind === "ended" ? wake.failure : undefined);
    }
  }

  /**
   * W1-b: deliver ONE committed wake intent. MF3: CLAIM (pending→sending) before
   * the external send, then finalize (sending→outcome) after — so overlapping
   * drains send the wake exactly ONCE (the effect, not just the state), and a
   * second drain of an already-claimed/resolved intent skips. Returns what
   * happened for the drain's tally.
   *
   *   verified          → delivered
   *   ok, unverified    → indeterminate   (ambiguous; never silently delivered/failed)
   *   timeout (MF6)     → indeterminate   (may have landed — not a hard failure)
   *   other not-ok/throw→ failed          (visible terminal state)
   */
  private async deliverWakeIntent(
    outboxId: string,
  ): Promise<"delivered" | "indeterminate" | "failed" | "skipped" | "retained"> {
    const outbox = this.outbox;
    if (!outbox) return "skipped";
    if (!this.transport) return "skipped"; // no transport → stays pending for a later drain
    const alreadyHeld = outbox.getById(outboxId);
    if (alreadyHeld?.deliveryState === "retained" || alreadyHeld?.deliveryState === "retired") {
      // The pump takes a held row when the guard lifts, so on a seat it serves the ladder has no retry to run.
      if (alreadyHeld.auditPointer) this.recordNudgeAttempt(mintQitemId(alreadyHeld.auditPointer), this.messageHandOff?.takes(alreadyHeld.destinationSession) ? "retained:pump" : "retained:typing_guard");
      return "retained";
    }
    const seatDirectory = this.seatDirectory;
    if (!seatDirectory) return "skipped";
    // MF3: CLAIM (pending→sending) BEFORE the external send so overlapping drains
    // cannot both send. A losing claim — the row is no longer `pending` (already
    // resolved, in-flight under another drainer, or claimed) — simply skips: no
    // send, no tally. This makes the external effect once, not merely the state.
    // Claim the exact return's arrival + dependent resumes atomically. Each
    // original frozen intent and audit pointer survives; only transport coalesces.
    const txOutcome = { superseded: false };
    const returnedEvents: PersistedEvent[] = [];
    const replacementWakeIds: string[] = [];
    const sealedReturns: { item: import("./seat-messaging/ports.js").ReplacementReturnItem; event: PersistedEvent }[] = [];
    const actionable = (entry: import("./outbox-handler.js").OutboxEntry): boolean => {
      const fate = seatDirectory.fate(entry.destinationSession, {
        generation: entry.occupantGeneration ?? null, acceptedAt: storedInstantOf(entry.tsDispatched), admitted: entry.targetNode,
        previousOccupant: entry.previousOccupant, guardNodeId: entry.guardBinding?.nodeId ?? null,
      });
      const wanted = this.whyWakeNotWanted(entry.outboxId, entry.auditPointer ?? null) === null;
      // The direct transport may serve a seat that the database cannot resolve; without a recorded removal, retain its existing path.
      if (wanted && fate.kind === "gone" && fate.removedFromRig === undefined) return true;
      const decision = settleRetiredTarget({ wanted, wake: true, fate, receipt: () => ({ kind: "unknown", cause: "wake" }) });
      if (decision.kind === "supersede") {
        const changed = outbox.failSupersededWake(entry.outboxId, [...(entry.tags ?? []), "queue:wake-superseded"]);
        if (changed) {
          outbox.labelOutcome(entry.outboxId, { path: "none", evidence: "superseded" });
          if (decision.rewake) {
            if (entry.senderSession.split("@").length === 3 && entry.auditPointer) {
              const qitemId = mintQitemId(entry.auditPointer);
              const item = this.getById(qitemId);
              if (item) {
                const notePrefix = fate.kind === "removed" ? "Wake target replaced" : "Wake target removed";
                const reason = fate.kind === "removed" || fate.kind === "gone" ? fate.reason : "target retired";
                this.transitions.append({ qitemId, state: item.state, actorSession: "queue@system",
                  transitionNote: `${notePrefix}: ${reason}; no authenticated origin is recorded for the host-qualified sender, so no return was sent.` });
                returnedEvents.push(this.events.recordInTransaction({ type: "queue.updated", qitemId, fromState: item.state,
                  toState: item.state, closureReason: null, closureTarget: null, actorSession: "queue@system", summary: item.summary ?? null }));
              }
            }
            const replacement = this.stageReplacementWake(entry.outboxId, entry.auditPointer ?? null, entry.destinationSession);
            if (replacement !== null) replacementWakeIds.push(replacement);
          }
          this.replacementReturns?.sealForMessage(entry.outboxId, (item) => {
            const event = this.createReplacementReturnWithinTransaction(item);
            if (event === null) return "no_return_path";
            sealedReturns.push({ item, event });
            return "created";
          });
        }
        txOutcome.superseded ||= changed;
        return false;
      }
      return fate.kind !== "ambiguous";
    };
    // One driver per row: a row the pump has stays `pending` while it carries it, and a claim here would take it out of the pump's hands for good.
    const notPumped = this.messageHandOff ? " AND message_state IS NULL" : "";
    const isPumped = (id: string) => notPumped !== "" && outbox.isCarriedByPump(id);
    const group = this.transaction(() => {
      const candidate = outbox.getById(outboxId);
      if (candidate?.deliveryState !== "pending" || isPumped(outboxId) || !actionable(candidate)) return null;
      const first = candidate;
      const intents = [first];
      const correlation = first.tags?.find(tag => tag.startsWith("queue:return:"));
      if (correlation) {
        const { carrying: peers, unreadableTags: skippedPeers } = outbox.pendingWakePeers(first.destinationSession, WAKE_INTENT_PREFIX, correlation, notPumped !== "");
        // OF-168: a pending peer of the same wake group whose saved tags are not JSON cannot say it carries the correlation, so it is
        // not coalesced into this group (it is delivered on its own later). It is named, not silently left out of the grouping.
        nameRowsThrottled(`wake-peers:${correlation}`, skippedPeers, (due, total) => {
          console.error(`[queue] wake group ${JSON.stringify(correlation)}: ${namedRows(due, total)} not grouped with ${first.outboxId}: saved tags are not readable JSON (each is delivered on its own; repair or remove the row)`);
        }, this.monotonicClock);
        for (const peer of peers) {
          if (peer === outboxId) continue;
          const entry = outbox.getById(peer);
          if (!entry) continue;
          const sameTarget = entry.targetNode.kind === first.targetNode.kind && (entry.targetNode.kind !== "node" || (first.targetNode.kind === "node" && entry.targetNode.nodeId === first.targetNode.nodeId));
          if (actionable(entry) && sameTarget) intents.push(entry);
        }
      }
      // OF-190: one text, written in staging order whichever row started the delivery; the tmux resend of a failed-over
      // native write is rebuilt from the rows in the same order (nothing else of the order is stored).
      const entries = outbox.inStagingOrder(intents);
      const custody = outbox.claimDelivery(entries.map(entry => entry.outboxId), "wake");
      return custody ? { entries, custody } : null;
    })();
    for (const event of returnedEvents) this.events.publishCommitted(event);
    for (const id of replacementWakeIds) this.replacementWakeCommitted(id);
    for (const { item, event } of sealedReturns) this.replacementReturnCommitted(item, event);
    if (!group) return txOutcome.superseded ? "failed" : "skipped";
    const { entries, custody } = group;
    // The row that started this delivery names the destination, sender and qitem, as before; only the text order is staging order.
    const intent = entries.find((entry) => entry.outboxId === outboxId) ?? entries[0];
    if (!intent) return txOutcome.superseded ? "failed" : "skipped";
    // Only deliver a wake for a qitem that actually exists. A wake intent whose
    // target qitem is missing — a caller-recorded id under this prefix (the route
    // no longer refuses those), or a successor already swept — is finalized
    // `failed`, never sent as a real wake.
    if (!intent.auditPointer || !this.getById(mintQitemId(intent.auditPointer))) {
      outbox.finalizeClaimed(custody, outboxId, "failed", { path: "none", evidence: "no_qitem" });
      return "failed";
    }
    const qitemId = mintQitemId(intent.auditPointer);
    // MF4: send the FROZEN envelope stored on the intent verbatim (no re-resolution).
    const outcome = await this.performWakeSend(
      qitemId, intent.destinationSession, intent.senderSession, undefined, entries.map(entry => entry.body).join("\n"), entries.map(entry => entry.outboxId),
      intent.targetNode.kind === "node" ? intent.targetNode.nodeId : undefined, custody,
    );
    if (outcome.classified === "retry") {
      outbox.releaseDelivery(custody);
      return "skipped";
    }
    const finalState = outcome.classified === "verified" ? "delivered" : outcome.classified === "native-pending" ? "indeterminate" : outcome.classified;
    const settleHere = outcome.classified !== "native-pending";
    for (const member of entries) {
      const intent = member;
      if (!intent.auditPointer) {
        if (settleHere) outbox.finalizeClaimed(custody, intent.outboxId, finalState, outcome.label);
        continue;
      }
      const qitemId = mintQitemId(intent.auditPointer);
      const blockerRef = intent.tags?.includes(AUTO_UNPARK_WAKE_TAG)
        ? intent.tags
            .find((tag) => tag.startsWith(AUTO_UNPARK_BLOCKER_TAG_PREFIX))
            ?.slice(AUTO_UNPARK_BLOCKER_TAG_PREFIX.length)
        : undefined;
      const wakeEvent = this.transaction(() => {
        this.recordNudgeAttempt(qitemId, outcome.nudgeResult, outcome.failure);
        if (settleHere) outbox.finalizeClaimed(custody, intent.outboxId, finalState, outcome.label);
        if (!blockerRef) return null;

        const item = this.getByIdOrThrow(qitemId);
        const transition = this.transitions.append({
          qitemId,
          state: item.state,
          actorSession: "queue@system",
          transitionNote: `blocker ${blockerRef} wake attempted; delivery=${outcome.nudgeResult}`,
        });
        this.wakeRepo.record({
          transitionId: transition.transitionId,
          qitemId,
          phase: "fired",
          kind: "blocker",
          ref: blockerRef,
          deliveryStatus: outcome.nudgeResult,
        });
        return this.events.recordInTransaction({
          type: "queue.updated",
          qitemId,
          fromState: item.state,
          toState: item.state,
          closureReason: null,
          closureTarget: null,
          actorSession: "queue@system",
          summary: item.summary ?? null,
        });
      })();
      if (wakeEvent) this.events.publishCommitted(wakeEvent);
    }
    return finalState;
  }

  /**
   * W1-b: the post-commit delivery for a successor's wake, and the ONE shared
   * staged-intent delivery path. When the durable intent store is present
   * (production), deliver the just-committed intent — which CLAIMS and FINALIZES
   * the row, so a later recovery sweep cannot send it a second time. When it is
   * absent (test/bootstrap), fall back to the pre-W1 best-effort nudge so behavior
   * is unchanged where there is no intent to make durable. Called AFTER the
   * terminal transaction commits (reversed-never: a pane write must not join the
   * db transaction).
   *
   * PUBLIC as of P34: every terminal-closing writer that stages an intent must
   * deliver through THIS path rather than {@link maybeNudge}. `maybeNudge` sends
   * WITHOUT claiming or finalizing, so a staged intent would remain `pending` and
   * the startup recovery sweep would deliver the same wake AGAIN. One staged
   * intent, one delivery, one finalized row.
   *
   * P34 correction: the no-outbox fallback above was documented here but never
   * implemented — `deliverWakeIntent` simply returns "skipped" with no outbox
   * attached, so the nudge vanished SILENTLY (a skip is not an error, so nothing
   * surfaced it). The pre-W1 callers reached this path only after the MF2 guard
   * had already proven an outbox was attached, which is why it never showed. P34
   * routes writers here whose harnesses attach no outbox, so the fallback is now
   * real code rather than a promise in a comment.
   */
  async deliverWakeForSuccessor(
    successorQitemId: QitemId,
    destinationSession: string,
    nudge: boolean | undefined,
    sourceSession?: string,
  ): Promise<void> {
    if (nudge === false) return;
    // No durable intent store ⇒ there is no intent to claim/finalize. Fall back to
    // the pre-W1 best-effort nudge so the wake still happens (the documented
    // contract), rather than silently skipping it.
    if (!this.outbox) {
      await this.maybeNudge(successorQitemId, destinationSession, nudge, sourceSession);
      return;
    }
    await this.deliverWakeIntent(wakeIntentIdOf(successorQitemId));
  }

  /**
   * W1-b: the startup-recovery sweep. Delivers wake intents a crash left
   * committed-but-undelivered (the terminal txn committed, the process died
   * before the post-commit deliver). Pages in bounded batches and TERMINATES on
   * a served short batch or on a no-progress round (a flapping transport marks
   * rows failed = visible, so it still progresses) — never a silent cap, never a
   * spin.
   *
   * MF6 (honest retry policy): the sweep retries ONLY `pending` rows — i.e. wake
   * intents a crash left committed-but-undelivered. Terminal `failed` and
   * `indeterminate` rows are NOT re-driven: a failed row would risk resurrecting
   * a dead wake and an indeterminate one may already have landed (double-send).
   * Both are left in a VISIBLE terminal state for out-of-band reconciliation. No
   * periodic timer (out of scope, ruled); a bounded retry of failed rows is the
   * NAMED residue, not a silent guarantee.
   */
  /**
   * BLOCKING 1 (guard re-seal): the recovery-boundary reconciliation, called ONCE
   * at startup (NOT inside the drain, which can be invoked concurrently). Moves any
   * abandoned `sending` wake intents — a prior crashed process's claims — to
   * `indeterminate`, WITHOUT re-sending: a claim left `sending` is ambiguous (the
   * send may or may not have landed). Kept SEPARATE from drainPendingWakeIntents so
   * an overlapping drain can never reconcile another drain's in-flight claim.
   * Returns the count reconciled.
   */
  reconcileAbandonedWakeIntents(path: "tmux" | "hc" = "tmux", options?: { deferPump?: boolean }): number {
    if (!this.outbox) return 0;
    this.adoptAbandonedWakeIntents(options);
    return this.outbox.reconcileAbandonedSending(WAKE_INTENT_PREFIX, path);
  }

  /** A crash between a claim and its hand-over: on a seat the pump serves a repeat is free, so what would be `indeterminate` goes on instead. */
  private adoptAbandonedWakeIntents(options?: { deferPump?: boolean }): void {
    const handOff = this.messageHandOff;
    if (!handOff || !this.outbox) return;
    const claimed = this.outbox.abandonedWakeClaims(WAKE_INTENT_PREFIX);
    for (const { id, seat } of claimed) if (handOff.takes(seat)) handOff.adoptClaimed([id], options);
  }

  async drainPendingWakeIntents(): Promise<{ delivered: number; indeterminate: number; failed: number; retained: number; unreadable?: string[] }> {
    const tally: { delivered: number; indeterminate: number; failed: number; retained: number; unreadable?: string[] } = { delivered: 0, indeterminate: 0, failed: 0, retained: 0 };
    if (!this.outbox || !this.transport) return tally;
    const BATCH = 200;
    // OF-117: an intent whose saved tags are damaged is NOT executed (its correlation and supersession live there) and does
    // not stop the intents behind it. It stays pending and is named in the tally (and the log) until the row is repaired.
    const unreadable: Set<string> = new Set();
    for (;;) {
      // OF-136: the damaged intents stay pending (they are never executed), so they sit at the head of the oldest-first list
      // every round. Page past exactly those: otherwise >= BATCH damaged intents fill every batch and the good ones behind
      // them are never reached.
      const pending = this.outbox.listPending(WAKE_INTENT_PREFIX, BATCH, unreadable.size);
      if (pending.length === 0) break;
      let progressed = 0;
      let newlyUnreadable = 0;
      for (const intent of pending) {
        if (intent.unreadable) {
          if (!unreadable.has(intent.outboxId)) {
            console.error(`[queue] wake intent ${intent.outboxId} skipped: its saved ${intent.unreadable.join(", ")} is not readable JSON (repair or remove the row)`);
            unreadable.add(intent.outboxId);
            newlyUnreadable++;
          }
          continue;
        }
        const outcome = await this.deliverWakeIntent(intent.outboxId);
        if (outcome === "delivered") { tally.delivered++; progressed++; }
        else if (outcome === "indeterminate") { tally.indeterminate++; progressed++; }
        else if (outcome === "failed") { tally.failed++; progressed++; }
        else if (outcome === "retained") { tally.retained++; progressed++; }
      }
      // Nothing left pending changed state this round (e.g. transport gone
      // mid-sweep) — stop rather than spin; the next daemon start retries.
      // A round that only found damaged intents did not stall: the next round pages past them.
      if (progressed === 0 && newlyUnreadable === 0) break;
      if (pending.length < BATCH) break; // served short batch ⇒ drained
    }
    if (unreadable.size > 0) tally.unreadable = [...unreadable];
    return tally;
  }

  /**
   * Issue a default nudge to the destination after a create / handoff /
   * handoff-and-complete commit. Records the result via recordNudgeAttempt.
   * Errors are caught and surfaced as nudge_result strings — they do not
   * unwind the underlying queue mutation.
   *
   * Phase D extension point (orch-ratified): public so workflow-projector
   * can invoke after its outer transaction commits, completing the
   * createWithinTransaction()'s deferred post-commit side effects.
   *
   * V0.3.1 slice 23 queue-handoff-envelope: the nudge body
   * is now wrapped with the same From/To/---/body/---/↩ Reply envelope
   * that `rig send` uses. `sourceSession` is the seat that triggered
   * the create/handoff so the recipient pane shows where the nudge
   * came from + a reply hint. A queue nudge is the ONE non-refusable
   * sender — it has no seat to send an error back to — so when
   * `sourceSession` is undefined `wrapPaneEnvelope` applies its own
   * `<unknown sender>` fallback internally (`pane-envelope.ts`). After
   * A1 that is the SOLE definition of the marker in the tree (the CLI
   * copies were deleted, refused at the seat boundary instead); this
   * site holds no copy of its own.
   */
  async maybeNudge(
    qitemId: QitemId,
    destinationSession: string,
    nudgeOpt: boolean | undefined,
    sourceSession?: string,
    bodyOverride?: string,
    expectedNodeId?: import("./node-id.js").NodeId,
  ): Promise<void> {
    if (nudgeOpt === false) return;
    if (!this.transport) return;
    const outcome = await this.performWakeSend(
      qitemId,
      destinationSession,
      sourceSession,
      bodyOverride,
      undefined,
      undefined,
      expectedNodeId,
    );
    this.recordNudgeAttempt(qitemId, outcome.nudgeResult, outcome.failure);
  }

  /**
   * W1 (transactional closure): the shared wake-send CORE. Builds the pane
   * envelope, sends with verify, and CLASSIFIES the transport result into the W1
   * delivery vocabulary (verified | indeterminate | failed). It touches NO
   * persistence — callers decide what to record: {@link maybeNudge} records the
   * nudge attempt; {@link deliverWakeIntent} additionally CAS-marks the durable
   * intent row. Only ever called when `this.transport` is set (callers guard).
   *
   * The `indeterminate` classification is the ambiguous face: `res.ok && !res.verified`
   * — the delivery LANDED on the wire but its render could not be confirmed
   * (the "delivered-ack-pending" nudge literal). It is never promoted to
   * delivered nor demoted to failed.
   */
  private async performWakeSend(
    qitemId: QitemId,
    destinationSession: string,
    sourceSession?: string,
    bodyOverride?: string,
    prebuiltText?: string,
    committedOutboxIds?: string[],
    expectedNodeId?: import("./node-id.js").NodeId,
    deliveryCustody?: DeliveryCustody,
  ): Promise<{ classified: "verified" | "indeterminate" | "failed" | "retained" | "native-pending" | "retry"; nudgeResult: string; label: OutboxOutcomeLabel; failure?: NudgeFailureEvidence }> {
    // DEFECT FIX qitem-20260827065907-b9ae334c (S1-class, 3 live specimens): a virtual
    // @external destination has NO pane — the queue row ITSELF is the gateway
    // subsystem's input (the Slack connector polls human-destined rows and its own
    // ledger is the delivery record). Falling through to tmux here recorded
    // "failed: … tmux reports no session" while the founder verifiably received the
    // message, and that failed: literal poisoned the undelivered surface.
    // OPR.0.5.6.14 — the inline @external branch became THE ONE RESOLVER SEAM
    // (gateway/destination-resolver.ts): pane-bound keeps terminal transport;
    // gateway-routable (@external AND registry-resolved aliases like the
    // paneless human-*@kernel virtual identities — the live 4-row specimen
    // class) is GATEWAY-OWNED (tmux never consulted; the connector's row-poll
    // is the dispatch and its ledger the delivery record); neither is an
    // honest structured teaching refusal (tmux is not consulted for an
    // address it can never hold). Classified indeterminate for gateway
    // (landed with the owning subsystem; render unconfirmable here) — never
    // verified, never failed.
    const destClass = this.classifyDestinationOf(destinationSession);
    if (destClass.class === "gateway-routable") {
      const resolvedNote = destClass.via === "registry-alias" && destClass.resolvedHuman
        ? ` — the human registry resolves it to registered human '${destClass.resolvedHuman}'`
        : "";
      return {
        classified: "indeterminate",
        label: { path: "gateway", evidence: "gateway_owned" },
        nudgeResult:
          `gateway-owned: '${destinationSession}' is a virtual ${destClass.via === "registry-alias" ? "paneless human" : "@external"} destination${resolvedNote} — delivery rides the gateway subsystem (Slack connector), whose own ledger is the delivery record; tmux was not consulted (it can never hold this address class)`,
      };
    }
    if (destClass.class === "local-human-inbox") {
      // Jim's inbox: a valid destination with nothing to dispatch. The row is the delivery; the
      // inbox panel shows it to the operator. "verified" settles the
      // wake intent as delivered; the "held-local-inbox:" literal is outside every retry/escalation
      // vocabulary (queue-wake-ladder classifyWakeResult, findUndelivered), so no ladder, no finding.
      return {
        classified: "verified",
        label: { path: "none", evidence: "local_inbox" },
        nudgeResult: `held-local-inbox: '${destinationSession}' is the operator's local inbox — the queue row is the delivery; the operator reads it in the inbox panel; no nudge was sent`,
      };
    }
    if (destClass.class === "unroutable") {
      return { classified: "failed", nudgeResult: destClass.teaching, label: { path: "none", evidence: "unroutable" } };
    }
    const stampISO = this.clock.now();
    let text: string;
    if (prebuiltText !== undefined) {
      // MF4: a durable wake intent carries its FROZEN envelope (generation resolved
      // at STAGE time). Deliver it verbatim — never rebuild — so a crash-recovery
      // after a tenure swap replays the emitting generation, not the current one.
      text = prebuiltText;
    } else {
      // OPR.0.4.4.19 FR-7: bodyOverride lets the resolve verb carry the
      // decision text to the parked owner; default stays the handoff nudge.
      const bareBody = bodyOverride ?? renderQueueHandoffNudge(qitemId, null);
      // GHOST-STAGE (h): the single HG-5 baseline change deferred from g — the handoff nudge now carries
      // a Sent: stamp (so it renders byte-parically with a rig send) plus the SOURCE seat's occupant
      // generation (g's already-wired render, resolved here; absent=UNKNOWN=omit, never forged). The
      // stampISO also feeds the transport's delivered-latency flag so a nudge that waited on a busy /
      // mid-handover successor shows ' · delivered +Ns' for free.
      const genUuid = sourceSession
        ? (this.resolveOccupantGeneration?.(sourceSession) ?? undefined)
        : undefined;
      text = wrapNudgeEnvelope(sourceSession, destinationSession, bareBody, { stampISO, genUuid });
    }
    const deliveryId = `${PLAIN_NUDGE_PREFIX}${markableIdPart(qitemId)}-${createHash("sha256").update(JSON.stringify([sourceSession, destinationSession, bodyOverride ?? null])).digest("hex")}`;
    const held = !committedOutboxIds ? this.outbox?.getById(deliveryId) : null;
    if (held?.deliveryState === "retained" || held?.deliveryState === "retired") {
      // Same logical nudge reuses its original frozen envelope, not a new timestamp.
      text = held.body;
    }
    const transport = this.transport;
    if (!transport) {
      return { classified: "failed", nudgeResult: "failed: no transport configured", label: { path: "none", evidence: "send_failed", detail: "no_transport" } };
    }
    try {
      const res = await transport.send(destinationSession, text, { verify: true, stampISO, actorSession: sourceSession, committedOutboxIds, deliveryCustody, deliveryId: committedOutboxIds ? undefined : deliveryId, daemonIdAuthority: committedOutboxIds ? undefined : daemonOutboxIdAuthority(deliveryId), auditPointer: qitemId, messageClass: "nudge", freezeBody: true, expectedNodeId });
      if (committedOutboxIds && expectedNodeId && !res.ok && res.sent === false && (res.reason === "guard_target_unknown" || res.reason === "guard_target_changed" || res.reason === "guard_unavailable")) {
        return { classified: "retry", nudgeResult: "pending:target-unknown", label: { path: "none", evidence: "send_failed", detail: res.reason } };
      }
      // OPR.0.3.2.21.FR-4(c) — wording rename: the prior literal
      // "sent-unverified" read as a failure even in the common case
      // (delivery confirmed but the synchronous ack window expired,
      // which is normal for codex seats mid-task). The new literal
      // "delivered-ack-pending" reads as healthy. The old "verified"
      // case is unchanged for backward-compat with any tooling that
      // already consumed the positive literal.
      // OF-179 F4: one mapping from SendResult to a label (labelForTmuxSend), shared with the send routes. A result that
      // says it failed is classified as a failure even when `ok` is set, so the row's state and its label agree.
      // Native comms step 3: a native wake is settled by the seat's ack (already done when `verified`) or by the deadline
      // sweeper; its rows are not finalized here.
      if (res.path === "native") {
        return res.verified
          ? { classified: "verified", nudgeResult: "verified", label: { path: "native", evidence: "native_hook_delivered" } }
          : { classified: "native-pending", nudgeResult: "native-ack-pending", label: { path: "native", evidence: "native_written" } };
      }
      const label = labelForTmuxSend(res);
      if (res.outcome === "retained") return { classified: "retained", nudgeResult: retainedNudgeResult(res.reason), label };
      if (res.ok && label.evidence !== "send_failed") {
        return res.verified
          ? { classified: "verified", nudgeResult: "verified", label }
          : { classified: "indeterminate", nudgeResult: "delivered-ack-pending", label };
      }
      // MF6: a send the transport reports as not confirmed (`delivery_outcome_unknown`: the reply never came, or a prior
      // delivery may have landed; `waiting_on_person`) may have landed, so it records `indeterminate` (never silently
      // delivered, never a hard `failed`). 43k2.54: that is the transport's typed reason, never a word in its error text,
      // which names the session: a seat called "timeout-…" whose paste failed outright stays `failed` and is retried.
      const detail = res.error ?? res.reason ?? "unknown";
      if (isUnconfirmedHcSend(res)) {
        // A send to an hc seat that may still land keeps its pending record on the row (labelForTmuxSend, path "hc"), so a
        // sweep can settle it; a tmux timeout has nothing to verify and stays a plain send_timeout.
        const unconfirmedHc = res.path === "hc";
        const timeoutLabel = unconfirmedHc ? labelForTmuxSend(res) : { path: "tmux" as const, evidence: "send_timeout" as const, detail: res.reason };
        return { classified: "indeterminate", nudgeResult: `indeterminate:${detail}`, label: timeoutLabel };
      }
      // workspaces-hkrk: submit_failed left the text in the pane (Enter failed). It is unconfirmed, never `failed`: the ladder
      // retries `failed:` wakes under a new delivery id, which would paste the text a second time.
      if (res.reason === "submit_failed") return { classified: "indeterminate", nudgeResult: `indeterminate:${detail}`, label };
      // workspaces-msug: any failure after the paste (`sent: true`) is the same case.
      if (res.sent === true) return { classified: "indeterminate", nudgeResult: `indeterminate:${detail}`, label };
      return { classified: "failed", nudgeResult: `failed:${detail}`, failure: { transportReason: res.reason ?? null }, label: res.path === "hc" ? labelForTmuxSend(res) : { path: "tmux", evidence: "send_failed", detail: res.reason ?? null } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A throw carries no delivery answer, and it can come after the paste landed (the ledger's settle after a send, the
      // binding re-read before Enter). The transport settles its own row `delivery_outcome_unknown` on a throw, so the wake
      // records it the same way: indeterminate, never retried, whatever its message says (43k2.54).
      return { classified: "indeterminate", nudgeResult: `indeterminate:${msg}`, label: { path: "tmux", evidence: "send_timeout", detail: "thrown" } };
    }
  }

  async create(input: QueueCreateInput): Promise<QueueItem & {
    /** Response-only: the retry's changed body was not written. Never stored on the row. */
    createWarning?: { code: "qitem_body_not_saved"; message: string };
  }> {
    assertSteeredWake(input);
    // FOUNDER ROOT INVARIANT (2026-08-27, supersedes 51-09 incr 4 / ruling cb19867f Q2):
    // a LOCAL write stores the bare transport identity — no self-host suffix inside one
    // instance. Host identity is added only at the cross-host forwarding boundary
    // (routes/queue.ts stamp-at-FORWARD), and a genuine origin triple arriving from a
    // forward is stored verbatim (never re-stamped, never stripped).
    if (!this.validateRig(input.destinationSession)) {
      throw destinationValidationError("destination_session", input.destinationSession, this.loadHumanRegistryFn);
    }
    this.assertTargetRepoAdmitted(input.sourceSession, input.targetRepo, this.predecessorTargetRepo(input));

    const createOutcome = { wakeStaged: false };
    const txn = this.transaction(() => {
      const created = this.createInTransactionalContext(input, { allowAmbiguousUnrecorded: true });
      if (this.outbox && input.nudge !== false) {
        try {
          // A savepoint removes any partial intent when staging fails, while
          // preserving ordinary create's existing acceptance of the task.
          this.queuePorts.unitOfWork.executeSavepoint(() => { this.stageWakeIntent(created.qitemId, input.sourceSession, input.destinationSession, input.identityProvenance ?? null, input.nudge, input.steer); },
          );
          createOutcome.wakeStaged = true;
        } catch (err) {
          this.recordNudgeAttempt(created.qitemId, `failed:wake not retained: ${err instanceof Error ? err.message : String(err)}`);
          if (err instanceof TargetNodeAdmissionError) this.transitions.append({ qitemId: created.qitemId, state: "pending", actorSession: "queue@system", transitionNote: `${err.code}: ${err.message}` });
        }
      }
      return created;
    });
    let id: QitemId;
    let persistedEvent: PersistedEvent;
    try {
      ({ qitemId: id, persistedEvent } = txn());
    } catch (err) {
      // OPR.0.4.6.MH3 Q-a (FR-5): at-least-once cross-host forwards retry with
      // the SAME minted qitemId, so a PK conflict on an EXISTING row is an
      // idempotent RE-DELIVERY when the identity fields match — return the
      // stored row (no second insert, no second event/nudge). A conflict whose
      // identity fields DIFFER (same id, different destination/source) is a
      // caller id-reuse bug — a structured error, never a silent overwrite.
      // Local (non-forwarded) creates that pass an explicit --id keep the same
      // safety for free.
      if (input.qitemId && err instanceof QueueItemDuplicateIdError) {
        const existing = this.getById(input.qitemId);
        if (existing) {
          if (
            existing.destinationSession === input.destinationSession &&
            existing.sourceSession === input.sourceSession
          ) {
            // Keep retry compatibility, but never imply that an absorbed,
            // different body was saved. Decide at the actual PK conflict,
            // rather than comparing a fresh create's post-nudge readback.
            if (existing.body !== input.body) {
              return {
                ...existing,
                createWarning: {
                  code: "qitem_body_not_saved",
                  message: `qitem ${input.qitemId} already exists with a different body. The supplied body was not saved; the existing row is returned unchanged. No new work or delivery was created.`,
                },
              };
            }
            return existing;
          }
          throw new QueueRepositoryError(
            "qitem_id_reuse",
            `qitem ${input.qitemId} already exists with a different destination/source — id reuse is a caller bug, not an idempotent retry`,
            {
              qitemId: input.qitemId,
              existingDestination: existing.destinationSession,
              existingSource: existing.sourceSession,
            },
          );
        }
      }
      throw err;
    }
    this.events.publishCommitted(persistedEvent);
    // The receipt acknowledges persistence, not terminal delivery. The intent
    // survives a crash before the scheduled wake if staging succeeded. A staging
    // failure is recorded on the row; callers without an outbox retain their
    // existing best-effort path without claiming durability.
    if (this.outbox) {
      if (createOutcome.wakeStaged) this.deliverWakeIntentAfterCommit(wakeIntentIdOf(id));
    } else {
      await this.maybeNudge(id, input.destinationSession, input.nudge, input.sourceSession);
    }
    return this.getByIdOrThrow(id);
  }

  /**
   * PL-004 Phase D extension point (orch-ratified per slice IMPL §
   * Driver Handoff Contract). Creates a queue item using the SAME
   * caller-managed db.transaction for transactional-scribe semantics
   * (workflow-projector folds step closure + next-qitem creation into
   * one atomic unit). Returns the persisted event AND qitem id so the
   * caller can defer notifySubscribers/maybeNudge until AFTER its
   * outer transaction commits.
   *
   * Caller MUST:
   *   1. Invoke this from inside a `db.transaction(() => {...})` block.
   *   2. After the outer txn commits, call:
   *        - eventBus.notifySubscribers(persistedEvent)
   *        - this.maybeNudge(qitemId, destinationSession, input.nudge)
   *   3. NOT call this from outside a transaction (will produce a
   *      half-state if the caller errors before committing).
   *
   * The split exists ONLY because notifySubscribers + maybeNudge are
   * post-commit side effects (subscribers should not see events for
   * data that may roll back; nudges should not fire for handoffs that
   * may roll back). For independent create()s that don't need to
   * compose with an outer transaction, use create() instead.
   */
  createWithinTransaction(input: QueueCreateInput): {
    qitemId: QitemId;
    persistedEvent: PersistedEvent;
    destinationSession: string;
    nudge: boolean | undefined;
  } {
    assertSteeredWake(input);
    if (!this.validateRig(input.destinationSession)) {
      throw destinationValidationError("destination_session", input.destinationSession, this.loadHumanRegistryFn);
    }
    // A successor (handedOffFrom) is checked like create; a row with no predecessor here is a workflow packet carrying its old packet's
    // target_repo forward (sqlite-workflow-runtime-committer), which is inherited by construction and not re-decided.
    if (input.handedOffFrom) this.assertTargetRepoAdmitted(input.sourceSession, input.targetRepo, this.predecessorTargetRepo(input));
    const result = this.createInTransactionalContext(input);
    return {
      qitemId: result.qitemId,
      persistedEvent: result.persistedEvent,
      destinationSession: input.destinationSession,
      nudge: input.nudge,
    };
  }

  /**
   * Create a daemon-owned in-progress workflow packet inside a caller-owned SQLite transaction (workspaces-q0ygw.3.5, EDG P3c).
   * Admits ONLY the synthetic `daemon:edg` destination, skips wake-intent staging (`nudge: false`), and immediately marks
   * the row `in-progress` with `claimed_at = ts` via `this.items.recordClaim(...)` so external creates can never target `daemon:edg`.
   */
  createDaemonInProgressWithinTransaction(
    input: QueueCreateInput & { readonly destinationSession: "daemon:edg" },
  ): {
    qitemId: QitemId;
    persistedEvent: PersistedEvent;
    destinationSession: "daemon:edg";
    nudge: false;
  } {
    assertSteeredWake(input);
    const result = this.createInTransactionalContext({ ...input, nudge: false });
    const ts = this.clock.now();
    this.items.recordClaim(result.qitemId, ts, null, () => null);
    this.transitions.append({
      qitemId: result.qitemId,
      state: "in-progress",
      actorSession: "daemon:edg",
      transitionNote: "claimed by daemon:edg guarded_exec",
      identityProvenance: null,
    });
    return {
      qitemId: result.qitemId,
      persistedEvent: result.persistedEvent,
      destinationSession: "daemon:edg",
      nudge: false,
    };
  }

  /** Called by the retired-target aggregate inside the row-settlement transaction. */
  createReplacementReturnWithinTransaction(item: import("./seat-messaging/ports.js").ReplacementReturnItem): PersistedEvent | null {
    if (!this.outbox) throw new QueueRepositoryError("wake_intent_store_unavailable", "Cannot seal a replacement return without its wake store.");
    const id = mintQitemId(item.qitemId);
    const existing = this.getById(id);
    if (existing) throw new QueueRepositoryError("return_id_conflict", "The replacement return item id is already in use.");
    const render = (rows: readonly { readonly id: string; readonly body: string }[]) => rows.map((row) => `${row.id}:\n${row.body}`).join("\n\n");
    const sections = [item.absent.length ? `Not delivered:\n${render(item.absent)}` : "",
      item.unknown.length ? `May have arrived (no evidence either way):\n${render(item.unknown)}` : ""].filter(Boolean);
    let created: ReturnType<QueueRepository["createWithinTransaction"]>;
    try {
      created = this.createWithinTransaction({ qitemId: id, sourceSession: "daemon@kernel", destinationSession: item.sender,
        tags: ["seat-messaging:returned"],
        ...replacementReturnFields({ seat: item.seat, messageIds: [...item.absent, ...item.unknown].map((row) => row.id) }),
        body: `Messages to ${item.seat} after target replacement:\n\n${sections.join("\n\n")}` });
    } catch (error) {
      if (error instanceof QueueRepositoryError && error.code === "unknown_destination_rig") return null;
      throw error;
    }
    this.stageWakeIntent(id, "daemon@kernel", item.sender, null, undefined);
    return created.persistedEvent;
  }

  /** Publish only after the enclosing transaction commits; the staged wake is durable already. */
  replacementReturnCommitted(item: import("./seat-messaging/ports.js").ReplacementReturnItem, event: PersistedEvent): void {
    this.events.publishCommitted(event);
    this.replacementWakeCommitted(wakeIntentIdOf(mintQitemId(item.qitemId)));
  }

  /**
   * Internal: insert + transition + emit event. Caller is responsible
   * for transaction wrapping (the public create() wraps; the public
   * createWithinTransaction() does not — caller's outer transaction
   * provides the atomic boundary).
   */
  private createInTransactionalContext(
    input: QueueCreateInput,
    opts?: { allowAmbiguousUnrecorded?: boolean },
  ): {
    qitemId: QitemId;
    persistedEvent: PersistedEvent;
  } {
    // OPR.0.4.4.19 FR-4/FR-5 — human-routed items require summary +
    // evidence_ref at the domain write path (the validateClosure pattern).
    // The validator is a no-op for non-human-routed items (BR-1).
    const humanRoute = validateHumanRoute({
      tier: input.tier ?? null,
      destinationSession: input.destinationSession,
      summary: input.summary ?? null,
      evidenceRef: input.evidenceRef ?? null,
    });
    if (!humanRoute.ok) {
      throw new QueueRepositoryError(humanRoute.code, humanRoute.message, {
        missingFields: humanRoute.missingFields,
      });
    }
    const rawHumanIntent: unknown = input.humanIntent;
    if (rawHumanIntent != null && rawHumanIntent !== "decision" && rawHumanIntent !== "update") {
      throw new QueueRepositoryError("invalid_human_notification", "humanIntent must be decision or update; omission retains legacy decision behavior.");
    }
    if (input.humanDetail != null && (typeof input.humanDetail !== "string" || !input.humanDetail.trim())) {
      throw new QueueRepositoryError("invalid_human_notification", "humanDetail must be nonempty supplemental text or omitted.");
    }
    if (input.humanIntent != null || input.humanDetail != null) {
      if (!isHumanSeatSessionRef(input.destinationSession)) {
        throw new QueueRepositoryError("invalid_human_notification", "humanIntent/humanDetail require a human destination; agent continuation belongs in its own qitem.");
      }
      if (!this.items.offers("notification")) throw new QueueRepositoryError("invalid_human_notification", "Human notification fields require the current queue schema; they were not saved.");
    }
    if (input.replyTo != null) this.validateReplyTo(input.replyTo, input.humanIntent);
    let humanQuestions: HumanQuestion[] | null = null;
    if (input.humanQuestions != null) {
      if (!isHumanSeatSessionRef(input.destinationSession)) {
        throw new QueueRepositoryError("invalid_human_questions", "humanQuestions require a human destination: only a human can click the options.");
      }
      // Omitted intent is a decision (legacy behavior), so it may carry questions too.
      if (input.humanIntent === "update") {
        throw new QueueRepositoryError("invalid_human_questions", "humanQuestions are refused on an update: they ask the human to decide. Use humanIntent decision.");
      }
      const parsed = parseHumanQuestions(input.humanQuestions);
      if (!parsed.ok) throw new QueueRepositoryError("invalid_human_questions", parsed.error);
      if (!this.items.offers("questions")) throw new QueueRepositoryError("invalid_human_questions", "humanQuestions require the current queue schema; they were not saved.");
      humanQuestions = parsed.questions;
    }
    const id = input.qitemId ?? newQitemId(this.clock.now());
    const ts = this.clock.now();
    const priority = input.priority ?? "routine";
    const tier = input.tier ?? null;
    const tags = input.tags ? JSON.stringify(input.tags) : null;
    const chain = input.chainOfRecord ? JSON.stringify(input.chainOfRecord) : null;
    const expiresAt = input.expiresAt == null ? null : timeTextOf(input.expiresAt);
    const targetRepo = input.targetRepo ?? null;
    // 0.5.1-53 Atom 2b — supersession back-link (successor -> the row it replaced). Absent for a normal create.
    const handedOffFrom = input.handedOffFrom ?? null;
    let destinationTarget: TargetNode;
    try {
      destinationTarget = this.resolveDestinationTarget(input.destinationSession);
    } catch (err) {
      if (opts?.allowAmbiguousUnrecorded && err instanceof TargetNodeAdmissionError) {
        destinationTarget = targetNode.unrecorded(err.code);
      } else {
        throw err;
      }
    }

    this.items.insertCreatedItem({ id, at: ts, source: input.sourceSession, destination: input.destinationSession,
      priority, tier, tags, expiresAt, chain, handedOffFrom, body: input.body, targetRepo, destinationTarget });
    this.persistSummary(id, input.summary ?? null);
    this.persistEvidenceRef(id, input.evidenceRef ?? null);
    this.items.setHumanIntent(id, input.humanIntent ?? null, input.humanDetail ?? null);
    const replyTo = input.replyTo
      ?? (input.inboundReplyTo != null && this.items.offers("reply-threading") && this.getById(input.inboundReplyTo) ? input.inboundReplyTo : null);
    if (replyTo != null) {
      this.items.setReplyTo(id, replyTo);
    }
    if (humanQuestions) {
      this.items.setHumanQuestions(id, humanQuestions);
    }
    this.persistMintingGeneration(id, input.sourceSession);
    const notification = this.classifyOwnerNotification({
      action: "create",
      humanIntent: input.humanIntent,
      destinationSession: input.destinationSession,
      nextState: "pending",
    });
    this.transitions.append({
      qitemId: id,
      state: "pending",
      actorSession: input.sourceSession,
      transitionNote: "created",
      identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
      ownerNotificationKind: notification?.kind,
      ownerNotificationLevel: notification?.level,
    });
    const persistedEvent = this.events.recordInTransaction({
      type: "queue.created",
      qitemId: id,
      sourceSession: input.sourceSession,
      destinationSession: input.destinationSession,
      priority,
      tier,
      summary: input.summary ?? null,
    });
    return { qitemId: id, persistedEvent };
  }

  private validateReplyTo(replyTo: QitemId, humanIntent: QueueCreateInput["humanIntent"]): void {
    if (humanIntent !== "update") {
      throw new QueueRepositoryError("reply_to_requires_update", "replyTo is accepted only with humanIntent update; a decision keeps its own thread so its reply stays unambiguous.");
    }
    if (!this.items.offers("reply-threading")) throw new QueueRepositoryError("invalid_human_notification", "replyTo requires the current queue schema; it was not saved.");
    if (!this.getById(replyTo)) throw new QueueRepositoryError("reply_to_not_found", `replyTo names no qitem on this host: ${replyTo}.`);
    // An item with a live human gate or no usable root is not refused here: delivery posts
    // the update top-level and records why (deriveReplyToChoice in slack-subsystem).
  }

  /**
   * Transactional handoff: close the source qitem (state=done,
   * closure_reason=handed_off_to) and create a new qitem owned by `toSession`,
   * with `handed_off_from` recording the chain. One atomic transaction.
   */
  /**
   * Publish post-commit queue events and schedule wake-intent delivery for an already-committed
   * caller-owned transaction (workspaces-q0ygw.3.3).
   */
  publishCommittedEventsAndWake(persistedEvents: readonly PersistedEvent[], wakeIntentOutboxId: string | null): void {
    for (const e of persistedEvents) {
      this.events.publishCommitted(e);
    }
    if (wakeIntentOutboxId !== null) {
      this.deliverWakeIntentAfterCommit(wakeIntentOutboxId);
    }
  }

  private executeHandoffInTransaction(
    input: QueueHandoffInput,
    sourceCloseState: "handed-off" | "done",
    insertSuccessor: (args: Parameters<QueueItems["insertHandoffSuccessor"]>[0]) => void,
  ): QueueHandoffTransactionResult {
    assertSteeredWake(input);
    const source = this.getById(input.qitemId);
    if (!source) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`,
      );
    }
    if (isTerminalState(source.state)) {
      throw new QueueRepositoryError(
        "qitem_already_terminal",
        `qitem ${input.qitemId} is already in terminal state ${source.state}`,
      );
    }
    if (!this.validateRig(input.toSession)) {
      throw destinationValidationError("to_session", input.toSession, this.loadHumanRegistryFn);
    }
    // An explicit target_repo on a handoff is authored by the handing-off seat (an absent one inherits the source's).
    this.assertTargetRepoAdmitted(input.fromSession, input.targetRepo, null);

    const newId = newQitemId(this.clock.now());
    const ts = this.clock.now();
    // The successor inherits by the one rule every handoff path shares (queue-handoff-successor.ts, workspaces-egy6.11).
    const successor = inheritHandoffSuccessor(source, input);
    const { body, priority, tier, targetRepo } = successor;
    const tags = successor.tags ? JSON.stringify(successor.tags) : null;
    const chain = JSON.stringify(successor.chainOfRecord);

    // OPR.0.4.4.19 FR-4/FR-5 — the handoff authors a NEW qitem; when that
    // new item is human-routed it requires its OWN summary + evidence_ref
    // (neither is inherited from the source — 044 semantics preserved).
    const humanRoute = validateHumanRoute({
      tier,
      destinationSession: input.toSession,
      summary: input.summary ?? null,
      evidenceRef: input.evidenceRef ?? null,
    });
    if (!humanRoute.ok) {
      throw new QueueRepositoryError(humanRoute.code, humanRoute.message, {
        missingFields: humanRoute.missingFields,
      });
    }

    const events: PersistedEvent[] = [];
    const isComplete = sourceCloseState === "done";
    this.items.recordHandoff(source.qitemId, sourceCloseState, ts, input.toSession, input.toSession);

    this.transitions.append({
      qitemId: source.qitemId,
      state: sourceCloseState,
      actorSession: input.fromSession,
      transitionNote: input.transitionNote ?? (isComplete ? `handoff-and-complete to ${input.toSession}` : `handed off to ${input.toSession}`),
      closureReason: "handed_off_to",
      closureTarget: input.toSession,
      identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
    });

    // OPR.0.5.8.1 S1b — retire any park-generated timer on terminal handoff close.
    this.retireParkGeneratedTimer(source.qitemId, isComplete ? "park_ended:done" : "park_ended:handed-off");

    const destinationTarget = this.resolveDestinationTarget(input.toSession);

    insertSuccessor({
      id: newId, at: instantOf(new Date(ts)), source: input.fromSession, destination: input.toSession,
      priority, tier, tags, handedOffFrom: source.qitemId, chain, body, targetRepo, destinationTarget,
    });

    this.persistSummary(newId, input.summary ?? null);
    this.persistEvidenceRef(newId, input.evidenceRef ?? null);
    this.persistMintingGeneration(newId, input.fromSession);

    const successorNotification = this.classifyOwnerNotification({
      action: "create",
      destinationSession: input.toSession,
      nextState: "pending",
    });
    this.transitions.append({
      qitemId: newId,
      state: "pending",
      actorSession: input.fromSession,
      transitionNote: isComplete ? `handoff-and-complete from ${source.qitemId}` : `handoff from ${source.qitemId}`,
      ...(isComplete ? {} : { identityProvenance: input.identityProvenance ?? null }),
      ownerNotificationKind: successorNotification?.kind,
      ownerNotificationLevel: successorNotification?.level,
    });

    // W1-a: the durable wake intent joins the SAME transaction as the close +
    // successor create. If this (or anything above) throws, the whole act rolls
    // back — one act or none.
    this.stageWakeIntent(newId, input.fromSession, input.toSession, input.identityProvenance ?? null, input.nudge, input.steer, destinationTarget);

    const handoffEvent = this.events.recordInTransaction({
      type: "queue.handed_off",
      qitemId: source.qitemId,
      fromSession: input.fromSession,
      toSession: input.toSession,
      closureReason: "handed_off_to",
      summary: source.summary ?? null,
    });
    events.push(handoffEvent);

    // OPR.0.5.6.26 — a handed-off/done blocker actuates its attached rows through the one
    // propagation site, with the update path's exact effect set.
    for (const dependentEvent of this.propagateBlockerCompletion({
      qitemId: source.qitemId,
      terminalState: sourceCloseState,
      actorSession: input.fromSession,
      identityProvenance: input.identityProvenance ?? null,
      ts,
    })) {
      events.push(dependentEvent);
    }

    const createdEvent = this.events.recordInTransaction({
      type: "queue.created",
      qitemId: newId,
      sourceSession: input.fromSession,
      destinationSession: input.toSession,
      priority,
      tier,
      summary: input.summary ?? null,
    });
    events.push(createdEvent);

    // W1-c: the seam guard — the LAST statement in the terminal txn. A close
    // that intended a wake cannot commit without its durable intent; a throw
    // here rolls the whole act back at the seam.
    this.assertTerminalClosureHasIntent(source.qitemId, newId, input.nudge);

    return {
      closed: this.getByIdOrThrow(source.qitemId),
      created: this.getByIdOrThrow(newId),
      persistedEvents: events,
      wakeIntentOutboxId: input.nudge !== false ? wakeIntentIdOf(newId) : null,
    };
  }

  /**
   * Transactional handoff: closes source as `handed-off` and creates a new
   * successor qitem with chain_of_record preserved.
   */
  handoff(input: QueueHandoffInput): Promise<{ closed: QueueItem; created: QueueItem }> {
    return new Promise((resolve) => {
      const committed = this.transaction(() => this.handoffWithinTransaction(input))();
      this.publishCommittedEventsAndWake(committed.persistedEvents, committed.wakeIntentOutboxId);
      resolve({ closed: committed.closed, created: committed.created });
    });
  }

  /**
   * Execute {@link handoff} inside a caller-owned SQLite transaction (workspaces-q0ygw.3.3).
   * Opens no transaction and publishes no events; caller MUST invoke {@link publishCommittedEventsAndWake}
   * strictly after the enclosing transaction commits.
   */
  handoffWithinTransaction(input: QueueHandoffInput): QueueHandoffTransactionResult {
    return this.executeHandoffInTransaction(input, "handed-off", (args) => { this.items.insertHandoffSuccessor(args); });
  }

  /**
   * Variant of {@link handoff} that closes the source qitem as `done`
   * (terminal closure) instead of `handed-off` (intermediate). Same atomic
   * close+create, same chain_of_record semantics, same default-nudge behavior.
   * Use when the source seat is fully complete with the work — no follow-up
   * tracking needed against the source qitem.
   */
  handoffAndComplete(input: QueueHandoffAndCompleteInput): Promise<{ closed: QueueItem; created: QueueItem }> {
    return new Promise((resolve) => {
      const committed = this.transaction(() => this.handoffAndCompleteWithinTransaction(input))();
      this.publishCommittedEventsAndWake(committed.persistedEvents, committed.wakeIntentOutboxId);
      resolve({ closed: committed.closed, created: committed.created });
    });
  }

  /**
   * Execute {@link handoffAndComplete} inside a caller-owned SQLite transaction (workspaces-q0ygw.3.3).
   * Opens no transaction and publishes no events; caller MUST invoke {@link publishCommittedEventsAndWake}
   * strictly after the enclosing transaction commits.
   */
  handoffAndCompleteWithinTransaction(input: QueueHandoffAndCompleteInput): QueueHandoffTransactionResult {
    return this.executeHandoffInTransaction(input, "done", (args) => { this.items.insertHandoffSuccessor(args); });
  }

  /**
   * OPR.0.4.6.MH3 FR-4 (C2): the cross-host HANDOFF use case, shared by /handoff (the source closes `handed-off`) and
   * /handoff-and-complete (it closes `done`). The local atomic close+create cannot span two databases, so the boundary is
   * bridged in the arch-ruled Q-c order (workspaces-egy6.11 moved it here from routes/queue.ts):
   *
   *   (1) decide (planCrossHostHandoff): the deterministic successor id, the custody key, the inherited fields; a source
   *       already closed toward a different target is a conflict BEFORE any forward;
   *   (2) create the successor FIRST through `createSuccessor` (the transport is the caller's: a forward to the target
   *       daemon, or the in-process create of a self-forward retry); a failure leaves the source untouched (never-drop);
   *   (3) close the local source SECOND (closeCrossHostHandoffSource: an already-closed source with the matching target
   *       absorbs; a mismatch throws cross_host_close_conflict).
   *
   * The target-side successor carries lineage through chain_of_record and the provenance tags; the local-only
   * handed_off_from column is not part of the create and stays NULL on the target (R2b's opaque-lineage contract).
   */
  async handoffAcrossHosts<F>(
    input: {
      qitemId: QitemId;
      fromSession: string;
      /** Two-part `member@rig` destination (BR-1). */
      toSession: string;
      hostId: string;
      terminalState: "handed-off" | "done";
      transitionNote?: string | undefined;
      overrides: HandoffSuccessorOverrides<QueuePriority>;
    },
    createSuccessor: (successor: { qitemId: QitemId; fields: HandoffSuccessorFields<QueuePriority> }) =>
      Promise<{ ok: true; payload: unknown } | { ok: false; failure: F }>,
  ): Promise<
    | { kind: "not_found" }
    | { kind: "conflict"; existingClosureTarget: string | null; attemptedClosureTarget: string }
    | { kind: "not_created"; failure: F }
    /** The successor exists but the source close threw (a conflict or a damaged row); the error is the close's own. */
    | { kind: "close_failed"; error: unknown }
    | { kind: "handed_off"; closed: QueueItem; created: unknown }
  > {
    const source = this.getById(input.qitemId);
    if (!source) return { kind: "not_found" };
    const plan = planCrossHostHandoff(source, { toSession: input.toSession, hostId: input.hostId, overrides: input.overrides });
    if (plan.kind === "conflict") return plan;
    const created = await createSuccessor({ qitemId: plan.successorId, fields: plan.successor });
    if (!created.ok) return { kind: "not_created", failure: created.failure };
    let closed: { item: QueueItem; absorbed: boolean };
    try {
      closed = this.closeCrossHostHandoffSource({
        qitemId: source.qitemId,
        fromSession: input.fromSession,
        toSession: input.toSession,
        closureTarget: plan.closureTarget,
        terminalState: input.terminalState,
        transitionNote: input.transitionNote,
      });
    } catch (error) {
      return { kind: "close_failed", error };
    }
    return { kind: "handed_off", closed: closed.item, created: created.payload };
  }

  /**
   * OPR.0.4.6.MH3 FR-4 (C2, arch Q-c): the LOCAL half of a cross-host
   * handoff — close the source row AFTER the successor-create was forwarded
   * to (and accepted by) the target host. The two sides live in two DBs, so
   * this is deliberately NOT the atomic close+create of {@link handoff}: the
   * boundary is bridged by message-passing (successor-create FIRST on the
   * origin host, this source-close SECOND — never the reverse, so a crash
   * between the two leaves a live duplicate the idempotent re-drive
   * converges, never a dropped potato).
   *
   * Re-drive semantics (FR-4/FR-5, the interrupted-close case):
   *   - source already terminal WITH a MATCHING closureTarget → idempotent
   *     absorb: return the stored row unchanged (`absorbed: true`) — no
   *     second close, no second event.
   *   - source already terminal with a MISMATCHED closureTarget → structured
   *     `cross_host_close_conflict` (someone else closed it meanwhile —
   *     surface, never overwrite).
   *   - otherwise → close exactly like the local handoff's close leg:
   *     `closure_reason=handed_off_to`; `closure_target` carries the
   *     host-qualified successor key `<qitem-id>@<host>` (custody metadata,
   *     never a local lookup key); `handed_off_to`
   *     stays the two-part `member@rig` (BR-1 — session-string carriers
   *     never gain `@host`).
   */
  /**
   * Composable within-transaction counterpart of {@link closeCrossHostHandoffSource} (workspaces-q0ygw.3.4, EDG P3e):
   * executes the exact same idempotent source-close and blocker propagation inside the caller's enclosing SQLite transaction,
   * returning persisted events for strictly post-commit publication.
   */
  closeCrossHostHandoffSourceWithinTransaction(
    input: {
      qitemId: QitemId;
      fromSession: string;
      toSession: string;
      closureTarget: string;
      terminalState: "handed-off" | "done";
      transitionNote?: string | undefined;
    },
    recordHandoff: (
      id: QitemId,
      state: "handed-off" | "done",
      at: Instant,
      toSession: string,
      closureTarget: string,
    ) => void = (id, state, at, to, target) => { this.items.recordHandoff(id, state, at, to, target); },
  ): { item: QueueItem; absorbed: boolean; persistedEvents: PersistedEvent[] } {
    const source = this.getById(input.qitemId);
    if (!source) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    if (isTerminalState(source.state)) {
      if (source.closureTarget === input.closureTarget) {
        return { item: source, absorbed: true, persistedEvents: [] };
      }
      throw new QueueRepositoryError(
        "cross_host_close_conflict",
        `qitem ${input.qitemId} is already closed toward ${source.closureTarget ?? "<no closure_target>"} — this re-drive names ${input.closureTarget}; surfacing the conflict, never overwriting`,
        {
          qitemId: input.qitemId,
          existingClosureTarget: source.closureTarget,
          attemptedClosureTarget: input.closureTarget,
        },
      );
    }

    const ts = this.clock.now();
    const events: PersistedEvent[] = [];

    recordHandoff(input.qitemId, input.terminalState, ts, input.toSession, input.closureTarget);

    this.transitions.append({
      qitemId: input.qitemId,
      state: input.terminalState,
      actorSession: input.fromSession,
      transitionNote: input.transitionNote ?? `cross-host handoff to ${input.toSession}`,
      closureReason: "handed_off_to",
      closureTarget: input.closureTarget,
    });

    this.retireParkGeneratedTimer(input.qitemId, `park_ended:${input.terminalState}`);

    const handoffEvent = this.events.recordInTransaction({
      type: "queue.handed_off",
      qitemId: input.qitemId,
      fromSession: input.fromSession,
      toSession: input.toSession,
      closureReason: "handed_off_to",
      summary: source.summary ?? null,
    });
    events.push(handoffEvent);

    for (const dependentEvent of this.propagateBlockerCompletion({
      qitemId: input.qitemId,
      terminalState: input.terminalState,
      actorSession: input.fromSession,
      identityProvenance: null,
      ts,
    })) {
      events.push(dependentEvent);
    }

    return { item: this.getByIdOrThrow(input.qitemId), absorbed: false, persistedEvents: events };
  }

  closeCrossHostHandoffSource(input: {
    qitemId: QitemId;
    fromSession: string;
    /** Two-part `member@rig` destination — the session-string carrier (BR-1). */
    toSession: string;
    /** Host-qualified successor `<qitem-id>@<host>` closure target. */
    closureTarget: string;
    /** `handed-off` for /handoff; `done` for /handoff-and-complete. */
    terminalState: "handed-off" | "done";
    transitionNote?: string | undefined;
  }): { item: QueueItem; absorbed: boolean } {
    const result = this.transaction(() =>
      this.closeCrossHostHandoffSourceWithinTransaction(input, (id, state, at, to, target) => { this.items.recordHandoff(id, state, at, to, target); },
      ),
    )();
    for (const e of result.persistedEvents) {
      this.events.publishCommitted(e);
    }
    return { item: result.item, absorbed: result.absorbed };
  }

  /**
   * `whoami` — return the seat's queue position from the daemon's perspective.
   * Counts active qitems (pending + in-progress + blocked) destined for the
   * caller, lists the most recent active qitems, and reports counts for the
   * caller's outgoing source role too. Read-only; no mutations.
   *
   * Per PL-004 Phase A § Routes: GET /api/queue/whoami.
   */
  whoami(session: string, opts?: { recentLimit?: number | undefined }): {
    session: string;
    asDestination: { pending: number; inProgress: number; blocked: number; recent: (QueueItem & QueueDestinationNodeMeta)[] };
    asSource: { total: number };
    /** The current node's in-progress rows, unbounded (the input for anything that reasons about how many batons the seat holds). */
    inProgress: (QueueItem & QueueDestinationNodeMeta)[];
    /** Rows in `recent` or in progress that were recorded for a prior node of the seat, each once, first seen first. */
    prior: (QueueItem & QueueDestinationNodeMeta)[];
  } {
    const limit = Math.max(1, Math.min(opts?.recentLimit ?? 25, 200));
    // Keep the selected rows on one read snapshot, as the former single SELECT did.
    const recentRows = this.items.withReadSnapshot(() =>
      this.items.recentActiveIdsForDestination(session, limit)
        .flatMap((id) => {
          const item = this.items.itemById(id);
          return item === undefined ? [] : [item];
        }),
    );
    const sourceTotal = this.items.countSource(session);
    // workspaces-pocg.34 F603: the seat's current work is decided here, under the ldf4 rule countOpenFor applies; the route only shapes it.
    const recent = splitByDestinationNode(this.labelDestinationNodes(this.rowsToItems(recentRows, true, "mark")));
    const inProgress = splitByDestinationNode(this.labelDestinationNodes(this.rowsToItems(this.items.inProgressForDestination(session))));
    const prior: Map<QitemId, QueueItem & QueueDestinationNodeMeta> = new Map();
    for (const row of [...recent.prior, ...inProgress.prior]) if (!prior.has(row.qitemId)) prior.set(row.qitemId, row);
    return {
      session,
      asDestination: {
        // 43k2.65 (census fork): the seat's own open work, under the rule countOpenFor applies (prior-node rows excluded).
        ...this.currentDestinationCounts(session),
        recent: recent.current,
      },
      asSource: { total: sourceTotal },
      inProgress: inProgress.current,
      prior: [...prior.values()],
    };
  }

  /**
   * Every in-progress row destined for `session`, UNBOUNDED and single-state.
   *
   * `whoami`'s `recent` is a display projection: it is capped (default 25, max 200) and
   * mixes pending/in-progress/blocked. Anything that must reason about how many batons a
   * seat truly holds — in particular a refusal that fires on ambiguity — cannot read it,
   * because a second in-progress row sitting past the cap is invisible and the refusal
   * silently degrades into a confident answer. This is that authoritative input.
   */
  /** workspaces-ja6y / workspaces-h54l: how many rows addressed to a session are open work: pending (not yet claimed), in progress (claimed) or
   *  blocked (parked, still owned), excluding prior-node rows under the ldf4 domain rule. A settled row is not work, and a row the session SENT is
   *  not work addressed to it. The one definition of "this seat owns work" the idle-seat alert reads (a seat is not idle while it has any). */
  countOpenFor(destinationSession: string, liveNodeId?: NodeId): number {
    if (liveNodeId !== undefined || this.seatDirectory !== undefined) {
      return this.items.countDestinationStates(destinationSession, ACTIVE_QUEUE_STATES, {
        ...(liveNodeId !== undefined ? { liveNodeId } : {}),
        ...(this.seatDirectory !== undefined ? { seatDirectory: this.seatDirectory } : {}),
      });
    }
    return this.items.countDestinationStates(destinationSession, ACTIVE_QUEUE_STATES);
  }

  /** workspaces-43k2.65 F429: the work a seat's CURRENT node holds, per open state: the rows countOpenFor counts (the ldf4 rule excludes
   *  rows recorded for a prior node of the seat), split by state. whoami's own counts are raw; this is the seat's answer. */
  currentDestinationCounts(destinationSession: string): { pending: number; inProgress: number; blocked: number } {
    const opts = this.seatDirectory !== undefined ? { seatDirectory: this.seatDirectory } : undefined;
    const of = (state: QueueState): number => this.items.countDestinationStates(destinationSession, [state], opts);
    return { pending: of("pending"), inProgress: of("in-progress"), blocked: of("blocked") };
  }

  /** The in-progress rows of the seat's CURRENT node (workspaces-pocg.34 F603): rows recorded for a prior node are not the seat's work. */
  listInProgressForDestination(session: string): QueueItem[] {
    const rows = this.rowsToItems(this.items.inProgressForDestination(session));
    const current = new Set(splitByDestinationNode(this.labelDestinationNodes(rows)).current.map((row) => row.qitemId));
    return rows.filter((row) => current.has(row.qitemId));
  }

  /** A queue item entering pending or in-progress carries no closure metadata.
   * Call inside the same transaction as each state write; transition history is retained. */
  private clearActiveClosure(qitemId: QitemId, state: QueueState): void {
    if (state !== "pending" && state !== "in-progress") return;
    this.items.clearActiveClosure(qitemId);
  }

  /** workspaces-ldf4.5 (Option 3b): enforce explicit adoption (--adopt) when claiming or updating a prior-node qitem. */
  private resolvePriorNodeAdoption(opts: {
    readonly qitem: QueueItem;
    readonly actorSession: string;
    readonly verb: "claim" | "update";
    readonly adopt?: boolean | undefined;
    readonly exempt?: boolean;
  }): { readonly adopted: false } | { readonly adopted: true; readonly adoptedTarget: TargetNode; readonly priorLabel: string } {
    if (opts.exempt) return { adopted: false };
    const currentTarget = this.destinationTargetOf(opts.qitem.qitemId);
    const status = this.classifyDestinationTarget(opts.qitem.destinationSession, currentTarget);
    if (!isPriorNodeDestination(status)) return { adopted: false };
    const priorNodeId = currentTarget.kind === "node" ? currentTarget.nodeId : null;
    const priorLabel = priorNodeId ?? "no-local-node";
    const priorPhrase = priorNodeId ? `node ${priorNodeId}` : "absent seat at admission";
    const fallbackCmd = `rig queue fallback ${opts.qitem.qitemId} --destination <seat>`;
    const adoptCmd = `rig queue claim ${opts.qitem.qitemId} --adopt`;
    const baseMeta = {
      qitemId: opts.qitem.qitemId,
      destinationSession: opts.qitem.destinationSession,
      destinationNodeStatus: status,
      priorNodeId,
    };
    if (opts.adopt !== true) {
      const whatToDo = `reroute with '${fallbackCmd}' or adopt explicitly with '${adoptCmd}'`;
      throw new QueueRepositoryError(
        "prior_node_qitem",
        `qitem ${opts.qitem.qitemId} belongs to ${status} ${priorPhrase} for ${opts.qitem.destinationSession}; refusing ${opts.verb} without --adopt. Reroute with ${fallbackCmd} or adopt with ${adoptCmd}.`,
        { ...baseMeta, what_to_do: whatToDo },
      );
    }
    if (opts.actorSession !== opts.qitem.destinationSession) {
      const whatToDo = `reroute with '${fallbackCmd}' or cancel with 'rig queue update ${opts.qitem.qitemId} --state canceled'`;
      throw new QueueRepositoryError(
        "prior_node_qitem",
        `only destination seat ${opts.qitem.destinationSession} can --adopt qitem ${opts.qitem.qitemId} (actor was ${opts.actorSession}); use ${fallbackCmd} instead.`,
        { ...baseMeta, what_to_do: whatToDo },
      );
    }
    const adoptedTarget = this.resolveDestinationTarget(opts.qitem.destinationSession);
    if (adoptedTarget.kind !== "node") {
      const whatToDo = `reroute with '${fallbackCmd}' (no live node exists for ${opts.qitem.destinationSession} to adopt onto)`;
      throw new QueueRepositoryError(
        "prior_node_qitem",
        `cannot --adopt qitem ${opts.qitem.qitemId}: destination ${opts.qitem.destinationSession} has no live node (${status} ${priorPhrase}). Reroute with ${fallbackCmd}.`,
        { ...baseMeta, what_to_do: whatToDo },
      );
    }
    return { adopted: true, adoptedTarget, priorLabel };
  }

  /**
   * Mark a qitem `in-progress` (claim). Computes closure_required_at from tier.
   */
  claim(input: QueueClaimInput): QueueItem {
    const qitem = this.getById(input.qitemId);
    if (!qitem) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    if (qitem.destinationSession !== input.destinationSession) {
      throw new QueueRepositoryError(
        "claim_destination_mismatch",
        `qitem ${input.qitemId} destination is ${qitem.destinationSession}, not ${input.destinationSession}`
      );
    }
    if (qitem.state !== "pending" && qitem.state !== "blocked") {
      throw new QueueRepositoryError(
        "qitem_not_claimable",
        `qitem ${input.qitemId} is in state ${qitem.state}; only pending/blocked are claimable`
      );
    }

    const adoption = this.resolvePriorNodeAdoption({
      qitem,
      actorSession: input.destinationSession,
      verb: "claim",
      adopt: input.adopt,
    });

    const ts = this.clock.now();
    const closureRequiredAt = computeClosureRequiredAt(ts, qitem.tier);

    // GHOST-STAGE (e/Class-B): stamp the CLAIMANT's occupant generation. THIS is the ghost
    // discriminator — under a handover the successor reuses the seat name, so a name-scoped release
    // would neutralize the successor's own claims; the retiring generation's claims are released by gen.
    const txn = this.transaction(() => {
      this.items.recordClaim(input.qitemId, ts, closureRequiredAt, () => this.resolveOccupantGeneration?.(input.destinationSession) ?? null);
      if (adoption.adopted) {
        this.items.updateDestinationTarget(input.qitemId, adoption.adoptedTarget, ts);
      }

      this.clearActiveClosure(input.qitemId, "in-progress");
      this.transitions.append({
        qitemId: input.qitemId,
        state: "in-progress",
        actorSession: input.destinationSession,
        transitionNote: adoption.adopted ? `${CLAIM_ADOPTED_NOTE_PREFIX}${adoption.priorLabel}` : CLAIM_TRANSITION_NOTE,
        // Preserve the former gate as an audit pointer without marking a closure
        // or changing the note execution-view uses to exclude claim activity.
        closureTarget: qitem.state === "blocked" ? qitem.blockedOn ?? undefined : undefined,
        identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
      });

      // OPR.0.5.8.1 S1b — CLAIM-RESUME. A blocked row is claimable ("only
      // pending/blocked are claimable"), so claiming is a real exit from a park
      // and it writes state directly rather than through update(). This is the
      // very transition the story contract named, and my first repair pinned it
      // through `update()` — a different spelling of the same outcome, which is
      // why it looked covered.
      this.retireParkGeneratedTimer(input.qitemId, "park_ended:claimed");

      return this.events.recordInTransaction({
        type: "queue.claimed",
        qitemId: input.qitemId,
        destinationSession: input.destinationSession,
        claimedAt: ts,
        closureRequiredAt,
        summary: qitem.summary ?? null,
      });
    });

    const persistedEvent = txn();
    this.events.publishCommitted(persistedEvent);
    return this.getByIdOrThrow(input.qitemId);
  }

  unclaim(qitemId: QitemId, destinationSession: string, reason: string, identityProvenance?: string | null): QueueItem {
    const qitem = this.getById(qitemId);
    if (!qitem) {
      throw new QueueRepositoryError("qitem_not_found", `qitem ${qitemId} not found`);
    }
    if (qitem.state !== "in-progress") {
      throw new QueueRepositoryError(
        "qitem_not_in_progress",
        `qitem ${qitemId} is in state ${qitem.state}; only in-progress can be unclaimed`
      );
    }
    const ts = this.clock.now();

    const txn = this.transaction(() => {
      // (e/Class-B): returning to pending releases the claim, so clear the claimant-generation stamp
      // (the item is now unclaimed; a fresh claimant will re-stamp its own generation).
      this.items.recordUnclaim(qitemId, ts);

      this.clearActiveClosure(qitemId, "pending");
      this.transitions.append({
        qitemId,
        state: "pending",
        actorSession: destinationSession,
        transitionNote: `unclaimed: ${reason}`,
        identityProvenance: identityProvenance ?? null, // P21 §4 era-stamp
      });

      return this.events.recordInTransaction({
        type: "queue.unclaimed",
        qitemId,
        destinationSession,
        reason,
        summary: qitem.summary ?? null,
      });
    });

    const persistedEvent = txn();
    this.events.publishCommitted(persistedEvent);
    return this.getByIdOrThrow(qitemId);
  }

  /**
   * General state mutator. Routes through hot-potato strict-rejection on
   * `done` transitions. All transitions append to the log.
   *
   * Phase B R2: emits queue.updated event atomically with the UPDATE +
   * transition log append, so the view-event-bridge can wake SSE consumers
   * on /api/views/:name/sse for normal state transitions (pending → blocked,
   * in-progress → done, closure, escalation). Phase A write semantics are
   * UNCHANGED — only an additional event emission inside the existing
   * transaction. This is an explicit narrow event-only extension to a
   * Phase A write surface so update-path mutations are visible to the
   * view bridge.
   */
  update(input: QueueUpdateInput): QueueItem {
    const txn = this.transaction(() => this.updateInTransactionalContext(input));
    const result = txn();
    for (const event of result.persistedEvents) this.events.publishCommitted(event);
    return this.getByIdOrThrow(input.qitemId);
  }

  /**
   * PL-004 Phase D extension point (orch-ratified per slice IMPL Driver
   * Handoff Contract / Guard R1 repair). Same closure validation +
   * UPDATE + transition log + queue.updated event as update(), but
   * runs inside the caller's outer db.transaction so it composes with
   * workflow-projector's transactional-scribe contract.
   *
   * Caller MUST:
   *   1. Invoke from inside a `db.transaction(() => {...})` block.
   *   2. After the outer txn commits, call:
   *        eventBus.notifySubscribers(persistedEvent)
   *   3. NOT call this from outside a transaction (will produce a
   *      half-state if the caller errors before committing).
   *
   * Closure validation runs at call time (before the UPDATE) so a
   * Phase A invariant violation (e.g., state=done without closure_reason)
   * throws before the workflow projector's outer transaction can commit
   * any partial state. The Phase A hot-potato strict-rejection rule
   * therefore applies to workflow projection unchanged.
   */
  updateWithinTransaction(input: QueueUpdateInput): {
    qitemId: QitemId;
    persistedEvent: PersistedEvent;
    persistedEvents: PersistedEvent[];
  } {
    const result = this.updateInTransactionalContext(input);
    return { qitemId: input.qitemId, ...result };
  }

  /** Internal read-only audit pointer for non-state receipts. Never search past a state write. */
  retainedClaimBlocker(qitemId: QitemId): string | undefined {
    const latest = this.transitionLog.listForQitem(qitemId).at(-1);
    // Explicit state writes do not carry this non-closure audit pointer. Do not
    // search past one, even if an older claim still records a gate in history.
    return latest?.state === "in-progress" && latest.closureReason === null
      ? latest.closureTarget ?? undefined
      : undefined;
  }

  /**
   * Internal: closure validation + UPDATE + transition log + emit
   * queue.updated event. Caller is responsible for transaction wrapping
   * (the public update() wraps; the public updateWithinTransaction()
   * composes inside the caller's outer transaction).
   */
  private updateInTransactionalContext(input: QueueUpdateInput): {
    persistedEvent: PersistedEvent;
    persistedEvents: PersistedEvent[];
  } {
    const qitem = this.getById(input.qitemId);
    if (!qitem) {
      throw new QueueRepositoryError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`
      );
    }
    const hasNote = typeof input.transitionNote === "string" && input.transitionNote.trim().length > 0;
    const validSummary = typeof input.summary === "string" && input.summary.trim().length > 0 ? input.summary : null;
    const validEvidenceRef = typeof input.evidenceRef === "string" && input.evidenceRef.trim().length > 0 ? input.evidenceRef : null;
    const isGuardedTerminal = (["done", "canceled", "handed-off"] as const).includes(
      qitem.state as "done" | "canceled" | "handed-off",
    );
    const isStatePreservingAppend = input.state === undefined || (isGuardedTerminal && input.state === qitem.state);
    const isCoordinatorCancel = input.actorSession !== qitem.destinationSession
      && (input.state === "canceled" || (input.state === "done" && input.closureReason === "canceled"));
    const isNonDestinationNoteAppend = input.actorSession !== qitem.destinationSession && isStatePreservingAppend;
    const adoption = this.resolvePriorNodeAdoption({
      qitem,
      actorSession: input.actorSession,
      verb: "update",
      adopt: input.adopt,
      exempt: input.viaDaemonInternal === true
        || input.viaWorkflowVerb === true
        || (isGuardedTerminal && isStatePreservingAppend)
        || isCoordinatorCancel
        || isNonDestinationNoteAppend,
    });
    const adoptStamp = adoption.adopted ? `adopted-from-node:${adoption.priorLabel}` : null;
    const withAdoptNote = (baseNote: string | undefined): string | undefined => {
      if (!adoptStamp) return baseNote;
      return baseNote && baseNote.trim().length > 0 ? `${baseNote}; ${adoptStamp}` : adoptStamp;
    };

    if (isStatePreservingAppend) {
      if (input.state === undefined && !hasNote) {
        throw new QueueRepositoryError(
          "state_or_note_required",
          "queue update requires --state or a non-empty --note; nothing was written",
        );
      }
      const disallowed = input.reopen === true
        || input.closureReason != null
        || input.closureTarget != null
        || input.handedOffTo != null
        || input.blockedOn != null
        || input.wakeWatchdogId != null
        || input.wakeAfterSeconds != null
        || input.wakeMaxSeconds != null
        || input.wakeProgressEvidence != null
        || input.wakeMessage != null
        || input.summary != null
        || input.evidenceRef != null;
      if (disallowed) {
        throw new QueueRepositoryError(
          "note_append_fields_not_admitted",
          "a state-preserving note append accepts only --note (and an optional same --state); state-write fields were supplied, so nothing was written",
        );
      }

      if (adoption.adopted) {
        this.items.updateDestinationTarget(input.qitemId, adoption.adoptedTarget, this.clock.now());
      }

      this.transitions.append({
        qitemId: input.qitemId,
        state: qitem.state,
        actorSession: input.actorSession,
        transitionNote: withAdoptNote(input.transitionNote),
        // A note-only append does not clear the claim's retained park gate.
        // Carry its audit pointer so a later state write can end this chain.
        closureTarget: qitem.state === "in-progress" ? this.retainedClaimBlocker(input.qitemId) : undefined,
        identityProvenance: input.identityProvenance ?? null,
      });
      const persistedEvent = this.events.recordInTransaction({
        type: "queue.updated",
        qitemId: input.qitemId,
        fromState: qitem.state,
        toState: qitem.state,
        closureReason: null,
        closureTarget: null,
        actorSession: input.actorSession,
        summary: qitem.summary ?? null,
      });
      return { persistedEvent, persistedEvents: [persistedEvent] };
    }
    if (!isQueueState(input.state)) {
      throw new QueueRepositoryError(
        "invalid_state",
        invalidQueueStateMessage(input.state)
      );
    }
    if ((input.wakeWatchdogId != null || input.wakeAfterSeconds != null) && input.state !== "blocked") {
      throw new QueueRepositoryError(
        "wake_not_admitted",
        "a park wake persists only with state=blocked; park the row or drop the wake option",
      );
    }
    if (input.wakeWatchdogId != null && input.wakeAfterSeconds != null) {
      throw new QueueRepositoryError(
        "wake_ambiguous",
        "choose one explicit park wake: an existing watchdog id or an atomic timer",
      );
    }
    if (input.wakeAfterSeconds != null && (!Number.isInteger(input.wakeAfterSeconds) || input.wakeAfterSeconds <= 0)) {
      throw new QueueRepositoryError(
        "wake_after_invalid",
        typeof input.wakeAfterSeconds === "number"
          ? `wakeAfterSeconds must be a positive integer (got ${String(input.wakeAfterSeconds)})`
          : "wakeAfterSeconds must be a positive integer",
      );
    }
    if (input.wakeMessage != null && input.wakeAfterSeconds == null) {
      throw new QueueRepositoryError(
        "wake_message_not_admitted",
        "wakeMessage is internal timer content and requires wakeAfterSeconds",
      );
    }
    if (input.wakeMaxSeconds != null && (input.wakeAfterSeconds == null || !Number.isInteger(input.wakeMaxSeconds) || input.wakeMaxSeconds < input.wakeAfterSeconds)) {
      throw new QueueRepositoryError("wake_max_invalid", "wakeMaxSeconds requires an initial delay and must be an integer at least as large");
    }
    if (input.wakeMessage?.trim().length === 0) {
      throw new QueueRepositoryError(
        "wake_message_invalid",
        "wakeMessage must be non-empty when supplied",
      );
    }

    const isReopen = isGuardedTerminal && input.state !== qitem.state;
    if (isReopen && !input.reopen) {
      throw new QueueRepositoryError(
        "terminal_reopen_requires_ack",
        `qitem ${input.qitemId} is currently '${qitem.state}'; state='${input.state}' would reopen a terminal row. Re-run deliberately with --reopen --note <reason>.`,
        { currentState: qitem.state, requestedState: input.state },
      );
    }
    if (isReopen && !isBlockerLive(input.state)) {
      throw new QueueRepositoryError(
        "terminal_reopen_target_invalid",
        `qitem ${input.qitemId} is currently '${qitem.state}'; --reopen requires an active target state (pending, in-progress, or blocked), not '${input.state}'.`,
        { currentState: qitem.state, requestedState: input.state },
      );
    }
    if (isReopen && !hasNote) {
      throw new QueueRepositoryError(
        "reopen_note_required",
        `qitem ${input.qitemId} is currently '${qitem.state}'; deliberate reopen requires --note <reason> so the repair is auditable.`,
        { currentState: qitem.state, requestedState: input.state },
      );
    }
    if (input.reopen && !isReopen) {
      throw new QueueRepositoryError(
        "reopen_not_applicable",
        `--reopen applies only when moving a terminal row to an active state; qitem ${input.qitemId} is currently '${qitem.state}'.`,
        { currentState: qitem.state, requestedState: input.state },
      );
    }

    const validation = validateClosure({
      state: input.state,
      closureReason: input.closureReason ?? null,
      closureTarget: input.closureTarget ?? null,
    });
    if (!validation.ok) {
      throw new QueueRepositoryError(validation.code, validation.message, {
        validReasons: "validReasons" in validation ? validation.validReasons : undefined,
      });
    }

    // OPR.0.4.6.WF3 FR-6 — the frontier close-path guard (pm ruling:
    // PREVENTION over detection). A TERMINAL closure (done/handed-off)
    // of a LIVE workflow-frontier packet from a NON-workflow verb
    // would strand the instance: the frontier would reference a
    // closed packet and the workflow's own bookkeeping (trail,
    // rebind, events) would never happen. Reject LOUD with
    // what/why/fix naming the workflow verbs. The workflow domain's
    // own writers pass viaWorkflowVerb (they hold the invariant);
    // non-workflow qitems return null from the predicate — closure
    // behavior byte-identical (the zero-friction negative).
    const isTerminalClosure = isTerminalState(input.state);
    if (isTerminalClosure && !input.viaWorkflowVerb && this.workflowFrontierPredicate) {
      const binding = this.workflowFrontierPredicate(input.qitemId);
      if (binding) {
        throw new QueueRepositoryError(
          "workflow_frontier_packet",
          `qitem ${input.qitemId} is the LIVE frontier packet of workflow instance ${binding.instanceId} (${binding.workflowName}). Closing it out-of-band would strand the workflow. Use the workflow verbs instead: rig workflow project (advance) | rig workflow route (re-target the owner).`,
          { instanceId: binding.instanceId, workflowName: binding.workflowName, qitemId: input.qitemId },
        );
      }
    }

    // OPR.0.4.4.19 FR-6 — leg-1 park (state=blocked on a HUMAN-seat blocker):
    // enforce summary + evidence_ref at the park moment, evaluated on the
    // EFFECTIVE values (provided on this call, else already on the item) so
    // an item that carried them from create parks without re-entry. The
    // enforcement is here at the write path — the `rig queue block` verb and
    // raw `update --state blocked` hit the same validator (no verb-only
    // enforcement). Blocking on another qitem requires nothing new (BR-1).
    // A claimed item has no current gate, but re-parking without --blocked-on
    // retains the previous park's gate, as it did before claim cleared the row.
    const previousClaimBlocker = input.state === "blocked" && qitem.state === "in-progress"
      && input.blockedOn == null && qitem.blockedOn == null
      ? this.retainedClaimBlocker(input.qitemId)
      : null;
    const effectiveBlockedOn = input.blockedOn ?? qitem.blockedOn ?? previousClaimBlocker ?? null;
    if (input.state === "blocked" && effectiveBlockedOn && this.getById(mintQitemId(effectiveBlockedOn))?.humanIntent === "update") {
      throw new QueueRepositoryError("invalid_human_notification", "An informational update is not an approval dependency. Create a separate decision request if a human decision is needed.");
    }
    if (qitem.humanIntent === "update" && input.state === "blocked" && isHumanSeatSessionRef(effectiveBlockedOn ?? "")) {
      throw new QueueRepositoryError("invalid_human_notification", "An informational delivery cannot become a human approval park; author a separate decision request.");
    }
    const isHumanPark = input.state === "blocked" && isHumanSeatSession(effectiveBlockedOn);
    // OPR.0.5.1 slice-51-06 D2 refused the whole transition when summary/evidence_ref came with a state it
    // didn't store them for, so finished work could stay pending over optional metadata. A state change now
    // stores them (below), except a blank value; the route reports what wasn't stored.

    // SWEEP-a (shape f2576102) — closure/blocked-field COHERENCE: an incoherent
    // field must never silently persist (worse than a drop —
    // the COALESCE below would write it). Admits-map, derived from LIVE schema use:
    //   closure_reason/closure_target → state "done", OR the PARK-RECORD form
    //     (state "blocked" with closureReason "blocked_on" — the workflow gate/park
    //     writers' established shape, workflow-runtime.ts:587/1013);
    //   blocked_on → state "blocked" only.
    const isParkRecord = input.state === "blocked" && input.closureReason === "blocked_on";
    // Third live form (found by the neighborhood suites): the transactional handoff
    // closes its source as state "handed-off" with closureReason "handed_off_to".
    const isHandoffClose = input.state === "handed-off" && input.closureReason === "handed_off_to";
    // 0.5.1-53 Atom 2a — FOURTH admitted form: the supersession-cancel. A row corrected by
    // cancel-and-replace records state=canceled + closureReason=superseded + closureTarget=<successor>,
    // so superseded is distinguishable from abandoned (a plain cancel keeps closureReason=null).
    const isSupersedeCancel = input.state === "canceled" && input.closureReason === "superseded";
    if (input.state !== "done" && !isParkRecord && !isHandoffClose && !isSupersedeCancel && (input.closureReason != null || input.closureTarget != null)) {
      throw new QueueRepositoryError(
        "closure_fields_not_admitted",
        `closure_reason/closure_target persist only on state=done, the blocked park-record form, the handoff close, or the superseded cancel; the '${input.state}' transition cannot store them. Close the item (--state done --closure-reason …) or drop the flags.`,
        {},
      );
    }
    // A supersession must name WHAT replaced this row — fail LOUD before any write (never a silent
    // no-op leaving a stale row, the dead-signal class), symmetric with handed_off_to's target rule.
    if (isSupersedeCancel && !input.closureTarget) {
      throw new QueueRepositoryError(
        "missing_closure_target",
        `closure_reason=superseded requires closure_target (the successor qitem that replaced this row).`,
        {},
      );
    }
    if (input.blockedOn != null && input.state !== "blocked") {
      throw new QueueRepositoryError(
        "blocked_on_not_admitted",
        `blocked_on persists only on state=blocked; the '${input.state}' transition cannot store it. Park the item (${setOff("rig queue block --on …")}) or drop --blocked-on.`,
        {},
      );
    }

    // 0.5.1-53 Atom 1b(ii) + 1a — blocker validation at the park moment. Non-human blocker kinds:
    //   qitem-ref ("qitem-…")        → must EXIST and be LIVE (1b-ii); a ghost or dead blocker never lifts.
    //   typed gate (fold:/auth:/…)   → first-class (1a), but a bare prefix with no gate body is malformed
    //                                   (a typo must not masquerade as a gate).
    //   anything else (legacy gate-name) → left as-is; out of this slice.
    // Human-seat parks (isHumanPark) enforce their own FR-6 contract above.
    if (input.state === "blocked" && !isHumanPark && typeof effectiveBlockedOn === "string") {
      if (effectiveBlockedOn.startsWith("qitem-")) {
        const blocker = this.getById(mintQitemId(effectiveBlockedOn));
        if (!blocker) {
          throw new QueueRepositoryError(
            "blocker_not_found",
            `blocked_on names a qitem that does not exist on this daemon: ${effectiveBlockedOn}. A qitem absent from this daemon cannot be a live blocker here. If it is stored on another host, use a typed gate such as external:<host>/<id> with --wake-watchdog or --wake-after.`,
            // F1 (error-honesty): the rejected value is named rejectedBlocker — an error payload
            // never carries the success-shaped blockedOn field (the field-filtered-misread class).
            { rejectedBlocker: effectiveBlockedOn },
          );
        }
        if (!isBlockerLive(blocker.state)) {
          throw new QueueRepositoryError(
            "blocker_not_live",
            `blocked_on names a resolved qitem: ${effectiveBlockedOn} is '${blocker.state}'. A park must name a LIVE blocker — parking on a completed/closed row is a dead-blocker park that never self-clears.`,
            { rejectedBlocker: effectiveBlockedOn, blockerState: blocker.state },
          );
        }
      } else {
        const typedPrefix = typedGateBlockerPrefix(effectiveBlockedOn);
        if (typedPrefix && !isTypedGateBlocker(effectiveBlockedOn)) {
          throw new QueueRepositoryError(
            "blocker_malformed",
            `blocked_on '${effectiveBlockedOn}' is a bare '${typedPrefix}' prefix with no gate body. A typed gate blocker must name its gate (e.g. fold:one-home+attestation).`,
            { rejectedBlocker: effectiveBlockedOn },
          );
        }
      }
    }

    if (isHumanPark) {
      const effectiveSummary = validSummary ?? qitem.summary;
      const effectiveEvidenceRef = validEvidenceRef ?? qitem.evidenceRef;
      const park = validateHumanPark({
        blockedOn: effectiveBlockedOn,
        summary: effectiveSummary,
        evidenceRef: effectiveEvidenceRef,
      });
      if (!park.ok) {
        throw new QueueRepositoryError(park.code, park.message, {
          missingFields: park.missingFields,
        });
      }
    }

    let parkWake: { kind: "watchdog" | "timer" | "blocker"; ref: string } | null = null;
    const jobsRepo = this.requireWatchdogJobs();
    if (input.wakeWatchdogId != null) {
      const job = jobsRepo.getById(input.wakeWatchdogId);
      if (job?.state !== "active") {
        throw new QueueRepositoryError(
          "wake_watchdog_not_live",
          `watchdog ${input.wakeWatchdogId} is not an active job; attach a live watchdog or arm an atomic timer`,
          { wakeWatchdogId: input.wakeWatchdogId },
        );
      }
      if (job.targetSession !== qitem.destinationSession) {
        throw new QueueRepositoryError(
          "wake_watchdog_target_mismatch",
          `watchdog ${job.jobId} targets ${job.targetSession}, not parked owner ${qitem.destinationSession}`,
          { wakeWatchdogId: job.jobId, targetSession: job.targetSession, destinationSession: qitem.destinationSession },
        );
      }
      parkWake = { kind: "watchdog", ref: job.jobId };
    } else if (input.wakeAfterSeconds != null && input.wakeMaxSeconds != null) {
      if (effectiveBlockedOn === input.qitemId) {
        throw new QueueRepositoryError("wake_self_blocker", "a repeating wait must name an upstream blocker, not its own packet");
      }
      const oldWake = this.wakeRepo.getStatus(input.qitemId);
      const job = armQueueWait(this.transitionLog, jobsRepo, {
        at: this.clock.now(),
        proofFs: this.proofFs,
        // Reusing a shared job would rewrite the attachment's schedule and packet.
        previousJobId: oldWake?.kind === "timer" && this.wakeRepo.findLiveQitemsByAttachedWatchdog(oldWake.ref).length === 0
          ? oldWake.ref : undefined,
        qitemId: input.qitemId, blocker: effectiveBlockedOn,
        evidence: input.wakeProgressEvidence,
        initialSeconds: input.wakeAfterSeconds, maxSeconds: input.wakeMaxSeconds,
        message: input.wakeMessage ?? `Resume parked qitem ${input.qitemId} and inspect current evidence.`,
        owner: qitem.destinationSession, actor: input.actorSession,
      });
      parkWake = { kind: "timer", ref: job.jobId };
    } else if (input.wakeAfterSeconds != null) {
      const job = jobsRepo.register({
        policy: "periodic-reminder",
        specYaml: [
          "policy: periodic-reminder",
          "target:",
          `  session: ${JSON.stringify(qitem.destinationSession)}`,
          `message: ${JSON.stringify(input.wakeMessage ?? `Wake timer fired for parked qitem ${qitem.qitemId}. Resume the recorded continuation and update the row.`)}`,
          "",
        ].join("\n"),
        targetSession: qitem.destinationSession,
        intervalSeconds: input.wakeAfterSeconds,
        registeredBySession: input.actorSession,
      });
      // OPR.0.5.8.1 S1 — start the interval at registration for EVERY explicit
      // `--wake-after` timer, not only provider-limit ones.
      //
      // When this was written, `isDue` treated any job with no `last_evaluation_at`
      // as due immediately, so an unseeded timer fired on the scheduler's first
      // pass: measured at 0.69s for a requested 20m and 0.77s for a requested 2h.
      // Since #801/#860 a never-evaluated periodic reminder measures its first
      // interval from registration on its own, so this seed now sets the same
      // start explicitly; it also gives the row's wake a real "last check" time.
      if (!job.registeredAt) throw new Error("new park timer has no readable registration time");
      jobsRepo.recordEvaluation(job.jobId, job.registeredAt, false);
      parkWake = { kind: "timer", ref: job.jobId };
    } else if (input.state === "blocked" && effectiveBlockedOn?.startsWith("qitem-")) {
      parkWake = { kind: "blocker", ref: effectiveBlockedOn };
    }

    const ts = this.clock.now();
    const fromState = qitem.state;

    // 0.5.1-53 Atom 1b(i) — clear-on-exit. blocked_on is set EXPLICITLY, not COALESCE'd:
    // a row keeps its blocker ONLY while `state=blocked` (effectiveBlockedOn = the new
    // blocker, else the one it already carried), and any exit from blocked CLEARS it to
    // NULL. The prior `COALESCE(?, blocked_on)` preserved the blocker on every non-blocked
    // transition, leaving dead blockers that nothing audits (the root-cause strand).
    const nextBlockedOn = input.state === "blocked" ? effectiveBlockedOn : null;
    const notification = this.classifyOwnerNotification({
      action: "update",
      destinationSession: qitem.destinationSession,
      previousState: qitem.state,
      previousBlockedOn: qitem.blockedOn,
      nextState: input.state,
      nextBlockedOn,
      explicitKind: input.ownerNotificationKind,
    });

    this.items.updateStateAndClosure(input.qitemId, {
      state: input.state, updatedAt: ts, reopen: isReopen, closureReason: validation.closureReason,
      closureTarget: validation.closureTarget, handedOffTo: input.handedOffTo ?? null, blockedOn: nextBlockedOn,
    });
    if (adoption.adopted) {
      this.items.updateDestinationTarget(input.qitemId, adoption.adoptedTarget, ts);
    }

    this.clearActiveClosure(input.qitemId, input.state);

    // FR-6: summary/evidence_ref are PERSISTED onto the existing item (not
    // merely validated-then-dropped) — visible to the attention query, to
    // Packet 2 and to every reader of the row. Only non-blank values are
    // stored, on a park on a person too: a blank one would erase the row's
    // subject or evidence link, and the route reports it as not stored.
    if (validSummary !== null) this.persistSummary(input.qitemId, validSummary);
    if (validEvidenceRef !== null) this.persistEvidenceRef(input.qitemId, validEvidenceRef);

    const transition = this.transitions.append({
      qitemId: input.qitemId,
      state: input.state,
      actorSession: input.actorSession,
      transitionNote: withAdoptNote(isReopen && typeof input.transitionNote === "string" ? `reopen acknowledged: ${input.transitionNote}` : input.transitionNote),
      closureReason: validation.closureReason ?? undefined,
      closureTarget: validation.closureTarget ?? undefined,
      identityProvenance: input.identityProvenance ?? null, // P21 §4 era-stamp
      ownerNotificationKind: notification?.kind,
      ownerNotificationLevel: notification?.level,
    });
    if (parkWake) {
      // OPR.0.5.8.1 S1b addendum — A NEW PARK EPISODE SUPERSEDES THE OLD.
      // Re-parking (blocked -> blocked with a fresh --wake-after) used to arm a
      // second job while the first stayed active, leaving two live timers on one
      // row: the third repeat-fire route, alongside the never-stopped fire and
      // the row-outliving timer.
      //
      // Read BEFORE recording the new armed row: getStatus returns the most
      // recent armed wake, so after the record below it would return the one we
      // are arming now rather than the one being superseded.
      //
      // Deliberately not gated on the previous state. The live+timer test is the
      // real safety, and leaving it ungated also cleans up a stale park-generated
      // timer left by any path that did not unpark cleanly. It cannot over-reach:
      // a job already terminal fails `live`, and an operator's attached watchdog
      // fails the kind test.
      if (this.wakeRepo.getStatus(input.qitemId)?.ref !== parkWake.ref) {
        this.retireParkGeneratedTimer(input.qitemId, "park_superseded");
      }
      this.wakeRepo.record({
        transitionId: transition.transitionId,
        qitemId: input.qitemId,
        phase: "armed",
        kind: parkWake.kind,
        ref: parkWake.ref,
        deliveryStatus: null,
      });
    } else if (fromState === "blocked" && input.state !== "blocked") {
      // OPR.0.5.8.1 S1b — a park-generated timer is bound to the PARK EPISODE.
      // Leaving `blocked` ends it, so a wake can never arrive telling a seat to
      // resume a row that is no longer parked. Specimen: job
      // 01M1E6F3QG41N76Y1CDX48P766 fired at 10:18:07Z for a row that went
      // handed-off at 10:02:03Z — sixteen minutes terminal, and the wake still
      // said "resume the recorded continuation".
      //
      // Stopping AT THE TRANSITION rather than checking row state at fire time,
      // because the fire path delivers before it consults the queue at all:
      // `recordWatchdogWakeAttempt` runs after delivery and merely returns early
      // when the row is gone, so a check there would audit a wake that had
      // already been sent.
      //
      // ONLY kind === "timer" is stopped. Those jobs are generated by this park
      // and owned by it. A watchdog the operator attached with --wake-watchdog
      // (kind "watchdog") is theirs, may target other rows, and must survive.
      this.retireParkGeneratedTimer(input.qitemId, `park_ended:${input.state}`);
    }

    // 0.5.1-53 Atom 1b(iii) — propagate-completion. blocked_on PROMISES "A waits until B completes";
    // that promise never fired on this runtime (rows sat blocked on done/canceled blockers for days).
    // When THIS qitem reaches a terminal state, auto-unpark every row parked on it (blocked_on = this,
    // state='blocked') to pending, clear its (now-resolved) blocker, log the transition, and emit an
    // event so watchers/sweeps see the unblock without a fetch.
    const dependentEvents: PersistedEvent[] = !isBlockerLive(input.state)
      ? this.propagateBlockerCompletion({
          qitemId: input.qitemId,
          terminalState: input.state,
          actorSession: input.actorSession,
          identityProvenance: input.identityProvenance ?? null,
          ts,
        })
      : [];

    const persistedEvent = this.events.recordInTransaction({
      type: "queue.updated",
      qitemId: input.qitemId,
      fromState,
      toState: input.state,
      closureReason: validation.closureReason ?? null,
      closureTarget: validation.closureTarget ?? null,
      actorSession: input.actorSession,
      // FR-1 × FR-6: the event carries the summary as stored by THIS mutation
      // (park-time summary included) so surfaces refresh without a fetch.
      summary: this.getById(input.qitemId)?.summary ?? null,
    });
    return { persistedEvent, persistedEvents: [...dependentEvents, persistedEvent] };
  }

  /** OPR.0.5.6.26 — THE ONE PROPAGATION SITE. blocked_on promises "A waits until B
   *  completes"; every terminal closure of a blocker actuates the attached rows'
   *  auto-unpark through THIS helper — the update path and the handoff family both
   *  call it inside their own transactions. The class this unifies away was
   *  per-code-path: the handoff verbs wrote terminal states via direct SQL and the
   *  promise never fired for them. Never a second copy of this logic. */
  /**
   * OPR.0.5.8.1 S1b — retire the timer a park generated for this row.
   *
   * THE SINGLE PLACE THIS DECISION IS MADE. `queue_items.state` is written by
   * SIX methods, not one, and the first version of this repair only hooked the
   * generic `updateInTransactionalContext`. Every other writer silently kept the
   * timer alive — including `handoff()`, which is the exact route that produced
   * the motivating specimen (review50-r2 found that one; enumerating the rest
   * found `claim()` and `propagateBlockerCompletion()` too, and `claim()` is the
   * "claim-resume" the story contract named explicitly).
   *
   * Callers must invoke this inside their own state-transition transaction, so a
   * row can never be observed out of its park with a live park timer.
   *
   * Only park-GENERATED timers are retired. A watchdog the operator attached with
   * `--wake-watchdog` is theirs, may target other rows, and always survives.
   * Non-live jobs are left alone, so calling this twice is harmless.
   */
  private retireParkGeneratedTimer(qitemId: QitemId, reason: string): void {
    const armed = this.wakeRepo.getStatus(qitemId);
    if (armed?.kind !== "timer" || !armed.live) return;
    // An explicit --wake-watchdog attachment gives another continuation custody
    // of this same job. The timer row's exit cannot cancel that attachment.
    if (this.wakeRepo.findLiveQitemsByAttachedWatchdog(armed.ref).length > 0) return;
    this.requireWatchdogJobs().markTerminal(armed.ref, reason);
  }

  private propagateBlockerCompletion(input: {
    qitemId: QitemId;
    terminalState: string;
    actorSession: string;
    identityProvenance: string | null;
    ts: Instant;
  }): PersistedEvent[] {
    const dependentEvents: PersistedEvent[] = [];
    const blockedRows = this.items.blockedWaitersOf(input.qitemId);
    for (const r of blockedRows) {
      const closed = this.getById(input.qitemId);
      const successors = input.terminalState === "handed-off"
        ? this.items.handoffSuccessorIdsOf(input.qitemId, closed?.handedOffTo ?? "") : [];
      const singleSuccessor = successors.length === 1 ? successors[0] : undefined;
      const successor = singleSuccessor !== undefined ? this.getById(singleSuccessor) : null;
      if (successor && isBlockerLive(successor.state) && successor.destinationSession !== r.destinationSession) {
        // Onward custody is a changed blocker. Returning to the waiting owner
        // below is the result arrival that actually resumes its continuation.
        const oldWake = this.wakeRepo.getStatus(r.qitemId);
        this.items.retargetBlocker(r.qitemId, successor.qitemId, input.ts);
        const rebound = this.transitions.append({ qitemId: r.qitemId, state: "blocked", actorSession: input.actorSession,
          transitionNote: `blocker custody moved from ${input.qitemId} to ${successor.qitemId}`,
          identityProvenance: input.identityProvenance });
        const jobs = this.requireWatchdogJobs();
        const retainedTimer = oldWake?.kind === "timer" && retargetQueueWait(this.transitionLog, jobs, oldWake.ref, successor.qitemId);
        if (!retainedTimer) this.retireParkGeneratedTimer(r.qitemId, "blocker_custody_moved");
        this.wakeRepo.record({ transitionId: rebound.transitionId, qitemId: r.qitemId, phase: "armed",
          kind: retainedTimer ? "timer" : "blocker", ref: retainedTimer ? oldWake.ref : successor.qitemId, deliveryStatus: null });
        const event = this.events.recordAutoRegisteredInTransaction({ type: "queue.updated", qitemId: r.qitemId,
          fromState: "blocked", toState: "blocked", closureReason: null, closureTarget: null,
          actorSession: input.actorSession, summary: this.getById(r.qitemId)?.summary ?? null });
        dependentEvents.push(event);
        continue;
      }
      this.items.resumeBlockedItem(r.qitemId, input.ts);
      this.clearActiveClosure(r.qitemId, "pending");
      const resumeTransition = this.transitions.append({
        qitemId: r.qitemId,
        state: "pending",
        actorSession: input.actorSession,
        transitionNote: `auto-unparked: blocker ${input.qitemId} reached terminal state '${input.terminalState}'`,
      });

      // OPR.0.5.8.1 S1b — AUTO-UNPARK. A row parked with `--on X --wake-after 20m`
      // carries BOTH a blocker and a timer; when X completes this unparks the row
      // directly, so without this the blocker did its job and the timer still fired
      // afterwards at a row that was no longer parked.
      this.retireParkGeneratedTimer(r.qitemId, "park_ended:auto-unparked");
      const wakeIntentId = this.stageAutoUnparkWakeIntent({
        qitemId: r.qitemId,
        destinationSession: r.destinationSession,
        fromSession: input.actorSession,
        identityProvenance: input.identityProvenance,
        blockerQitemId: input.qitemId,
        resumeTransitionId: resumeTransition.transitionId,
      });
      if (wakeIntentId) this.deliverWakeIntentAfterCommit(wakeIntentId);
      const dependentEvent = this.events.recordAutoRegisteredInTransaction({
        type: "queue.updated",
        qitemId: r.qitemId,
        fromState: "blocked",
        toState: "pending",
        closureReason: null,
        closureTarget: null,
        actorSession: input.actorSession,
        summary: this.getById(r.qitemId)?.summary ?? null,
      });
      dependentEvents.push(dependentEvent);
    }
    return dependentEvents;
  }

  getParkWakeStatus(qitemId: QitemId): ParkWakeStatus | null {
    return this.wakeRepo.getStatus(qitemId);
  }

  /** Park timers a seat swap keeps: each is still its blocked row's current wake and still targets the
   *  row's owner (see QueueWakeRepository.currentParkTimerIds). */
  currentParkTimerIds(): string[] {
    return this.wakeRepo.currentParkTimerIds();
  }

  /** Generated timers remain queue-owned even when a watchdog attachment outlives their original park. */
  isParkGeneratedTimer(jobId: string): boolean {
    return this.wakeRepo.findQitemsByGeneratedTimer(jobId).length > 0;
  }

  /** Generated jobs end when neither their original park nor an unfired
   *  attachment still owns them. Standalone operator jobs keep their lifecycle. */
  resolveWatchdogPreDeliveryTerminalReason(jobId: string): string | null {
    const targets = this.wakeRepo.findQitemsByGeneratedTimer(jobId);
    if (targets.length === 0 || this.wakeRepo.findCurrentQitemsByGeneratedTimer(jobId).length > 0) return null;
    if (this.wakeRepo.findLiveQitemsByAttachedWatchdog(jobId).length > 0) return null;
    return "park_timer_target_terminal";
  }

  /** OPR.0.7.0.12 — the current park's recorded continuation, bounded (see the transition log). */
  currentParkContinuation(qitemId: QitemId): string | null {
    return this.transitionLog.currentParkContinuation(qitemId);
  }

  /** A pump-adopted foreign wake has no authenticated origin to return to. Record the explanation before the pump closes it. */
  recordForeignWakeReturn(id: string, wakeId: string, reason: string): void {
    const qitemId = mintQitemId(id);
    const note = `Wake target replaced: ${reason}; no authenticated origin is recorded for the host-qualified sender, so no return was sent. Wake: ${wakeId}`;
    this.events.runWithEventEnvelope((record) => {
      const item = this.getById(qitemId);
      if (!item || this.transitionLog.listForQitem(qitemId).some((transition) => transition.actorSession === "queue@system" && transition.transitionNote === note)) return;
      this.transitions.append({ qitemId, state: item.state, actorSession: "queue@system", transitionNote: note });
      record({ type: "queue.updated", qitemId, fromState: item.state,
        toState: item.state, closureReason: null, closureTarget: null, actorSession: "queue@system", summary: item.summary ?? null });
    });
  }

  /** A native write may already have reached the replaced seat: record that without making the wake retryable. */
  recordNativeTargetReplaced(qitemId: QitemId): void {
    const note = "delivery unconfirmed: target replaced after a native write";
    this.events.runWithEventEnvelope((record) => {
      const item = this.getById(qitemId);
      if (!item) return;
      this.recordNudgeAttempt(qitemId, "indeterminate:native_target_replaced");
      if (this.transitionLog.listForQitem(qitemId).some((t) => t.actorSession === "queue@system" && t.transitionNote === note)) return;
      this.transitions.append({ qitemId, state: item.state, actorSession: "queue@system", transitionNote: note });
      record({ type: "queue.updated", qitemId, fromState: item.state,
        toState: item.state, closureReason: null, closureTarget: null, actorSession: "queue@system", summary: item.summary ?? null });
    });
  }

  listTransitions(qitemId: QitemId): (ReturnType<QueueTransitions["listForQitem"]>[number] & { wake?: ReturnType<QueueWakes["getForTransition"]> })[] {
    return this.transitionLog.listForQitem(qitemId).map((transition) => {
      const wake = this.wakeRepo.getForTransition(transition.transitionId);
      return wake ? { ...transition, wake } : transition;
    });
  }

  /** Read-only scope-aware RECENT projection. Normalization and its hard cap
   * live with the append-only transition log; the repository owns the public
   * queue-domain door. */
  listRecentTransitions(scope: RecentQueueTransitionScope | string, limit = 20): ReturnType<QueueTransitions["listRecent"]> {
    return this.transitionLog.listRecent(typeof scope === "string" ? { kind: "rig", rig: scope } : scope, limit);
  }

  /** workspaces-43k2.25 (F136): record a wake-ladder transition marker through the queue aggregate's own transition log.
   *  Preserves any retained claim blocker when `includeRetainedClaimBlocker` is true (default: in-progress items). */
  recordWakeLadderMarker(
    row: Pick<QueueItem, "qitemId" | "state">,
    actorSession: string,
    transitionNote: string,
    opts?: { includeRetainedClaimBlocker?: boolean },
  ): void {
    const includeBlocker = opts?.includeRetainedClaimBlocker ?? row.state === "in-progress";
    this.transitions.append({
      qitemId: row.qitemId,
      state: row.state,
      actorSession,
      transitionNote,
      // A scheduler receipt does not clear the claim's original gate. State writes do.
      closureTarget: includeBlocker ? this.retainedClaimBlocker(row.qitemId) : undefined,
    });
  }

  /** Called by the watchdog engine after the delivery attempt is durably
   *  audited. The queue transition records that attempt independently of
   *  whether the HELD row's owner consumed it. */
  recordWatchdogWakeAttempt(jobId: string, deliveryStatus: string): void {
    const bindings = this.wakeRepo.findBlockedQitemsByWatchdog(jobId);
    if (bindings.length === 0) return;
    // Both receipt ownership and timer lifecycle follow the current park.
    const targets = this.wakeRepo.findBlockedQitemsByWatchdog(jobId, true);
    const recordFired = ({ qitemId, kind }: (typeof targets)[number]): PersistedEvent => {
      const transition = this.transitions.append({
        qitemId,
        state: "blocked",
        actorSession: "watchdog@system",
        transitionNote: deliveryStatus === "retained"
          ? `park wake retained: watchdog ${jobId}; not delivered; blocked work unchanged`
          : `park wake fired: watchdog ${jobId}; delivery=${deliveryStatus}; awaiting owner consumption`,
      });
      this.wakeRepo.record({
        transitionId: transition.transitionId,
        qitemId,
        phase: "fired",
        kind,
        ref: jobId,
        deliveryStatus,
      });
      return this.events.recordInTransaction({
        type: "queue.updated",
        qitemId,
        fromState: "blocked",
        toState: "blocked",
        closureReason: null,
        closureTarget: null,
        actorSession: "watchdog@system",
        summary: this.getById(qitemId)?.summary ?? null,
      });
    };
    const usageLimitBlockers = targets.filter(({ qitemId }) =>
      this.getById(qitemId)?.tags?.includes(USAGE_LIMIT_BLOCKER_TAG),
    );
    // OPR.0.5.8.1 S1b — a park-generated timer is ONE-SHOT. `periodic-reminder`
    // repeats every intervalSeconds forever, so an unstopped park timer wakes its
    // owner again at +2 intervals, +3, indefinitely.
    //
    // The provider-limit path below already ends its job after firing; that
    // behaviour is UNCHANGED by this repair and pinned as unchanged. This widens
    // the same act to ordinary park timers, without their blocker resolution —
    // resolving the blocker is a provider-limit outcome, not a timer one.
    const parkGeneratedTimer = this.wakeRepo.findCurrentQitemsByGeneratedTimer(jobId).length > 0;
    const events = this.transaction(() => {
      const firedEvents = targets.map(recordFired);
      if (deliveryStatus === "retained") return firedEvents;
      if (usageLimitBlockers.length === 0) {
        const jobsRepo = this.requireWatchdogJobs();
        if (parkGeneratedTimer && !backOffQueueWait(jobsRepo, jobId, deliveryStatus, this.clock)) {
          jobsRepo.markTerminal(
            jobId,
            "park_timer_fired_once",
          );
        } else if (!parkGeneratedTimer) {
          // A one-shot generated job whose original park has ended and whose last attachment this attempt just
          // consumed is retired now, not at its next check: while it stayed active, --wake-watchdog could attach
          // another task to it. Repeating (queue-wait) jobs keep their own lifecycle.
          const job = jobsRepo.getById(jobId);
          if (job && !isQueueWait(job.specYaml)) {
            const reason = this.resolveWatchdogPreDeliveryTerminalReason(jobId);
            if (reason) jobsRepo.markTerminal(jobId, reason);
          }
        }
        return firedEvents;
      }

      this.requireWatchdogJobs().markTerminal(
        jobId,
        "usage_limit_expiry_fired",
      );
      const resolutionEvents = usageLimitBlockers.flatMap(({ qitemId }) =>
        this.updateInTransactionalContext({
          qitemId,
          actorSession: "watchdog@system",
          viaDaemonInternal: true,
          state: "done",
          closureReason: "no-follow-on",
          transitionNote: `provider-limit timer ${jobId} reached its expiry; resolving the shared blocker once`,
        }).persistedEvents,
      );
      return [...firedEvents, ...resolutionEvents];
    })();
    for (const event of events) this.events.publishCommitted(event);
  }

  /** Close a direct human request and retain its typed answer in the same transaction.
   * A thread reply has no question id: store it under the first unanswered question only,
   * preserving earlier clicks and leaving the other questions unanswered. A completed
   * button set is already final; its resolve continuation must not overwrite those answers.
   */
  resolveDirectHumanReply(input: { qitemId: QitemId; actorSession: string; decision: string }): boolean {
    const result = this.transaction(() => {
      const item = this.getById(input.qitemId);
      if (item?.state !== "pending" || item.humanIntent === "update"
        || item.destinationSession !== input.actorSession
        || parseSessionName(item.destinationSession).kind !== "external") return null;

      const text = input.decision.trim();
      const unanswered = text && text !== "[file reply]"
        ? unansweredQuestions(item.humanQuestions ?? [], item.humanAnswers ?? {})
        : [];
      const question = unanswered[0];
      let transitionNote = "direct human reply received";
      if (question) {
        const typedReply: TypedHumanReply = {
          kind: "typed-reply", text, placement: "first-unanswered", unansweredCount: unanswered.length - 1,
        };
        const answers: HumanAnswers = { ...item.humanAnswers, [question.id]: typedReply };
        this.items.setHumanAnswers(input.qitemId, answers);
        transitionNote += `; ${describeTypedReplyPlacement(question, typedReply)}`;
      }
      return this.updateInTransactionalContext({
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        state: "done",
        closureReason: "no-follow-on",
        transitionNote,
        ownerNotificationKind: "human-decision-resolved",
      });
    })();
    if (!result) return false;
    for (const event of result.persistedEvents) this.events.publishCommitted(event);
    return true;
  }

  /**
   * #193 — record one clicked answer on a pending decision that carries structured questions.
   * Only the decision's own human may answer, and only while it is pending. A click may change
   * an earlier answer until the set is complete; from then on the answers are FINAL, and any
   * further click returns them unchanged so the caller can retry the continuation (reply row +
   * resolve) with exactly what the seat will read. Anything else is not-applicable (a forged
   * id, a stranger, a decision already resolved), never an error the socket must retry.
   */
  recordHumanAnswer(input: { qitemId: QitemId; actorSession: string; questionId: string; optionId: string }): RecordHumanAnswerResult {
    if (!this.items.offers("questions")) return { status: "not-applicable", reason: "schema" };
    return this.transaction(() => {
      const item = this.getById(input.qitemId);
      if (!item?.humanQuestions?.length) return { status: "not-applicable" as const, reason: "no-questions" };
      if (item.state !== "pending") {
        // Slack can redeliver the click that closed it. Only to the asked human, say whether this answer is on record.
        const onRecord = item.destinationSession === input.actorSession && item.humanAnswers?.[input.questionId] === input.optionId;
        return { status: "not-applicable" as const, reason: `state-${item.state}`, ...(onRecord ? { answerOnRecord: true as const } : {}) };
      }
      if (item.destinationSession !== input.actorSession) return { status: "not-applicable" as const, reason: "not-the-asked-human" };
      const question = item.humanQuestions.find((q) => q.id === input.questionId);
      if (!question?.options.some((o) => o.id === input.optionId)) return { status: "not-applicable" as const, reason: "unknown-option" };
      const recorded = item.humanAnswers ?? {};
      if (unansweredQuestions(item.humanQuestions, recorded).length === 0) {
        return { status: "recorded" as const, answers: recorded, complete: true, questions: item.humanQuestions };
      }
      const answers: HumanAnswers = { ...(item.humanAnswers ?? {}), [input.questionId]: input.optionId };
      this.items.setHumanAnswers(input.qitemId, answers);
      const complete = unansweredQuestions(item.humanQuestions, answers).length === 0;
      return { status: "recorded" as const, answers, complete, questions: item.humanQuestions };
    })();
  }


  getById(qitemId: QitemId, now?: Date): QueueItem | null {
    const row = this.items.itemById(qitemId);
    if (!row) return null;
    const item = this.rowToItem(row, true, "refuse", undefined, now);
    // OPR.0.5.6.14 — the row FACE answers "did it reach them" in one read for
    // gateway-routed rows; null for pane-bound (absence-governed, no key lies).
    const ledger = this.deliveryOutcomeFor(item.qitemId);
    return {
      ...item,
      deliveryOutcome: ledger?.outcome ?? null,
      ...(ledger && ledger.outcome !== "posted" ? { deliveryFailureDetail: ledger.detail } : {}),
      ...(item.replyTo ? { replyToFallback: this.replyToFallbackFor(item.qitemId) } : {}),
    };
  }

  /** #96 — the thread choice the daemon recorded before this replyTo update's first post;
   *  null = not yet chosen. Only an in-process daemon write counts: any HTTP write carries an
   *  identity provenance (and its actor is caller-asserted), so a note from there could forge
   *  a thread and is ignored. */
  replyToChoiceFor(qitemId: QitemId): ReplyToChoice | null {
    for (const t of this.transitionLog.listForQitem(qitemId).reverse()) {
      if (t.actorSession !== REPLY_TO_CHOICE_ACTOR || t.identityProvenance !== null) continue;
      const choice = parseReplyToChoice(t.transitionNote ?? "");
      if (choice) return choice;
    }
    return null;
  }

  /** #96 — whether some update recorded this Slack root as the thread it posts into. Such a
   *  root is shared: its owner's next decision must not reuse it (see slack-subsystem). */
  isReplyToThread(threadTs: string): boolean {
    // Same trust rule as replyToChoiceFor: a pre-provenance schema reads every row as null.
    // #192: with a channel map the note carries a ` channel=<id>` suffix. Match the exact note, or
    // the exact note followed by that suffix; a prefix compare, not LIKE (the note itself contains
    // `_`), and the trailing space keeps thread 1.1 from matching 1.10.
    const note = formatReplyToChoice({ kind: "thread", threadTs });
    return this.transitionLog.hasReplyThreadChoice(note, REPLY_TO_CHOICE_ACTOR);
  }

  private replyToFallbackFor(qitemId: QitemId): string | null {
    const choice = this.replyToChoiceFor(qitemId);
    return choice?.kind === "fallback" ? describeReplyToFallback(choice) : null;
  }

  list(opts: QueueListOptions & { compact: true }): CompactQueueItem[];
  list(opts?: QueueListOptions & { compact?: false }): QueueItem[];
  list(opts?: QueueListOptions): (QueueItem | CompactQueueItem)[];
  list(opts?: QueueListOptions): (QueueItem | CompactQueueItem)[] {
    const limit = opts?.limit ?? 100;
    if (opts?.tag) {
      const unreadable = this.items.damagedTaggedItems({ tags: [opts.tag] }).map((row) => row.qitemId);
      const tag = opts.tag;
      nameRowsThrottled(`queue-list:${tag}`, unreadable, (due, total) => {
        console.error(`[queue] list --tag ${JSON.stringify(tag)}: ${namedRows(due, total)} not listed: saved tags are not readable JSON, so a match on that tag is unknown (repair or remove the row)`);
      }, this.monotonicClock);
    }
    const rows = this.items.createdItems({
      states: opts?.state ? (Array.isArray(opts.state) ? opts.state : [opts.state]) : undefined,
      activeOnly: !!opts?.activeOnly, destinationSession: opts?.destinationSession, sourceSession: opts?.sourceSession,
      involving: opts?.asSession, rig: opts?.rig, tag: opts?.tag, targetRepo: opts?.targetRepo,
      attention: false, limit, activeFirst: Boolean(opts?.rig) || Boolean(opts?.asSession) || Boolean(opts?.activeOnly),
    }, opts?.compact ? "compact" : "full");
    const reads = this.listingReads();
    const items = rows.map((r) => {
      const item = this.rowToItem(r, !opts?.compact, "mark", reads);
      const ledger = this.deliveryOutcomeFor(item.qitemId);
      return {
        ...item,
        deliveryOutcome: ledger?.outcome ?? null,
        ...(ledger && ledger.outcome !== "posted" ? { deliveryFailureDetail: ledger.detail } : {}),
      };
    });
    return opts?.compact ? items.map(compactRow) : items;
  }

  /**
   * OPR.0.3.2.20 — durable attention-class query.
   *
   * Returns OPEN attention-class qitems (the source of truth for the
   * For You Action-required + Approval lenses) by pushing the
   * attention predicate INTO the SQL WHERE clause so the LIMIT
   * applies AFTER attention filtering. This makes the result
   * window-INDEPENDENT by construction: an old human-gate item
   * cannot be evicted past LIMIT by routine open qitems even when
   * there are >>LIMIT of them. (Guard verdict qitem-20260518190827
   * BLOCKER 1 — the prior fetch-then-filter approach in the route
   * could still hide attention items behind ATTENTION_FETCH_BOUND
   * newer routine open qitems.)
   *
   * Attention predicate in SQL: the domain `isHumanAttention`
   * itself, registered as the SQLite function `is_human_attention`
   * (workspaces-43k2.13), so the listing and the rule cannot
   * drift and no caller re-filters in JS.
   *
   * Default open state set: pending|in-progress|blocked. Caller may
   * override via `state`.
   */
  /** Delivered informational records remain queryable after closure. Receipt filtering
   * happens before LIMIT; no prose/tier classifier and no second event store. */
  listDeliveredHumanUpdates(opts: { limit?: number } = {}): (QueueItem & { deliveredAt: string; deliveryReceipt: string })[] {
    if (!this.items.offers("notification")) return [];
    const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.max(1, Math.min(101, Math.floor(opts.limit))) : 20;
    const includeArchive = this.transitionLog.archivePresent();
    const reads = this.listingReads();
    return this.items.withReadSnapshot(() => this.items.deliveredHumanUpdateReceipts(limit, includeArchive).flatMap((receipt) => {
      const row = this.items.itemById(receipt.qitemId);
      return row === undefined ? [] : [{
        ...this.rowToItem(row, true, "mark", reads), deliveredAt: receipt.deliveredAt, deliveryReceipt: receipt.receipt,
      }];
    }));
  }

  listAttention(opts?: {
    limit?: number | undefined;
    state?: QueueState | QueueState[] | undefined;
    destinationSession?: string | undefined;
    sourceSession?: string | undefined;
    targetRepo?: string | undefined;
  }): QueueItem[] {
    const limit = opts?.limit ?? 100;
    const states = opts?.state
      ? Array.isArray(opts.state) ? opts.state : [opts.state]
      : ["pending" as QueueState, "in-progress" as QueueState, "blocked" as QueueState];

    const rows = this.items.createdItems({
      states, activeOnly: false, destinationSession: opts?.destinationSession, sourceSession: opts?.sourceSession,
      targetRepo: opts?.targetRepo, attention: true, limit, activeFirst: false,
    }, "full");
    return this.rowsToItems(rows, true, "mark");
  }

  /**
   * Find qitems whose `closure_required_at` is past now. Used by watchdog;
   * does NOT itself emit events — callers decide whether to nudge or escalate.
   *
   * Slice 15 (finding 2): optionally rig-scoped, limited, and compact — mirroring
   * `list` — so `rig queue overdue` is bounded and body-free by default instead of
   * dumping every rig's full qitem bodies to a single caller. No args = the prior
   * behavior (all overdue, full rows) for the watchdog.
   */
  findOverdue(opts: FindOverdueOptions & { compact: true }): CompactQueueItem[];
  findOverdue(opts?: FindOverdueOptions & { compact?: false }): QueueItem[];
  findOverdue(opts?: FindOverdueOptions): (QueueItem | CompactQueueItem)[];
  findOverdue(opts?: FindOverdueOptions): (QueueItem | CompactQueueItem)[] {
    const cutoffMs = Date.parse(opts?.now ?? this.clock.now());
    // workspaces-8vpk S1: the deadline decision reads the stored time's Instant in the domain, not SQL text (a SQLite-text deadline
    // sorts before every ISO time on its day). SQL selects by state only; the order and the limit apply after the decision.
    const rows = this.items.overdueCandidates(opts?.rig, opts?.compact ? "compact" : "full")
      .map((r) => ({ r, due: overdueDeadlineMs(r.closureRequiredAt?.text, cutoffMs) }))
      .filter((d): d is { r: QueueListRecord; due: number } => d.due !== null)
      .sort((a, b) => a.due - b.due)
      .slice(0, opts?.limit ?? Number.POSITIVE_INFINITY)
      .map((d) => d.r);
    const items = this.rowsToItems(rows, !opts?.compact, opts?.damage ?? "refuse");
    return opts?.compact ? items.map(compactRow) : items;
  }

  /**
   * Record that an in-progress queue item has exceeded its closure_required_at
   * deadline, appending a transition note and emitting `qitem.closure_overdue`.
   *
   * Deduplicated: if this obligation has already recorded `closure-overdue`
   * since it was claimed (or created), no duplicate event or transition is emitted.
   */
  recordClosureOverdue(qitemId: QitemId, opts?: { now?: string }): PersistedEvent | null {
    const qitem = this.getById(qitemId);
    const closureRequiredAt = qitem?.closureRequiredAt ?? null;
    if (qitem?.state !== "in-progress" || closureRequiredAt === null) return null;
    // workspaces-8vpk S2: the deadline decision reads the stored time's Instant (an unreadable deadline is never judged overdue).
    if (overdueDeadlineMs(closureRequiredAt, Date.parse(opts?.now ?? this.clock.now())) === null) return null;
    const claimSince = qitem.claimedAt ?? qitem.tsCreated;
    const hasTransitionHistory = this.transitionLog.offers("transition-history");
    if (hasTransitionHistory) {
      // workspaces-8vpk S3: "recorded since the claim" compares Instants. A recorded note whose time or claim the mint cannot read
      // counts as RECORDED, so the dedupe stays closed rather than emitting a second notice on a guess (the OF-136 rule below).
      const claimMs = storedInstantMs(claimSince);
      const recordedSince = (source: "live" | "archive"): boolean => {
        for (const ts of this.transitionLog.closureOverdueTimesOf(qitemId, source)) {
          const at = storedInstantMs(ts?.text);
          if (claimMs === null || at === null || at >= claimMs) return true;
        }
        return false;
      };
      if (recordedSince("live")) return null;
      if (this.transitionLog.archivePresent() && recordedSince("archive")) return null;
    } else {
      // Legacy schemas deduplicate from event history; transitionLog is readonly and checked at adapter composition.
      const sinceInstant = legacyClaimSinceInstant(claimSince);
      if (sinceInstant !== null && this.transitionLog.hasLegacyClosureOverdue(qitemId, sinceInstant)) return null;
    }
    const txn = this.transaction(() => {
      if (hasTransitionHistory) {
        this.transitions.append({
          qitemId,
          state: qitem.state,
          actorSession: "daemon@system",
          transitionNote: "closure-overdue",
          closureTarget: this.retainedClaimBlocker(qitemId),
        });
      }
      return this.events.recordInTransaction({
        type: "qitem.closure_overdue",
        qitemId,
        destinationSession: qitem.destinationSession,
        closureRequiredAt,
        overdueSince: closureRequiredAt,
      });
    });
    const persisted = txn();
    this.events.publishCommitted(persisted);
    return persisted;
  }

  /**
   * Surface two evidence-backed undelivered classes: the original pending
   * create-path nudge failures, and active human-notification episodes whose
   * gateway ledger says transport-failed or receiptless past the post window.
   * A generic null nudge is still excluded; only a structured OWNER episode
   * makes that absence meaningful. READ only — no retry or unwind.
   */
  findUndelivered(opts: FindUndeliveredOptions & { compact: true }): CompactQueueItem[];
  findUndelivered(opts?: FindUndeliveredOptions & { compact?: false }): QueueItem[];
  findUndelivered(opts?: FindUndeliveredOptions): (QueueItem | CompactQueueItem)[];
  findUndelivered(opts?: FindUndeliveredOptions): (QueueItem | CompactQueueItem)[] {
    // OPR.0.5.6.14 — delivery truth belongs to the CURRENT human-notification
    // episode, not to the row's whole history. Pull every active row that can
    // carry a current episode or a legacy nudge/receipt, then derive/filter in
    // JS. LIMIT is applied after that filtering so historical POSTED episodes
    // cannot consume the window and hide a later failure.
    const rows = this.items.undeliveredCandidates(opts?.rig, opts?.compact ? "compact" : "full");
    const out: QueueItem[] = [];
    const inboxByDestination: Map<string, boolean> = new Map();
    const reads = this.listingReads();
    for (const r of rows) {
      const item = this.rowToItem(r, !opts?.compact, opts?.damage ?? "refuse", reads);
      const failure = this.undeliveredFailure(item, r.lastNudgeFailureClass, (destination) => {
        let held = inboxByDestination.get(destination);
        if (held === undefined) {
          held = this.isLocalHumanInbox(destination);
          inboxByDestination.set(destination, held);
        }
        return held;
      });
      if (failure !== null) out.push({ ...item, ...failure });
      if (opts?.limit !== undefined && out.length >= opts.limit) break;
    }
    return opts?.compact ? out.map(compactRow) : out;
  }

  /** What findUndelivered adds to a row it lists; null when the row is delivered, or not known to be undelivered. */
  private undeliveredFailure(item: QueueItem, storedClass: string | null | undefined, isHeld: (destination: string) => boolean): Partial<QueueItem> | null {
    const ledger = this.deliveryOutcomeFor(item.qitemId);
    if (ledger?.outcome === "posted") return null; // the receipt wins, always
    if (ledger) return { deliveryOutcome: ledger.outcome, deliveryFailureClass: ledger.outcome, deliveryFailureDetail: ledger.detail };
    // No ledger verdict: only the legacy pending failed/unroutable class is
    // undelivered. An active non-human row can still have an old OWNER
    // transition; that historical episode is not a current obligation.
    const lastNudge = item.lastNudgeResult ?? "";
    if (item.state !== "pending" || !(lastNudge.startsWith("failed:") || lastNudge.startsWith("unroutable:"))) return null;
    // The operator's local inbox is a held destination (z7): a row written before the inbox existed still carries
    // the old "unroutable:" literal, but the queue row is its delivery. Held whatever the legacy result text says
    // (failed: or unroutable:), the same as the stuck sweep. Asked of the one resolver, so a real pane or a
    // registered human of that name keeps its own class and its failure stays listed.
    if (isHeld(item.destinationSession)) return null;
    // workspaces-tb12y: a pane-bound strand carries the class stored when its failure was written; the public item
    // shape is otherwise unchanged (a row with no stored class gains no field).
    return storedClass === null || storedClass === undefined ? {} : { deliveryFailureClass: storedClass };
  }

  /** Whether findUndelivered would list this row, once its saved conditions hold (isSweepCandidate "undelivered"). */
  isUndelivered(item: QueueItem): boolean {
    return this.undeliveredFailure(item, null, (destination) => this.isLocalHumanInbox(destination)) !== null;
  }

  private isLocalHumanInbox(destination: string): boolean {
    return this.classifyDestinationOf(destination).class === "local-human-inbox";
  }


  /** OPR.0.5.6.14 — the one destination-classification seam, as the wake path consults it.
   *  Public for the single-row read route; getById itself stays free of topology reads. */
  classifyDestinationOf(destinationSession: string): DestinationClass {
    return classifyDestination(destinationSession, {
      entities: (() => {
        const loaded = this.loadHumanRegistryFn();
        return loaded.ok ? loaded.entities : null;
      })(),
      hasTerminalTransport: (dest) => this.hasTerminalTransport(dest),
    });
  }

  /** OPR.0.5.6.14 — terminal transport is a CAPABILITY, not topology presence. The seat context answers which seat holds the name and
   *  whether it is pane-bound (workspaces-egy6.14: its port, not its tables); the queue's rule is terminalTransportFor. */
  private hasTerminalTransport(dest: string): boolean {
    return terminalTransportFor(dest, this.seats);
  }

  /** Null means legacy/no OWNER history; inactive means OWNER history exists
   *  but the row no longer projects a current human-notification episode. */
  private currentDeliveryEpisode(item: QueueItem, knownOwner?: QueueTransition): { notificationKey: string; startedAt: string } | "inactive" | null {
    let transition = knownOwner ?? this.transitionLog.latestOwnerNotificationForQitem(item.qitemId);
    if (!transition) return null;
    // A human-decision-resolved notice written BY the transition that closed the row (a human's direct reply closing
    // it) is never posted: the Slack outbound lists active rows only (listHumanAlerts), and that human just answered.
    // It opens no new delivery episode; the delivery that happened is the latest OUTBOUND notice's, to that human.
    // Judged by the notice's own transition, not the row's current state: a resolved notice written while the row
    // stayed active is a real delivery and keeps its outcome after an agent later closes the row.
    let resolvedBy: string | null = null;
    if (transition.ownerNotificationKind === "human-decision-resolved" && !["pending", "in-progress", "blocked"].includes(transition.state)) {
      const outbound = this.transitionLog.listForQitem(item.qitemId)
        .filter((t) => t.ownerNotificationKind != null && t.ownerNotificationKind !== "human-decision-resolved")
        .sort((a, b) => b.transitionId - a.transitionId)[0];
      if (!outbound) return "inactive";
      resolvedBy = transition.actorSession;
      transition = outbound;
    }
    const registry = this.loadHumanRegistryFn();
    if (!registry.ok) return "inactive";
    // After that fallback the recipient is the human who answered: the row may be an agent's that was parked on them
    // (its destination is the agent, and closing cleared blocked_on).
    const humanAddress = resolvedBy !== null
      ? resolveRegisteredHumanAddress(resolvedBy, registry.entities)
      : transition.ownerNotificationKind === "human-decision-resolved"
      ? resolveRegisteredHumanAddress(transition.actorSession, registry.entities)
      : item.state === "blocked"
        ? resolveRegisteredHumanAddress(item.blockedOn, registry.entities)
        : resolveRegisteredHumanAddress(item.destinationSession, registry.entities);
    return humanAddress
      ? { notificationKey: `${item.qitemId}:${String(transition.transitionId)}`, startedAt: transition.tsText }
      : "inactive";
  }

  /** OPR.0.5.6.14 — derive the current episode's delivery ledger. Receipt
   *  transitions are same-row but keyed by qitemId:OWNER-transitionId; an old
   *  posted receipt cannot mask a later human park. Legacy pre-OWNER or literal
   *  external rows retain their row-scoped fallback. */
  deliveryOutcomeFor(qitemId: QitemId): { outcome: "posted" | "transport-failed" | "never-posted"; detail: string } | null {
    const ledger = this.deliveryLedger(qitemId);
    return ledger ? { outcome: ledger.outcome, detail: ledger.detail } : null;
  }

  /** #514 — true only when this row's CURRENT human-notification episode (OWNER history addressed
   *  to a registered human, aliases included) has a POSTED receipt. Legacy rows with no OWNER
   *  history, inactive episodes, never-posted and transport-failed all read false. Same derivation
   *  as deliveryOutcomeFor; it reads row fields, never the waiting view. */
  humanNotificationPostedThisEpisode(qitemId: QitemId): boolean {
    // Only the ask's own notification binds a recipient: create writes it in state pending, to the destination of
    // that moment. A park notice (its recipient is not retained), a resolution notice, or a later destination change
    // (routeToFallback opens no new episode) cannot establish that the current destination received this ask.
    const owner = this.transitionLog.latestOwnerNotificationForQitem(qitemId);
    if (owner?.state !== "pending") return false;
    if (owner.ownerNotificationKind !== "human-required" && owner.ownerNotificationKind !== "human-update") return false;
    const rerouted = this.transitionLog.hasFallbackRoutedAfter(qitemId, owner.transitionId);
    if (rerouted) return false;
    // The ledger's episode exists only when the destination resolves to a registered human (aliases included).
    const ledger = this.deliveryLedger(qitemId, owner);
    return ledger !== null && ledger.outcome === "posted" && ledger.episode?.notificationKey === `${qitemId}:${String(owner.transitionId)}`;
  }

  private deliveryLedger(qitemId: QitemId, knownOwner?: QueueTransition): { outcome: "posted" | "transport-failed" | "never-posted"; detail: string; episode: { notificationKey: string; startedAt: string } | null } | null {
    // Some repository-only fixtures intentionally model the pre-transition
    // schema. Delivery projection is additive there: absence means no verdict,
    // never a list failure.
    if (!this.transitionLog.offers("transition-history")) return null;
    const row = this.items.itemById(qitemId);
    if (!row) return null;
    // The delivery episode uses row fields, not the waiting/backstop view.
    // Keep this read fresh without repeating the caller's recovery-tag scan.
    // OF-117: a display derivation shared by the listings, so a damaged JSON column does not end the listing here; the row is
    // flagged by the listing's own read ('mark').
    const item = this.rowToItem(row, false, "mark");
    const episodeState = this.currentDeliveryEpisode(item, knownOwner);
    if (episodeState === "inactive") return null;
    const episode = episodeState;
    const notes = this.transitionLog.ownerNotificationNotesOf(qitemId);
    const currentNotes = episode
      ? notes.filter((note) => note.split(/\s+/).includes(`notification_key=${episode.notificationKey}`))
      : notes;
    const posted = currentNotes.find((note) => note.startsWith("slack-owner-notification-posted "));
    if (posted) return { outcome: "posted", detail: posted, episode };
    const failed = currentNotes.find((note) => note.startsWith("slack-owner-notification-transport-failed "));
    if (failed) return { outcome: "transport-failed", detail: failed, episode };
    const startedAt = episode?.startedAt ?? item.tsCreated;
    const gatewayRouted = episode !== null || item.lastNudgeResult?.startsWith("gateway-owned") === true;
    if (gatewayRouted) {
      const ageMs = Date.parse(this.clock.now()) - new Date(startedAt.includes("T") ? startedAt : startedAt + "Z").getTime();
      if (ageMs > QueueRepository.NEVER_POSTED_WINDOW_MS) {
        const key = episode ? ` for notification_key=${episode.notificationKey}` : "";
        return { outcome: "never-posted", detail: `gateway-routed row with no delivery receipt${key} past the post window`, episode };
      }
    }
    return null;
  }

  /** The grace window before a receiptless gateway-routed row honestly reads
   *  never-posted (the connector sweep cadence bounds normal posting latency). */
  static readonly NEVER_POSTED_WINDOW_MS = 120_000;

  /** Records a wake's result. A recorded failure (`failed:`) stores its class with it, decided here once from the writer's typed
   *  evidence (nudge-failure-class.ts); a writer with none (an exception, a restarted core) stores `unknown` (workspaces-tb12y). */
  recordNudgeAttempt(qitemId: QitemId, result: string, failure?: NudgeFailureEvidence): void {
    this.items.recordNudgeAttempt(qitemId, this.clock.now(), result, storedClassForNudgeResult(result, failure));
  }

  /**
   * Pod-fallback: redirect qitem to a fallback destination (e.g., when a seat
   * is unreachable). Emits qitem.fallback_routed; preserves chain_of_record.
   * workspaces-yet9: the reroute is recorded as `actor`'s (the seat the route proved or was named, or SYSTEM_FALLBACK_ACTOR for the daemon's
   * own moves), and only open work moves: a closed item (any state but pending, in-progress or blocked) is refused, never rerouted.
   */
  routeToFallback(qitemId: QitemId, fallbackDestination: string, reason: string, actor: FallbackActor): QueueItem {
    const qitem = this.getById(qitemId);
    if (!qitem) {
      throw new QueueRepositoryError("qitem_not_found", `qitem ${qitemId} not found`);
    }
    if (!isOpenState(qitem.state)) {
      throw new QueueRepositoryError(
        "qitem_already_terminal",
        `qitem ${qitemId} is ${qitem.state}, a closed item; only open work (pending, in-progress or blocked) is rerouted. Nothing was changed.`,
      );
    }
    // A fallback transfers this existing item to a new recipient. Apply the same
    // human-destination requirement as creation before changing the row or its wake.
    const humanRoute = validateHumanRoute({
      tier: null,
      destinationSession: fallbackDestination,
      summary: qitem.summary,
      evidenceRef: qitem.evidenceRef,
    });
    if (!humanRoute.ok) {
      throw new QueueRepositoryError(humanRoute.code, humanRoute.message, { missingFields: humanRoute.missingFields });
    }
    const ts = this.clock.now();
    const originalDestination = qitem.destinationSession;
    const newChain = JSON.stringify([...(qitem.chainOfRecord ?? []), `fallback-from:${originalDestination}`]);
    const clearClaim = qitem.state === "in-progress";
    const nextState = clearClaim ? "pending" : qitem.state;

    const txn = this.transaction(() => {
      const destinationTarget = this.resolveDestinationTarget(fallbackDestination);
      if (clearClaim) {
        this.items.recordFallbackRoute(qitemId, fallbackDestination, ts, newChain, `fallback: ${reason}`, destinationTarget, true);
        this.clearActiveClosure(qitemId, "pending");
      } else {
        this.items.recordFallbackRoute(qitemId, fallbackDestination, ts, newChain, `fallback: ${reason}`, destinationTarget);
      }
      // A park timer targets the owner that parked the row. Once the row belongs to someone else it must not keep
      // waking the old owner, so it ends here like any other exit from the park. A repeating wait is left running:
      // it resolves its recipient from the row's current owner at delivery (evaluateQueueWait).
      const armed = this.wakeRepo.getStatus(qitemId);
      const armedJob = armed?.kind === "timer" ? this.requireWatchdogJobs().getById(armed.ref) : null;
      if (!armedJob || !isQueueWait(armedJob.specYaml)) this.retireParkGeneratedTimer(qitemId, "park_rerouted");

      const fallbackTransition = this.transitions.append({
        qitemId,
        state: nextState,
        actorSession: actor.actorSession,
        transitionNote: `fallback-routed: ${originalDestination} → ${fallbackDestination} (${reason})`,
        identityProvenance: actor.identityProvenance,
      });

      const fallbackWakeId = nextState === "pending" && this.outbox
        ? this.stageFallbackWakeIntent({
            qitemId,
            fallbackDestination,
            originalDestination,
            summary: qitem.summary,
            fallbackTransitionId: fallbackTransition.transitionId,
            admittedTarget: destinationTarget,
          })
        : null;

      const persistedEvent = this.events.recordInTransaction({
        type: "qitem.fallback_routed",
        qitemId,
        originalDestination,
        rerouteDestination: fallbackDestination,
        reason,
      });
      return { persistedEvent, fallbackWakeId };
    });

    const { persistedEvent, fallbackWakeId } = txn();
    this.events.publishCommitted(persistedEvent);
    if (fallbackWakeId) {
      this.deliverWakeIntentAfterCommit(fallbackWakeId);
    } else if (nextState === "pending" && !this.outbox && this.transport) {
      queueMicrotask(() => {
        void this.maybeNudge(qitemId, fallbackDestination, true, "system:queue-fallback").catch((err: unknown) => {
          console.error(`Queue fallback nudge failed for ${qitemId}:`, err);
        });
      });
    }
    return this.getByIdOrThrow(qitemId);
  }

  private getByIdOrThrow(qitemId: QitemId): QueueItem {
    const item = this.getById(qitemId);
    if (!item) {
      throw new QueueRepositoryError("qitem_not_found", `qitem ${qitemId} not found after write`);
    }
    return item;
  }

  /** OPR.0.4.1.18 — persist the optional human-readable summary additively.
   *  The adapter degrades on a pre-044 schema (no summary column); only writes when a value is present (NULL is the
   *  default and degrades in the Story consumer). Runs inside the caller's
   *  transaction (create / handoff / handoff-and-complete). */
  private persistSummary(qitemId: QitemId, summary: string | null): void {
    if (summary !== null) {
      this.items.setSummary(qitemId, summary);
    }
  }

  /** OPR.0.4.4.19 FR-5 — persist the optional evidence_ref additively, same
   *  contract as persistSummary (pre-048 fixtures degrade; NULL default). */
  private persistEvidenceRef(qitemId: QitemId, evidenceRef: string | null): void {
    if (evidenceRef !== null) {
      this.items.setEvidenceRef(qitemId, evidenceRef);
    }
  }

  /** GHOST-STAGE (e/Class-B) — persist the MINTING occupant-generation additively (same degrade
   *  contract as persistSummary; NULL when unresolved/pre-063). Forensic provenance of the creator;
   *  the RELEASE discriminator is claimed_by_generation_uuid (stamped at claim), not this. */
  private persistMintingGeneration(qitemId: QitemId, sourceSession: string): void {
    this.items.setMintingGeneration(qitemId, () => this.resolveOccupantGeneration?.(sourceSession) ?? null);
  }

  /**
   * GHOST-STAGE (e/Class-B) — at a seat swap, RELEASE (never hard-drop) every in-progress item CLAIMED
   * by the RETIRING generation back to pending: the role work is durable and the successor re-claims it;
   * only the retiree's stale claim is the ghost. Gen-scoped via claimed_by_generation_uuid (NOT the seat
   * name — the successor shares it, so a name-scoped release would steal the successor's own claims). A
   * NULL/empty generation never matches (UNKNOWN != retired). Clears the claim stamp + claimed_at and
   * appends an audit transition per item. Returns the count released. Pre-063 dbs no-op.
   */
  releaseClaimsByGeneration(retiringGeneration: string): number {
    if (!retiringGeneration) return 0;
    const rows = this.items.claimsOfGeneration(retiringGeneration);
    if (rows.length === 0) return 0;
    const ts = this.clock.now();
    const txn = this.transaction(() => {
      for (const qitem_id of rows) {
        this.items.releaseGenerationClaim(qitem_id, ts);
        this.clearActiveClosure(qitem_id, "pending");
        this.transitions.append({
          qitemId: qitem_id,
          state: "pending",
          actorSession: "system",
          transitionNote: "released: claimant generation retired (seat handover)",
        });
      }
    });
    txn();
    return rows.length;
  }

  private activityReader?: WaitingActivityReader;
  attachActivityReader(reader: WaitingActivityReader): void { this.activityReader = reader; }

  private workflowGuidance?: (packetId: QitemId) => string[];
  attachWorkflowGuidance(reader: (packetId: QitemId) => string[]): void { this.workflowGuidance = reader; }

  evaluateWaitReminder(input: { jobId: string }): PolicyEvaluation | null {
    const binding = this.wakeRepo.findCurrentQitemsByGeneratedTimer(input.jobId)[0];
    if (!binding && this.wakeRepo.findLiveQitemsByAttachedWatchdog(input.jobId).length > 0) return null;
    const result = evaluateQueueWait(this.requireWatchdogJobs(), input.jobId, binding ? this.waitingView(binding.qitemId) : null, this.clock);
    // Only an already-admitted send reads prose: healthy silence, receipts and
    // failed-delivery retries remain owned by the existing wait evaluator.
    if (result?.action === "send" && binding && this.workflowGuidance) {
      try { result.message += "\n" + this.workflowGuidance(binding.qitemId).join("\n"); }
      catch (error) { result.message += "\nWorkflow method: UNKNOWN: current guidance unavailable: " + String(error); }
    }
    return result;
  }

  ownerActivity(session: string): ReturnType<WaitingActivityReader> {
    try { return this.activityReader?.(session) ?? null; } catch { return null; }
  }

  waitingView(qitemId: QitemId, reads: ListingReads = this.listingReads()): WaitingView | null {
    const view = readWaitingView({
      items: this.items,
      transitions: this.transitionLog,
      wakes: this.wakeRepo,
      jobs: this.requireWatchdogJobs(),
      recoveryOwner: (session) => this.waitingRecoveryOwner.resolve(session),
      clock: this.clock,
    }, qitemId, this.activityReader, this.settings);
    if (view && ["pending", "in-progress"].includes(view.state)) {
      // #514 — the unclaimed sweep skips a pending ask already posted to its human in the current
      // episode (same predicate as runStuckSweep), so the view must not promise that sweep.
      const awaitingHuman = view.state === "pending" && this.humanNotificationPostedThisEpisode(qitemId);
      if (awaitingHuman) {
        view.nextBackstop = { owner: view.owner, mechanism: "none (posted to the human; awaiting their decision)", dueAt: null, intervalSeconds: null };
      }
      const recovery = readWakeLadderBackstop(
        new Date(this.clock.now()),
        (nodeId) => this.items.nodeHandoverAt(nodeId)?.text ?? null,
        this.transitionLog,
        this.itemReads,
        this.waitingRecoveryOwner,
        this.sessionNames,
        qitemId,
        this.settings,
        this.wakeSuspendOverride,
        (id, dest) => isPriorNodeDestination(reads.classify(dest, this.destinationTargetOf(id))),
        reads.attemptsSince,
      );
      if (recovery) {
        if (!awaitingHuman) view.laterBackstop = { ...view.nextBackstop, note: "Conditional safety net; current delivery/recovery ownership is evaluated first." };
        view.nextBackstop = recovery;
      }
    }
    return view;
  }

  private handoffAdvisory(row: QueueListRecord): QueueItem["handoffAdvisory"] {
    // Generic updates can write handed-off and retain a previous handoff's owner
    // after reopening. Skip only when that owner still matches this closure.
    if ((row.state === "handed-off" && matchesRecordedHandoffTarget(row.qitemId, row.handedOffTo, row.closureTarget)) || !isTerminalState(row.state)
      || row.closureReason !== "handed_off_to" || !row.closureTarget) return undefined;
    const target = row.closureTarget;
    try {
      const successor = this.items.hasHandoffAdvisorySuccessor(row.qitemId, target);
      // A linked row may have handed on to another owner. Its current state
      // does not establish whether later hops still hold the work.
      if (successor) return undefined;
    } catch {
      // Optional reporting must not fail a close that has already committed,
      // or describe an unavailable lookup as proof of a missing local row.
      return undefined;
    }
    const foreignTarget = /^qitem-[^@]+@[^@]+$/.test(target);
    return {
      status: "unverified",
      target,
      reason: "no-live-local-successor",
      message: foreignTarget
        ? `Successor custody for '${target}' is unverified on this daemon: the successor is named on that host, and this daemon cannot read its custody. This closure records a handoff claim, not proof of transfer or pickup.`
        : `Successor custody for '${target}' is unverified on this daemon: no local row with this source's lineage was found. A successor may exist on another host. This closure records a handoff claim, not proof of transfer or pickup; reconcile the successor by ID.`,
    };
  }

  /**
   * OF-117: `damage` says what a damaged JSON column (tags, chain_of_record, human_questions, human_answers) does.
   * "refuse" (the default, for every read a decision rests on) throws UnreadableRowError naming the row and the column.
   * "mark" (the listings: list, listAttention, listDeliveredHumanUpdates, whoami's recent) serves the row with the damaged
   * column read as null AND `unreadable: [columns]` on it, so one damaged row never ends a listing for the rows beside it.
   */
  /** Rows of one listing, classified through one listing classifier (workspaces-gw1w). */
  private rowsToItems(rows: readonly QueueListRecord[], includeWaiting = true, damage: "refuse" | "mark" = "refuse"): QueueItem[] {
    const reads = this.listingReads();
    return rows.map((row) => this.rowToItem(row, includeWaiting, damage, reads));
  }

  private rowToItem(row: QueueListRecord, includeWaiting = true, damage: "refuse" | "mark" = "refuse", reads?: ListingReads, now?: Date): QueueItem {
    const columns = new RowColumnReader("queue_items", row.qitemId);
    const tags = columns.strings("tags", row.tags);
    const chainOfRecord = columns.strings("chain_of_record", (row.projection === "full" ? row.chainOfRecord : null));
    const humanQuestions = columns.decoded("human_questions", (row.projection === "full" ? row.humanQuestions : null), decodeStoredHumanQuestions);
    const humanAnswers = columns.decoded("human_answers", (row.projection === "full" ? row.humanAnswers : null), decodeHumanAnswers);
    if (damage === "refuse") columns.refuseIfDamaged();
    // S04 — derive the pickup receipt at the ONE shared projection point (list/show/overdue
    // all flow through here), so the park-vs-strand question is answered by the row face.
    const meaningful = this.transitionLog.lastMeaningfulOf(row.qitemId);
    const meaningfulIsClaim = meaningful !== null && this.transitionLog.isClaimTransition(row.qitemId, meaningful.id);
    const waiting = includeWaiting ? this.waitingView(row.qitemId, reads) : null;
    const activity = this.ownerActivity(row.destinationSession);
    const pickup = derivePickup({
      state: row.state,
      lastMeaningfulAt: meaningful?.at.text,
      lastMeaningfulIsClaim: meaningfulIsClaim,
      activity: activity?.activity,
      needsInput: activity?.needsInput.count,
      claimedAt: row.claimedAt?.text ?? null,
      lastHeartbeat: row.lastHeartbeat?.text ?? null,
      postClaimMotionCount: 0, // this reader supplies the current meaningful timestamp
      now: now ?? new Date(this.clock.now()),
    }, this.settings);
    const handoffAdvisory = this.handoffAdvisory(row);
    return {
      ...(handoffAdvisory ? { handoffAdvisory } : {}),
      pickup,
      ...(waiting ? { waiting } : {}),
      qitemId: row.qitemId,
      tsCreated: row.createdAt.text,
      tsUpdated: row.updatedAt.text,
      sourceSession: row.sourceSession,
      destinationSession: row.destinationSession,
      state: row.state as QueueState,
      priority: row.priority as QueuePriority,
      tier: row.tier,
      tags,
      ...(columns.unreadable.length > 0 ? { unreadable: columns.unreadable } : {}),
      blockedOn: row.blockedOn,
      handedOffTo: row.handedOffTo,
      handedOffFrom: row.handedOffFrom,
      expiresAt: (row.expiresAt?.text ?? null),
      chainOfRecord,
      body: (row.projection === "full" ? row.body : null) ?? "",
      // OPR.0.4.1.18: summary present only when migration 044 has applied;
      // legacy/minimal fixtures supply rows where summary is undefined → null.
      summary: row.summary ?? null,
      // OPR.0.4.4.19 FR-5: evidence_ref present only when migration 048 has
      // applied; legacy fixtures degrade to null.
      evidenceRef: (row.projection === "full" ? row.evidenceRef : null) ?? null,
      humanIntent: row.humanIntent ?? null,
      humanDetail: (row.projection === "full" ? row.humanDetail : null) ?? null,
      replyTo: (row.projection === "full" ? row.replyTo : null) ?? null,
      humanQuestions,
      humanAnswers,
      closureReason: row.closureReason as ClosureReason | null,
      closureTarget: row.closureTarget,
      closureRequiredAt: (row.closureRequiredAt?.text ?? null),
      claimedAt: (row.claimedAt?.text ?? null),
      lastNudgeAttempt: (row.lastNudgeAttempt?.text ?? null),
      lastNudgeResult: presentedNudgeResult(row.lastNudgeResult, (row.claimedAt?.text ?? null)),
      lastNudgeWireResult: row.lastNudgeResult,
      lastHeartbeat: (row.lastHeartbeat?.text ?? null),
      resolution: row.resolution,
      // PL-007: target_repo present only when migration 038 has applied;
      // older test fixtures supply legacy rows where target_repo is undefined.
      targetRepo: row.targetRepo ?? null,
    };
  }
}

function invalidQueueStateMessage(value: unknown): string {
  const valid = QUEUE_STATES.join(", ");
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return `state=${String(value)} not valid; valid: ${valid}`;
  }
  return `state must be a string; valid: ${valid}`;
}

function isQueueState(value: unknown): value is QueueState {
  return typeof value === "string" && (QUEUE_STATES as readonly string[]).includes(value);
}
