import { decideHeldRetirement } from "../domain/held-message-retirement.js";
import { decideNativeAck, nativeNewRowNotClaimable, planNativeClaim, type NativeClaim, type NativeClaimRequest } from "../domain/native-custody.js";
import { filterTakenSince, isHandOverEligibleClass, planRetiringOccupantHandOver, type RetiringAttemptedCandidate, type RetiringTakenCandidate } from "../domain/seat-messaging/retiring-occupant-handover.js";
import type Database from "better-sqlite3";
import type { MessageLedger } from "../domain/seat-messaging/message-ledger.js";
import { composeMessageLedger } from "./sqlite-message-ledger-composition.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import { RowColumnReader } from "../domain/unreadable-row.js";
import { namedRows } from "../domain/named-rows.js";
import { heldMessageQuotaAllows } from "../domain/seat-messaging/held-message-quota.js";
import { parseSqliteUtcMs, storedInstantOrNull } from "../domain/sqlite-time.js";
import { decideHcRetirement, HC_SWEEPABLE_EVIDENCE, HC_UNSETTLED_EVIDENCE } from "../domain/terminal/hc-unsettled-retirement.js";
import { currentConversationOfSeat } from "./sqlite-seat-occupants.js";
import { isSameMessage, storedIdentityOf } from "../domain/seat-messaging/message-identity.js";
import { targetNode, type TargetNode } from "../domain/seat-messaging/target-node.js";
import { type SeatMessageLane, messageId, type GateRecord, type MessageId, type SeatMessageClass, type SeatMessageUrgency } from "../domain/seat-messaging/ports.js";
import { nodeId as mintNodeId, type NodeId } from "../domain/node-id.js";
import { decodeGuardBinding, parseDeliveryState, OUTBOX_DELIVERY_PATHS, OUTBOX_ACK_EVIDENCE, type OutboxOutcomeLabel, SEAT_MESSAGE_CLASSES, SEAT_MESSAGE_STATES, type OutboxEntry, OUTBOX_ORIGIN_MANUAL_RECORD_TAG, type OutboxRecordInput, OutboxHandlerError, type HeldMessagesPage, type OutboxCustody, type OutboxUnsettledQuestions, type OutboxUnsettledGroup, type PumpedNudge, OUTBOX_DELIVERY_STATES, WAKE_INTENT_PREFIX, issueDeliveryCustody, type DeliveryCustody, daemonOutboxIdAuthority, assertAdmittedOutboxId } from "../domain/outbox-handler.js";
import { randomBytes } from "node:crypto";
import { storedTimeOf, type Instant } from "../domain/time-values.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import { messageOfPart } from "../domain/seat-messaging/long-message.js";
import { issuePumpCustody, type PumpCustody } from "../domain/seat-messaging/ports.js";
import { seatsShareRig } from "../domain/seat-messaging/redelivery-cancel.js";
import type { HeldBinding } from "../domain/seat-messaging/pump-ports.js";
import { decideSupersession, supersededReason, type RecordedDeparture, type Supersession, type SupersessionCandidate } from "../domain/seat-messaging/supersession.js";
import type { ReplaceKey } from "../domain/seat-messaging/replace-key.js";
import { DEFAULT_DELIVERY_LANE, DELIVERY_PRIORITY_RANK } from "../domain/seat-messaging/delivery-order.js";
import { type HopPause, MESSAGE_LANES, defaultLane, type StoredMessage, type MessageAcceptInput, type AcceptedMessage, type MessageOutcome, type OpenSeatSummary, OPEN, type RetiringOccupantHandOver, type SeatMessages } from "../domain/seat-messaging/message-store.js";
import { deriveMessageWaitReason, parseMessagePauseReason, type OpenHeadSnapshot } from "../domain/seat-messaging/message-wait-reason.js";

// The two hc label sets are the domain's (domain/terminal/hc-unsettled-retirement.ts), written here as SQL lists.
const HC_UNSETTLED_EVIDENCE_SQL = HC_UNSETTLED_EVIDENCE.map((e) => `'${e}'`).join(", ");
const HC_SWEEPABLE_EVIDENCE_SQL = HC_SWEEPABLE_EVIDENCE.map((e) => `'${e}'`).join(", ");

// Only a JSON text nodeId assigns a held row to one node. Every other held binding
// may belong to any node, so quota reads count it against all nodes.
const HELD_BINDING_NODE_SQL = `CASE WHEN json_valid(guard_binding) THEN
  CASE WHEN json_type(guard_binding, '$.nodeId') = 'text' THEN json_extract(guard_binding, '$.nodeId') END END`;

interface OutboxEntryRow {
  outbox_id: string;
  sender_session: string;
  destination_session: string;
  body: string;
  tags: string | null;
  urgency: string;
  ts_dispatched: string;
  delivery_state: string;
  delivered_at: string | null;
  audit_pointer: string | null;
  guard_binding?: string | null;
  retired_at?: string | null;
  retired_by?: string | null;
  retirement_reason?: string | null;
  /** Migration 142 (workspaces-eb1z.1). */
  superseded_by?: string | null;
  delivery_path?: string | null;
  ack_evidence?: string | null;
  ack_detail?: string | null;
  native_nonce?: string | null;
  native_written_at?: string | null;
  native_transcript_path?: string | null;
  message_id?: string | null;
  class?: string | null;
  lane?: number | null;
  attempts?: number;
  occupant_generation?: string | null;
  target_node_id?: string | null;
  target_node_recorded?: number;
  far_binding_mode?: string | null;
  far_requested_seat?: string | null;
  message_previous_occupant?: string | null;
  message_state?: string | null;
  message_pause_reason?: string | null;
  message_hold_released_at?: string | null;
  message_closed_reason?: string | null;
}

function newOutboxId(): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const hex = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `outbox-${ts}-${hex}`;
}

/**
 * Sender-side outbox. Symmetric to InboxHandler. Records what a sender
 * dispatched independent of receiver behavior. Idempotent on outbox_id.
 *
 * No event-bus events emitted in Phase A — outbox is pure audit. If a future
 * phase wants delivery-tracking events, add them through this surface.
 */
export class OutboxHandler implements OutboxCustody, OutboxUnsettledQuestions {
  readonly db: Database.Database;
  /** P21 §4: detected once — a curated-migration test DB (or a pre-067 daemon) may lack the
   *  era-stamp column, so the writer degrades (omits it) instead of throwing. */
  private columns: { outboxTable: boolean; identityProvenance: boolean; outcomeLabels: boolean; seatMessages: boolean; targetNode: boolean; farBinding: boolean; messagePause: boolean } | undefined;
  private get hasOutboxTable(): boolean { return this.columnFlags().outboxTable; }
  private get hasIdentityProvenanceColumn(): boolean { return this.columnFlags().identityProvenance; }
  private get hasOutcomeLabelColumns(): boolean { return this.columnFlags().outcomeLabels; }
  private get hasSeatMessageColumns(): boolean { return this.columnFlags().seatMessages; }
  private get hasTargetNodeColumns(): boolean { return this.columnFlags().targetNode; }
  private get hasMessagePauseColumns(): boolean { return this.columnFlags().messagePause; }

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  /** The column probes, read on first use and kept: a handler that only answers a read-only question (the RSI outbox read's one grouped
   *  statement) never prepares them, and a writer reads them before its first write. */
  private columnFlags(): { outboxTable: boolean; identityProvenance: boolean; outcomeLabels: boolean; seatMessages: boolean; targetNode: boolean; farBinding: boolean; messagePause: boolean } {
    return this.columns ??= {
      outboxTable: this.hasColumn("outbox_id"),
      identityProvenance: this.hasColumn("identity_provenance"),
      outcomeLabels: this.hasColumn("ack_evidence"),
      seatMessages: this.hasColumn("message_id"),
      targetNode: this.hasColumn("target_node_recorded"),
      farBinding: this.hasColumn("far_binding_mode"),
      messagePause: this.hasColumn("message_pause_reason") && this.hasColumn("message_hold_released_at"),
    };
  }

  private hasColumn(name: string): boolean {
    return (this.db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((col) => col.name === name);
  }

  // workspaces-gukv1: BEGIN IMMEDIATE acquires the write lock up front so callers doing read-then-write
  // (e.g., session-transport.ts getById -> retain) do not downgrade nested .immediate() calls to SAVEPOINT inside DEFERRED.
  atomically<T>(work: () => T): T { return this.db.transaction(work).immediate(); }
  messageLedger(): MessageLedger { return composeMessageLedger(this.db, this); }

  claimDelivery(ids: readonly string[], mode: "direct" | "wake" = "direct"): DeliveryCustody | null {
    if (ids.length === 0 || new Set(ids).size !== ids.length) return null;
    const pump = this.hasColumn("message_pump_owned") ? " AND coalesce(message_pump_owned, 0) = 0" : "";
    const native = this.hasOutcomeLabelColumns ? " AND NOT (delivery_state = 'failed' AND ack_evidence IS 'native_unconfirmed')" : "";
    const details = mode === "direct" && this.hasSeatMessageColumns
      ? ", attempts = attempts + 1, message_state = CASE WHEN class IS 'command' THEN NULL WHEN delivery_state IN ('pending', 'sending', 'retained') OR (delivery_state = 'failed' AND ack_evidence IS NOT 'native_unconfirmed') THEN 'attempting' ELSE message_state END"
      : "";
    const clearLabel = mode === "direct" && this.hasOutcomeLabelColumns ? ", delivery_path = NULL, ack_evidence = NULL, ack_detail = NULL" : "";
    const allowed = mode === "wake" ? "delivery_state = 'pending'" : "delivery_state IS NOT 'sending'";
    const claim = this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'sending'${details}${clearLabel}
      WHERE outbox_id = ? AND ${allowed}${native}${pump}`);
    const rejected = new Error("delivery custody unavailable");
    const previous: DeliveryCustody["previous"][number][] = [];
    try {
      this.db.transaction(() => {
        for (const id of ids) {
          const row = this.getByIdRaw(id);
          const state = row ? parseDeliveryState(row.delivery_state) : null;
          if (row && mode === "direct" && this.hasSeatMessageColumns) {
            const attempts = safeSqliteInteger(row.attempts, "outbox_entries.attempts");
            safeSqliteInteger(attempts + 1, "outbox_entries.attempts");
          }
          if (!row || !state || state === "sending" || claim.run(id).changes !== 1) throw rejected;
          previous.push({ id, state, path: row.delivery_path ?? null, evidence: row.ack_evidence ?? null,
            detail: row.ack_detail ?? null, messageState: row.message_state ?? null });
        }
      }).immediate();
    } catch (error) {
      if (error === rejected) return null;
      throw error;
    }
    // The port issues this opaque value only after the transaction claims every row.
    return issueDeliveryCustody(ids, previous);
  }

  releaseDelivery(custody: DeliveryCustody, keepAttempting = false): void {
    const unlabelled = this.hasOutcomeLabelColumns ? " AND ack_evidence IS NULL" : "";
    const labels = this.hasOutcomeLabelColumns ? ", delivery_path = ?, ack_evidence = ?, ack_detail = ?" : "";
    const message = this.hasSeatMessageColumns ? ", message_state = ?" : "";
    const release = this.db.prepare(`UPDATE outbox_entries SET delivery_state = ?${labels}${message} WHERE outbox_id = ? AND delivery_state = 'sending'${unlabelled}`);
    this.db.transaction(() => { for (const row of custody.previous) release.run(keepAttempting && row.state === "failed" ? "pending" : row.state,
      ...(this.hasOutcomeLabelColumns ? [row.path, row.evidence, row.detail] : []), ...(this.hasSeatMessageColumns ? [keepAttempting ? "attempting" : row.messageState] : []), row.id); })();
  }

  reconcileAbandonedDirect(path: "tmux" | "hc"): number {
    const set = this.labelSet({ path, evidence: "crash_reconciled" });
    const native = this.hasOutcomeLabelColumns ? " AND delivery_path IS NOT 'native'" : "";
    const pump = this.hasColumn("message_pump_owned") ? " AND coalesce(message_pump_owned, 0) = 0" : "";
    return this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'indeterminate'${set.sql}${this.closedMessage()}
      WHERE delivery_state = 'sending' AND substr(outbox_id, 1, ?) <> ?${native}${pump}`).run(...set.values, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX).changes;
  }

  /** The SET fragment and its values for an outcome label; empty when the database predates migration 117 or no label
   *  was given (the row then settles unlabelled, as before). */
  private deliveryPathSql(guard: boolean): string {
    if (!guard || !this.hasSeatMessageColumns || !(this.pumpOwnedColumn ??= this.hasColumn("message_pump_owned"))) return "?";
    return `CASE WHEN message_pump_owned = 1 THEN NULL ELSE ? END`;
  }

  private labelSet(label: OutboxOutcomeLabel | undefined, guardPumpRetry = false): { sql: string; values: (string | null)[] } {
    if (!label || !this.hasOutcomeLabelColumns) return { sql: "", values: [] };
    const path = this.deliveryPathSql(guardPumpRetry);
    return { sql: `, delivery_path = ${path}, ack_evidence = ?, ack_detail = ?`, values: [label.path, label.evidence, label.detail ?? null] };
  }

  /** The agent an ordinary message is sent to: the seat's conversation now (not its generation: a launch that resumes it is the same agent), so the
   *  pump can tell, at the attempt, that a different one has it and label the message (Jim: deliver, labelled). Not for a lifecycle message, whose producer binds it to the occupant that asked for it (an
   *  unbound one is for no occupant in particular), nor a Command, which the pump never carries, nor an audit row. A seat on another host, or
   *  with no occupant yet, binds to nothing. */
  private occupantSentTo(input: OutboxRecordInput): string | null {
    if (input.messageClass === "lifecycle" || input.messageClass === "command" || input.origin === "manual-record") return null;
    return currentConversationOfSeat(this.db, input.destinationSession);
  }

  record(input: OutboxRecordInput, target: TargetNode): OutboxEntry {
    assertAdmittedOutboxId(input.outboxId, input.daemonIdAuthority);
    if (input.requireTargetNode && target.kind !== "node") throw new Error("A protected row requires a target node");
    const id = input.outboxId ?? newOutboxId();
    const existing = this.getByIdRaw(id);
    if (existing) return this.rowToEntry(existing);

    const ts = new Date().toISOString();
    const callerTags = input.tags?.filter((t) => t !== OUTBOX_ORIGIN_MANUAL_RECORD_TAG);
    const stamped = input.origin === "manual-record" ? [...(callerTags ?? []), OUTBOX_ORIGIN_MANUAL_RECORD_TAG] : callerTags;
    const tags = stamped ? JSON.stringify(stamped) : null;
    const urgency = input.urgency ?? "routine";
    if ((input.requireTargetNode || input.farRequestedSeat) && !this.hasTargetNodeColumns) throw new Error("Cannot persist the target node on this database");
    if (input.farRequestedSeat && !this.columnFlags().farBinding) throw new Error("Cannot persist the far request on this database");
    const targetColumns = (this.hasTargetNodeColumns ? ", target_node_id, target_node_recorded" : "") + (this.columnFlags().farBinding ? ", far_binding_mode, far_requested_seat" : "");
    const targetPlaceholders = (this.hasTargetNodeColumns ? ", ?, ?" : "") + (this.columnFlags().farBinding ? ", ?, ?" : "");
    const targetValues: (string | number | null)[] = this.hasTargetNodeColumns
      ? [target.kind === "node" ? target.nodeId : null, target.kind === "unrecorded" ? 0 : 1]
      : [];
    if (input.farBindingMode && !this.columnFlags().farBinding) throw new Error("Cannot record the far_unbound compatibility mode on this database");
    if (this.columnFlags().farBinding) targetValues.push(input.farBindingMode ?? null, input.farRequestedSeat ?? null);

    if (this.hasIdentityProvenanceColumn) {
      this.db
        .prepare(
          `INSERT INTO outbox_entries (
            outbox_id, sender_session, destination_session, body, tags, urgency, ts_dispatched, audit_pointer, identity_provenance${targetColumns}
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${targetPlaceholders})`
        )
        .run(
          id,
          input.senderSession,
          input.destinationSession,
          input.body,
          tags,
          urgency,
          ts,
          input.auditPointer ?? null,
          input.identityProvenance ?? null,
          ...targetValues
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO outbox_entries (
            outbox_id, sender_session, destination_session, body, tags, urgency, ts_dispatched, audit_pointer${targetColumns}
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?${targetPlaceholders})`
        )
        .run(
          id,
          input.senderSession,
          input.destinationSession,
          input.body,
          tags,
          urgency,
          ts,
          input.auditPointer ?? null,
          ...targetValues
        );
    }
    if (this.hasSeatMessageColumns) {
      this.db.prepare("UPDATE outbox_entries SET message_id = ?, class = ?, lane = ?, occupant_generation = ?, message_state = ? WHERE outbox_id = ?")
        .run(input.messageId ?? id, input.messageClass, input.lane ?? null, input.occupantGeneration ?? this.occupantSentTo(input), input.messageState ?? null, id);
    }

    return this.getByIdOrThrow(id);
  }

  /** A committed wake row's attempt: counted only. The drain owns the row, so it takes no message state. */
  countAttempt(outboxId: string): void {
    if (!this.hasSeatMessageColumns) return;
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = ?").get(outboxId) as { attempts: number } | undefined;
      if (!row) return;
      const attempts = safeSqliteInteger(row.attempts, "outbox_entries.attempts");
      safeSqliteInteger(attempts + 1, "outbox_entries.attempts");
      this.db.prepare("UPDATE outbox_entries SET attempts = attempts + 1 WHERE outbox_id = ?").run(outboxId);
    }).immediate();
  }

  /** A row settled by today's paths is out of the pump's hands. */
  private closedMessage(): string {
    return this.hasSeatMessageColumns ? ", message_state = NULL" : "";
  }

  /** The row is no longer the pump's to carry: today's paths settled it, or a native sweep owns it. `received` is never set here. */
  closeMessageState(outboxId: string): void {
    if (!this.hasSeatMessageColumns) return;
    this.db.prepare("UPDATE outbox_entries SET message_state = NULL WHERE outbox_id = ? AND message_state IN ('accepted', 'attempting')").run(outboxId);
  }

  /** A native claim released with nothing written leaves an adopted row `sending` with no label. A message row not owned by a drain
   *  goes back to `pending`: the tmux attempt that follows settles it, and a crash before that leaves it open, not claimed. */
  returnToPending(outboxId: string): void {
    this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'pending'
      WHERE outbox_id = ? AND delivery_state = 'sending'${this.hasOutcomeLabelColumns ? " AND ack_evidence IS NULL" : ""}`).run(outboxId);
  }

  /** Retention shares the existing outbox ID. Committed wakes preserve each member,
   * even if guard activation happened after staging and quota is now exhausted. */
  retain(input: OutboxRecordInput & { outboxId: string }, binding: NonNullable<OutboxEntry["guardBinding"]>, precommitted = false): OutboxEntry {
    assertAdmittedOutboxId(input.outboxId, input.daemonIdAuthority);
    return this.db.transaction(() => {
      const existing = this.getById(input.outboxId);
      if (existing) {
        const stored = storedIdentityOf(existing);
        if (!stored || !isSameMessage(stored, {
          sender: input.senderSession, destination: { kind: "seat", seat: input.destinationSession }, body: input.body, messageClass: input.messageClass,
          guardBinding: JSON.stringify(binding),
        })) {
          throw new OutboxHandlerError("delivery_identity_conflict", "The delivery ID already names different content or target identity.");
        }
        if (existing.deliveryState === "retained" || existing.deliveryState === "retired") return existing;
        if (existing.deliveryState !== "pending" && existing.deliveryState !== "sending") {
          throw new OutboxHandlerError("delivery_already_attempted", "This delivery already has a terminal outcome; it cannot be retained or retried.");
        }
      } else if (precommitted) {
        throw new OutboxHandlerError("outbox_not_found", "Precommitted delivery is missing; no replacement custody is created.");
      }
      if (!precommitted) this.assertRetentionCapacity(binding.nodeId, input.body);
      if (!existing) this.record(input, targetNode.node(binding.nodeId));
      // OF-179 F1/F2: a hold is labelled here, where the row moves, so a wake the typing guard retains is labelled even
      // though the drain's later finalize finds the row no longer `sending`. Nothing was typed; the guard is the tmux path's.
      const set = this.labelSet({ path: "tmux", evidence: "retained" });
      this.db.prepare(`UPDATE outbox_entries SET delivery_state='retained', guard_binding=?, delivered_at=NULL${set.sql}
        WHERE outbox_id=? AND delivery_state IN ('pending','sending')`)
        .run(JSON.stringify(binding), ...set.values, input.outboxId);
      return this.getByIdOrThrow(input.outboxId);
    }).immediate();
  }

  assertRetentionCapacity(nodeId: NodeId, body: string): void {
    // Historical/retired rows and already committed overflow are not evicted.
    const usage = this.db.prepare(`SELECT count(*) AS count, coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes
      FROM outbox_entries WHERE delivery_state='retained' AND (${HELD_BINDING_NODE_SQL})=?`)
      .get(nodeId) as { count: unknown; bytes: unknown };
    // A held row whose binding names no node may be THIS node's: it counts toward every node's quota
    // (reading it as absent admitted new held messages past a quota it may already fill) and a refusal names it.
    const unassigned = this.db.prepare(`SELECT outbox_id, length(CAST(body AS BLOB)) AS bytes FROM outbox_entries
      WHERE delivery_state='retained' AND (${HELD_BINDING_NODE_SQL}) IS NULL ORDER BY ts_dispatched,outbox_id`)
      .all() as { outbox_id: string; bytes: number }[];
    const unassignedBytes = unassigned.reduce((sum, row) => sum + row.bytes, 0);
    const size = Buffer.byteLength(body, "utf8");
    if (!heldMessageQuotaAllows({ assignedCount: usage.count, assignedBytes: usage.bytes,
      unassignedCount: unassigned.length, unassignedBytes }, size)) {
      // The way out for a row that cannot be read: retire it by id (retire() accepts it; the daemon cannot say which seat it was for).
      const named = unassigned.length > 0
        ? ` ${String(unassigned.length)} held message${unassigned.length === 1 ? "" : "s"} with an unreadable binding (${namedRows(unassigned.map((row) => row.outbox_id))}) count${unassigned.length === 1 ? "s" : ""} toward every seat's quota until retired or removed: rig seat retire-held-message <any seat> <id> --reason <text>.`
        : "";
      throw new OutboxHandlerError("retained_quota_full", `Held-message quota is full. Retire a specific held message to release active quota; no input was written.${named}`);
    }
  }

  /** A retained message whose guard binding names no node counts toward every node's quota. */
  private isUnreadableHeld(outboxId: string): boolean {
    return this.hasUnassignedBinding(outboxId, "retained");
  }

  private hasUnassignedBinding(outboxId: string, state: "retained" | "retired"): boolean {
    return this.db.prepare(`SELECT 1 FROM outbox_entries WHERE outbox_id = ? AND delivery_state = ? AND (${HELD_BINDING_NODE_SQL}) IS NULL`).get(outboxId, state) !== undefined;
  }

  /** OF-179 F2 & workspaces-d8uw2 (F513): retiring enforces node ownership and unreadable-release atomically inside a write
   *  transaction with CAS WHERE clauses, leaving the outcome label as retain() wrote it (tmux / retained). */
  retire(outboxId: string, nodeId: NodeId, actor: string, reason: string): OutboxEntry {
    return this.db.transaction(() => {
      // A held row that cannot name a node is released by this explicit act by id: it is the only way out of the quota it counts against.
      let entry: OutboxEntry | null | undefined;
      const decision = decideHeldRetirement(outboxId, nodeId, actor, reason, {
        unreadableHeld: () => this.isUnreadableHeld(outboxId),
        bindingIsJson: () => (this.db.prepare("SELECT json_valid(guard_binding) AS valid FROM outbox_entries WHERE outbox_id=?").get(outboxId) as { valid: number }).valid === 1,
        releasedUnreadable: () => this.hasUnassignedBinding(outboxId, "retired"),
        entry: () => {
          entry = this.getById(outboxId);
          return entry ? { deliveryState: entry.deliveryState, guardNodeId: entry.guardBinding?.nodeId ?? null } : null;
        },
      });
      switch (decision.kind) {
        case "refused":
          throw new OutboxHandlerError(decision.code, decision.message);
        case "release_unreadable":
          this.markRetiredUnreadable(outboxId, actor, decision.reason);
          return this.rowToEntry(this.getByIdRawOrThrow(outboxId), "mark");
        case "already_released":
          return this.rowToEntry(this.getByIdRawOrThrow(outboxId), "mark");
        case "already_retired":
          return entry ?? this.getByIdOrThrow(outboxId);
        case "retire":
          this.markRetiredForNode(outboxId, nodeId, actor, decision.reason);
          return this.getByIdOrThrow(outboxId);
      }
    }).immediate();
  }

  private markRetiredForNode(outboxId: string, nodeId: NodeId, actor: string, reason: string): void {
    const changed = this.db.prepare(`UPDATE outbox_entries SET delivery_state='retired', retired_at=?, retired_by=?, retirement_reason=?
      WHERE outbox_id=? AND delivery_state='retained' AND (${HELD_BINDING_NODE_SQL})=?`).run(new Date().toISOString(), actor, reason, outboxId, nodeId).changes;
    if (changed !== 1) throw new OutboxHandlerError("delivery_not_retained", `outbox ${outboxId} changed while this ran; nothing was changed.`);
  }

  private markRetiredUnreadable(outboxId: string, actor: string, reason: string): void {
    const changed = this.db.prepare(`UPDATE outbox_entries SET delivery_state='retired', retired_at=?, retired_by=?, retirement_reason=?
      WHERE outbox_id=? AND delivery_state='retained' AND (${HELD_BINDING_NODE_SQL}) IS NULL`).run(new Date().toISOString(), actor, reason, outboxId).changes;
    if (changed !== 1) throw new OutboxHandlerError("delivery_not_retained", `outbox ${outboxId} changed while this ran; nothing was changed.`);
  }

  heldForNode(nodeId: NodeId, limit = 100, offset = 0): HeldMessagesPage {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(offset) || offset < 0) {
      throw new OutboxHandlerError("invalid_pagination", "Use limit 1–1000 and a nonnegative offset.");
    }
    // OF-117: json_extract throws "malformed JSON" on a damaged binding, which ended this listing (HTTP 500) for every node's
    // held messages. A damaged binding names no node, so the row is not one of this node's; it is named in `unreadableHeld`
    // (rig-wide) so it is neither hidden nor a 500.
    const total = (this.db.prepare(`SELECT count(*) AS n FROM outbox_entries
      WHERE delivery_state='retained' AND (${HELD_BINDING_NODE_SQL})=?`).get(nodeId) as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM outbox_entries
      WHERE delivery_state='retained' AND (${HELD_BINDING_NODE_SQL})=? ORDER BY ts_dispatched,outbox_id LIMIT ? OFFSET ?`)
      .all(nodeId, limit, offset) as OutboxEntryRow[];
    const unreadableHeld = (this.db.prepare(`SELECT outbox_id FROM outbox_entries
      WHERE delivery_state='retained' AND (${HELD_BINDING_NODE_SQL}) IS NULL ORDER BY ts_dispatched,outbox_id`).all() as { outbox_id: string }[]).map((r) => r.outbox_id);
    return { items: rows.map(r => this.rowToEntry(r, "mark")), total, limit, offset, truncated: offset + rows.length < total, unreadableHeld };
  }

  markDelivered(outboxId: string, label?: OutboxOutcomeLabel): OutboxEntry {
    const ts = new Date().toISOString();
    const set = this.labelSet(label, true);
    const result = this.db
      .prepare(
        `UPDATE outbox_entries
           SET delivery_state = 'delivered', delivered_at = ?${set.sql}${this.closedMessage()}
         WHERE outbox_id = ? AND delivery_state = 'pending'`
      )
      .run(ts, ...set.values, outboxId);
    if (result.changes === 0) {
      const entry = this.getById(outboxId);
      if (!entry) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found`);
      return entry;
    }
    return this.getByIdOrThrow(outboxId);
  }

  claimNativeGroup(request: NativeClaimRequest): NativeClaim[] {
    return this.db.transaction(() => {
      const claimed: NativeClaim[] = [];
      for (const { id: given, nonce } of request.rows) {
        const existing = given ? this.getById(given) : null;
        const former = given ? request.deliveryCustody?.previous.find(row => row.id === given)?.state : undefined;
        const plan = planNativeClaim({ id: given, state: existing?.deliveryState ?? null, former,
          hasCustody: request.deliveryCustody !== undefined, committed: request.committed });
        if (plan.kind === "existing" && given) {
          const custody = plan.custody === "none" ? null : plan.custody === "given"
            ? request.deliveryCustody : this.claimDelivery([given], "wake");
          if (custody && this.claimNative(given, nonce, request.writtenAt, request.transcriptPath, custody)) {
            claimed.push({ id: given, nonce, created: false });
            continue;
          }
          if (plan.ifUnclaimed.kind === "refuse") throw new Error(plan.ifUnclaimed.message);
        }
        const attempt = plan.kind === "existing" && given ? this.nextAttemptId(given) : given;
        const entry = this.record({ ...(attempt ? { outboxId: attempt, daemonIdAuthority: daemonOutboxIdAuthority(attempt) } : {}), senderSession: request.senderSession,
          destinationSession: request.destinationSession, body: request.body, auditPointer: request.auditPointer,
          identityProvenance: request.identityProvenance, messageClass: request.messageClass,
          ...(plan.kind === "existing" && given ? { messageId: given } : {}) }, targetNode.node(request.nodeId));
        const custody = this.claimDelivery([entry.outboxId], "wake");
        if (!custody || !this.claimNative(entry.outboxId, nonce, request.writtenAt, request.transcriptPath, custody)) {
          throw new Error(nativeNewRowNotClaimable(entry.outboxId));
        }
        claimed.push({ id: entry.outboxId, nonce, created: true });
      }
      return claimed;
    }).immediate();
  }

  releaseNativeClaims(claims: readonly { id: string; created: boolean }[]): void {
    this.db.transaction(() => { for (const claim of claims) this.releaseNativeClaim(claim.id, claim.created); })();
  }

  completeNativeWrites(ids: readonly string[]): void {
    this.db.transaction(() => { for (const id of ids) this.completeNativeWrite(id); }).immediate();
  }

  // A native claim begins indeterminate before the socket write. A completed write may enter the native sweep;
  // an interrupted claim remains visible and ackable without a fallback that could duplicate delivery.

  /** Adopts a row already held in `sending` for a native write. False when the custody does not cover it, the row
   *  is in any other state, already native, or the database lacks migration 118. */
  claimNative(outboxId: string, nonce: string, writtenAt: string, transcriptPath: string | null, custody: DeliveryCustody): boolean {
    if (!this.hasNativeColumns() || !custody.ids.includes(outboxId)) return false;
    return this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'indeterminate', delivery_path = 'native', ack_evidence = 'native_unconfirmed',
        ack_detail = 'write_in_flight', native_nonce = ?, native_written_at = ?, native_transcript_path = ?
      WHERE outbox_id = ? AND delivery_state = 'sending' AND delivery_path IS NOT 'native'`).run(nonce, writtenAt, transcriptPath, outboxId).changes === 1;
  }

  /** Review F2: whether a row is a native write still awaiting its ack (a repeat of its id coalesces onto it). */
  isNativePending(outboxId: string): boolean {
    if (!this.hasNativeColumns()) return false;
    return this.db.prepare(`SELECT 1 FROM outbox_entries WHERE outbox_id = ? AND delivery_path = 'native' AND
      ((delivery_state = 'sending' AND ack_evidence = 'native_written') OR
       (delivery_state = 'indeterminate' AND ack_evidence = 'native_unconfirmed'))`).get(outboxId) !== undefined;
  }

  /** A full socket write is the only evidence that permits the normal native sweep. */
  completeNativeWrite(outboxId: string): boolean {
    if (!this.hasNativeColumns()) return false;
    return this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'sending', ack_evidence = 'native_written', ack_detail = 'write_complete'
      WHERE outbox_id = ? AND delivery_state = 'indeterminate' AND delivery_path = 'native'
        AND ack_evidence = 'native_unconfirmed' AND ack_detail = 'write_in_flight'`).run(outboxId).changes === 1;
  }

  /** Review F2: the next free per-attempt id for a repeat of a settled id: `<id>.r<n>`. */
  nextAttemptId(outboxId: string): string {
    const n = (this.db.prepare(`SELECT count(*) AS n FROM outbox_entries WHERE outbox_id = ? OR substr(outbox_id, 1, ?) = ?`)
      .get(outboxId, outboxId.length + 2, `${outboxId}.r`) as { n: number }).n;
    return `${outboxId}.r${String(n)}`;
  }

  /** Nothing was written: a row this send created is removed (the tmux path records its own); an adopted row returns
   *  to `sending`, unlabelled, for the caller's tmux path. */
  releaseNativeClaim(outboxId: string, created: boolean): void {
    if (created) {
      this.db.prepare(`DELETE FROM outbox_entries WHERE outbox_id = ? AND delivery_state = 'indeterminate' AND ack_evidence = 'native_unconfirmed' AND ack_detail = 'write_in_flight'`).run(outboxId);
      return;
    }
    this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'sending', delivery_path = NULL, ack_evidence = NULL, ack_detail = NULL, native_nonce = NULL, native_written_at = NULL
      WHERE outbox_id = ? AND delivery_state = 'indeterminate' AND ack_evidence = 'native_unconfirmed' AND ack_detail = 'write_in_flight'`).run(outboxId);
  }

  /** The receiver's UserPromptSubmit echoed the row's marker (id, nonce, at the row's destination seat). Outcomes:
   *  - `acked`: the row was awaiting this ack and is now delivered (native_hook_delivered); or it was settled without a
   *    delivery (indeterminate after the hard deadline or a partial write: review F1; failed after a fallback that did not
   *    land), so this late copy IS the delivery; or the same prompt's hook ran again (same prompt id): one delivery;
   *  - `already_delivered`: the row was delivered by an earlier prompt, or failed over with its tmux copy in flight, so
   *    this copy is a duplicate and the hook blocks it (R4 blocks only these);
   *  - `no_match`: nothing here (wrong nonce or seat, unknown row, or a database without migration 118). */
  ackNative(outboxId: string, nonce: string, destinationSession: string, promptId: string | null = null): "acked" | "already_delivered" | "no_match" {
    if (!this.hasNativeColumns()) return "no_match";
    const row = this.db.prepare(`SELECT delivery_state AS state, delivery_path AS path, ack_evidence AS evidence, ack_detail AS detail, native_nonce AS nonce,
        destination_session AS dest, native_ack_prompt_id AS prompt FROM outbox_entries WHERE outbox_id = ?`).get(outboxId) as
      { state: string; path: string | null; evidence: string | null; detail: string | null; nonce: string | null; dest: string; prompt: string | null } | undefined;
    const decision = decideNativeAck(
      row ? { state: row.state, path: row.path, evidence: row.evidence, detail: row.detail, nonce: row.nonce, destinationSession: row.dest, ackPromptId: row.prompt, pumpOwned: this.isPumpOwned(outboxId) } : undefined,
      { nonce, destinationSession, promptId },
    );
    if (decision.kind !== "settle") return decision.kind;
    const now = new Date().toISOString();
    const updated = this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'delivered', delivered_at = ?,
        delivery_path = 'native', ack_evidence = 'native_hook_delivered', ack_detail = ?, native_ack_prompt_id = ?
      WHERE outbox_id = ? AND delivery_state = ?`).run(now, decision.detail, promptId, outboxId, decision.fromState).changes === 1;
    return updated ? "acked" : "no_match";
  }

  /** Settles a native row the sweeper or a partial write decided; only a row still awaiting its ack moves. */
  settleNative(outboxId: string, state: "delivered" | "failed" | "indeterminate", label: OutboxOutcomeLabel): boolean {
    if (!this.hasNativeColumns()) return false;
    const path = this.deliveryPathSql(state === "delivered");
    const settled = this.db.prepare(`UPDATE outbox_entries SET delivery_state = ?, delivered_at = ?, delivery_path = ${path}, ack_evidence = ?, ack_detail = ?
      WHERE outbox_id = ? AND ((delivery_state = 'sending' AND ack_evidence = 'native_written') OR
        (? = 'indeterminate' AND delivery_state = 'indeterminate' AND delivery_path = 'native' AND ack_evidence = 'native_unconfirmed' AND ack_detail = 'write_in_flight'))`)
      .run(state, state === "delivered" ? new Date().toISOString() : null, label.path, label.evidence, label.detail ?? null, outboxId, state).changes === 1;
    return settled;
  }

  /** Records the tmux fallback's own outcome on a native row the sweeper failed over (native / native_unconfirmed). */
  settleFallback(outboxId: string, state: "sending" | "delivered" | "failed" | "indeterminate" | "retained", label: OutboxOutcomeLabel): boolean {
    if (!this.hasNativeColumns()) return false;
    if (state === "sending" && (label.path !== "native" || label.evidence !== "native_written")) return false;
    const path = this.deliveryPathSql(state === "delivered");
    const settled = this.db.prepare(`UPDATE outbox_entries SET delivery_state = ?, delivered_at = ?, delivery_path = ${path}, ack_evidence = ?, ack_detail = ?
      WHERE outbox_id = ? AND delivery_state = 'failed' AND ack_evidence = 'native_unconfirmed'`)
      .run(state, state === "delivered" ? new Date().toISOString() : null, label.path, label.evidence, label.detail ?? null, outboxId).changes === 1;
    return settled;
  }

  /** Native rows still awaiting their ack, oldest first. Within one write time the order is staging order (OF-190): a
   *  coalesced wake group is written in that order, so a tmux resend rebuilt from these rows reads the same. The outbox id
   *  is no order ("blocker-10" sorts before "blocker-9"). */
  listNativePending(): OutboxEntry[] {
    if (!this.hasNativeColumns()) return [];
    const rows = this.db.prepare(`SELECT * FROM outbox_entries WHERE delivery_state = 'sending' AND delivery_path = 'native'
      AND ack_evidence = 'native_written' ORDER BY native_written_at, rowid`).all() as OutboxEntryRow[];
    return rows.map((r) => this.rowToEntry(r, "mark"));
  }

  /** OF-190: the entries in the order they were staged (insertion order, the table's rowid), the one order a wake group is
   *  written in and can be rebuilt in. */
  inStagingOrder(entries: OutboxEntry[]): OutboxEntry[] {
    const rank = this.db.prepare("SELECT rowid AS n FROM outbox_entries WHERE outbox_id = ?");
    return entries
      .map((entry) => ({ entry, n: (rank.get(entry.outboxId) as { n: number } | undefined)?.n ?? Number.MAX_SAFE_INTEGER }))
      .sort((a, b) => a.n - b.n)
      .map((x) => x.entry);
  }

  private isPumpOwned(outboxId: string): boolean {
    this.pumpOwnedColumn ??= (this.db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "message_pump_owned");
    return this.pumpOwnedColumn && this.db.prepare("SELECT 1 FROM outbox_entries WHERE outbox_id = ? AND message_pump_owned = 1").get(outboxId) !== undefined;
  }
  private pumpOwnedColumn: boolean | undefined;

  private hasMessageStateColumn(): boolean {
    this.messageStateColumn ??= (this.db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "message_state");
    return this.messageStateColumn;
  }
  private messageStateColumn: boolean | undefined;

  private hasNativeColumns(): boolean {
    this.nativeColumns ??= (this.db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "native_nonce");
    return this.nativeColumns;
  }
  private nativeColumns: boolean | undefined;

  /** hc cutover: rows left `indeterminate` because the core may still deliver them (`waiting_on_person`) or the reply was
   *  lost (`outcome_unknown`), oldest first. Their `ackDetail` is the pending record. Also the claims a crashed daemon left
   *  on an hc host (`crash_reconciled`, labelled `hc` by reconcileAbandonedSending), which carry no record: the text may
   *  or may not have landed, nothing can verify it, and without them here the crash left no trace in `rig health`.
   *  Empty before migration 117. */
  listHcUnsettled(limit = 200): OutboxEntry[] {
    if (!this.hasOutcomeLabelColumns) return [];
    const rows = this.db.prepare(`SELECT * FROM outbox_entries WHERE delivery_state = 'indeterminate' AND delivery_path = 'hc'
      AND ack_evidence IN (${HC_UNSETTLED_EVIDENCE_SQL}) ORDER BY ts_dispatched, rowid LIMIT ?`).all(limit) as OutboxEntryRow[];
    return rows.map((r) => this.rowToEntry(r, "mark"));
  }

  /** The rows the sweep can settle by reading (`waiting_on_person`, `outcome_unknown`), oldest first, a window of `limit` after `offset`.
   *  Not the rows nothing can settle (`crash_reconciled`, `send_gone`): they would sit at the head of a plain oldest-first list and
   *  starve every newer row. The sweep walks the window along the list pass by pass, so rows that never settle cannot hide a new one. */
  listHcSweepable(limit = 200, offset = 0): OutboxEntry[] {
    if (!this.hasOutcomeLabelColumns) return [];
    const rows = this.db.prepare(`SELECT * FROM outbox_entries WHERE delivery_state = 'indeterminate' AND delivery_path = 'hc'
      AND ack_evidence IN (${HC_SWEEPABLE_EVIDENCE_SQL}) ORDER BY ts_dispatched, rowid LIMIT ? OFFSET ?`).all(limit, offset) as OutboxEntryRow[];
    return rows.map((r) => this.rowToEntry(r, "mark"));
  }

  /**
   * The operator's close of an unsettled hc send, for a seat with no token to settle it by (a plain terminal), or any row the
   * evidence cannot settle: the person has looked at the seat (rig capture) and decided. The row leaves the unsettled list as
   * `retired`, with who, when and why recorded in the retired_* columns and its label and pending record kept as evidence.
   * It asserts nothing about delivery and never sends or queues a resend.
   *
   * Refused, with the row untouched: a row that is not an unsettled hc send (already delivered, failed, retired by another
   * verb, or another transport's), a row that names another seat than the one given, and a row not yet past the escalation
   * age (the sweep may still settle it, and the health notice has not named it yet). Closing a row twice is the same answer.
   */
  retireHcUnsettled(outboxId: string, seat: string, actor: string, reason: string, nowMs: number = Date.now()): OutboxEntry {
    // workspaces-xvp1: the policy is the domain's (decideHcRetirement); this reads the row, applies the verdict and keeps the
    // compare-and-set, whose condition is the same unsettled set, so a row settled while this ran is not retired.
    const raw = this.hasOutcomeLabelColumns ? this.getByIdRaw(outboxId) : undefined;
    const decision = decideHcRetirement(outboxId, raw && {
      outboxId: raw.outbox_id, destinationSession: raw.destination_session, deliveryState: raw.delivery_state,
      deliveryPath: raw.delivery_path ?? null, ackEvidence: raw.ack_evidence ?? null, dispatchedAtMs: parseSqliteUtcMs(raw.ts_dispatched),
    }, seat, actor, reason, nowMs);
    if (decision.kind === "refused") throw new OutboxHandlerError(decision.code, decision.message);
    if (decision.kind === "already_retired") {
      if (!raw) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found`);
      return this.rowToEntry(raw, "mark");
    }
    const changed = this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'retired', retired_at = ?, retired_by = ?, retirement_reason = ?
      WHERE outbox_id = ? AND delivery_state = 'indeterminate' AND delivery_path = 'hc' AND ack_evidence IN (${HC_UNSETTLED_EVIDENCE_SQL})`)
      .run(new Date(nowMs).toISOString(), actor, reason, outboxId).changes;
    if (changed !== 1) throw new OutboxHandlerError("not_unsettled", `outbox ${outboxId} was settled while this ran; nothing was changed.`);
    return this.getByIdOrThrow(outboxId);
  }

  /** Settles one of those rows once the evidence is in: delivered, or failed because the send is proved gone (the only
   *  state a retry may follow). Only a row still waiting moves; a second settle finds nothing. */
  settleHcUnsettled(outboxId: string, state: "delivered" | "failed", label: OutboxOutcomeLabel): boolean {
    if (!this.hasOutcomeLabelColumns) return false;
    const path = this.deliveryPathSql(state === "delivered");
    const settled = this.db.prepare(`UPDATE outbox_entries SET delivery_state = ?, delivered_at = ?, delivery_path = ${path}, ack_evidence = ?, ack_detail = ?
      WHERE outbox_id = ? AND delivery_state = 'indeterminate' AND delivery_path = 'hc' AND ack_evidence IN (${HC_SWEEPABLE_EVIDENCE_SQL})`)
      .run(state, state === "delivered" ? new Date().toISOString() : null, label.path, label.evidence, label.detail ?? null, outboxId).changes === 1;
    return settled;
  }

  /** Whether any open or unsettled delivery/message row exists for `id`. Fails closed (`true`) when the table cannot be read. */
  hasOpenMessage(id: string): boolean {
    try {
      if (!this.hasOutboxTable) return true;
      const msgClause = this.hasSeatMessageColumns ? "message_state IN ('accepted', 'attempting') OR " : "";
      const ackClause = this.hasOutcomeLabelColumns
        ? ` OR (delivery_state = 'indeterminate' AND (ack_evidence = 'native_unconfirmed' OR (delivery_path = 'hc' AND ack_evidence IN (${HC_UNSETTLED_EVIDENCE_SQL}))))`
        : "";
      const idClause = this.hasSeatMessageColumns ? "(outbox_id = ? OR message_id = ?)" : "outbox_id = ?";
      const params = this.hasSeatMessageColumns ? [id, id] : [id];
      const row = this.db.prepare(
        `SELECT 1 FROM outbox_entries WHERE ${idClause} AND (${msgClause}delivery_state IN ('pending', 'sending', 'retained')${ackClause}) LIMIT 1`,
      ).get(...params);
      return row !== undefined;
    } catch {
      return true;
    }
  }

  /** The sweep proved a waiting row's send lost. Only a row still waiting moves; it stays `indeterminate` (see `send_gone`). */
  markHcSendGone(outboxId: string): boolean {
    if (!this.hasOutcomeLabelColumns) return false;
    return this.db.prepare(`UPDATE outbox_entries SET ack_evidence = 'send_gone'
      WHERE outbox_id = ? AND delivery_state = 'indeterminate' AND delivery_path = 'hc' AND ack_evidence IN (${HC_SWEEPABLE_EVIDENCE_SQL})`)
      .run(outboxId).changes === 1;
  }

  /** Labels a row another writer has just settled (the queue's superseded wake). No-op before migration 117. */
  labelOutcome(outboxId: string, label: OutboxOutcomeLabel): void {
    const set = this.labelSet(label);
    if (!set.sql) return;
    this.db.prepare(`UPDATE outbox_entries SET ${set.sql.slice(2)} WHERE outbox_id = ?`).run(...set.values, outboxId);
  }

  markFailed(outboxId: string, label?: OutboxOutcomeLabel): OutboxEntry {
    const set = this.labelSet(label);
    const result = this.db
      .prepare(
        `UPDATE outbox_entries
           SET delivery_state = 'failed'${set.sql}${this.closedMessage()}
         WHERE outbox_id = ? AND delivery_state = 'pending'`
      )
      .run(...set.values, outboxId);
    if (result.changes === 0) {
      const entry = this.getById(outboxId);
      if (!entry) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found`);
      return entry;
    }
    return this.getByIdOrThrow(outboxId);
  }

  /**
   * W1 (transactional closure): record an AMBIGUOUS delivery outcome — the send
   * landed but its render could not be confirmed (transport res.ok && !verified).
   * Same compare-and-set shape as markFailed/markDelivered (guards on 'pending'),
   * so it is idempotent and NEVER clobbers a row that already resolved. An
   * indeterminate row is terminal-by-CAS: it is never silently promoted to
   * delivered nor demoted to failed by the drain.
   */
  markIndeterminate(outboxId: string, label?: OutboxOutcomeLabel): OutboxEntry {
    const set = this.labelSet(label);
    const result = this.db
      .prepare(
        `UPDATE outbox_entries
           SET delivery_state = 'indeterminate'${set.sql}${this.closedMessage()}
         WHERE outbox_id = ? AND delivery_state = 'pending'`
      )
      .run(...set.values, outboxId);
    if (result.changes === 0) {
      const entry = this.getById(outboxId);
      if (!entry) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found`);
      return entry;
    }
    return this.getByIdOrThrow(outboxId);
  }

  /**
   * MF3: atomically CLAIM a pending wake intent for delivery (pending→sending)
   * BEFORE the external send. Returns true iff this caller won the claim. An
   * overlapping drainer's claim finds the row no longer `pending` and returns
   * false, so exactly one caller performs the external send.
   */
  claimForDelivery(outboxId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox_entries SET delivery_state = 'sending'
          WHERE outbox_id = ? AND delivery_state = 'pending'`
      )
      .run(outboxId);
    return result.changes === 1;
  }

  /**
   * MF3: finalize a CLAIMED wake intent (sending→delivered|indeterminate|failed)
   * after its external send resolved. CAS-guarded on `sending` so it only ever
   * finalizes a row this drainer claimed. `delivered_at` is stamped only for a
   * confirmed delivery.
   */
  finalizeClaimed(custody: DeliveryCustody, outboxId: string, state: "delivered" | "indeterminate" | "failed" | "retained", label?: OutboxOutcomeLabel): OutboxEntry {
    if (!custody.ids.includes(outboxId)) throw new Error("delivery custody does not include this row");
    return this.finalizeDelivery(outboxId, state, label);
  }

  finalizeDelivery(outboxId: string, state: "delivered" | "indeterminate" | "failed" | "retained", label?: OutboxOutcomeLabel): OutboxEntry {
    const deliveredAt = state === "delivered" ? new Date().toISOString() : null;
    const set = this.labelSet(label, state === "delivered");
    const result = this.db
      .prepare(
        `UPDATE outbox_entries SET delivery_state = ?, delivered_at = ?${set.sql}
          WHERE outbox_id = ? AND delivery_state = 'sending'${this.hasOutcomeLabelColumns ? " AND ack_evidence IS NOT 'native_written'" : ""}`
      )
      .run(state, deliveredAt, ...set.values, outboxId);
    if (result.changes === 0) {
      const entry = this.getById(outboxId);
      if (!entry) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found`);
      return entry;
    }
    return this.getByIdOrThrow(outboxId);
  }

  getById(outboxId: string): OutboxEntry | null {
    const row = this.getByIdRaw(outboxId);
    if (!row) return null;
    const head = this.hasMessagePauseColumns && isRowOpenForPump(row) && parseMessagePauseReason(row.message_pause_reason) === null
      ? openHeadOf(this.db, row.destination_session)
      : null;
    return this.rowToEntry(row, "refuse", head);
  }

  lastTypedOutcome(nodeId: import("../domain/node-id.js").NodeId): { readonly detail: string | null } | null {
    if (!this.hasOutcomeLabelColumns || !this.hasTargetNodeColumns) return null;
    const row = this.db.prepare(`SELECT ack_detail AS detail FROM outbox_entries
      WHERE target_node_recorded = 1 AND target_node_id = ? AND delivery_path IN ('tmux', 'hc')
        AND delivery_state IN ('delivered', 'indeterminate')
      ORDER BY ts_dispatched DESC, rowid DESC LIMIT 1`).get(nodeId) as { detail: string | null } | undefined;
    return row ?? null;
  }

  listForSender(senderSession: string, limit = 100): OutboxEntry[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM outbox_entries WHERE sender_session = ? ORDER BY ts_dispatched DESC, rowid DESC LIMIT ?`
        )
        .all(senderSession, limit) as OutboxEntryRow[];
      const heads: Map<string, OpenHeadSnapshot | null> = new Map();
      if (this.hasMessagePauseColumns) {
        for (const r of rows) {
          if (isRowOpenForPump(r) && parseMessagePauseReason(r.message_pause_reason) === null && !heads.has(r.destination_session)) {
            heads.set(r.destination_session, openHeadOf(this.db, r.destination_session));
          }
        }
      }
      return rows.map((r) => this.rowToEntry(r, "mark", heads.get(r.destination_session) ?? null));
    })();
  }

  /**
   * W1 (transactional closure): list still-`pending` rows whose outbox_id begins
   * with `idPrefix`, oldest first. The drain uses this to recover intents a crash
   * left committed-but-undelivered. `idPrefix` is a trusted compile-time constant
   * (e.g. "wake-intent-") with no LIKE wildcards. Oldest-first + bounded `limit`
   * so a caller can page and terminate on a served short batch (never a silent cap).
   * `offset` (OF-136): a caller that leaves some pending rows in place on purpose (the drain skips damaged intents) pages past
   * them, so they cannot fill the head of every batch and starve the intents behind them.
   */
  listPending(idPrefix: string, limit = 200, offset = 0): OutboxEntry[] {
    // EXACT-CASE prefix match. SQLite `LIKE` is case-insensitive by default, so a
    // `LIKE 'wake-intent-%'` selector would also execute `WAKE-INTENT-…` variants.
    // `substr(...) = ?` uses the binary collation (case-sensitive), so exactly one
    // spelling is executable. With the route-side prefix refusal unbuilt, this
    // narrowness is the ONLY thing keeping a recorded case variant out of the
    // executable drain — widen it and variants become executable.
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_entries
          WHERE delivery_state = 'pending' AND substr(outbox_id, 1, ?) = ?${this.hasMessageStateColumn() ? " AND message_state IS NULL" : ""}
          ORDER BY ts_dispatched ASC, rowid ASC LIMIT ? OFFSET ?`
      )
      .all(idPrefix.length, idPrefix, limit, offset) as OutboxEntryRow[];
    // Seat Messaging: a row the pump owns (message_state set) has one driver; the drain never takes it too.
    // OF-117: marked, not refused: one damaged intent must not end the drain for the intents behind it (the drain skips it).
    return rows.map((r) => this.rowToEntry(r, "mark"));
  }

  /**
   * BLOCKING 1 (guard re-seal): at a process/recovery boundary, atomically
   * reconcile ABANDONED claims — rows a crashed process left in the transient
   * `sending` state — to `indeterminate` WITHOUT re-sending. A `sending` row is
   * ambiguous (the external send may or may not have landed after the claim), so
   * it records `indeterminate`, never a forever-transient claim and never a blind
   * re-send. EXACT-CASE prefix, matching the executable selector. Returns the
   * count reconciled.
   */
  reconcileAbandonedSending(idPrefix: string, path: "tmux" | "hc" = "tmux"): number {
    // The claim is labelled with the path the daemon's seats are on, so a crash on an hc host leaves a row the unsettled list
    // (and so `rig health`) sees. The label is a claim about the host, not about this row: every seat on an hc daemon is on hc.
    const set = this.labelSet({ path, evidence: "crash_reconciled" });
    const result = this.db
      .prepare(
        `UPDATE outbox_entries SET delivery_state = 'indeterminate'${set.sql}
          WHERE delivery_state = 'sending' AND substr(outbox_id, 1, ?) = ?${this.hasOutcomeLabelColumns ? " AND delivery_path IS NOT 'native'" : ""}`
      )
      .run(...set.values, idPrefix.length, idPrefix);
    return result.changes;
  }

  private getByIdRaw(outboxId: string): OutboxEntryRow | undefined {
    return this.db
      .prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?")
      .get(outboxId) as OutboxEntryRow | undefined;
  }

  private getByIdRawOrThrow(outboxId: string): OutboxEntryRow {
    const row = this.getByIdRaw(outboxId);
    if (!row) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found`);
    return row;
  }

  private getByIdOrThrow(outboxId: string): OutboxEntry {
    const entry = this.getById(outboxId);
    if (!entry) throw new OutboxHandlerError("outbox_not_found", `outbox ${outboxId} not found after write`);
    return entry;
  }

  openWakeIdsForTarget(qitemId: string, nodeId: string, excluding: string): string[] {
    // Older partial schemas cannot prove that a new occupant lacks a wake.
    if (!this.hasTargetNodeColumns) throw new Error("Cannot establish replacement wake identity without target node columns");
    return (this.db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE audit_pointer = ? AND target_node_id = ? AND target_node_recorded = 1 AND outbox_id <> ?
      AND substr(outbox_id, 1, ?) = ? AND retired_at IS NULL AND delivery_state IN ('pending', 'sending', 'retained')`)
      .all(qitemId, nodeId, excluding, WAKE_INTENT_PREFIX.length, WAKE_INTENT_PREFIX) as { id: string }[]).map((row) => row.id);
  }

  pumpedNudgesFor(qitemId: string): PumpedNudge[] {
    const rows = this.db.prepare(`SELECT message_state AS state, delivery_state AS delivery, destination_session AS seat, ts_dispatched AS at, message_closed_reason AS reason, ack_evidence AS evidence
      FROM outbox_entries WHERE audit_pointer = ? AND class = 'nudge' AND (message_pump_owned = 1 OR delivery_state = 'retained') ORDER BY rowid`)
      .all(qitemId) as (Omit<PumpedNudge, "at"> & { at: string })[];
    return rows.map((row) => ({ ...row, at: storedTimeOf(row.at) }));
  }

  isCarriedByPump(outboxId: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox_entries WHERE outbox_id = ? AND message_state IS NOT NULL").get(outboxId) !== undefined;
  }

  pendingWakePeers(destinationSession: string, idPrefix: string, correlation: string, excludePumpCarried: boolean): { carrying: string[]; unreadableTags: string[] } {
    const notPumped = excludePumpCarried ? " AND message_state IS NULL" : "";
    const carrying = (this.db.prepare(`SELECT outbox_id FROM outbox_entries
          WHERE delivery_state = 'pending' AND destination_session = ? AND substr(outbox_id, 1, ?) = ?${notPumped}
          AND json_valid(outbox_entries.tags) AND EXISTS (SELECT 1 FROM json_each(outbox_entries.tags) WHERE value = ?)
          ORDER BY outbox_id`).all(destinationSession, idPrefix.length, idPrefix, correlation) as { outbox_id: string }[]).map((r) => r.outbox_id);
    const unreadableTags = (this.db.prepare(`SELECT outbox_id FROM outbox_entries
          WHERE delivery_state = 'pending' AND destination_session = ? AND substr(outbox_id, 1, ?) = ?${notPumped}
          AND tags IS NOT NULL AND NOT json_valid(tags) AND instr(tags, '"' || ? || '"') > 0 ORDER BY outbox_id`)
      .all(destinationSession, idPrefix.length, idPrefix, correlation) as { outbox_id: string }[]).map((r) => r.outbox_id);
    return { carrying, unreadableTags };
  }

  abandonedWakeClaims(idPrefix: string): { id: string; seat: string }[] {
    return this.db.prepare(`SELECT outbox_id AS id, destination_session AS seat FROM outbox_entries
      WHERE delivery_state = 'sending' AND message_state IS NULL AND delivery_path IS NOT 'native' AND substr(outbox_id, 1, ?) = ?`)
      .all(idPrefix.length, idPrefix) as { id: string; seat: string }[];
  }

  bindGuardIfUnbound(outboxId: string, binding: object): void {
    this.db.prepare("UPDATE outbox_entries SET guard_binding=? WHERE outbox_id=? AND guard_binding IS NULL").run(JSON.stringify(binding), outboxId);
  }

  failSupersededWake(outboxId: string, tags: readonly string[]): boolean {
    return this.db.prepare("UPDATE outbox_entries SET delivery_state = 'failed', tags = ? WHERE outbox_id = ? AND delivery_state = 'pending'").run(JSON.stringify(tags), outboxId).changes > 0;
  }

  private newerWatchdogWake: Database.Statement | undefined;
  hasNewerOpenWatchdogWake(outboxId: string, auditPointer: string): boolean {
    // By rowid from the row's own place, so a seat stuck on an old row never scans the whole table.
    this.newerWatchdogWake ??= this.db.prepare(`SELECT 1 FROM outbox_entries WHERE rowid > (SELECT rowid FROM outbox_entries WHERE outbox_id = ?) AND audit_pointer = ?
    AND substr(outbox_id, 1, 15) = 'guard-watchdog-' AND message_state IN ('accepted', 'attempting', 'received') LIMIT 1`);
    return this.newerWatchdogWake.get(outboxId, auditPointer) !== undefined;
  }

  unsettledGroups(lookbackFrom: string, staleBefore: string): OutboxUnsettledGroup[] {
    // A row the pump may still carry is not "never settles": it is `pending` for as long as a busy seat keeps it (design-delivery-s4 N7).
    const known = OUTBOX_DELIVERY_STATES.map((state) => `'${state}'`).join(", ");
    const rows = this.db.prepare(`SELECT coalesce(identity_provenance, '(unattributed)') AS prov,
        CASE WHEN delivery_state IN (${known}) THEN delivery_state ELSE 'other' END AS state,
        CASE WHEN ts_dispatched >= ? THEN CASE WHEN ts_dispatched < ? THEN 'window' ELSE 'young' END ELSE 'legacy' END AS band,
        count(*) AS n, min(rowid) AS first_id, max(rowid) AS last_id, min(ts_dispatched) AS first_seen, max(ts_dispatched) AS last_seen,
        sum(CASE WHEN tags IS NOT NULL AND NOT json_valid(tags) THEN 1 ELSE 0 END) AS damaged
      FROM outbox_entries WHERE retired_at IS NULL AND message_state IS NULL
        AND NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) WHERE value = ?)
      GROUP BY prov, state, band`).all(lookbackFrom, staleBefore, OUTBOX_ORIGIN_MANUAL_RECORD_TAG) as {
        prov: string;
        state: string;
        band: string;
        n: number;
        first_id: number;
        last_id: number;
        first_seen: string;
        last_seen: string;
        damaged: number;
      }[];
    return rows.map((row) => ({
      prov: row.prov,
      state: row.state,
      band: row.band,
      n: row.n,
      firstId: row.first_id,
      lastId: row.last_id,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      damaged: row.damaged,
    }));
  }

  unreadableTagRows(): string[] {
    return (this.db.prepare("SELECT outbox_id FROM outbox_entries WHERE retired_at IS NULL AND tags IS NOT NULL AND NOT json_valid(tags) ORDER BY rowid").all() as { outbox_id: string }[]).map((r) => r.outbox_id);
  }

  /** OF-117: "refuse" (default; every read a delivery or guard decision rests on) throws UnreadableRowError for a damaged
   *  tags / guard_binding column; "mark" (listings) serves the entry with the column null and `unreadable` naming it. */
  private rowToEntry(row: OutboxEntryRow, damage: "refuse" | "mark" = "refuse", openHead: OpenHeadSnapshot | null = null): OutboxEntry {
    const columns = new RowColumnReader("outbox_entries", row.outbox_id);
    const tags = columns.strings("tags", row.tags);
    const guardBinding = row.guard_binding !== undefined ? columns.decoded("guard_binding", row.guard_binding, decodeGuardBinding) : null;
    if (damage === "refuse") columns.refuseIfDamaged();
    // OF-179 F5: an outcome label is a record, not something a decision rests on, so a value outside the vocabulary (a
    // newer daemon's, or damage) reads as null and is flagged in `unreadable`, but never refuses the row.
    const labels = new RowColumnReader("outbox_entries", row.outbox_id);
    const deliveryPath = labels.oneOf("delivery_path", OUTBOX_DELIVERY_PATHS, row.delivery_path);
    const ackEvidence = labels.oneOf("ack_evidence", OUTBOX_ACK_EVIDENCE, row.ack_evidence);
    // A typed local: literal results keep their literal types here, and no assertion is needed (an inline literal ternary widens to number inside the object).
    const validatedLane = row.lane === undefined || row.lane === null ? null : safeSqliteInteger(row.lane, "outbox_entries.lane");
    const lane: SeatMessageLane | null = validatedLane === 0 ? 0 : validatedLane === 1 ? 1 : validatedLane === 2 ? 2 : null;
    const isOpen = isRowOpenForPump(row);
    const pauseReason = isOpen ? parseMessagePauseReason(row.message_pause_reason) : null;
    const waitReason = deriveMessageWaitReason({
      id: messageId(row.outbox_id),
      isOpen,
      pauseReason,
      head: openHead,
    });
    const message = row.attempts !== undefined ? {
      messageId: row.message_id ?? row.outbox_id,
      messageClass: storedMessageClass(labels, row.class),
      lane,
      attempts: safeSqliteInteger(row.attempts, "outbox_entries.attempts"),
      occupantGeneration: row.occupant_generation ?? null,
      messageState: labels.oneOf("message_state", SEAT_MESSAGE_STATES, row.message_state),
      ...(pauseReason !== null ? { pauseReason } : {}),
      ...(waitReason !== null ? { waitReason } : {}),
    } : {};
    const unreadable = [...columns.unreadable, ...labels.unreadable];
    return {
      outboxId: row.outbox_id,
      senderSession: row.sender_session,
      destinationSession: row.destination_session,
      body: row.body,
      tags,
      urgency: row.urgency,
      tsDispatched: row.ts_dispatched,
      deliveryState: parseDeliveryState(row.delivery_state),
      deliveredAt: storedInstantOrNull(row.delivered_at),
      deliveredAtText: row.delivered_at,
      auditPointer: row.audit_pointer,
      ...(row.message_closed_reason ? { messageClosedReason: row.message_closed_reason } : {}),
      ...(row.far_binding_mode === "far_unbound" ? { farBindingMode: "far_unbound" as const } : {}),
      ...(row.far_requested_seat ? { farRequestedSeat: row.far_requested_seat } : {}),
      targetNode: row.target_node_recorded === 1 ? (row.target_node_id ? targetNode.node(mintNodeId(row.target_node_id)) : targetNode.noLocalNode()) : targetNode.unrecorded("legacy row"),
      previousOccupant: row.message_previous_occupant ?? null,
      // Only on a superseded row: every other entry reads exactly as it did before migration 142.
      ...(row.superseded_by ? { supersededBy: messageId(row.superseded_by) } : {}),
      ...(row.guard_binding !== undefined ? {
        guardBinding,
        retiredAt: storedInstantOrNull(row.retired_at),
        retiredAtText: row.retired_at ?? null,
        retiredBy: row.retired_by ?? null,
        retirementReason: row.retirement_reason ?? null,
      } : {}),
      ...(row.ack_evidence !== undefined ? { deliveryPath, ackEvidence, ackDetail: row.ack_detail ?? null } : {}),
      // workspaces-865n: a row read without the seat-message columns still says its class (absent reads as content, as NULL does).
      ...(row.attempts === undefined ? { messageClass: storedMessageClass(labels, row.class) } : {}),
      ...message,
      ...(row.native_nonce !== undefined ? { nativeNonce: row.native_nonce ?? null, nativeWrittenAt: storedInstantOrNull(row.native_written_at), nativeWrittenAtText: row.native_written_at ?? null, nativeTranscriptPath: row.native_transcript_path ?? null } : {}),
      ...(unreadable.length > 0 ? { unreadable } : {}),
    };
  }
}

interface MessageRow {
  outbox_id: string;
  sender_session: string;
  destination_session: string;
  body: string;
  ts_dispatched: string;
  message_state: string;
  lane: number | null;
  class: string | null;
  urgency: string;
  attempts: number;
  next_attempt_at: string | null;
  message_pause_reason: string | null;
  message_last_refusal: string | null;
  occupant_generation: string | null;
  target_node_id?: string | null;
  target_node_recorded?: number;
  guard_binding?: string | null;
  far_binding_mode?: string | null;
  audit_pointer: string | null;
  message_group: string | null;
  message_previous_occupant: string | null;
  message_redelivery_of: string | null;
  message_pump_owned: number | null;
  message_parts: number | null;
  message_parts_done: number | null;
}

function isRowOpenForPump(row: Pick<OutboxEntryRow, "message_state" | "delivery_state" | "message_hold_released_at">): boolean {
  if (row.message_state !== "accepted" && row.message_state !== "attempting") return false;
  return row.delivery_state === "pending"
    || (row.delivery_state === "retained" && row.message_hold_released_at !== null && row.message_hold_released_at !== undefined);
}

function openHeadOf(db: Database.Database, seat: string): OpenHeadSnapshot | null {
  const row = db.prepare(`SELECT outbox_id, message_pause_reason FROM outbox_entries WHERE destination_session = ? AND ${OPEN} ORDER BY ${DELIVERY_ORDER} LIMIT 1`)
    .get(seat) as { outbox_id: string; message_pause_reason: string | null } | undefined;
  return row ? { id: messageId(row.outbox_id), pauseReason: parseMessagePauseReason(row.message_pause_reason) } : null;
}

/** Columns with no CHECK: a value this build does not know reads as the default, the lane and class nothing special happens on. */
function laneOf(raw: number | null): SeatMessageLane {
  if (raw === null) return 2;
  const safe = safeSqliteInteger(raw, "outbox_entries.lane");
  return safe === 0 || safe === 1 ? safe : 2;
}

/** workspaces-865n, the anti-corruption step for an outbox row's class. A row written before every writer declared its class stores
 *  NULL, and the system has always meant "content" by that (classOf below, defaultLane, coalesce(class, 'content') in the pump), so
 *  NULL reads as "content". Any other value is read as stored; an unknown one stays null and marks the row unreadable. */
function storedMessageClass(labels: RowColumnReader, raw: string | null | undefined): SeatMessageClass | null {
  return raw === null || raw === undefined ? "content" : labels.oneOf("class", SEAT_MESSAGE_CLASSES, raw);
}

function classOf(raw: string | null): SeatMessageClass { return raw === "nudge" || raw === "lifecycle" ? raw : "content"; }

function urgencyOf(raw: string): SeatMessageUrgency { return raw === "urgent" ? "urgent" : "routine"; }

/** SQLite translation of domain Invariant 5 (`compareDeliveryOrder` in `domain/seat-messaging/delivery-order.ts`):
 *  lowest lane (default `DEFAULT_DELIVERY_LANE`), then attempted (`DELIVERY_PRIORITY_RANK.attempted`), then urgent
 *  (`DELIVERY_PRIORITY_RANK.urgent`), then routine (`DELIVERY_PRIORITY_RANK.routine`), then ascending `rowid`.
 *  Checked against `compareDeliveryOrder` by `test/seat-delivery-order-contract.test.ts`. */
export const DELIVERY_ORDER: string = `coalesce(lane, ${String(DEFAULT_DELIVERY_LANE)}), CASE WHEN attempts > 0 THEN ${String(DELIVERY_PRIORITY_RANK.attempted)} WHEN urgency = 'urgent' THEN ${String(DELIVERY_PRIORITY_RANK.urgent)} ELSE ${String(DELIVERY_PRIORITY_RANK.routine)} END, rowid`;

function iso(ms: number | null): string | null { return ms === null ? null : new Date(ms).toISOString(); }

function toMessage(row: MessageRow): StoredMessage {
  let guardNodeId: NodeId | null = null;
  if (row.guard_binding) {
    try {
      const binding: unknown = JSON.parse(row.guard_binding);
      if (binding !== null && typeof binding === "object" && "nodeId" in binding && typeof binding.nodeId === "string") guardNodeId = mintNodeId(binding.nodeId);
    } catch { /* Damaged legacy bindings carry no usable node identity. */ }
  }
  return {
    id: messageId(row.outbox_id), seat: row.destination_session, sender: row.sender_session, body: row.body,
    occupantGeneration: row.occupant_generation, auditPointer: row.audit_pointer, group: row.message_group, previousOccupant: row.message_previous_occupant, redeliveryOf: row.message_redelivery_of, pumpOwned: row.message_pump_owned === 1,
    targetNode: row.target_node_recorded === 1 ? (row.target_node_id ? targetNode.node(mintNodeId(row.target_node_id)) : targetNode.noLocalNode()) : targetNode.unrecorded("legacy row"),
    guardNodeId,
    ...(row.far_binding_mode === "far_unbound" ? { farBindingMode: "far_unbound" as const } : {}),
    state: row.message_state === "accepted" ? "accepted" : "attempting",
    lane: laneOf(row.lane), messageClass: classOf(row.class), urgency: urgencyOf(row.urgency),
    attempts: safeSqliteInteger(row.attempts, "outbox_entries.attempts"), nextAttemptAtMs: row.next_attempt_at === null ? null : Date.parse(row.next_attempt_at),
    pauseReason: parseMessagePauseReason(row.message_pause_reason), lastRefusal: row.message_last_refusal, acceptedAt: storedInstantOrNull(row.ts_dispatched), acceptedAtText: row.ts_dispatched,
    parts: row.message_parts === null ? null : safeSqliteInteger(row.message_parts, "outbox_entries.message_parts"),
    partsDone: row.message_parts_done === null ? 0 : safeSqliteInteger(row.message_parts_done, "outbox_entries.message_parts_done"),
  };
}

/** Rolls a group's claim back: another claim took one of its rows first. */
class LostClaim extends Error {}

/** workspaces-eb1z.1: the column evidence for each departure marker the store records (the departure census on the bead;
 *  seat-message-supersede.test.ts sets each alone). `hop_attempted` is judged by the Supersession from the attempt count. */
const DEPARTURE_EVIDENCE: Record<RecordedDeparture, string> = {
  socket_write: "message_socket_written_ms IS NOT NULL",
  gate_record: "gate_recorded_at IS NOT NULL",
  long_message_parts: "(message_parts IS NOT NULL OR coalesce(message_parts_done, 0) > 0)",
  native_inbox_write: "native_written_at IS NOT NULL",
  native_inbox_claim: "native_ack_prompt_id IS NOT NULL",
  settled: "delivered_at IS NOT NULL",
  relaunch_carry: "message_redelivery_of IS NOT NULL",
};
const RECORDED_DEPARTURES = Object.keys(DEPARTURE_EVIDENCE) as RecordedDeparture[];
/** A key's scope, earlier rows only: (sender, seat, key) exactly, accepted before the new row. */
const IN_KEY_SCOPE = "sender_session = @sender AND destination_session = @seat AND replace_key = @key AND outbox_id <> @id"
  + " AND rowid < (SELECT rowid FROM outbox_entries WHERE outbox_id = @id)";

// These columns are fixed; the eN fields beside them form a dynamic map.
type SupersessionRow = Record<string, string | number> & Partial<Record<
  "outbox_id" | "message_state" | "paused" | "attempts", string | number
>>;

export class MessageStore implements SeatMessages {
  private readonly db: Database.Database;
  /** A receipt is attributable only to a write this store observed on the first claim. Lost on restart, therefore conservative. */
  private readonly firstWrites: Map<MessageId, { readonly path: "native" | "hc"; readonly fallback?: string }> = new Map();
  private readonly outbox: OutboxHandler;
  private gateFamilyColumnPresent = false;
  constructor(db: Database.Database) {
    this.db = db;
    this.outbox = new OutboxHandler(db);
    bindSqliteConnection(this, db);
  }

  /** Commits the row before any attempt (invariant 1). Accepting an id again is the same answer, so a sender may repeat it free. A
   *  row the send path already wrote and has not settled is adopted; one it settled is refused, since accepting it would send it again. */
  accept(input: MessageAcceptInput & { freezeBody?: boolean }, target: TargetNode): AcceptedMessage {
    if (input.messageClass === "command") throw new OutboxHandlerError("command_not_pumped", "A command is confirmed by its effect and stays with its owner; the pump never carries it.");
    // workspaces-94097: BEGIN IMMEDIATE acquires the SQLite write lock before getById's SELECT so busy_timeout is
    // honored under concurrent writers (e.g., the delivery pump) instead of failing immediately with SQLITE_BUSY_SNAPSHOT.
    return this.db.transaction(() => {
      const existing = this.outbox.getById(input.id);
      const stored = existing ? storedIdentityOf(existing) : null;
      if (existing && (!stored || !isSameMessage(stored, {
        sender: input.sender, destination: { kind: "seat", seat: input.seat }, body: input.body, messageClass: input.messageClass, frozen: input.freezeBody === true,
        targetNode: { nodeId: target.kind === "node" ? target.nodeId : null, required: input.requireTargetNode === true },
        ...(input.farRequestedSeat !== undefined ? { farBinding: { requestedSeat: input.farRequestedSeat, bindingMode: input.farBindingMode ?? null } } : {}),
      }))) {
        throw new OutboxHandlerError("delivery_identity_conflict", "The message id already names different content or target identity.");
      }
      if (existing && existing.deliveryState !== "pending" && existing.deliveryState !== "retained") {
        const open = this.db.prepare(`SELECT 1 FROM outbox_entries WHERE outbox_id = ? AND ${OPEN}`).get(input.id) !== undefined;
        if (!open) throw new OutboxHandlerError("delivery_already_attempted", `Message ${input.id} is already ${existing.deliveryState}; it is not accepted again.`);
      }
      this.outbox.record({
        outboxId: input.id, daemonIdAuthority: daemonOutboxIdAuthority(input.id), senderSession: input.sender, destinationSession: input.seat, body: input.body,
        urgency: input.urgency, tags: input.tags, auditPointer: input.auditPointer, identityProvenance: input.identityProvenance,
        farBindingMode: input.farBindingMode, farRequestedSeat: input.farRequestedSeat, requireTargetNode: input.requireTargetNode,
        messageClass: input.messageClass,
      }, target);
      this.db.prepare(`UPDATE outbox_entries SET message_state = 'accepted', message_id = coalesce(message_id, outbox_id), occupant_generation = coalesce(?, occupant_generation), lane = ?, class = ?, next_attempt_at = ?
        WHERE outbox_id = ? AND message_state IS NULL`).run(input.occupantGeneration ?? null, input.lane ?? defaultLane(input.messageClass), input.messageClass, iso(input.firstAttemptAtMs ?? null), input.id);
      this.db.prepare("UPDATE outbox_entries SET message_pump_owned = 1 WHERE outbox_id = ? AND message_state IN ('accepted', 'attempting')").run(input.id);
      const supersession = input.replaceKey === undefined ? null : this.supersede(input.id, input.sender, input.seat, input.replaceKey);
      const row = this.read(input.id);
      if (!row) throw new OutboxHandlerError("outbox_not_found", `outbox ${input.id} not found after write`);
      return { ...toMessage(row), supersession };
    }).immediate();
  }

  /** workspaces-eb1z.1, the Supersession, inside accept's transaction: read the facts of every earlier open row in the key's scope, let the
   *  domain decide, close exactly the rows it names. The replace_key UPDATE runs first, unconditionally, so the transaction holds SQLite's
   *  write lock from this read to the close (an UPDATE takes it even when it matches no row): no claim can land in between. A claim that committed first leaves the row in an attempt and the decision leaves
   *  it; this committing first leaves the row closed, and the claim's compare-and-set finds it no longer open. */
  private supersede(id: MessageId, sender: string, seat: string, key: ReplaceKey): Supersession {
    const stored = this.db.prepare("SELECT replace_key AS key FROM outbox_entries WHERE outbox_id = ?").get(id) as { key: string | null };
    if (stored.key !== null && stored.key !== key) throw new OutboxHandlerError("delivery_identity_conflict", `Message ${id} was accepted with another replace key.`);
    this.db.prepare("UPDATE outbox_entries SET replace_key = ? WHERE outbox_id = ? AND replace_key IS NULL").run(key, id);
    const scope = { id, sender, seat, key };
    const evidenceColumns = RECORDED_DEPARTURES.map((marker, i) => `(${DEPARTURE_EVIDENCE[marker]}) AS e${String(i)}`).join(", ");
    const rows: SupersessionRow[] = this.db.prepare(`SELECT outbox_id, message_state, message_pause_reason IS NOT NULL AS paused, attempts, ${evidenceColumns}
      FROM outbox_entries WHERE ${IN_KEY_SCOPE} AND ${OPEN} ORDER BY rowid`).all(scope) as Record<string, string | number>[];
    const candidates: SupersessionCandidate[] = rows.map((row) => ({
      id: messageId(String(row.outbox_id)),
      state: row.message_state === "attempting" ? "attempting" : "accepted",
      paused: row.paused === 1,
      attempts: safeSqliteInteger(row.attempts, "outbox_entries.attempts"),
      evidence: RECORDED_DEPARTURES.filter((_, i) => row[`e${String(i)}`] === 1),
    }));
    const decision = decideSupersession(key, candidates);
    const atIso = new Date().toISOString();
    const reason = supersededReason(id, key);
    const close = this.db.prepare(`UPDATE outbox_entries SET message_state = 'undeliverable', message_closed_reason = @reason, message_closed_at = @at,
        next_attempt_at = NULL, message_pause_reason = NULL, delivery_state = 'failed', delivery_path = 'none', ack_evidence = 'superseded', ack_detail = NULL,
        retired_by = @sender, retired_at = @at, retirement_reason = @reason, superseded_by = @id
      WHERE outbox_id = @target`);
    for (const target of decision.superseded) { close.run({ id, sender, reason, at: atIso, target }); this.firstWrites.delete(target); }
    return decision;
  }

  /** Every seat with an open message, each once. */
  seatsWithOpenMessages(): string[] {
    return (this.db.prepare(`SELECT DISTINCT destination_session AS seat FROM outbox_entries WHERE ${OPEN}`).all() as { seat: string }[]).map((r) => r.seat);
  }

  /** The seat's next open message: the only one the pump may attempt (invariant 5). */
  headOf(seat: string): StoredMessage | null {
    const row = this.db.prepare(`SELECT * FROM outbox_entries WHERE destination_session = ? AND ${OPEN} ORDER BY ${DELIVERY_ORDER} LIMIT 1`).get(seat) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  urgentBehind(head: StoredMessage): StoredMessage | null {
    const row = this.db.prepare(`SELECT * FROM outbox_entries WHERE destination_session = ? AND coalesce(lane, 2) = ? AND urgency = 'urgent'
      AND outbox_id <> ? AND ${OPEN} ORDER BY rowid LIMIT 1`).get(head.seat, head.lane, head.id) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  /** `message` and the rows that go out with it, in staging order, which is rowid. Only rows that can be one text: still open, and for the same
   *  seat, lane, occupant and urgency. A member that left any of those goes on its own when its turn comes. */
  groupOf(message: StoredMessage): StoredMessage[] {
    if (message.group === null) return [message];
    const rows = this.db.prepare(`SELECT * FROM outbox_entries WHERE message_group = ? AND destination_session = ? AND coalesce(lane, 2) = ? AND occupant_generation IS ? AND ${OPEN} ORDER BY rowid`)
      .all(message.group, message.seat, message.lane, message.occupantGeneration) as MessageRow[];
    return rows.map(toMessage).filter((row) => row.urgency === message.urgency);
  }

  /** Write-ahead for an attempt: the count and the next time are committed before a byte leaves, so a crash mid-attempt resumes from
   *  here on the same schedule. A prior proven path becomes uncertain before another attempt can write a different way. The CAS on
   *  `attempts` means one claim per attempt. Leaves `accepted`. */
  private claimAttemptRow(message: StoredMessage, nextAttemptAtMs: number): boolean {
    const attempts = safeSqliteInteger(message.attempts, "outbox_entries.attempts");
    safeSqliteInteger(attempts + 1, "outbox_entries.attempts");
    const tracking = this.hasGateFamilyColumn() ? ", message_write_uncertain = CASE WHEN message_attempt_inflight = 1 THEN 1 ELSE message_write_uncertain END, message_attempt_inflight = 1" : "";
    return this.db.prepare(`UPDATE outbox_entries SET message_state = 'attempting', message_pump_owned = 1, attempts = attempts + 1,
        next_attempt_at = ?, message_pause_reason = NULL, native_nonce = coalesce(native_nonce, ?)${tracking}
      WHERE outbox_id = ? AND attempts = ? AND ${OPEN} AND (delivery_state IS NOT 'sending' OR message_pump_owned = 1)`)
      .run(iso(nextAttemptAtMs), randomBytes(16).toString("hex"), message.id, message.attempts).changes === 1;
  }

  private clearFirstWrite(id: MessageId): void {
    this.firstWrites.delete(id);
  }

  /** One attempt of one text: every row claims it, or none does. */
  claimAttempts(messages: readonly StoredMessage[], nextAttemptAtMs: number): PumpCustody | null {
    const claimAll = this.db.transaction(() => {
      for (const message of messages) if (!this.claimAttemptRow(message, nextAttemptAtMs)) throw new LostClaim();
    });
    try {
      claimAll.immediate();
      // The pump calls this outside another transaction. An outer rollback after a savepoint remains conservative (workspaces-vsxw).
      for (const message of messages) this.clearFirstWrite(message.id);
      return issuePumpCustody(messages.map(message => message.id));
    } catch (error) {
      if (error instanceof LostClaim) return null;
      throw error;
    }
  }

  /** The nonce every attempt of this message carries, or null before its first. A gate's record is this message's only under it. */
  nonceOf(id: MessageId): string | null {
    return (this.db.prepare("SELECT native_nonce AS nonce FROM outbox_entries WHERE outbox_id = ?").get(id) as { nonce: string | null } | undefined)?.nonce ?? null;
  }

  /** workspaces-ulss: true when `id` is a relaunch's re-delivery to `seat`, by the provenance only the carry path writes
   *  (message_redelivery_of, migration 134). Never by the id: a caller can shape its own id like a carry id. */
  isRedeliveryTo(id: MessageId, seat: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox_entries WHERE outbox_id = ? AND destination_session = ? AND message_redelivery_of IS NOT NULL").get(id, seat) !== undefined;
  }

  actorSharesRigWith(actor: string, seat: string): boolean {
    const lookup = new SqliteSessionNameLookup(this.db);
    return seatsShareRig(lookup.latest(actor)?.rigId ?? null, lookup.latest(seat)?.rigId ?? null);
  }

  /** workspaces-ulss: the open re-deliveries to `seat` (isRedeliveryTo), oldest first. */
  openRedeliveries(seat: string): MessageId[] {
    return (this.db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE destination_session = ? AND message_redelivery_of IS NOT NULL AND ${OPEN} ORDER BY rowid`)
      .all(seat) as { id: string }[]).map((row) => messageId(row.id));
  }

  senderOf(id: MessageId): string | null {
    return (this.db.prepare("SELECT sender_session AS sender FROM outbox_entries WHERE outbox_id = ?").get(id) as { sender: string } | undefined)?.sender ?? null;
  }

  /** Recorded before the write, so a crash after it still waits (M1). */
  recordSocketWrite(id: MessageId, atMs: number): void {
    safeSqliteInteger(atMs, "outbox_entries.message_socket_written_ms");
    this.db.prepare("UPDATE outbox_entries SET message_socket_written_ms = ? WHERE outbox_id = ?").run(atMs, id);
  }

  /** Preserve the first observation across retries and daemon restarts. */
  startNoSocketWait(id: MessageId, atMs: number): number {
    safeSqliteInteger(atMs, "outbox_entries.message_no_socket_since_ms");
    const row = this.db.prepare("UPDATE outbox_entries SET message_no_socket_since_ms = coalesce(message_no_socket_since_ms, ?) WHERE outbox_id = ? RETURNING message_no_socket_since_ms AS since").get(atMs, id) as { since: number } | undefined;
    if (row === undefined) throw new Error(`No outbox entry for no-socket wait: ${id}`);
    return safeSqliteInteger(row.since, "outbox_entries.message_no_socket_since_ms");
  }

  clearNoSocketWait(id: MessageId): void {
    this.db.prepare("UPDATE outbox_entries SET message_no_socket_since_ms = NULL WHERE outbox_id = ? AND message_no_socket_since_ms IS NOT NULL").run(id);
  }

  /** Committed before the paste: from here the row is `received` when all its numbered parts are. */
  markParts(id: MessageId, parts: number): void {
    safeSqliteInteger(parts, "outbox_entries.message_parts");
    this.db.prepare(`UPDATE outbox_entries SET message_parts = ?, message_parts_done = 0 WHERE outbox_id = ? AND ${OPEN}`).run(parts, id);
  }

  /** One atomic commit records the inline cut and clears its wait, before any part is pasted. */
  markInlineParts(id: MessageId, parts: number): void {
    safeSqliteInteger(parts, "outbox_entries.message_parts");
    this.db.prepare(`UPDATE outbox_entries SET message_parts = ?, message_parts_done = 0, message_no_socket_since_ms = NULL WHERE outbox_id = ? AND ${OPEN}`).run(parts, id);
  }

  partsOf(id: MessageId): number | null {
    const parts = (this.db.prepare("SELECT message_parts AS parts FROM outbox_entries WHERE outbox_id = ?").get(id) as { parts: number | null } | undefined)?.parts ?? null;
    return parts === null ? null : safeSqliteInteger(parts, "outbox_entries.message_parts");
  }

  /** A part arrived, so the next is due at once, on a backoff of its own. Compare-and-set: a restart that sees the same record changes nothing. */
  recordPartsDone(message: StoredMessage, done: number): boolean {
    safeSqliteInteger(done, "outbox_entries.message_parts_done");
    safeSqliteInteger(message.partsDone, "outbox_entries.message_parts_done");
    const advanced = this.db.prepare(`UPDATE outbox_entries SET message_parts_done = ?, attempts = 0, next_attempt_at = NULL, message_pause_reason = NULL
      WHERE outbox_id = ? AND coalesce(message_parts_done, 0) = ? AND ${OPEN}`).run(done, message.id, message.partsDone).changes === 1;
    if (advanced) this.firstWrites.delete(message.id);
    return advanced;
  }

  lastSocketWriteMs(id: MessageId): number | null {
    const at = (this.db.prepare("SELECT message_socket_written_ms AS at FROM outbox_entries WHERE outbox_id = ?").get(id) as { at: number | null } | undefined)?.at ?? null;
    return at === null ? null : safeSqliteInteger(at, "outbox_entries.message_socket_written_ms");
  }

  /** Reconcile cleared this (id, nonce), a part's id naming its message: the hook recorded it and the agent died before persisting it (M5), so the message did not
   *  arrive, whatever the row says. It opens again, keeping its id, nonce, body and place in the queue. The one way out of `received`, and
   *  only for the nonce the gate cleared. A row that is still open needs nothing: its next attempt now passes the gate. */
  reopenCleared(id: MessageId, nonce: string): boolean {
    // The exact id first: a caller's id may have a part's shape. The nonce decides which row it is.
    return this.reopenRow(id, nonce) || this.reopenRow(messageOfPart(id), nonce);
  }

  private reopenRow(id: MessageId, nonce: string): boolean {
    return this.db.prepare(`UPDATE outbox_entries SET message_state = 'attempting', delivery_state = 'pending', delivered_at = NULL, gate_recorded_at = NULL,
        gate_nonce = NULL, message_gate_version = NULL, delivery_path = NULL, ack_evidence = NULL, ack_detail = NULL, next_attempt_at = NULL, message_id = coalesce(message_id, outbox_id), message_pump_owned = 1,
        message_parts_done = CASE WHEN message_parts IS NULL THEN message_parts_done ELSE 0 END
      WHERE outbox_id = ? AND native_nonce = ? AND delivery_state = 'delivered'`).run(id, nonce).changes === 1;
  }

  /** The hop did not send, so the claim gives its attempt back: a pause spends no step of the backoff. */
  recordHopPause(id: MessageId, reason: HopPause, nextAttemptAtMs: number): void {
    const tracking = this.hasGateFamilyColumn() ? ", message_attempt_inflight = 0" : "";
    this.db.transaction(() => {
      const current = this.db.prepare(`SELECT attempts FROM outbox_entries WHERE outbox_id = ? AND ${OPEN}`).get(id) as { attempts: number } | undefined;
      if (!current) return;
      safeSqliteInteger(current.attempts, "outbox_entries.attempts");
      this.db.prepare(`UPDATE outbox_entries SET attempts = max(attempts - 1, 0), next_attempt_at = ?, message_pause_reason = ?${tracking}
        WHERE outbox_id = ? AND ${OPEN}`).run(iso(nextAttemptAtMs), reason, id);
    }).immediate();
  }

  /** The gate cannot be read, or says to wait: no attempt was claimed, so there is none to give back. */
  recordGateUnavailable(id: MessageId, nextAttemptAtMs: number, reason: "gate_unavailable" | "far_held" | "far_no_state" | "target_ambiguous" = "gate_unavailable"): void {
    this.db.prepare(`UPDATE outbox_entries SET message_state = 'attempting', next_attempt_at = max(coalesce(next_attempt_at, ''), ?), message_pause_reason = ?
      WHERE outbox_id = ? AND ${OPEN}`).run(iso(nextAttemptAtMs), reason, id);
  }

  /** A row of a group that this attempt did not carry: its claim goes back, so it owes no backoff for bytes that never left. */
  releaseClaim(id: MessageId): void {
    const tracking = this.hasGateFamilyColumn() ? ", message_attempt_inflight = 0" : "";
    this.db.transaction(() => {
      const current = this.db.prepare(`SELECT attempts FROM outbox_entries WHERE outbox_id = ? AND ${OPEN}`).get(id) as { attempts: number } | undefined;
      if (!current) return;
      safeSqliteInteger(current.attempts, "outbox_entries.attempts");
      this.db.prepare(`UPDATE outbox_entries SET attempts = max(attempts - 1, 0), next_attempt_at = NULL${tracking} WHERE outbox_id = ? AND ${OPEN}`).run(id);
    }).immediate();
  }

  seatOf(id: MessageId): string | null {
    return (this.db.prepare("SELECT destination_session AS seat FROM outbox_entries WHERE outbox_id = ?").get(id) as { seat: string } | undefined)?.seat ?? null;
  }

  /** Waiting its lane's turn: nothing is claimed and nothing is rescheduled, so it goes on the first pass after the hold lifts. */
  recordLaneHeld(id: MessageId): void {
    this.db.prepare(`UPDATE outbox_entries SET message_pause_reason = 'lane_held' WHERE outbox_id = ? AND ${OPEN}`).run(id);
  }

  recordRefusal(id: MessageId, reason: string): void {
    const tracking = this.hasGateFamilyColumn() ? ", message_write_uncertain = 1, message_attempt_inflight = 0" : "";
    this.db.prepare(`UPDATE outbox_entries SET message_last_refusal = ?${tracking} WHERE outbox_id = ? AND ${OPEN}`).run(reason, id);
  }

  recordUnknown(id: MessageId, deadlineMs: number): void {
    const tracking = this.hasGateFamilyColumn() ? ", message_write_uncertain = 1, message_attempt_inflight = 0" : "";
    this.db.prepare(`UPDATE outbox_entries SET message_last_refusal = 'delivery_outcome_unknown:bounded', next_attempt_at = ?${tracking} WHERE outbox_id = ? AND ${OPEN}`).run(iso(deadlineMs), id);
  }

  expireUnknown(id: MessageId, nowMs: number, detail: string): boolean {
    return this.db.transaction(() => {
      const due = this.db.prepare(`SELECT delivery_state AS state FROM outbox_entries WHERE outbox_id = ? AND ${OPEN}
        AND message_last_refusal = 'delivery_outcome_unknown:bounded' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?`).get(id, iso(nowMs)) as { state: string } | undefined;
      if (!due) return false;
      // A released retained row is pump-owned and open; markIndeterminate's CAS accepts pending rows.
      if (due.state === "retained") this.db.prepare("UPDATE outbox_entries SET delivery_state = 'pending' WHERE outbox_id = ? AND delivery_state = 'retained' AND message_hold_released_at IS NOT NULL").run(id);
      const row = this.outbox.markIndeterminate(id, { path: "hc", evidence: "send_timeout", detail });
      return row.deliveryState === "indeterminate" && row.ackDetail === detail;
    }).immediate();
  }

  /** A complete write is attributable only to a row's first claim, observed before it is claimed. */
  recordSent(id: MessageId, delivery?: { readonly path: "native" | "hc"; readonly fallback?: string }, firstClaim = false, pauseReason?: HopPause | null): void {
    const tracking = this.hasGateFamilyColumn() ? ", message_attempt_inflight = 0" : "";
    const pauseClause = pauseReason !== undefined ? ", message_pause_reason = ?" : "";
    const params = pauseReason !== undefined ? [pauseReason, id] : [id];
    if (!delivery) {
      this.db.prepare(`UPDATE outbox_entries SET message_last_refusal = NULL${pauseClause}${tracking} WHERE outbox_id = ? AND ${OPEN}`).run(...params);
      return;
    }
    const written = this.db.prepare(`UPDATE outbox_entries SET message_last_refusal = NULL${pauseClause}${tracking} WHERE outbox_id = ? AND ${OPEN}`).run(...params);
    if (written.changes === 1 && firstClaim) this.firstWrites.set(id, delivery);
    else this.firstWrites.delete(id);
  }

  markPathUncertain(id: MessageId): void {
    this.firstWrites.delete(id);
    if (this.hasGateFamilyColumn()) this.db.prepare(`UPDATE outbox_entries SET message_write_uncertain = 1 WHERE outbox_id = ? AND ${OPEN}`).run(id);
  }

  get isOpen(): boolean { return this.db.open; }

  recordGateFamily(id: MessageId, family: "hook" | "pi"): void {
    if (!this.hasGateFamilyColumn()) return;
    this.db.prepare("UPDATE outbox_entries SET message_gate_family = coalesce(message_gate_family, ?) WHERE outbox_id = ? AND " + OPEN).run(family, id);
  }

  private hasGateFamilyColumn(): boolean {
    if (!this.gateFamilyColumnPresent) {
      const columns = this.db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[];
      this.gateFamilyColumnPresent = columns.some((column) => column.name === "message_gate_family");
    }
    return this.gateFamilyColumnPresent;
  }

  retiredReceiptQuery(id: MessageId): import("../domain/seat-messaging/retired-target-receipts.js").RetiredTargetReceiptQuery | null {
    const family = this.hasGateFamilyColumn() ? "message_gate_family" : "NULL";
    const uncertainty = this.hasGateFamilyColumn() ? "(message_write_uncertain = 1 OR message_attempt_inflight = 1)" : "1";
    const row = this.db.prepare(`SELECT destination_session AS seat, native_nonce AS nonce, ${family} AS family, attempts,
      message_last_refusal AS refusal, ${uncertainty} AS uncertain, ts_dispatched AS admitted, message_parts AS parts FROM outbox_entries WHERE outbox_id = ?`).get(id) as
      { seat: string; nonce: string | null; family: string | null; attempts: number; refusal: string | null; uncertain: number; admitted: string; parts: number | null } | undefined;
    if (!row) return null;
    const attempts = safeSqliteInteger(row.attempts, "outbox_entries.attempts");
    if (row.parts !== null) safeSqliteInteger(row.parts, "outbox_entries.message_parts");
    return { id, seat: row.seat, nonce: row.nonce, gateFamily: row.family === "hook" || row.family === "pi" ? row.family : null,
      attempted: attempts > 0 || row.uncertain === 1, writeUncertain: row.uncertain === 1 || row.refusal?.startsWith("delivery_outcome_unknown") === true,
      admittedAt: storedInstantOrNull(row.admitted), multipart: row.parts !== null };
  }

  recordUnverifiable(id: MessageId, reason: string, at: Instant): boolean {
    this.firstWrites.delete(id);
    return this.db.prepare(`UPDATE outbox_entries SET message_state = 'unverifiable', message_closed_reason = ?, message_closed_at = ?,
      next_attempt_at = NULL, message_pause_reason = NULL, delivery_state = 'indeterminate', delivery_path = NULL,
      ack_evidence = 'retired_unverifiable', ack_detail = NULL WHERE outbox_id = ? AND ${OPEN}`).run(reason, at, id).changes === 1;
  }

  /** The only way to `received` (invariant 3). A row that is no longer open is left as it is. */
  recordReceived(record: GateRecord, gateVersion: number): boolean {
    // A long message is received only when every numbered part is (the pump reads them all), so its count is its total here: the counter alone
    // moves when the pump sees a part arrive and the next is due, and read short at `received` (OF-203).
    const write = this.firstWrites.get(record.id);
    safeSqliteInteger(gateVersion, "outbox_entries.message_gate_version");
    const received = this.db.transaction(() => {
      const current = this.db.prepare(`SELECT attempts, message_parts, message_parts_done FROM outbox_entries WHERE outbox_id = ? AND ${OPEN}`).get(record.id) as
        { attempts: number; message_parts: number | null; message_parts_done: number | null } | undefined;
      if (!current) return false;
      safeSqliteInteger(current.attempts, "outbox_entries.attempts");
      if (current.message_parts !== null) safeSqliteInteger(current.message_parts, "outbox_entries.message_parts");
      if (current.message_parts_done !== null) safeSqliteInteger(current.message_parts_done, "outbox_entries.message_parts_done");
      return this.db.prepare(`UPDATE outbox_entries SET message_state = 'received', gate_recorded_at = ?, message_gate_version = ?, gate_nonce = ?,
        message_parts_done = coalesce(message_parts, message_parts_done),
        next_attempt_at = NULL, message_pause_reason = NULL, delivery_state = 'delivered', delivered_at = ?,
        ack_detail = CASE WHEN ack_evidence IS NULL AND attempts = 1 AND delivery_path IS NULL THEN ? ELSE NULL END,
        delivery_path = CASE WHEN ack_evidence IS NULL AND attempts = 1 AND delivery_path IS NULL THEN ? ELSE NULL END, ack_evidence = ?
      WHERE outbox_id = ? AND ${OPEN}`).run(record.recordedAtText, gateVersion, record.nonce, record.recordedAtText, write?.fallback ?? null, write?.path ?? null, record.evidence ?? "gate_seen", record.id).changes === 1;
    }).immediate();
    if (received) this.firstWrites.delete(record.id);
    return received;
  }

  /** Terminal. `returnQitem` is the sender's queue item, when one could be made. */
  recordUndeliverable(id: MessageId, reason: string, returnQitem: string | null, atIso: Instant, evidence: "seat_gone" | "target_replaced" | "far_unbound" = "seat_gone"): boolean {
    this.firstWrites.delete(id);
    return this.db.prepare(`UPDATE outbox_entries SET message_state = 'undeliverable', message_closed_reason = ?, message_closed_at = ?, next_attempt_at = NULL,
        message_pause_reason = NULL, delivery_state = 'failed', delivery_path = NULL, ack_evidence = ?, ack_detail = ?
      WHERE outbox_id = ? AND ${OPEN}`).run(reason, atIso, evidence, returnQitem, id).changes === 1;
  }

  /** S4: ends a row nobody should still deliver (an unwound handover, a superseded reminder, an operator's cancel), with no notice to the
   *  sender. A record that arrives later changes nothing. `actor` is whoever asked for it by hand; it is written to the same columns a
   *  hand-retired row uses (`retired_by`, `retired_at`, `retirement_reason`), so no schema moves. The daemon's own cancels pass none. */
  cancel(id: MessageId, reason: string, atIso: Instant, actor: string | null = null): boolean {
    this.firstWrites.delete(id);
    return this.db.prepare(`UPDATE outbox_entries SET message_state = 'undeliverable', message_closed_reason = ?, message_closed_at = ?, next_attempt_at = NULL,
        message_pause_reason = NULL, delivery_state = 'failed', delivery_path = 'none', ack_evidence = 'superseded', ack_detail = NULL,
        retired_by = coalesce(?, retired_by), retired_at = coalesce(?, retired_at), retirement_reason = coalesce(?, retirement_reason)
      WHERE outbox_id = ? AND ${OPEN}`).run(reason, atIso, actor, actor === null ? null : atIso, actor === null ? null : reason, id).changes === 1;
  }

  /** Where a message stands now. A retired held row is not open and never arrived, so it reads `undeliverable`. */
  outcomeOf(id: MessageId): MessageOutcome {
    const row = this.db.prepare("SELECT message_state AS state, delivery_state AS delivery FROM outbox_entries WHERE outbox_id = ?").get(id) as { state: string | null; delivery: string } | undefined;
    if (row?.state == null) return "unknown";
    if (row.state === "received") return "received";
    if (row.state === "unverifiable") return "unverifiable";
    if (row.state === "undeliverable" || row.delivery === "retired") return "undeliverable";
    return "open";
  }

  /** Jim's rule: only lifecycle text stays with its occupant. Other text bound to one (a watchdog's fire) goes on to the new occupant,
   *  labelled as sent to the previous one. */
  rebindToNewOccupant(id: MessageId, previousOccupant: string): boolean {
    return this.db.prepare(`UPDATE outbox_entries SET occupant_generation = NULL, message_previous_occupant = ? WHERE outbox_id = ? AND ${OPEN}`).run(previousOccupant, id).changes === 1;
  }

  /** Decision 1: the same id and body, now for the successor. Attempt history stays with the message. */
  moveToSuccessor(id: MessageId, successor: string, target: TargetNode): boolean {
    this.firstWrites.delete(id);
    return this.db.prepare(`UPDATE outbox_entries SET destination_session = ?, target_node_id = ?, target_node_recorded = ?, next_attempt_at = NULL, message_pause_reason = NULL
      WHERE outbox_id = ? AND ${OPEN}`).run(successor, target.kind === "node" ? target.nodeId : null, target.kind === "unrecorded" ? 0 : 1, id).changes === 1;
  }

  /**
   * workspaces-o9o.7: a fresh launch stopped the seat's occupant, and what that occupant took from `sinceIso` on, or may have taken, now goes to the
   * fresh one. Called once the old session is gone and before the new one starts, so no record can follow. Content and nudges only: lifecycle text
   * stays with the occupant it was for (Jim's rule), and the pump never carries a command.
   *
   * - A row the old occupant RECEIVED at or after `sinceIso` stays received, a true record of what that session took. A new row carries it: same
   *   sender, the body under a label that names it a re-delivery, with the original id and its gate time (duplicates are by design: the old
   *   session may have acted on it). Its id is the original's plus `.relaunch-<tag>`, so a repeat of this hand-over is the same row, and the
   *   original's id prefix (which names its obligation check) stays. Bound to no occupant, so the pump adds no second label.
   * - A row still OPEN that has been attempted gets a new nonce: a record the dying session wrote on disk is of the old (id, nonce), so it no
   *   longer reads as arrival, and the next attempt goes to the fresh occupant. Its id and body never change (invariant 2).
   */
  handOverFromRetiringOccupant(seat: string, sinceIso: Instant, retiringTag: string, target: TargetNode): RetiringOccupantHandOver {
    return this.db.transaction(() => {
      const taken = this.readReceivedForSeat(seat);
      const attempted = this.db.prepare(
        `SELECT outbox_id AS id, class AS messageClass FROM outbox_entries WHERE destination_session = ? AND ${OPEN} AND native_nonce IS NOT NULL ORDER BY rowid`,
      ).all(seat) as RetiringAttemptedCandidate[];
      const plan = planRetiringOccupantHandOver({
        seat,
        sinceIso,
        retiringTag,
        taken,
        attempted,
        carryExists: (id) => this.outbox.getById(id) !== null,
      });
      const carried: RetiringOccupantHandOver["carried"][number][] = [];
      for (const carry of plan.carries) {
        this.accept(carry.accept, target);
        // workspaces-ulss: the one writer of message_redelivery_of (migration 134): what this row re-delivers, daemon-owned.
        this.db.prepare("UPDATE outbox_entries SET occupant_generation = NULL, message_redelivery_of = ? WHERE outbox_id = ?").run(carry.originalId, carry.accept.id);
        carried.push({ id: carry.accept.id, original: carry.originalId, gateRecordedAt: carry.gateRecordedAt });
      }
      const reissue = this.db.prepare(`UPDATE outbox_entries SET native_nonce = ?, message_socket_written_ms = NULL, next_attempt_at = NULL, message_pause_reason = NULL,
          message_parts_done = CASE WHEN message_parts IS NULL THEN message_parts_done ELSE 0 END WHERE outbox_id = ? AND ${OPEN}`);
      for (const id of plan.reissueIds) reissue.run(randomBytes(16).toString("hex"), id);
      return { carried, reissued: [...plan.reissueIds] };
    }).immediate();
  }

  /** workspaces-ulss: how many messages a hand-over from `sinceIso` would carry, without carrying them. SELECT only. */
  countTakenSince(seat: string, sinceIso: Instant): number {
    return filterTakenSince(this.readReceivedForSeat(seat), sinceIso).length;
  }

  /** Raw received rows with gate timestamps for a seat; class/cutoff filtering lives in retiring-occupant-handover.ts. */
  private readReceivedForSeat(seat: string): RetiringTakenCandidate[] {
    return this.db.prepare(`SELECT outbox_id AS id, sender_session AS sender, body, gate_recorded_at AS gateAt, class AS messageClass, audit_pointer AS auditPointer FROM outbox_entries
        WHERE destination_session = ? AND message_state = 'received' AND gate_recorded_at IS NOT NULL ORDER BY rowid`)
      .all(seat) as RetiringTakenCandidate[];
  }

  /** What a seat with no pump was delivered from `sinceIso` on: nothing here can carry it, so the launch names it. Content and nudges, SELECT only. */
  deliveredSinceUnpumped(seat: string, sinceIso: Instant): MessageId[] {
    const sinceMs = Date.parse(sinceIso);
    return (this.db.prepare(`SELECT outbox_id AS id, coalesce(gate_recorded_at, delivered_at) AS at, class AS messageClass FROM outbox_entries
        WHERE destination_session = ? AND delivery_state = 'delivered' ORDER BY rowid`)
      .all(seat) as { id: string; at: string | null; messageClass: string | null }[])
      .filter((row) => isHandOverEligibleClass(row.messageClass) && row.at !== null && Date.parse(row.at) >= sinceMs)
      .map((row) => messageId(row.id));
  }

  /** Held rows still the guard's, oldest first. A binding that is not JSON reads as null: the seat is on the row. A command is not a
   *  message, so it stays with its owner. */
  listHeld(): { id: MessageId; seat: string; binding: HeldBinding | null }[] {
    const rows = this.db.prepare(`SELECT outbox_id AS id, destination_session AS seat, CASE WHEN json_valid(guard_binding) THEN guard_binding END AS binding FROM outbox_entries
      WHERE delivery_state = 'retained' AND message_hold_released_at IS NULL AND class IS NOT 'command' ORDER BY rowid`)
      .all() as { id: string; seat: string; binding: string | null }[];
    return rows.map((r) => ({ id: messageId(r.id), seat: r.seat, binding: r.binding === null ? null : JSON.parse(r.binding) as HeldBinding }));
  }

  /** Decision 4: a held message rejoins its seat's queue when the guard lifts. It keeps its rowid, so it stays ahead of anything
   *  newer, and stays `retained` until received (see the class note). `previousOccupant`: the seat changed hands, so it goes labelled. */
  adoptHeld(id: MessageId, atIso: Instant, previousOccupant: string | null): boolean {
    return this.db.prepare(`UPDATE outbox_entries SET message_state = coalesce(message_state, 'accepted'), message_id = coalesce(message_id, outbox_id), message_hold_released_at = ?, message_previous_occupant = ?, message_pump_owned = 1
      WHERE outbox_id = ? AND delivery_state = 'retained' AND message_hold_released_at IS NULL`).run(atIso, previousOccupant, id).changes === 1;
  }

  /** Rows a drain claimed or still holds move to the pump, whole and together. A nudge in the content lane, unless the row says otherwise.
   *  More than one row is a wake group, named after its first: it goes out as one text. One row is no group, whatever an earlier run left. */
  adoptClaimed(ids: readonly MessageId[]): void {
    const group = ids.length > 1 ? (ids[0] ?? null) : null;
    const adopt = this.db.prepare(`UPDATE outbox_entries SET delivery_state = 'pending', message_state = 'accepted', message_id = coalesce(message_id, outbox_id),
        class = coalesce(class, 'nudge'), lane = coalesce(lane, ?), message_pump_owned = 1, message_group = ?
      WHERE outbox_id = ? AND delivery_state IN ('pending', 'sending') AND message_state IS NULL`);
    this.db.transaction(() => { for (const id of ids) adopt.run(MESSAGE_LANES.content, group, id); })();
  }

  /** The seat's open messages: how many, and when the oldest was accepted (by time, not by lane). One query; SELECT only. */
  openFor(seat: string): { open: number; oldestAcceptedAt: Instant | null; oldestAcceptedAtText: string } | null {
    const row = this.db.prepare(`SELECT count(*) OVER () AS open, ts_dispatched AS oldest FROM outbox_entries WHERE destination_session = ? AND ${OPEN}
      ORDER BY stored_instant_ms(ts_dispatched) ASC NULLS FIRST, outbox_id ASC LIMIT 1`).get(seat) as { open: number; oldest: string } | undefined;
    return row ? { open: row.open, oldestAcceptedAt: storedInstantOrNull(row.oldest), oldestAcceptedAtText: row.oldest } : null;
  }

  /** One line per seat with an open message: how many, and the oldest. SELECT only. */
  openBySeat(): OpenSeatSummary[] {
    const rows = this.db.prepare(`SELECT seat, open, oldest, far_unbound_count FROM (
      SELECT destination_session AS seat, count(*) OVER (PARTITION BY destination_session) AS open, ts_dispatched AS oldest,
        sum(CASE WHEN far_binding_mode = 'far_unbound' THEN 1 ELSE 0 END) OVER (PARTITION BY destination_session) AS far_unbound_count,
        min(rowid) OVER (PARTITION BY destination_session) AS first_row,
        row_number() OVER (PARTITION BY destination_session ORDER BY stored_instant_ms(ts_dispatched) ASC NULLS FIRST, outbox_id ASC) AS rn
      FROM outbox_entries WHERE ${OPEN}
    ) WHERE rn = 1 ORDER BY first_row`).all() as { seat: string; open: number; oldest: string; far_unbound_count: number }[];
    return rows.flatMap((r) => {
      const head = this.headOf(r.seat);
      if (!head) return [];
      // The wait is the oldest open message's, not the head's: an urgent message at the head (workspaces-mn5k) is newer than the routine
      // ones behind it, and their age must not reset when it arrives.
      return [{ seat: r.seat, open: r.open, farUnboundCount: r.far_unbound_count, headId: head.id, headAcceptedAt: head.acceptedAt, headAcceptedAtText: head.acceptedAtText, oldestAcceptedAt: storedInstantOrNull(r.oldest), oldestAcceptedAtText: r.oldest, attempts: head.attempts,
        pauseReason: head.pauseReason, lastRefusal: head.lastRefusal, state: head.state,
        ...(head.farBindingMode ? { farBindingMode: head.farBindingMode } : {}) }];
    });
  }

  sendersWaiting(seat: string): string[] {
    const rows = this.db.prepare(`SELECT sender_session AS sender FROM outbox_entries WHERE destination_session = ? AND ${OPEN} AND sender_session IS NOT NULL
      GROUP BY sender_session ORDER BY min(rowid)`).all(seat) as { sender: string }[];
    return rows.map((row) => row.sender);
  }

  openMessageIds(seat: string): MessageId[] {
    const rows = this.db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE destination_session = ? AND ${OPEN}
      ORDER BY stored_instant_ms(ts_dispatched) ASC NULLS FIRST, rowid ASC`).all(seat) as { id: string }[];
    return rows.map((row) => messageId(row.id));
  }

  /** How many messages reached each end since `sinceIso`. SELECT only. */
  endedSince(sinceIso: Instant): { received: number; returned: number } {
    const received = this.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE message_state = 'received' AND gate_recorded_at >= ?").get(sinceIso) as { n: number };
    const returned = this.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE message_state = 'undeliverable' AND ack_evidence IN ('seat_gone', 'target_replaced', 'far_unbound') AND ack_detail IS NOT NULL AND message_closed_at >= ?").get(sinceIso) as { n: number };
    return { received: received.n, returned: returned.n };
  }

  unboundRemoteClosedSince(sinceIso: Instant): number {
    return (this.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE message_state = 'undeliverable' AND ack_evidence = 'far_unbound' AND message_closed_at >= ?")
      .get(sinceIso) as { n: number }).n;
  }

  /** Messages that ended with nobody told, oldest first: their seat is gone, and no queue can reach their sender. Their text stays on the row. SELECT only. */
  unreturnedSince(sinceIso: Instant): { id: string; seat: string; reason: string | null }[] {
    return this.db.prepare(`SELECT outbox_id AS id, destination_session AS seat, message_closed_reason AS reason FROM outbox_entries
      WHERE message_state = 'undeliverable' AND ack_evidence IN ('seat_gone', 'target_replaced', 'far_unbound') AND ack_detail IS NULL AND message_closed_at >= ? ORDER BY message_closed_at, rowid`)
      .all(sinceIso) as { id: string; seat: string; reason: string | null }[];
  }

  private read(id: string): MessageRow | undefined {
    return this.db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as MessageRow | undefined;
  }
}
