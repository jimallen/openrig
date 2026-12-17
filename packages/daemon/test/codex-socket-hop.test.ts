import { describe, expect, it, vi } from "vitest";
import { CodexSeatHop, type CodexHopDeps } from "../src/adapters/seat-hops.js";
import { conversationId, turnId, type CodexSeatServer } from "../src/domain/seat-messaging/codex-seat-server.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { nodeId } from "../src/domain/node-id.js";

const message: SeatMessage = { ids: [messageId("m1")], seat: "dev@rig", body: "Hello", messageClass: "content", lane: 2 };
const marker = "[openrig-msg m1:0123456789abcdef]";
const target = () => ({ nodeId: nodeId("n"), session: "dev@rig", occupant: "generation-1" as string | null, pane: null });
function fixture(generation: string | null = "generation-1") {
  const queued: string[] = [];
  const server: CodexSeatServer = {
    look: vi.fn(() => Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued, atInputPoint: false } })),
    enqueue: vi.fn((_s: string, _c: ReturnType<typeof conversationId>, text: string) => { queued.push(text); return Promise.resolve("outcome_unknown" as const); }),
    steer: vi.fn(() => Promise.resolve("written" as const)),
  };
  const paste = vi.fn(() => Promise.resolve({ ok: true as const }));
  const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
    ? { state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } }
    : { text: "› Ask Codex to do anything\n\n  GPT-6-Sol default · /work\n" }) as T) };
  const deps: CodexHopDeps = {
    rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
    guard: { target: () => ({ ...target(), occupant: generation }), operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
    client, input: { submitText: paste, sendKeys: paste },
    socket: server, inRollout: () => false,
  };
  return { hop: new CodexSeatHop(deps), server, queued, paste, deps };
}
describe("Codex socket hop", () => {
  it("routes an ambiguous recorded node through its terminal instead of the name-addressed socket", async () => {
    const { deps, server, paste } = fixture();
    const recorded = nodeId("n");
    deps.guard.targetOfNode = () => ({ ...target(), pane: "terminal-a" });
    deps.guard.target = () => { throw Object.assign(new Error("ambiguous"), { code: "guard_target_unknown" }); };
    deps.guard.terminalAddressIsUnique = () => true;
    const calls: { method: string; params: unknown }[] = [];
    deps.client = { call: <T,>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      return Promise.resolve((method === "terminal.get"
        ? { state: "live", address: "terminal-a", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } }
        : { text: "› Ask Codex to do anything\n\n  GPT-6-Sol default · /work\n" }) as T);
    } };
    expect(await new CodexSeatHop(deps).attempt({ ...message, expectedNodeId: recorded, nodeAddressed: true })).toEqual({ kind: "sent", delivery: { path: "hc" } });
    expect(server.look).not.toHaveBeenCalled();
    expect(server.enqueue).not.toHaveBeenCalled();
    expect(calls.filter(call => call.method === "terminal.read")).toEqual([
      { method: "terminal.read", params: { terminal: "terminal-a", lines: 200 } },
      { method: "terminal.read", params: { terminal: "terminal-a", lines: 200 } },
    ]);
    expect(paste).toHaveBeenCalledWith(message.seat, expect.any(String), { target: { terminalAddress: "terminal-a", guardIdentity: recorded } });
  });
  it("uses the socket when its seat name uniquely resolves to the recorded node", async () => {
    const { deps, server, paste } = fixture();
    const recorded = nodeId("n");
    const lease = vi.spyOn(deps.guard, "outsideLifecycle");
    server.enqueue = vi.fn(() => Promise.resolve("written" as const));
    expect(await new CodexSeatHop(deps).attempt({ ...message, expectedNodeId: recorded, nodeAddressed: true })).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(server.enqueue).toHaveBeenCalledOnce();
    expect(lease.mock.calls[0]?.[3]).toBe(recorded);
    expect(paste).not.toHaveBeenCalled();
  });
  it("pauses without a socket write if the name changes nodes during socket observation", async () => {
    const { deps, server, paste } = fixture();
    const recorded = nodeId("n");
    let changed = false;
    deps.guard.target = () => ({ ...target(), nodeId: changed ? nodeId("other") : recorded });
    server.look = vi.fn(() => { changed = true; return Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued: [], atInputPoint: false } }); });
    expect(await new CodexSeatHop(deps).attempt({ ...message, expectedNodeId: recorded, nodeAddressed: true })).toEqual({ kind: "paused", reason: "target_ambiguous" });
    expect(server.enqueue).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
  });
  it.each(["gate", "rollout"] as const)("rechecks %s before paste when look becomes unreachable", async (source) => {
    const { deps, server, paste } = fixture();
    let recorded = false;
    deps.inGate = () => source === "gate" && recorded;
    deps.inRollout = () => source === "rollout" && recorded;
    server.look = vi.fn(() => { recorded = true; return Promise.resolve({ kind: "unreachable" as const, reason: "stopped" }); });
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "sent" });
    expect(paste).not.toHaveBeenCalled();
    expect(server.enqueue).not.toHaveBeenCalled();
  });
  it.each(["gate", "rollout"] as const)("rechecks %s before paste when enqueue writes nothing", async (source) => {
    const { deps, server, paste } = fixture();
    let recorded = false;
    deps.inGate = () => source === "gate" && recorded;
    deps.inRollout = () => source === "rollout" && recorded;
    server.enqueue = vi.fn(() => { recorded = true; return Promise.resolve("nothing_written" as const); });
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "sent" });
    expect(paste).not.toHaveBeenCalled();
    expect(server.enqueue).toHaveBeenCalledOnce();
  });
  it("reports sent when a successfully enqueued marker remains in the server queue", async () => {
    const { deps, server, queued, paste } = fixture();
    server.enqueue = vi.fn((_seat: string, _conversation: ReturnType<typeof conversationId>, text: string) => { queued.push(text); return Promise.resolve("written" as const); });
    const hop = new CodexSeatHop(deps);
    expect(await hop.attempt(message)).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(await hop.attempt(message)).toEqual({ kind: "sent" });
    expect(server.look).toHaveBeenCalledTimes(2);
    expect(server.enqueue).toHaveBeenCalledOnce();
    expect(paste).not.toHaveBeenCalled();
  });
  it("keeps a successful enqueue held at an empty idle input point until recorded", async () => {
    const { deps, server, paste } = fixture();
    let recorded = false;
    deps.inGate = () => recorded;
    server.look = vi.fn(() => Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued: [], atInputPoint: true } }));
    server.enqueue = vi.fn(() => Promise.resolve("written" as const));
    const hop = new CodexSeatHop(deps);
    expect(await hop.attempt(message)).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    expect(server.enqueue).toHaveBeenCalledOnce();
    expect(paste).not.toHaveBeenCalled();
    recorded = true;
    expect(await hop.attempt(message)).toEqual({ kind: "sent" });
    expect(server.enqueue).toHaveBeenCalledOnce();
  });
  it("keeps a successful enqueue for the same occupant and clears it for a replacement", async () => {
    const { deps, server, paste } = fixture();
    let occupant = "old";
    deps.guard.target = () => ({ ...target(), occupant });
    server.look = vi.fn(() => Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued: [], atInputPoint: true } }));
    server.enqueue = vi.fn(() => Promise.resolve("written" as const));
    const hop = new CodexSeatHop(deps);
    expect(await hop.attempt(message)).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    occupant = "new";
    expect(await hop.attempt(message)).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(server.enqueue).toHaveBeenCalledTimes(2);
    expect(paste).not.toHaveBeenCalled();
  });
  it("does not paste a group when only one marker arrives during a failed look", async () => {
    const { deps, server, paste } = fixture();
    let recorded = false;
    deps.inGate = (_seat, marker) => recorded && marker.id === messageId("m1");
    server.look = vi.fn(() => { recorded = true; return Promise.resolve({ kind: "unreachable" as const, reason: "stopped" }); });
    expect(await new CodexSeatHop(deps).attempt({ ...message, ids: [messageId("m1"), messageId("m2")] })).toEqual({ kind: "paused", reason: "busy" });
    expect(paste).not.toHaveBeenCalled();
  });
  it.each([null, "", "  "])("falls back to paste when the current generation is unknown (%s)", async (generation) => {
    const { hop, server, paste } = fixture(generation);
    expect(await hop.attempt(message)).toEqual({ kind: "sent", delivery: { path: "hc", fallback: "occupant_unknown" } });
    expect(server.look).not.toHaveBeenCalled();
    expect(paste).toHaveBeenCalledOnce();
  });
  it("does not paste after an accepted write with a lost reply; retry sees the queue and writes nothing", async () => {
    const { hop, server, queued, paste } = fixture();
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy", writeUncertain: true });
    expect(queued[0]).toContain(marker);
    expect(await hop.attempt(message)).toEqual({ kind: "sent" });
    expect(server.enqueue).toHaveBeenCalledTimes(1);
    expect(paste).not.toHaveBeenCalled();
  });
  it("holds an uncertain enqueue through the empty-queue, delayed-relay gap, then retries only at an idle input point", async () => {
    let atInputPoint = false;
    const enqueue = vi.fn(() => Promise.resolve("outcome_unknown" as const));
    const server: CodexSeatServer = {
      look: () => Promise.resolve({ kind: "open", conversation: { id: conversationId("t"), runningTurn: atInputPoint ? null : turnId("turn"), queued: [], atInputPoint } }),
      enqueue, steer: () => Promise.resolve("written"),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    const hop = new CodexSeatHop(deps);
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy", writeUncertain: true });
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    atInputPoint = true;
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy", writeUncertain: true });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });
  it("does not write while a lifecycle lease is held", async () => {
    const { server } = fixture();
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, _fn, held) => held() },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    expect(server.look).not.toHaveBeenCalled();
  });
  it("does not write if the rollout already holds the marker", async () => {
    const { server, paste } = fixture();
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: paste, sendKeys: paste }, socket: server, inRollout: () => true,
    };
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "sent" });
    expect(server.enqueue).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
  });
  it("does not resend when a queued message reaches the rollout while the queue is read", async () => {
    let onFile = false;
    const server: CodexSeatServer = {
      look: vi.fn(() => { onFile = true; return Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued: [], atInputPoint: false } }); }),
      enqueue: vi.fn(() => Promise.resolve("written" as const)), steer: vi.fn(() => Promise.resolve("written" as const)),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => onFile,
    };
    expect(await new CodexSeatHop(deps).attempt(message)).toEqual({ kind: "sent" });
    expect(server.enqueue).not.toHaveBeenCalled();
  });
  it.each(["written", "outcome_unknown"] as const)("holds a repeated urgent steer after %s until the relay records it", async (result) => {
    let seen = false;
    const server: CodexSeatServer = {
      look: vi.fn(() => Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: turnId("turn"), queued: [], atInputPoint: false } })),
      enqueue: vi.fn(() => Promise.resolve("written" as const)), steer: vi.fn(() => Promise.resolve(result)),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server,
      inRollout: () => false, inGate: () => seen,
    };
    const hop = new CodexSeatHop(deps); const urgent = { ...message, urgency: "urgent" as const };
    expect(await hop.attempt(urgent)).toEqual(result === "written" ? { kind: "sent", delivery: { path: "native" } } : { kind: "paused", reason: "busy", writeUncertain: true });
    hop.forget(message.seat); // an older head can settle while this urgent marker is in flight
    expect(await hop.attempt(urgent)).toEqual({ kind: "paused", reason: "busy" });
    expect(server.steer).toHaveBeenCalledTimes(1);
    seen = true;
    expect(await hop.attempt(urgent)).toEqual({ kind: "sent" });
    expect(server.steer).toHaveBeenCalledTimes(1);
  });
  it("keeps a steer hold for the same occupant and clears it for a positively identified replacement", async () => {
    let occupant = "old";
    const steer = vi.fn(() => Promise.resolve("written" as const));
    const server: CodexSeatServer = {
      look: () => Promise.resolve({ kind: "open", conversation: { id: conversationId("t"), runningTurn: turnId("turn"), queued: [], atInputPoint: false } }),
      enqueue: () => Promise.resolve("written"), steer,
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target: () => ({ ...target(), occupant }), operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    const hop = new CodexSeatHop(deps); const urgent = { ...message, urgency: "urgent" as const };
    expect(await hop.attempt(urgent)).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(await hop.attempt(urgent)).toEqual({ kind: "paused", reason: "busy" });
    occupant = "new";
    expect(await hop.attempt(urgent)).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(steer).toHaveBeenCalledTimes(2);
  });
  it("keeps an uncertain enqueue hold until a known replacement is seated", async () => {
    let occupant: string | null = "old"; let reachable = true;
    const enqueue = vi.fn(() => Promise.resolve("outcome_unknown" as const));
    const server: CodexSeatServer = {
      look: () => Promise.resolve(reachable ? { kind: "open", conversation: { id: conversationId("t"), runningTurn: turnId("turn"), queued: [], atInputPoint: false } }
        : { kind: "unreachable", reason: "stopped" }),
      enqueue, steer: () => Promise.resolve("written"),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target: () => ({ ...target(), occupant }), operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    const hop = new CodexSeatHop(deps);
    expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy", writeUncertain: true });
    occupant = null; expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    occupant = "new"; reachable = false; expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    reachable = true; expect(await hop.attempt(message)).toEqual({ kind: "paused", reason: "busy", writeUncertain: true });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });
  it("queues an urgent message when its turn ends before steering", async () => {
    const server: CodexSeatServer = {
      look: vi.fn(() => Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: turnId("turn"), queued: [], atInputPoint: false } })),
      enqueue: vi.fn(() => Promise.resolve("written" as const)), steer: vi.fn(() => Promise.resolve("nothing_written" as const)),
    };
    const deps: CodexHopDeps = {
      rows: { nonceOf: () => "0123456789abcdef", partsOf: () => null, markParts: () => { return; } },
      guard: { target, operation: async (_s, fn) => fn(), outsideLifecycle: async (_s, fn) => fn(() => true) },
      client: { call: vi.fn() }, input: { submitText: vi.fn(), sendKeys: vi.fn() }, socket: server, inRollout: () => false,
    };
    expect(await new CodexSeatHop(deps).attempt({ ...message, urgency: "urgent" })).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(server.steer).toHaveBeenCalledOnce(); expect(server.enqueue).toHaveBeenCalledOnce();
  });
});
