import type { PodRigInstantiator, AddMemberOutcome } from "../rigspec-instantiator.js";
import type { SessionReconciler, ReconcileSessionOutcome } from "../session-reconciler.js";
import { type LogicalId, qualifyLogicalId } from "../logical-id.js";
import { type RigId, rigId as mintRigId } from "../rig-id.js";
import { admitSeat, noAdmissionWired, type SeatAdmission } from "../seat-tasks/seat-admission.js";

/**
 * Topology-mutation converge spine (OPR.0.3.3.24, AC-6 scaffold).
 *
 * The reconciler model is: diff(declaredSpec, liveTopology) -> Op[]; converge(op)
 * applies each supported op. This release IMPLEMENTS one op — `add_member` —
 * built on the extracted create-node + launch-binding primitives. The Op union
 * is COMPLETE-shaped (all reshape kinds typed) and the differ CLASSIFIES the
 * full set, but the identity-migrating kinds (remove/move/fork/change_runtime)
 * are CLASSIFIED-deferred to the 0.4.0 identity theme: they migrate or clone an
 * existing seat's identity (logical-id re-key + continuity_state migration +
 * queue re-route), which add_member deliberately does not.
 *
 * This is a SCAFFOLD, not a reconciler build: there is no `rig apply` loop here
 * (that is a design sketch this release). converge() never silently skips an
 * unsupported op — it reports it honestly as "detected, not yet supported".
 */

/** The complete topology-mutation op-kind set. */
export type TopologyOp =
  | { kind: "add_member"; pod: string; member: Record<string, unknown>; edges?: Array<{ from: string; to: string; kind: string }> | undefined;
      /** The rig's culture file (relative to rigRoot, or absolute), delivered to the added seat like a launch would. */
      cultureFile?: string;
      /** workspaces-gy8r: the task the seat is added for, as the caller sent it (checked by the admission gate, never here). */
      task?: unknown }
  // OPR.0.3.4.3 — adopt a live hand-resumed canonical session back into its
  // persisted node WITHOUT launch/kill/input (the no-launch reconcile path).
  // An imperative REPAIR op: not derivable from a declarative membership diff
  // (the node already exists; only the live-binding projection is stale), so
  // diffTopology does not classify it — convergeOp applies it directly.
  | { kind: "reconcile_session"; sessionName: string; rigId?: RigId | undefined; logicalId?: LogicalId | undefined }
  | { kind: "remove_member"; logicalId: LogicalId }
  | { kind: "move_member"; logicalId: LogicalId; toPod: string }
  | { kind: "fork_member"; logicalId: LogicalId; toMember: string }
  | { kind: "change_runtime"; logicalId: LogicalId; runtime: string };

export type TopologyOpKind = TopologyOp["kind"];

/** The op-kinds converge() implements this release. The rest are classified-deferred. */
export const SUPPORTED_OP_KINDS: readonly TopologyOpKind[] = ["add_member", "reconcile_session"];

export function isSupportedOpKind(kind: TopologyOpKind): boolean {
  return SUPPORTED_OP_KINDS.includes(kind);
}

/** Honest message for a classified-but-unsupported op-kind (never silently skipped). */
export const DEFERRED_OP_REASON = "detected, not yet supported in this release";

export type ConvergeResult =
  | { kind: "add_member"; supported: true; outcome: AddMemberOutcome }
  | { kind: "reconcile_session"; supported: true; outcome: ReconcileSessionOutcome }
  | { kind: TopologyOpKind; detected: true; supported: false; reason: string };

/** A member as DECLARED in the desired spec (one pod-scoped member fragment). */
export interface DeclaredMember {
  pod: string;
  id: string;
  runtime: string;
  fragment: Record<string, unknown>;
}

/** A member as it exists LIVE in the rig today. */
export interface LiveMember {
  logicalId: LogicalId;
  runtime: string;
}

/**
 * Classify the difference between the declared members and the live topology
 * into the complete op-kind set. Scaffold semantics:
 *   - declared but not live              -> add_member        (IMPLEMENTED)
 *   - live but not declared              -> remove_member     (classified-deferred)
 *   - present in both, runtime differs   -> change_runtime    (classified-deferred)
 *
 * move_member and fork_member are part of the Op union (complete-shaped) but are
 * NOT auto-derivable from a flat declarative membership diff: a move is
 * indistinguishable from remove+add without stable-identity tracking, and a fork
 * is imperative-only (no declarative trigger). Detecting them needs the 0.4.0
 * identity model (durable state keyed on the stable node-id). convergeOp still
 * classifies them honestly when handed one directly.
 */
export function diffTopology(declared: DeclaredMember[], live: LiveMember[]): TopologyOp[] {
  const ops: TopologyOp[] = [];
  const liveById = new Map(live.map((m) => [m.logicalId, m]));
  const declaredIds = new Set(declared.map((m) => qualifyLogicalId(m.pod, m.id)));

  for (const m of declared) {
    const qualifiedId = qualifyLogicalId(m.pod, m.id);
    const liveMatch = liveById.get(qualifiedId);
    if (!liveMatch) {
      ops.push({ kind: "add_member", pod: m.pod, member: m.fragment });
    } else if (liveMatch.runtime !== m.runtime) {
      ops.push({ kind: "change_runtime", logicalId: qualifiedId, runtime: m.runtime });
    }
  }

  for (const m of live) {
    if (!declaredIds.has(m.logicalId)) {
      ops.push({ kind: "remove_member", logicalId: m.logicalId });
    }
  }

  return ops;
}

/** The domain services the converge boundary composes per op kind (OPR.0.3.4.3:
 *  the spine grew a second implemented op, so convergeOp takes a deps object —
 *  add_member runs on the instantiator, reconcile_session on the claim service's
 *  no-input reconcile binding). */
export interface ConvergeDeps {
  instantiator: PodRigInstantiator;
  /** Required for reconcile_session ops; add_member-only callers may omit it. */
  sessionReconciler?: SessionReconciler;
  /** workspaces-gy8r: the add_member gate. Absent refuses every add_member (fail closed), never skips the gate. */
  seatAdmission?: SeatAdmission;
}

/**
 * Apply a single topology op. `add_member` runs the extracted create-node +
 * launch-binding seam via PodRigInstantiator.addMemberToPod; `reconcile_session`
 * runs SessionReconciler.reconcileSession — the NO-LAUNCH, NO-INPUT adopt of a live
 * hand-resumed session into its persisted node (never reaches NodeLauncher.
 * launchNode or any pane-input primitive). Every other kind is reported honestly
 * as detected-but-unsupported (NEVER silently skipped). The agent-ergonomics
 * (json + honest 3-part errors) the CLI and MCP expose live ON this converge
 * boundary, so future verbs inherit human/agent parity.
 */
export async function convergeOp(
  deps: ConvergeDeps,
  rigId: string,
  op: TopologyOp,
  rigRoot: string,
  opts?: { cwdOverride?: string },
): Promise<ConvergeResult> {
  switch (op.kind) {
    case "add_member": {
      const admission = deps.seatAdmission;
      const outcome = await deps.instantiator.addMemberToPod(mintRigId(rigId), op.pod, op.member, rigRoot, {
        cwdOverride: opts?.cwdOverride,
        edges: op.edges,
        ...(op.cultureFile !== undefined ? { cultureFile: op.cultureFile } : {}),
        admit: async (seat) => (admission ? admitSeat(seat, op.task, admission) : noAdmissionWired(seat)),
      });
      return { kind: "add_member", supported: true, outcome };
    }
    case "reconcile_session": {
      if (!deps.sessionReconciler) {
        return {
          kind: "reconcile_session",
          supported: true,
          outcome: { ok: false, code: "reconcile_error", message: "Claim service unavailable; cannot reconcile." },
        };
      }
      const outcome = await deps.sessionReconciler.reconcileSession({
        sessionName: op.sessionName,
        rigId: op.rigId,
        logicalId: op.logicalId,
      });
      return { kind: "reconcile_session", supported: true, outcome };
    }
    case "remove_member":
    case "move_member":
    case "fork_member":
    case "change_runtime":
      return { kind: op.kind, detected: true, supported: false, reason: DEFERRED_OP_REASON };
    default: {
      const _exhaustive: never = op;
      throw new Error(`Unknown topology op kind: ${(_exhaustive as TopologyOp).kind}`);
    }
  }
}
