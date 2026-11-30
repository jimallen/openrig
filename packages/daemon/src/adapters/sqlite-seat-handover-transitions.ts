import type Database from "better-sqlite3";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { describeResumeTokenRefusal, resumeTokenNotRecorded } from "../domain/session-registry.js";
import { AppliedLaunchObservationStore } from "../domain/applied-launch-observation-store.js";
import type { HandoverCommitInput, HandoverPersistenceDependencies, SeatHandoverTransitions } from "../domain/seat-handover-persistence.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { writeSeatBinding } from "./sqlite-seat-binding.js";

export class SqliteSeatHandoverTransitions implements SeatHandoverTransitions {
  private readonly appliedLaunchObservations: AppliedLaunchObservationStore;
  constructor(private readonly db: Database.Database, private readonly deps: HandoverPersistenceDependencies) {
    this.appliedLaunchObservations = new AppliedLaunchObservationStore(db);
  }
  commitHandover(input: HandoverCommitInput) {
    const tx = this.db.transaction(() => {
      const previousSessionIdsSuperseded = this.deps.sessionRecords.supersedeLiveSessions(input.node.id);

      // The discovery record's pane is what the successor launch observed: on hc that is the address of the terminal the
      // respawn minted (the record's `tmuxPane` field holds it), and the binding follows it, as a binding follows the seat's
      // label. A record with no pane has no terminal to bind: refused inside the transaction, nothing is written.
      if (this.deps.host.hostKind() === "hc") {
        if (!input.discovered.tmuxPane) throw new Error(`The successor record for "${input.discovered.tmuxSession}" names no terminal, so the seat's binding cannot follow it.`);
        writeSeatBinding(this.db, input.node.id, { attachmentType: "hc", tmuxSession: input.discovered.tmuxSession, terminalAddress: input.discovered.tmuxPane });
      } else {
        writeSeatBinding(this.db, input.node.id, {
          attachmentType: "tmux",
          tmuxSession: input.discovered.tmuxSession,
          tmuxWindow: input.discovered.tmuxWindow,
          tmuxPane: input.discovered.tmuxPane,
        });
      }
      // (e/Class-B): capture the RETIRING occupant's generation BEFORE registerClaimedSession mints the
      // successor's tenure below — after that mint the node's "current" generation IS the successor's
      // (the name is reused), so this is the only point the retiree's generation is resolvable.
      const retiringGeneration =
        this.deps.sessionRecords.currentGenerationOfSessionName(input.previousSessionName) ?? undefined;
      // atom-B: a seat handover mints a HANDOVER-kind occupant generation (not the default 'adopt').
      // OF-155 review: a successor OpenRig launched (fresh, fork, rebuild: respawned into the seat's pane) is OpenRig's,
      // so it is recorded 'launched'; only a discovered successor, a session the person started, is 'claimed'.
      const newSession = this.deps.sessionRecords.registerClaimedSession(input.node.id, input.discovered.tmuxSession, {
        kind: "handover",
        reservedGeneration: input.occupantGeneration,
        origin: input.reportedSource.mode === "discovered" ? "claimed" : "launched",
      });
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
      // B2 (launched/fresh): persist the launch-scraped resume token atomically
      // with the claim, provenance "scrape" (mirrors StartupOrchestrator's
      // launch-token capture). Validity-guarded; a malformed token is dropped,
      // never a bad write. The token is never logged.
      // workspaces-dnec (verify-qa2 F4): a token the registry refuses (another live seat holds it) leaves the successor without one,
      // so the handover is recorded 'partial', and the result says why (seats named, never the token).
      let successorTokenRefusal: string | null = null;
      if (input.launchToken) {
        const validated = validateResumeToken(input.node.runtime, input.launchToken.token);
        if (validated.ok) {
          const write = this.deps.sessionRecords.writeResumeToken(newSession.id, validated.resumeType, validated.token, "scrape");
          if (resumeTokenNotRecorded(write)) successorTokenRefusal = describeResumeTokenRefusal(write);
        }
      }
      this.deps.discoveryRepo.markClaimed(input.discovered.id, input.node.id);
      // KI-14: the continuity label must describe THIS launch. A NULL here let node-inventory derive
      // the seat's continuity from restore_outcome — a stamp from a restore days earlier — so the
      // 2026-08-22 wave's seats reported fresh/fresh-primed while their panes ran resumed contexts.
      // fresh mode is now verified-blank at launch (successor_pane_not_blank guards it), so 'fresh'
      // is earned; a discovered successor's continuity is genuinely unknown and stays NULL.
      // OPR.0.5.5.5 — the executed source records its own continuity vocabulary
      // (the startup-orchestrator set): fresh->fresh, fork->forked,
      // rebuild->rebuilt; discovered stays null (continuity unknown to us).
      const continuityOutcome = input.reportedSource.mode === "fresh" ? "fresh"
        : input.reportedSource.mode === "fork" ? "forked"
        : input.reportedSource.mode === "rebuild" ? "rebuilt"
        : null;
      this.db.prepare(`
        UPDATE nodes SET
          occupant_lifecycle = 'active',
          continuity_outcome = ?,
          handover_result = ?,
          previous_occupant = ?,
          handover_at = ?
        WHERE id = ?
      `).run(continuityOutcome, successorTokenRefusal ? "partial" : "complete", input.previousSessionName, input.handoverAt, input.node.id);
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
