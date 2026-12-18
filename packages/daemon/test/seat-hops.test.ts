import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { instantOf } from "../src/domain/time-values.js";
// The last hops the pump drives on real seats. The store is real, so what crosses a restart is measured; the core client and the input are
// fakes that record every call. Screens are as measured on Claude 2.1.316 and Codex 0.166.0 (s0 M1, M3, M4, M8).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SEAT_MESSAGE_ROLLBACK_SQL } from "../src/db/migrations/122_seat_message.js";
import { SEAT_MESSAGE_STATE_ROLLBACK_SQL } from "../src/db/migrations/123_seat_message_state.js";
import { CLAUDE_SPOOL_ROUTE, LONG_INLINE_AFTER_MS, PASTE_LIMIT, ClaudeSeatHop, CodexSeatHop, PiSeatHop, foregroundHoldsAgent, isSeatAgent, markedText, readClaudeComposer, type HopGuard, type SeatSpool } from "../src/adapters/seat-hops.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { SeatDirectory } from "../src/domain/seat-messaging/pump-ports.js";
import { promptMarkers, spooledNote, type SeatMarker } from "../src/adapters/seat-gate-marker.js";
import { handoverTextId, startupTextId } from "../src/domain/seat-messaging/message-ids.js";
import type { NativeEligibility, NativeEndpointRow } from "../src/domain/claude-native-inbox.js";
import { CLAUDE_SOCKET_REPEAT_WINDOW_MS, type ClaudeStyledComposer } from "../src/domain/seat-messaging/claude-last-hop.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { RESEND_LABEL_GATE_VERSION } from "../src/adapters/hook-gate-version.js";
import { PREVIOUS_OCCUPANT_LABEL } from "../src/domain/seat-messaging/message-label.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import type { HcTerminal } from "../src/adapters/hc-client.js";
import { parseForegroundGroup } from "../src/adapters/native-inbox-os.js";
import type { PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { parseNativeMarkers } from "../src/domain/claude-native-inbox.js";
import { hcTerminalName } from "../src/adapters/hc-host.js";
import { seatInputPoint } from "../src/domain/seat-messaging/input-point.js";
import { splitMarkedBlock } from "../src/adapters/seat-gate-marker.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { must } from "./helpers/must.js";

const SEAT = "dev@r";
const ID = messageId("m-1");
const T0 = 9_000_000;

it("umcb: upgrading existing delivery rows starts their first wait when observed", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS.filter((migration) => migration.name !== "140_outbox_no_socket_wait.sql"));
    const store = new MessageStore(db);
    store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: "Do the thing" }, targetNode.noLocalNode());
    migrate(db, ALL_MIGRATIONS);
    expect(store.startNoSocketWait(ID, T0)).toBe(T0);
    expect(store.startNoSocketWait(ID, T0 + 1)).toBe(T0);
  } finally { db.close(); }
});

it("umcb: rollback remains valid before migration 140", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS.filter((migration) => migration.name !== "140_outbox_no_socket_wait.sql"));
    const store = new MessageStore(db);
    store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: "held" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET delivery_state = 'retained', message_hold_released_at = ? WHERE outbox_id = ?").run(new Date(T0).toISOString(), ID);
    expect(() => db.exec(`BEGIN; ${SEAT_MESSAGE_STATE_ROLLBACK_SQL} ${SEAT_MESSAGE_ROLLBACK_SQL} COMMIT;`)).not.toThrow();
    expect(db.prepare("SELECT message_state, message_hold_released_at, delivery_state FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ message_state: null, message_hold_released_at: null, delivery_state: "retained" });
  } finally { db.close(); }
});

it("umcb: a legacy drain row adopted after rollback starts a fresh wait", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: "legacy" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET message_state = NULL, delivery_state = 'pending', message_no_socket_since_ms = ? WHERE outbox_id = ?").run(T0, ID);
    store.adoptClaimed([ID]);
    expect(store.startNoSocketWait(ID, T0 + LONG_INLINE_AFTER_MS + 1)).toBe(T0 + LONG_INLINE_AFTER_MS + 1);
  } finally { db.close(); }
});

// Foregrounds as hc reported them on real seats: Sparky's terminals.json at d-proof-p and d-proof-x, and the process names of live agents.
describe("is the terminal's foreground the seat's agent?", () => {
  const SEAT_NAME = "d-a@dp";
  const of = (name: string, argv: string[]) => ({ foreground: { pid: 1, name, argv, cwd: "/w" } });
  const runner = of("node", ["node", "/x/lib/node_modules/@openrig/cli/daemon/dist/adapters/pi-runner.js", "--session-name", SEAT_NAME, "--state-root", "/s", "--cwd", "/w", "--launch-id", "l", "--no-approve"]);
  const launch = of("sh", ["/bin/sh", "/run/tmp/openrig-tmux-send-3129529-70b8a3b4-7f24-4564-bba7-b8303afe5b"]);
  // workspaces-hi25: the TUI launch types the same buildPiRunnerCommand line with pi-tui-runner.js as the entry (pi-tui-launch.ts).
  const piTuiArgs = ["--session-name", SEAT_NAME, "--state-root", "/s", "--cwd", "/w", "--launch-id", "l", "--no-approve"];
  const tuiRunner = of("node", ["node", "/x/lib/node_modules/@openrig/cli/daemon/dist/adapters/pi-tui-runner.js", ...piTuiArgs]);

  it.each([
    ["a real Pi runner", runner, "pi", true],
    ["another seat's runner", runner, "pi", false, "other@dp"],
    ["a real Pi TUI runner (hi25)", tuiRunner, "pi", true],
    ["another seat's Pi TUI runner (hi25)", tuiRunner, "pi", false, "other@dp"],
    ["a file named like the TUI runner with a suffix (hi25)", of("node", ["node", "/x/dist/adapters/pi-tui-runner-x.js", ...piTuiArgs]), "pi", false],
    ["a file named like the TUI runner with a prefix (hi25)", of("node", ["node", "/x/dist/adapters/other-pi-tui-runner.js", ...piTuiArgs]), "pi", false],
    ["a TUI runner name in the middle of a path segment (hi25)", of("node", ["node", "/x/dist/pi-tui-runner.js.bak", ...piTuiArgs]), "pi", false],
    ["a TUI runner with no session name (hi25)", of("node", ["node", "/x/dist/adapters/pi-tui-runner.js", "--launch-id", "l"]), "pi", false],
    ["a Pi TUI runner is not a Codex seat (hi25)", tuiRunner, "codex", false],
    ["a stub runner", of("node", ["node", "/x/dist/adapters/stub-runner.js", "--session-name", SEAT_NAME]), "pi", false],
    ["node at a prompt", of("node", ["node"]), "pi", false],
    ["a real Codex launch script, with codex its child", launch, "codex", true],
    ["codex itself", of("codex", ["/x/vendor/codex", "--yolo"]), "codex", true],
    ["claude by name", of("claude", ["claude"]), "claude-code", true],
    ["claude by its version, as Sparky shows it", of("2.1.303", ["/x/versions/2.1.303", "--resume"]), "claude-code", true],
    ["a launch script, for Claude", launch, "claude-code", true],
    ["a bare version is Claude's, not Codex's", of("2.1.303", ["/x/versions/2.1.303"]), "codex", false],
    ["claude by name is not a Codex seat", of("claude", ["claude"]), "codex", false],
    ["codex by name is not a Claude seat", of("codex", ["/x/vendor/codex"]), "claude-code", false],
    ["a login shell", of("-bash", ["-bash"]), "codex", false],
    ["a login shell by flag", of("zsh", ["/bin/zsh", "-l"]), "claude-code", false],
    ["a login shell, for Pi", of("bash", ["bash", "-l"]), "pi", false],
    ["a shell running something else", of("sh", ["/bin/sh", "/tmp/other.sh"]), "codex", false],
    ["a program given a file of that name", of("vi", ["vi", "codex"]), "codex", false],
    ["a program given Claude's name as an argument", of("less", ["less", "/x/claude"]), "claude-code", false],
    ["our script's name further along argv", of("bash", ["bash", "--rcfile", "/x/openrig-tmux-send-1"]), "codex", false],
    ["vim", of("vim", ["vim", "notes"]), "codex", false],
    ["python", of("python3", ["python3"]), "claude-code", false],
  ] as readonly [string, Pick<HcTerminal, "foreground">, "pi" | "codex" | "claude-code", boolean, string?][])("%s", (_name, terminal, runtime, expected, seat = SEAT_NAME) => {
    expect(isSeatAgent(terminal, runtime, seat)).toBe(expected);
  });

  it("hc reads a sourced launch as the shell: the agent is found in the terminal's foreground group", () => {
    expect(foregroundHoldsAgent([{ name: "zsh", argv0: "-zsh" }, { name: "claude", argv0: "claude" }], "claude-code")).toBe(true);
    expect(foregroundHoldsAgent([{ name: "2.1.303", argv0: "/x/versions/2.1.303" }], "claude-code")).toBe(true);
    expect(foregroundHoldsAgent([{ name: "sh", argv0: "/bin/sh" }, { name: "codex", argv0: "/x/vendor/codex" }], "codex")).toBe(true);
    expect(foregroundHoldsAgent([{ name: "codex", argv0: "codex" }], "claude-code")).toBe(false);
  });

  it("a bare prompt's group is the shell alone", () => {
    expect(foregroundHoldsAgent([{ name: "bash", argv0: "-bash" }], "codex")).toBe(false);
    expect(foregroundHoldsAgent([], "claude-code")).toBe(false);
  });

  it("reads ps: only the group that is its terminal's foreground, on Linux's and macOS's output", () => {
    const ps = ["   500    500 zsh             -zsh", "   500    500 /Users/j/.local/bin/claude claude --resume", "   700    500 claude          claude", "   800     -1 bash            bash", "   500    700 vi              vi x"].join("\n");
    expect(parseForegroundGroup(ps, 500)).toEqual([{ name: "zsh", argv0: "-zsh" }, { name: "/Users/j/.local/bin/claude", argv0: "claude" }]);
    expect(parseForegroundGroup(ps, 700)).toEqual([]);
  });

  it("no foreground proves nothing, so it is not the agent", () => {
    expect(isSeatAgent({ foreground: null }, "codex", SEAT_NAME)).toBe(false);
    expect(isSeatAgent({}, "pi", SEAT_NAME)).toBe(false);
  });
});

describe("the hops", () => {
  let db: Database.Database;
  let store: MessageStore;
  let calls: string[];
  let writes: { sender: string; text: string }[];
  let status: string | null;
  let screen: string;
  let terminalState: string;
  let eligible: boolean;
  let written: "none" | "all" | "partial";
  let now: number;
  let held: boolean;
  const endpoint = { socketPath: "/s" } as NativeEndpointRow;
  const guard: HopGuard = { target: (name: string) => ({ nodeId: mintNodeId("n"), session: name, occupant: null, pane: null }), operation: (_n, fn, onHeld) => (held ? must(onHeld)({ nodeId: mintNodeId("n"), session: SEAT, occupant: null, pane: null }) : fn()), outsideLifecycle: (_name, fn) => fn(() => true) };
  let foreground: { pid: number; name: string; argv: string[]; cwd: string } | null;
  // The fake answers only for the seat's own terminal, and says which it was asked for: a hop that reads another name finds out here (OF-285 review F3).
  let terminalsRead: string[];
  const client = {
    call: <T,>(method: string, params?: { terminal?: string }): Promise<T> => Promise.resolve().then(() => {
      terminalsRead.push(`${method}:${params?.terminal ?? "undefined"}`);
      if (params?.terminal !== hcTerminalName(SEAT)) throw new Error(`no such terminal: ${params?.terminal ?? "undefined"}`);
      return (method === "terminal.get" ? { state: terminalState, cols: 80, status: { state: status }, foreground } : { text: screen }) as T;
    }),
  };
  const input = {
    submitText: (_s: string, text: string) => { calls.push(`paste:${text}`); return Promise.resolve({ ok: true as const }); },
    sendKeys: (_s: string, keys: string[]) => { calls.push(`keys:${keys.join("+")}`); return Promise.resolve({ ok: true as const }); },
  };
  const claude = () => new ClaudeSeatHop({
    rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) },
    eligibility: (): Promise<NativeEligibility> => Promise.resolve().then(() => (eligible ? { ok: true, nodeId: mintNodeId("n"), endpoint } : { ok: false, reason: "no" })),
    writeToSeat: (_e, sender, text) => { writes.push({ sender, text }); return Promise.resolve(written); },
  });
  // The same hop with the real input-point read over the same database, as the daemon wires it (RuntimeSeatPorts).
  const claudeWithEvidence = () => new ClaudeSeatHop({
    rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) }, inputPoint: (nodeId, sinceMs) => seatInputPoint(new SqliteRigEventLog(db), nodeId, sinceMs),
    eligibility: (): Promise<NativeEligibility> => Promise.resolve().then(() => (eligible ? { ok: true, nodeId: mintNodeId("n"), endpoint } : { ok: false, reason: "no" })),
    writeToSeat: (_e, sender, text) => { writes.push({ sender, text }); return Promise.resolve(written); },
  });
  /** One hook event as the store records it for node "n": the raw event, its subtype, the state it means, and its own time. */
  const hook = (rawEvent: string, state: string, atMs: number, rawSubtype: string | null = null) => {
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('r', 'n', 'agent.activity', ?)").run(JSON.stringify({
      sessionName: SEAT, activity: { rawEvent, rawSubtype, state, eventAt: new Date(atMs).toISOString(), evidenceSource: "runtime_hook" },
    }));
  };
  const message: SeatMessage = { ids: [ID], seat: SEAT, body: "Do the thing", messageClass: "content", lane: 2 };
  const requiredNonce = (): string => {
    const nonce = store.nonceOf(ID);
    if (nonce === null) throw new Error("fixture message has no nonce");
    return nonce;
  };
  const text = () => `Do the thing\n[openrig-msg m-1:${requiredNonce()}]`;

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db);
    calls = []; writes = []; terminalsRead = []; status = "idle"; screen = "❯ \n──────────────\n"; terminalState = "live"; eligible = true; written = "all"; now = T0; held = false;
    foreground = { pid: 1, name: "claude", argv: ["claude"], cwd: "/w" };
    store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: "Do the thing" }, targetNode.noLocalNode());
    store.claimAttempts([must(store.headOf(SEAT))], 0);
  });

  it("reports and records an absent terminal in the fixture client", async () => {
    await expect(client.call("terminal.read")).rejects.toThrow("no such terminal: undefined");
    expect(terminalsRead).toEqual(["terminal.read:undefined"]);
  });

  describe("the marker", () => {
    it("refuses to construct fixture markers when the stored nonce is missing", () => {
      db.prepare("UPDATE outbox_entries SET native_nonce = NULL WHERE outbox_id = ?").run(ID);
      expect(requiredNonce).toThrow("fixture message has no nonce");
    });

    it("is the gates' own shape, on its own last line, with the row's nonce, so the runner's gate and the relay's both read it", () => {
      const marked = must(markedText(message, store));
      expect(parseNativeMarkers(marked)).toEqual([{ id: "m-1", nonce: store.nonceOf(ID) }]);
      expect(splitMarkedBlock(marked)).toEqual({ text: "Do the thing", markers: [{ id: "m-1", nonce: store.nonceOf(ID) }] });
    });
    it("is the same on every attempt, because (id, nonce) is the gate's identity", () => {
      const first = store.nonceOf(ID);
      store.claimAttempts([must(store.headOf(SEAT))], 0);
      expect(store.nonceOf(ID)).toBe(first);
      expect(first).toMatch(/^[a-f0-9]{32}$/);
    });
    it("a row with no nonce sends nothing: an unmarked copy would pass every gate", async () => {
      const bare = { ...message, ids: [messageId("none")] as [ReturnType<typeof messageId>] };
      expect(markedText(bare, store)).toBeNull();
      await expect(claude().attempt(bare)).resolves.toEqual({ kind: "refused", reason: "no_nonce" });
      expect([...calls, ...writes]).toEqual([]);
    });
    it("one marker per id of a group", () => {
      store.accept({ messageClass: "content", id: messageId("m-2"), seat: "qa@r", sender: "l@r", body: "x" }, targetNode.noLocalNode());
      store.claimAttempts([must(store.headOf("qa@r"))], 0);
      expect(parseNativeMarkers(must(markedText({ ...message, ids: [ID, messageId("m-2")] }, store))).map((m) => m.id)).toEqual(["m-1", "m-2"]);
    });
  });

  describe("recorded node terminal address", () => {
    it("keeps an older name-resolved message on its existing name path", async () => {
      foreground = { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" };
      screen = "› Ask Codex to do anything\n";
      const hop = new CodexSeatHop({ rows: store, guard, client, input });
      expect(await hop.attempt({ ...message, expectedNodeId: mintNodeId("n") })).toEqual({ kind: "sent", delivery: { path: "hc" } });
      expect(terminalsRead.every((call) => call.endsWith(`:${hcTerminalName(SEAT)}`))).toBe(true);
      expect(calls).toHaveLength(1);
    });

    it.each(["claude-code", "codex", "pi"] as const)("pins reads and writes for %s to the verified address", async (runtime) => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: "t1" };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => true };
      const readTargets: string[] = []; const sentTargets: unknown[] = [];
      const fg = runtime === "pi" ? { pid: 1, name: "node", argv: ["node", "/lib/daemon/dist/adapters/pi-runner.js", "--session-name", SEAT, "--launch-id", "l1"], cwd: "/w" }
        : { pid: 1, name: runtime === "codex" ? "codex" : "claude", argv: [runtime === "codex" ? "codex" : "claude"], cwd: "/w" };
      const hc = { call: <T,>(method: string, params?: { terminal?: string }): Promise<T> => {
        readTargets.push(`${method}:${params?.terminal ?? "undefined"}`);
        if (method === "terminal.get") return Promise.resolve({ address: "t1", state: "live", cols: 80, status: { state: "idle" }, foreground: fg } as T);
        return Promise.resolve({ text: runtime === "codex" ? "› Ask Codex to do anything\n" : runtime === "pi" ? "[pi-runner] READY\n" : "❯ \n──────────────\n" } as T);
      } };
      await hc.call("terminal.read");
      expect(readTargets).toEqual(["terminal.read:undefined"]);
      readTargets.length = 0;
      const nodeInput = { submitText: (_seat: string, _text: string, options?: { target?: unknown }) => { sentTargets.push(options?.target); return Promise.resolve({ ok: true as const }); },
        sendKeys: (_seat: string, _keys: string[], selected?: unknown) => { sentTargets.push(selected); return Promise.resolve({ ok: true as const }); } };
      const hop = runtime === "codex" ? new CodexSeatHop({ rows: store, guard: nodeGuard, client: hc, input: nodeInput })
        : runtime === "pi" ? new PiSeatHop({ rows: store, guard: nodeGuard, client: hc, input: nodeInput, runnerState: () => ({ ready: true, launchId: "l1", seatGate: 1 } as PiRunnerState), inFlight: () => false })
        : new ClaudeSeatHop({ rows: store, guard: nodeGuard, client: hc, input: nodeInput, clock: { now: () => instantOf(new Date(now)) }, eligibility: () => Promise.resolve({ ok: false as const, reason: "no socket" }), writeToSeat: () => Promise.resolve("none" as const) });
      expect(await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true })).toEqual(runtime === "codex" ? { kind: "sent", delivery: { path: "hc" } } : { kind: "sent" });
      expect(readTargets[0]).toBe(`terminal.get:${hcTerminalName(SEAT)}`);
      expect(readTargets.slice(1).every((call) => call.endsWith(":t1"))).toBe(true);
      expect(sentTargets).toEqual([{ terminalAddress: "t1", guardIdentity: target.nodeId }]);
    });

    it("6lw1: a node-addressed Claude draft is read for its styling at the verified address, not by the seat's name", async () => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: "t1" };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => true };
      const hc = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
        ? { address: "t1", state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "claude", argv: ["claude"], cwd: "/w" } }
        : { text: "❯ Try this\n──────────────\n" }) as T) };
      const reads: [string, string | undefined][] = [];
      const hop = new ClaudeSeatHop({ rows: store, guard: nodeGuard, client: hc, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: () => Promise.resolve({ ok: false as const, reason: "no socket" }), writeToSeat: () => Promise.resolve("none" as const),
        composerStyle: { read: (seat, address) => { reads.push([seat, address]); return Promise.resolve({ kind: "read" as const, composer: "Try this", suggestion: true }); } } });
      expect(await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true })).toEqual({ kind: "sent" });
      expect(reads).toEqual([[SEAT, "t1"]]);
    });

    it.each([["t1", "seat_stopped"], ["t2", "target_ambiguous"]] as const)("reports a finished recorded target at %s without writing", async (address, outcome) => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: "t1" };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => true };
      const hc = { call: <T,>(): Promise<T> => Promise.resolve({ address, state: "finished" } as T) };
      const hop = new CodexSeatHop({ rows: store, guard: nodeGuard, client: hc, input });
      const result = await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true });
      if (outcome === "seat_stopped") expect(result).toEqual({ kind: "paused", reason: "seat_stopped" });
      else expect(result).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(calls).toEqual([]);
    });

    it.each(["missing", "duplicate", "unreadable", "unreadable-binding", "replaced"] as const)("does not write when the node address is %s", async (condition) => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: condition === "missing" ? null : "t1" };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => {
        if (condition === "unreadable-binding") throw new Error("binding unreadable");
        return condition !== "duplicate";
      } };
      const hc = { call: <T,>(): Promise<T> => {
        if (condition === "unreadable") return Promise.reject(new Error("unreadable"));
        return Promise.resolve({ address: "t2", state: "live" } as T);
      } };
      const nodeInput = { submitText: () => { calls.push("write"); return Promise.resolve({ ok: true as const }); }, sendKeys: () => { calls.push("keys"); return Promise.resolve({ ok: true as const }); } };
      const hop = new CodexSeatHop({ rows: store, guard: nodeGuard, client: hc, input: nodeInput });
      const result = await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true });
      expect(result).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(calls).toEqual([]);
    });

    it("pauses a recorded node while its restarted terminal binding catches up, then sends to it", async () => {
      let address = "t-old";
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: address };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => ({ ...target, pane: address }), terminalAddressIsUnique: () => true };
      const hc = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
        ? { address: "t-new", state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } }
        : { text: "› Ask Codex to do anything\n\n  GPT-6-Sol default · /work\n" }) as T) };
      const sent: unknown[] = [];
      const nodeInput = { submitText: (_seat: string, _text: string, options?: { target?: unknown }) => { sent.push(options?.target); return Promise.resolve({ ok: true as const }); }, sendKeys: () => Promise.resolve({ ok: true as const }) };
      const hop = new CodexSeatHop({ rows: store, guard: nodeGuard, client: hc, input: nodeInput });
      const recorded = { ...message, expectedNodeId: target.nodeId, nodeAddressed: true };
      expect(await hop.attempt(recorded)).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(sent).toEqual([]);
      address = "t-new";
      expect(await hop.attempt(recorded)).toEqual({ kind: "sent", delivery: { path: "hc" } });
      expect(sent).toEqual([{ terminalAddress: "t-new", guardIdentity: target.nodeId }]);
    });

    it("does not reach a replacement when the name changes after the address observation", async () => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: "t1" };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => true };
      let observed = false; const reads: string[] = [];
      const hc = { call: <T,>(_method: string, params?: { terminal?: string }): Promise<T> => {
        const address = params?.terminal ?? ""; reads.push(address);
        if (address === hcTerminalName(SEAT) && !observed) { observed = true; return Promise.resolve({ address: "t1", state: "live" } as T); }
        if (address === "t1") return Promise.resolve({ address: "t1", state: "finished" } as T);
        return Promise.resolve({ address: "t2", state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } } as T);
      } };
      const hop = new CodexSeatHop({ rows: store, guard: nodeGuard, client: hc, input });
      expect(await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true })).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(reads).toEqual([hcTerminalName(SEAT), "t1"]);
      expect(calls).toEqual([]);
    });

    it.each([["session_not_found", "paused", "target_ambiguous"], ["delivery_outcome_unknown", "refused", "delivery_outcome_unknown"]] as const)(
      "classifies a node-addressed final effect with %s", async (code, kind, reason) => {
        const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: "t1" };
        const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => true };
        const hc = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
          ? { address: "t1", state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } }
          : { text: "› Ask Codex to do anything\n" }) as T) };
        const failingInput = { submitText: () => Promise.resolve({ ok: false as const, code, message: "fixture" }), sendKeys: () => Promise.resolve({ ok: false as const, code, message: "fixture" }) };
        const hop = new CodexSeatHop({ rows: store, guard: nodeGuard, client: hc, input: failingInput });
        expect(await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true })).toEqual({ kind, reason });
      });
  });

  describe("Claude", () => {
    it("does not write a socket if the address becomes shared after its first check", async () => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: "t1" };
      let checks = 0;
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => ++checks === 1 };
      const hop = new ClaudeSeatHop({ rows: store, guard: nodeGuard, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: () => Promise.resolve({ ok: true, nodeId: target.nodeId, endpoint }),
        writeToSeat: (_e, sender, body) => { writes.push({ sender, text: body }); return Promise.resolve("all" as const); } });
      expect(await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true })).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(checks).toBe(2);
      expect(writes).toEqual([]);
    });

    it.each(["missing", "duplicate", "unique"] as const)("checks a recorded node's %s address before a socket write", async (condition) => {
      const target = { nodeId: mintNodeId("n"), session: SEAT, occupant: "generation", pane: condition === "missing" ? null : "t1" };
      const nodeGuard: HopGuard = { ...guard, targetOfNode: () => target, terminalAddressIsUnique: () => condition !== "duplicate" };
      const hop = new ClaudeSeatHop({ rows: store, guard: nodeGuard, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: () => Promise.resolve({ ok: true, nodeId: target.nodeId, endpoint }),
        writeToSeat: (_e, sender, body) => { writes.push({ sender, text: body }); return Promise.resolve("all" as const); } });
      const result = await hop.attempt({ ...message, expectedNodeId: target.nodeId, nodeAddressed: true });
      expect(result.kind).toBe(condition === "unique" ? "sent" : "paused");
      if (condition !== "unique") expect(result).toMatchObject({ reason: "target_ambiguous" });
      expect(writes.length).toBe(condition === "unique" ? 1 : 0);
    });

    it("does not write a recorded-node socket without lifecycle exclusion", async () => {
      const noExclusion: HopGuard = { target: (name) => guard.target(name), operation: (name, fn, onHeld, id) => guard.operation(name, fn, onHeld, id), targetOfNode: () => ({ nodeId: mintNodeId("n"), session: SEAT, occupant: null, pane: "t1" }) };
      const hop = new ClaudeSeatHop({ rows: store, guard: noExclusion, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: () => Promise.resolve({ ok: true, nodeId: mintNodeId("n"), endpoint }),
        writeToSeat: (_e, sender, body) => { writes.push({ sender, text: body }); return Promise.resolve("all" as const); } });
      expect(await hop.attempt({ ...message, expectedNodeId: mintNodeId("n"), nodeAddressed: true })).toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(writes).toEqual([]);
    });
    it("waits when socket eligibility is stale but the recorded node still answers", async () => {
      const current: HopGuard = { ...guard, target: () => ({ nodeId: mintNodeId("n"), session: SEAT, occupant: null, pane: null }), targetOfNode: () => ({ nodeId: mintNodeId("n"), session: SEAT, occupant: null, pane: null }) };
      const hop = new ClaudeSeatHop({ rows: store, guard: current, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: (): Promise<NativeEligibility> => Promise.resolve({ ok: true, nodeId: mintNodeId("other"), endpoint }),
        writeToSeat: (_e, sender, body) => { writes.push({ sender, text: body }); return Promise.resolve("all" as const); } });
      await expect(hop.attempt({ ...message, expectedNodeId: mintNodeId("n") })).resolves.toEqual({ kind: "paused", reason: "busy" });
      expect(writes).toEqual([]);
    });
    it("holds a socket send when its recorded target name is ambiguous", async () => {
      const ambiguous: HopGuard = { ...guard, target: () => { throw new DeliveryGuardError("guard_target_unknown", "ambiguous"); } };
      const hop = new ClaudeSeatHop({ rows: store, guard: ambiguous, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: (): Promise<NativeEligibility> => Promise.resolve({ ok: true, nodeId: mintNodeId("other"), endpoint }),
        writeToSeat: (_e, sender, body) => { writes.push({ sender, text: body }); return Promise.resolve("all" as const); } });
      await expect(hop.attempt({ ...message, expectedNodeId: mintNodeId("n") })).resolves.toEqual({ kind: "paused", reason: "target_ambiguous" });
      expect(writes).toEqual([]);
    });
    it.each([["the selected node", "n", true], ["a replacement node", "replacement", false]])("checks %s before the socket writes", async (_label, actualNode, allowed) => {
      const guardedTarget: HopGuard = { ...guard, target: () => ({ nodeId: mintNodeId(actualNode), session: SEAT, occupant: null, pane: null }), targetOfNode: () => ({ nodeId: mintNodeId(actualNode), session: SEAT, occupant: null, pane: null }) };
      const hop = new ClaudeSeatHop({
        rows: store, guard: guardedTarget, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: (): Promise<NativeEligibility> => Promise.resolve({ ok: true, nodeId: mintNodeId(actualNode), endpoint }),
        writeToSeat: (_e, sender, body) => { writes.push({ sender, text: body }); return Promise.resolve("all" as const); },
      });
      const result = await hop.attempt({ ...message, expectedNodeId: mintNodeId("n") });
      expect(result.kind).toBe(allowed ? "sent" : "target_replaced");
      expect(writes.length).toBe(allowed ? 1 : 0);
    });
    it("takes the socket when eligible, marked, under the sender's name, with no paste", async () => {
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(writes).toEqual([{ sender: "lead@r", text: text() }]);
      expect(calls).toEqual([]);
    });
    it("M1: a repeat inside the window waits, spends no write, and the wait survives a restart", async () => {
      await claude().attempt(message);
      now += CLAUDE_SOCKET_REPEAT_WINDOW_MS - 1;
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });  // a new hop, as after a daemon crash
      expect(writes).toHaveLength(1);
      now += 1;
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(writes).toHaveLength(2);
    });
    describe("OF-285: a repeat socket write waits until the seat has passed an input point since this message's last write", () => {
      // eztrack 2026-11-09/10: Claude queues a socket line while a dialog is open or a tool call runs, and takes it at the next input point. Each
      // repeat the pump made at its 2 and 5 min backoffs queued one more copy, and the gate blocked the copies when Claude took them
      // ("duplicate suppressed"): 21 copies of 13 messages. The first write must still go, and a line that was really lost must still be repeated.
      const REPEAT_AFTER_MS = 2 * 60_000;
      const firstWriteThenRepeatTime = async () => { await claudeWithEvidence().attempt(message); now += REPEAT_AFTER_MS; };

      it("the first write goes even while a tool call runs or a dialog is open: Claude queues it", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(1);
      });
      it("a repeat during one long tool call waits, writes nothing and does not move the write time; it goes when the tool call ends", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await firstWriteThenRepeatTime();
        for (let i = 0; i < 3; i += 1) {
          await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
          now += 15_000;
        }
        expect(writes).toHaveLength(1);
        expect(store.lastSocketWriteMs(ID)).toBe(T0);
        expect(calls).toEqual([]);
        hook("PostToolUse", "running", now - 1_000, "Bash");
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(2);
      });
      it("a repeat while a question is open waits; it goes once the question is answered (PostToolUse of AskUserQuestion)", async () => {
        hook("PermissionRequest", "needs_input", T0 - 5_000, "AskUserQuestion");
        status = "blocked";
        await firstWriteThenRepeatTime();
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
        expect(writes).toHaveLength(1);
        hook("PostToolUse", "running", now - 1_000, "AskUserQuestion");
        status = "working";
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(2);
      });
      it.each(["PostToolUse", "PostToolUseFailure", "Stop", "UserPromptSubmit", "SessionStart"])("%s after the write is an input point: the repeat goes", async (event) => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await firstWriteThenRepeatTime();
        hook(event, event === "Stop" ? "idle" : "running", T0 + 1_000);
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(2);
      });
      it("a hook that is not an input point does not release the repeat (PreToolUse, a permission prompt)", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await firstWriteThenRepeatTime();
        hook("PreToolUse", "running", T0 + 1_000, "Bash");
        hook("Notification", "needs_input", T0 + 2_000, "permission_prompt");
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
        expect(writes).toHaveLength(1);
      });
      it("an input point before the write, or at the very moment of it, does not count: only one after it does", async () => {
        hook("PostToolUse", "running", T0 - 1, "Bash");
        hook("PostToolUse", "running", T0, "Bash");
        hook("PreToolUse", "running", T0 + 500, "Bash");
        status = "working";
        await firstWriteThenRepeatTime();
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
        hook("PostToolUse", "running", T0 + 1, "Bash");
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
      });
      it("a seat at its prompt that never took the line is repeated: the first write may really have been lost", async () => {
        hook("Stop", "idle", T0 - 5_000);
        await firstWriteThenRepeatTime();
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(2);
      });
      it("a seat whose last hook says running but whose terminal reads at rest is repeated (an interrupted turn fires no Stop)", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await firstWriteThenRepeatTime();
        status = "idle";
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(terminalsRead).toEqual([`terminal.get:${hcTerminalName(SEAT)}`]);
      });
      it("a live Claude seat at rest reads hc `done`: with a stale running hook it is repeated (review of 5af06aa9, F1)", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await firstWriteThenRepeatTime();
        status = "done";
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(2);
      });
      it("reads the seat's own terminal, and only to second a hold", async () => {
        await firstWriteThenRepeatTime();
        expect(terminalsRead).toEqual([]);
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
        expect(terminalsRead).toEqual([`terminal.get:${hcTerminalName(SEAT)}`]);
      });
      it("no hook record, an unreadable one, or an unreadable terminal holds nothing: the repeat goes", async () => {
        status = "working";                                                // so the terminal alone would not release it
        await firstWriteThenRepeatTime();                                  // nothing recorded for the node
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('r', 'n', 'agent.activity', 'not json')").run();
        now += REPEAT_AFTER_MS;
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        db.prepare("DELETE FROM events").run();
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        terminalState = "exited";
        now += REPEAT_AFTER_MS;
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
        terminalState = "live";
        now += REPEAT_AFTER_MS;
        const unreadable = new ClaudeSeatHop({
          rows: store, guard, input, clock: { now: () => instantOf(new Date(now)) }, inputPoint: (nodeId, sinceMs) => seatInputPoint(new SqliteRigEventLog(db), nodeId, sinceMs),
          eligibility: () => Promise.resolve().then(() => ({ ok: true, nodeId: mintNodeId("n"), endpoint })), client: { call: () => Promise.reject(new Error("hc down")) },
          writeToSeat: (_e, sender, t) => { writes.push({ sender, text: t }); return Promise.resolve("all"); },
        });
        await expect(unreadable.attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(writes).toHaveLength(5);
      });
      it("a hook that says running, with a terminal that gives no status, does not hold the repeat", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = null;
        await firstWriteThenRepeatTime();
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "sent" });
      });
      it("a hop with no input-point read repeats as before", async () => {
        hook("PreToolUse", "running", T0 - 5_000, "Bash");
        status = "working";
        await claude().attempt(message);
        now += REPEAT_AFTER_MS;
        await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
      });
      it("M1 is unchanged: a repeat inside the 40 s window waits however far the seat has moved", async () => {
        await claudeWithEvidence().attempt(message);
        hook("Stop", "idle", T0 + 1_000);
        now += CLAUDE_SOCKET_REPEAT_WINDOW_MS - 1;
        await expect(claudeWithEvidence().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
        expect(writes).toHaveLength(1);
      });
    });
    it("records the write before making it, so a crash in the write still waits", async () => {
      let during: number | null = null;
      const hop = new ClaudeSeatHop({
        rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) }, eligibility: () => Promise.resolve().then(() => ({ ok: true, nodeId: mintNodeId("n"), endpoint })),
        writeToSeat: () => { during = store.lastSocketWriteMs(ID); return Promise.resolve("all"); },
      });
      await hop.attempt(message);
      expect(during).toBe(T0);
    });
    it("a partial write counts as sent: only the gate says what landed", async () => {
      written = "partial";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual([]);
    });
    it("a socket that took nothing falls to the paste in the same attempt", async () => {
      written = "none";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual([`paste:${text()}`]);
    });
    it("an ineligible seat at rest with an empty composer gets a marked paste", async () => {
      eligible = false;
      await claude().attempt(message);
      expect(calls).toEqual([`paste:${text()}`]);
      expect(writes).toEqual([]);
    });
    it("this exact text staged gets Enter alone", async () => {
      eligible = false;
      screen = `history\n❯ ${text().replace("\n", "\n  ")}\n──────────────\n`;
      expect(readClaudeComposer(screen)).toBe(text());
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual(["keys:Enter"]);
    });
    it("a person's draft holds: nothing is added or submitted", async () => {
      eligible = false;
      screen = "❯ one line draft\n──────────────\n";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "draft" });
      expect(calls).toEqual([]);
    });
    // workspaces-6lw1: a "draft" that one styled read shows is wholly Claude's faint suggestion, of the same text, is no draft.
    const styledHop = (styled: ClaudeStyledComposer, reads: [string, string | undefined][]) => new ClaudeSeatHop({
      rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) },
      eligibility: () => Promise.resolve({ ok: false as const, reason: "no" }),
      writeToSeat: () => Promise.resolve("none" as const),
      composerStyle: { read: (seat, address) => { reads.push([seat, address]); return Promise.resolve(styled); } },
    });
    it("6lw1: a draft the styled read shows is all Claude's faint suggestion, of the same text, takes the paste", async () => {
      screen = "❯ one line draft\n──────────────\n";
      const reads: [string, string | undefined][] = [];
      await expect(styledHop({ kind: "read", composer: "one line draft", suggestion: true }, reads).attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual([`paste:${text()}`]);
      expect(reads).toEqual([[SEAT, undefined]]);
    });
    it("6lw1: a styled read of other text, not all faint, empty, or unavailable keeps the draft: nothing is typed", async () => {
      screen = "❯ one line draft\n──────────────\n";
      for (const styled of [
        { kind: "read", composer: "another line", suggestion: true },
        { kind: "read", composer: "one line draft", suggestion: false },
        { kind: "read", composer: "", suggestion: true },
        { kind: "unavailable" },
      ] as ClaudeStyledComposer[]) {
        const reads: [string, string | undefined][] = [];
        await expect(styledHop(styled, reads).attempt(message), JSON.stringify(styled)).resolves.toEqual({ kind: "paused", reason: "draft" });
        expect(reads).toHaveLength(1);
      }
      expect(calls).toEqual([]);
    });
    it("6lw1: the styled read is taken only for a draft: an empty composer, a busy seat and an unreadable screen are decided without it", async () => {
      const reads: [string, string | undefined][] = [];
      const hop = styledHop({ kind: "read", composer: "x", suggestion: true }, reads);
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "sent" });
      status = "working";
      screen = "❯ one line draft\n──────────────\n";
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
      status = "idle";
      screen = "Welcome\n";
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
      expect(reads).toEqual([]);
    });
    it("a collapsed paste is a draft, whatever its size: no Enter, no clear, no paste on top", async () => {
      eligible = false;
      for (const lines of [2, 3]) {
        screen = `❯ [Pasted text #1 +${String(lines)} lines]\n──────────────\n`;
        await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "draft" });
      }
      expect(calls).toEqual([]);
    });
    it("no composer on the screen proves nothing", async () => {
      eligible = false;
      screen = "Welcome\n";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    });
    it("a busy seat pauses, and a dialog pauses as blocked", async () => {
      eligible = false;
      status = "working";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
      status = "blocked";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "blocked" });
      expect(calls).toEqual([]);
    });
    it("a held seat pauses the paste; the socket types nothing, so it goes", async () => {
      held = true;
      eligible = false;
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "guard_held" });
      eligible = true;
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
    });
    it("a seat at its login shell gets no paste, and the socket does not depend on it", async () => {
      foreground = { pid: 1, name: "-zsh", argv: ["-zsh"], cwd: "/w" };
      eligible = false;
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "agent_absent" });
      expect(calls).toEqual([]);
      eligible = true;
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "sent" });
    });
    it("a sourced launch: the leader reads as the shell, the agent is in its group, and the paste goes", async () => {
      foreground = { pid: 900, name: "zsh", argv: ["/bin/zsh", "-l"], cwd: "/w" };
      eligible = false;
      const asked: number[] = [];
      const hop = new ClaudeSeatHop({
        rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) }, eligibility: () => Promise.resolve({ ok: false, reason: "no" }), writeToSeat: () => Promise.resolve("none"),
        foregroundGroup: (pgid) => { asked.push(pgid); return Promise.resolve([{ name: "zsh", argv0: "/bin/zsh" }, { name: "claude", argv0: "claude" }]); },
      });
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(asked).toEqual([900]);
      expect(calls).toEqual([`paste:${text()}`]);
    });
    it("a stopped seat pauses", async () => {
      eligible = false;
      terminalState = "exited";
      await expect(claude().attempt(message)).resolves.toEqual({ kind: "paused", reason: "seat_stopped" });
    });
    it("clears a blocked repeat after it arrived, only when the composer holds exactly this text", async () => {
      screen = `❯ ${text()} and more\n──────────────\n`;
      await claude().afterReceived(message);
      expect(calls).toEqual([]);  // not this text: it may be a person's
      screen = `❯ ${text().replace("\n", "\n  ")}\n──────────────\n`;
      await claude().afterReceived(message);
      expect(calls).toEqual(["keys:C-c"]);
    });
    describe("a long message (decision 35)", () => {
      const LONG = "y".repeat(PASTE_LIMIT);
      const spooled: string[] = [];
      let refusal = "socket_missing";
      const spool = { declaredVersion: () => 2 as number | null, spool: (_s: string, _m: SeatMarker, t: string) => { spooled.push(t); }, discardSpool: () => { return; } };
      const hop = (over: { version?: number | null; spoolRoute?: boolean; inlineAfterMs?: number } = {}) => new ClaudeSeatHop({
        rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) }, spool: { ...spool, declaredVersion: () => (over.version === undefined ? 2 : over.version) }, ...(over.spoolRoute === undefined ? {} : { spoolRoute: over.spoolRoute }),
        ...(over.inlineAfterMs === undefined ? {} : { inlineAfterMs: over.inlineAfterMs }),
        eligibility: (): Promise<NativeEligibility> => Promise.resolve().then(() => (eligible ? { ok: true, nodeId: mintNodeId("n"), endpoint } : { ok: false, reason: refusal })),
        writeToSeat: (_e, sender, text) => { writes.push({ sender, text }); return Promise.resolve(written); },
      });
      const group = (first: string, second: string): SeatMessage => ({ ...message, ids: [ID, messageId("m-2")], body: `${first}\n${second}`, bodies: [first, second] });
      beforeEach(() => {
        spooled.length = 0;
        refusal = "socket_missing";
        store.accept({ messageClass: "content", id: messageId("m-2"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
        store.claimAttempts([must(store.headOf(SEAT))], 0);
        db.prepare("UPDATE outbox_entries SET native_nonce = 'abcdef0123456789abcdef0123456789' WHERE outbox_id = 'm-2'").run();
      });

      it("the spool route is off for Claude, by one named switch", () => {
        expect(CLAUDE_SPOOL_ROUTE).toBe(false);
      });
      it("goes whole by socket", async () => {
        await expect(hop().attempt({ ...message, body: LONG })).resolves.toEqual({ kind: "sent" });
        expect(must(writes[0]).text).toContain(LONG);
        expect(calls).toEqual([]);
        expect(spooled).toEqual([]);
      });
      for (const version of [2, 1, null]) {
        it(`with no socket, before the wait it is not pasted, at gate version ${version === null ? "null" : String(version)}: paused under its own reason`, async () => {
          eligible = false;
          await expect(hop({ version }).attempt({ ...message, body: LONG })).resolves.toEqual({ kind: "paused", reason: "long_no_socket", socketRefusal: "socket_missing" });
          expect(calls).toEqual([]);
          expect(spooled).toEqual([]);
          expect(store.partsOf(ID)).toBeNull();
        });
      }
      it("a socket that wrote nothing is no socket, and says so", async () => {
        written = "none";
        await expect(hop().attempt({ ...message, body: LONG })).resolves.toEqual({ kind: "paused", reason: "long_no_socket", socketRefusal: "socket_wrote_nothing" });
        expect(calls).toEqual([]);
      });
      // workspaces-7w59 (b): on stu the pause read as plain WAITING with nothing on the row to say why the socket would not take it.
      for (const reason of ["claude_pid_dead", "seat_lacks_accept_setting", "no_endpoint"]) it(`the pause names why the socket refused it: ${reason}`, async () => {
        eligible = false;
        refusal = reason;
        await expect(hop().attempt({ ...message, body: LONG })).resolves.toEqual({ kind: "paused", reason: "long_no_socket", socketRefusal: reason });
      });
      it("the limit is on what the paste would carry, marker included: one byte under still pastes", async () => {
        eligible = false;
        const fits = "z".repeat(PASTE_LIMIT - Buffer.byteLength(`\n[openrig-msg m-1:${requiredNonce()}]`));
        await expect(hop().attempt({ ...message, body: fits })).resolves.toEqual({ kind: "sent" });
        expect(calls[0]).toContain(fits);
        calls.length = 0;
        await expect(hop().attempt({ ...message, body: `${fits}z` })).resolves.toEqual({ kind: "paused", reason: "long_no_socket", socketRefusal: "socket_missing" });
        expect(calls).toEqual([]);
      });
      it("a short message keeps the paste path", async () => {
        eligible = false;
        await expect(hop().attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(calls).toEqual([`paste:${text()}`]);
      });
      it("a group over the limit goes whole by socket", async () => {
        const body = "a".repeat(PASTE_LIMIT);
        await expect(hop().attempt(group(body, "b"))).resolves.toEqual({ kind: "sent" });
        expect(must(writes[0]).text).toContain(`${body}\nb`);
        expect(must(writes[0]).text).toContain("[openrig-msg m-2:");
        expect(calls).toEqual([]);
      });
      it("a group over the limit with no socket: its short first row pastes alone, body in the prompt", async () => {
        eligible = false;
        const rest = "b".repeat(PASTE_LIMIT);
        await expect(hop().attempt(group("first", rest))).resolves.toEqual({ kind: "sent", carried: [ID] });
        expect(calls).toEqual([`paste:first\n[openrig-msg m-1:${requiredNonce()}]`]);
      });
      it("a group whose first row is itself long, with no socket: paused, nothing typed", async () => {
        eligible = false;
        await expect(hop().attempt(group("a".repeat(PASTE_LIMIT), "b"))).resolves.toEqual({ kind: "paused", reason: "long_no_socket", socketRefusal: "socket_missing" });
        expect(calls).toEqual([]);
      });
      it("a blocked repeat of a group's first row is cleared by what was pasted", async () => {
        eligible = false;
        const sent = group("first", "b".repeat(PASTE_LIMIT));
        screen = `❯ first\n  [openrig-msg m-1:${requiredNonce()}]\n──────────────\n`;
        await hop({ version: 1 }).afterReceived(sent);  // whatever the relay declared
        expect(calls).toEqual(["keys:C-c"]);
      });
      for (const [name, known] of [["startup", startupTextId("gen", "attempt", 1)], ["handover", handoverTextId("succ", "restore")]] as const) it(`${name} text is the named exception (decision 39): with no socket it pastes whole, body in the prompt, and never as a note`, async () => {
        eligible = false;
        const startup = messageId(known);
        store.accept({ messageClass: "content", id: startup, seat: SEAT, sender: "startup@system", body: "s" }, targetNode.noLocalNode());
        db.prepare("UPDATE outbox_entries SET native_nonce = 'abcdef0123456789abcdef0123456789' WHERE outbox_id = ?").run(startup);
        for (const spoolRoute of [false, true]) {
          calls.length = 0;
          await expect(hop({ spoolRoute }).attempt({ ...message, ids: [startup], body: LONG, messageClass: "lifecycle" })).resolves.toEqual({ kind: "sent" });
          expect(calls[0]).toContain(LONG);
          expect(spooled).toEqual([]);
        }
      });

      it("the pause ends by itself: the pump finds the socket back, with nobody asking", async () => {
        eligible = false;
        const gate = { version: 2, lookup: (_s: string, id: ReturnType<typeof messageId>) => Promise.resolve().then(() => (writes.length > 0 ? { kind: "seen" as const, record: gateRecordAt(id, "2026-11-02T00:00:00.000Z") } : { kind: "not_seen" as const })) };
        db.prepare("UPDATE outbox_entries SET body = ?, message_state = 'accepted', attempts = 0, next_attempt_at = NULL WHERE outbox_id = 'm-1'").run(LONG);
        const seatHop = hop();
        const pump = new MessagePump({
          store, ports: { gateFor: () => gate, hopFor: () => seatHop }, directory: { fate: () => ({ kind: "live", occupantGeneration: null }) }, held: { status: () => "held" },
          senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) }, clock: systemClock, timing: { tickMs: 2, pauseRecheckMs: 2, backoffMs: [100_000] }, log: () => undefined,
          sleep: nodeSleep,
          timers: nodeTimerPort,
        });
        pump.start();
        try {
          await vi.waitFor(() => { expect(store.headOf(SEAT)?.pauseReason).toBe("long_no_socket"); });
          expect(store.headOf(SEAT)?.lastRefusal).toBe("socket_missing");  // 7w59 (b): the row says why, not null
          expect(calls).toEqual([]);
          eligible = true;
          await vi.waitFor(() => { expect(store.outcomeOf(ID)).toBe("received"); });
          expect(must(writes[0]).text).toContain(LONG);
          expect(calls).toEqual([]);
        } finally { pump.stop(); }
      });

      describe("workspaces-7w59 (a): past the wait, with no socket, it goes in parts, each pasted whole with its body in the prompt", () => {
        // 3050 bytes, two-byte characters first, so a cut inside a character would show.
        const BIG = `${"é".repeat(1300)}${"x".repeat(450)}`;
        const pasted = () => calls.filter((c) => c.startsWith("paste:")).map((c) => c.slice("paste:".length));
        /** A part's text: its note on the first line, its marker on the last, its share of the body between. */
        const bodyOf = (text: string, skip = 1) => text.split("\n").slice(skip, -1).join("\n");
        const nonce = () => must(store.nonceOf(ID));

        it("under the wait it pauses; from the wait on it pastes part 1 of n under the part's own marker, and nothing is spooled", async () => {
          eligible = false;
          const h = hop();
          await expect(h.attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          now += LONG_INLINE_AFTER_MS - 1;
          await expect(h.attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          expect(calls).toEqual([]);
          expect(store.partsOf(ID)).toBeNull();
          now += 1;
          await expect(h.attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
          const total = must(store.partsOf(ID));
          expect(total).toBeGreaterThanOrEqual(4);
          const [first] = pasted();
          expect(must(first).split("\n")[0]).toContain(`part 1 of ${String(total)}`);
          expect(must(first).split("\n").at(-1)).toBe(`[openrig-msg m-1.part1of${String(total)}:${nonce()}]`);
          expect(BIG.startsWith(bodyOf(must(first)))).toBe(true);
          expect(spooled).toEqual([]);
        });
        it("umcb: five-minute no-socket wait survives daemon restarts", async () => {
          const dir = mkdtempSync(join(tmpdir(), "umcb-"));
          const path = join(dir, "messages.db");
          db.close();
          try {
            db = createDb(path); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db);
            store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: "Do the thing" }, targetNode.noLocalNode());
            store.claimAttempts([must(store.headOf(SEAT))], 0);
            eligible = false;
            let h = hop();
            await expect(h.attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
            now += 4 * 60_000;
            db.close(); db = createDb(path); store = new MessageStore(db); h = hop();
            await expect(h.attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
            expect(calls).toEqual([]);
            now += 4 * 60_000;
            db.close(); db = createDb(path); store = new MessageStore(db); h = hop();
            const result = await h.attempt({ ...message, body: BIG });
            expect(result, `after 8 minutes and two restarts: ${JSON.stringify(result)}`).toMatchObject({ kind: "sent" });
            expect(pasted()).toHaveLength(1);
            expect(store.partsOf(ID)).toBeGreaterThanOrEqual(2);
          } finally {
            db.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });
        it("umcb: releasing an already-open held row keeps its wait", async () => {
          eligible = false;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          db.prepare("UPDATE outbox_entries SET delivery_state = 'retained', message_hold_released_at = NULL WHERE outbox_id = ?").run(ID);
          expect(store.adoptHeld(ID, instantOf(new Date(T0 + 1)), null)).toBe(true);
          expect(db.prepare("SELECT message_no_socket_since_ms AS t FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ t: T0 });
        });
        it("umcb: re-accept before releasing a rolled-back hold starts a fresh no-socket wait", async () => {
          db.prepare("UPDATE outbox_entries SET delivery_state = 'retained', message_hold_released_at = ? WHERE outbox_id = ?").run(new Date(T0).toISOString(), ID);
          eligible = false;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          db.exec(`BEGIN; ${SEAT_MESSAGE_STATE_ROLLBACK_SQL} ${SEAT_MESSAGE_ROLLBACK_SQL} COMMIT;`);
          store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: "Do the thing" }, targetNode.noLocalNode());
          expect(store.adoptHeld(ID, instantOf(new Date(T0 + LONG_INLINE_AFTER_MS + 1)), null)).toBe(true);
          now = T0 + LONG_INLINE_AFTER_MS + 1;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          expect(pasted()).toEqual([]);
        });
        it("umcb: a held row re-adopted after rollback starts a fresh no-socket wait", async () => {
          db.prepare("UPDATE outbox_entries SET delivery_state = 'retained', message_hold_released_at = ? WHERE outbox_id = ?").run(new Date(T0).toISOString(), ID);
          eligible = false;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          expect(db.prepare("SELECT message_no_socket_since_ms AS t FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ t: T0 });
          db.exec(`BEGIN; ${SEAT_MESSAGE_STATE_ROLLBACK_SQL} ${SEAT_MESSAGE_ROLLBACK_SQL} COMMIT;`);
          expect(store.adoptHeld(ID, instantOf(new Date(T0 + LONG_INLINE_AFTER_MS + 1)), null)).toBe(true);
          now = T0 + LONG_INLINE_AFTER_MS + 1;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          expect(pasted()).toEqual([]);
          expect(db.prepare("SELECT message_no_socket_since_ms AS t FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ t: now });
        });
        it("umcb: a socket result clears the wait before a later no-socket interval", async () => {
          eligible = false;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          now += 4 * 60_000;
          eligible = true;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
          eligible = false;
          now += 2 * 60_000;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          expect(pasted()).toEqual([]);
          now += LONG_INLINE_AFTER_MS;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
          expect(pasted()).toHaveLength(1);
        });
        it.each(["fallback", "outsideLifecycle"] as const)("umcb: %s lifecycle busy preserves the first wait", async (variant) => {
          eligible = false;
          const fallbackGuard = { ...guard, heldByAnotherLifecycle: () => held };
          delete fallbackGuard.outsideLifecycle;
          const lifecycleGuard: HopGuard = variant === "fallback"
            ? fallbackGuard
            : { ...guard, outsideLifecycle: async (_seat, fn, onHeld) => held ? onHeld() : fn(() => true) };
          const h = () => new ClaudeSeatHop({ rows: store, guard: lifecycleGuard, client, input, clock: { now: () => instantOf(new Date(now)) }, spoolRoute: false,
            eligibility: () => Promise.resolve({ ok: false as const, reason: "socket_missing" }), writeToSeat: () => Promise.resolve("none" as const) });
          await expect(h().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "long_no_socket" });
          now += 4 * 60_000;
          held = true;
          await expect(h().attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "busy" });
          expect(db.prepare("SELECT message_no_socket_since_ms AS t FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ t: T0 });
          now = T0 + LONG_INLINE_AFTER_MS + 1000;
          held = false;
          await expect(h().attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
        });
        it("umcb: lifecycle exclusion lost after eligibility preserves the wait without a write", async () => {
          eligible = false;
          await hop().attempt({ ...message, body: BIG });
          now += 4 * 60_000;
          eligible = true;
          const lifecycleGuard: HopGuard = { ...guard, outsideLifecycle: async (_seat, fn) => fn(() => false) };
          const h = new ClaudeSeatHop({ rows: store, guard: lifecycleGuard, client, input, clock: { now: () => instantOf(new Date(now)) },
            eligibility: () => Promise.resolve({ ok: true as const, nodeId: mintNodeId("n"), endpoint }), writeToSeat: () => Promise.reject(new Error("must not write")) });
          await expect(h.attempt({ ...message, body: BIG })).resolves.toMatchObject({ kind: "paused", reason: "busy" });
          expect(db.prepare("SELECT message_no_socket_since_ms AS t FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ t: T0 });
          now = T0 + LONG_INLINE_AFTER_MS + 1000;
          eligible = false;
          await expect(hop().attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
        });
        it("umcb: a committed cut and cleared wait survive interruption together", async () => {
          const dir = mkdtempSync(join(tmpdir(), "umcb-cut-"));
          const path = join(dir, "messages.db");
          db.close();
          try {
            db = createDb(path); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db);
            store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "lead@r", body: BIG }, targetNode.noLocalNode());
            store.claimAttempts([must(store.headOf(SEAT))], 0);
            eligible = false;
            await hop().attempt({ ...message, body: BIG });
            now += LONG_INLINE_AFTER_MS;
            db.exec("CREATE TRIGGER umcb_abort_cut BEFORE UPDATE OF message_no_socket_since_ms ON outbox_entries WHEN NEW.message_parts IS NOT NULL BEGIN SELECT RAISE(ABORT, 'cut failed'); END");
            await expect(hop().attempt({ ...message, body: BIG })).rejects.toThrow("cut failed");
            expect(db.prepare("SELECT message_no_socket_since_ms AS t, message_parts AS parts FROM outbox_entries WHERE outbox_id = ?").get(ID)).toEqual({ t: T0, parts: null });
            db.exec("DROP TRIGGER umcb_abort_cut");
            const commit = store.markInlineParts.bind(store);
            vi.spyOn(store, "markInlineParts").mockImplementation((id, parts) => { commit(id, parts); throw new Error("interrupted after cut"); });
            await expect(hop().attempt({ ...message, body: BIG })).rejects.toThrow("interrupted after cut");
            db.close(); db = createDb(path); store = new MessageStore(db);
            const row = db.prepare("SELECT message_no_socket_since_ms AS t, message_parts AS parts FROM outbox_entries WHERE outbox_id = ?").get(ID) as { t: number | null; parts: number | null };
            expect(row.t).toBeNull();
            expect(row.parts).toBeGreaterThan(1);
            expect(store.partsOf(ID)).toBeGreaterThan(1);
            await expect(hop().attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
          } finally {
            db.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });
        it("the wait is five minutes", () => {
          expect(LONG_INLINE_AFTER_MS).toBe(5 * 60_000);
        });
        it("every part is within the paste limit and says which it is, and the parts joined are the body, cut by character", async () => {
          eligible = false;
          const h = hop({ inlineAfterMs: 0 });
          await h.attempt({ ...message, body: BIG });
          const total = must(store.partsOf(ID));
          for (let part = 2; part <= total; part += 1) await expect(h.attempt({ ...message, body: BIG, part })).resolves.toEqual({ kind: "sent" });
          const texts = pasted();
          expect(texts).toHaveLength(total);
          texts.forEach((text, i) => {
            expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PASTE_LIMIT);
            expect(text.split("\n")[0]).toContain(`part ${String(i + 1)} of ${String(total)}`);
            expect(text.split("\n").at(-1)).toBe(`[openrig-msg m-1.part${String(i + 1)}of${String(total)}:${nonce()}]`);
          });
          expect(texts.map((text) => bodyOf(text)).join("")).toBe(BIG);
        });
        it("a labelled body of ten or more parts: every part is still within the paste limit, its longer numbers included", async () => {
          // With the previous occupant's label every byte of the reserve is used, so a reserve sized for two parts would overflow here.
          eligible = false;
          const HUGE = "x".repeat(12_000);
          const labelled = `${PREVIOUS_OCCUPANT_LABEL} ${HUGE}`;
          const h = hop({ inlineAfterMs: 0 });
          await h.attempt({ ...message, body: labelled });
          const total = must(store.partsOf(ID));
          expect(total).toBeGreaterThanOrEqual(10);  // control: the part numbers reach two digits
          for (let part = 2; part <= total; part += 1) await expect(h.attempt({ ...message, body: labelled, part })).resolves.toEqual({ kind: "sent" });
          const texts = pasted();
          expect(texts).toHaveLength(total);
          for (const text of texts) {
            expect(text.startsWith(`${PREVIOUS_OCCUPANT_LABEL}\n`)).toBe(true);
            expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PASTE_LIMIT);
          }
          expect(texts.map((text) => bodyOf(text, 2)).join("")).toBe(HUGE);
        });
        it("once cut, a socket that comes back carries the next part, never the whole text, and so does a fresh hop (seam 1)", async () => {
          eligible = false;
          await hop({ inlineAfterMs: 0 }).attempt({ ...message, body: BIG });
          const total = must(store.partsOf(ID));
          const part2 = bodyOf(must(pasted()[0])).length;  // part 1's share, to find part 2's
          eligible = true;
          await expect(hop().attempt({ ...message, body: BIG, part: 2 })).resolves.toEqual({ kind: "sent" });
          expect(writes).toHaveLength(1);
          expect(must(writes[0]).text.split("\n").at(-1)).toBe(`[openrig-msg m-1.part2of${String(total)}:${nonce()}]`);
          expect(must(writes[0]).text).not.toContain(BIG);
          expect(BIG.slice(part2).startsWith(bodyOf(must(writes[0]).text))).toBe(true);
          expect(Buffer.byteLength(must(writes[0]).text)).toBeLessThanOrEqual(PASTE_LIMIT);
          expect(store.partsOf(ID)).toBe(total);
        });
        it("a socket the seat has takes the whole message at once: parts are only for no socket", async () => {
          await expect(hop({ inlineAfterMs: 0 }).attempt({ ...message, body: BIG })).resolves.toEqual({ kind: "sent" });
          expect(must(writes[0]).text).toContain(BIG);
          expect(store.partsOf(ID)).toBeNull();
        });
        it("a group whose first row is long: past the wait the first row goes alone, in parts", async () => {
          eligible = false;
          await expect(hop({ inlineAfterMs: 0 }).attempt(group(BIG, "b"))).resolves.toEqual({ kind: "sent", carried: [ID] });
          expect(pasted()[0]).not.toContain("[openrig-msg m-2:");
          expect(store.partsOf(ID)).toBeGreaterThan(1);
        });
        it("the previous occupant's label leads every part, and the cut does not move when the label appears after the first part", async () => {
          eligible = false;
          const h = hop({ inlineAfterMs: 0 });
          await h.attempt({ ...message, body: BIG });
          const total = must(store.partsOf(ID));
          const labelled = `${PREVIOUS_OCCUPANT_LABEL} ${BIG}`;
          for (let part = 2; part <= total; part += 1) await h.attempt({ ...message, body: labelled, part });
          const texts = pasted();
          expect(store.partsOf(ID)).toBe(total);
          texts.slice(1).forEach((text) => { expect(text.startsWith(`${PREVIOUS_OCCUPANT_LABEL}\n`)).toBe(true); });
          texts.forEach((text) => { expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PASTE_LIMIT); });
          expect([bodyOf(must(texts[0])), ...texts.slice(1).map((text) => bodyOf(text, 2))].join("")).toBe(BIG);
        });
        it("a blocked repeat of a part is cleared by that part's own text", async () => {
          eligible = false;
          const h = hop({ inlineAfterMs: 0 });
          await h.attempt({ ...message, body: BIG });
          const first = must(pasted()[0]);
          calls.length = 0;
          screen = `❯ ${first.replace(/\n/g, "\n  ")}\n──────────────\n`;
          await h.afterReceived({ ...message, body: BIG, part: 1 });
          expect(calls).toEqual(["keys:C-c"]);
        });
        it("a blocked repeat of a later part is cleared by that part's text, not part 1's; the whole message clears its last part", async () => {
          eligible = false;
          const h = hop({ inlineAfterMs: 0 });
          await h.attempt({ ...message, body: BIG });
          const total = must(store.partsOf(ID));
          for (let part = 2; part <= total; part += 1) await h.attempt({ ...message, body: BIG, part });
          const texts = pasted();
          const showing = (text: string) => { calls.length = 0; screen = `❯ ${text.replace(/\n/g, "\n  ")}\n──────────────\n`; };
          showing(must(texts[1]));
          await h.afterReceived({ ...message, body: BIG, part: 2 });
          expect(calls).toEqual(["keys:C-c"]);
          showing(must(texts[total - 1]));
          await h.afterReceived({ ...message, body: BIG });
          expect(calls).toEqual(["keys:C-c"]);
        });
        it("startup text is still the named exception: it pastes whole, never in parts", async () => {
          eligible = false;
          const startup = messageId(startupTextId("gen", "attempt", 1));
          store.accept({ messageClass: "content", id: startup, seat: SEAT, sender: "startup@system", body: "s" }, targetNode.noLocalNode());
          db.prepare("UPDATE outbox_entries SET native_nonce = 'abcdef0123456789abcdef0123456789' WHERE outbox_id = ?").run(startup);
          await expect(hop({ inlineAfterMs: 0 }).attempt({ ...message, ids: [startup], body: BIG, messageClass: "lifecycle" })).resolves.toEqual({ kind: "sent" });
          expect(pasted()[0]).toContain(BIG);
          expect(store.partsOf(startup)).toBeNull();
        });
        it("through the pump: every part arrives once, in order, and the message is received", async () => {
          eligible = false;
          const gate = { version: 3, lookup: (_s: string, id: ReturnType<typeof messageId>) => Promise.resolve(calls.some((c) => c.includes(`[openrig-msg ${id}:`)) ? { kind: "seen" as const, record: gateRecordAt(id, "2026-11-02T00:00:00.000Z") } : { kind: "not_seen" as const }) };
          db.prepare("UPDATE outbox_entries SET body = ?, message_state = 'accepted', attempts = 0, next_attempt_at = NULL WHERE outbox_id = 'm-1'").run(BIG);
          const seatHop = hop({ inlineAfterMs: 0 });
          const directory: SeatDirectory = { fate: () => ({ kind: "live", occupantGeneration: null }) };
          const pump = new MessagePump({
            store, ports: { gateFor: () => gate, hopFor: () => seatHop }, directory, held: { status: () => "held" },
            senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path" as const, reason: "none" }) }, clock: systemClock, timing: { tickMs: 2, pauseRecheckMs: 2, backoffMs: [100_000] }, log: () => undefined,
            sleep: nodeSleep,
            timers: nodeTimerPort,
          });
          pump.start();
          try {
            await vi.waitFor(() => { expect(store.outcomeOf(ID)).toBe("received"); }, { timeout: 5_000 });
          } finally { pump.stop(); }
          const total = must(store.partsOf(ID));
          const parts = pasted().filter((text) => text.includes("[openrig-msg m-1.part"));
          expect(parts.map((text) => must(/\.part(\d+)of/.exec(text))[1])).toEqual(Array.from({ length: total }, (_, i) => String(i + 1)));
          expect(parts.map((text) => bodyOf(text)).join("")).toBe(BIG);
          expect(writes).toEqual([]);
        });
      });

      describe("the on state: one line turns it on", () => {
        const on = () => hop({ spoolRoute: true });
        it("the paste path goes short, with its text in the spool; the socket still takes it whole", async () => {
          eligible = false;
          await expect(on().attempt({ ...message, body: LONG })).resolves.toEqual({ kind: "sent" });
          expect(spooled).toEqual([LONG]);
          expect(calls[0]).not.toContain("yyy");
          calls.length = 0;
          const staged = spooledNote(null, { id: "m-1", nonce: must(store.nonceOf(ID)) });
          screen = `❯ ${staged}\n  [openrig-msg m-1:${requiredNonce()}]\n──────────────\n`;
          await on().afterReceived({ ...message, body: LONG });  // a blocked repeat is cleared by what it was, not by the body
          expect(calls).toEqual(["keys:C-c"]);
        });
        it("a seat whose relay is older gets it whole, as Codex does", async () => {
          eligible = false;
          await expect(hop({ spoolRoute: true, version: 1 }).attempt({ ...message, body: LONG })).resolves.toEqual({ kind: "sent" });
          expect(calls[0]).toContain(LONG);
        });
        it("a long group goes a row at a time, and says so", async () => {
          eligible = false;
          await expect(on().attempt(group("a".repeat(PASTE_LIMIT), "b"))).resolves.toEqual({ kind: "sent", carried: [ID] });
          expect(spooled).toEqual(["a".repeat(PASTE_LIMIT)]);
        });
        it("QA F5: a blocked repeat of a numbered part is cleared by that part's own note", async () => {
          store.markParts(ID, 3);
          const nonce = must(store.nonceOf(ID));
          const id = "m-1.part1of3";
          screen = `❯ ${spooledNote({ index: 1, total: 3 }, { id, nonce })}\n  [openrig-msg ${id}:${nonce}]\n──────────────\n`;
          await on().afterReceived({ ...message, body: LONG, part: 1 });
          expect(calls).toEqual(["keys:C-c"]);
        });
      });
    });
    it("clears nothing on a person's draft, or while the seat works", async () => {
      screen = "❯ my own words\n──────────────\n";
      await claude().afterReceived(message);
      screen = `❯ ${text().replace("\n", "\n  ")}\n──────────────\n`;
      status = "working";
      await claude().afterReceived(message);
      expect(calls).toEqual([]);
    });
  });

  describe("Codex", () => {
    beforeEach(() => { foreground = { pid: 1, name: "sh", argv: ["/bin/sh", "/run/tmp/openrig-tmux-send-1-2"], cwd: "/w" }; });
    const codex = () => new CodexSeatHop({ rows: store, guard, client, input });
    const FOOTER = "  GPT-6-Luna low · /work\n";
    it("every paste carries the marker", async () => {
      screen = `› Ask Codex to do anything\n\n${FOOTER}`;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "sent", delivery: { path: "hc" } });
      expect(calls).toEqual([`paste:${text()}`]);
    });
    it("uses the existing paste when the socket is unavailable", async () => {
      screen = `› Ask Codex to do anything\n\n${FOOTER}`;
      const socket = { look: () => Promise.resolve({ kind: "unreachable" as const, reason: "missing" }),
        enqueue: () => Promise.resolve("written" as const), steer: () => Promise.resolve("written" as const) };
      const hop = new CodexSeatHop({ rows: store, guard, client, input, socket, inRollout: () => false });
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "sent", delivery: { path: "hc", fallback: "occupant_unknown" } });
      expect(calls).toEqual([`paste:${text()}`]);
    });
    it("keeps a person's draft when an unavailable socket falls back", async () => {
      screen = `› my own words\n${FOOTER}`;
      const socket = { look: () => Promise.resolve({ kind: "unreachable" as const, reason: "missing" }),
        enqueue: () => Promise.resolve("written" as const), steer: () => Promise.resolve("written" as const) };
      const hop = new CodexSeatHop({ rows: store, guard, client, input, socket, inRollout: () => false });
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "paused", reason: "draft" });
      expect(calls).toEqual([]);
    });
    it("a staged copy showing its marker gets Enter alone", async () => {
      const [, marker] = text().split("\n");
      if (marker === undefined) throw new Error("fixture text has no marker");
      screen = `› Do the thing\n  ${marker}\n${FOOTER}`;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual(["keys:Enter"]);
    });
    it("a collapsed paste of exactly this length is a draft: a size cannot tell ours from a person's, so nothing touches it", async () => {
      screen = `› [Pasted Content ${String(text().length)} chars]\n${FOOTER}`;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "paused", reason: "draft" });
      expect(calls).toEqual([]);
    });
    it("the message goes the moment the composer clears", async () => {
      screen = `› half a thought\n${FOOTER}`;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "paused", reason: "draft" });
      screen = `› Ask Codex to do anything\n\n${FOOTER}`;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "sent", delivery: { path: "hc" } });
      expect(calls).toEqual([`paste:${text()}`]);
    });
    it("a seat at its login shell gets nothing, however empty the composer looks", async () => {
      foreground = { pid: 1, name: "-bash", argv: ["-bash"], cwd: "/w" };
      screen = `› Ask Codex to do anything\n\n${FOOTER}`;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "paused", reason: "agent_absent" });
      expect(calls).toEqual([]);
    });
    describe("a long message", () => {
      const spooled: { id: string; text: string; after: number }[] = [];
      const spool = { declaredVersion: () => 2 as number | null, spool: (_s: string, m: SeatMarker, text: string) => { spooled.push({ id: m.id, text, after: calls.length }); }, discardSpool: () => { return; } };
      const hop = (s: SeatSpool = spool) => new CodexSeatHop({ rows: store, guard, client, input, spool: s });
      beforeEach(() => { spooled.length = 0; screen = `› Ask Codex to do anything\n\n${FOOTER}`; });

      it("goes as a short paste with the message's own marker, and its text is in the spool before a byte", async () => {
        const body = "y".repeat(PASTE_LIMIT);
        await expect(hop().attempt({ ...message, body })).resolves.toEqual({ kind: "sent", delivery: { path: "hc" } });
        const sent = must(calls[0]).replace("paste:", "");
        expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(PASTE_LIMIT);
        expect(sent).not.toContain("yyy");
        expect(promptMarkers(sent)).toEqual([{ id: "m-1", nonce: store.nonceOf(ID), spooled: true }]);
        expect(spooled).toEqual([{ id: "m-1", text: body, after: 0 }]);
        expect(store.partsOf(ID)).toBe(1);
      });
      it("the limit is the 1000 measured on real Codex", async () => {
        expect(PASTE_LIMIT).toBe(1000);
        await hop().attempt({ ...message, body: "y".repeat(1100) });
        expect(calls[0]).not.toContain("yyy");
      });
      it("a repeat is the same paste: the gate drops it", async () => {
        const long = { ...message, body: "y".repeat(PASTE_LIMIT) };
        await hop().attempt(long);
        await hop().attempt(long);
        expect(calls[0]).toBe(calls[1]);
      });
      it("OF-243: a part whose record the gate cleared goes again with its note saying so, and the tag and marker are the first copy's", async () => {
        const body = "y".repeat(PASTE_LIMIT);
        let resent = 0;
        const resending = { ...spool, declaredVersion: () => 3 as number | null, resentOf: () => resent };
        await hop(resending).attempt({ ...message, body });
        resent = 1;
        await hop(resending).attempt({ ...message, body });
        const [first, again] = calls.map((c) => c.replace("paste:", ""));
        expect(first).not.toContain("resent");
        expect(again).toContain("OpenRig: long message, resent: not confirmed on file. Its text comes");
        expect(must(again).replace(", resent: not confirmed on file", "")).toBe(first);
        expect(promptMarkers(must(again))).toEqual([{ id: "m-1", nonce: store.nonceOf(ID), spooled: true }]);
      });
      it("OF-243 review F1: only a seat whose relay declared gate 3 or more is sent the label; a gate-2 relay does not read it, and would deliver the note with no text", async () => {
        expect(RESEND_LABEL_GATE_VERSION).toBe(3);
        const body = "y".repeat(PASTE_LIMIT);
        const sent = async (version: number | null) => {
          calls.length = 0;
          await hop({ ...spool, declaredVersion: () => version, resentOf: () => 2 }).attempt({ ...message, body });
          return must(calls[0]).replace("paste:", "");
        };
        expect(await sent(2)).not.toContain("resent");
        expect(await sent(2)).toContain("OpenRig: long message. Its text comes");
        expect(await sent(3)).toContain("resent: not confirmed on file");
        expect(await sent(4)).toContain("resent: not confirmed on file");
      });
      it("a short message is none of this", async () => {
        await hop().attempt(message);
        expect(store.partsOf(ID)).toBeNull();
        expect(spooled).toEqual([]);
        expect(calls).toEqual([`paste:${text()}`]);
      });
      it("at the limit it goes whole; a multi-byte body is judged by its bytes", async () => {
        const fits = "z".repeat(PASTE_LIMIT - Buffer.byteLength(`\n[openrig-msg m-1:${requiredNonce()}]`));
        await hop().attempt({ ...message, body: fits });
        expect(calls[0]).toContain(fits);
        calls.length = 0;
        await hop().attempt({ ...message, body: "é".repeat(PASTE_LIMIT / 2) });
        expect(calls[0]).toContain("long message");
      });
      it("past 9000 characters each part has its own marker, and the pump says which is due", async () => {
        const body = "a".repeat(9000) + "b".repeat(9000) + "c";
        await hop().attempt({ ...message, body, part: 2 });
        expect(spooled).toEqual([{ id: "m-1.part2of3", text: "b".repeat(9000), after: 0 }]);
        expect(calls[0]).toContain("part 2 of 3");
        expect(store.partsOf(ID)).toBe(3);
      });
      it("a part staged with its Enter lost gets Enter alone, and its text is still there", async () => {
        screen = `› OpenRig: long message.\n  [openrig-msg m-1:${requiredNonce()}]\n${FOOTER}`;
        await expect(hop().attempt({ ...message, body: "y".repeat(PASTE_LIMIT) })).resolves.toEqual({ kind: "sent" });
        expect(calls).toEqual(["keys:Enter"]);
        expect(spooled).toHaveLength(1);
      });
      it("keeps the label of a message sent to the previous occupant", async () => {
        await hop().attempt({ ...message, body: `${PREVIOUS_OCCUPANT_LABEL} ${"y".repeat(PASTE_LIMIT)}` });
        expect(calls[0]).toContain(`paste:${PREVIOUS_OCCUPANT_LABEL}\nOpenRig: long message`);
      });
      for (const version of [1, null]) {
        it(`goes whole to a seat whose relay declared ${version === null ? "null" : String(version)}: a short paste there would lose the text`, async () => {
          const body = "y".repeat(PASTE_LIMIT);
          await hop({ ...spool, declaredVersion: () => version }).attempt({ ...message, body });
          expect(calls[0]).toContain(body);
          expect(spooled).toEqual([]);
        });
      }
      describe("a wake group", () => {
        const second = messageId("m-2");
        beforeEach(() => {
          store.accept({ messageClass: "content", id: second, seat: SEAT, sender: "lead@r", body: "second" }, targetNode.noLocalNode());
          store.claimAttempts([{ ...must(store.headOf(SEAT)), id: second, attempts: 0 }], T0 + 1);
        });
        const group = (first: string): SeatMessage => ({ ...message, ids: [ID, second], body: `${first}\nsecond`, bodies: [first, "second"] });

        it("past the limit goes a row at a time: the first row's short paste, marker and spool, and nothing of the second", async () => {
          const body = "y".repeat(PASTE_LIMIT);
          await expect(hop().attempt(group(body))).resolves.toEqual({ kind: "sent", carried: [ID], delivery: { path: "hc" } });
          const sent = must(calls[0]).replace("paste:", "");
          expect(promptMarkers(sent)).toEqual([{ id: "m-1", nonce: store.nonceOf(ID), spooled: true }]);
          expect(sent).not.toContain("second");
          expect(spooled).toEqual([{ id: "m-1", text: body, after: 0 }]);
        });
        it("whose first row is short goes as that row alone, so the second is the next attempt's head", async () => {
          await hop().attempt({ ...group("first"), body: `first\n${"y".repeat(PASTE_LIMIT)}`, bodies: ["first", "y".repeat(PASTE_LIMIT)] });
          expect(calls).toEqual([`paste:first\n[openrig-msg m-1:${requiredNonce()}]`]);
          expect(spooled).toEqual([]);
        });
        it("within the limit goes whole, one marker per row, and nothing is spooled", async () => {
          await hop().attempt(group("first"));
          expect(promptMarkers(must(calls[0]).replace("paste:", "")).map((m) => m.id)).toEqual(["m-1", "m-2"]);
          expect(calls[0]).toContain("second");
          expect(spooled).toEqual([]);
        });
        it("goes whole to a seat whose relay declared 1: a short paste there would lose the text", async () => {
          const body = "y".repeat(PASTE_LIMIT);
          await hop({ ...spool, declaredVersion: () => 1 }).attempt(group(body));
          expect(promptMarkers(must(calls[0]).replace("paste:", "")).map((m) => m.id)).toEqual(["m-1", "m-2"]);
          expect(spooled).toEqual([]);
        });
      });
      it("forgets its text when told", () => {
        const seats: string[] = [];
        hop({ ...spool, discardSpool: (seat) => { seats.push(seat); } }).forget(SEAT);
        expect(seats).toEqual([SEAT]);
      });
    });
    it("a sourced Codex seat: the agent is found in the foreground group", async () => {
      foreground = { pid: 900, name: "bash", argv: ["/bin/bash", "-l"], cwd: "/w" };
      screen = `› Ask Codex to do anything\n\n${FOOTER}`;
      const hop = new CodexSeatHop({ rows: store, guard, client, input, foregroundGroup: () => Promise.resolve([{ name: "bash", argv0: "bash" }, { name: "codex", argv0: "codex" }]) });
      await expect(hop.attempt(message)).resolves.toEqual({ kind: "sent", delivery: { path: "hc" } });
      await expect(new CodexSeatHop({ rows: store, guard, client, input, foregroundGroup: () => Promise.resolve([{ name: "bash", argv0: "bash" }]) }).attempt(message)).resolves.toEqual({ kind: "paused", reason: "agent_absent" });
    });
    it("a held seat pauses", async () => {
      held = true;
      await expect(codex().attempt(message)).resolves.toEqual({ kind: "paused", reason: "guard_held" });
    });
  });

  describe("Pi and OMP", () => {
    let state: Partial<PiRunnerState> | null;
    // The ids (with the nonce the row holds) whose gate log says in flight: the runner has them.
    let held: Set<string>;
    const asked: { seat: string; marker: SeatMarker }[] = [];
    const pi = () => new PiSeatHop({ rows: store, guard, client, input, runnerState: () => state as PiRunnerState | null, inFlight: (seat, marker) => { asked.push({ seat, marker }); return held.has(`${marker.id}:${marker.nonce}`); } });
    beforeEach(() => {
      held = new Set(); asked.length = 0;
      state = { ready: true, launchId: "l1", seatGate: 1 }; screen = "[pi-runner] READY\n";
      foreground = { pid: 1, name: "node", argv: ["node", "/lib/daemon/dist/adapters/pi-runner.js", "--session-name", SEAT, "--launch-id", "l1", "--no-approve"], cwd: "/w" };
    });

    it("every paste carries the marker", async () => {
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual([`paste:${text()}`]);
    });
    // workspaces-d7l: the runner is the foreground (so the agent counts as present) before it reads its input; text typed then arrives split,
    // the body without its marker, and the gate cannot stop a copy. Nothing is typed until this runner's own sidecar says it is ready.
    it.each([
      ["a sidecar an earlier runner left, still saying ready", { ready: true, seatGate: 1 }],
      ["this launch's pending sidecar, not ready yet", { ready: false, launchId: "l1", seatGate: 1 }],
      ["a ready sidecar of another launch", { ready: true, launchId: "l0", seatGate: 1 }],
    ] as const)("d7l: %s: paused as runner_starting, nothing typed", async (_label, sidecar) => {
      state = { ...sidecar };
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "runner_starting" });
      expect(calls).toEqual([]);
    });
    it("d7l: a foreground runner with no --launch-id to match: paused as runner_starting, nothing typed", async () => {
      foreground = { pid: 1, name: "node", argv: ["node", "/lib/daemon/dist/adapters/pi-runner.js", "--session-name", SEAT, "--no-approve"], cwd: "/w" };
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "runner_starting" });
      expect(calls).toEqual([]);
    });

    it("a dead runner gets nothing, with its sidecar still saying ready: a paste into the shell runs each line", async () => {
      foreground = { pid: 1, name: "-bash", argv: ["-bash"], cwd: "/w" };
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "agent_absent" });
      expect(calls).toEqual([]);
    });
    it("a busy agent still gets it: the runner steers, and the gate drops a repeat", async () => {
      status = "working";
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "sent" });
    });
    it("a paste still open pauses; a dialog pauses; a sidecar it cannot read pauses", async () => {
      state = { ready: true, launchId: "l1", seatGate: 1, pasteOpen: true };
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "busy" });
      state = { ready: true, launchId: "l1", seatGate: 1 }; status = "blocked";
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "blocked" });
      status = "idle"; state = null;
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "seat_stopped" });
      expect(calls).toEqual([]);
    });
    // OF-214: verify-sec@eztrack took a message mid-turn (the runner steered it), Pi showed it 31 minutes later when the turn's one tool call
    // ended, and the pump pasted the same text again at 2, 7 and 22 minutes: each copy printed in the pane before the gate dropped it.
    describe("a message the runner already holds (OF-214)", () => {
      it("is not typed again: the pump waits under its own reason, and asks about this row's id and nonce", async () => {
        held.add(`m-1:${requiredNonce()}`);
        await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "runner_held" });
        expect(calls).toEqual([]);
        expect(asked).toEqual([{ seat: SEAT, marker: { id: "m-1", nonce: must(store.nonceOf(ID)) } }]);
      });
      it("goes the moment the runner no longer holds it (Pi refused it, or a restart found no trace): that resend is the answer", async () => {
        held.add(`m-1:${requiredNonce()}`);
        const hop = pi();
        await hop.attempt(message);
        held.clear();
        await expect(hop.attempt(message)).resolves.toEqual({ kind: "sent" });
        expect(calls).toEqual([`paste:${text()}`]);
      });
      it("is held only under its own nonce: a forged marker of the same id in flight does not hold the real one", async () => {
        held.add("m-1:ffffffffffffffff");
        await expect(pi().attempt(message)).resolves.toEqual({ kind: "sent" });
      });
      it("a stopped seat is still reported as stopped, not as held", async () => {
        held.add(`m-1:${requiredNonce()}`);
        state = null;
        await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "seat_stopped" });
      });
      it("a wake group goes while any of its ids is new to the runner, and waits only when every one is held", async () => {
        store.accept({ messageClass: "content", id: messageId("m-2"), seat: SEAT, sender: "lead@r", body: "x" }, targetNode.noLocalNode());
        store.claimAttempts([must(store.headOf(SEAT))], 0);
        db.prepare("UPDATE outbox_entries SET native_nonce = 'abcdef0123456789abcdef0123456789' WHERE outbox_id = 'm-2'").run();
        const group: SeatMessage = { ...message, ids: [ID, messageId("m-2")], body: "a\nb", bodies: ["a", "b"] };
        held.add(`m-1:${requiredNonce()}`);
        await expect(pi().attempt(group)).resolves.toEqual({ kind: "sent" });
        held.add("m-2:abcdef0123456789abcdef0123456789");
        await expect(pi().attempt(group)).resolves.toEqual({ kind: "paused", reason: "runner_held" });
        expect(calls).toHaveLength(1);
      });
    });
    it("a leftover line with this marker gets Enter alone (M8); any other leftover holds", async () => {
      state = { ready: true, launchId: "l1", seatGate: 1, pasteLeftover: true };
      screen = `> ${text()}\n`;
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "sent" });
      expect(calls).toEqual(["keys:Enter"]);
      screen = "> someone's words\n";
      await expect(pi().attempt(message)).resolves.toEqual({ kind: "paused", reason: "draft" });
      expect(calls).toEqual(["keys:Enter"]);
    });
  });
  // Deliver, labelled: the pump gives a message for the previous occupant a body that starts with the label, on every attempt. Each runtime's hop
  // must carry it to the seat (the pump is runtime-neutral; the typing is not).
  describe("a message for the previous occupant carries its label to the seat, on every runtime", () => {
    const labelled: SeatMessage = { ...message, body: `${PREVIOUS_OCCUPANT_LABEL} Do the thing` };
    const labelledText = () => `${PREVIOUS_OCCUPANT_LABEL} Do the thing\n[openrig-msg m-1:${requiredNonce()}]`;
    it("Claude, by socket", async () => {
      await new ClaudeSeatHop({
        rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: (): Promise<NativeEligibility> => Promise.resolve().then(() => ({ ok: true, nodeId: mintNodeId("n"), endpoint })),
        writeToSeat: (_e, sender, text) => { writes.push({ sender, text }); return Promise.resolve("all"); },
      }).attempt(labelled);
      expect(writes.map((w) => w.text)).toEqual([labelledText()]);
    });
    it("Claude, by paste", async () => {
      eligible = false;
      foreground = { pid: 1, name: "claude", argv: ["claude"], cwd: "/w" };
      await new ClaudeSeatHop({
        rows: store, guard, client, input, clock: { now: () => instantOf(new Date(now)) },
        eligibility: (): Promise<NativeEligibility> => Promise.resolve({ ok: false, reason: "no" }),
        writeToSeat: () => Promise.resolve("none"),
      }).attempt(labelled);
      expect(calls).toEqual([`paste:${labelledText()}`]);
    });
    it("Codex", async () => {
      foreground = { pid: 1, name: "sh", argv: ["/bin/sh", "/run/tmp/openrig-tmux-send-1-2"], cwd: "/w" };
      screen = "› Ask Codex to do anything\n\n  GPT-6-Luna low · /work\n";
      await new CodexSeatHop({ rows: store, guard, client, input }).attempt(labelled);
      expect(calls).toEqual([`paste:${labelledText()}`]);
    });
    it("Pi", async () => {
      foreground = { pid: 1, name: "node", argv: ["node", "/lib/daemon/dist/adapters/pi-runner.js", "--session-name", SEAT, "--launch-id", "l1", "--no-approve"], cwd: "/w" };
      screen = "[pi-runner] READY\n";
      const state: Partial<PiRunnerState> = { ready: true, launchId: "l1", seatGate: 1 };
      await new PiSeatHop({ rows: store, guard, client, input, runnerState: () => state as PiRunnerState | null, inFlight: () => false }).attempt(labelled);
      expect(calls).toEqual([`paste:${labelledText()}`]);
    });
    it("a long message whose first part went to the old occupant is cut where it was, not where the label would move it", async () => {
      foreground = { pid: 1, name: "sh", argv: ["/bin/sh", "/run/tmp/openrig-tmux-send-1-2"], cwd: "/w" };
      screen = "› Ask Codex to do anything\n\n  GPT-6-Luna low · /work\n";
      const spooled: { id: string; text: string }[] = [];
      const spool: SeatSpool = { declaredVersion: () => 2, spool: (_s, marker, text) => { spooled.push({ id: marker.id, text }); }, discardSpool: () => { return; } };
      const body = "a".repeat(9000) + "b".repeat(9000) + "c";
      const hop = new CodexSeatHop({ rows: store, guard, client, input, spool });
      await hop.attempt({ ...message, body, part: 1 });
      await hop.attempt({ ...message, body: `${PREVIOUS_OCCUPANT_LABEL} ${body}`, part: 2 });
      expect(spooled.map((p) => [p.id, p.text.length, p.text[0]])).toEqual([["m-1.part1of3", 9000, "a"], ["m-1.part2of3", 9000, "b"]]);
      expect(store.partsOf(ID)).toBe(3);
      expect(calls[1]).toContain(`paste:${PREVIOUS_OCCUPANT_LABEL}\nOpenRig: long message`);
    });
  });
});
