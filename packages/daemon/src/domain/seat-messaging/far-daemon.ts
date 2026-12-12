import { parseFarSeat } from "./far-seat.js";
export { farSeatName, parseFarSeat } from "./far-seat.js";
import { createHash } from "node:crypto";
import { nodeId as mintNodeId, type NodeId } from "../node-id.js";
import { instantOf } from "../time-values.js";
import { extractNonSeatLabel, isNonSeatSender } from "./non-seat-sender.js";
import type { RemoteDaemonClient } from "../hosts/remote-daemon-client.js";
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult, type HttpHostEntry } from "../hosts/hosts-registry-reader.js";
import { SEAT_MESSAGE_ID_PREFIX, WAKE_INTENT_PREFIX } from "../outbox-handler.js";
import type { CredentialFileReader } from "../credential-file.js";
import type { GateLookup, LastHop, LastHopResult, MessageId, SeatGate, SeatMessage, SeatMessageUrgency } from "./ports.js";
import type { SeatDirectory, SeatFate, SeatMessagingPorts, SenderReturn, SenderReturnResult } from "./pump-ports.js";

/**
 * Cross-host (S4 design, section 2). The far daemon owns the last hop: gate, marker, FIFO and pauses. The sender's daemon owns one hop, to the
 * far daemon, behind the same two ports as every seat: `RemoteDaemonHop` is its `LastHop`, and `RemoteDaemonGate` its `SeatGate`. Decision 36: the
 * sender's row stays open until the far row is `received`, so `received` here means what it means everywhere: the body reached the agent. A far row
 * that is still open is a named wait (`far_held`), and one that ended ends this row, which tells its sender here. The cost is this daemon's polling,
 * and a row that stays open while the far host is unreachable.
 */

/** The capability's value on `/healthz`. Absent: a build, or a pump setting, that takes no `/api/messages/accept`. A 404 from the route is never
 *  read as this: a proxy, a read-through or a wrong URL answers 404 too. */
export const MESSAGING_CAPABILITY = 1;
/** The far route's answer for a row it does not hold. Only this body means "not seen": an old daemon's 404 has none. */
export const MESSAGE_NOT_FOUND = "message_not_found";

/** The far `/accept`'s two final answers, at the head of its error text, because that text is all a remote failure carries. */
export const SEAT_UNRESOLVED = "seat_unresolved";
export const SEAT_NOT_GATED = "seat_not_gated";
export const TARGET_REPLACED = "target_replaced";

const FAR_REQUEST_TIMEOUT_MS = 10_000;
const CAPABILITY_TTL_MS = 30_000;
const CROSS_HOST_ID_PREFIX = `${SEAT_MESSAGE_ID_PREFIX}xh-`;

/** The far row's id: a pure function of (origin host, id), like `deriveCrossHostSuccessorId`, so a repeat lands on one row, two origins never meet,
 *  and a caller's text never becomes an id. It sits under a prefix `/outbox/record` and `rig send --id` already refuse. */
export function crossHostMessageId(originHost: string, id: string): string {
  return `${CROSS_HOST_ID_PREFIX}${createHash("sha256").update(JSON.stringify([originHost, id])).digest("hex").slice(0, 32)}`;
}

export function isCrossHostMessageId(id: string): boolean {
  return id.startsWith(CROSS_HOST_ID_PREFIX);
}

export type FarCapability = "capable" | "legacy" | "unknown";
export type FarBoundTarget = { readonly kind: "bound"; readonly seat: string; readonly nodeId: NodeId } | { readonly kind: "legacy" } | { readonly kind: "unavailable" } | { readonly kind: "no" };
export type FarSeatAnswer = { readonly kind: "takes"; readonly seat: string } | { readonly kind: "no" } | { readonly kind: "unreachable" };
/** `unreported`: the far row exists, on a build that does not say how it stands. */
export type FarRowState = "received" | "undeliverable" | "unverifiable" | "open" | "unreported" | "absent" | "unavailable";
/** `urgency` is the sender's (workspaces-45hp): it crosses as the far pump's own word, and a far build older than it takes the message as routine. */
export interface FarDelivery { readonly id: MessageId; readonly seat: string; readonly body: string; readonly messageClass: string; readonly sender: string; readonly urgency?: SeatMessageUrgency; readonly targetNodeId?: NodeId }
export type FarAcceptAnswer = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly code?: typeof SEAT_UNRESOLVED | typeof SEAT_NOT_GATED | typeof TARGET_REPLACED };

export interface FarDaemonsDeps {
  selfHost: () => string | null;
  loadRegistry?: () => HostRegistryLoadResult;
  /** workspaces-o9o.151: reads hosts.yaml under the credential rule (required: wired in startup.ts). */
  credentialFiles: CredentialFileReader;
  /** Where hosts.yaml is: the host's answer, named by the composition root (hostRegistryPath). */
  hostRegistryPath: () => string;
  /** workspaces-o9o.161: the far daemons, through the domain's port. */
  remoteDaemons: RemoteDaemonClient;
  clock?: () => number;
  capabilityTtlMs?: number;
}

/** One client of the far daemons, shared by the route and the pump's two ports. */
export class FarDaemons {
  private readonly deps: FarDaemonsDeps;
  private readonly clock: () => number;
  private readonly capabilityTtlMs: number;
  private readonly capabilities = new Map<string, { capable: boolean; readAtMs: number }>();
  private readonly urgentAcknowledgements = new Set<string>();

  constructor(deps: FarDaemonsDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    this.capabilityTtlMs = deps.capabilityTtlMs ?? CAPABILITY_TTL_MS;
  }

  get selfHost(): string | null { return this.deps.selfHost(); }

  /** Acknowledgements are ephemeral: after restart or before the far reply, urgency is unconfirmed. */
  takeUrgencyAcknowledgement(host: string, id: string): boolean {
    const key = JSON.stringify([host, id]);
    const confirmed = this.urgentAcknowledgements.has(key);
    this.urgentAcknowledgements.delete(key);
    return confirmed;
  }

  private httpHost(hostId: string): HttpHostEntry | null {
    const registry = (this.deps.loadRegistry ?? (() => loadHostRegistry(this.deps.credentialFiles, this.deps.hostRegistryPath())))();
    if (!registry.ok) return null;
    const resolved = resolveHost(registry.registry, hostId);
    return resolved.ok && resolved.host.transport === "http" ? resolved.host : null;
  }

  private request(host: HttpHostEntry, path: string, method: "GET" | "POST", body?: unknown) {
    return this.deps.remoteDaemons.requestJson(host, path, { method, body, timeoutMs: FAR_REQUEST_TIMEOUT_MS });
  }

  /** Read at most once per TTL. A far daemon that does not answer keeps its last known value: it is down, which says nothing of its build. */
  async capability(hostId: string): Promise<FarCapability> {
    const host = this.httpHost(hostId);
    if (!host) return "legacy";
    const known = this.capabilities.get(hostId);
    if (known && this.clock() - known.readAtMs < this.capabilityTtlMs) return known.capable ? "capable" : "legacy";
    const res = await this.request(host, "/healthz", "GET");
    if (!res.ok) return known ? (known.capable ? "capable" : "legacy") : "unknown";
    const payload = res.payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload) && Object.keys(payload).length === 1 && "status" in payload) return "unknown";
    const capable = (res.payload as { messaging?: unknown } | null | undefined)?.messaging === MESSAGING_CAPABILITY;
    this.capabilities.set(hostId, { capable, readAtMs: this.clock() });
    return capable ? "capable" : "legacy";
  }

  async seatAnswer(hostId: string, seat: string): Promise<FarSeatAnswer> {
    const host = this.httpHost(hostId);
    if (!host) return { kind: "no" };
    const res = await this.request(host, `/api/messages/takes?seat=${encodeURIComponent(seat)}`, "GET");
    if (!res.ok) return { kind: "unreachable" };
    const answer = res.payload as { takes?: unknown; seat?: unknown } | null | undefined;
    return answer?.takes === true && typeof answer.seat === "string" ? { kind: "takes", seat: answer.seat } : { kind: "no" };
  }

  /** The binding endpoint did not exist on older receivers. A 404 there selects the explicitly unbound compatibility path. */
  async boundTarget(hostId: string, seat: string): Promise<FarBoundTarget> {
    const host = this.httpHost(hostId);
    if (!host) {
      const registry = (this.deps.loadRegistry ?? (() => loadHostRegistry(this.deps.credentialFiles, this.deps.hostRegistryPath())))();
      if (registry.ok) {
        const resolved = resolveHost(registry.registry, hostId);
        if (resolved.ok && resolved.host.transport === "ssh") return { kind: "legacy" };
      }
      return { kind: "unavailable" };
    }
    const res = await this.request(host, `/api/messages/accept-bound?seat=${encodeURIComponent(seat)}`, "GET");
    if (!res.ok) return { kind: res.kind === "http" && res.status === 404 ? "legacy" : "unavailable" };
    const answer = res.payload as { seat?: unknown; nodeId?: unknown } | null | undefined;
    return typeof answer?.seat === "string" && typeof answer.nodeId === "string" && answer.nodeId.length > 0
      ? { kind: "bound", seat: answer.seat, nodeId: mintNodeId(answer.nodeId) } : { kind: "no" };
  }

  async rowState(hostId: string, farId: string): Promise<FarRowState> {
    const host = this.httpHost(hostId);
    if (!host) return "unavailable";
    const res = await this.request(host, `/api/messages/${encodeURIComponent(farId)}`, "GET");
    if (res.ok) {
      const state = (res.payload as { state?: unknown } | null | undefined)?.state;
      return state === "received" || state === "undeliverable" || state === "unverifiable" || state === "open" ? state : "unreported";
    }
    return res.kind === "http" && res.status === 404 && res.detail === MESSAGE_NOT_FOUND ? "absent" : "unavailable";
  }

  async accept(hostId: string, delivery: FarDelivery): Promise<FarAcceptAnswer> {
    const host = this.httpHost(hostId);
    const self = this.selfHost;
    if (!host || !self) return { ok: false, reason: `no http route to ${hostId}, or this host has no id yet` };
    const nonSeatLabel = extractNonSeatLabel(delivery.sender);
    const res = await this.request(host, delivery.targetNodeId ? "/api/messages/accept-bound" : "/api/messages/accept", "POST", {
      id: delivery.id, seat: delivery.seat, body: delivery.body, class: delivery.messageClass,
      origin: { host: self, sender: originSender(delivery.sender, self), ...(nonSeatLabel ? { label: nonSeatLabel } : {}) },
      ...(delivery.targetNodeId ? { targetNodeId: delivery.targetNodeId } : {}),
      ...(delivery.urgency === "urgent" ? { urgency: "urgent" } : {}),
    });
    if (res.ok) {
      const ack = res.payload as { id?: unknown; urgency?: unknown } | null | undefined;
      if (delivery.urgency === "urgent" && ack?.id === crossHostMessageId(self, delivery.id) && ack.urgency === "urgent") {
        if (this.urgentAcknowledgements.size >= 1024) this.urgentAcknowledgements.delete(this.urgentAcknowledgements.values().next().value!);
        this.urgentAcknowledgements.add(JSON.stringify([hostId, delivery.id]));
      }
      return { ok: true };
    }
    const reason = `${res.kind}${res.status === undefined ? "" : ` ${res.status}`}: ${res.detail}`;
    const code = res.kind !== "http" ? undefined : res.status === 404 && res.detail.startsWith(`${SEAT_UNRESOLVED}:`) ? SEAT_UNRESOLVED : res.status === 409 && res.detail.startsWith(`${SEAT_NOT_GATED}:`) ? SEAT_NOT_GATED : res.status === 409 && res.detail.startsWith(`${TARGET_REPLACED}:`) ? TARGET_REPLACED : undefined;
    return { ok: false, reason, ...(code ? { code } : {}) };
  }
}

/** The sender as the far daemon stores it: a seat's address plus its host, so the far end can find the way back.
 *  A non-seat display attribution rides as `"unknown"` on the wire `origin.sender` (backward-compatible with older daemons
 *  and never mistaken for a seat), while its safe label travels on the envelope / additive `origin.label`. */
function originSender(sender: string, selfHost: string): string {
  if (isNonSeatSender(sender)) return "unknown";
  return sender.split("@").length === 2 ? `${sender}@${selfHost}` : sender;
}

/** Reads the far row each time and remembers nothing here, so a crash between the far commit and the local one costs one read. */
export class RemoteDaemonGate implements SeatGate {
  private readonly far: FarDaemons;
  private readonly clock: () => number;
  readonly version = 1;
  constructor(far: FarDaemons, clock: () => number = Date.now) {
    this.far = far;
    this.clock = clock;
  }

  async lookup(seat: string, id: MessageId): Promise<GateLookup> {
    const parsed = parseFarSeat(seat);
    const self = this.far.selfHost;
    if (!parsed || !self) return { kind: "unavailable", cause: "no far seat, or this host has no id yet" };
    const capability = await this.far.capability(parsed.hostId);
    if (capability !== "capable") return { kind: "unavailable", cause: `${parsed.hostId} is ${capability === "legacy" ? "on a build that takes no accept" : "not answering"}` };
    const state = await this.far.rowState(parsed.hostId, crossHostMessageId(self, id));
    if (state === "absent") return { kind: "not_seen" };
    if (state === "unavailable") return { kind: "unavailable", cause: `${parsed.hostId} did not say` };
    if (state === "undeliverable") return { kind: "ended", reason: `${parsed.hostId} could not deliver it to ${parsed.seat}` };
    if (state === "unverifiable") return { kind: "unverifiable", reason: `${parsed.hostId} cannot determine whether ${parsed.seat} received it` };
    if (state === "open") return { kind: "waiting", reason: "far_held" };
    if (state === "unreported") return { kind: "waiting", reason: "far_no_state" };
    const recordedAt = instantOf(new Date(this.clock()));
    return { kind: "seen", record: { id, recordedAt, recordedAtText: recordedAt, nonce: null, evidence: "far_received" } };
  }
}

/** One hop, to the far daemon. Safe to repeat: the far accept is idempotent on (origin host, id). */
export class RemoteDaemonHop implements LastHop {
  private readonly far: FarDaemons;
  private readonly senderOf: (id: MessageId) => string | null;
  constructor(far: FarDaemons, senderOf: (id: MessageId) => string | null) {
    this.far = far;
    this.senderOf = senderOf;
  }

  async legacyReceiverNowBound(seat: string): Promise<boolean> {
    const parsed = parseFarSeat(seat);
    return parsed !== null && (await this.far.boundTarget(parsed.hostId, parsed.seat)).kind === "bound";
  }

  async attempt(message: SeatMessage): Promise<LastHopResult> {
    const parsed = parseFarSeat(message.seat);
    if (!parsed) return { kind: "refused", reason: `${message.seat} is not a far seat` };
    if (!this.far.selfHost) return { kind: "refused", reason: "this host has no id yet" };
    // A source-only row that predates remote bindings cannot acquire today's node as its original target.
    if (!message.expectedNodeId && message.farBindingMode !== "far_unbound") return { kind: "paused", reason: "far_unbound" };
    if (!message.expectedNodeId && message.farBindingMode === "far_unbound") {
      const current = await this.far.boundTarget(parsed.hostId, parsed.seat);
      if (current.kind === "bound") return { kind: "paused", reason: "far_unbound" };
      if (current.kind === "no") return { kind: "paused", reason: "far_not_gated" };
      if (current.kind === "unavailable") return { kind: "refused", reason: `${parsed.hostId} did not answer the binding check` };
    }
    const id = message.ids[0];
    const answer = await this.far.accept(parsed.hostId, {
      id, seat: parsed.seat, body: message.body, messageClass: message.messageClass, sender: this.senderOf(id) ?? "unknown", ...(message.urgency ? { urgency: message.urgency } : {}),
      ...(message.expectedNodeId ? { targetNodeId: message.expectedNodeId } : {}),
    });
    if (answer.ok) return { kind: "sent" };
    if (answer.code === TARGET_REPLACED) return { kind: "target_replaced", reason: `${parsed.seat} on ${parsed.hostId} no longer has the bound node` };
    if (answer.code === SEAT_UNRESOLVED) return { kind: "gone", reason: `${parsed.seat} is not a seat on ${parsed.hostId}: ${answer.reason}` };  // decision 37
    if (answer.code === SEAT_NOT_GATED) return { kind: "paused", reason: "far_not_gated" };
    return { kind: "refused", reason: answer.reason };
  }
}

/** A far seat has its two ports; every other seat is as it was. */
export function withFarSeats(ports: SeatMessagingPorts, far: FarDaemons, senderOf: (id: MessageId) => string | null): SeatMessagingPorts {
  const gate = new RemoteDaemonGate(far);
  const hop = new RemoteDaemonHop(far, senderOf);
  return {
    gateFor: (seat, target) => (parseFarSeat(seat) ? gate : ports.gateFor(seat, target)),
    hopFor: (seat, target) => (parseFarSeat(seat) ? hop : ports.hopFor(seat, target)),
  };
}

/** What became of a far seat is the far daemon's to know, and its row ends there: no record here can call one gone. */
export class FarSeatDirectory implements SeatDirectory {
  private readonly inner: SeatDirectory;
  constructor(inner: SeatDirectory) {
    this.inner = inner;
  }

  fate(seat: string, target?: Parameters<SeatDirectory["fate"]>[1]): SeatFate {
    return parseFarSeat(seat) ? { kind: "live", occupantGeneration: null } : this.inner.fate(seat, target);
  }
}

/** A message from another host that can never arrive here. Its origin's daemon polls this row and tells its sender (decision 36), so this daemon
 *  posts nothing to anyone: a sender's claimed host is never a place it sends text. The row counts as returned, because its origin will know. */
export class OriginPollsSenderReturn implements SenderReturn {
  private readonly inner: SenderReturn;
  private readonly selfHost: () => string | null;
  private readonly wakeReturns: { recordForeignWakeReturn(qitemId: string, wakeId: string, reason: string): void } | undefined;
  constructor(inner: SenderReturn, selfHost: () => string | null,
    wakeReturns?: { recordForeignWakeReturn(qitemId: string, wakeId: string, reason: string): void }) {
    this.inner = inner;
    this.selfHost = selfHost;
    this.wakeReturns = wakeReturns;
  }

  async returnToSender(message: { readonly id: MessageId; readonly seat: string; readonly sender: string; readonly body: string; readonly auditPointer?: string | null }, reason: string, evidence?: "seat_gone" | "target_replaced" | "far_unbound"): Promise<SenderReturnResult> {
    if (isNonSeatSender(message.sender)) return this.inner.returnToSender(message, reason);
    const host = message.sender.split("@")[2];
    if (host !== undefined && message.id.startsWith(WAKE_INTENT_PREFIX) && evidence === "target_replaced") {
      if (message.auditPointer) {
        if (!this.wakeReturns) throw new Error("foreign wake return recorder is unavailable");
        this.wakeReturns.recordForeignWakeReturn(message.auditPointer, message.id, reason);
      }
      return { kind: "no_return_path", reason: "no authenticated origin is recorded for the host-qualified sender" };
    }
    if (host === undefined || host === this.selfHost()) return this.inner.returnToSender(message, reason);
    return { kind: "returned", qitemId: `origin-polls:${host}` };
  }
}
