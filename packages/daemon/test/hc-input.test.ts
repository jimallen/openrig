import { describe, expect, it } from "vitest";
import type { HcTerminal } from "../src/adapters/hc-client.js";
import { HcClient, HcError, HcOutcomeUnknownError, HcUnavailableError } from "../src/adapters/hc-client.js";
import type { HcAttachEnd, HcAttachHandlers, HcAttachOpener, HcAttachParams, HcAttachment } from "../src/adapters/hc-attach.js";
import { hcTerminalName } from "../src/adapters/hc-host.js";
import { HcInput, bracketedPasteOn, mapTmuxKeys, type HcInputGuard } from "../src/adapters/hc-input.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { nodeId } from "../src/domain/node-id.js";
import type { TmuxFileOps } from "../src/adapters/tmux.js";
import { terminalLaunchMarker } from "../src/adapters/terminal-launch-marker.js";
import { must } from "./helpers/must.js";

/** workspaces-sgoa: a typed shell line leads with exactly one space (a startup still reading the terminal eats it instead of
 *  the launch's first character); the rest is the line these rows pin. */
function typed(line: unknown): string {
  if (typeof line !== "string") throw new Error(`not a typed line: ${String(line)}`);
  expect(line).toMatch(/^ \S/);
  return line.slice(1);
}


const SEAT = "qa@rig";
const ADDRESS = hcTerminalName(SEAT);

function terminal(over: Partial<HcTerminal> = {}): HcTerminal {
  return { address: "t4", name: ADDRESS, labels: {}, argv: [], cwd: "/", state: "live", created_ms: 0, screen: "exact", cols: 120, rows: 40, ...over };
}

interface Call { method: string; params: Record<string, unknown>; timeoutMs?: number | undefined }

/** A client that answers from a table of method to result-or-error, and records every call. */
function fakeClient(answers: Record<string, unknown>): { client: HcClient; calls: Call[] } {
  const calls: Call[] = [];
  class TableClient extends HcClient {
    override call<T>(method: string, params: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<T> {
      calls.push({ method, params, timeoutMs: options.timeoutMs });
      const answer = answers[method];
      const value: unknown = typeof answer === "function" ? (answer as () => unknown)() : answer;
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve(value as T);
    }
  }
  return { client: new TableClient("/nonexistent"), calls };
}

interface Attached { opened: HcAttachParams[]; written: Buffer[]; detached: number; events: string[] }

/** An opener whose attachment paints `paint` on open, records writes, and ends as `detach` says. */
function fakeAttach(paint: string | string[] | null, options: { detach?: HcAttachEnd; failOpen?: Error; endAfterPaint?: HcAttachEnd; streamEveryMs?: number; openMs?: number; paintDelayMs?: number; framesDuringOpen?: boolean } = {}): { opener: HcAttachOpener; seen: Attached } {
  const seen: Attached = { opened: [], written: [], detached: 0, events: [] };
  const opener: HcAttachOpener = {
    async open(params: HcAttachParams, handlers: HcAttachHandlers): Promise<HcAttachment> {
      if (options.failOpen) throw options.failOpen;
      seen.opened.push(params);
      seen.events.push("open");
      const chunks = paint === null ? [] : typeof paint === "string" ? [paint] : paint;
      // workspaces-jd09: `openMs` is a slow attach handshake (the paint cannot come before it ends); `paintDelayMs` is how long after the open
      // the first frame comes; `framesDuringOpen` lets the frames come while the handshake is still going, as when the paint shares its chunk.
      const schedule = () => { chunks.forEach((chunk, i) => setTimeout(() => { handlers.onData(Buffer.from(chunk, "latin1")); }, (options.paintDelayMs ?? 0) + i * 12)); };
      if (options.framesDuringOpen) schedule();
      if (options.openMs) await new Promise((resolve) => setTimeout(resolve, options.openMs));
      if (!options.framesDuringOpen) schedule();
      // A program that never stops painting: output every few ms until the write goes in.
      if (options.streamEveryMs) {
        const timer = setInterval(() => { if (seen.written.length > 0) clearInterval(timer); else handlers.onData(Buffer.from(".")); }, options.streamEveryMs);
      }
      if (options.endAfterPaint) setTimeout(() => { handlers.onEnd(must(options.endAfterPaint)); }, 0);
      return {
        terminal: terminal(), observe: false,
        write: (data) => { seen.events.push("write"); seen.written.push(typeof data === "string" ? Buffer.from(data) : data); },
        resize: () => { return; },
        detach: () => { seen.detached++; seen.events.push("detach"); return Promise.resolve(options.detach ?? { reason: "detached" }); },
      };
    },
  };
  return { opener, seen };
}

const FAST = { paintSettleMs: 5, paintMaxMs: 50, paintFirstMs: 80 };
const BRACKETED_PAINT = "\x1b[!p\x1b[?2004l\x1b[H\x1b[2J\x1b[?2004hREADY";
const PLAIN_PAINT = "\x1b[!p\x1b[?2004l\x1b[H\x1b[2JREADY";

describe("mapTmuxKeys", () => {
  it.each([
    [["Enter"], ["enter"]], [["Escape"], ["esc"]], [["BTab"], ["shift+tab"]], [["BSpace"], ["backspace"]], [["DC"], ["delete"]], [["IC"], ["insert"]],
    [["PgUp"], ["pageup"]], [["PageDown"], ["pagedown"]], [["NPage"], ["pagedown"]], [["F5"], ["f5"]], [["Up", "Left"], ["up", "left"]],
    [["C-c"], ["ctrl+c"]], [["C-C"], ["ctrl+c"]], [["M-x"], ["alt+x"]], [["S-Up"], ["shift+up"]], [["C-Space"], ["ctrl+space"]],
    [["3"], ["3"]], [["a"], ["a"]], [["/"], ["/"]], [["-"], ["-"]],
    [["A"], ["shift+a"]], [["Z"], ["shift+z"]],
    [["", "a", ""], ["a"]], [["", ""], []],
  ])("maps %j to %j", (keys, expected) => {
    expect(mapTmuxKeys(keys)).toEqual({ ok: true, keys: expected });
  });

  it.each([["hello"], [":"], ["é"], [" "], ["M-X"], ["C-["], ["C-M-x"], ["F13"], ["KP1"], ["enter"], ["ctrl+c"]])("refuses %j, naming it", (key) => {
    expect(mapTmuxKeys(["a", key])).toEqual({ ok: false, key });
  });
});

describe("bracketedPasteOn", () => {
  it.each([
    ["\x1b[?2004h", true], ["\x1b[?2004l", false], ["", false],
    ["\x1b[?2004l\x1b[?2004h", true], ["\x1b[?2004h\x1b[?2004l", false],
    ["\x1b[?1004;2004h", true], ["\x1b[?2004;1004l", false],
    ["\x1b[?12004h", false], ["\x1b[?20040h", false], ["\x1b[2004h", false],
  ])("reads %j as %s", (bytes, on) => {
    expect(bracketedPasteOn(bytes)).toBe(on);
  });
});

describe("HcInput.sendText", () => {
  const live = { "terminal.get": terminal() };

  it("attaches as a writer at the terminal's own size, brackets for a bracketed program, and detaches", async () => {
    const { client, calls } = fakeClient(live);
    const { opener, seen } = fakeAttach(BRACKETED_PAINT);
    await expect(new HcInput(client, opener, FAST).sendText(SEAT, "hello")).resolves.toEqual({ ok: true });
    expect(calls).toEqual([{ method: "terminal.get", params: { terminal: ADDRESS }, timeoutMs: undefined }]);
    expect(seen.opened).toEqual([{ terminal: "t4", cols: 120, rows: 40 }]);
    expect(seen.written.map((b) => b.toString())).toEqual(["\x1b[200~hello\x1b[201~"]);
    expect(seen.events.slice(0, 3)).toEqual(["open", "write", "detach"]);
  });

  it("waits out a first paint that comes in pieces, so a mode stated in a later piece still counts", async () => {
    const { opener, seen } = fakeAttach(["\x1b[!p\x1b[?2004l\x1b[H", "READY\x1b[?2004h"]);
    await new HcInput(fakeClient(live).client, opener, { paintSettleMs: 40, paintMaxMs: 400, paintFirstMs: 200 }).sendText(SEAT, "x");
    expect(seen.written.map((b) => b.toString())).toEqual(["\x1b[200~x\x1b[201~"]);
  });

  it("stops waiting for the paint of a program that never stops writing, after paintMaxMs", async () => {
    const { opener, seen } = fakeAttach(["\x1b[?2004h"], { streamEveryMs: 3 });
    await new HcInput(fakeClient(live).client, opener, { paintSettleMs: 30, paintMaxMs: 90, paintFirstMs: 200 }).sendText(SEAT, "x");
    expect(seen.written.map((b) => b.toString())).toEqual(["\x1b[200~x\x1b[201~"]);
  });

  it("writes the text as it stands to a program that did not turn bracketed paste on", async () => {
    const { opener, seen } = fakeAttach(PLAIN_PAINT);
    await new HcInput(fakeClient(live).client, opener, FAST).sendText(SEAT, "a\nb");
    expect(seen.written.map((b) => b.toString())).toEqual(["a\nb"]);
  });

  it("never brackets key input, and does not wait for a paint it does not need", async () => {
    const { opener, seen } = fakeAttach(null);
    await expect(new HcInput(fakeClient(live).client, opener, FAST).sendText(SEAT, "3", undefined, { bracketed: false })).resolves.toEqual({ ok: true });
    expect(seen.written.map((b) => b.toString())).toEqual(["3"]);
  });

  describe("the first-paint clock starts when the attach has OPENED, not before the handshake (workspaces-jd09)", () => {
    const send = (fake: ReturnType<typeof fakeAttach>) => new HcInput(fakeClient(live).client, fake.opener, FAST).sendText(SEAT, "hello");
    const SLOW_OPEN_MS = 400;   // five times the 80 ms first-paint budget

    it("control: a prompt handshake and a paint inside the budget: the text goes in, bracketed", async () => {
      const fake = fakeAttach(BRACKETED_PAINT);
      await expect(send(fake)).resolves.toEqual({ ok: true });
      expect(fake.seen.written.map((b) => b.toString()).join("")).toContain("\x1b[200~hello");
    });

    it("a handshake slower than the whole budget does not spend it: the paint that comes right after the open is read and the text goes in", async () => {
      const fake = fakeAttach(BRACKETED_PAINT, { openMs: SLOW_OPEN_MS });
      await expect(send(fake)).resolves.toEqual({ ok: true });
      expect(fake.seen.written.map((b) => b.toString()).join("")).toContain("\x1b[200~hello");
    });

    it("a paint that came while the handshake was still going counts too (the clock is not armed over a frame that is already there)", async () => {
      const fake = fakeAttach(BRACKETED_PAINT, { openMs: SLOW_OPEN_MS, framesDuringOpen: true });
      await expect(send(fake)).resolves.toEqual({ ok: true });
    });

    it("a frame that came during a short handshake leaves nothing to arm, even when the settle is longer than the first-paint budget (verify-sec jd09: the guard is not equivalent)", async () => {
      // settle 400 ms > first 100 ms: a clock armed over the already-seen frame would fire at open + 100 ms, before the paint's own settle at
      // frame + 400 ms, and refuse a terminal that had painted. The handshake (30 ms) ends well inside the settle.
      const fake = fakeAttach(BRACKETED_PAINT, { openMs: 30, framesDuringOpen: true });
      const input = new HcInput(fakeClient(live).client, fake.opener, { paintSettleMs: 400, paintMaxMs: 800, paintFirstMs: 100 });
      await expect(input.sendText(SEAT, "hello")).resolves.toEqual({ ok: true });
      expect(fake.seen.written.map((b) => b.toString()).join("")).toContain("\x1b[200~hello");
    });

    it("the clock does run, from the open: a slow handshake and then no frame inside the budget is still refused, and nothing is written", async () => {
      const fake = fakeAttach(BRACKETED_PAINT, { openMs: SLOW_OPEN_MS, paintDelayMs: 600 });
      await expect(send(fake)).resolves.toMatchObject({ ok: false, code: "paste_mode_unknown" });
      expect(fake.seen.written).toEqual([]);
    });

    it("a terminal that truly paints nothing is refused after a slow handshake as before", async () => {
      const fake = fakeAttach(null, { openMs: SLOW_OPEN_MS });
      await expect(send(fake)).resolves.toMatchObject({ ok: false, code: "paste_mode_unknown" });
      expect(fake.seen.written).toEqual([]);
    });
  });

  it("writes nothing and says why when no first paint tells the paste mode", async () => {
    const { opener, seen } = fakeAttach(null);
    await expect(new HcInput(fakeClient(live).client, opener, FAST).sendText(SEAT, "x")).resolves.toMatchObject({ ok: false, code: "paste_mode_unknown" });
    expect(seen.written).toEqual([]);
    expect(seen.detached).toBeGreaterThan(0);
  });

  it("refuses text that holds the paste-end sequence only when it would bracket it", async () => {
    const text = "a\x1b[201~b";
    const bracketed = fakeAttach(BRACKETED_PAINT);
    await expect(new HcInput(fakeClient(live).client, bracketed.opener, FAST).sendText(SEAT, text)).resolves.toMatchObject({ ok: false, code: "paste_terminator" });
    expect(bracketed.seen.written).toEqual([]);
    const plain = fakeAttach(PLAIN_PAINT);
    await expect(new HcInput(fakeClient(live).client, plain.opener, FAST).sendText(SEAT, text)).resolves.toEqual({ ok: true });
    expect(plain.seen.written.map((b) => b.toString())).toEqual([text]);
  });

  it("does nothing for empty text", async () => {
    const { client, calls } = fakeClient(live);
    const { opener, seen } = fakeAttach(PLAIN_PAINT);
    await expect(new HcInput(client, opener, FAST).sendText(SEAT, "")).resolves.toEqual({ ok: true });
    expect(calls).toEqual([]);
    expect(seen.opened).toEqual([]);
  });

  it("refuses a blocked program by default, naming what it asked, and writes nothing", async () => {
    const blocked = terminal({ status: { state: "blocked", kind: "permission" } });
    const { opener, seen } = fakeAttach(PLAIN_PAINT);
    const result = await new HcInput(fakeClient({ "terminal.get": blocked }).client, opener, FAST).sendText(SEAT, "x");
    expect(result).toMatchObject({ ok: false, code: "seat_blocked" });
    expect(result.ok === false && result.message).toContain("permission");
    expect(seen.opened).toEqual([]);
    const allowed = fakeAttach(PLAIN_PAINT);
    await expect(new HcInput(fakeClient({ "terminal.get": blocked }).client, allowed.opener, FAST).sendText(SEAT, "x", undefined, { blocked: "allow" })).resolves.toEqual({ ok: true });
  });

  it("reads a finished terminal as session_not_found", async () => {
    const { opener } = fakeAttach(PLAIN_PAINT);
    await expect(new HcInput(fakeClient({ "terminal.get": terminal({ state: "finished", reason: "killed" }) }).client, opener, FAST).sendText(SEAT, "x"))
      .resolves.toMatchObject({ ok: false, code: "session_not_found" });
  });

  it("treats a failed attach as nothing delivered, whatever the failure", async () => {
    const reasons: [Error, string][] = [
      [new HcUnavailableError("no socket"), "transport_unavailable"],
      [new HcOutcomeUnknownError("no reply", "terminal.attach"), "transport_unavailable"],
      [new HcError("m", "finished", -32000), "session_not_found"],
    ];
    for (const [failOpen, code] of reasons) {
      const { opener } = fakeAttach(PLAIN_PAINT, { failOpen });
      await expect(new HcInput(fakeClient(live).client, opener, FAST).sendText(SEAT, "x")).resolves.toMatchObject({ ok: false, code });
    }
  });

  it("does not call a write a success when the core never confirmed it", async () => {
    for (const detach of [{ reason: "no_answer" }, { reason: "core_lost" }] as HcAttachEnd[]) {
      const { opener } = fakeAttach(PLAIN_PAINT, { detach });
      await expect(new HcInput(fakeClient(live).client, opener, FAST).sendText(SEAT, "x")).resolves.toMatchObject({ ok: false, code: "delivery_outcome_unknown" });
    }
    const ended = fakeAttach(PLAIN_PAINT, { detach: { reason: "program_ended", exitCode: 0, signal: null, endReason: "exited", finishedMs: 1 } });
    await expect(new HcInput(fakeClient(live).client, ended.opener, FAST).sendText(SEAT, "x")).resolves.toMatchObject({ ok: false, code: "session_not_found" });
  });

  it("writes nothing when the program ended before the write", async () => {
    const { opener, seen } = fakeAttach(PLAIN_PAINT, { endAfterPaint: { reason: "program_ended", exitCode: 0, signal: null, endReason: "exited", finishedMs: 1 } });
    await expect(new HcInput(fakeClient(live).client, opener, FAST).sendText(SEAT, "x")).resolves.toMatchObject({ ok: false, code: "session_not_found" });
    expect(seen.written).toEqual([]);
  });
});

/** The delivery guard: the lease wraps the work and the synchronous check comes right before the write. */
describe("the delivery guard", () => {
  it("keeps node-targeted sends and keys on the verified HC address under the node lease", async () => {
    const node = nodeId("n1"); const checked: string[] = [];
    const guard: HcInputGuard = { input: (_seat, fn) => fn(), checkInput: () => { throw new Error("name guard used"); },
      inputNode: (id, address, fn) => { checked.push(`lease:${id}:${address}`); return fn(); }, checkInputNode: (id, address) => { checked.push(`check:${id}:${address}`); } };
    const { client, calls } = fakeClient({ "terminal.get": terminal(), "terminal.send": { turn: 1 }, "terminal.keys": {} });
    const input = new HcInput(client, fakeAttach(null).opener, { guard });
    expect((await input.submitText(SEAT, "hello", { terminalAddress: "t4", guardIdentity: node })).ok).toBe(true);
    expect((await input.sendKeys(SEAT, ["Enter"], undefined, { terminalAddress: "t4", guardIdentity: node })).ok).toBe(true);
    expect(calls.map((call) => [call.method, call.params["terminal"]])).toEqual([["terminal.send", "t4"], ["terminal.get", "t4"], ["terminal.keys", "t4"]]);
    expect(checked).toEqual(["lease:n1:t4", "check:n1:t4", "lease:n1:t4", "check:n1:t4"]);
  });

  it("refuses a node-targeted write when the node lease is unavailable", async () => {
    const { client, calls } = fakeClient({ "terminal.send": { turn: 1 } });
    const result = await new HcInput(client, fakeAttach(null).opener).submitText(SEAT, "hello", { terminalAddress: "t4", guardIdentity: nodeId("n1") });
    expect(result).toMatchObject({ ok: false, code: "guard_target_unknown" });
    expect(calls).toEqual([]);
  });

  it("refuses an address or node supplied without its matching counterpart", async () => {
    const { client, calls } = fakeClient({ "terminal.send": { turn: 1 }, "terminal.keys": {} });
    const input = new HcInput(client, fakeAttach(null).opener);
    expect(await input.submitText(SEAT, "hello", { terminalAddress: "t4" })).toMatchObject({ ok: false, code: "guard_target_unknown" });
    expect(await input.sendKeys(SEAT, ["Enter"], undefined, { guardIdentity: nodeId("n1") })).toMatchObject({ ok: false, code: "guard_target_unknown" });
    expect(calls).toEqual([]);
  });

  function guardLog(checkError?: Error): { guard: HcInputGuard; log: string[] } {
    const log: string[] = [];
    const guard: HcInputGuard = {
      input: async (name, fn) => { log.push(`input:${name}`); const out = await fn(); log.push("input-done"); return out; },
      checkInput: (name) => { log.push(`check:${name}`); if (checkError) throw checkError; },
    };
    return { guard, log };
  }

  it("takes the lease for the seat, checks just before the write, then calls beforeInput", async () => {
    const { guard, log } = guardLog();
    const { client } = fakeClient({ "terminal.get": terminal() });
    const { opener, seen } = fakeAttach(PLAIN_PAINT);
    await new HcInput(client, opener, { ...FAST, guard }).sendText(SEAT, "x", () => { log.push("before"); seen.events.push("before"); });
    expect(log).toEqual([`input:${SEAT}`, `check:${SEAT}`, "before", "input-done"]);
    expect(seen.events.indexOf("before")).toBeGreaterThan(seen.events.indexOf("open"));
    expect(seen.events.indexOf("before")).toBeLessThan(seen.events.indexOf("write"));
  });

  it.each(["sendText", "sendKeys", "sendShellCommand", "submitText"] as const)("%s writes nothing when the last check refuses, and returns the guard's own code", async (method) => {
    const { guard } = guardLog(new DeliveryGuardError("guard_target_changed", "Input target changed; no input written."));
    const { client, calls } = fakeClient({ "terminal.get": terminal(), "terminal.keys": {}, "terminal.send": { turn: 0 } });
    const { opener, seen } = fakeAttach(PLAIN_PAINT);
    const input = new HcInput(client, opener, { ...FAST, guard, fileOps: noFiles() });
    const result = method === "sendText" ? await input.sendText(SEAT, "x")
      : method === "sendKeys" ? await input.sendKeys(SEAT, ["Enter"])
      : method === "sendShellCommand" ? await input.sendShellCommand(SEAT, "echo hi")
      : await input.submitText(SEAT, "x");
    expect(result).toMatchObject({ ok: false, code: "guard_target_changed" });
    expect(seen.written).toEqual([]);
    expect(calls.filter((c) => c.method === "terminal.keys" || c.method === "terminal.send")).toEqual([]);
  });

  it("returns the lease's refusal when the guard will not give one", async () => {
    const guard: HcInputGuard = { input: () => Promise.reject(new DeliveryGuardError("typing_guard_enabled", "paused")), checkInput: () => { return; } };
    const { client, calls } = fakeClient({ "terminal.keys": {} });
    await expect(new HcInput(client, fakeAttach(null).opener, { guard }).sendKeys(SEAT, ["Enter"])).resolves.toMatchObject({ ok: false, code: "typing_guard_enabled" });
    expect(calls).toEqual([]);
  });
});

describe("HcInput.sendKeys", () => {
  it("presses the mapped keys on the seat's terminal, with the delivery deadline", async () => {
    const { client, calls } = fakeClient({ "terminal.get": terminal(), "terminal.keys": { turn: 0 } });
    await expect(new HcInput(client, fakeAttach(null).opener, { deliveryTimeoutMs: 1234 }).sendKeys(SEAT, ["C-c", "A", "Enter"])).resolves.toEqual({ ok: true });
    expect(calls.at(-1)).toEqual({ method: "terminal.keys", params: { terminal: ADDRESS, keys: ["ctrl+c", "shift+a", "enter"] }, timeoutMs: 1234 });
  });

  it("refuses an unsupported key before it reads or presses anything", async () => {
    const { client, calls } = fakeClient({});
    await expect(new HcInput(client, fakeAttach(null).opener).sendKeys(SEAT, ["a", "hello"])).resolves.toMatchObject({ ok: false, code: "unsupported_key" });
    expect(calls).toEqual([]);
  });

  it("refuses a blocked program by default and presses nothing; allowed, it does not even read the status", async () => {
    const blocked = terminal({ status: { state: "blocked", kind: null } });
    const refuse = fakeClient({ "terminal.get": blocked, "terminal.keys": {} });
    await expect(new HcInput(refuse.client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"])).resolves.toMatchObject({ ok: false, code: "seat_blocked" });
    expect(refuse.calls.map((c) => c.method)).toEqual(["terminal.get"]);
    const allow = fakeClient({ "terminal.get": blocked, "terminal.keys": {} });
    await expect(new HcInput(allow.client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"], undefined, { blocked: "allow" })).resolves.toEqual({ ok: true });
    expect(allow.calls.map((c) => c.method)).toEqual(["terminal.keys"]);
  });

  it("does not refuse a program that never reported a status, or one that is merely working", async () => {
    for (const status of [undefined, null, { state: "working" }, { state: "idle" }]) {
      const { client } = fakeClient({ "terminal.get": terminal({ status }), "terminal.keys": {} });
      await expect(new HcInput(client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"])).resolves.toEqual({ ok: true });
    }
  });

  it("presses nothing for only empty names, and runs beforeInput right before a real press", async () => {
    const quiet = fakeClient({});
    await expect(new HcInput(quiet.client, fakeAttach(null).opener).sendKeys(SEAT, ["", ""])).resolves.toEqual({ ok: true });
    expect(quiet.calls).toEqual([]);
    const order: string[] = [];
    const { client } = fakeClient({ "terminal.get": terminal(), "terminal.keys": () => { order.push("keys"); return {}; } });
    await new HcInput(client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"], () => order.push("before"));
    expect(order).toEqual(["before", "keys"]);
  });

  it("reads a reply that never came as an unknown outcome to verify, and unreachable as nothing sent", async () => {
    const unknown = fakeClient({ "terminal.get": terminal(), "terminal.keys": new HcOutcomeUnknownError("terminal.keys: no reply in 5 ms", "terminal.keys") });
    const result = await new HcInput(unknown.client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"]);
    expect(result).toMatchObject({ ok: false, code: "delivery_outcome_unknown" });
    expect(result.ok === false && result.message).toContain("verify");
    const gone = fakeClient({ "terminal.get": new HcUnavailableError("down") });
    await expect(new HcInput(gone.client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"])).resolves.toMatchObject({ ok: false, code: "transport_unavailable" });
  });

  it.each([
    ["not_found", "session_not_found"], ["finished", "session_not_found"], ["unavailable", "transport_unavailable"],
    ["blocked", "seat_blocked"], ["status_mismatch", "status_mismatch"], ["invalid_params", "hc_refused"],
  ])("maps hc's %s to %s without echoing the core's text", async (kind, code) => {
    const { client } = fakeClient({ "terminal.get": terminal(), "terminal.keys": new HcError("SECRET-IN-CORE-TEXT", kind, -32000) });
    const result = await new HcInput(client, fakeAttach(null).opener).sendKeys(SEAT, ["Enter"]);
    expect(result).toMatchObject({ ok: false, code });
    expect(JSON.stringify(result)).not.toContain("SECRET-IN-CORE-TEXT");
  });
});

describe("HcInput.submitText", () => {
  const sent = { started: true, status: "idle", turn: 3, wait: null };

  it("sends exactly the terminal and text, and returns what hc reported", async () => {
    const { client, calls } = fakeClient({ "terminal.send": sent });
    await expect(new HcInput(client, fakeAttach(null).opener, { deliveryTimeoutMs: 777 }).submitText(SEAT, "hi")).resolves.toEqual({ ok: true, started: true, status: "idle", turn: 3 });
    expect(calls).toEqual([{ method: "terminal.send", params: { terminal: ADDRESS, text: "hi" }, timeoutMs: 777 }]);
  });

  it("takes a deadline of its own over the default", async () => {
    const { client, calls } = fakeClient({ "terminal.send": sent });
    await new HcInput(client, fakeAttach(null).opener, { deliveryTimeoutMs: 777 }).submitText(SEAT, "hi", { timeoutMs: 55 });
    expect(must(calls[0]).timeoutMs).toBe(55);
  });

  it("passes force, if and wait through, and lets the wait's own timeout extend the call's deadline", async () => {
    const { client, calls } = fakeClient({ "terminal.send": { ...sent, wait: { ended: true } } });
    const result = await new HcInput(client, fakeAttach(null).opener, { deliveryTimeoutMs: 1000 }).submitText(SEAT, "hi", { force: true, ifStatus: "idle", wait: true, waitTimeoutSec: 9 });
    expect(result).toEqual({ ok: true, started: true, status: "idle", turn: 3, wait: { ended: true } });
    expect(calls[0]).toEqual({ method: "terminal.send", params: { terminal: ADDRESS, text: "hi", force: true, if: "idle", wait: true, timeout: 9 }, timeoutMs: 10_000 });
  });

  it("returns null for a program that reports no status, not false", async () => {
    const { client } = fakeClient({ "terminal.send": { turn: 0 } });
    await expect(new HcInput(client, fakeAttach(null).opener).submitText(SEAT, "hi")).resolves.toEqual({ ok: true, started: null, status: null, turn: 0 });
  });

  it("reads a timeout as an unknown outcome, never a failure to retry", async () => {
    const { client } = fakeClient({ "terminal.send": new HcOutcomeUnknownError("terminal.send: no reply in 5 ms", "terminal.send") });
    const result = await new HcInput(client, fakeAttach(null).opener).submitText(SEAT, "hi");
    expect(result).toMatchObject({ ok: false, code: "delivery_outcome_unknown" });
    expect(result.ok === false && result.message).toMatch(/verify before sending again/);
  });

  it("maps hc's own refusals: blocked and status_mismatch both mean nothing was typed", async () => {
    const blocked = fakeClient({ "terminal.send": new HcError("t1 is blocked", "blocked", -32000, "read its screen first") });
    await expect(new HcInput(blocked.client, fakeAttach(null).opener).submitText(SEAT, "hi")).resolves.toMatchObject({ ok: false, code: "seat_blocked" });
    const mismatch = fakeClient({ "terminal.send": new HcError("t1 is working", "status_mismatch", -32000) });
    await expect(new HcInput(mismatch.client, fakeAttach(null).opener).submitText(SEAT, "hi", { ifStatus: "idle" })).resolves.toMatchObject({ ok: false, code: "status_mismatch" });
  });
});

function noFiles(): TmuxFileOps {
  return { writeFile: async () => { await Promise.resolve(); }, unlink: async () => { await Promise.resolve(); }, tmpName: () => "/tmp/openrig-tmux-send-1-00000000-0000-0000-0000-000000000000.txt", bufferName: () => "b" };
}

describe("HcInput.sendShellCommand", () => {
  const PATH = "/tmp/openrig-tmux-send-1-00000000-0000-0000-0000-000000000000.txt";
  const BOUNDARY = `printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?1049l\\033[H\\033[2J%s\\n' '${terminalLaunchMarker(PATH)}'\n`;

  function files(): { ops: TmuxFileOps; written: { path: string; content: string; mode?: number | undefined; flag?: string | undefined }[]; unlinked: string[] } {
    const written: { path: string; content: string; mode?: number | undefined; flag?: string | undefined }[] = [];
    const unlinked: string[] = [];
    return {
      written, unlinked,
      ops: {
        writeFile: (path, content, options) => { written.push({ path, content, mode: options?.mode, flag: options?.flag }); return Promise.resolve(); },
        unlink: (path) => { unlinked.push(path); return Promise.resolve(); },
        tmpName: () => PATH, bufferName: () => "b",
      },
    };
  }
  const shell = (name: string) => terminal({ foreground: { pid: 1, name, argv: [name], cwd: "/" } });

  it("stages the command in a private script that removes itself, and types only /bin/sh <script>", async () => {
    const f = files();
    const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
    await expect(new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "echo SECRET-VALUE")).resolves.toEqual({ ok: true });
    expect(f.written).toEqual([{ path: PATH, content: `/bin/rm -f -- '${PATH}'\necho SECRET-VALUE\n`, mode: 0o600, flag: "wx" }]);
    expect(calls).toEqual([{ method: "terminal.send", params: { terminal: ADDRESS, text: ` /bin/sh ${PATH}` }, timeoutMs: 30_000 }]);
    expect(JSON.stringify(calls)).not.toContain("SECRET-VALUE");
    expect(f.unlinked).toEqual([]);
  });

  // workspaces-sgoa: a launch line a shell's startup ate leaves its staged script behind (the script removes itself when run).
  it("launchLinePending: true while the staged script is still there, false once the shell has run it, false for another target", async () => {
    const f = files();
    const present: Set<string> = new Set();
    const ops: TmuxFileOps = { ...f.ops, writeFile: async (path, content, options) => { present.add(path); await f.ops.writeFile(path, content, options); }, exists: (path) => Promise.resolve(present.has(path)) };
    const input = new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: ops });
    await expect(input.sendShellCommand(SEAT, "claude")).resolves.toEqual({ ok: true });
    expect(await input.launchLinePending(SEAT)).toBe(true);
    expect(await input.launchScriptConsumed(SEAT)).toBe(false);
    expect(await input.launchLinePending("another-seat")).toBe(false);
    present.delete(PATH);
    expect(await input.launchLinePending(SEAT)).toBe(false);
    expect(await input.launchScriptConsumed(SEAT)).toBe(true);
  });

  it("launchLinePending: false when the line was typed as it stands (nothing staged), or when it cannot be told", async () => {
    const f = files();
    const typedDirect = new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: { ...f.ops, exists: () => Promise.resolve(true) } });
    await typedDirect.sendShellCommand(SEAT, "pi --continue", undefined, { stageIfLong: true });
    expect(await typedDirect.launchLinePending(SEAT)).toBe(false);
    const unwired = new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: f.ops });
    await unwired.sendShellCommand(SEAT, "claude");
    expect(await unwired.launchLinePending(SEAT)).toBe(false);
    const throwing = new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: { ...f.ops, exists: () => Promise.reject(new Error("EACCES")) } });
    await throwing.sendShellCommand(SEAT, "claude");
    expect(await throwing.launchLinePending(SEAT)).toBe(false);
    expect(await throwing.launchScriptConsumed(SEAT)).toBe(false);
  });

  it("replaces a staged launch anchor when a later launch is typed directly", async () => {
    const f = files();
    const input = new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: f.ops });
    expect(await input.sendShellCommand(SEAT, "claude")).toEqual({ ok: true });
    expect(input.launchAnchor(SEAT)).toBe(PATH);
    expect(await input.sendShellCommand(SEAT, "pi --continue", undefined, { stageIfLong: true })).toEqual({ ok: true });
    expect(input.launchAnchor(SEAT)).toBeNull();
  });

  it("replaces the staging shell with the command for execInScript", async () => {
    const f = files();
    await new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "pi run", undefined, { execInScript: true });
    expect(must(f.written[0]).content).toBe(`/bin/rm -f -- '${PATH}'\nexec pi run\n`);
  });

  it("types a short, widget-safe, single-line command as it stands for stageIfLong, and stages every other", async () => {
    const cases: [string, boolean][] = [
      ["pi --continue", false], ["pi (x)", true], ["pi 'x'", true], ["a\nb", true], ["a\tb", true], ["x".repeat(513), true], ["x".repeat(512), false],
    ];
    for (const [command, staged] of cases) {
      const f = files();
      const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
      await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, command, undefined, { stageIfLong: true });
      expect({ command: command.slice(0, 20), staged: f.written.length > 0 }).toEqual({ command: command.slice(0, 20), staged });
      expect(typed(must(calls.at(-1)).params["text"])).toBe(staged ? `/bin/sh ${PATH}` : command);
    }
  });

  it("sources the script in a POSIX pane shell for sourceInPane, with the command in a file of its own", async () => {
    const f = files();
    const { client, calls } = fakeClient({ "terminal.get": shell("-zsh"), "terminal.send": { turn: 0 } });
    await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "claude --resume", undefined, { sourceInPane: true });
    expect(f.written).toEqual([
      { path: `${PATH}.cmd`, content: `/bin/rm -f -- '${PATH}.cmd'\nclaude --resume\n`, mode: 0o600, flag: "wx" },
      { path: PATH, content: `/bin/rm -f -- '${PATH}'\n( . '${PATH}.cmd' )\n`, mode: 0o600, flag: "wx" },
    ]);
    expect(typed(must(calls.at(-1)).params["text"])).toBe(`. ${PATH}`);
  });

  it.each(["fish", "nu", "claude", ""])("runs the script with /bin/sh for sourceInPane when the pane's program is %j", async (name) => {
    const f = files();
    const { client, calls } = fakeClient({ "terminal.get": name ? shell(name) : terminal(), "terminal.send": { turn: 0 } });
    await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "x", undefined, { sourceInPane: true });
    expect(typed(must(calls.at(-1)).params["text"])).toBe(`/bin/sh ${PATH}`);
    expect(f.written).toHaveLength(1);
  });

  // OF-200: nothing may be left above the agent that could read the terminal after the agent ends.
  describe("as the terminal's program (asTerminalProgram)", () => {
    it("types exec /bin/sh <script>, which replaces the login shell, and stages the command exactly as before", async () => {
      const f = files();
      const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
      await expect(new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "echo SECRET-VALUE", undefined, { asTerminalProgram: true })).resolves.toEqual({ ok: true });
      expect(typed(must(calls.at(-1)).params["text"])).toBe(`exec /bin/sh ${PATH}`);
      expect(f.written).toEqual([{ path: PATH, content: `${BOUNDARY}/bin/rm -f -- '${PATH}'\necho SECRET-VALUE\n`, mode: 0o600, flag: "wx" }]);
      expect(JSON.stringify(calls)).not.toContain("SECRET-VALUE");
    });

    it("keeps visible rows for a shell-backed restart while printing a short boundary", async () => {
      const f = files();
      const input = new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: f.ops });
      expect(await input.sendShellCommand(SEAT, "codex resume x", undefined,
        { asTerminalProgram: true, preserveVisibleScreen: true })).toEqual({ ok: true });
      expect(must(f.written[0]).content).toBe(`printf '%s\\n' '${terminalLaunchMarker(PATH)}'\n/bin/rm -f -- '${PATH}'\ncodex resume x\n`);
      expect(input.launchScreenReset(SEAT)).toBe(false);
      expect(input.launchMarker(SEAT)).toBe(terminalLaunchMarker(PATH));
    });

    it("stages a runtime command even when short, so it has a launch boundary", async () => {
      for (const [options, text, content] of [
        [{ stageIfLong: true }, `exec /bin/sh ${PATH}`, `${BOUNDARY}/bin/rm -f -- '${PATH}'\npi --continue\n`],
        [{ stageIfLong: true, execInScript: true }, `exec /bin/sh ${PATH}`, `${BOUNDARY}/bin/rm -f -- '${PATH}'\nexec pi --continue\n`],
      ] as const) {
        const f = files();
        const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
        await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "pi --continue", undefined, { asTerminalProgram: true, ...options });
        expect({ options, text: typed(must(calls.at(-1)).params["text"]), script: f.written[0]?.content ?? null }).toEqual({ options, text, script: content });
      }
    });

    it("execs the command in the script for a runner (execInScript) and runs any other command as a child of the script that ends with it", async () => {
      for (const [options, exec] of [[{ execInScript: true }, true], [{}, false]] as const) {
        const f = files();
        await new HcInput(fakeClient({ "terminal.send": { turn: 0 } }).client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "cd /w && env -i claude", undefined, { asTerminalProgram: true, ...options });
        expect(must(f.written[0]).content).toBe(`${BOUNDARY}/bin/rm -f -- '${PATH}'\n${exec ? "exec " : ""}cd /w && env -i claude\n`);
      }
    });

    it("sources the launch in a POSIX pane shell and ends that shell with it: the staged script's last line is exit", async () => {
      const f = files();
      const { client, calls } = fakeClient({ "terminal.get": shell("-zsh"), "terminal.send": { turn: 0 } });
      await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "claude --resume", undefined, { sourceInPane: true, asTerminalProgram: true });
      expect(f.written).toEqual([
        { path: `${PATH}.cmd`, content: `/bin/rm -f -- '${PATH}.cmd'\nclaude --resume\n`, mode: 0o600, flag: "wx" },
        { path: PATH, content: `${BOUNDARY}/bin/rm -f -- '${PATH}'\n( . '${PATH}.cmd' )\nexit\n`, mode: 0o600, flag: "wx" },
      ]);
      expect(typed(must(calls.at(-1)).params["text"])).toBe(`. ${PATH}`);
    });

    it.each(["fish", "nu", "claude", ""])("replaces a pane shell that cannot source the launch (%j) with /bin/sh, so nothing is left above the agent there either", async (name) => {
      const f = files();
      const { client, calls } = fakeClient({ "terminal.get": name ? shell(name) : terminal(), "terminal.send": { turn: 0 } });
      await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "x", undefined, { sourceInPane: true, asTerminalProgram: true });
      expect(typed(must(calls.at(-1)).params["text"])).toBe(`exec /bin/sh ${PATH}`);
      expect(f.written).toHaveLength(1);
      expect(must(f.written[0]).content).toBe(`${BOUNDARY}/bin/rm -f -- '${PATH}'\nx\n`);
    });

    it("refuses a runtime launch when its script path is too long, rather than losing its boundary", async () => {
      const long = `/tmp/${"d".repeat(600)}`;
      const runner = files(); runner.ops.tmpName = () => long;
      const a = fakeClient({ "terminal.send": { turn: 0 } });
      await expect(new HcInput(a.client, fakeAttach(null).opener, { fileOps: runner.ops }).sendShellCommand(SEAT, "node runner --x", undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true })).resolves.toMatchObject({ ok: false, code: "launch_path_too_long" });
      expect(a.calls).toEqual([]);
      expect(runner.written).toEqual([]);
      for (const options of [{ stageIfLong: true }, {}] as const) {
        const other = files(); other.ops.tmpName = () => long;
        const b = fakeClient({ "terminal.send": { turn: 0 } });
        await expect(new HcInput(b.client, fakeAttach(null).opener, { fileOps: other.ops }).sendShellCommand(SEAT, "node runner --x", undefined, { asTerminalProgram: true, ...options })).resolves.toMatchObject({ ok: false, code: "launch_path_too_long" });
        expect(b.calls).toEqual([]);
        expect(other.written).toEqual([]);
      }
    });

    it("uses a short private script path when TMPDIR is too deep, retaining the launch boundary", async () => {
      const short = "/tmp/openrig-short-launch.sh";
      const f = files();
      f.ops.tmpName = () => `/tmp/${"d".repeat(600)}`;
      f.ops.shortTmpName = () => short;
      const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
      const input = new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops });
      expect(await input.sendShellCommand(SEAT, "node runner --x", undefined,
        { stageIfLong: true, execInScript: true, asTerminalProgram: true })).toEqual({ ok: true });
      expect(typed(must(calls.at(-1)).params["text"])).toBe(`exec /bin/sh ${short}`);
      expect(f.written).toEqual([{ path: short,
        content: `printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?1049l\\033[H\\033[2J%s\\n' '${terminalLaunchMarker(short)}'\n/bin/rm -f -- '${short}'\nexec node runner --x\n`,
        mode: 0o600, flag: "wx" }]);
      expect(input.launchAnchor(SEAT)).toBe(short);
      expect(input.launchMarker(SEAT)).toBe(terminalLaunchMarker(short));
    });

    it("is the same call without the option: a launch that does not say it is the terminal's program is typed as before", async () => {
      const f = files();
      const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
      await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "pi --continue", undefined, { stageIfLong: true, execInScript: true });
      expect(typed(must(calls.at(-1)).params["text"])).toBe("pi --continue");
    });
  });

  it("refuses a script path too long to type, writing nothing", async () => {
    const f = files();
    f.ops.tmpName = () => `/tmp/${"d".repeat(600)}`;
    const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
    await expect(new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "x")).resolves.toMatchObject({ ok: false, code: "launch_path_too_long" });
    expect(f.written).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("removes the staged files when nothing consumed them: a refusal, an unreachable core, or an unknown outcome", async () => {
    for (const error of [new HcError("m", "blocked", -32000), new HcUnavailableError("down"), new HcOutcomeUnknownError("no reply", "terminal.send")]) {
      const f = files();
      const { client } = fakeClient({ "terminal.get": shell("zsh"), "terminal.send": error });
      const result = await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "x", undefined, { sourceInPane: true });
      expect(result.ok).toBe(false);
      expect(f.unlinked.sort()).toEqual([PATH, `${PATH}.cmd`].sort());
    }
  });

  it("removes them when beforeInput refuses, too", async () => {
    const f = files();
    const { client, calls } = fakeClient({ "terminal.send": { turn: 0 } });
    const result = await new HcInput(client, fakeAttach(null).opener, { fileOps: f.ops }).sendShellCommand(SEAT, "x", () => { throw new DeliveryGuardError("guard_target_changed", "changed"); });
    expect(result).toMatchObject({ ok: false, code: "guard_target_changed" });
    expect(f.unlinked).toEqual([PATH]);
    expect(calls).toEqual([]);
  });
});

describe("paneShellOf", () => {
  it("takes the foreground once hc reports one", async () => {
    const { paneShellOf } = await import("../src/adapters/hc-input.js");
    expect(paneShellOf({ argv: ["env", "/bin/zsh", "-l"], foreground: { pid: 1, name: "-bash", argv: [], cwd: "/" } })).toBe("bash");
  });
  it("falls back to the launch argv before it does, and while env is the program", async () => {
    const { paneShellOf } = await import("../src/adapters/hc-input.js");
    expect(paneShellOf({ argv: ["env", "-u", "X", "/bin/zsh", "-l"], foreground: null })).toBe("zsh");
    expect(paneShellOf({ argv: ["env", "-u", "X", "/bin/bash", "-l"], foreground: { pid: 1, name: "env", argv: [], cwd: "/" } })).toBe("bash");
  });
  it("reads a program launched with no login flag from its first word", async () => {
    const { paneShellOf } = await import("../src/adapters/hc-input.js");
    expect(paneShellOf({ argv: ["/usr/bin/fish"], foreground: null })).toBe("fish");
  });
});
