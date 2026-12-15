// Certified callback substitution (workspaces-q0ygw.1.2, workspaces-q0ygw.3.1): the immutable record that a step ran without an LLM turn
// or seat wake before it. A certificate proves the structural omission of one reasoning boundary (in_seat_turn, daemon_workflow_step, or
// seat_wakeup) with the step's literal resolved arguments; it never states a token or dollar saving for the call that did not happen
// (RFC 3.4, 7). Jev's selector reports no token count, so a Jev-chosen step's certificate says "unmeasured" rather than a number (CoS Q6).
import type { Instant } from "../time-values.js";
import { resolveRigAction } from "./edg-guards.js";
import { canonicalHash } from "./edg-hash.js";
import type { BypassedBoundary, EdgStep, GraphId, ResolvedRigAction, StepId, StepReceipt } from "./edg-types.js";

export interface SubstitutionCertificate {
  readonly certId: string;
  readonly graphId: GraphId;
  readonly graphHash: string;
  readonly stepId: StepId;
  readonly attempt: number;
  /** sha256 of each dependency's receipt, in the step's depends_on order. */
  readonly predReceiptHashes: readonly string[];
  /** sha256 of the step's literal action: argv/cwd/envAllowlist (exec) or resolved rig_action (rig_action). */
  readonly exactArgsHash: string;
  readonly receiptHash: string;
  readonly bypassedBoundary: BypassedBoundary;
  readonly selectorKind: "deterministic" | "jev";
  /** 0 for a deterministic choice; "unmeasured" for Jev (it reports no count). */
  readonly selectorTokens: number | "unmeasured";
  readonly createdAt: Instant;
}

export type CertificateAction =
  | { readonly argv: readonly string[]; readonly cwd: string | null; readonly envAllowlist: readonly string[] | null }
  | { readonly kind: "rig_action"; readonly action: ResolvedRigAction };

/** The literal action a certificate binds: preserves exact Phase 1 exec hash shape and binds resolved concrete rig_action args. */
export function actionOf(step: EdgStep, resolvedAction?: ResolvedRigAction): CertificateAction {
  if (step.kind === "exec") {
    return { argv: step.argv, cwd: step.cwd ?? null, envAllowlist: step.envAllowlist ?? null };
  }
  if (resolvedAction !== undefined) {
    return { kind: "rig_action", action: resolvedAction };
  }
  const literalOnly = resolveRigAction(step.action, () => undefined);
  if (!literalOnly.ok) {
    throw new Error(`EDG: certificateFor requires resolvedAction for rig_action step "${step.id}" referencing $successor_of:${literalOnly.missingStep}`);
  }
  return { kind: "rig_action", action: literalOnly.action };
}

export function certificateFor(input: {
  readonly graphId: GraphId;
  readonly graphHash: string;
  readonly step: EdgStep;
  /** Required when step is a rig_action containing $successor_of:<node_id>; binds concrete resolved qitemId. */
  readonly resolvedAction?: ResolvedRigAction;
  readonly attempt: number;
  readonly receipt: StepReceipt;
  readonly predecessorReceipts: readonly StepReceipt[];
  /** Defaults to "in_seat_turn" for Phase 1 backwards compatibility. */
  readonly bypassedBoundary?: BypassedBoundary;
  readonly selectorKind: "deterministic" | "jev";
  readonly createdAt: Instant;
}): SubstitutionCertificate {
  const bypassedBoundary: BypassedBoundary = input.bypassedBoundary ?? "in_seat_turn";
  const body = {
    graphId: input.graphId, graphHash: input.graphHash, stepId: input.step.id, attempt: input.attempt,
    predReceiptHashes: input.predecessorReceipts.map((r) => canonicalHash(r)),
    exactArgsHash: canonicalHash(actionOf(input.step, input.resolvedAction)),
    receiptHash: canonicalHash(input.receipt),
    bypassedBoundary,
    selectorKind: input.selectorKind,
    selectorTokens: input.selectorKind === "jev" ? "unmeasured" as const : 0,
    createdAt: input.createdAt,
  };
  return { certId: canonicalHash(body), ...body };
}
