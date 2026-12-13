// Operator resume-token assignment (OPR.0.4.0.22 / workspaces-43k2.32 F207, F216).
// Owns the domain rules for setting a seat's durable resume token on operator attestation:
//   - non-empty trimmed attestation reason;
//   - per-runtime token validation with strict credential redaction;
//   - cross-seat holder check and explicit boolean override (`allowHeldByOtherSeat === true`);
//   - atomic commit of the token write together with its mandatory FR-5 `session.resume_token_set`
//     audit event through the `OperatorResumeTokenStore` port (both or neither);
//   - subscriber notification only after the transaction commits.

import type { EventBus } from "./event-bus.js";
import type { ResumeTokenRefusal, ResumeTokenWrite } from "./resume-token-policy.js";
import { validateResumeToken, type ResumeType } from "./resume-token-validation.js";
import type { ResumeContext, ResumeProvenance } from "./session-records.js";
import { describeResumeTokenRefusal } from "./session-registry.js";
import type { PersistedEvent, RigEvent } from "./rig-event-types.js";

export type OperatorResumeTokenSetEvent = Extract<RigEvent, { type: "session.resume_token_set" }> & {
  source: "operator_set";
  newProvenance: "operator";
  reason: string;
};

/**
 * Operations executed inside a single atomic transaction by `OperatorResumeTokenStore.runAtomic`.
 * The token write and the mandatory FR-5 audit event share one commit boundary: if appending
 * the audit event fails, the token write rolls back so neither persists.
 */
export interface OperatorResumeTokenTransaction {
  findResumeContextByName(sessionName: string): ResumeContext | null;
  resumeTokenHoldersElsewhere(sessionId: string, resumeType: ResumeType, token: string): string[];
  writeResumeToken(
    sessionId: string,
    resumeType: ResumeType,
    token: string,
    provenance: "operator",
    options: { allowHeldByOtherSeat: boolean },
  ): ResumeTokenWrite;
  appendAuditEvent(event: OperatorResumeTokenSetEvent): PersistedEvent;
}

/** Outbound transactional port for operator resume-token writes. */
export interface OperatorResumeTokenStore {
  runAtomic<T>(fn: (tx: OperatorResumeTokenTransaction) => T): T;
}

/** Post-commit event fan-out port (called strictly after `runAtomic` succeeds). */
export type OperatorResumeTokenEventNotifier = Pick<EventBus, "notifySubscribers">;

export interface SetOperatorResumeTokenInput {
  sessionName: string;
  token: unknown;
  reason: unknown;
  allowHeldByOtherSeat: unknown;
}

export type OperatorResumeTokenSetRefusal =
  | { ok: false; error: "missing_reason"; message: string }
  | { ok: false; error: "session_not_found"; message: string }
  | { ok: false; error: "invalid_token"; message: string }
  | { ok: false; error: "resume_token_held_elsewhere"; holders: string[]; message: string }
  | { ok: false; error: "resume_token_holders_unreadable"; message: string }
  | {
      ok: false;
      error: "resume_token_not_set";
      reason: Exclude<ResumeTokenRefusal["reason"], "held_by_other_seat" | "holders_unreadable">;
      message: string;
    };

export interface OperatorResumeTokenSetAccepted {
  ok: true;
  sessionName: string;
  resumeType: ResumeType;
  provenance: "operator";
  previousProvenance: string | null;
  reason: string;
  redacted: true;
}

export type SetOperatorResumeTokenResult =
  | OperatorResumeTokenSetAccepted
  | OperatorResumeTokenSetRefusal;

/** The one domain refusal answer for a token held by another seat in an unarchived rig. */
export function heldElsewhereRefusal(holders: string[]): Extract<OperatorResumeTokenSetRefusal, { error: "resume_token_held_elsewhere" }> {
  return {
    ok: false,
    error: "resume_token_held_elsewhere",
    holders,
    message: `Resume token not set: another seat already holds it (${holders.join(", ")}), in a rig that is not archived. Two seats`
      + " resuming one conversation would both write to it. To give it to this seat anyway, run again with"
      + " --allow-held-by-other-seat; your --reason is recorded with the override.",
  };
}

const HOLDERS_UNREADABLE_REFUSAL: Extract<OperatorResumeTokenSetRefusal, { error: "resume_token_holders_unreadable" }> = {
  ok: false,
  error: "resume_token_holders_unreadable",
  message: "Resume token not set: could not check whether another seat holds it.",
};

function toRecordedProvenance(raw: string | null): ResumeProvenance | null {
  if (raw === "hook" || raw === "scrape" || raw === "operator" || raw === "adoption") {
    return raw;
  }
  return null;
}

type AtomicOutcome =
  | { result: OperatorResumeTokenSetAccepted; persistedEvent: PersistedEvent }
  | { result: OperatorResumeTokenSetRefusal; persistedEvent: null };

export class OperatorResumeTokenService {
  private readonly store: OperatorResumeTokenStore;
  private readonly eventNotifier: OperatorResumeTokenEventNotifier;

  constructor(store: OperatorResumeTokenStore, eventNotifier: OperatorResumeTokenEventNotifier) {
    this.store = store;
    this.eventNotifier = eventNotifier;
  }

  setResumeToken(input: SetOperatorResumeTokenInput): SetOperatorResumeTokenResult {
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason) {
      return {
        ok: false,
        error: "missing_reason",
        message: "set-resume-token requires --reason (operator attestation).",
      };
    }

    const outcome: AtomicOutcome = this.store.runAtomic((tx): AtomicOutcome => {
      const ctx = tx.findResumeContextByName(input.sessionName);
      if (!ctx) {
        return {
          result: {
            ok: false,
            error: "session_not_found",
            message: `Session '${input.sessionName}' not found.`,
          },
          persistedEvent: null,
        };
      }

      // FR-2: validate per runtime; reject malformed. The error is redacted (never echoes the token).
      const validation = validateResumeToken(ctx.runtime, input.token);
      if (!validation.ok) {
        return {
          result: {
            ok: false,
            error: "invalid_token",
            message: validation.error,
          },
          persistedEvent: null,
        };
      }

      // workspaces-dnec: a token another seat holds (in a non-archived rig) is refused unless the
      // operator explicitly passes `allowHeldByOtherSeat === true`. An unreadable holder check refuses.
      let heldBy: string[];
      try {
        heldBy = tx.resumeTokenHoldersElsewhere(ctx.sessionId, validation.resumeType, validation.token);
      } catch {
        return { result: HOLDERS_UNREADABLE_REFUSAL, persistedEvent: null };
      }

      const override = input.allowHeldByOtherSeat === true && heldBy.length > 0;
      if (heldBy.length > 0 && !override) {
        return { result: heldElsewhereRefusal(heldBy), persistedEvent: null };
      }

      // FR-1: operator/attested provenance outranks hook/adoption/scrape.
      const write = tx.writeResumeToken(
        ctx.sessionId,
        validation.resumeType,
        validation.token,
        "operator",
        { allowHeldByOtherSeat: override },
      );
      if (!write.written) {
        if (write.reason === "held_by_other_seat") {
          return { result: heldElsewhereRefusal(write.heldBy), persistedEvent: null };
        }
        if (write.reason === "holders_unreadable") {
          return { result: HOLDERS_UNREADABLE_REFUSAL, persistedEvent: null };
        }
        return {
          result: {
            ok: false,
            error: "resume_token_not_set",
            reason: write.reason,
            message: `Resume token not set: ${describeResumeTokenRefusal(write)}.`,
          },
          persistedEvent: null,
        };
      }

      // FR-5: mandatory append-only audit event — committed in the SAME transaction, NO raw token.
      const persistedEvent = tx.appendAuditEvent({
        type: "session.resume_token_set",
        rigId: ctx.rigId,
        nodeId: ctx.nodeId,
        sessionName: input.sessionName,
        sessionId: ctx.sessionId,
        resumeType: validation.resumeType,
        previousProvenance: toRecordedProvenance(ctx.currentProvenance),
        newProvenance: "operator",
        source: "operator_set",
        reason,
        ...(override ? { heldByOtherSeatOverride: true as const, heldBy } : {}),
        redacted: true,
      });

      return {
        result: {
          ok: true,
          sessionName: input.sessionName,
          resumeType: validation.resumeType,
          provenance: "operator",
          previousProvenance: ctx.currentProvenance ?? null,
          reason,
          redacted: true,
        },
        persistedEvent,
      };
    });

    if (outcome.persistedEvent !== null) {
      this.eventNotifier.notifySubscribers(outcome.persistedEvent);
    }
    return outcome.result;
  }
}
