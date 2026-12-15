// workspaces-0t3no: seat-gate custody value objects and reconciliation policy (bounded context: seat-messaging).
// Pure domain module: zero node:* or adapter imports, because both the daemon and pane-hosted runners load it.

/** A validated non-negative safe integer byte offset into a seat's session file at intent admission. */
export type SessionFileOffset = number & { readonly __sessionFileOffset: unique symbol };

/** Byte offset 0 (start of an empty or not-yet-created session file). */
export const ZERO_SESSION_FILE_OFFSET: SessionFileOffset = 0 as SessionFileOffset;

/** Parses a raw persisted or measured byte offset into a validated SessionFileOffset, or null when malformed.
 *  Rejects every non-number, NaN, Infinity, negative value, non-integer float, and unsafe integer. */
export function parseSessionFileOffset(raw: unknown): SessionFileOffset | null {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) return null;
  return (raw === 0 ? 0 : raw) as SessionFileOffset;
}

/** Validated custody target for settling an open seat-gate intent against its session file. */
export type GateSessionTarget =
  | { readonly kind: "none" }
  | { readonly kind: "file"; readonly path: string; readonly offset: SessionFileOffset }
  | { readonly kind: "malformed"; readonly reason: "malformed_session_offset" | "malformed_session_file" };

/** Translates persisted intent session coordinates into a validated custody target.
 *  - `sessionFile === null`: no session file existed at admission (`none`).
 *  - `typeof sessionFile === "string"` with a valid `SessionFileOffset`: readable target (`file`).
 *  - non-null `sessionFile` with malformed offset, or non-string/non-null `sessionFile`: `malformed` (fails closed). */
export function parseGateSessionTarget(sessionFile: unknown, sessionOffset: unknown): GateSessionTarget {
  if (sessionFile === null) return { kind: "none" };
  if (typeof sessionFile !== "string") return { kind: "malformed", reason: "malformed_session_file" };
  const offset = parseSessionFileOffset(sessionOffset);
  if (offset === null) return { kind: "malformed", reason: "malformed_session_offset" };
  return { kind: "file", path: sessionFile, offset };
}

/** The custody fields of an open seat-gate intent needed to reconcile it after a restart. */
export interface OpenGateIntentCustody {
  readonly textSha: string;
  readonly sessionTarget: GateSessionTarget;
}

/** Outbound port: reads user-message text hashes from a session file past a validated byte offset.
 *  Returns `[]` when the file does not exist yet, or `null` when it cannot be read. */
export type SessionReceiptReader = (sessionFile: string, offset: SessionFileOffset) => readonly string[] | null;

/** Outbound ports through which reconciliation reads session receipts and settles open intents. */
export interface GateIntentCustodyPorts<T extends OpenGateIntentCustody> {
  readonly readSessionShas: SessionReceiptReader;
  readonly markSeen: (intent: T, via: "session_file") => void;
  readonly clearIntent: (intent: T, via: "restart_not_in_session") => void;
}

/** Pre-read custody plan for one open intent: clear when no session file existed, leave unsettled without reading
 *  when persisted coordinates are malformed, or read past the validated byte offset. */
export type GateIntentCustodyPlan =
  | { readonly kind: "clear"; readonly via: "restart_not_in_session" }
  | { readonly kind: "unsettled"; readonly reason: "malformed_session_offset" | "malformed_session_file" }
  | { readonly kind: "read"; readonly sessionFile: string; readonly sessionOffset: SessionFileOffset };

export function planGateIntentCustody(target: GateSessionTarget): GateIntentCustodyPlan {
  if (target.kind === "none") return { kind: "clear", via: "restart_not_in_session" };
  if (target.kind === "malformed") return { kind: "unsettled", reason: target.reason };
  return { kind: "read", sessionFile: target.path, sessionOffset: target.offset };
}

/** Reconciles open intents oldest-first against their session files.
 *  - No session file: cleared without reading.
 *  - Malformed session file or offset: left unsettled (in flight), neither read nor cleared.
 *  - Valid session file + offset: read past the validated offset; unreadable (`null`) stays unsettled;
 *    matching hashes settle oldest-first (`seen`), absent hashes clear (`cleared`).
 *  Returns the number of intents left unsettled. */
export function reconcileGateIntents<T extends OpenGateIntentCustody>(
  intents: readonly T[],
  ports: GateIntentCustodyPorts<T>,
): number {
  let unsettled = 0;
  const consumed: Map<string, number> = new Map();
  for (const intent of intents) {
    const plan = planGateIntentCustody(intent.sessionTarget);
    if (plan.kind === "clear") {
      ports.clearIntent(intent, plan.via);
      continue;
    }
    if (plan.kind === "unsettled") {
      unsettled += 1;
      continue;
    }
    const shas = ports.readSessionShas(plan.sessionFile, plan.sessionOffset);
    if (shas === null) {
      unsettled += 1;
      continue;
    }
    const key = `${plan.sessionFile}\0${String(plan.sessionOffset)}\0${intent.textSha}`;
    const prior = shas.filter((sha) => sha === intent.textSha).length - (consumed.get(key) ?? 0);
    if (prior > 0) {
      consumed.set(key, (consumed.get(key) ?? 0) + 1);
      ports.markSeen(intent, "session_file");
    } else {
      ports.clearIntent(intent, "restart_not_in_session");
    }
  }
  return unsettled;
}
