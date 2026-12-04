import { committedHandoverRole } from "../domain/seat-handover-persistence.js";
import type Database from "better-sqlite3";
import { describeResumeTokenRefusal, resumeTokenNotRecorded } from "../domain/session-registry.js";
import { SqliteAppliedLaunchObservations } from "./sqlite-applied-launch-observations.js";
import { handoverResultOf, type HandoverCommitInput, type HandoverPersistenceDependencies, type SeatHandoverTransitions } from "../domain/seat-handover-persistence.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { writeSeatBinding } from "./sqlite-seat-binding.js";
import { SqlitePersonaLaunchWriter } from "./sqlite-persona-launch-writer.js";

export class SqliteSeatHandoverTransitions implements SeatHandoverTransitions {
  private readonly appliedLaunchObservations: SqliteAppliedLaunchObservations;
  constructor(private readonly db: Database.Database, private readonly deps: HandoverPersistenceDependencies) {
    this.appliedLaunchObservations = new SqliteAppliedLaunchObservations(db);
  }
  commitHandover(input: HandoverCommitInput) {
    const tx = this.db.transaction(() => {
      const previousSessionIdsSuperseded = this.deps.sessionRecords.supersedeLiveSessions(input.node.id);

      // The binding the core decided (decideHandoverCommit): on hc the terminal the successor's record names, on tmux its pane.
      writeSeatBinding(this.db, input.node.id, input.decision.binding);
      // (e/Class-B): capture the RETIRING occupant's generation BEFORE registerClaimedSession mints the
      // successor's tenure below — after that mint the node's "current" generation IS the successor's
      // (the name is reused), so this is the only point the retiree's generation is resolvable.
      const retiringGeneration =
        this.deps.sessionRecords.currentGenerationOfSessionName(input.previousSessionName) ?? undefined;
      // atom-B: a seat handover mints a HANDOVER-kind occupant generation (not the default 'adopt'), with the origin the core decided.
      const newSession = this.deps.sessionRecords.registerClaimedSession(input.node.id, input.discovered.tmuxSession, {
        kind: "handover",
        reservedGeneration: input.occupantGeneration,
        origin: input.decision.origin,
      });
      try {
        const writer = new SqlitePersonaLaunchWriter(this.db);
        const nonce = writer.beginOccupant(input.node.id, newSession.id);
        const generation = this.deps.sessionRecords.currentTenureOf(input.node.id)?.generationUuid;
        const delivered = committedHandoverRole(input.reportedSource.mode, input.occupantGeneration, generation, input.roleEvidence);
        if (delivered && generation) {
          const evidence = this.deps.personaDeliveryEvidence?.fromDelivered(delivered);
          if (evidence) writer.recordDelivered(input.node.id, nonce, { ...evidence, occupantGeneration: generation });
        }
      } catch (error) { console.error(`[openrig] persona launch identity unavailable: ${error instanceof Error ? error.message : String(error)}`); }
      // workspaces-o9o.123: the mode the successor's conversation was launched in (a fork: the forked conversation's).
      if (input.codeMode !== undefined) this.deps.sessionRecords.recordCodeMode(newSession.id, input.codeMode);
      // W3: registerClaimedSession mints the successor generation. Only now may
      // the exact adapter-returned launch effect be attached to that tenure.
      // The store is best-effort, so observation persistence can never make an
      // otherwise successful handover fail.
      if (input.appliedLaunch) {
        const successorGeneration = this.deps.sessionRecords.currentTenureOf(input.node.id)?.generationUuid;
        if (successorGeneration) {
          this.appliedLaunchObservations.recordGeneration(successorGeneration, input.appliedLaunch);
        }
      }
      // B2 (launched/fresh): persist the launch-scraped resume token atomically with the claim, provenance "scrape" (mirrors
      // StartupOrchestrator's launch-token capture). The core validated it; a malformed token was dropped there. Never logged.
      // workspaces-dnec (verify-qa2 F4): a token the registry refuses (another live seat holds it) leaves the successor without one,
      // so the handover is recorded 'partial', and the result says why (seats named, never the token).
      let successorTokenRefusal: string | null = null;
      if (input.decision.successorToken) {
        const token = input.decision.successorToken;
        const write = this.deps.sessionRecords.writeResumeToken(newSession.id, token.resumeType, token.token, "scrape");
        if (resumeTokenNotRecorded(write)) successorTokenRefusal = describeResumeTokenRefusal(write);
      }
      this.deps.discoveryRepo.markClaimed(input.discovered.id, input.node.id);
      // KI-14: the continuity label must describe THIS launch. A NULL here let node-inventory derive
      // the seat's continuity from restore_outcome — a stamp from a restore days earlier — so the
      // 2026-08-22 wave's seats reported fresh/fresh-primed while their panes ran resumed contexts.
      // fresh mode is now verified-blank at launch (successor_pane_not_blank guards it), so 'fresh'
      // is earned; a discovered successor's continuity is genuinely unknown and stays NULL.
      // OPR.0.5.5.5: the core decided the executed source's own continuity vocabulary (decideHandoverCommit).
      this.db.prepare(`
        UPDATE nodes SET
          occupant_lifecycle = 'active',
          continuity_outcome = ?,
          handover_result = ?,
          previous_occupant = ?,
          handover_at = ?
        WHERE id = ?
      `).run(input.decision.continuityOutcome, handoverResultOf(successorTokenRefusal), input.previousSessionName, input.handoverAt, input.node.id);
      // workspaces-sl1: the id the successor's hook reported while it launched (its exact generation, held by the registry, never
      // written to the retiree's row) lands on the successor's row now, through the registry's one decision; after the continuity
      // above, so a fork never takes an id another row holds.
      this.deps.launchGenerations.applyHeld(input.node.id, newSession.id, input.occupantGeneration);

      // Ghost-stage (e) re-key seam — the rebind is done; now invalidate the RETIRING occupant's
      // seat-name-keyed stores so the successor never inherits a ghost (drained compaction stage, frozen
      // telemetry sample, delayed lifecycle message to the retired generation). The ghost-stage slice
      // owns the per-store impls behind OccupantInvalidator; this seat owns this single call. Under the
      // cutover the successor reuses the seat name, so retiring === successor here — Class-A is safe by
      // TIMING (runs before the successor writes) and Class-B is gen-scoped via retiringGeneration (the
      // retiree's generation, captured above pre-mint). Optional dep: absent → skipped, never blocks.
      this.deps.occupantInvalidator?.invalidateRetiringOccupant({
        retiringSessionName: input.previousSessionName,
        successorSessionName: input.discovered.tmuxSession,
        retiringGeneration,
      });

      const event = appendEventInTransaction(this.db, {
        type: "seat.handover_completed",
        rigId: input.rigId,
        nodeId: input.node.id,
        logicalId: input.logicalId,
        previousOccupant: input.previousSessionName,
        currentOccupant: input.discovered.tmuxSession,
        source: input.reportedSource.raw,
        reason: input.reason,
        operator: input.operator,
        ...(input.sourceOutcome ? { sourceOutcome: input.sourceOutcome } : {}),
      });
      return { newSessionId: newSession.id, previousSessionIdsSuperseded, event, successorTokenRefusal };
    });
    return tx();
  }
}
