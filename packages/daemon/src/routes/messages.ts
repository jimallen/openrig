import os from "node:os";
import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { targetNode } from "../domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../domain/node-id.js";
import { DAEMON_OUTBOX_ID_PREFIXES, SEAT_MESSAGE_ID_PREFIX } from "../domain/outbox-handler.js";
import { admitCallerOutboxId, admitRemoteEnvelope, farSendFallback } from "../domain/seat-messaging/message-admission.js";
import { crossHostMessageId, farSeatName, isCrossHostMessageId, MESSAGE_NOT_FOUND, SEAT_NOT_GATED, SEAT_UNRESOLVED, type FarDaemons } from "../domain/seat-messaging/far-daemon.js";
import { mintMessageId } from "../domain/seat-messaging/ports.js";
import { messageId } from "../domain/seat-messaging/ports.js";
import { arrivalBody, arrivalSender, envelopeLabelFromEnveloped, originOf, type HostDirectory } from "../domain/seat-messaging/reply-path.js";
import { formatNonSeatSender } from "../domain/seat-messaging/non-seat-sender.js";
import { admitRemoteMessage, isSameMessage, storedIdentityOf } from "../domain/seat-messaging/ports.js";
import { HANDED_TO_PUMP, isPumpableText, MESSAGE_MAX_BYTES, type SessionTransport } from "../domain/session-transport.js";
import { replaceKeyNotHere, requireSeatMessageId, refusedMessageId, refusedUrgent } from "./transport.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { operatorSeatName } from "./operator-seat-name.js";

const NAMES_NONE: HostDirectory = { nameFor: () => null };

function localOsUser(transport: SessionTransport): string | null {
  const fromHost = typeof transport.hostOsUser === "function" ? transport.hostOsUser() : null;
  if (fromHost) return fromHost;
  try {
    return os.userInfo().username || null;
  } catch {
    return null;
  }
}

/** How long `send-far` waits for the far accept before it says `accepted`. Over the pump's tick, so a far daemon that answers is `held` at once. */
const FAR_WAIT_MS = 8_000;
/** The executable namespaces. A sender's own minted `seat-msg-` id is what this route carries, and it is hashed into the row id. */
const REMOTE_REFUSED_PREFIXES = DAEMON_OUTBOX_ID_PREFIXES.filter((prefix) => prefix !== SEAT_MESSAGE_ID_PREFIX);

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

/** A refusal of the request as formed, or null. */
function refusedAccept(body: AcceptBody): string | null {
  const id = body.id;
  if (typeof id !== "string" || requireSeatMessageId(id)) return "id must be a message id";
  if (admitCallerOutboxId(id, "remote")) return `id may not start with ${REMOTE_REFUSED_PREFIXES.join(" or ")}`;
  if (typeof body.seat !== "string" || !body.seat) return "seat is required";
  if (typeof body.body !== "string" || !body.body) return "body is required";
  const originRefusal = admitRemoteEnvelope({ messageClass: body.class, originHost: body.origin?.host, originSender: body.origin?.sender });
  if (originRefusal === "invalid_class") return "class must be content or nudge: lifecycle text and commands stay on their own daemon";
  if (body.urgency !== undefined && body.urgency !== "urgent" && body.urgency !== "routine") return "urgency must be urgent or routine";
  if (originRefusal === "invalid_origin_host") return "origin.host is required";
  if (originRefusal === "invalid_origin_sender") return "origin.sender must be `unknown` or a seat of origin.host";
  if (!isPumpableText(body.body)) return "this text cannot be carried by the pump";
  return null;
}

/**
 * Seat Messaging across hosts (S4 design, section 2). `/accept` is the far daemon's half: it commits a row and leaves it to the far pump. `/send-far`
 * is the sender's half: `rig send --host` posts here, to its own daemon, and the local pump owns the one hop. Like every /api route it is reached only
 * by a trusted peer (the peer-trust gate, workspaces-06u5).
 */
/** The From line of a content arrival names its host as this host knows it, and its reply line is a command that works here or says there is none
 *  (workspaces-o9o.16). `hosts` is this host's registry; without one, an arrival rides exactly as the sender wrote it. */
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
    const refusal = refusedAccept(body);
    if (refusal) return c.json({ error: refusal, code: "invalid_accept" }, 400);
    if (bound && (typeof body.targetNodeId !== "string" || !body.targetNodeId)) return c.json({ error: "targetNodeId is required", code: "invalid_accept" }, 400);
    const accept = body as { id: string; seat: string; body: string; class: "content" | "nudge"; origin: { host: string; sender: string; label?: unknown }; urgency?: "urgent" | "routine" };
    const id = crossHostMessageId(accept.origin.host, accept.id);
    const isKnownSeat = (name: string) => (typeof transport.isKnownSeat === "function" ? transport.isKnownSeat(name) : false);
    const existing = c.get("outboxHandler")?.getById(id);
    const acceptOrigin = originOf(accept.origin.host, accept.origin.sender, accept.body, accept.origin.label, isKnownSeat);
    const resolvedSender = accept.origin.sender === "unknown"
      ? (acceptOrigin ? arrivalSender(existing?.senderSession, acceptOrigin, opts?.hosts ?? NAMES_NONE, isKnownSeat)
        : formatNonSeatSender({ host: opts?.hosts?.nameFor(accept.origin.host) ?? accept.origin.host, isKnownSeat }))
      : accept.origin.sender;
    const decision = await admitRemoteMessage({ existing, bound, targetNodeId: typeof body.targetNodeId === "string" ? body.targetNodeId : undefined }, {
      identity: () => ({
        sender: resolvedSender, destination: { kind: "seat", seat: accept.seat }, body: arrivedText(c, id, accept, opts?.hosts, isKnownSeat),
        messageClass: accept.class, ...(bound ? { targetNode: { nodeId: mintNodeId(body.targetNodeId as string), required: true } } : {}),
      }),
      resolve: () => transport.resolveSessions({ session: accept.seat }),
      takes: (seat) => handOff.takes(seat),
      targetAtAdmission: (seat) => handOff.targetAtAdmission(seat),
      send: (seat) => {
        const isNonSeat = accept.origin.sender === "unknown";
        return transport.send(seat, arrivedText(c, id, accept, opts?.hosts, isKnownSeat), {
          deliveryId: id,
          actorSession: isNonSeat ? null : accept.origin.sender,
          senderDisplay: isNonSeat ? resolvedSender : null,
          messageClass: accept.class, lane: 2, auditPointer: `cross-host:${accept.origin.host}:${accept.id}`,
          ...(accept.urgency === "urgent" ? { urgency: "urgent" as const } : {}),
          ...(bound ? { admissionNodeId: mintNodeId(body.targetNodeId as string) } : {}),
        });
      },
    });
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
    const handOff = transport.messageHandOff;
    const body: { host?: unknown; session?: unknown; text?: unknown; deliveryId?: unknown; waitMs?: unknown; urgent?: unknown; replaceKey?: unknown } = await c.req.json<{ host?: unknown; session?: unknown; text?: unknown; deliveryId?: unknown; waitMs?: unknown; urgent?: unknown; replaceKey?: unknown }>().catch(() => ({}));
    const { host, session, text } = body;
    if (typeof host !== "string" || typeof session !== "string" || typeof text !== "string" || !host || !session || !text) return c.json({ error: "Missing required fields: host, session, text" }, 400);
    const idRefusal = refusedMessageId(body.deliveryId);
    if (idRefusal) return c.json({ ok: false, reason: "invalid_delivery_id", error: idRefusal }, 400);
    const urgentRefusal = refusedUrgent(body.urgent);
    if (urgentRefusal) return c.json(urgentRefusal, 400);
    // workspaces-eb1z.2: the key does not cross hosts (the Supersession's scope is the sender's own daemon).
    const keyHere = replaceKeyNotHere(body.replaceKey, "a cross-host send");
    if (keyHere) return c.json(keyHere, 400);
    const legacy = (reason: string, unbound = false) => c.json({ outcome: "far_legacy", reason, ...(unbound ? { binding: "far_unbound" } : {}) });
    const far = opts?.far;
    const farFallback = farSendFallback({ pumpAvailable: !!(handOff && far?.selfHost), textPumpable: isPumpableText(text) && Buffer.byteLength(text) <= MESSAGE_MAX_BYTES });
    if (farFallback === "pump_off" || !handOff || !far?.selfHost) return legacy("this daemon's message pump is off");
    if (farFallback === "text_unpumpable") return legacy("this text cannot be carried by the pump");
    const sender = transportSenderSession(c);
    const isKnownSeat = (name: string) => (typeof transport.isKnownSeat === "function" ? transport.isKnownSeat(name) : false);
    const attributedSender = sender ?? formatNonSeatSender({
      label: envelopeLabelFromEnveloped(text) ?? operatorSeatName(c),
      host: opts?.hosts?.nameFor(far.selfHost) ?? far.selfHost,
      osUser: localOsUser(transport),
      isKnownSeat,
    });
    const old = typeof body.deliveryId === "string" ? c.get("outboxHandler")?.getById(body.deliveryId) : undefined;
    if (old) {
      // workspaces-865n: the one rule; a far send is named by its host and the seat asked for there.
      const stored = storedIdentityOf(old);
      if (!stored || !isSameMessage(stored, { sender: attributedSender, destination: { kind: "far", host, requestedSeat: session }, body: text, messageClass: "content" })) {
        return c.json({ ok: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." }, 409);
      }
      const state = c.get("seatMessages")?.outcomeOf(messageId(old.outboxId)) ?? "unknown";
      if (state === "undeliverable") return c.json({ ok: false, reason: "message_already_ended", messageId: old.outboxId, host }, 409);
      if (state === "unknown") return c.json({ ok: false, reason: "message_already_ended", messageId: old.outboxId, host }, 409);
      if (state === "unverifiable") return c.json({ outcome: "unverifiable", messageId: old.outboxId, host });
      return c.json({ outcome: state === "received" ? "received" : "accepted", messageId: old.outboxId, host,
        ...(body.urgent === true && far.takeUrgencyAcknowledgement(host, old.outboxId) ? { urgency: "urgent" as const } : {}),
        ...(old.farBindingMode ? { binding: old.farBindingMode } : {}) });
    }
    const answer = await far.boundTarget(host, session);
    if (answer.kind === "unavailable") return c.json({ ok: false, reason: "far_unreachable", error: `The destination host ${host} is not answering; the message was not accepted.` }, 503);
    if (answer.kind === "no") return c.json({ ok: false, reason: "far_target_unavailable", error: `The destination ${session} on ${host} has no uniquely bound, gated node; the message was not accepted.` }, 409);
    if (answer.kind === "legacy") {
      const capability = await far.capability(host);
      if (capability === "unknown") return c.json({ ok: false, reason: "far_unreachable", error: `The destination host ${host} is not answering; the message was not accepted.` }, 503);
      if (capability === "legacy") return legacy(`${host} has no accept route (far_unbound)`, true);
    }
    const legacyAnswer = answer.kind === "legacy" ? await far.seatAnswer(host, session) : null;
    if (legacyAnswer?.kind === "unreachable") return c.json({ ok: false, reason: "far_unreachable", error: `The destination host ${host} is not answering; the message was not accepted.` }, 503);
    if (legacyAnswer?.kind === "no") return legacy(`${session} on ${host} has no gate (far_unbound)`, true);
    const remoteSeat = answer.kind === "bound" ? answer.seat : legacyAnswer?.kind === "takes" ? legacyAnswer.seat : session;
    const seat = farSeatName(host, remoteSeat);
    const id = typeof body.deliveryId === "string" ? body.deliveryId : mintMessageId();
    const accepted = handOff.accept({
      id: messageId(id), seat, body: text, sender: attributedSender, identityProvenance: sender ? "transport:v1" : "origin-unknown:v1", messageClass: "content", lane: 2,
      ...(body.urgent === true ? { urgency: "urgent" as const } : {}),
      farRequestedSeat: session,
      ...(answer.kind === "bound" ? { requireTargetNode: true } : {}),
      ...(answer.kind === "legacy" ? { farBindingMode: "far_unbound" as const } : {}),
    }, answer.kind === "bound" ? targetNode.node(answer.nodeId) : targetNode.noLocalNode());
    if (accepted.kind === "conflict") return c.json({ ok: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." }, 409);
    if (accepted.kind === "ambiguous") return c.json({ ok: false, reason: "seat_identity_ambiguous", error: accepted.reason }, 409);
    const waitMs = typeof body.waitMs === "number" ? Math.min(Math.max(body.waitMs, 0), FAR_WAIT_MS) : FAR_WAIT_MS;
    const outcome = accepted.kind === "ended" ? (accepted.received ? "received" : accepted.unverifiable ? "unverifiable" : "undeliverable") : await handOff.awaitReceived(messageId(id), waitMs);
    if (outcome === "undeliverable") return c.json({ ok: false, reason: "message_already_ended", messageId: id, host }, 409);
    if (outcome === "unverifiable") return c.json({ outcome: "unverifiable", messageId: id, host });
    const urgency = body.urgent === true && far.takeUrgencyAcknowledgement(host, id) ? { urgency: "urgent" as const } : {};
    if (outcome === "received") return c.json({ outcome: "received", messageId: id, host, ...urgency, ...(answer.kind === "legacy" ? { binding: "far_unbound" } : {}) });
    return c.json({ outcome: c.get("seatMessages")?.headOf(seat)?.pauseReason === "far_held" ? "held" : "accepted", messageId: id, host,
      ...urgency,
      ...(answer.kind === "legacy" ? { binding: "far_unbound" } : {}) });
  });

  return router;
}

/** A content arrival restamped for this host; a nudge, or a daemon with no registry port, keeps the sender's text. */
function arrivedText(
  c: Context,
  id: string,
  accept: { body: string; class: "content" | "nudge"; origin: { host: string; sender: string; label?: unknown } },
  hosts: HostDirectory | undefined,
  isKnownSeat: (name: string) => boolean,
): string {
  if (!hosts || accept.class !== "content") return accept.body;
  const origin = originOf(accept.origin.host, accept.origin.sender, accept.body, accept.origin.label, isKnownSeat);
  if (!origin) return accept.body;
  return arrivalBody(c.get("outboxHandler")?.getById(id)?.body, accept.body, origin, hosts);
}
