import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { HcCapture } from "../src/adapters/hc-capture.js";
import { HcClient, type HcTerminal } from "../src/adapters/hc-client.js";
import { hcTerminalName, SEAT_LABEL } from "../src/adapters/hc-seat.js";
import type { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

const here = dirname(fileURLToPath(import.meta.url));

/** The tmux adapter's public methods, read from its source so a new one can't be missed. */
function tmuxPublicMethods(): string[] {
  const src = readFileSync(join(here, "..", "src", "adapters", "tmux.ts"), "utf8");
  const body = src.slice(src.indexOf("export class TmuxAdapter"));
  const end = body.indexOf("\n}\n");
  return [...new Set([...body.slice(0, end).matchAll(/^ {2}(async )?([a-zA-Z]\w*)(<[^(]*>)?\(/gm)].map((m) => must(m[2])))]
    .filter((name) => name !== "constructor");
}

class FakeClient extends HcClient {
  calls: string[] = [];
  constructor() { super("/nonexistent"); }
  override call<T>(method: string): Promise<T> {
    this.calls.push(method);
    const terminal: HcTerminal = { address: "t1", labels: {}, argv: [], cwd: "/", state: "live", created_ms: 0, screen: "exact", cols: 80, rows: 24 };
    return Promise.resolve(terminal as T);
  }
}

/** Wrappers that run a caller's function inside the delivery guard. They touch no tmux, so HcAdapter inherits them.
 *  sendMessage and submitInput are SeatDelivery's domain verbs (domain/seat-terminal.ts): thin delegates to this.sendText and this.sendKeys,
 *  which HcAdapter overrides, so inheriting them reaches the core and never tmux (the row below pins that). sessionNameFrom is string work that
 *  runs nothing (workspaces-43k2.69); the refresher applied the same rule on every host before it moved here. */
/*  markSeatIdentity / clearSeatIdentity (SessionControl, 43k2.55) delegate to this.setSessionOption, and readPaneHold /
 *  restorePaneHold (PaneHoldReading) to this.getPaneLocalOption / this.restorePaneOption, all overridden here, so they
 *  reach the core too (pinned below). readsInCaptureBatch is a pure answer about a target's shape: no I/O at all. */
const INHERITED_BY_DESIGN = [
  "humanInput", "operation", "sendMessage", "submitInput", "sessionNameFrom",
  "markSeatIdentity", "clearSeatIdentity", "readPaneHold", "restorePaneHold", "readsInCaptureBatch",
];

describe("HcAdapter", () => {
  it("refuses a client-window retarget on hc without invoking tmux", async () => {
    const adapter = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(await adapter.switchClientWindow("client", mintSessionName("seat@rig"), 2)).toMatchObject({ ok: false, code: "unsupported" });
  });

  it("overrides every public method of the tmux adapter that could reach tmux, the viewer's included", () => {
    const methods = tmuxPublicMethods();
    expect(methods.length).toBeGreaterThan(40);  // positive control: the source was really parsed
    // HcAdapter extends TmuxAdapter, so `typeof adapter[name] === "function"` is true for a method it forgot (inherited,
    // and running tmux through the refusing exec). Only an OWN method on the prototype means it was ported.
    const notOverridden = methods.filter((name) => !Object.prototype.hasOwnProperty.call(HcAdapter.prototype, name) && !INHERITED_BY_DESIGN.includes(name));
    expect(notOverridden.sort()).toEqual([]);
    // Control for the allow-list: each entry is a real tmux method that HcAdapter really leaves inherited.
    for (const name of INHERITED_BY_DESIGN) {
      expect(methods).toContain(name);
      expect(Object.prototype.hasOwnProperty.call(HcAdapter.prototype, name)).toBe(false);
    }
  });

  it("the domain delivery verbs reach HcAdapter's own senders, not tmux (they delegate to the overridden sendText and sendKeys)", async () => {
    const adapter = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const seen: string[] = [];
    adapter.sendText = (target, text) => { seen.push(`text:${target}:${text}`); return Promise.resolve({ ok: true }); };
    adapter.sendKeys = (target, keys) => { seen.push(`keys:${target}:${keys.join("+")}`); return Promise.resolve({ ok: true }); };
    await adapter.sendMessage("qa@rig", "hello");
    await adapter.submitInput("qa@rig");
    expect(seen).toEqual(["text:qa@rig:hello", "keys:qa@rig:Enter"]);
    expect(Object.prototype.hasOwnProperty.call(HcAdapter.prototype, "sendText")).toBe(true); // positive control: the sender they reach is HcAdapter's own
    expect(Object.prototype.hasOwnProperty.call(HcAdapter.prototype, "sendKeys")).toBe(true);
  });

  it("the seat-identity and pane-hold verbs reach HcAdapter's own option methods, not tmux", async () => {
    const adapter = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const seen: string[] = [];
    adapter.setSessionOption = (session, key, value) => { seen.push(`set:${session}:${key}=${value}`); return Promise.resolve({ ok: true }); };
    adapter.getPaneLocalOption = (pane, option) => { seen.push(`get:${pane}:${option}`); return Promise.resolve("on"); };
    adapter.restorePaneOption = (pane, option, value) => { seen.push(`restore:${pane}:${option}=${value ?? "null"}`); return Promise.resolve({ ok: true }); };
    const session = mintSessionName("qa@rig");
    await adapter.markSeatIdentity(session, { nodeId: nodeId("n1"), sessionName: "qa@rig", rigId: rigId("r1"), rigName: "rig", logicalId: logicalId("qa") });
    await adapter.clearSeatIdentity(session);
    expect(await adapter.readPaneHold("%1")).toMatchObject({ held: true, setting: "on" });
    await adapter.restorePaneHold("%1", null);
    expect(seen).toEqual([
      "set:qa@rig:@rigged_node_id=n1", "set:qa@rig:@rigged_session_name=qa@rig", "set:qa@rig:@rigged_rig_id=r1",
      "set:qa@rig:@rigged_rig_name=rig", "set:qa@rig:@rigged_logical_id=qa",
      "set:qa@rig:@rigged_node_id=", "set:qa@rig:@rigged_session_name=", "set:qa@rig:@rigged_rig_id=",
      "set:qa@rig:@rigged_rig_name=", "set:qa@rig:@rigged_logical_id=",
      "get:%1:remain-on-exit", "restore:%1:remain-on-exit=null",
    ]);
    for (const name of ["setSessionOption", "getPaneLocalOption", "restorePaneOption"]) {
      expect(Object.prototype.hasOwnProperty.call(HcAdapter.prototype, name)).toBe(true); // positive control: HcAdapter's own
    }
  });

  it("clearSeatIdentity is best effort: a failing mark does not stop the rest, and nothing throws", async () => {
    const adapter = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const tried: string[] = [];
    adapter.setSessionOption = (_session, key) => { tried.push(key); return Promise.reject(new Error("gone")); };
    await expect(adapter.clearSeatIdentity(mintSessionName("qa@rig"))).resolves.toBeUndefined();
    expect(tried).toEqual(["@rigged_node_id", "@rigged_session_name", "@rigged_rig_id", "@rigged_rig_name", "@rigged_logical_id"]);
  });

  it("reaches the core through each area", async () => {
    const client = new FakeClient();
    await new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock }).probeSession("qa@rig");
    expect(client.calls).toEqual(["terminal.get"]);
  });

  it("gives the lease check to launches once the guard is set", async () => {
    const client = new FakeClient();
    const adapter = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const guard: Partial<SeatDeliveryGuard> = { ownsLifecycle: () => false };
    adapter.deliveryGuard = guard as SeatDeliveryGuard;
    await expect(adapter.createSession("s", "/w", { OPENRIG_NODE_ID: "n" })).resolves.toMatchObject({ ok: false, code: "guard_lease_required" });
    expect(client.calls).toEqual([]);
    adapter.deliveryGuard = undefined;
    await expect(adapter.createSession("s", "/w", {})).resolves.toEqual({ ok: true });
  });

  it("a newly created terminal reads fresh output through its first launch, then anchors a reused terminal", async () => {
    const anchor = vi.spyOn(HcInput.prototype, "launchAnchor").mockReturnValue("/tmp/previous-launch.sh");
    const send = vi.spyOn(HcInput.prototype, "sendShellCommand").mockResolvedValue({ ok: true });
    try {
      const adapter = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      expect(await adapter.createSession("s", "/w", {})).toEqual({ ok: true });
      expect(adapter.launchAnchor("s")).toBeNull();
      expect(await adapter.sendShellCommand("s", "first")).toEqual({ ok: true });
      expect(adapter.launchAnchor("s")).toBeNull();
      expect(await adapter.sendShellCommand("s", "second")).toEqual({ ok: true });
      expect(adapter.launchAnchor("s")).toBe("/tmp/previous-launch.sh");
    } finally {
      anchor.mockRestore();
      send.mockRestore();
    }
  });

  it("a blank-shell respawn gives its first sent launch a fresh terminal without a predecessor anchor", async () => {
    class RespawnClient extends HcClient {
      constructor() { super("/nonexistent"); }
      override call<T>(method: string): Promise<T> {
        const seat: HcTerminal = { address: "t1", name: hcTerminalName("s"), labels: { [SEAT_LABEL]: "s" },
          argv: [], cwd: "/w", state: "live", created_ms: 0, screen: "exact", cols: 80, rows: 24 };
        if (method === "terminal.get") return Promise.resolve(seat as T);
        if (method === "terminal.kill") return Promise.resolve({ ...seat, state: "finished" } as T);
        if (method === "terminal.run") return Promise.resolve({ address: "t2" } as T);
        if (method === "terminal.list") return Promise.resolve({ terminals: [] } as T);
        return Promise.resolve({} as T);
      }
    }
    const anchor = vi.spyOn(HcInput.prototype, "launchAnchor").mockReturnValue("/tmp/current-launch.sh");
    const send = vi.spyOn(HcInput.prototype, "sendShellCommand").mockResolvedValue({ ok: true });
    try {
      const adapter = new HcAdapter(new RespawnClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      expect(await adapter.createSession("s", "/w", {})).toMatchObject({ ok: true });
      await adapter.sendShellCommand("s", "first");
      await adapter.sendShellCommand("s", "second");
      expect(adapter.launchAnchor("s")).toBe("/tmp/current-launch.sh");
      const testShell = process.env["SHELL"] !== undefined && process.env["SHELL"].length > 0 ? process.env["SHELL"] : "/bin/sh";
      expect(await adapter.respawnPane("s", testShell)).toMatchObject({ ok: true });
      await adapter.sendShellCommand("s", "successor");
      expect(adapter.launchAnchor("s")).toBeNull();
    } finally { anchor.mockRestore(); send.mockRestore(); }
  });

  it("proves a new mouse mode only from a measured normal pre-launch mode", async () => {
    const send = vi.spyOn(HcInput.prototype, "sendShellCommand").mockResolvedValue({ ok: true });
    const modes = vi.spyOn(HcCapture.prototype, "terminalModes");
    try {
      modes.mockResolvedValueOnce({ altScreen: false, mouse: false }).mockResolvedValueOnce({ altScreen: false, mouse: true });
      const normal = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      await normal.sendShellCommand("s", "codex", undefined, { asTerminalProgram: true });
      expect(await normal.launchModeTransition("s")).toBe(true);
      modes.mockResolvedValueOnce({ altScreen: true, mouse: false }).mockResolvedValueOnce({ altScreen: true, mouse: false });
      const alreadyAlt = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      await alreadyAlt.sendShellCommand("s", "claude", undefined, { asTerminalProgram: true });
      expect(await alreadyAlt.launchModeTransition("s")).toBe(false);
      modes.mockResolvedValueOnce({ altScreen: false, mouse: true }).mockResolvedValueOnce({ altScreen: false, mouse: true });
      const alreadyMouse = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      await alreadyMouse.sendShellCommand("s", "codex", undefined, { asTerminalProgram: true });
      expect(await alreadyMouse.launchModeTransition("s")).toBe(false);
    } finally { send.mockRestore(); modes.mockRestore(); }
  });

  it("does not prove a launch transition when mouse mode was already on before the launch (39r49 L543 M7)", async () => {
    const send = vi.spyOn(HcInput.prototype, "sendShellCommand").mockResolvedValue({ ok: true });
    const modes = vi.spyOn(HcCapture.prototype, "terminalModes");
    try {
      modes.mockResolvedValueOnce({ altScreen: false, mouse: true }).mockResolvedValueOnce({ altScreen: false, mouse: true });
      const alreadyMouse = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      await alreadyMouse.sendShellCommand("s", "codex", undefined, { asTerminalProgram: true });
      expect(await alreadyMouse.launchModeTransition("s")).toBe(false);
      expect(modes).toHaveBeenCalledTimes(1);
    } finally { send.mockRestore(); modes.mockRestore(); }
  });

  it("runs a human action through the guard when there is one", async () => {
    const seen: string[] = [];
    const adapter = new HcAdapter(new FakeClient(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const guard: Partial<SeatDeliveryGuard> = { humanInput: async (target, fn) => { seen.push(target); return fn(); } };
    adapter.deliveryGuard = guard as SeatDeliveryGuard;
    await expect(adapter.humanInput(hcTerminalName("a"), () => Promise.resolve(7))).resolves.toBe(7);
    expect(seen).toEqual([hcTerminalName("a")]);
  });

  it("answers what has no meaning on hc without touching the core", async () => {
    const client = new FakeClient();
    const adapter = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    await expect(adapter.setServerOption("mouse", "on")).resolves.toEqual({ ok: true });
    await expect(adapter.startServer()).resolves.toEqual({ ok: true });
    expect(adapter.peekSessionWindowSnapshot(0)).toBeNull();
    expect(client.calls).toEqual([]);
  });
});
