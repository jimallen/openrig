// Slice 09 — daemon-persisted typed primitive (SQLite-backed).
//
// Follows the workspace-primitive precedent: structured table,
// JSON column for the 10-field record (validator owns integrity at
// write time). NO parallel/forked store (HG-5).
//
// The store exposes:
//   - setBinding(scope, qualifier, mode, record)  → upserts a row
//                                                    (mode is binding-level
//                                                    Component-2 identity;
//                                                    record is the frozen
//                                                    10-field Component-3
//                                                    settings)
//   - getBinding(scope, qualifier)                → reads one row
//   - listBindings()                              → all rows (for show)
//   - resolveEffective(readContext)               → most-specific binding
//   - deleteBinding(scope, qualifier)             → unset
//
// Update authority is operator-only: setBinding hard-codes
// `set_by = 'operator'`. The HTTP route + CLI are the only authoring
// surfaces; agent code paths read but never write. (HG-4)
//
// HG-SAFE preserved here: this store NEVER writes to permission
// allowlists / runtime configs / auth / tmux / lifecycle. It writes
// to ONE table (operator_context_mode_bindings) and reads JSON. A
// future contributor cannot widen permission authority via this
// service because the surface area is the bindings table only.

import {
  type EffectiveOperatorContextMode,
  type OperatorContextMode,
  type OperatorContextModeBinding,
  type NewOperatorContextModeBinding,
  type OperatorContextModeRecord,
  type OperatorContextReadContext,
  type OperatorContextScope,
  SCOPE_SPECIFICITY,
  missionModeQualifier,
} from "./rig-mode-types.js";
import { validateModeName, validateRecord } from "./rig-mode-validator.js";
import { instantOf, type Instant } from "../time-values.js";

export function bindingId(scope: OperatorContextScope, qualifier: string | null): string {
  return `${scope}:${qualifier ?? "host"}`;
}

export interface SetBindingResult {
  ok: true;
  binding: NewOperatorContextModeBinding;
}

export interface SetBindingError {
  ok: false;
  errors: string[];
}

/**
 * What the rig-mode store asks of its persistence (a port, in the domain's words): one binding per id, upserted, read, listed and deleted.
 * The id is `<scope>:<qualifier or host>` (bindingId). A binding a stored record cannot be read back from is refused by name
 * (UnreadableRowError), never read as absent: a missing binding reads as `unknown_posture`, and a mode's authority rides on its record.
 * HG-SAFE: this port reaches ONE table of bindings; it has no way to reach permissions, runtime config, auth, tmux or lifecycle.
 */
export interface RigModeBindingStore {
  /** Insert or replace the binding with this id; set_by is always 'operator'. */
  upsert(binding: { id: string; scope: OperatorContextScope; qualifier: string | null; mode: OperatorContextMode; record: OperatorContextModeRecord; setAt: Instant }): void;
  get(id: string): OperatorContextModeBinding | null;
  /** Every binding, ordered by scope, then qualifier (host first), then id. */
  list(): OperatorContextModeBinding[];
  /** True when a binding was removed. */
  delete(id: string): boolean;
}

export interface RigModeStoreOpts {
  /** Override the clock for tests; defaults to new Date(). */
  now?: () => Date;
}

export class RigModeStore {
  private readonly bindings: RigModeBindingStore;
  private readonly now: () => Date;

  constructor(bindings: RigModeBindingStore, opts?: RigModeStoreOpts) {
    this.bindings = bindings;
    this.now = opts?.now ?? (() => new Date());
  }

  /**
   * Operator-only set. Validates the candidate record + the
   * scope/qualifier shape, then upserts. Returns the typed binding
   * on success.
   *
   * scope == 'global_host' REQUIRES qualifier === null;
   * scope != 'global_host' REQUIRES a non-empty qualifier string.
   * Both are operator/host invariants — the route validates and
   * the store rejects on disagreement.
   */
  setBinding(
    scope: OperatorContextScope,
    qualifier: string | null,
    mode: unknown,
    candidateRecord: unknown,
  ): SetBindingResult | SetBindingError {
    const errors: string[] = [];
    if (scope === "global_host" && qualifier !== null) {
      errors.push(
        `Global-host bindings cannot carry a qualifier (got ${JSON.stringify(qualifier)}). Pass null for the global_host scope.`,
      );
    }
    if (scope !== "global_host" && (typeof qualifier !== "string" || qualifier.length === 0)) {
      errors.push(
        `${scope} bindings require a qualifier (rigId / workstreamId / qitemId). Got ${JSON.stringify(qualifier)}.`,
      );
    }
    const modeCheck = validateModeName(mode);
    if (!modeCheck.ok) errors.push(modeCheck.error);
    const validation = validateRecord(candidateRecord);
    if (!validation.ok) errors.push(...validation.errors);
    if (errors.length > 0 || !modeCheck.ok || !validation.ok) {
      return { ok: false, errors };
    }

    const record = validation.record;
    if (record.scope !== scope) {
      return {
        ok: false,
        errors: [
          `Record scope mismatch: binding scope is "${scope}" but record.scope is "${record.scope}". The record's scope field MUST agree with the binding scope.`,
        ],
      };
    }

    const id = bindingId(scope, qualifier);
    const setAt = instantOf(this.now());
    this.bindings.upsert({ id, scope, qualifier, mode: modeCheck.mode, record, setAt });

    return {
      ok: true,
      binding: {
        id,
        mode: modeCheck.mode,
        record,
        qualifier,
        setAt,
        setBy: "operator",
      },
    };
  }

  getBinding(
    scope: OperatorContextScope,
    qualifier: string | null,
  ): OperatorContextModeBinding | null {
    return this.bindings.get(bindingId(scope, qualifier));
  }

  listBindings(): OperatorContextModeBinding[] {
    return this.bindings.list();
  }

  deleteBinding(scope: OperatorContextScope, qualifier: string | null): boolean {
    return this.bindings.delete(bindingId(scope, qualifier));
  }

  /**
   * Resolve the most-specific applicable binding for a read context.
   * Returns null when no binding matches — callers MUST treat null as
   * `unknown_posture` per convention §Q6 (do NOT default to `desk`).
   *
   * Specificity ranks (qitem > workstream > rig > global_host) are
   * defined in rig-mode-types.SCOPE_SPECIFICITY. For each scope the
   * resolver picks the binding whose qualifier matches the read
   * context. Among multiple matching bindings, the most-specific
   * scope wins.
   */
  resolveEffective(ctx: OperatorContextReadContext, modes?: readonly OperatorContextMode[]): EffectiveOperatorContextMode | null {
    const candidates: OperatorContextModeBinding[] = [];
    if (ctx.qitemId) {
      const b = this.getBinding("qitem", ctx.qitemId);
      if (b) candidates.push(b);
    }
    if (ctx.workstreamId) {
      const b = this.getBinding("workstream", ctx.workstreamId);
      if (b) candidates.push(b);
    }
    if (ctx.projectId && ctx.missionId) {
      const b = this.getBinding("mission", missionModeQualifier(ctx.projectId, ctx.missionId));
      if (b) candidates.push(b);
    }
    if (ctx.projectId) {
      const b = this.getBinding("project", ctx.projectId);
      if (b) candidates.push(b);
    }
    if (ctx.rigId) {
      const b = this.getBinding("rig", ctx.rigId);
      if (b) candidates.push(b);
    }
    const host = this.getBinding("global_host", null);
    if (host) candidates.push(host);

    if (candidates.length === 0) return null;
    if (modes && candidates.some((b) => !validateModeName(b.mode).ok || !validateRecord(b.record).ok
      || b.id !== bindingId(b.record.scope, b.qualifier))) {
      throw new Error("stored mode binding is invalid");
    }

    candidates.sort(
      (a, b) => SCOPE_SPECIFICITY[b.record.scope] - SCOPE_SPECIFICITY[a.record.scope],
    );
    const winner = candidates.find((b) => !modes || modes.includes(b.mode));
    if (!winner) return null;
    return {
      binding: winner,
      resolvedScope: winner.record.scope,
    };
  }
}
