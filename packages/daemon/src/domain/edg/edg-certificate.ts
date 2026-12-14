// Certified callback substitution (workspaces-q0ygw.1.2, EDG U2): the immutable record that a step ran without an LLM turn before it. A
// certificate proves the structural omission of one in-seat reasoning boundary with the step's literal arguments; it never states a
// token or dollar saving for the call that did not happen (RFC 3.4, 7). Jev's selector reports no token count, so a Jev-chosen step's
// certificate says "unmeasured" rather than a number (CoS ruling Q6).
import type { Instant } from "../time-values.js";
import { canonicalHash } from "./edg-hash.js";
import type { ExecStep, GraphId, StepId, StepReceipt } from "./edg-types.js";

export interface SubstitutionCertificate {
  readonly certId: string;
  readonly graphId: GraphId;
  readonly graphHash: string;
  readonly stepId: StepId;
  readonly attempt: number;
  /** sha256 of each dependency's receipt, in the step's depends_on order. */
  readonly predReceiptHashes: readonly string[];
  /** sha256 of the step's literal action: argv, cwd, env allowlist. */
  readonly exactArgsHash: string;
  readonly receiptHash: string;
  readonly bypassedBoundary: "in_seat_turn";
  readonly selectorKind: "deterministic" | "jev";
  /** 0 for a deterministic choice; "unmeasured" for Jev (it reports no count). */
  readonly selectorTokens: number | "unmeasured";
  readonly createdAt: Instant;
}

/** The literal action a certificate binds: exactly what the executor was asked to run. */
export function actionOf(step: ExecStep): { readonly argv: readonly string[]; readonly cwd: string | null; readonly envAllowlist: readonly string[] | null } {
  return { argv: step.argv, cwd: step.cwd ?? null, envAllowlist: step.envAllowlist ?? null };
}

export function certificateFor(input: {
  readonly graphId: GraphId;
  readonly graphHash: string;
  readonly step: ExecStep;
  readonly attempt: number;
  readonly receipt: StepReceipt;
  readonly predecessorReceipts: readonly StepReceipt[];
  readonly selectorKind: "deterministic" | "jev";
  readonly createdAt: Instant;
}): SubstitutionCertificate {
  const body = {
    graphId: input.graphId, graphHash: input.graphHash, stepId: input.step.id, attempt: input.attempt,
    predReceiptHashes: input.predecessorReceipts.map((r) => canonicalHash(r)),
    exactArgsHash: canonicalHash(actionOf(input.step)),
    receiptHash: canonicalHash(input.receipt),
    bypassedBoundary: "in_seat_turn" as const,
    selectorKind: input.selectorKind,
    selectorTokens: input.selectorKind === "jev" ? "unmeasured" as const : 0,
    createdAt: input.createdAt,
  };
  return { certId: canonicalHash(body), ...body };
}
