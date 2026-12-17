// workspaces-xquh: the connection a daemon keeps open for a send the core is still holding, past its caller's timeout (adapters/hc-held-sends.ts,
// HcClient's `hold`). herdr-core 0.1.22 and 0.1.23 drop a WAITING send when its client disconnects (measured: hc-held-sends.real.test.ts), so a caller's
// timeout must not close the connection. These rows drive a fake core (no hc), and the registry that remembers how each hold ended.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HC_GENERATION, HcClient, HcError, HcOutcomeUnknownError, type HcHeldEnd } from "../src/adapters/hc-client.js";
import { HC_HELD_SENDS_MAX, HC_HELD_SEND_CAP_MS, HC_HELD_SEND_MEASURED_VERSIONS, HeldSends } from "../src/adapters/hc-held-sends.js";
import type { HcAttachOpener } from "../src/adapters/hc-attach.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const HELLO = { generation: HC_GENERATION, version: "0.1.22", core: { id: "c", name: "n" }, framed: false, methods: [], features: [] };
const scratch: { dir: string; server: Server; sockets: Set<Socket> }[] = [];

/** A fake core: answers hello, hands `terminal.send` to `onSend` with the socket, and counts how many client connections ended. */
async function fakeCore(onSend: (id: number, socket: Socket) => void): Promise<{ path: string; closed: () => number }> {
  const dir = mkdtempSync(join(tmpdir(), "hc-held-"));
  const path = join(dir, "c.sock");
  let closed = 0;
  const sockets: Set<Socket> = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => { return; });
    socket.on("close", () => { closed += 1; });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, end)) as { id: number; method: string };
        buffer = buffer.slice(end + 1);
        if (message.method === "hello") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: HELLO })}\n`);
        else onSend(message.id, socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  scratch.push({ dir, server, sockets });
  return { path, closed: () => closed };
}

afterEach(async () => {
  for (const { dir, server, sockets } of scratch.splice(0)) {
    for (const socket of sockets) socket.destroy();   // a test may leave a connection held; the server cannot close with one live
    await new Promise((resolve) => server.close(resolve));
    rmSync(join(dir, "c.sock"), { force: true });   // the one file the fake core made; nothing is deleted recursively
    rmdirSync(dir);
  }
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const answer = (socket: Socket, id: number, result: unknown) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

/** What a hold reports, in order. */
function recorder() {
  const log: string[] = [];
  const ends: HcHeldEnd[] = [];
  return { log, ends, hold: (capMs: number) => ({ capMs, onHold: () => { log.push("hold"); }, onEnd: (end: HcHeldEnd) => { log.push(`end:${end.kind}`); ends.push(end); } }) };
}

describe("HcClient.call with a hold", () => {
  it("tells the caller its outcome is unknown on time, and keeps the connection open for the core's answer", async () => {
    const captured: { held: Socket | null } = { held: null };
    let sentId = 0;
    const core = await fakeCore((id, socket) => { captured.held = socket; sentId = id; });
    const r = recorder();
    const started = Date.now();
    await expect(new HcClient(core.path).call("terminal.send", {}, { timeoutMs: 120, hold: r.hold(5_000) })).rejects.toBeInstanceOf(HcOutcomeUnknownError);
    expect(Date.now() - started).toBeLessThan(1_000);   // the caller is told at its own timeout, not at the core's answer
    expect(r.log).toEqual(["hold"]);
    await sleep(150);
    expect(core.closed(), "the connection is still open").toBe(0);
    answer(must(captured.held), sentId, { started: true, status: "working", turn: 3 });
    await sleep(80);
    expect(r.log).toEqual(["hold", "end:reply"]);
    expect(r.ends[0]).toEqual({ kind: "reply", result: { started: true, status: "working", turn: 3 } });
  });

  it("without a hold, the caller's timeout closes the connection (the control: this is what drops a waiting send on measured cores)", async () => {
    const core = await fakeCore(() => { return; });
    await expect(new HcClient(core.path).call("terminal.send", {}, { timeoutMs: 120 })).rejects.toBeInstanceOf(HcOutcomeUnknownError);
    await sleep(100);
    expect(core.closed()).toBe(1);
  });

  it("an answer before the caller's timeout is an ordinary reply: the hold never starts and the connection closes", async () => {
    const core = await fakeCore((id, socket) => answer(socket, id, { turn: 1 }));
    const r = recorder();
    await expect(new HcClient(core.path).call("terminal.send", {}, { timeoutMs: 2_000, hold: r.hold(5_000) })).resolves.toEqual({ turn: 1 });
    await sleep(100);
    expect(r.log).toEqual([]);
    expect(core.closed()).toBe(1);
  });

  it("a refusal that arrives after the caller gave up is reported as an error end, not as a reply", async () => {
    const captured: { held: Socket | null } = { held: null };
    let sentId = 0;
    const core = await fakeCore((id, socket) => { captured.held = socket; sentId = id; });
    const r = recorder();
    await expect(new HcClient(core.path).call("terminal.send", {}, { timeoutMs: 100, hold: r.hold(5_000) })).rejects.toBeInstanceOf(HcOutcomeUnknownError);
    must(captured.held).write(`${JSON.stringify({ jsonrpc: "2.0", id: sentId, error: { code: -32000, message: "blocked", data: { kind: "blocked" } } })}\n`);
    await sleep(80);
    expect(r.ends).toHaveLength(1);
    expect(must(r.ends[0]).kind).toBe("error");
    expect((r.ends[0] as Extract<HcHeldEnd, { kind: "error" }>).error).toBeInstanceOf(HcError);
    expect(core.closed()).toBe(1);
  });

  it("the core closing the connection without an answer ends the hold as closed, once", async () => {
    const captured: { held: Socket | null } = { held: null };
    const core = await fakeCore((_id, socket) => { captured.held = socket; });
    const r = recorder();
    await expect(new HcClient(core.path).call("terminal.send", {}, { timeoutMs: 100, hold: r.hold(5_000) })).rejects.toBeInstanceOf(HcOutcomeUnknownError);
    must(captured.held).destroy();
    await sleep(120);
    expect(r.log).toEqual(["hold", "end:closed"]);
  });

  it("past the cap with no answer the hold ends as `cap` and the connection is closed (a recorded outcome, never silence)", async () => {
    const core = await fakeCore(() => { return; });
    const r = recorder();
    await expect(new HcClient(core.path).call("terminal.send", {}, { timeoutMs: 100, hold: r.hold(250) })).rejects.toBeInstanceOf(HcOutcomeUnknownError);
    await sleep(500);
    expect(r.log).toEqual(["hold", "end:cap"]);
    expect(core.closed()).toBe(1);
  });
});

describe("HeldSends: the registry of holds", () => {
  it("names the version the premise was measured on and the bounds", () => {
    expect([...HC_HELD_SEND_MEASURED_VERSIONS]).toEqual(["0.1.22", "0.1.23"]);
    expect(HC_HELD_SEND_CAP_MS).toBe(300_000);
    expect(HC_HELD_SENDS_MAX).toBe(32);
  });

function triggerHold(hold: { onHold?: () => void }): void {
  if (!hold.onHold) throw new Error("Expected onHold callback");
  hold.onHold();
}

  it("a hold is unknown until it starts, open while held, and ended with how it ended", () => {
    let t = 1_000;
    const sends = new HeldSends({ now: () => instantOf(new Date(t)) }, { nowMs: () => t });
    const begun = must(sends.begin());
    expect(sends.state(begun.id)).toEqual({ kind: "unknown" });          // armed: the call is in flight and may not hold
    triggerHold(begun.hold);
    expect(sends.state(begun.id)).toEqual({ kind: "open", sinceMs: 1_000 });
    t = 2_000;
    begun.hold.onEnd({ kind: "cap" });
    expect(sends.state(begun.id)).toEqual({ kind: "ended", end: { kind: "cap" }, atMs: 2_000 });
  });

  it("an id this process never held is unknown (a hold of a daemon that has stopped)", () => {
    expect(new HeldSends(systemClock, nodeMonotonicClock).state("not-a-hold")).toEqual({ kind: "unknown" });
  });

  it("releases a call that finished before it held, so nothing is kept for it", () => {
    const sends = new HeldSends(systemClock, nodeMonotonicClock);
    const begun = must(sends.begin());
    expect(sends.openCount()).toBe(1);
    sends.release(begun.id);
    expect(sends.openCount()).toBe(0);
    triggerHold(begun.hold);                      // a release of an armed entry only: an open one is not released
    sends.release(begun.id);
    expect(sends.state(begun.id).kind).toBe("open");
  });

  it("refuses a hold at the concurrent bound and takes one again when a hold ends", () => {
    const sends = new HeldSends(systemClock, nodeMonotonicClock, 1_000, 2);
    const a = must(sends.begin());
    const b = must(sends.begin());
    expect(sends.begin()).toBeNull();
    triggerHold(a.hold);
    a.hold.onEnd({ kind: "reply", result: null });
    expect(sends.openCount()).toBe(1);
    expect(sends.begin()).not.toBeNull();
    expect(b.id).not.toBe(a.id);
  });

  it("forgets a finished hold after fifteen minutes, and only then", () => {
    let t = 0;
    const sends = new HeldSends({ now: () => instantOf(new Date(t)) }, { nowMs: () => t });
    const a = must(sends.begin());
    triggerHold(a.hold);
    a.hold.onEnd({ kind: "closed", reason: "x" });
    t = 14 * 60_000;
    sends.begin();
    expect(sends.state(a.id).kind).toBe("ended");
    t = 16 * 60_000;
    sends.begin();
    expect(sends.state(a.id)).toEqual({ kind: "unknown" });
  });

  it("tells the caller's own onEnd as well as keeping the record", () => {
    const heard: string[] = [];
    const sends = new HeldSends(systemClock, nodeMonotonicClock);
    const begun = must(sends.begin((end) => { heard.push(end.kind); }));
    triggerHold(begun.hold);
    begun.hold.onEnd({ kind: "cap" });
    expect(heard).toEqual(["cap"]);
    expect(sends.state(begun.id).kind).toBe("ended");
  });
});

describe("HcInput.submitText and the holds", () => {
  /** Nothing here attaches: a submit is one terminal.send. */
  const noAttach: HcAttachOpener = { open: () => Promise.reject(new Error("a submit attaches nothing")) };
  const input = (path: string, heldSends: HeldSends, timeoutMs = 120) => new HcInput(new HcClient(path), noAttach, { deliveryTimeoutMs: timeoutMs, heldSends });

  it("a caller's timeout is delivery_outcome_unknown WITH the id of the connection the daemon now holds, and the registry then hears the core's answer", async () => {
    const captured: { held: Socket | null } = { held: null };
    let sentId = 0;
    const core = await fakeCore((id, socket) => { captured.held = socket; sentId = id; });
    const sends = new HeldSends(systemClock, nodeMonotonicClock);
    const heard: string[] = [];
    const result = await input(core.path, sends).submitText("qa@rig", "hello", { onHeldEnd: (end) => { heard.push(end.kind); } });
    expect(result).toMatchObject({ ok: false, code: "delivery_outcome_unknown" });
    expect(!result.ok && typeof result.heldId === "string").toBe(true);
    const id = result.ok ? "" : must(result.heldId);
    expect(sends.state(id).kind).toBe("open");
    expect(result.ok ? "" : result.message).toMatch(/only while this daemon holds its connection/);
    answer(must(captured.held), sentId, { started: true, status: "idle", turn: 2 });
    await sleep(80);
    expect(sends.state(id)).toMatchObject({ kind: "ended", end: { kind: "reply", result: { turn: 2 } } });
    expect(heard).toEqual(["reply"]);
  });

  it("an answer in time is an ordinary success and leaves no hold behind", async () => {
    const core = await fakeCore((id, socket) => answer(socket, id, { started: true, status: "idle", turn: 1 }));
    const sends = new HeldSends(systemClock, nodeMonotonicClock);
    await expect(input(core.path, sends, 2_000).submitText("qa@rig", "hello")).resolves.toMatchObject({ ok: true, turn: 1 });
    expect(sends.openCount()).toBe(0);
  });

  it("a send that finds the bound of holds reached is not held: it says so (heldLost) and carries no heldId, and the core's connection closes as before", async () => {
    const core = await fakeCore(() => { return; });
    const sends = new HeldSends(systemClock, nodeMonotonicClock, 1_000, 0);
    const result = await input(core.path, sends).submitText("qa@rig", "hello");
    expect(result).toMatchObject({ ok: false, code: "delivery_outcome_unknown" });
    expect(!result.ok && result.heldLost?.startsWith("not_held")).toBe(true);
    expect(result.ok ? "x" : result.heldId).toBeUndefined();
    await sleep(100);
    expect(core.closed()).toBe(1);
  });

  it("a call that fails without ever holding (the core refuses it) releases its slot and carries no heldId", async () => {
    const core = await fakeCore((id, socket) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "no such terminal", data: { kind: "not_found" } } })}\n`));
    const sends = new HeldSends(systemClock, nodeMonotonicClock);
    const result = await input(core.path, sends, 2_000).submitText("qa@rig", "hello");
    expect(result).toMatchObject({ ok: false, code: "session_not_found" });
    expect(result.ok ? "x" : result.heldId).toBeUndefined();
    expect(sends.openCount()).toBe(0);
  });

  it("heldSendState answers from the registry the input was given, and `unknown` for an id it never held", async () => {
    const core = await fakeCore(() => { return; });
    const sends = new HeldSends(systemClock, nodeMonotonicClock);
    const target = input(core.path, sends);
    const result = await target.submitText("qa@rig", "hello");
    expect(target.heldSendState(result.ok ? "" : must(result.heldId)).kind).toBe("open");
    expect(target.heldSendState("never-held")).toEqual({ kind: "unknown" });
  });
});
