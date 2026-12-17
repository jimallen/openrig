import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import { getSelfHostId, resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { loadHostRegistry, resolveHost } from "../domain/hosts/hosts-registry-reader.js";
import { nodeCredentialFileReader } from "../adapters/node-credential-file-reader.js";
import { nodeRemoteDaemonClient } from "../adapters/remote-daemon-http.js";

/** OPR.0.4.4.15 FR-4 — the remote-action deadline class (a transactional
 *  write, not a bootstrap; named at this call-site per the arch
 *  required-argument sharpening). */
const REMOTE_ACTION_TIMEOUT_MS = 10_000;
import {
  MissionControlActionLogError,
  MISSION_CONTROL_VERBS,
  type MissionControlVerb,
} from "../domain/mission-control/mission-control-action-log.js";
import {
  MISSION_CONTROL_VIEWS,
  type MissionControlReadLayer,
  type MissionControlViewName,
} from "../domain/mission-control/mission-control-read-layer.js";
import {
  MissionControlWriteContractError,
  type MissionControlWriteContract,
} from "../domain/mission-control/mission-control-write-contract.js";
import type { MissionControlFleetCliCapability } from "../domain/mission-control/mission-control-fleet-cli-capability.js";
import {
  MissionControlAuditQueryError,
  auditQueryView,
  type MissionControlAuditBrowse,
} from "../domain/mission-control/audit-browse.js";
import type { MissionControlNotificationDispatcher } from "../domain/mission-control/notification-dispatcher.js";
import { enforcesSeatCredential, relayedActorRefusal, requireActingIdentity, resolveActorWithDeferral, resolveRecordedProvenance, RELAY_HEADER } from "./require-sender-identity.js";
import { relayedActorToSend } from "../domain/seat-identity/relayed-actor.js";
import { timeTextOf } from "../domain/time-values.js";
import { RESERVED_HOST_IDS } from "../domain/hosts/hosts-registry-reader.js";
import { requestPeer } from "../middleware/peer-trust-gate.js";
import { isAnotherHost } from "../domain/network/remote-write-policy.js";
import type { QitemId } from "../domain/qitem-id.js";
import { listDestinations, type MissionControlDestinationSources } from "../domain/mission-control/destinations.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";

/**
 * Mission Control HTTP routes (PL-005 Phase A). Backs the integrated
 * Mission Control product UI inside the existing shell.
 *
 * Per Phase A R1 (PL-004) SSE route-order lesson: SSE/literal paths
 * mounted BEFORE bare-param /:view-name catchall.
 *
 * Endpoints:
 *   GET  /api/mission-control/views/:view-name   read one of 7 views
 *   POST /api/mission-control/action              execute one of 7 verbs
 *   GET  /api/mission-control/sse                 SSE stream of mission_control.* events
 *   GET  /api/mission-control/watch               alias of /sse
 *   GET  /api/mission-control/cli-capabilities    per-rig CLI capability cache
 *   GET  /api/mission-control/destinations         handoff/route destination candidates
 *   GET  /api/mission-control/views               list view names
 */
// workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"): no operator token. Reads and the write verbs alike are reached only by a trusted
// peer (the /api peer-trust gate).
export function missionControlRoutes(): Hono {
  const app = createRouteApp();

  function getReadLayer(c: { get: (key: string) => unknown }): MissionControlReadLayer {
    return c.get("missionControlReadLayer") as MissionControlReadLayer;
  }
  function getAuditBrowse(c: { get: (key: string) => unknown }): MissionControlAuditBrowse {
    return c.get("missionControlAuditBrowse") as MissionControlAuditBrowse;
  }
  function getNotificationDispatcher(
    c: { get: (key: string) => unknown },
  ): MissionControlNotificationDispatcher | undefined {
    return c.get("missionControlNotificationDispatcher") as
      | MissionControlNotificationDispatcher
      | undefined;
  }
  function getWriteContract(c: { get: (key: string) => unknown }): MissionControlWriteContract {
    return c.get("missionControlWriteContract") as MissionControlWriteContract;
  }
  function getCliCapability(c: { get: (key: string) => unknown }): MissionControlFleetCliCapability {
    return c.get("missionControlFleetCliCapability") as MissionControlFleetCliCapability;
  }
  function getEventBus(c: { get: (key: string) => unknown }): EventBus {
    return c.get("eventBus") as EventBus;
  }
  function getDestinationSources(c: { get: (key: string) => unknown }): MissionControlDestinationSources | undefined {
    return c.get("missionControlDestinations") as MissionControlDestinationSources | undefined;
  }

  function errorResponse(
    c: { json: (body: unknown, status?: number) => Response },
    err: unknown,
  ): Response {
    if (err instanceof MissionControlActionLogError) {
      const status =
        err.code === "verb_unknown" ? 400
        : err.code === "annotation_required" || err.code === "reason_required" ? 400
        : 500;
      return c.json(
        { error: err.code, message: err.message, ...(err.details ?? {}) },
        status,
      );
    }
    if (err instanceof MissionControlWriteContractError) {
      const status =
        err.code === "qitem_not_found" ? 404
        : err.code === "qitem_already_terminal" ? 409
        : err.code === "destination_required" ? 400
        : err.code === "annotation_required" ? 400
        : err.code === "decision_required" ? 400
        : err.code === "human_route_fields_required" ? 400
        : err.code === "qitem_not_leg1_parked" ? 409
        : 500;
      return c.json(
        { error: err.code, message: err.message, ...(err.details ?? {}) },
        status,
      );
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  // GET /views — list view names. MUST precede /views/:view-name catchall.
  app.get("/views", (c) => {
    return c.json({ views: [...MISSION_CONTROL_VIEWS] });
  });

  // GET /cli-capabilities — fleet roll-up + drift indicator.
  app.get("/cli-capabilities", async (c) => {
    const fleet = await getCliCapability(c).rollupFleet();
    return c.json(fleet);
  });

  // GET /destinations — phone-friendly route/handoff candidates. MUST precede
  // /views/:view-name catchall with the other Mission Control literal routes.
  // V0.3.1 slice 05 — resolve the operator-seat fallback from the
  // mission-control read layer's defaultOperatorSession (which itself
  // tracks the workspace.operator_seat_name setting) so the picker
  // always offers the configured operator seat even when the kernel
  // hasn't booted yet.
  app.get("/destinations", (c) => {
    const sources = getDestinationSources(c);
    if (!sources) return c.json({ destinations: [] });
    const operatorSeat = getReadLayer(c).getDefaultOperatorSession();
    return c.json({ destinations: listDestinations(sources.read(), operatorSeat) });
  });

  // SSE for mission_control.* events. MUST precede /views/:view-name
  // (per PL-004 Phase A R1 SSE route-order lesson).
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "mission_control.action_executed" &&
          event.type !== "mission_control.cli_drift_detected"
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

  // POST /action — execute one of 7 verbs through the atomic write contract.
  // OPR.0.4.4.15 FR-4: an OPTIONAL hostId routes the SAME verb to the
  // ORIGIN host's daemon server-side (the item's verbs execute where the
  // qitem lives). hostId absent or 'local' = today's path byte-for-byte.
  app.post("/action", async (c) => {
    interface ActionBody {
      verb?: MissionControlVerb;
      qitemId?: QitemId;
      actorSession?: string;
      destinationSession?: string;
      body?: string;
      annotation?: string;
      reason?: string;
      decision?: string;
      summary?: string;
      evidenceRef?: string;
      notify?: boolean;
      auditNotes?: Record<string, unknown>;
      hostId?: string;
    }
    const body = await c.req
      .json<ActionBody>()
      .catch((): ActionBody => ({}));
    if (!body.verb) return c.json({ error: "verb is required" }, 400);
    if (!MISSION_CONTROL_VERBS.includes(body.verb)) {
      return c.json(
        {
          error: "verb_unknown",
          message: `unknown verb '${body.verb}'; supported: ${MISSION_CONTROL_VERBS.join(", ")}`,
          supported: [...MISSION_CONTROL_VERBS],
        },
        400,
      );
    }
    if (!body.qitemId) return c.json({ error: "qitemId is required" }, 400);
    // workspaces-x4ek: an action relayed by another daemon names that daemon's seat (member@rig@<its host id>) and is checked before
    // anything else reads the actor (domain/seat-identity/relayed-actor.ts). A direct request (no relay marker) is unaffected.
    const relayRefused = relayedActorRefusal(c);
    if (relayRefused) return relayRefused;
    // In label mode preserve the existing founder-visible deferral: a header wins over the body, while a headerless UI actor
    // is recorded as claimed:v1. When this route enforces, the shared acting-identity rule requires a proven seat, or an actor
    // named in the body by a trusted peer for the headerless UI. Resolve before either the local write or cross-host forward.
    const identity = enforcesSeatCredential(c, "mission-control.action")
      ? requireActingIdentity(c, { verb: `mission-control ${body.verb}`, route: "mission-control.action", bodyClaim: body.actorSession })
      : resolveActorWithDeferral(c, { verb: `mission-control ${body.verb}`, bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    // The SOLE provenance decider (rail 2): transport:v1 ONLY when transport proved it at THIS hop; relay:v1
    // one hop away; claimed:v1 for the UI deferral OR an unpropagatable/legacy marker (degrade-down default).
    const recordedProvenance = resolveRecordedProvenance(c, identity);
    const selfHostId = getSelfHostId();
    // A host id that names this host (empty, the `local` sentinel, or this daemon's own id) is a local action, never a relay to itself.
    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, selfHostId)) {
      // Remote forward (arch ruling 4: ONE write-path, ONE verb allowlist —
      // the checks above already ran; the origin daemon re-validates on its
      // own route). NOTHING is written to the LOCAL mission_control_actions
      // here — the origin host's audit row + this structured passthrough
      // are THE record (R15-3; local outbound audit log DROPPED by arch).
      const registryLoader = c.get("hostRegistryLoader") ?? (() => loadHostRegistry(nodeCredentialFileReader, getDefaultOpenRigPath("hosts.yaml")));
      const hostId = body.hostId;
      const fail = (detail: string, failureClass: string, remoteStatus?: number) =>
        c.json({ error: "remote_action_failed", hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), detail }, 502);
      const reg = registryLoader();
      if (!reg.ok) return fail(reg.error, "registry");
      const resolved = resolveHost(reg.registry, hostId);
      if (!resolved.ok) return fail(resolved.error, "unknown-host");
      if (resolved.host.transport !== "http") {
        return fail(`host '${hostId}' is SSH-declared; remote actions require an http-transport registry entry (url)`, "unsupported-transport");
      }
      // workspaces-x4ek: the actor goes out qualified with this daemon's own host id, so the target reads it as a seat of this host and
      // never as one of its own; an action that reached this daemon from another host is not relayed a second time.
      const toSend = relayedActorToSend({
        actor: identity.session, selfHostId, targetHostId: body.hostId, reservedHostIds: RESERVED_HOST_IDS,
        startedHere: !c.req.header(RELAY_HEADER)?.trim() && !isAnotherHost(requestPeer(c)),
      });
      if (toSend.kind === "refused") return c.json({ error: toSend.code, hostId: body.hostId, message: toSend.message }, 409);
      // P21 I2 cross-host re-stamp: strip the inbound identity claim (hostId AND actorSession) and
      // RE-STAMP X-OpenRig-Session from THIS daemon's derived actor (`identity.session`, from the
      // chokepoint above) + mark relay provenance — the origin derives the RE-STAMPED actor, never the
      // forwarded body claim (the census's #5/#17 forward sites).
      const forwardBody: Record<string, unknown> = { ...(body as Record<string, unknown>) };
      delete forwardBody["hostId"];
      delete forwardBody["actorSession"];
      const res = await nodeRemoteDaemonClient(c.get("remoteFetchImpl"), c.get("remoteFetchProtection")).requestJson(resolved.host, "/api/mission-control/action", {
        method: "POST",
        body: forwardBody,
        timeoutMs: REMOTE_ACTION_TIMEOUT_MS,
        headers: {
          "X-OpenRig-Session": toSend.actor,
          "X-OpenRig-Relay": toSend.relayHost,
          // Carry the provenance THIS hop resolved so the origin NEVER launders a claimed-era actor into a
          // verified one: identity.provenance is transport:v1 (CLI) or claimed:v1 (UI deferral). The origin's
          // resolveRecordedProvenance degrades — a transport:v1 marker ⇒ relay:v1, everything else ⇒ claimed:v1.
          // (Literal capitalized key, matching the sibling X-OpenRig-Session/Relay send convention; the
          // receive side reads it case-insensitively via IDENTITY_PROVENANCE_HEADER.)
          "X-OpenRig-Provenance": identity.provenance,
        },
      });
      if (res.ok) {
        // The origin's structured success response, verbatim — no
        // optimistic local re-shaping, no local audit write.
        return c.json(res.payload as Record<string, unknown>);
      }
      switch (res.kind) {
        case "timeout":
          return fail(
            res.phase === "body"
              ? `remote action timed out: response headers arrived (HTTP ${String(res.status)}) but the body never completed`
              : `remote action timed out after ${String(REMOTE_ACTION_TIMEOUT_MS)}ms`,
            "unreachable",
            res.status,
          );
        case "network":
          return fail(res.detail, "unreachable");
        case "http":
          // The origin refused (its own validation/auth/conflict) — its
          // structured error rides through; NO fake success.
          return fail(res.detail || `HTTP ${String(res.status)}`, res.status === 401 || res.status === 403 ? "auth-failed" : "remote-error", res.status);
      }
    }
    try {
      const result = await getWriteContract(c).act({
        verb: body.verb,
        qitemId: body.qitemId,
        actorSession: identity.session, // derived (CLI) or the declared claimed-era actor (UI deferral)
        // P21 era-stamp — the resolver is the SOLE source (rail 2), never hardcoded: transport:v1 (proven
        // here) | relay:v1 (one hop away) | claimed:v1 (UI deferral, or a degraded/legacy relay marker).
        identityProvenance: recordedProvenance,

        destinationSession: body.destinationSession,
        body: body.body,
        annotation: body.annotation,
        reason: body.reason,
        decision: body.decision,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        notify: body.notify,
        auditNotes: body.auditNotes,
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // PL-005 Phase B: GET /audit — read-only browse over mission_control_actions.
  // MUST come BEFORE /views/:view-name catchall (route-order discipline
  // per PL-004 Phase A R1 lesson).
  app.get("/audit", (c) => {
    const maybeDep = <T>(value: T): T | undefined => value;
    const audit = maybeDep(getAuditBrowse(c));
    if (!audit) return c.json({ error: "audit_browse_unavailable" }, 500);
    const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
    const qitemId = nonEmpty(c.req.query("qitem_id"));
    const actionVerb = nonEmpty(c.req.query("action_verb"));
    const actorSession = nonEmpty(c.req.query("actor_session"));
    const rawSince = nonEmpty(c.req.query("since"));
    const rawUntil = nonEmpty(c.req.query("until"));
    const since = rawSince ? timeTextOf(rawSince) : undefined;
    const until = rawUntil ? timeTextOf(rawUntil) : undefined;
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const beforeId = nonEmpty(c.req.query("before_id"));
    // OPR.0.4.4.19 FR-9 — scope-approval target filters (pinned
    // audit_notes_json read path).
    const scopeTier = nonEmpty(c.req.query("scope_tier"));
    const scopeId = nonEmpty(c.req.query("scope_id"));
    const scopePath = nonEmpty(c.req.query("scope_path"));
    const approvalScope = nonEmpty(c.req.query("approval_scope"));
    try {
      const result = audit.query({ qitemId, actionVerb, actorSession, since, until, limit, beforeId, scopeTier, scopeId, scopePath, approvalScope });
      return c.json(auditQueryView(result));
    } catch (err) {
      if (err instanceof MissionControlAuditQueryError) {
        const status = err.code === "verb_unknown" ? 400 : 500;
        return c.json(
          { error: err.code, message: err.message, ...(err.details ?? {}) },
          status as 200,
        );
      }
      return c.json(
        {
          error: "audit_query_failed",
          message: err instanceof Error ? err.message : "internal error",
        },
        500,
      );
    }
  });

  // PL-005 Phase B: POST /notifications/test — synthetic notification
  // through the configured mechanism so the operator can verify before
  // relying on it.
  app.post("/notifications/test", async (c) => {
    const dispatcher = getNotificationDispatcher(c);
    if (!dispatcher) {
      return c.json(
        {
          error: "notifications_unconfigured",
          message:
            "notifications dispatcher is not wired; configure notifications.mechanism (ntfy|webhook) in daemon config and restart",
        },
        503,
      );
    }
    try {
      const result = await dispatcher.sendTest();
      return c.json(result);
    } catch (err) {
      return c.json(
        {
          error: "notification_test_failed",
          message: err instanceof Error ? err.message : "internal error",
        },
        500,
      );
    }
  });

  // GET /views/:view-name — read one of 7 views. MUST come AFTER /views,
  // /cli-capabilities, /sse, /watch, /audit literal paths.
  app.get("/views/:view-name", async (c) => {
    const viewName = c.req.param("view-name") as MissionControlViewName;
    if (!MISSION_CONTROL_VIEWS.includes(viewName)) {
      return c.json(
        {
          error: "view_unknown",
          message: `unknown view '${viewName}'; supported: ${MISSION_CONTROL_VIEWS.join(", ")}`,
          supported: [...MISSION_CONTROL_VIEWS],
        },
        404,
      );
    }
    const rawOperatorSession = c.req.query("operatorSession");
    const operatorSession = rawOperatorSession !== undefined && rawOperatorSession.length > 0 ? rawOperatorSession : undefined;
    try {
      const result = await getReadLayer(c).readView(viewName, { operatorSession });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  return app;
}
