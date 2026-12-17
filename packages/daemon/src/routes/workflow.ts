import { jsonBody } from "./json-body.js";
import type { Hono } from "hono";
import { createRouteApp, unreadableRowErrorResponse } from "../middleware/json-body-error.js";
import { streamSSE } from "hono/streaming";
import * as path from "node:path";
import type { EventBus } from "../domain/event-bus.js";
import { QueueRepositoryError } from "../domain/queue-repository.js";
import {
  WorkflowInstanceError,
  WorkflowProjectorError,
  type WorkflowRuntime,
} from "../domain/workflow/workflow-runtime.js";
import { DAEMON_EDG_ACTOR } from "../domain/workflow/workflow-guarded-exec-policy.js";
import { WorkflowSpecError } from "../domain/workflow/workflow-spec-cache.js";
import { WorkflowHumanDestinationError } from "../domain/workflow/workflow-human-destination.js";
import { UnreadableRowError } from "../domain/unreadable-row.js";
import { qitemId as mintQitemId, type QitemId } from "../domain/qitem-id.js";
import type { IdentityProvenance } from "../domain/identity-provenance.js";
import type { SeatActingRoute } from "../domain/seat-identity/seat-acting-routes.js";
import { enforcesSeatCredential, relayedActorRefusal, requireActingIdentity, requireSenderIdentity, resolveClaimedBodyProvenance, resolveRecordedProvenance } from "./require-sender-identity.js";
import type { Context } from "hono";

/**
 * Workflow runtime HTTP routes (PL-004 Phase D). Backs `rig workflow` CLI.
 *
 * Per Phase A R1 SSE route-order lesson: SSE/literal paths mounted
 * BEFORE bare-param /:instance_id catchall.
 *
 * Endpoints:
 *   POST /api/workflow/validate         validate a spec by file path
 *   POST /api/workflow/instantiate      create instance + entry qitem
 *   POST /api/workflow/project          close packet + project next (transactional-scribe)
 *   GET  /api/workflow/list             list instances by status
 *   GET  /api/workflow/sse              SSE stream of workflow.* events
 *   GET  /api/workflow/watch            alias of /sse
 *   GET  /api/workflow/:instance_id     show one instance
 *   GET  /api/workflow/:instance_id/trace  instance + trail
 *   POST /api/workflow/:instance_id/continue  inspect (idempotent)
 */
export function workflowRoutes(): Hono {
  const app = createRouteApp();

  function resolveWorkflowActor(
    c: Context,
    route: SeatActingRoute,
    claim: string | undefined,
  ): { ok: true; session: string; identityProvenance: IdentityProvenance } | { ok: false; response: Response } | null {
    // workspaces-x4ek / imsb / 81xl: a request carrying a relay marker must name a foreign seat of the relaying host
    // before anything reads the actor or derives relay:v1 provenance.
    const relayRefused = relayedActorRefusal(c);
    if (relayRefused) return { ok: false, response: relayRefused };
    if (enforcesSeatCredential(c, route)) {
      const enforced = requireActingIdentity(c, { verb: route, route, bodyClaim: claim });
      if (!enforced.ok) return enforced;
      if (enforced.session === DAEMON_EDG_ACTOR) {
        return {
          ok: false,
          response: c.json(
            { error: "guarded_exec_actor_forbidden", message: `${DAEMON_EDG_ACTOR} is a daemon-internal actor and cannot be claimed over HTTP` },
            403,
          ),
        };
      }
      return { ok: true, session: enforced.session, identityProvenance: resolveRecordedProvenance(c, enforced) };
    }
    if (!claim) return null;
    if (claim === DAEMON_EDG_ACTOR) {
      return {
        ok: false,
        response: c.json(
          { error: "guarded_exec_actor_forbidden", message: `${DAEMON_EDG_ACTOR} is a daemon-internal actor and cannot be claimed over HTTP` },
          403,
        ),
      };
    }
    // workspaces-81xl (Y1): preserve label-mode body actor selection verbatim; only stamp transport/relay
    // provenance when the transport header established that exact same actor (preserving workspaces-imsb),
    // otherwise stamp claimed:v1 so a disagreeing body claim is never laundered into another seat's header.
    const sender = requireSenderIdentity(c, { verb: route, bodyClaim: claim });
    const identityProvenance = sender.ok && sender.session === claim
      ? resolveRecordedProvenance(c, sender)
      : resolveClaimedBodyProvenance(c);
    return { ok: true, session: claim, identityProvenance };
  }

  function getRuntime(c: Context): WorkflowRuntime {
    const runtime = c.get("workflowRuntime");
    if (!runtime) throw new Error("workflowRuntime is not wired into this app");
    return runtime;
  }
  function getEventBus(c: Context): EventBus {
    return c.get("eventBus");
  }

  function errorResponse(
    c: { json: (body: unknown, status?: number) => Response },
    err: unknown,
  ): Response {
    if (err instanceof WorkflowHumanDestinationError) {
      return c.json({ error: err.code, message: err.message, ...err.details }, 409);
    }
    if (err instanceof WorkflowSpecError) {
      // OPR.0.4.6.WF1 FR-7 (guard round-2 blocker): the new strict-
      // validation rejections (spec_unknown_key, spec_field_invalid)
      // are operator/spec misuse — structured 400s, never 500s (the
      // same class as the FR-5 conflict mapping, on the spec branch).
      const status =
        err.code === "spec_file_missing" || err.code === "lifecycle_manifest_missing" || err.code === "lifecycle_member_missing" ? 404
        : err.code === "spec_yaml_invalid" || err.code === "spec_shape_invalid" || err.code === "spec_field_missing" ? 400
        : err.code === "spec_unknown_key" || err.code === "spec_field_invalid" || err.code === "spec_guarded_exec_guard_invalid" ? 400
        : err.code.startsWith("lifecycle_") ? 400
        : err.code === "spec_not_found" ? 404
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status);
    }
    if (err instanceof WorkflowInstanceError) {
      // OPR.0.4.6.WF1 FR-5 (guard blocker 1): the optimistic-concurrency
      // loser gets the STRUCTURED conflict class — HTTP 409 with
      // expectedVersion/actualVersion in the body — never a 500.
      const status =
        err.code === "instance_not_found" ? 404
        : err.code === "instance_version_conflict" || err.code === "lifecycle_revision_conflict" ? 409
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status);
    }
    if (err instanceof WorkflowProjectorError) {
      const status =
        err.code === "instance_not_active" || err.code === "packet_not_on_frontier" ? 409
        : err.code === "frontier_packet_required" || err.code === "frontier_binding_indeterminate" ? 409
        : err.code === "failure_occurrence_required" || err.code === "failure_occurrence_not_unresolved" || err.code === "failure_occurrence_replay_indeterminate" || err.code === "failure_occurrence_replay_conflict" ? 409
        : err.code === "instance_not_abortable" || err.code === "instance_not_resumable" ? 409
        : err.code === "lifecycle_operation_conflict" || err.code === "lifecycle_replay_indeterminate" ? 409
        : err.code === "lifecycle_identity_invalid" || err.code === "lifecycle_not_eligible" || err.code === "lifecycle_receipt_required" ? 400
        : err.code.startsWith("acceptance_") || err.code === "abort_reason_required" ? 400
        : err.code === "spec_not_cached" || err.code === "current_step_unknown" ? 409
        : err.code === "no_next_step" || err.code === "next_owner_unresolved" ? 400
        : err.code === "step_owner_is_human" || err.code === "waiting_on_human_summary_required" || err.code === "reroute_park_summary_required" ? 400
        : err.code === "spec_invalid" || err.code === "entry_owner_unresolved" || err.code === "spec_no_steps" ? 400
        // R3 fix (guard blocker): map allowed_exits projection-time
        // rejection to 400 so the public surface (HTTP API + CLI) is
        // honest about operator/spec misuse instead of falsifying it
        // as 500 internal-server-error.
        : err.code === "exit_not_allowed" ? 400
        // OPR.0.4.6.WF2 (guard blocker 2): the new language/routing
        // failures are EXPECTED operator/spec errors, never 500s.
        // Authoring-time boundaries -> 400; live-state conflicts -> 409.
        : err.code === "host_pin_remote_unsupported" || err.code === "guarded_exec_execution_unsupported" ? 400
        : err.code === "gate_target_unresolved" || err.code === "gate_handler_unresolved" ? 400
        : err.code === "gate_human_fields_missing" || err.code === "gate_owner_unresolved" || err.code === "gate_missing" ? 400
        : err.code === "harness_pin_unsatisfied" ? 409
        // OPR.0.4.6.WF5 FR-4: resume rejections — live-state conflicts
        // -> 409 (wrong instance state), unrecoverable-binding /
        // spec-drift -> 409 (state-vs-spec conflict, operator-fixable).
        : err.code === "instance_not_failed" ? 409
        : err.code === "resume_step_unrecoverable" || err.code === "resume_step_missing_from_spec" || err.code === "guarded_exec_resume_unsupported" || err.code === "guarded_exec_route_unsupported" ? 409
        : err.code === "guarded_exec_actor_forbidden" ? 403
        : err.code === "branch_target_missing" ? 409
        // OPR.0.4.6.FAC1 (guard code-review blocker at 6e991a9d): the new
        // bound-rig errors are EXPECTED operator/spec rejections, not 500s
        // — the same authoring-boundary(400)/live-state-conflict(409) split.
        // bound_rig_unknown = explicit --rig names an unregistered rig
        // (authoring misuse → 400); bound_rig_role_uncovered = the bound
        // rig structurally declares no seat for a required role at
        // instantiate (spec/rig mismatch → 400); bound_rig_not_found = a
        // persisted bound rig vanished mid-run (live state-vs-instance
        // conflict → 409, the harness_pin/instance_version_conflict class).
        : err.code === "bound_rig_unknown" || err.code === "bound_rig_role_uncovered" ? 400
        : err.code === "bound_rig_not_found" ? 409
        : err.code === "packet_not_found" ? 404
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status);
    }
    if (err instanceof QueueRepositoryError) {
      const status =
        err.code === "unknown_destination_rig" ? 400
        : err.code === "qitem_not_found" ? 404
        : err.code === "workflow_frontier_packet" ? 400
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.meta ?? {}) }, status);
    }
    // OF-168: a refusal naming a damaged saved row keeps its 422 `saved_row_unreadable` body (not a bare 500 "internal_error").
    if (err instanceof UnreadableRowError) return unreadableRowErrorResponse(err);
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  app.post("/validate", async (c) => {
    const body = await jsonBody<{ specPath?: string }>(c);
    if (!body.specPath) return c.json({ error: "specPath is required" }, 400);
    try {
      const result = getRuntime(c).validate(body.specPath);
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/compile", async (c) => {
    const body = await jsonBody<{ missionPath?: string; operationKey?: string }>(c);
    if (!body.missionPath) return c.json({ error: "missionPath is required" }, 400);
    try {
      return c.json(getRuntime(c).compileLifecycle(body.missionPath, body.operationKey));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/instantiate-lifecycle", async (c) => {
    const body = await jsonBody<{
      missionPath?: string;
      operationKey?: string;
      rootObjective?: string;
      createdBySession?: string;
      entryOwnerSession?: string;
      targetRig?: string;
    }>(c);
    if (!body.missionPath) return c.json({ error: "missionPath is required" }, 400);
    if (!body.operationKey) return c.json({ error: "operationKey is required" }, 400);
    if (!body.rootObjective) return c.json({ error: "rootObjective is required" }, 400);
    const identity = resolveWorkflowActor(c, "workflow.instantiate-lifecycle", body.createdBySession);
    if (!identity) return c.json({ error: "createdBySession is required" }, 400);
    if (!identity.ok) return identity.response;
    try {
      const result = await getRuntime(c).instantiateLifecycle({
        missionPath: body.missionPath,
        operationKey: body.operationKey,
        rootObjective: body.rootObjective,
        createdBySession: identity.session,
        identityProvenance: identity.identityProvenance,
        entryOwnerSession: body.entryOwnerSession,
        targetRig: body.targetRig,
      });
      return c.json(result, result.replayed ? 200 : 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/operations/:key", (c) => {
    try {
      const result = getRuntime(c).recoverOperation(c.req.param("key"));
      return result ? c.json(result) : c.json({ error: "operation_not_found", message: "No committed effect for this key. Retain it when retrying the original command." }, 404);
    } catch (err) { return errorResponse(c, err); }
  });

  app.get("/:instance_id/revision", (c) => {
    try { return c.json(getRuntime(c).inspectGraph(c.req.param("instance_id"))); }
    catch (err) { return errorResponse(c, err); }
  });

  app.post("/:instance_id/revision", async (c) => {
    type ReviseInput = Parameters<WorkflowRuntime["reviseGraph"]>[0];
    const body = await c.req.json<ReviseInput>().catch((): ReviseInput => ({
      instanceId: "",
      operationKey: "",
      expectedVersion: Number.NaN,
      expectedDigest: "",
      actorSession: "",
      reason: "",
    }));
    const relayRefused = relayedActorRefusal(c);
    if (relayRefused) return relayRefused;
    let identity: ReturnType<typeof resolveWorkflowActor> = null;
    if (enforcesSeatCredential(c, "workflow.revision")) {
      identity = resolveWorkflowActor(c, "workflow.revision", body.actorSession);
    } else if (body.actorSession) {
      if (body.actorSession.trim()) {
        identity = resolveWorkflowActor(c, "workflow.revision", body.actorSession);
      }
    }
    if (identity && !identity.ok) return identity.response;
    try {
      return c.json(getRuntime(c).reviseGraph({
        ...body,
        ...(identity ? { actorSession: identity.session } : {}),
        // workspaces-81xl: always overwrite identityProvenance after spreading body so a caller cannot spoof it.
        identityProvenance: identity ? identity.identityProvenance : null,
        instanceId: c.req.param("instance_id"),
      }));
    }
    catch (err) { return errorResponse(c, err); }
  });

  app.post("/instantiate", async (c) => {
    const body = await jsonBody<{
        specPath?: string;
        rootObjective?: string;
        createdBySession?: string;
        entryOwnerSession?: string;
        /** OPR.0.4.6.FAC1: overrides the spec's target.rig default. */
        targetRig?: string;
      }>(c);
    if (!body.specPath) return c.json({ error: "specPath is required" }, 400);
    if (!body.rootObjective) return c.json({ error: "rootObjective is required" }, 400);
    const identity = resolveWorkflowActor(c, "workflow.instantiate", body.createdBySession);
    if (!identity) return c.json({ error: "createdBySession is required" }, 400);
    if (!identity.ok) return identity.response;
    try {
      const result = await getRuntime(c).instantiate({
        specPath: body.specPath,
        rootObjective: body.rootObjective,
        createdBySession: identity.session,
        identityProvenance: identity.identityProvenance,
        entryOwnerSession: body.entryOwnerSession,
        targetRig: body.targetRig,
      });
      return c.json(result, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/project", async (c) => {
    const body = await jsonBody<{
        instanceId?: string;
        currentPacketId?: QitemId;
        exit?: "handoff" | "waiting" | "done" | "failed";
        resultNote?: string;
        blockedOn?: string;
        closureEvidence?: Record<string, unknown>;
        actorSession?: string;
        nextOwnerSession?: string;
      }>(c);
    if (!body.instanceId) return c.json({ error: "instanceId is required" }, 400);
    if (!body.currentPacketId) return c.json({ error: "currentPacketId is required" }, 400);
    if (!body.exit) return c.json({ error: "exit is required" }, 400);
    const identity = resolveWorkflowActor(c, "workflow.project", body.actorSession);
    if (!identity) return c.json({ error: "actorSession is required" }, 400);
    if (!identity.ok) return identity.response;
    try {
      const result = await getRuntime(c).project({
        instanceId: body.instanceId,
        currentPacketId: body.currentPacketId,
        exit: body.exit,
        resultNote: body.resultNote,
        blockedOn: body.blockedOn,
        closureEvidence: body.closureEvidence,
        actorSession: identity.session,
        identityProvenance: identity.identityProvenance,
        nextOwnerSession: body.nextOwnerSession,
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // OPR.0.4.6.WF1 FR-2 COMPLETION FIXBACK (qitem-20260706211220-279039f5):
  // list/show/trace carry the derived deadline verdict — the ratified
  // FR-2 queryability clause ("queryable via list/show/trace … with
  // the evidence (step, owner, deadline, age)"). Additive field,
  // recomputed per read, never stored; one evaluator home
  // (workflow-deadline.ts). trace/continue inherit it via
  // runtime.continue()'s enriched instance.
  app.get("/list", (c) => {
    const status = c.req.query("status");
    if (status === "active" || status === "waiting" || status === "completed" || status === "failed" || status === "aborted") {
      return c.json(getRuntime(c).listInstancesWithDeadline(status));
    }
    return c.json(getRuntime(c).listInstancesWithDeadline());
  });

  // Lists every cached workflow_spec with an `isBuiltIn` flag computed
  // from whether the spec's source_path is
  // under the daemon's built-in starter directory. Mounted BEFORE
  // /:instance_id (Phase A R1 SSE route-order lesson) so the literal
  // `/specs` path isn't shadowed by the bare-param catchall.
  app.get("/specs", (c) => {
    const runtime = getRuntime(c);
    const builtinDirAbs = c.get("workflowBuiltinSpecsDir");
    const rows = runtime.specCache.listAll();
    const payload = rows.map((row) => ({
      name: row.name,
      version: row.version,
      purpose: row.purpose,
      targetRig: row.targetRig,
      coordinationTerminalTurnRule: row.coordinationTerminalTurnRule,
      sourcePath: row.sourcePath,
      cachedAt: row.cachedAt,
      isBuiltIn: builtinDirAbs ? isUnderDir(row.sourcePath, builtinDirAbs) : false,
      // OF-117: a cached spec with a damaged saved column is listed, flagged (never an HTTP 500 for the whole list).
      ...(row.unreadable ? { unreadable: row.unreadable } : {}),
    }));
    return c.json({ specs: payload });
  });

  // SSE for workflow.* events. MUST precede /:instance_id (Phase A R1 lesson).
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "workflow.revised" &&
          event.type !== "workflow.instantiated" &&
          event.type !== "workflow.step_closed" &&
          event.type !== "workflow.next_qitem_projected" &&
          event.type !== "workflow.completed" &&
          event.type !== "workflow.failed" &&
          // OPR.0.4.6.WF5 (rev1-r2 B2 fold): resumes stream live —
          // run/watch followers see the redrive, not a silent gap.
          event.type !== "workflow.resumed" &&
          event.type !== "workflow.routing_table_changed"
        ) return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        const ignoreSseWriteError = (): void => undefined;
        stream.writeSSE(sse).catch(ignoreSseWriteError);
      });
      try {
        await new Promise<void>((resolve) => { stream.onAbort(() => { resolve(); }); });
      } finally {
        unsubscribe();
      }
    });
  };
  app.get("/sse", sseHandler);
  app.get("/watch", sseHandler);

  // OPR.0.4.6.WF3 FR-4 — the ONE WF-3 mutation: re-route the current
  // frontier step (close+recreate+rebind, one scribe txn, in the
  // runtime).
  app.post("/:instance_id/route", async (c) => {
    const instanceId = c.req.param("instance_id");
    const body = await jsonBody<{ packetId?: QitemId; toSession?: string; actorSession?: string; reason?: string }>(c);
    if (!body.toSession) return c.json({ error: "toSession is required" }, 400);
    const identity = resolveWorkflowActor(c, "workflow.route", body.actorSession);
    if (!identity) return c.json({ error: "actorSession is required" }, 400);
    if (!identity.ok) return identity.response;
    try {
      const result = await getRuntime(c).route({
        instanceId,
        packetId: body.packetId,
        toSession: body.toSession,
        actorSession: identity.session,
        identityProvenance: identity.identityProvenance,
        reason: body.reason,
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:instance_id/resume", async (c) => {
    const instanceId = c.req.param("instance_id");
    const body = await jsonBody<{ occurrenceId?: string; decision?: string; actorSession?: string }>(c);
    const identity = resolveWorkflowActor(c, "workflow.resume", body.actorSession);
    if (!identity) return c.json({ error: "actorSession is required" }, 400);
    if (!identity.ok) return identity.response;
    try {
      const result = await getRuntime(c).resume({
        instanceId,
        occurrenceId: body.occurrenceId,
        decision: body.decision,
        actorSession: identity.session,
        identityProvenance: identity.identityProvenance,
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:instance_id/abort", async (c) => {
    const instanceId = c.req.param("instance_id");
    const body = await jsonBody<{ reason?: string; actorSession?: string }>(c);
    if (!body.reason) return c.json({ error: "reason is required" }, 400);
    const identity = resolveWorkflowActor(c, "workflow.abort", body.actorSession);
    if (!identity) return c.json({ error: "actorSession is required" }, 400);
    if (!identity.ok) return identity.response;
    try {
      return c.json(await getRuntime(c).abort({
        instanceId,
        reason: body.reason,
        actorSession: identity.session,
        identityProvenance: identity.identityProvenance,
      }));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:instance_id/trace", (c) => {
    const instanceId = c.req.param("instance_id");
    try {
      const result = getRuntime(c).continue(instanceId);
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:instance_id/continue", (c) => {
    const instanceId = c.req.param("instance_id");
    try {
      const result = getRuntime(c).continue(instanceId);
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:instance_id/guidance", (c) => {
    try {
      const packet = c.req.query("packet");
      return c.json(getRuntime(c).guidance(c.req.param("instance_id"), {
        packetId: packet === undefined ? undefined : mintQitemId(packet), component: c.req.query("component"), full: c.req.query("full") === "true",
      }));
    } catch (err) { return errorResponse(c, err); }
  });

  app.get("/:instance_id", (c) => {
    const instanceId = c.req.param("instance_id");
    const runtime = getRuntime(c);
    const inst = runtime.instanceStore.getById(instanceId);
    if (!inst) return c.json({ error: "instance_not_found", instanceId }, 404);
    // WF-1 FR-2 completion fixback: show carries the deadline verdict.
    const inspected = runtime.inspect(instanceId);
    return c.json({
      ...runtime.withDeadline(inst),
      guidance: runtime.guidance(instanceId),
      exceptionReadiness: runtime.exceptionReadiness(instanceId),
      exceptionObligations: runtime.exceptionObligations(instanceId),
      ...(inst.lifecycleBinding ? { reconciliation: runtime.inspectGraph(instanceId) } : {}),
      frontierPackets: inspected.frontier,
      failureOccurrences: inspected.failures,
      unknowns: inspected.unknowns,
      boundaryObligations: inspected.boundaryObligations,
    });
  });

  return app;
}

/**
 * Returns true when childPath resolves to a location strictly underneath
 * parentDir on disk. Both inputs are resolved to absolute paths first;
 * the parent comparison appends a trailing path.sep to avoid the
 * `/foo/bar-other` matching `/foo/bar` false-positive case.
 */
function isUnderDir(childPath: string, parentDir: string): boolean {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentDir);
  if (child === parent) return false;
  const parentWithSep = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(parentWithSep);
}
