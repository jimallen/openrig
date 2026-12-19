import os from "node:os";
import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { nodeId as mintNodeId } from "../domain/node-id.js";
import { crossHostMessageId, isCrossHostMessageId, MESSAGE_NOT_FOUND, SEAT_NOT_GATED, SEAT_UNRESOLVED, type FarDaemons } from "../domain/seat-messaging/far-daemon.js";
import { sendFarMessage } from "../domain/seat-messaging/far-send.js";
import { admitRemoteMessageArrival, messageId, type HostDirectory } from "../domain/seat-messaging/ports.js";
import { HANDED_TO_PUMP, type SessionTransport } from "../domain/session-transport.js";
import { replaceKeyNotHere, requireSeatMessageId, refusedUrgent } from "./transport.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { operatorSeatName } from "./operator-seat-name.js";

function localOsUser(transport: SessionTransport): string | null {
  const fromHost = typeof transport.hostOsUser === "function" ? transport.hostOsUser() : null;
  if (fromHost) return fromHost;
  try {
    return os.userInfo().username || null;
  } catch {
    return null;
  }
}

function transportOf(c: Context): SessionTransport {
  const transport = c.get("sessionTransport");
  if (!transport) throw new Error("sessionTransport is not wired into this app");
  return transport;
}

interface AcceptBody {
  id?: unknown;
  seat?: unknown;
  body?: unknown;
  class?: unknown;
  origin?: { host?: unknown; sender?: unknown; label?: unknown } | null;
  /** The sender's urgency (workspaces-45hp), in the pump's own words. Absent: routine, as from a build older than it. */
  urgency?: unknown;
  targetNodeId?: unknown;
}

/** Thin HTTP wire-shape refusal for `/accept` and `/accept-bound`. Reserved-prefix and envelope-origin
 *  invariants are enforced in `admitRemoteMessageArrival` (`domain/seat-messaging/remote-acceptance.ts`). */
function refusedAcceptWireShape(body: AcceptBody): string | null {
  if (typeof body.id !== "string" || requireSeatMessageId(body.id)) return "id must be a message id";
  if (typeof body.seat !== "string" || !body.seat) return "seat is required";
  if (typeof body.body !== "string" || !body.body) return "body is required";
  if (body.urgency !== undefined && body.urgency !== "urgent" && body.urgency !== "routine") return "urgency must be urgent or routine";
  return null;
}

/**
 * Seat Messaging across hosts (S4 design, section 2). `/accept` is the far daemon's half: it commits a row and leaves it to the far pump. `/send-far`
 * is the sender's half: `rig send --host` posts here, to its own daemon, and the local pump owns the one hop. Like every /api route it is reached only
 * by a trusted peer (the peer-trust gate, workspaces-06u5).
 */
export function messageRoutes(opts?: { far?: FarDaemons | undefined; hosts?: HostDirectory | undefined }): Hono {
  const router = createRouteApp();

  /** Whether this daemon's pump would carry a message to `seat`, under the name it knows it by. */
  router.get("/takes", async (c) => {
    const transport = transportOf(c);
    const seat = c.req.query("seat");
    if (!seat) return c.json({ error: "seat is required" }, 400);
    const resolved = await transport.resolveSessions({ session: seat });
    if (!resolved.ok && resolved.code === "unavailable") return c.json({ error: resolved.error, code: resolved.code }, 503);
    const name = resolved.ok ? resolved.sessions[0]?.sessionName : undefined;
    return c.json(name && transport.messageHandOff?.takes(name) ? { takes: true, seat: name } : { takes: false });
  });

  /** Resolve the destination-owned node before a far sender accepts a durable row. */
  router.get("/accept-bound", async (c) => {
    const transport = transportOf(c);
    const handOff = transport.messageHandOff;
    const requested = c.req.query("seat");
    if (!requested || !handOff) return c.json({ takes: false });
    const resolved = await transport.resolveSessions({ session: requested });
    if (!resolved.ok && resolved.code === "unavailable") return c.json({ error: resolved.error, code: resolved.code }, 503);
    if (!resolved.ok || !resolved.sessions[0]) return c.json({ takes: false });
    const seat = resolved.sessions[0].sessionName;
    if (!handOff.takes(seat)) return c.json({ takes: false });
    try {
      const target = handOff.targetAtAdmission(seat);
      return target.kind === "node" ? c.json({ seat, nodeId: target.nodeId }) : c.json({ takes: false });
    } catch { return c.json({ takes: false }); }
  });

  /** Idempotent on (origin host, id): a repeat answers the same and changes nothing, even after the message arrived. */
  const acceptMessage = async (c: Context) => {
    const bound = c.req.path.endsWith("/accept-bound");
    const transport = transportOf(c);
    const handOff = transport.messageHandOff;
    if (!handOff) return c.json({ error: "This daemon's message pump is off.", code: "messaging_off" }, 503);
    const body: AcceptBody = await c.req.json<AcceptBody>().catch(() => ({}));
    const wireRefusal = refusedAcceptWireShape(body);
    if (wireRefusal) return c.json({ error: wireRefusal, code: "invalid_accept" }, 400);
    const remoteId = typeof body.id === "string" ? body.id : "";
    const targetSeat = typeof body.seat === "string" ? body.seat : "";
    const rawBody = typeof body.body === "string" ? body.body : "";
    const originHost = typeof body.origin?.host === "string" ? body.origin.host : "";
    const messageClass = body.class === "nudge" ? "nudge" : "content";
    const id = originHost ? crossHostMessageId(originHost, remoteId) : "";
    const existing = id ? c.get("outboxHandler")?.getById(id) : undefined;
    const isKnownSeat = (name: string) => (typeof transport.isKnownSeat === "function" ? transport.isKnownSeat(name) : false);
    const targetNodeId = typeof body.targetNodeId === "string" && body.targetNodeId ? body.targetNodeId : undefined;

    const decision = await admitRemoteMessageArrival(
      {
        remoteId,
        seat: targetSeat,
        body: rawBody,
        messageClass: body.class,
        origin: body.origin,
        existing,
        bound: bound && targetNodeId !== undefined,
        targetNodeId,
        hosts: opts?.hosts,
        isKnownSeat,
      },
      {
        resolve: () => transport.resolveSessions({ session: targetSeat }),
        takes: (seat) => handOff.takes(seat),
        targetAtAdmission: (seat) => handOff.targetAtAdmission(seat),
        send: (seat, framed) => transport.send(seat, framed.body, {
          deliveryId: framed.id,
          daemonIdAuthority: framed.daemonIdAuthority,
          actorSession: framed.actorSession,
          senderDisplay: framed.senderDisplay,
          messageClass,
          lane: 2,
          auditPointer: `cross-host:${originHost}:${remoteId}`,
          ...(body.urgency === "urgent" ? { urgency: "urgent" as const } : {}),
          ...(bound && targetNodeId !== undefined ? { admissionNodeId: mintNodeId(targetNodeId) } : {}),
        }),
      },
    );
    if (decision.kind === "reserved_id") return c.json({ error: "id may not start with wake-intent- or guard-", code: "invalid_accept" }, 400);
    if (decision.kind === "text_unpumpable") return c.json({ error: "this text cannot be carried by the pump", code: "invalid_accept" }, 400);
    if (decision.kind === "message_too_large") return c.json({ error: "Message exceeds maximum size limit.", code: "message_too_large" }, 413);
    if (decision.kind === "invalid_envelope") {
      const msg = decision.reason === "invalid_class"
        ? "class must be content or nudge: lifecycle text and commands stay on their own daemon"
        : decision.reason === "invalid_origin_host"
          ? "origin.host is required"
          : "origin.sender must be `unknown` or a seat of origin.host";
      return c.json({ error: msg, code: "invalid_accept" }, 400);
    }
    if (bound && targetNodeId === undefined) return c.json({ error: "targetNodeId is required", code: "invalid_accept" }, 400);
    if (decision.kind === "replay") return c.json({ ok: true, id, urgency: decision.urgency });
    if (decision.kind === "identity_conflict") return c.json({ error: "The message id already names different content or target identity.", code: "delivery_identity_conflict" }, 409);
    if (decision.kind === "unbound") return c.json({ error: "far_unbound: a first remote acceptance requires the original target node", code: "far_unbound" }, 409);
    if (decision.kind === "resolution_failed") {
      if (decision.code === "unavailable") return c.json({ error: decision.error, code: decision.code }, 503);
      return decision.code === "ambiguous" ? c.json({ error: decision.error, code: SEAT_UNRESOLVED }, 409) : c.json({ error: `${SEAT_UNRESOLVED}: ${decision.error}`, code: SEAT_UNRESOLVED }, 404);
    }
    if (decision.kind === "not_gated") return c.json({ error: `${SEAT_NOT_GATED}: ${decision.seat} has no gate, so nothing could confirm a message to it.`, code: SEAT_NOT_GATED }, 409);
    if (decision.kind === "target_ambiguous") return c.json({ error: "Destination identity is ambiguous", code: "seat_identity_ambiguous" }, 409);
    if (decision.kind === "target_replaced") return c.json({ error: "target_replaced: Destination node has changed", code: "target_replaced" }, 409);
    const result = decision.outcome;
    if (result.reason === HANDED_TO_PUMP || result.reason === "message_already_ended") {
      const stored = c.get("outboxHandler")?.getById(id);
      return c.json({ ok: true, id, ...(stored ? { urgency: stored.urgency } : {}) });
    }
    if (result.reason === "delivery_identity_conflict") return c.json({ error: result.error, code: result.reason }, 409);
    return c.json({ error: result.error ?? "The message was not accepted.", code: result.reason ?? "not_accepted" }, result.reason === "message_too_large" ? 413 : 400);
  };
  router.post("/accept", acceptMessage);
  router.post("/accept-bound", acceptMessage);

  /** The sender's daemon asks for the row whose id it derived. State only: the text stays on the row. */
  router.get("/:id", (c) => {
    const seatMessages = c.get("seatMessages");
    if (!seatMessages) return c.json({ error: "Outbox unavailable" }, 503);
    const id = c.req.param("id");
    const state = isCrossHostMessageId(id) ? seatMessages.outcomeOf(messageId(id)) : "unknown";
    return state === "unknown" ? c.json({ error: MESSAGE_NOT_FOUND }, 404) : c.json({ id, state });
  });

  /** `far_legacy` commits nothing and sends nothing: the caller runs today's path, and tells its sender that path is at most once. */
  router.post("/send-far", async (c) => {
    const transport = transportOf(c);
    const body: { host?: unknown; session?: unknown; text?: unknown; deliveryId?: unknown; waitMs?: unknown; urgent?: unknown; replaceKey?: unknown } = await c.req.json<{ host?: unknown; session?: unknown; text?: unknown; deliveryId?: unknown; waitMs?: unknown; urgent?: unknown; replaceKey?: unknown }>().catch(() => ({}));
    const { host, session, text } = body;
    if (typeof host !== "string" || typeof session !== "string" || typeof text !== "string" || !host || !session || !text) {
      return c.json({ error: "Missing required fields: host, session, text" }, 400);
    }
    if (body.deliveryId !== undefined && typeof body.deliveryId !== "string") {
      return c.json({ ok: false, reason: "invalid_delivery_id", error: "deliveryId must be 1-128 characters of letters, digits, '.', '_', ':' or '-', starting with a letter or digit. No text was sent." }, 400);
    }
    const urgentRefusal = refusedUrgent(body.urgent);
    if (urgentRefusal) return c.json(urgentRefusal, 400);
    // workspaces-eb1z.2: the key does not cross hosts (the Supersession's scope is the sender's own daemon).
    const keyHere = replaceKeyNotHere(body.replaceKey, "a cross-host send");
    if (keyHere) return c.json(keyHere, 400);

    const outcome = await sendFarMessage(
      {
        host,
        session,
        text,
        deliveryId: typeof body.deliveryId === "string" ? body.deliveryId : undefined,
        waitMs: typeof body.waitMs === "number" ? body.waitMs : undefined,
        urgent: body.urgent === true,
        senderSession: transportSenderSession(c),
        operatorLabel: operatorSeatName(c),
        osUser: localOsUser(transport),
      },
      {
        handOff: transport.messageHandOff,
        far: opts?.far,
        hosts: opts?.hosts,
        outbox: c.get("outboxHandler"),
        seatMessages: c.get("seatMessages"),
        isKnownSeat: (name) => (typeof transport.isKnownSeat === "function" ? transport.isKnownSeat(name) : false),
      },
    );

    switch (outcome.kind) {
      case "invalid_delivery_id":
        return c.json({ ok: false, reason: "invalid_delivery_id", error: outcome.error }, 400);
      case "far_legacy":
        return c.json({ outcome: "far_legacy", reason: outcome.reason, ...(outcome.unbound ? { binding: "far_unbound" } : {}) });
      case "identity_conflict":
        return c.json({ ok: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." }, 409);
      case "already_ended":
        return c.json({ ok: false, reason: "message_already_ended", messageId: outcome.messageId, host: outcome.host }, 409);
      case "far_unreachable":
        return c.json({ ok: false, reason: "far_unreachable", error: `The destination host ${outcome.host} is not answering; the message was not accepted.` }, 503);
      case "far_target_unavailable":
        return c.json({ ok: false, reason: "far_target_unavailable", error: `The destination ${outcome.session} on ${outcome.host} has no uniquely bound, gated node; the message was not accepted.` }, 409);
      case "seat_identity_ambiguous":
        return c.json({ ok: false, reason: "seat_identity_ambiguous", error: outcome.reason }, 409);
      case "unverifiable":
        return c.json({ outcome: "unverifiable", messageId: outcome.messageId, host: outcome.host });
      case "received":
      case "accepted":
      case "held":
        return c.json({
          outcome: outcome.kind,
          messageId: outcome.messageId,
          host: outcome.host,
          ...(outcome.urgency ? { urgency: outcome.urgency } : {}),
          ...(outcome.binding ? { binding: outcome.binding } : {}),
        });
    }
  });

  return router;
}
