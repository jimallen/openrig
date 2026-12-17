import { jsonBody } from "./json-body.js";
// OPR.0.4.4.19 FR-9 — POST /api/scope/approve: the ONE write path behind
// `rig scope slice|mission approve`. Frontmatter stamp + append-only audit
// row in one daemon operation (scope-approve service owns ordering + the
// no-half-stamp guarantee).

import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { ScopeApproveError, ScopeApproveService, type ApprovalScope } from "../domain/scope/scope-approve.js";
import { resolveRecordedProvenance, requireActingIdentity, unprovenSeatRefusal } from "./require-sender-identity.js";
import { fileIoOf } from "./file-io-of.js";
import { systemClock } from "../adapters/system-clock.js";

export function scopeApproveRoutes(): Hono {
  const app = createRouteApp();

  app.post("/", async (c) => {
    const unproven = unprovenSeatRefusal(c, "scope.approve"); // workspaces-8en0: first, before the body is read or anything is looked up
    if (unproven) return unproven;
    const body = await jsonBody<{
      scopeTier?: string;
      scopePath?: string;
      missionsRoot?: string;
      approvalScope?: unknown;
      actorSession?: string;
      onBehalfOf?: string | null;
      reApprove?: boolean;
      reason?: string | null;
      lockedArtifacts?: unknown;
    }>(c);

    if (body.scopeTier !== "slice" && body.scopeTier !== "mission") {
      return c.json({ error: "scope_tier_invalid", message: "scopeTier must be 'slice' or 'mission'" }, 400);
    }
    if (!body.scopePath) return c.json({ error: "scope_path_required", message: "scopePath is required" }, 400);
    // P21 I1 (the signing surface): the approver identity is DERIVED from the authenticated transport
    // header, never the request body. body.actorSession is the transitional adopt-and-drop claim —
    // recorded beside the wire identity; P18 deliver-and-label: a different claim is SUPERSEDED by the
    // header (transport:v1), not refused; absent header + no body actor → 400 actor_required (parameter
    // completeness). onBehalfOf stays a body field recorded BESIDE the transport-derived actor
    // (delegation stays data — the reference pair the sweep generalizes).
    const identity = requireActingIdentity(c, { verb: "scope approval", route: "scope.approve", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    // Omitting approvalScope means delivery (back-compatible default).
    const rawApprovalScope: unknown = body.approvalScope === undefined ? "delivery" : body.approvalScope;
    if (rawApprovalScope !== "spec" && rawApprovalScope !== "delivery") {
      return c.json({ error: "approval_scope_invalid", message: "approvalScope must be 'spec' or 'delivery' (omit for delivery)" }, 400);
    }
    const approvalScope: ApprovalScope = rawApprovalScope;

    const indexer = c.get("sliceIndexer");
    const actionLog = c.get("missionControlActionLog");
    if (!actionLog) return c.json({ error: "action_log_unavailable" }, 503);

    const service = new ScopeApproveService({
      missionsRoot: () => (indexer?.isReady() ? indexer.slicesRoot : null),
      actionLog,
      fileIo: fileIoOf(c),
      clock: systemClock,
    });

    try {
      const result = service.approve({
        scopeTier: body.scopeTier,
        scopePath: body.scopePath,
        // #995 — the tree the CALLER named, when it sent one; the service
        // validates it and falls back to the daemon's own root otherwise.
        missionsRoot: typeof body.missionsRoot === "string" ? body.missionsRoot : null,
        approvalScope,
        actorSession: identity.session, // transport-derived, authoritative
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
        onBehalfOf: body.onBehalfOf ?? null,
        reApprove: body.reApprove === true,
        reason: typeof body.reason === "string" ? body.reason : null,
        // B14 — the stamper's explicit plan-lock set; strings only, validated in the service.
        lockedArtifacts: Array.isArray(body.lockedArtifacts)
          ? body.lockedArtifacts.filter((p): p is string => typeof p === "string")
          : null,
      });
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof ScopeApproveError) {
        const status = err.code === "scope_not_found" ? 404
          : err.code === "already_approved" ? 409
          : err.code === "nothing_to_reapprove" ? 409
          : err.code === "workspace_not_configured" ? 503
          : err.code === "audit_write_failed" ? 500
          : 400;
        return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status as 200);
      }
      return c.json({ error: "internal", message: err instanceof Error ? err.message : "internal error" }, 500);
    }
  });

  return app;
}
