import { describe, expect, it, vi } from "vitest";
import { CodexSeatHop, type CodexHopDeps } from "../src/adapters/seat-hops.js";
import { conversationId, turnId, type CodexSeatServer } from "../src/domain/seat-messaging/codex-seat-server.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { nodeId } from "../src/domain/node-id.js";

const message: SeatMessage = { ids: [messageId("m1")], seat: "dev@rig", body: "Hello", messageClass: "content", lane: 2 };
const marker = "[openrig-msg m1:0123456789abcdef]";
const target = () => ({ nodeId: nodeId("n"), session: "dev@rig", occupant: null, pane: null });
function fixture() {
  const queued: string[] = [];
  const server: CodexSeatServer = {
    look: vi.fn(async () => ({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued } })),
    enqueue: vi.fn(async (_s: string, _c: ReturnType<typeof conversationId>, text: string) => { queued.push(text); return "outcome_unknown" as const; }),
    steer: vi.fn(async () => "written" as const),
  };
  const paste = vi.fn(async () => ({ ok: true as const }));
  const deps: CodexHopDeps = {
    rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => {} },
    guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
    client: { call: vi.fn() }, input: { submitText: paste, sendKeys: paste },
    socket: server, inRollout: () => false,
  };
  return { hop: new CodexSeatHop(deps), server, queued, paste };
}
describe("Codex socket hop", () => {
  it("does not paste after an accepted write with a lost reply; retry sees the queue and writes nothing", async () => {
    const { hop, server, queued, paste } = fixture();
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    expect(queued[0]).toContain(marker);
    expect(await hop.attempt(message)).toEqual({ kind: "sent" });
    expect(server.enqueue).toHaveBeenCalledTimes(1);
    expect(paste).not.toHaveBeenCalled();
  });
  it("does not write while a lifecycle lease is held", async () => {
    const { server } = fixture();
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => {} },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, _fn, held) => held() },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    expect(server.look).not.toHaveBeenCalled();
  });
  it("does not write if the rollout already holds the marker", async () => {
    const { server, paste } = fixture();
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => {} },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: paste, sendKeys: paste }, socket: server, inRollout: () => true,
    };
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "sent" });
    expect(server.enqueue).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
  });
  it("holds a repeated urgent steer until the relay records it", async () => {
    let seen = false;
    const server: CodexSeatServer = {
      look: vi.fn(async () => ({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: turnId("turn"), queued: [] } })),
      enqueue: vi.fn(async () => "written" as const), steer: vi.fn(async () => "written" as const),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => {} },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server,
      inRollout: () => false, inGate: () => seen,
    };
    const hop = new CodexSeatHop(deps); const urgent = { ...message, urgency: "urgent" as const };
    expect(await hop.attempt(urgent)).toEqual({ kind: "sent" });
    hop.forget(message.seat); // an older head can settle while this urgent marker is in flight
    expect(await hop.attempt(urgent)).toEqual({ kind: "paused", reason: "busy" });
    expect(server.steer).toHaveBeenCalledTimes(1);
    seen = true;
    expect(await hop.attempt(urgent)).toEqual({ kind: "sent" });
    expect(server.steer).toHaveBeenCalledTimes(1);
  });
  it("queues an urgent message when its turn ends before steering", async () => {
    const server: CodexSeatServer = {
      look: vi.fn(async () => ({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: turnId("turn"), queued: [] } })),
      enqueue: vi.fn(async () => "written" as const), steer: vi.fn(async () => "nothing_written" as const),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => {} },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    expect(await new CodexSeatHop(deps).attempt({ ...message, urgency: "urgent" })).toEqual({ kind: "sent" });
    expect(server.steer).toHaveBeenCalledOnce(); expect(server.enqueue).toHaveBeenCalledOnce();
  });
});
