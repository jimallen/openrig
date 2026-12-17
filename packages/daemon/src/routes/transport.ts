import os from "node:os";
import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { interactionWaitRefusal, type SessionTransport, type TargetSpec } from "../domain/session-transport.js";
import { actingSenderSession, transportSenderSession, unprovenSeatRefusal } from "./require-sender-identity.js";
import { DAEMON_OUTBOX_ID_PREFIXES, OutboxHandlerError } from "../domain/outbox-handler.js";
import { admitCallerOutboxId, admitReplaceKeySender } from "../domain/seat-messaging/message-admission.js";
import { mintMessageId } from "../domain/seat-messaging/ports.js";
import { messageId } from "../domain/seat-messaging/ports.js";
import { arrivalBody, arrivalSender, envelopeLabelFromEnveloped, originOf, restampLocalSpoofedEnvelope, type HostDirectory } from "../domain/seat-messaging/reply-path.js";
import { formatNonSeatSender, nonSeatEnvelopeLines } from "../domain/seat-messaging/non-seat-sender.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { operatorSeatName } from "./operator-seat-name.js";
import { mayAccessSeatMessages } from "../domain/seat-messaging/redelivery-cancel.js";
import { ReplaceKeyError, replaceKeyOf, type ReplaceKey } from "../domain/seat-messaging/replace-key.js";
import { setOff } from "../domain/active-occupant.js";
import { instantOf } from "../domain/time-values.js";

const NAMES_NONE: HostDirectory = { nameFor: () => null };

function localHostName(hosts?: HostDirectory): string {
  const selfId = getSelfHostId();
  if (selfId) return hosts?.nameFor(selfId) ?? selfId;
  try {
    const h = os.hostname().split(".")[0];
    if (h) return h;
  } catch { /* fallback below */ }
  return "local";
}

function localOsUser(transport: SessionTransport): string | null {
  const fromHost = typeof transport.hostOsUser === "function" ? transport.hostOsUser() : null;
  if (fromHost) return fromHost;
  try {
    return os.userInfo().username || null;
  } catch {
    return null;
  }
}

// S2 (OPR.0.5.4.3) — the sender-side half of two-ended honesty: appended to any
// unattributed delivery's success payload and surfaced by the CLI renderers.
// Held to the S1 truthfulness bar for a success payload: what happened, what the
// recipient cannot know, and the concrete fix (sign).
const UNKNOWN_SENDER_NOTICE =
  "Delivered without sender identity: this request carried no X-OpenRig-Session header, so your recipient has no way of knowing who sent it. Follow up and sign it — send from a seat shell (the header stamps automatically) or state your identity in the message body.";

/** A caller's message id reaches a native marker (`[openrig-msg <id>:<nonce>]`), so it is held to that marker's alphabet. */
const CALLER_MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** True when `id` is outside the marker alphabet. */
export function requireSeatMessageId(id: string): boolean {
  return !CALLER_MESSAGE_ID.test(id);
}

/** `urgent` is the sender's own word, a boolean (workspaces-mn5k). One check for every route that takes it: the single send, the fan-out and
 *  the cross-host send-far (workspaces-45hp). */
export function refusedUrgent(urgent: unknown): { ok: false; reason: "invalid_urgent"; error: string } | null {
  return urgent !== undefined && typeof urgent !== "boolean" ? { ok: false, reason: "invalid_urgent", error: "urgent must be true or false. No text was sent." } : null;
}

/** Why a caller may not name this id, or null. A daemon prefix is refused because the row now commits before the send: a caller's
 *  `wake-intent-x` left pending would be executed by the boot drain. */
export function refusedMessageId(id: unknown): string | null {
  if (id === undefined) return null;
  if (typeof id !== "string" || !CALLER_MESSAGE_ID.test(id)) return "deliveryId must be 1-128 characters of letters, digits, '.', '_', ':' or '-', starting with a letter or digit. No text was sent.";
  if (admitCallerOutboxId(id)) return `deliveryId may not start with a daemon-reserved prefix (${DAEMON_OUTBOX_ID_PREFIXES.join(", ")}). No text was sent.`;
  return null;
}

/** A route's answer to a body that cannot be sent as written: 400, nothing sent. */
interface BodyRefusal { ok: false; reason: string; error: string }

/**
 * workspaces-eb1z.2: `rig send --replace-key` (the Supersession, workspaces-eb1z.1). The key is minted here, at the route, the
 * anti-corruption point: past it nothing holds the bare string. Absent, it is undefined; anything that is not a valid key refuses the send.
 */
export function replaceKeyFromBody(raw: unknown): { key: ReplaceKey | undefined } | { refusal: BodyRefusal } {
  if (raw === undefined) return { key: undefined };
  if (typeof raw !== "string") return { refusal: { ok: false, reason: "invalid_replace_key", error: "replaceKey must be a string. No text was sent." } };
  try {
    return { key: replaceKeyOf(raw) };
  } catch (error) {
    if (error instanceof ReplaceKeyError) return { refusal: { ok: false, reason: "invalid_replace_key", error: `${error.message} No text was sent.` } };
    throw error;
  }
}

/** A replace key's scope is its sender. A send with no seat identity records "unknown", which every unsigned sender shares, so one could
 *  replace another's message: the key is refused rather than scoped to nobody in particular. */
export const REPLACE_KEY_NEEDS_SENDER: BodyRefusal = {
  ok: false, reason: "replace_key_needs_sender",
  error: "A replace key needs the sender's seat identity (the X-OpenRig-Session header a seat shell stamps): an unsigned send has no sender of its own, so its key could replace another unsigned sender's message. Send from a seat shell. No text was sent.",
};

/** A route that cannot honour a key refuses a body that carries one, rather than ignore it (the Supersession's rule 5). */
export function replaceKeyNotHere(raw: unknown, where: string): BodyRefusal | null {
  return raw === undefined ? null : { ok: false, reason: "replace_key_unsupported", error: `A replace key applies only to a single local send (${setOff("rig send <seat> --replace-key")}); ${where} cannot honour one. No text was sent.` };
}

/** Recorded as `retired_by` when the close came from a shell with no seat identity (no X-OpenRig-Session header). */
export const UNATTRIBUTED_OPERATOR = "operator (no seat identity)";

function requireSessionTransport(c: Context): SessionTransport {
  const transport = c.get("sessionTransport");
  if (!transport) throw new Error("sessionTransport is not wired");
  return transport;
}

/** `hosts` names other hosts for a cross-host send that states its origin (workspaces-o9o.16); without it, text rides as the sender wrote it. */
export function transportRoutes(opts?: { hosts?: HostDirectory }): Hono {
  const router = createRouteApp();

  router.post("/send", async (c) => {
    const body = await c.req.json<{
      session?: string;
      deliveryId?: string;
      text?: string;
      verify?: boolean;
      force?: boolean;
      waitForIdleMs?: number;
      dangerouslyInteract?: boolean;
      reason?: string;
      actorSession?: string | null;
      submitOnly?: boolean;
      expectedStagedText?: string;
      expectedStagedLineCount?: number;
      /** A cross-host send's origin, as `/api/messages/accept` takes it: the sending host's own id and its seat, or `unknown`. */
      origin?: { host?: unknown; sender?: unknown; label?: unknown } | null;
      /** `rig send --urgent` (workspaces-mn5k): the sender names it; nothing else makes a message urgent. */
      urgent?: unknown;
      /** `rig send --replace-key` (workspaces-eb1z.2): the sender's earlier message under this key that has not departed is superseded. */
      replaceKey?: unknown;
    }>();

    // submitOnly (mechanics-gate fix d9b3989a) sends NO text — the Enter-only retry for staged
    // content; every other send still requires text.
    if (!body.session || (!body.text && !body.submitOnly)) {
      return c.json({ error: "Missing required fields: session, text" }, 400);
    }
    const urgentRefusal = refusedUrgent(body.urgent);
    if (urgentRefusal) return c.json(urgentRefusal, 400);
    const idRefusal = refusedMessageId(body.deliveryId);
    if (idRefusal) return c.json({ ok: false, reason: "invalid_delivery_id", error: idRefusal }, 400);
    const keyRead = replaceKeyFromBody(body.replaceKey);
    if ("refusal" in keyRead) return c.json(keyRead.refusal, 400);
    // Keep the existing refusal precedence; the domain enforces the same rule for every caller.
    const optionRefusal = interactionWaitRefusal(body);
    if (optionRefusal) return c.json(optionRefusal, 400);
    // The override must carry a reason for the audit record.
    if (body.dangerouslyInteract && (!body.reason || body.reason.trim().length === 0)) {
      return c.json({
        ok: false,
        reason: "dangerously_interact_requires_reason",
        error: "--dangerously-interact requires --reason explaining why the prompt is being driven. No text was sent.",
      }, 400);
    }
    if (body.waitForIdleMs !== undefined) {
      if (body.force) {
        return c.json({
          ok: false,
          reason: "invalid_wait_for_idle",
          error: "--wait-for-idle cannot be combined with force. No text was sent.",
        }, 400);
      }
      if (typeof body.waitForIdleMs !== "number" || !Number.isFinite(body.waitForIdleMs) || body.waitForIdleMs <= 0) {
        return c.json({
          ok: false,
          reason: "invalid_wait_for_idle",
          error: "waitForIdleMs must be a positive number. No text was sent.",
        }, 400);
      }
    }

    // P21 I4 + S2 (OPR.0.5.4.3): the actor (the --dangerously-interact override AUDIT actor) is
    // DERIVED from the transport header, never body.actorSession. A body claim that DIFFERS is
    // simply SUPERSEDED, never a refusal: the wire decides the actor and the body never does
    // (PM ruling (A), 2026-08-11 — see require-sender-identity.ts:16-22). An ABSENT header no
    // longer refuses (founder descope, S2): a spoofer defeats a refusal by adding a header, so
    // the 401 only ever stopped honest uncounted callers. Instead the send DELIVERS, the
    // already-nullable audit actor records null (projected "unknown"), and the response carries
    // the sign-it notice below.
    const derivedActor = transportSenderSession(c) ?? null;
    if (admitReplaceKeySender({ hasKey: keyRead.key !== undefined, sender: derivedActor })) return c.json(REPLACE_KEY_NEEDS_SENDER, 400);

    // Check for ambiguity first
    const transport = requireSessionTransport(c);
    const resolved = await transport.resolveSessions({ session: body.session });
    if (!resolved.ok) {
      const status = resolved.code === "unavailable" ? 503 : resolved.code === "ambiguous" ? 409 : 404;
      return c.json({ ok: false, error: resolved.error }, status);
    }

    // The row commits inside transport.send, before any write, and every send from here is settled there. The id is the answer's:
    // a repeat under it is the same message.
    const messageId = body.submitOnly ? undefined : body.deliveryId ?? mintMessageId();
    const isKnownSeat = (name: string) => (typeof transport.isKnownSeat === "function" ? transport.isKnownSeat(name) : false);
    const nonSeatOrigin = !derivedActor && body.origin
      ? originOf(body.origin.host, body.origin.sender, body.text ?? "", body.origin.label, isKnownSeat)
      : null;
    const localHost = localHostName(opts?.hosts);
    const osUser = localOsUser(transport);
    const opLabel = operatorSeatName(c);
    const prior = messageId ? c.get("outboxHandler")?.getById(messageId) : undefined;
    const senderDisplay = derivedActor
      ? null
      : nonSeatOrigin && !nonSeatOrigin.seat
        ? arrivalSender(prior?.senderSession, nonSeatOrigin, opts?.hosts ?? NAMES_NONE, isKnownSeat)
        : formatNonSeatSender({
            label: envelopeLabelFromEnveloped(body.text ?? "") ?? opLabel,
            host: localHost,
            osUser,
            isKnownSeat,
          });
    const deliveredText = arrivalText(c, opts?.hosts, messageId, body, {
      derivedActor,
      localHost,
      osUser,
      operatorLabel: opLabel,
      isKnownSeat,
    });
    const result = await transport.send(body.session, deliveredText, {
      deliveryId: messageId,
      verify: body.verify,
      force: body.force,
      waitForIdleMs: body.waitForIdleMs,
      dangerouslyInteract: body.dangerouslyInteract,
      reason: body.reason,
      actorSession: derivedActor, // transport-derived, never the body claim
      senderDisplay,
      // Mechanics-gate fix (d9b3989a): the walk retry's bare-Enter mode, guarded in the
      // transport by the expected-staged-text precheck.
      submitOnly: body.submitOnly,
      expectedStagedText: body.expectedStagedText,
      expectedStagedLineCount: body.expectedStagedLineCount,
      ...(body.urgent === true ? { urgency: "urgent" as const } : {}),
      ...(keyRead.key !== undefined ? { replaceKey: keyRead.key } : {}),
    });

    const stored = messageId ? c.get("outboxHandler")?.getById(messageId) : null;
    const answer = messageId ? { ...result, messageId, ...(stored ? { urgency: stored.urgency } : {}) } : result;
    if (result.outcome === "retained") return c.json(answer);

    if (!result.ok) {
      const statusMap: Record<string, number> = {
        typing_guard_enabled: 409,
        guard_target_unknown: 409,
        guard_target_changed: 409,
        delivery_identity_conflict: 409,
        // workspaces-eb1z.2 / workspaces-d8uw2 (F502): missing sender is a request-formation 400; non-pump target is a target-state 409.
        replace_key_needs_sender: 400,
        replace_key_unsupported: 409,
        message_not_recorded: 500,
        empty_message: 400,
        message_too_large: 413,
        message_already_ended: 409,
        retained_quota_full: 409,
        session_missing: 404,
        tmux_unavailable: 503,
        transport_unavailable: 409,
        mid_work: 409,
        invalid_wait_for_idle: 400,
        invalid_dangerously_interact: 400,
        dangerously_interact_requires_reason: 400,
        wait_for_idle_timeout: 409,
        target_needs_input: 409,
        target_needs_input_unconfirmed: 409,
        target_activity_unknown: 409,
        seat_identity_ambiguous: 409,
        prompt_override_audit_unavailable: 500,
        submit_failed: 502,
        send_failed: 502,
        invalid_submit_only: 400,
        paste_terminator_in_text: 400,
        staged_mismatch: 409,
        // OF-160 (z5): a refusal is not a server error. Every mapped refusal follows one rule —
        // request-formation problems are 400, target-STATE refusals are 409 (like their neighbours
        // target_needs_input / target_activity_unknown); the 500 fallback is for the genuinely
        // unmapped and nothing deliberate. These three are target-state refusals:
        runner_input_no_override: 409,
        target_runtime_unverified: 409,
        target_runner_unverified: 409,
        target_runtime_conflict: 409, // OF-160-F2: binding changed before/after the paste
        // hc: accepted, not confirmed. Anything 5xx invites a resend, and a queued send outlives its client.
        waiting_on_person: 202,
        delivery_outcome_unknown: 202,
      };
      const status = (statusMap[result.reason ?? ""] ?? 500) as 202 | 400 | 404 | 409 | 413 | 500 | 502 | 503;
      return c.json(answer, status);
    }

    // S2 (OPR.0.5.4.3) sender-side honesty: an unattributed delivery tells the sender, on the
    // success payload the CLI renderers surface, that the recipient cannot know who sent it.
    // Composes with any existing transport warning; attributed sends see no change and no nag.
    if (!derivedActor) {
      answer.warning = result.warning ? `${result.warning} ${UNKNOWN_SENDER_NOTICE}` : UNKNOWN_SENDER_NOTICE;
    }

    return c.json(answer);
  });

  // The operator's end of a message nothing can deliver (rig seat cancel-message): by id, naming its seat, with a reason. No state of the pump
  // needs this to move, but a message that will never pass a gate holds its seat's queue, and this is the way out.
  router.post("/cancel-message/:seat/:id", async (c) => {
    const unproven = unprovenSeatRefusal(c, "transport.cancel-message"); // workspaces-8en0: first, before the body is read or anything is looked up
    if (unproven) return unproven;
    const outbox = c.get("outboxHandler");
    if (!outbox) return c.json({ error: "Outbox unavailable" }, 503);
    const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
    if (typeof body.reason !== "string" || !body.reason.trim()) return c.json({ error: "A reason is required" }, 400);
    const acting = actingSenderSession(c, "transport.cancel-message");
    const id = messageId(c.req.param("id"));
    if (outbox.getById(id)?.destinationSession !== c.req.param("seat")) return c.json({ error: `No message ${id} for ${c.req.param("seat")}` }, 404);
    // Whose close this is. A plain shell has no seat identity: that is the person at the keyboard, the one this verb exists for, and it is
    // recorded as such (as retire-unsettled does). A named seat must be the message's sender or the configured operator seat: any other
    // seat could otherwise end a message it did not send, with nothing on the row to say who. workspaces-ulss: a relaunch's re-delivery
    // may also be ended by a seat of the destination's own rig (redelivery-cancel.ts); it is recorded by name, as every close is.
    const store = c.get("seatMessages");
    if (!store) return c.json({ error: "Outbox unavailable" }, 503);
    const seat = c.req.param("seat");
    const actor = acting ?? UNATTRIBUTED_OPERATOR;
    if (!mayAccessSeatMessages(actor === UNATTRIBUTED_OPERATOR ? undefined : actor, seat, () => operatorSeatName(c),
      () => store.isRedeliveryTo(id, seat) && store.actorSharesRigWith(actor, seat), false, () => store.senderOf(id))) {
      return c.json({ error: `${actor} did not send message ${id} and is not the operator seat; only the sender or the operator may cancel it${store.isRedeliveryTo(id, seat) ? `, or, since it is a re-delivery, a seat of ${seat}'s own rig` : ""}. Nothing was changed.` }, 403);
    }
    // Through the pump when there is one: it also clears the message's text from the seat's spool. Without it, through the transport's cancel,
    // which settles the message's replacement return (workspaces-pocg.34 Q605); the bare row only where neither is composed.
    const transport = c.get("sessionTransport");
    const handOff = transport?.messageHandOff;
    const settledCancel = transport?.messageCancel;
    const cancelled = handOff ? handOff.cancel(id, body.reason, actor)
      : settledCancel ? settledCancel(id, body.reason, actor)
      : store.cancel(id, body.reason, instantOf(new Date()), actor);
    return cancelled ? c.json({ ok: true, id }) : c.json({ error: `Message ${id} is not open; nothing was changed.` }, 409);
  });

  // workspaces-ulss: rig seat cancel-redeliveries ends every open re-delivery to a seat, with one reason: a failed launch can leave dozens
  // queued ahead of the seat's current work. Allowed to a plain shell, the operator seat, and a seat of the destination's own rig; not to a
  // seat for having sent one of them. Each row records who and why. Originals are never touched.
  router.post("/cancel-redeliveries/:seat", async (c) => {
    const unproven = unprovenSeatRefusal(c, "transport.cancel-redeliveries"); // workspaces-8en0: first, before the body is read or anything is looked up
    if (unproven) return unproven;
    const outbox = c.get("outboxHandler");
    if (!outbox) return c.json({ error: "Outbox unavailable" }, 503);
    const store = c.get("seatMessages");
    if (!store) return c.json({ error: "Outbox unavailable" }, 503);
    const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
    if (typeof body.reason !== "string" || !body.reason.trim()) return c.json({ error: "A reason is required" }, 400);
    const acting = actingSenderSession(c, "transport.cancel-redeliveries");
    const seat = c.req.param("seat");
    const actor = acting ?? UNATTRIBUTED_OPERATOR;
    if (!mayAccessSeatMessages(actor === UNATTRIBUTED_OPERATOR ? undefined : actor, seat, operatorSeatName(c), () => store.actorSharesRigWith(actor, seat), false)) {
      return c.json({ error: `${actor} is not a seat of ${seat}'s rig and is not the operator seat; only they, or a person at a plain shell, may cancel its re-deliveries. Nothing was changed.` }, 403);
    }
    const transport = c.get("sessionTransport");
    const handOff = transport?.messageHandOff;
    const settledCancel = transport?.messageCancel;
    const reason = body.reason;
    const atIso = instantOf(new Date());
    const cancelled = store.openRedeliveries(seat).filter((id) => (handOff ? handOff.cancel(id, reason, actor)
      : settledCancel ? settledCancel(id, reason, actor)
      : store.cancel(id, reason, atIso, actor)));
    return c.json({ ok: true, seat, cancelled: [...cancelled].sort() });
  });

  // The operator's close of an unsettled hc send (rig seat retire-unsettled-send): the person has looked at the seat. Audited with
  // the transport-derived actor and a reason; refuses a row that is settled, another seat's, or not yet escalated.
  router.post("/retire-unsettled/:seat/:id", async (c) => {
    const outbox = c.get("outboxHandler");
    if (!outbox) return c.json({ error: "Outbox unavailable" }, 503);
    const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
    // The close is a person's: from a plain shell there is no seat identity, and refusing would leave the one exit of a crash-left row
    // closed to the person `rig health` tells to use it. A missing identity is recorded as such, not refused (as /send does).
    const actor = transportSenderSession(c) ?? UNATTRIBUTED_OPERATOR;
    if (typeof body.reason !== "string" || !body.reason.trim()) return c.json({ error: "A reason is required" }, 400);
    try {
      const entry = outbox.retireHcUnsettled(c.req.param("id"), c.req.param("seat"), actor, body.reason);
      return c.json({ entry: { outboxId: entry.outboxId, destinationSession: entry.destinationSession, deliveryState: entry.deliveryState, retiredAt: entry.retiredAtText, retiredBy: entry.retiredBy, retirementReason: entry.retirementReason },
        effect: "Closed: the row leaves the unsettled list and `rig health`. Nothing was sent and nothing is asserted about delivery; the label and pending record are kept as evidence." });
    } catch (err) {
      if (!(err instanceof OutboxHandlerError)) throw err;
      return c.json({ error: err.message, code: err.code }, err.code === "outbox_not_found" ? 404 : err.code === "retirement_reason_required" ? 400 : 409);
    }
  });

  router.post("/capture", async (c) => {
    const body = await c.req.json<{
      session?: string;
      rig?: string;
      pod?: string;
      lines?: number;
    }>();

    // Multi-target: rig or pod
    const target: TargetSpec | null = body.pod
      ? { pod: body.pod, rig: body.rig }
      : body.rig
        ? { rig: body.rig }
        : null;
    if (target) {

      const transport = requireSessionTransport(c);
      const resolved = await transport.resolveSessions(target);
      if (!resolved.ok) {
        return c.json({ ok: false, error: resolved.error }, 404);
      }

      const results = [];
      for (const session of resolved.sessions) {
        const result = await transport.capture(session.sessionName, { lines: body.lines });
        results.push(result);
      }
      return c.json({ results });
    }

    // Single target: session
    if (!body.session) {
      return c.json({ error: "Provide session, rig, or pod to capture" }, 400);
    }

    const transport = requireSessionTransport(c);
    const result = await transport.capture(body.session, { lines: body.lines });
    if (!result.ok) {
      const statusMap: Record<string, number> = {
        session_missing: 404,
        tmux_unavailable: 503,
        transport_unavailable: 409,
        capture_failed: 502,
      };
      const status = (statusMap[result.reason ?? ""] ?? 404) as 404 | 409 | 502 | 503;
      return c.json(result, status);
    }
    return c.json(result);
  });

  router.post("/broadcast", async (c) => {
    const body = await c.req.json<{
      rig?: string;
      pod?: string;
      // OPR.0.4.3.30 — explicit multi-recipient list (`rig send --to a,b`).
      sessions?: string[];
      /** The fan-out's id: each recipient's message is `<id>:<seat>`. */
      deliveryId?: string;
      text: string;
      verify?: boolean;
      force?: boolean;
      // OPR.0.4.3.30 — plumbed through so `rig send` fan-out carries the same guard/wait
      // semantics as a single send. Each is applied PER recipient inside broadcast()'s loop
      // (the danger audit fires once per seat, not once per batch).
      waitForIdleMs?: number;
      dangerouslyInteract?: boolean;
      reason?: string;
      actorSession?: string | null;
      // OPR.0.4.3.30 — when set, the fan-out wraps each recipient in its own From/To envelope.
      // `rig broadcast` never sets it (raw-to-all, unchanged).
      envelopeSender?: string | null;
      /** `rig send --urgent` on a fan-out (workspaces-45hp): every recipient's message is urgent. */
      urgent?: unknown;
      /** Refused here (workspaces-eb1z.2): a replace key applies to a single send only. */
      replaceKey?: unknown;
    }>();

    if (!body.text) {
      return c.json({ error: "Missing required field: text" }, 400);
    }
    const idRefusal = refusedMessageId(body.deliveryId);
    if (idRefusal) return c.json({ ok: false, reason: "invalid_delivery_id", error: idRefusal }, 400);
    const urgentRefusal = refusedUrgent(body.urgent);
    if (urgentRefusal) return c.json(urgentRefusal, 400);
    const keyHere = replaceKeyNotHere(body.replaceKey, "a fan-out");
    if (keyHere) return c.json(keyHere, 400);

    // P21 I4 + S2 (OPR.0.5.4.3): the --dangerously-interact override AUDIT actor is DERIVED from the
    // transport header (see /send). An absent header no longer refuses — the send proceeds and the
    // audit's already-nullable actor records null (projected "unknown"); the response carries the
    // sign-it notice below.
    const derivedActor = transportSenderSession(c) ?? null;

    const target: TargetSpec =
      body.sessions && body.sessions.length > 0
        ? { sessions: body.sessions }
        : body.pod
          ? { pod: body.pod, rig: body.rig }
          : body.rig
            ? { rig: body.rig }
            : { global: true };

    const transport = requireSessionTransport(c);
    const isKnownSeat = (name: string) => (typeof transport.isKnownSeat === "function" ? transport.isKnownSeat(name) : false);
    const localHost = localHostName(opts?.hosts);
    const osUser = localOsUser(transport);
    const opLabel = operatorSeatName(c);
    const senderDisplay = derivedActor
      ? null
      : formatNonSeatSender({ label: opLabel, host: localHost, osUser, isKnownSeat });

    // P21 I4 + workspaces-utzs: the From: line rendered into every recipient's terminal MUST DERIVE from
    // the transport identity, never the body value. Without a seat identity, an enveloped fan-out shows
    // the sanitized non-seat label (or OS user) and host, visibly marked as a shell with no reply address.
    const enveloped = body.envelopeSender !== undefined && body.envelopeSender !== null;
    const envelopeSender = enveloped && derivedActor ? derivedActor : undefined;
    const nonSeatEnvelope = enveloped && !derivedActor
      ? nonSeatEnvelopeLines({ label: opLabel, host: localHost, osUser, isKnownSeat })
      : undefined;

    const result = await transport.broadcast(target, body.text, {
      deliveryId: body.deliveryId,
      verify: body.verify,
      force: body.force,
      waitForIdleMs: body.waitForIdleMs,
      dangerouslyInteract: body.dangerouslyInteract,
      reason: body.reason,
      actorSession: derivedActor, // transport-derived, never the body claim
      senderDisplay,
      envelopeSender, // the From: is the DERIVED identity (never the body value) — orch ruling (a)
      nonSeatEnvelope,
      ...(body.urgent === true ? { urgency: "urgent" as const } : {}),
    });

    const optionRefusal = result.total === 0 && result.results.length === 1 && result.results[0]?.reason === "invalid_dangerously_interact"
      ? result.results[0] : undefined;
    if (optionRefusal) return c.json({ ok: false, reason: optionRefusal.reason, error: optionRefusal.error }, 400);

    // A3b (P22): one row per RESOLVED recipient, committed and settled inside transport.send, so a partial fan-out records the truth per
    // recipient.

    // S2 (OPR.0.5.4.3) sender-side honesty: an unattributed fan-out's response carries the
    // sign-it notice for the CLI renderers to surface. Attributed fan-outs are unchanged.
    const status = result.results.some((recipient) => recipient.reason === "unavailable") ? 503 : 200;
    if (!derivedActor) {
      return c.json({ ...result, warning: UNKNOWN_SENDER_NOTICE }, status);
    }
    return c.json(result, status);
  });

  return router;
}

/** A send from another host names that host and says whether a seat here can answer it (workspaces-o9o.16). Only a send that states its
 *  origin is restamped for cross-host; a local non-seat envelope that spoofs a seat-like From: line is also restamped (workspaces-utzs). */
function arrivalText(
  c: Context,
  hosts: HostDirectory | undefined,
  id: string | undefined,
  body: { text?: string; dangerouslyInteract?: boolean; origin?: { host?: unknown; sender?: unknown; label?: unknown } | null },
  local: { derivedActor: string | null; localHost: string; osUser: string | null; operatorLabel: string | null; isKnownSeat: (name: string) => boolean },
): string {
  const text = body.text ?? "";
  if (!text || body.dangerouslyInteract) return text;
  if (hosts && id && body.origin) {
    const origin = originOf(body.origin.host, body.origin.sender, text, body.origin.label, local.isKnownSeat);
    return origin ? arrivalBody(c.get("outboxHandler")?.getById(id)?.body, text, origin, hosts) : text;
  }
  if (!local.derivedActor && !body.origin) {
    return restampLocalSpoofedEnvelope(text, {
      host: local.localHost,
      osUser: local.osUser,
      operatorLabel: local.operatorLabel,
      isKnownSeat: local.isKnownSeat,
    });
  }
  return text;
}
