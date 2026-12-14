// Slice 09 — Rig Policy (operator context mode) HTTP routes.
//
// Surface (binding-related ONLY — HG-SAFE):
//   GET    /api/rig-mode/bindings                      — list bindings
//   GET    /api/rig-mode/bindings/:scope/:qualifier?   — read one binding
//   PUT    /api/rig-mode/bindings/:scope/:qualifier?   — upsert (operator)
//   DELETE /api/rig-mode/bindings/:scope/:qualifier?   — unset (operator)
//   GET    /api/rig-mode/effective                     — resolve effective
//                                                          (?rig=&project=&mission=&workstream=&qitem=)
//   GET    /api/rig-mode/defaults                      — recommended
//                                                          per-mode 8×7
//                                                          + default scope
//                                                          + DEFAULT_STALE_RULE
//
// Authority (HG-4; workspaces-06u5, Jim 2026-12-03 "Trust the tailnet"): reads and the write verbs (PUT / DELETE) are reached only by a
// trusted peer (the /api peer-trust gate); there is no operator bearer.
//
// HG-SAFE preserved: this router NEVER touches permission allowlists /
// runtime configs / auth tokens / tmux / lifecycle. It calls a single
// store (RigModeStore) whose surface area is itself binding-limited.

import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { RigModeStore } from "../domain/rig-mode/rig-mode-store.js";
import { decideScopeQualifier, type ScopeQualifierDecision } from "../domain/rig-mode/ports.js";
import { bindingLookupTarget, bindingWriteTarget, effectiveBinding, type BindingTarget } from "../domain/rig-mode/binding-target.js";
import {
  OPERATOR_CONTEXT_SCOPES,
  effectiveOperatorContextModeView,
  operatorContextModeBindingView,
} from "../domain/rig-mode/rig-mode-types.js";
import {
  DEFAULT_STALE_RULE,
  RECOMMENDED_DEFAULT_SCOPE,
  RECOMMENDED_MODE_DEFAULTS,
} from "../domain/rig-mode/rig-mode-defaults.js";

function scopeQualifierRefusal(decision: Extract<ScopeQualifierDecision, { ok: false }>): { error: string; hint: string } {
  switch (decision.code) {
    case "scope_invalid":
      return { error: decision.code, hint: `Unknown scope. Allowed: ${OPERATOR_CONTEXT_SCOPES.join(", ")}.` };
    case "qualifier_forbidden":
      return { error: decision.code, hint: "Global-host bindings cannot carry a qualifier. Use /api/rig-mode/bindings/global_host with no trailing path segment." };
    case "qualifier_required":
      return { error: decision.code, hint: `Scope ${decision.scope} requires a qualifier (rig/project/qitem ID or project/mission[/slice-id]).` };
  }
}

/** Maps the rig-mode context's binding-target refusal (domain/rig-mode/binding-target.ts) to its HTTP answer. */
function bindingTargetRefusal(c: Context, target: Extract<BindingTarget, { ok: false }>): Response {
  return target.code === "operating_posture_unavailable"
    ? c.json({ error: target.code }, 503)
    : c.json({ error: target.code, hint: target.hint }, 400);
}

function getStore(c: Context): RigModeStore | null {
  const store = c.get("rigModeStore");
  return store ?? null;
}

export function rigModeRoutes(): Hono {
  const router = createRouteApp();

  // -- read: defaults --------------------------------------------------
  router.get("/defaults", (c) => {
    return c.json({
      recommendedModeDefaults: RECOMMENDED_MODE_DEFAULTS,
      recommendedDefaultScope: RECOMMENDED_DEFAULT_SCOPE,
      defaultStaleRule: DEFAULT_STALE_RULE,
    });
  });

  // -- read: list ------------------------------------------------------
  router.get("/bindings", (c) => {
    const store = getStore(c);
    if (!store) return c.json({ error: "rig_policy_store_unavailable" }, 503);
    return c.json({ bindings: store.listBindings().map(operatorContextModeBindingView) });
  });

  // -- read: resolveEffective ------------------------------------------
  router.get("/effective", (c) => {
    const store = getStore(c);
    if (!store) return c.json({ error: "rig_policy_store_unavailable" }, 503);
    const rigId = c.req.query("rig");
    const projectId = c.req.query("project");
    const missionId = c.req.query("mission");
    const workstreamId = c.req.query("workstream");
    const qitemId = c.req.query("qitem");
    const input = { rigId, projectId, missionId, workstreamId, qitemId };
    const service = c.get("operatingPosture");
    const operatingPosture = service?.resolve(input) ?? {
      posture: "unknown", source: "unknown", context: null, binding: null,
      reason: "Operating posture resolver unavailable.", grantsAuthority: false,
    };
    let resolved;
    try {
      // Keep pre-existing ergonomic bindings addressed by raw names readable.
      resolved = effectiveBinding(store.resolveEffective(input), store.resolveEffective(operatingPosture.context ?? input));
    }
    catch { return c.json({ effective: null, posture: "unknown_posture", operatingPosture }); }
    // Q6 — null = unknown_posture; do NOT silently default. Surface to caller.
    if (!resolved) {
      return c.json({
        effective: null,
        operatingPosture,
        posture: "unknown_posture",
        hint: "No binding matches this read context. Per convention §Q6 callers MUST treat this as unknown_posture (do not default to desk).",
      });
    }
    return c.json({ effective: effectiveOperatorContextModeView(resolved), posture: "known", operatingPosture });
  });

  // -- read: one binding (qualifier path-optional via /:scope or /:scope/:qualifier)
  router.get("/bindings/:scope/:qualifier?", (c) => {
    const store = getStore(c);
    if (!store) return c.json({ error: "rig_policy_store_unavailable" }, 503);
    const parsed = decideScopeQualifier(c.req.param("scope"), c.req.param("qualifier"));
    if (!parsed.ok) return c.json(scopeQualifierRefusal(parsed), 400);
    const literal = store.getBinding(parsed.scope, parsed.qualifier);
    const target = bindingLookupTarget(parsed.scope, parsed.qualifier, Boolean(literal), c.get("operatingPosture") ?? undefined);
    if (!target.ok) return bindingTargetRefusal(c, target);
    const binding = literal ?? store.getBinding(parsed.scope, target.qualifier);
    if (!binding) return c.json({ error: "not_found" }, 404);
    return c.json({ binding: operatorContextModeBindingView(binding) });
  });

  // -- write: upsert (operator-only) -----------------------------------
  router.put("/bindings/:scope/:qualifier?", async (c) => {
    const store = getStore(c);
    if (!store) return c.json({ error: "rig_policy_store_unavailable" }, 503);
    const parsed = decideScopeQualifier(c.req.param("scope"), c.req.param("qualifier"));
    if (!parsed.ok) return c.json(scopeQualifierRefusal(parsed), 400);
    const body: unknown = await c.req.json().catch(() => null);
    if (body === null || typeof body !== "object") {
      return c.json({
        error: "body_required",
        hint: "PUT body must be { mode: <supported mode>, record: <10-field OperatorContextModeRecord> }.",
      }, 400);
    }
    const { mode, record } = body as { mode?: unknown; record?: unknown };
    if (mode === undefined || record === undefined) {
      return c.json({
        error: "body_shape_invalid",
        hint: "PUT body must be { mode: <supported mode>, record: <10-field OperatorContextModeRecord> }.",
      }, 400);
    }
    const target = bindingWriteTarget(mode, parsed.scope, parsed.qualifier, c.get("operatingPosture") ?? undefined);
    if (!target.ok) return bindingTargetRefusal(c, target);
    const result = store.setBinding(parsed.scope, target.qualifier, mode, record);
    if (!result.ok) {
      return c.json({ error: "validation_failed", errors: result.errors }, 400);
    }
    return c.json({ binding: result.binding });
  });

  // -- write: delete (operator-only) -----------------------------------
  router.delete("/bindings/:scope/:qualifier?", (c) => {
    const store = getStore(c);
    if (!store) return c.json({ error: "rig_policy_store_unavailable" }, 503);
    const parsed = decideScopeQualifier(c.req.param("scope"), c.req.param("qualifier"));
    if (!parsed.ok) return c.json(scopeQualifierRefusal(parsed), 400);
    const target = bindingLookupTarget(parsed.scope, parsed.qualifier, Boolean(store.getBinding(parsed.scope, parsed.qualifier)), c.get("operatingPosture") ?? undefined);
    if (!target.ok) return bindingTargetRefusal(c, target);
    const removed = store.deleteBinding(parsed.scope, target.qualifier);
    return c.json({ removed });
  });

  return router;
}
