import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
// Native comms step 3: the wiring around ClaudeNativeInbox, with fakes or scratch sockets only. Covers the outbox guards
// (finalize and startup reconciliation leave native rows to the ack and the sweeper), the launch-flag merge, the two
// activity routes, the relay payloads, the transport's native branch, the wake drain's native-pending result, and the
// OS adapters (a real Unix socket in a temp dir; a chunked file search).
import { describe, it, expect, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import { createServer, type Server } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { setTimeout as realSleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { daemonOutboxIdAuthority, WAKE_INTENT_PREFIX, type OutboxEntry } from "../src/domain/outbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { createNativeSettlementHandler, failOverToTmux, nativeFallbackOutcome, recordNativeFallback } from "../src/domain/native-inbox-settlement.js";
import { presentedNudgeResult } from "../src/domain/queue-repository.js";
import { classifyWakeResult } from "../src/domain/queue-wake-ladder.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { ClaudeNativeInbox, ACCEPT_SETTING_ARGV_FRAGMENT, type NativeSettlement, type ProcessRow } from "../src/domain/claude-native-inbox.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { transportRoutes } from "../src/routes/transport.js";
import { operationalLaunchArgs, withNativeInboxSettings } from "../src/adapters/kernel-authority.js";
import { execPathIfFile, fileIncludes, linuxExecFromProcLink, parseLsofTxtPath, resolveClaudeExecPath, writeSocketLines } from "../src/adapters/native-inbox-os.js";
import { type QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { GUARD_GROUP } from "./helpers/claude-guard.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut, censusTimeout } from "./helpers/wait-timeout.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { parseInstant } from "../src/domain/time-values.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

// workspaces-8or4: this census costs 5.3 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(5_300) });

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  buildNativeEndpointPayload: (p: Record<string, unknown>, env: Record<string, string>) => Record<string, unknown> | null;
  buildNativeAckPayload: (p: Record<string, unknown>, env: Record<string, string>) => { markers: { id: string; nonce: string }[] } | null;
};

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

const SEAT = "dev-impl@rig1";
const SENDER = "dev-lead@rig1";

function db(): Database.Database {
  const d = createDb();
  migrate(d, ALL_MIGRATIONS);
  cleanups.push(() => d.close());
  d.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig1')").run();
  for (const [node, logical, session] of [["node-a", "dev.impl", SEAT], ["node-b", "dev.lead", SENDER]] as const) {
    d.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, 'rig-1', ?, 'claude-code')").run(node, logical);
    d.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s-${node}`, node, session);
    d.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES (?, ?, 'tmux', ?)").run(`b-${node}`, node, session);
  }
  return d;
}

function inboxFor(d: Database.Database, opts?: { enabled?: boolean; write?: "none" | "all" | "partial"; onWrite?: (content: string) => void; onSettled?: (row: OutboxEntry, outcome: NativeSettlement) => void; deadlineMs?: number }) {
  const procs: ProcessRow[] = [{ pid: 100, ppid: 1, args: "-zsh" }, { pid: 4242, ppid: 100, args: `claude --settings {${ACCEPT_SETTING_ARGV_FRAGMENT}}` }];
  const outbox = new OutboxHandler(d);
  const inbox = new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, clock: systemClock, seatDirectory: testOutboxPorts(d).seatDirectory, eventLog: new SqliteRigEventLog(d),
    endpoints: new SqliteNativeEndpoints(d), sessionNames: new SqliteSessionNameLookup(d), outbox, enabled: () => opts?.enabled ?? true, panePid: () => Promise.resolve(100), listProcesses: () => Promise.resolve(procs),
    socketExists: () => true,
    write: (_p, lines) => { opts?.onWrite?.((lines[0] as { message: { content: string } }).message.content); return Promise.resolve(opts?.write ?? "all"); },
    fileIncludes: () => false, probeBinary: () => Promise.resolve({ version: "2.1.314", literal: true, replacedSinceStart: false }),
    liveGeneration: () => null, ackWindowMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    onSettled: opts?.onSettled,
    deadlineMs: opts?.deadlineMs,
  });
  return { inbox, outbox };
}

async function registered(inbox: ClaudeNativeInbox) {
  await inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: null, socketPath: "/tmp/cc-socks/4242.sock",
    transcriptPath: "/t.jsonl", claudePid: 4242, execPath: "/bin/claude" });
}

describe("outbox guards: native rows are settled only by their ack or the sweeper", () => {
  it("finalizeDelivery does not move a native row awaiting its ack", () => {
    const d = db(); const outbox = new OutboxHandler(d);
    const id = outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}n1`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}n1`), senderSession: "queue@system", destinationSession: SEAT, body: "w" }, targetNode.node(mintNodeId("node-a"))).outboxId;
    const custody = must(outbox.claimDelivery([id], "wake"));
    expect(outbox.claimNative(id, "a".repeat(24), new Date().toISOString(), null, custody)).toBe(true);
    expect(outbox.completeNativeWrite(id)).toBe(true);
    outbox.finalizeDelivery(id, "indeterminate", { path: "tmux", evidence: "render_unconfirmed" });
    expect(outbox.getById(id)).toMatchObject({ deliveryState: "sending", deliveryPath: "native", ackEvidence: "native_written" });
  });

  it("startup reconciliation preserves an uncertain native wake and still reconciles a tmux one", () => {
    const d = db(); const outbox = new OutboxHandler(d);
    const native = outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}n2`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}n2`), senderSession: "queue@system", destinationSession: SEAT, body: "w" }, targetNode.node(mintNodeId("node-a"))).outboxId;
    const tmux = outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}t2`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}t2`), senderSession: "queue@system", destinationSession: SEAT, body: "w" }, targetNode.node(mintNodeId("node-a"))).outboxId;
    const custody = must(outbox.claimDelivery([native], "wake")); outbox.claimForDelivery(tmux);
    outbox.claimNative(native, "b".repeat(24), new Date().toISOString(), null, custody);
    expect(outbox.reconcileAbandonedSending(WAKE_INTENT_PREFIX)).toBe(1);
    expect(outbox.getById(native)).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "native_unconfirmed", ackDetail: "write_in_flight" });
    expect(outbox.getById(tmux)?.deliveryState).toBe("indeterminate");
  });

  it("claimNative refuses a settled row and a row already native", () => {
    const d = db(); const outbox = new OutboxHandler(d);
    const done = outbox.record({ messageClass: "content", senderSession: SENDER, destinationSession: SEAT, body: "x" }, targetNode.node(mintNodeId("node-a"))).outboxId;
    outbox.markDelivered(done);
    const fresh = outbox.record({ messageClass: "content", senderSession: SENDER, destinationSession: SEAT, body: "y" }, targetNode.node(mintNodeId("node-a"))).outboxId;
    const custody = must(outbox.claimDelivery([fresh], "wake"));
    expect(outbox.claimNative(done, "c".repeat(24), new Date().toISOString(), null, custody)).toBe(false);
    expect(outbox.claimNative(fresh, "d".repeat(24), new Date().toISOString(), null, custody)).toBe(true);
    expect(outbox.claimNative(fresh, "e".repeat(24), new Date().toISOString(), null, custody)).toBe(false);
  });
});

describe("launch flag: the inbox setting merged into the ONE --settings (criterion 1)", () => {
  it("merges into an existing --settings JSON without changing its other keys", () => {
    const args = ["--settings", '{"skipDangerousModePermissionPrompt":true}', "--model", "x"];
    expect(withNativeInboxSettings(args)).toEqual(["--settings", '{"skipDangerousModePermissionPrompt":true,"crossSessionInbound":"accept"}', "--model", "x"]);
  });

  it("adds a --settings with only that key when there is none", () => {
    expect(withNativeInboxSettings(["--model", "x"])).toEqual(["--model", "x", "--settings", '{"crossSessionInbound":"accept"}']);
  });

  it("operationalLaunchArgs adds it only for Claude, only when enabled, and never a second --settings", () => {
    const team = { teamPermissionDefault: true } as const;
    const off = operationalLaunchArgs("claude-code", { ...team, nativeInbox: false });
    const on = operationalLaunchArgs("claude-code", { ...team, nativeInbox: true });
    expect(off.filter((a) => a === "--settings")).toHaveLength(1);
    expect(on.filter((a) => a === "--settings")).toHaveLength(1);
    expect(JSON.parse(must(on[on.indexOf("--settings") + 1]))).toMatchObject({ crossSessionInbound: "accept", permissions: expect.any(Object) as Record<string, unknown> });
    expect((JSON.parse(must(off[off.indexOf("--settings") + 1])) as { crossSessionInbound?: unknown }).crossSessionInbound).toBeUndefined();
    expect(operationalLaunchArgs("codex", { nativeInbox: true }).join(" ")).not.toContain("crossSessionInbound");
    expect(operationalLaunchArgs("claude-code", { nativeInbox: true })).toEqual(["--settings", JSON.stringify({ crossSessionInbound: "accept", hooks: { PreToolUse: [GUARD_GROUP] } })]);
  });
});

describe("routes: /api/activity/native-endpoint and /native-ack", () => {
  function app(d: Database.Database, inbox: ClaudeNativeInbox) {
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(d, new SqliteSessionNameLookup(d)), eventBus: new EventBus(new SqliteRigEventLog(d)) });
    const a = new Hono();
    a.use("*", async (c, next) => {
      setContextValue(c, "agentActivityStore", store);
      setContextValue(c, "activityHookToken", "tok");
      setContextValue(c, "claudeNativeInbox", inbox);
      await next();
    });
    a.route("/api/activity", activityRoutes);
    return a;
  }
  const post = (a: Hono, path: string, body: unknown, token = "tok") =>
    a.request(`/api/activity/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  // workspaces-06u5 (D3): the hook token is deleted; a missing or stale bearer is ignored, and the peer-trust gate guards the route.
  it("both answer a post with no Authorization, and one with a stale bearer, as they answer any other", async () => {
    const d = db(); const { inbox } = inboxFor(d);
    const bare = (path: string, b: unknown) => app(d, inbox).request(`/api/activity/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    expect((await bare("native-endpoint", { sessionName: SEAT, socketPath: "/s" })).status).toBe(200);
    expect((await bare("native-ack", { sessionName: SEAT, markers: [] })).status).toBe(200);
    expect((await post(app(d, inbox), "native-endpoint", { sessionName: SEAT, socketPath: "/s" }, "bad")).status).toBe(200);
  });

  it("native-endpoint registers the seat's socket and records the launch probe", async () => {
    const d = db(); const { inbox } = inboxFor(d);
    const res = await post(app(d, inbox), "native-endpoint", { sessionName: SEAT, socketPath: "/tmp/cc-socks/4242.sock", transcriptPath: "/t", claudePid: 4242, execPath: "/bin/claude" });
    expect(await res.json()).toEqual({ ok: true, probe: "pass", version: "2.1.314" });
    expect(inbox.endpointFor(mintNodeId("node-a"))).toMatchObject({ socketPath: "/tmp/cc-socks/4242.sock", claudePid: 4242, probeResult: "pass" });
  });

  it("native-ack acks a pending row and answers block for a duplicate", async () => {
    const d = db();
    let content = "";
    const { inbox, outbox } = inboxFor(d, { onWrite: (c) => { content = c; } });
    await registered(inbox);
    const e = await inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    const sent = await inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hi", endpoint: e.endpoint });
    const markers = must(relay.buildNativeAckPayload({ hook_event_name: "UserPromptSubmit", prompt: content }, { OPENRIG_RUNTIME: "claude-code", OPENRIG_SESSION_NAME: SEAT })).markers;
    const a = app(d, inbox);
    expect(await (await post(a, "native-ack", { sessionName: SEAT, markers })).json()).toEqual({ ok: true, acked: sent.outboxIds, block: false });
    expect(outbox.getById(must(sent.outboxIds[0]))?.deliveryState).toBe("delivered");
    expect(await (await post(a, "native-ack", { sessionName: SEAT, markers })).json()).toEqual({ ok: true, acked: [], block: true });
  });

  it("native-ack passes the prompt id: the same prompt's hook running twice is acked twice, never blocked", async () => {
    const d = db();
    let content = "";
    const { inbox } = inboxFor(d, { onWrite: (c) => { content = c; } });
    await registered(inbox);
    const e = await inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    const sent = await inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hi", endpoint: e.endpoint });
    const markers = must(relay.buildNativeAckPayload({ hook_event_name: "UserPromptSubmit", prompt: content }, { OPENRIG_RUNTIME: "claude-code", OPENRIG_SESSION_NAME: SEAT })).markers;
    const a = app(d, inbox);
    for (let i = 0; i < 2; i++) {
      expect(await (await post(a, "native-ack", { sessionName: SEAT, markers, promptId: "prompt-7" })).json()).toEqual({ ok: true, acked: sent.outboxIds, block: false });
    }
  });
});

describe("relay: the native payloads", () => {
  const env = { OPENRIG_RUNTIME: "claude-code", OPENRIG_SESSION_NAME: SEAT, CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/9.sock", CLAUDE_PID: "9",
    CLAUDE_CODE_EXECPATH: "/bin/claude", CLAUDE_CODE_MESSAGING_TOKEN: "SECRET-TOKEN-VALUE" };

  it("SessionStart reports socket, pid, binary and transcript, and never the messaging token", () => {
    const p = relay.buildNativeEndpointPayload({ hook_event_name: "SessionStart", transcript_path: "/t.jsonl" }, env);
    expect(p).toMatchObject({ sessionName: SEAT, socketPath: "/tmp/cc-socks/9.sock", claudePid: 9, execPath: "/bin/claude", transcriptPath: "/t.jsonl" });
    expect(JSON.stringify(p)).not.toContain("SECRET-TOKEN-VALUE");
  });

  it("only Claude seats with a socket, and only SessionStart, produce an endpoint", () => {
    expect(relay.buildNativeEndpointPayload({ hook_event_name: "SessionStart" }, { ...env, OPENRIG_RUNTIME: "codex" })).toBeNull();
    expect(relay.buildNativeEndpointPayload({ hook_event_name: "SessionStart" }, { ...env, CLAUDE_CODE_MESSAGING_SOCKET: "" })).toBeNull();
    expect(relay.buildNativeEndpointPayload({ hook_event_name: "Stop" }, env)).toBeNull();
  });

  it("UserPromptSubmit reports every marker; a prompt without one reports nothing", () => {
    const prompt = "a\n[openrig-msg wake-intent-1:0123456789abcdef01234567]\n[openrig-msg wake-intent-2:89abcdef0123456789abcdef]";
    expect(relay.buildNativeAckPayload({ hook_event_name: "UserPromptSubmit", prompt }, env)?.markers.map((m) => m.id)).toEqual(["wake-intent-1", "wake-intent-2"]);
    expect(relay.buildNativeAckPayload({ hook_event_name: "UserPromptSubmit", prompt: "plain" }, env)).toBeNull();
  });
});

describe("transport: the native branch", () => {
  function transport(d: Database.Database, inbox: ClaudeNativeInbox) {
    // A real TmuxAdapter over a recording exec: every tmux command the transport issues is captured, none runs.
    const commands: string[] = [];
    const exec = (cmd: string): Promise<string> => { commands.push(cmd); return Promise.resolve(""); };
    const tmux = new TmuxAdapter(exec);
    const t = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(d), seatInventoryFacts: testSeatInventoryFacts(d),  seatWriter: new SqliteSeatWriter(d, new SessionRegistry(new SqliteSessionRecords(d))), outboxPorts: testOutboxPorts(d), host: fixedHostEnvironment(),  rigRepo: new RigRepository(new SqliteRigRepositoryRecords(d)), sessionRecords: new SqliteSessionRecords(d), tmuxAdapter: tmux, nativeInbox: inbox });
    const typed = () => commands.filter((c) => /send-keys|paste-buffer|load-buffer|set-buffer/.test(c));
    return { t, typed };
  }

  it("an eligible agent message goes native: nothing is typed into the pane", async () => {
    const d = db(); const { inbox } = inboxFor(d); await registered(inbox);
    const { t, typed } = transport(d, inbox);
    const r = await t.send(SEAT, "hello", { actorSession: SENDER });
    expect(r).toMatchObject({ ok: true, path: "native", outcome: "rendered-unconfirmed", verified: false });
    expect(typed()).toEqual([]);
  });

  it("does not replay a row admitted for a removed node to the native socket", async () => {
    const d = db(); let written = "";
    const { inbox, outbox } = inboxFor(d, { onWrite: (text) => { written = text; } });
    await registered(inbox);
    outbox.record({ messageClass: "content", outboxId: "old-native", senderSession: SENDER, destinationSession: SEAT, body: "old text" }, targetNode.node(mintNodeId("removed")));
    const { t, typed } = transport(d, inbox);
    const result = await t.send(SEAT, "old text", { actorSession: SENDER, deliveryId: "old-native" });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_changed" });
    expect(written).toBe("");
    expect(typed()).toEqual([]);
  });

  it("does not replay a recorded row to the native socket when its seat name is ambiguous", async () => {
    const d = db(); let written = "";
    const { inbox, outbox } = inboxFor(d, { onWrite: (text) => { written = text; } });
    await registered(inbox);
    outbox.record({ messageClass: "content", outboxId: "ambiguous-native", senderSession: SENDER, destinationSession: SEAT, body: "old text" }, targetNode.node(mintNodeId("recorded")));
    const { t, typed } = transport(d, inbox);
    vi.spyOn(t["outboxPorts"].seatDirectory, "fate").mockReturnValue({ kind: "ambiguous" });
    const result = await t.send(SEAT, "old text", { actorSession: SENDER, deliveryId: "ambiguous-native" });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_changed" });
    expect(written).toBe("");
    expect(typed()).toEqual([]);
  });

  it("forceTmux (the sweeper's fallback) never takes the native branch", async () => {
    const d = db(); const { inbox } = inboxFor(d); await registered(inbox);
    const { t } = transport(d, inbox);
    const r = await t.send(SEAT, "hello", { actorSession: SENDER, forceTmux: true });
    expect(r.path).toBeUndefined();
  });

  it("a person's rig send takes the socket (Jim's decision 5): nothing is typed over a draft", async () => {
    const d = db(); const { inbox } = inboxFor(d); await registered(inbox);
    const { t, typed } = transport(d, inbox);
    const r = await t.send(SEAT, "hello", { actorSession: "human@kernel" });
    expect(r.path).toBe("native");
    expect(typed()).toEqual([]);
  });

  it("an unsigned send takes the socket too, and its row records a non-seat shell attribution with origin-unknown provenance", async () => {
    const d = db(); const { inbox, outbox } = inboxFor(d); await registered(inbox);
    const { t } = transport(d, inbox);
    const r = await t.send(SEAT, "hello");
    expect(r.path).toBe("native");
    expect(outbox.getById(must(must(r.outboxIds)[0]))?.senderSession).toMatch(/^shell:/);
    expect(d.prepare("SELECT identity_provenance AS p FROM outbox_entries WHERE outbox_id = ?").get(must(must(r.outboxIds)[0]))).toEqual({ p: "origin-unknown:v1" });
  });

  it.each(["/compact", "  /clear", "/compact focus on the tests"])("a slash command is never sent by socket, where it would be plain text (M10): %s", async (text) => {
    for (const actorSession of ["human@kernel", SENDER]) {
      const d = db(); let written = 0; const { inbox } = inboxFor(d, { onWrite: () => { written += 1; } }); await registered(inbox);
      const { t } = transport(d, inbox);
      const r = await t.send(SEAT, text, { actorSession });
      expect(r.path).toBeUndefined();
      expect(written).toBe(0);
    }
  });

  it("nothing written falls through to tmux in the same send", async () => {
    const d = db(); const { inbox } = inboxFor(d, { write: "none" }); await registered(inbox);
    const { t } = transport(d, inbox);
    const r = await t.send(SEAT, "hello", { actorSession: SENDER });
    expect(r.path).toBeUndefined();
  });
});

describe("send route: a native send keeps its one row", () => {
  it("the route does not record a second outbox row for a native send (the native row was claimed before the write)", async () => {
    const d = db(); const { inbox } = inboxFor(d); await registered(inbox);
    const exec = (): Promise<string> => Promise.resolve("");
    const t = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(d), seatInventoryFacts: testSeatInventoryFacts(d),  seatWriter: new SqliteSeatWriter(d, new SessionRegistry(new SqliteSessionRecords(d))), outboxPorts: testOutboxPorts(d), host: fixedHostEnvironment(),  rigRepo: new RigRepository(new SqliteRigRepositoryRecords(d)), sessionRecords: new SqliteSessionRecords(d), tmuxAdapter: new TmuxAdapter(exec), nativeInbox: inbox });
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "sessionTransport", t); setContextValue(c, "outboxHandler", new OutboxHandler(d)); await next(); });
    app.route("/api/transport", transportRoutes());
    const res = await app.request("/api/transport/send", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": SENDER },
      body: JSON.stringify({ session: SEAT, text: "hello" }) });
    const body = (await res.json()) as { path?: string; outboxIds?: string[] };
    expect(body.path).toBe("native"); // positive control: the native branch was taken
    const rows = d.prepare("SELECT outbox_id AS id, delivery_path AS path FROM outbox_entries").all();
    expect(rows).toEqual([{ id: must(body.outboxIds)[0], path: "native" }]);
  });
});

describe("wake drain: a native wake is left to the ack or the sweeper", () => {
  it("n6u6: native-written wake to a replaced target records unconfirmed on its transitions without a resend", async () => {
    const d = db();
    const bus = new EventBus(new SqliteRigEventLog(d));
    const events: { type: string; qitemId?: string }[] = [];
    bus.subscribe((event) => { if (event.type === "queue.updated") events.push(event); });
    const repo = composeQueueRepository(d, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const item = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "wake" });
    events.length = 0;
    let writes = 0; const notices: string[] = [];
    const onSettled = createNativeSettlementHandler({
      recordNudgeAttempt: (id, result) => { repo.recordNudgeAttempt(id, result); },
      recordNativeTargetReplaced: (id) => { repo.recordNativeTargetReplaced(id); },
      sendNotice: (_to, text) => { notices.push(text); return Promise.resolve(undefined); },
      isAgentSeat: (sender) => sender === SENDER,
    });
    const { inbox, outbox } = inboxFor(d, { onWrite: () => { writes += 1; }, onSettled, deadlineMs: 0 });
    await registered(inbox);
    const eligible = await inbox.eligibility(SEAT);
    if (!eligible.ok) throw new Error(eligible.reason);
    const result = await inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "wake", endpoint: eligible.endpoint, auditPointer: item.qitemId });
    expect(result.kind).toBe("written");
    expect(writes).toBe(1);
    const id = must(result.outboxIds[0]);
    const nonce = outbox.getById(id)?.nativeNonce;
    if (!nonce) throw new Error("native write had no nonce");
    d.prepare("UPDATE outbox_entries SET target_node_id = 'removed-node' WHERE outbox_id = ?").run(id);
    const swept = inbox.sweep();
    expect(swept.fallbacks).toEqual([]);
    expect(swept.settled).toEqual([expect.objectContaining({ outboxId: id, evidence: "target_replaced" })]);
    expect(inbox.sweep().fallbacks).toEqual([]);
    expect(writes).toBe(1);
    expect(repo.listTransitions(item.qitemId).map((t) => t.transitionNote)).toContain("delivery unconfirmed: target replaced after a native write");
    expect(outbox.getById(id)).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "native", ackEvidence: "target_replaced", deliveredAt: null });
    expect(inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [], block: true });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("A later native take is blocked as a duplicate");
    expect(notices[0]).not.toContain("It may still arrive");
    expect(repo.getById(item.qitemId)?.lastNudgeWireResult).toBe("indeterminate:native_target_replaced");
    expect(classifyWakeResult(repo.getById(item.qitemId)?.lastNudgeWireResult ?? null)).toBe("unconfirmed");
    repo.recordNativeTargetReplaced(item.qitemId);
    expect(repo.listTransitions(item.qitemId).filter((t) => t.transitionNote === "delivery unconfirmed: target replaced after a native write")).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "queue.updated", qitemId: item.qitemId, fromState: item.state, toState: item.state, actorSession: "queue@system" });
  });

  it.each(["guard_target_changed", "target_replaced"])("n6u6: %s after a live fallback check settles unconfirmed without a resend", async (reason) => {
    const d = db();
    const repo = composeQueueRepository(d, new EventBus(new SqliteRigEventLog(d)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const item = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "wake" });
    let writes = 0; let attempts = 0;
    const { inbox, outbox } = inboxFor(d, { onWrite: () => { writes += 1; } });
    await registered(inbox);
    const eligible = await inbox.eligibility(SEAT);
    if (!eligible.ok) throw new Error(eligible.reason);
    const result = await inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "wake", endpoint: eligible.endpoint, auditPointer: item.qitemId });
    const id = must(result.outboxIds[0]);
    expect(outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed", detail: "boundary_without_ack" })).toBe(true);
    const deps = { recordNudgeAttempt: (qid: typeof item.qitemId, value: string) => { repo.recordNudgeAttempt(qid, value); }, recordNativeTargetReplaced: (qid: typeof item.qitemId) => { repo.recordNativeTargetReplaced(qid); }, sendNotice: () => Promise.resolve(undefined), isAgentSeat: () => false };
    await failOverToTmux(deps, {
      reportHandlerError: (_id, error) => { throw error; },
      seatDirectory: { fate: () => ({ kind: "live", nodeId: mintNodeId("node-a"), occupantGeneration: null }) },
      send: () => { attempts += 1; return Promise.resolve({ ok: false, reason }); },
      labelFor: () => ({ path: "none", evidence: "target_replaced" }),
      settleFallback: (outboxId, state, label) => outbox.settleFallback(outboxId, state, label),
      getById: (outboxId) => outbox.getById(outboxId),
    }, [{ outboxId: id, outboxIds: [id], sessionName: SEAT, senderSession: SENDER, body: "wake", auditPointer: item.qitemId, wake: true }]);
    expect([writes, attempts]).toEqual([1, 1]);
    expect(outbox.getById(id)).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "native", ackEvidence: "target_replaced", deliveredAt: null });
    expect(repo.listTransitions(item.qitemId).filter((t) => t.transitionNote === "delivery unconfirmed: target replaced after a native write")).toHaveLength(1);
    expect(classifyWakeResult(repo.getById(item.qitemId)?.lastNudgeWireResult ?? null)).toBe("unconfirmed");
  });

  it("n6u6: target replaced between sweep and fallback records unconfirmed without fallback input", async () => {
    const d = db();
    const repo = composeQueueRepository(d, new EventBus(new SqliteRigEventLog(d)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const item = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "wake" });
    let writes = 0; let fallbackSends = 0;
    const { inbox, outbox } = inboxFor(d, { onWrite: () => { writes += 1; } });
    await registered(inbox);
    const eligible = await inbox.eligibility(SEAT);
    if (!eligible.ok) throw new Error(eligible.reason);
    const result = await inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "queue@system", text: "wake", endpoint: eligible.endpoint, auditPointer: item.qitemId });
    const id = must(result.outboxIds[0]);
    const nonce = outbox.getById(id)?.nativeNonce;
    if (!nonce) throw new Error("native write had no nonce");
    expect(writes).toBe(1);
    expect(outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed", detail: "boundary_without_ack" })).toBe(true);
    const deps = { recordNudgeAttempt: (qid: typeof item.qitemId, value: string) => { repo.recordNudgeAttempt(qid, value); }, recordNativeTargetReplaced: (qid: typeof item.qitemId) => { repo.recordNativeTargetReplaced(qid); }, sendNotice: () => Promise.resolve(undefined), isAgentSeat: () => false };
    await failOverToTmux(deps, {
      reportHandlerError: (_id, error) => { throw error; },
      seatDirectory: { fate: () => ({ kind: "removed", reason: "target replaced" }) },
      send: () => { fallbackSends += 1; return Promise.resolve({ ok: true }); },
      labelFor: () => ({ path: "tmux", evidence: "render_verified" }),
      settleFallback: (outboxId, state, label) => outbox.settleFallback(outboxId, state, label),
      getById: (outboxId) => outbox.getById(outboxId),
    }, [{ outboxId: id, outboxIds: [id], sessionName: SEAT, senderSession: "queue@system", body: "wake", auditPointer: item.qitemId, wake: true }]);
    expect(fallbackSends).toBe(0);
    expect(writes).toBe(1);
    expect(outbox.getById(id)).toMatchObject({ deliveryState: "indeterminate", deliveredAt: null });
    expect(inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [], block: true });
    expect(repo.getById(item.qitemId)?.lastNudgeWireResult).toBe("indeterminate:native_target_replaced");
    expect(classifyWakeResult(repo.getById(item.qitemId)?.lastNudgeWireResult ?? null)).toBe("unconfirmed");
    expect(repo.listTransitions(item.qitemId).map((t) => t.transitionNote)).toContain("delivery unconfirmed: target replaced after a native write");
  });

  it("native-pending rows stay sending, native / native_written; the nudge result says so", async () => {
    const d = db(); const outbox = new OutboxHandler(d);
    const repo = composeQueueRepository(d, new EventBus(new SqliteRigEventLog(d)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    repo.attachOutbox(outbox, testOutboxPorts(d).seatDirectory);
    const source = await repo.create({ nudge: false, sourceSession: "planner@rig1", destinationSession: "driver@rig1", body: "x" });
    const { created } = await repo.handoff({ qitemId: source.qitemId, fromSession: "driver@rig1", toSession: SEAT, body: "y" });
    const intent = must(outbox.listForSender("driver@rig1").find((e) => e.outboxId.startsWith(WAKE_INTENT_PREFIX)));
    const native: QueueNudgeTransport = {
      send(_s, _t, opts) {
for (const id of opts?.committedOutboxIds ?? []) { outbox.claimNative(id, "f".repeat(24), new Date().toISOString(), null, must(must(opts).deliveryCustody)); outbox.completeNativeWrite(id); }
        return Promise.resolve({ ok: true, verified: false, path: "native", outcome: "rendered-unconfirmed" });
      },
    };
    repo.attachTransport(native);
    await repo.drainPendingWakeIntents();
    expect(outbox.getById(intent.outboxId)).toMatchObject({ deliveryState: "sending", deliveryPath: "native", ackEvidence: "native_written" });
    expect(repo.getById(created.qitemId)?.lastNudgeResult).toBe("native-ack-pending");
  });
});

describe("OS adapters", () => {
  function scratchSocket(onData: (s: string) => void): Promise<{ path: string; server: Server }> {
    const dir = mkdtempSync(join(tmpdir(), "nc3-sock-"));
    const path = join(dir, "inbox.sock");
    const server = createServer((c) => { let buf = ""; c.on("data", (b) => { buf += b.toString(); }); c.on("end", () => { onData(buf); }); });
    cleanups.push(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
    return new Promise((r) => server.listen(path, () => { r({ path, server }); }));
  }

  it("writeSocketLines writes one JSON object per line to a real socket and reports all", async () => {
    let got = "";
    const done: Promise<void> = new Promise((r) => { void scratchSocket((s) => { got = s; r(); }).then(async ({ path }) => {
      expect(await writeSocketLines(path, [{ type: "user", message: { role: "user", content: "hi\n\n[openrig-msg x:0123456789abcdef01234567]" } }])).toBe("all");
    }); });
    await done;
    expect(got.endsWith("\n")).toBe(true);
    expect(JSON.parse(got.trim())).toEqual({ type: "user", message: { role: "user", content: "hi\n\n[openrig-msg x:0123456789abcdef01234567]" } });
  });

  // The three timing rows below fake only setTimeout and clearTimeout (the writer's own timers) and leave the socket I/O
  // real, so they assert on the timer values themselves and not on elapsed wall-clock time, which a loaded host stretches.
  // `spin` is a real-time pause: the global setTimeout is faked in these rows, node:timers/promises' is not (measured under this
  // fake, workspaces-ktm review 1), so it waits on real time without a clock loop.
  const spin = (ms: number): Promise<void> => realSleep(ms);
  const fakeWriterTimers = () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(() => vi.useRealTimers());
  };

  it("ncomms-3c: a receiver that accepts but never reads or closes (a hung claude) does not hold the write: all, before any timer fires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc3-hung-"));
    const path = join(dir, "inbox.sock");
    const held: import("node:net").Socket[] = [];
    const server = createServer((c) => { c.pause(); held.push(c); }); // never reads, never closes
    cleanups.push(() => { for (const c of held) c.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); });
    await new Promise<void>((r) => server.listen(path, () => { r(); }));
    fakeWriterTimers(); // the clock never advances: an answer here did not wait for the write timeout
    // workspaces-ktm (verify-qa2): a bounded wait for the answer, which gives up with its evidence instead of a race whose
    // sentinel only fails the assertion below
    let result: string | undefined;
    let failure: unknown;
    void writeSocketLines(path, [{ type: "user", message: { role: "user", content: "hi" } }]).then((r) => { result = r; }, (e: unknown) => { failure = e; });
    const answered = waitBound(5_000);
    while (result === undefined && failure === undefined) {
      if (answered.expired()) throw waitTimedOut("writeSocketLines never answered a peer that accepts but never reads (the faked clock never advanced: the answer must not wait for the write timeout)", answered);
      await spin(20);
    }
    if (failure !== undefined) throw failure instanceof Error ? failure : new Error("writeSocketLines rejected", { cause: failure });
    expect(result).toBe("all");
  }, 5_000 * MAX_LOAD_SCALE + 10_000);

  // OF-181 N1: a hung receiver whose socket buffer the message fills never flushes: the answer is `partial` at the
  // default timeout, which is under the CLI's 5 s request timeout (packages/cli/src/client.ts, default 5_000).
  it("OF-181 N1: a hung receiver and a message too big for the socket buffer → still pending at 2999 ms, partial at the 3000 ms default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc3-big-"));
    const path = join(dir, "inbox.sock");
    const held: import("node:net").Socket[] = [];
    const server = createServer((c) => { c.pause(); held.push(c); });
    cleanups.push(() => { for (const c of held) c.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); });
    await new Promise<void>((r) => server.listen(path, () => { r(); }));
    fakeWriterTimers();
    let answer: string | null = null;
    const pending = writeSocketLines(path, [{ type: "user", message: { role: "user", content: "x".repeat(32 * 1024 * 1024) } }]).then((r) => { answer = r; return r; });
    const accepted = waitBound(5_000);
    while (held.length === 0) {   // the server has accepted
      if (accepted.expired()) throw waitTimedOut("the server never accepted the writer's connection", accepted);
      await spin(5);
    }
    await spin(300); // and the client has connected and filled the socket buffer
    vi.advanceTimersByTime(2_999);
    await spin(100);
    expect(answer).toBeNull();
    vi.advanceTimersByTime(1);
    expect(await pending).toBe("partial"); // "none" here would mean the client had not connected yet: a failure, not a pass
  }, 15_000 * MAX_LOAD_SCALE);

  // OF-181 N3: after the half-close the writer drops the socket on a timer, so a peer that never closes does not
  // leave one open descriptor per send.
  it("OF-181 N3: a peer that reads everything but never closes finds the writer's end open at 1999 ms and gone at 2000 ms", async () => {
    // The server cannot see a destroyed client directly (it holds its half open), so it writes probes to it: a write to
    // a client that is gone fails (EPIPE or a reset); to one still open it does not.
    const dir = mkdtempSync(join(tmpdir(), "nc3-grace-"));
    const path = join(dir, "inbox.sock");
    let got = "";
    const writeState = { failed: false };
    const hasFailed = (): boolean => writeState.failed;
    let peer: import("node:net").Socket | null = null;
    const server = createServer({ allowHalfOpen: true }, (c) => {
      peer = c;
      c.on("data", (b) => { got += b.toString(); });
      c.on("error", () => { writeState.failed = true; });
    });
    cleanups.push(() => { peer?.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); });
    await new Promise<void>((r) => server.listen(path, () => { r(); }));
    fakeWriterTimers();
    expect(await writeSocketLines(path, [{ type: "user", message: { role: "user", content: "hi" } }])).toBe("all");
    const write = () => { must(peer).write("probe\n", (err) => { if (err) writeState.failed = true; }); };
    // An observation window (workspaces-ktm): 400 ms of writes inside the grace must all succeed; the window is the behaviour.
    const probeFor = async (ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !hasFailed()) { write(); await spin(20); }
    };
    vi.advanceTimersByTime(1_999);
    await probeFor(400);
    expect(writeState.failed).toBe(false); // the writer's end is still open inside the grace
    vi.advanceTimersByTime(1);
    const closed = waitBound(5_000);
    while (!hasFailed()) {   // and gone once it has passed
      if (closed.expired()) throw waitTimedOut("the writer's end stayed open after the grace passed", closed);
      write();
      await spin(20);
    }
    expect(JSON.parse(got.trim())).toEqual({ type: "user", message: { role: "user", content: "hi" } }); // the flushed bytes arrived
  }, 15_000 * MAX_LOAD_SCALE);

  it("writeSocketLines reports none when no socket answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc3-nosock-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
    expect(await writeSocketLines(join(dir, "absent.sock"), [{ a: 1 }])).toBe("none");
  });

  it("fileIncludes finds a needle across a chunk edge and says false for an unreadable file", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc3-file-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
    const p = join(dir, "t.jsonl");
    writeFileSync(p, "x".repeat(10) + "NEEDLE" + "y".repeat(10));
    for (let chunk = 3; chunk <= 30; chunk++) expect(fileIncludes(p, "NEEDLE", chunk)).toBe(true);
    expect(fileIncludes(p, "ABSENT", 4)).toBe(false);
    expect(fileIncludes(join(dir, "missing"), "NEEDLE")).toBe(false);
  });
});

// l9c4 F2: a repeat after a completed native write is refused as unconfirmed, with no second write or typing.
describe("review F2 through SessionTransport: a repeated delivery id while pending", () => {
  it("the second send reports the unknown outcome, writes nothing, types nothing", async () => {
    const d = db();
    let writes = 0;
    const { inbox } = inboxFor(d, { onWrite: () => { writes++; } });
    await registered(inbox);
    const commands: string[] = [];
    const tmux = new TmuxAdapter((cmd: string) => { commands.push(cmd); return Promise.resolve(""); });
    const t = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(d), seatInventoryFacts: testSeatInventoryFacts(d),  seatWriter: new SqliteSeatWriter(d, new SessionRegistry(new SqliteSessionRecords(d))), outboxPorts: testOutboxPorts(d), host: fixedHostEnvironment(),  rigRepo: new RigRepository(new SqliteRigRepositoryRecords(d)), sessionRecords: new SqliteSessionRecords(d), tmuxAdapter: tmux, nativeInbox: inbox });
    const first = await t.send(SEAT, "wake", { actorSession: "watchdog@system", deliveryId: "guard-watchdog-occ1", daemonIdAuthority: daemonOutboxIdAuthority("guard-watchdog-occ1") });
    const second = await t.send(SEAT, "wake", { actorSession: "watchdog@system", deliveryId: "guard-watchdog-occ1", daemonIdAuthority: daemonOutboxIdAuthority("guard-watchdog-occ1") });
    expect(first).toMatchObject({ ok: true, path: "native", outboxIds: ["guard-watchdog-occ1"] });
    expect(second).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
    expect(writes).toBe(1);
    expect(commands.filter((c) => /send-keys|paste-buffer|load-buffer|set-buffer/.test(c))).toEqual([]);
  });
});

describe("settlement: the queue write-back and the sender notice (review F3, R3)", () => {
  const row = (over: Partial<OutboxEntry>): OutboxEntry => ({ outboxId: "o1", senderSession: SENDER, destinationSession: SEAT, body: "b", tags: null,
    urgency: "routine", tsDispatched: "t", deliveryState: "sending", deliveredAt: null, deliveredAtText: null, auditPointer: null, targetNode: targetNode.unrecorded("settlement fixture: no admission target"), previousOccupant: null, nativeWrittenAt: parseInstant("2026-10-30T12:00:00.000Z"), nativeWrittenAtText: "2026-10-30T12:00:00.000Z", ...over });
  function deps() {
    const recorded: [string, string][] = []; const notices: [string, string][] = []; const failures: unknown[] = [];
    return { recorded, notices, failures, d: { recordNudgeAttempt: (q: string, r: string, failure?: unknown) => { recorded.push([q, r]); failures.push(failure); }, recordNativeTargetReplaced: () => { return; }, sendNotice: (to: string, text: string) => { notices.push([to, text]); return Promise.resolve(); },
      isAgentSeat: (s: string) => s === SENDER } };
  }

  it("delivered: the qitem records verified; no notice", () => {
    const x = deps();
    createNativeSettlementHandler(x.d)(row({ auditPointer: "qitem-1" }), { kind: "delivered", evidence: "native_hook_delivered", detail: null });
    expect([x.recorded, x.notices]).toEqual([[["qitem-1", "verified"]], []]);
  });

  it("unconfirmed: the qitem records an indeterminate: result the ladder escalates, and an agent sender is told", () => {
    const x = deps();
    createNativeSettlementHandler(x.d)(row({ auditPointer: "qitem-1" }), { kind: "unconfirmed", evidence: "native_unconfirmed", detail: "no_boundary_by_hard_deadline" });
    expect(x.recorded).toEqual([["qitem-1", "indeterminate:native_unconfirmed:no_boundary_by_hard_deadline"]]);
    expect(x.notices).toHaveLength(1);
    expect(must(x.notices[0])[0]).toBe(SENDER);
    expect(must(x.notices[0])[1]).toMatch(/UNCONFIRMED \(no_boundary_by_hard_deadline\).*not re-sent.*It may still arrive\. Before resending, check the seat \('rig capture dev-impl@rig1'\), so it is not sent twice\./);
    expect(must(x.notices[0])[1]).not.toMatch(/send it again/);
  });

  it("the notice is stripped like any system text (OF-169): a control character in a reason never reaches the pane", () => {
    const x = deps();
    createNativeSettlementHandler(x.d)(row({}), { kind: "unconfirmed", evidence: "native_unconfirmed", detail: "bad\u001b[201~reason\u0007" });
    expect(must(x.notices[0])[1]).toContain("bad[201~reason");
    const controlRe = new RegExp(`[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`);
    expect(must(x.notices[0])[1]).not.toMatch(controlRe);
  });

  it("unconfirmed from the daemon's own identity: recorded on the qitem, no pane notice", () => {
    const x = deps();
    createNativeSettlementHandler(x.d)(row({ senderSession: "queue@system", auditPointer: "qitem-1" }), { kind: "unconfirmed", evidence: "native_unconfirmed", detail: "write_partial" });
    expect([x.recorded.length, x.notices.length]).toEqual([1, 0]);
  });

  it("a failed fallback: the qitem records failed:, the sender is told it was NOT delivered; a held fallback names its held row", async () => {
    const x = deps();
    const failed = nativeFallbackOutcome({ ok: false, reason: "target_needs_input" }, { path: "tmux", evidence: "send_failed", detail: "target_needs_input" });
    await recordNativeFallback(x.d, row({ auditPointer: "qitem-2" }), { ok: false, reason: "target_needs_input" }, failed);
    expect(failed.state).toBe("failed");
    expect(x.recorded).toEqual([["qitem-2", "failed:target_needs_input"]]);
    // workspaces-tb12y: the failure carries the transport's typed reason, which its stored class is decided by.
    expect(x.failures).toEqual([{ transportReason: "target_needs_input" }]);
    expect(must(x.notices[0])[1]).toMatch(/was not confirmed delivered.*target_needs_input/);
    expect(must(x.notices[0])[1]).toMatch(/It may still arrive\. Before resending, check the seat \('rig capture dev-impl@rig1'\)/);
    const held = nativeFallbackOutcome({ ok: true, outcome: "retained", outboxIds: ["guard-send-x"] }, { path: "tmux", evidence: "retained" });
    expect([held.state, held.label.detail, held.nudgeResult, held.undelivered]).toEqual(["failed", "fallback held by the typing guard as guard-send-x", "retained:typing_guard", false]);
  });
});

// Review M21: the relay process itself prints `decision: block` when the daemon answers block, and nothing otherwise.
describe("relay process: the block answer reaches Claude's stdout", () => {
  const RELAY = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs", import.meta.url));
  async function runRelay(reply: unknown, seat: Record<string, string> = { OPENRIG_NODE_ID: "n1" }): Promise<{ stdout: string; acks: unknown[] }> {
    const acks: unknown[] = [];
    const server = createHttpServer((req, res) => {
      let body = ""; req.on("data", (c: Buffer | string) => { body += typeof c === "string" ? c : c.toString("utf8"); });
      req.on("end", () => {
        if (req.url === "/api/activity/native-ack") acks.push(JSON.parse(body));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(req.url === "/api/activity/native-ack" ? reply : { ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
    const port = (server.address() as { port: number }).port;
    const home = mkdtempSync(join(tmpdir(), "nc3-relay-"));
    cleanups.push(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
    const child = spawn(process.execPath, [RELAY], { env: { PATH: process.env["PATH"] ?? "", HOME: home, OPENRIG_HOME: home, OPENRIG_URL: `http://127.0.0.1:${String(port)}`,
      OPENRIG_ACTIVITY_HOOK_TOKEN: "tok", OPENRIG_RUNTIME: "claude-code", ...seat }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; child.stdout.on("data", (c: Buffer | string) => { stdout += typeof c === "string" ? c : c.toString("utf8"); });
    child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt_id: "p-9", prompt: "hi\n\n[openrig-msg outbox-1:0123456789abcdef01234567]" }));
    await new Promise((r) => child.on("close", r));
    return { stdout, acks };
  }

  it("on a seat with no gate, block: true → one JSON object with decision block on stdout; the ack carried the marker and the prompt id", async () => {
    const r = await runRelay({ ok: true, acked: [], block: true });
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ decision: "block" });
    // OF-180 N6: a person who pasted the marker sees how to send the text anyway
    expect((JSON.parse(r.stdout.trim()) as { reason?: string }).reason).toContain("If you pasted it on purpose, delete the [openrig-msg ...] line and send it again.");
    expect(r.acks).toEqual([expect.objectContaining({ promptId: "p-9", markers: [{ id: "outbox-1", nonce: "0123456789abcdef01234567" }] })]);
  });

  it("a copy the seat's gate recorded is never blocked by the ack: the daemon may have read the record first, and the agent must have it", async () => {
    const r = await runRelay({ ok: true, acked: [], block: true }, { OPENRIG_SESSION_NAME: SEAT });
    expect(r.stdout).toBe("");
    expect(r.acks).toHaveLength(1);
  });

  it("control: block: false → nothing on stdout", async () => {
    const r = await runRelay({ ok: true, acked: ["outbox-1"], block: false });
    expect(r.stdout).toBe("");
  });
});

describe("ncomms-3b: fallback outcomes that may have landed, and the gaps the re-check named", () => {
  const row = (over: Partial<OutboxEntry>): OutboxEntry => ({ outboxId: "o1", senderSession: SENDER, destinationSession: SEAT, body: "b", tags: null,
    urgency: "routine", tsDispatched: "t", deliveryState: "sending", deliveredAt: null, deliveredAtText: null, auditPointer: null, targetNode: targetNode.unrecorded("settlement fixture: no admission target"), previousOccupant: null, nativeWrittenAt: parseInstant("2026-10-30T12:00:00.000Z"), nativeWrittenAtText: "2026-10-30T12:00:00.000Z", ...over });
  function deps() {
    const recorded: [string, string][] = []; const notices: [string, string][] = [];
    return { recorded, notices, d: { recordNudgeAttempt: (q: string, r: string) => { recorded.push([q, r]); }, recordNativeTargetReplaced: () => { return; }, sendNotice: (to: string, text: string) => { notices.push([to, text]); return Promise.resolve(); },
      isAgentSeat: (s: string) => s === SENDER } };
  }

  it("G1's twin: a fallback that TIMED OUT settles indeterminate / send_timeout (it may have landed), the qitem records indeterminate:, the sender is told UNCONFIRMED", async () => {
    const x = deps();
    const o = nativeFallbackOutcome({ ok: false, reason: "delivery_outcome_unknown" }, { path: "tmux", evidence: "send_failed" });
    expect([o.state, o.label.evidence, o.nudgeResult, o.undelivered, o.unconfirmed]).toEqual(["indeterminate", "send_timeout", "indeterminate:delivery_outcome_unknown", false, true]);
    await recordNativeFallback(x.d, row({ auditPointer: "qitem-3" }), { ok: false, reason: "delivery_outcome_unknown" }, o);
    expect(x.recorded).toEqual([["qitem-3", "indeterminate:delivery_outcome_unknown"]]);
    expect(must(x.notices[0])[1]).toMatch(/UNCONFIRMED: the tmux fallback timed out/);
  });

  it("D16: a fallback the typing guard HELD sends no notice and is not counted undelivered", async () => {
    const x = deps();
    const held = nativeFallbackOutcome({ ok: true, outcome: "retained", outboxIds: ["guard-send-x"] }, { path: "tmux", evidence: "retained" });
    await recordNativeFallback(x.d, row({ auditPointer: "qitem-4" }), { ok: true }, held);
    expect([x.recorded, x.notices]).toEqual([[["qitem-4", "retained:typing_guard"]], []]);
  });

  it("D18: a claimed row presents native-ack-pending as claimed; unclaimed it stays native-ack-pending", () => {
    expect(presentedNudgeResult("native-ack-pending", "2026-10-30T12:00:00.000Z")).toBe("claimed");
    expect(presentedNudgeResult("native-ack-pending", null)).toBe("native-ack-pending");
  });
});

describe("ncomms-3b G1: a late native copy after a tmux fallback that may have landed is blocked", () => {
  async function failedOver() {
    const d = db();
    const { inbox, outbox } = inboxFor(d);
    await registered(inbox);
    const e = await inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    const sent = await inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hi", endpoint: e.endpoint });
    const id = must(sent.outboxIds[0]);
    const nonce = (d.prepare("SELECT native_nonce AS n FROM outbox_entries WHERE outbox_id = ?").get(id) as { n: string }).n;
    outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed" });
    return { inbox, outbox, id, nonce };
  }

  it.each([
    ["pasted, render unconfirmed", "indeterminate", { path: "tmux", evidence: "render_unconfirmed" }],
    ["timed out", "indeterminate", { path: "tmux", evidence: "send_timeout" }],
    ["delivered (control: blocked before too)", "delivered", { path: "tmux", evidence: "render_verified" }],
  ] as const)("fallback %s → the late native copy is blocked", async (_label, state, label) => {
    const { inbox, outbox, id, nonce } = await failedOver();
    outbox.settleFallback(id, state, label);
    expect(inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [], block: true });
  });

  it("control: a fallback that FAILED outright (nothing landed) → the late native copy is the delivery", async () => {
    const { inbox, outbox, id, nonce } = await failedOver();
    outbox.settleFallback(id, "failed", { path: "tmux", evidence: "send_failed", detail: "target_needs_input" });
    expect(inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [id], block: false });
  });
});

describe("ncomms-3c: the executable of a running process, from its pid", () => {
  it("parses lsof's txt entry (macOS, measured shape) and refuses a bare name", () => {
    expect(parseLsofTxtPath("p14524\nftxt\nn/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe\n"))
      .toBe("/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe");
    expect(parseLsofTxtPath("p1\nftxt\nnclaude\n")).toBeNull();
    expect(parseLsofTxtPath("")).toBeNull();
  });

  it("positive control: resolves this test process's own executable to an existing file", async () => {
    const p = await resolveClaudeExecPath(process.pid);
    expect(p).not.toBeNull();
    expect(statSync(must(p)).isFile()).toBe(true);
  });

  it("Linux: a /proc exe target marked (deleted) (the binary was replaced since start) is no path", () => {
    expect(linuxExecFromProcLink("/home/u/.local/share/claude/versions/2.1.314")).toBe("/home/u/.local/share/claude/versions/2.1.314");
    expect(linuxExecFromProcLink("/home/u/.local/share/claude/versions/2.1.311 (deleted)")).toBeNull();
  });

  it("a candidate path counts only if it is a file now: the replaced-binary shape /claude (measured on macOS) is refused", () => {
    expect(execPathIfFile("/claude")).toBeNull();
    expect(execPathIfFile(null)).toBeNull();
    expect(execPathIfFile(process.execPath)).toBe(process.execPath); // positive control
  });

  it("a pid that does not exist resolves to null", async () => {
    expect(await resolveClaudeExecPath(2 ** 22 + 12345)).toBeNull();
  });
});

// OF-180 N7: the sweeper's tmux resend (the function startup wires), driven with a fake send.
describe("OF-180 N7: failOverToTmux sends a wake group once and settles every row of it", () => {
  const entry = (id: string, auditPointer: string): OutboxEntry => ({ outboxId: id, senderSession: "queue@system", destinationSession: SEAT, body: id.slice(-1), tags: null,
    urgency: "routine", tsDispatched: "t", deliveryState: "failed", deliveredAt: null, deliveredAtText: null, auditPointer, targetNode: targetNode.noLocalNode(), previousOccupant: null, nativeWrittenAt: parseInstant("2026-10-30T12:00:00.000Z"), nativeWrittenAtText: "2026-10-30T12:00:00.000Z" });
  function io(sendResult: { ok: boolean; verified?: boolean; reason?: string }) {
    const sent: { body: string; ids: string[] }[] = []; const settled: [string, string][] = []; const recorded: [string, string][] = [];
    const rows = new Map([["wake-intent-a", entry("wake-intent-a", "qitem-a")], ["wake-intent-b", entry("wake-intent-b", "qitem-b")]]);
    return { sent, settled, recorded,
      deps: { recordNudgeAttempt: (q: string, r: string) => { recorded.push([q, r]); }, recordNativeTargetReplaced: () => { return; }, sendNotice: () => Promise.resolve(undefined), isAgentSeat: () => false },
      io: { reportHandlerError: (id: string, error: unknown) => { console.warn(`[native-inbox] settlement handler failed for ${id}`, error); }, seatDirectory: { fate: () => ({ kind: "live" as const, occupantGeneration: null }) }, send: (f: { body: string; outboxIds: string[] }) => { sent.push({ body: f.body, ids: f.outboxIds }); return Promise.resolve(sendResult); },
        labelFor: () => ({ path: "tmux" as const, evidence: "render_verified" as const }),
        settleFallback: (id: string, state: string) => { settled.push([id, state]); return true; },
        getById: (id: string) => rows.get(id) } };
  }
  it.each(["removed", "guard_target_changed"])("continues after one settlement handler throws on %s", async (reason) => {
    const x = io({ ok: false, reason });
    const d = db();
    const repo = composeQueueRepository(d, new EventBus(new SqliteRigEventLog(d)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const first = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "first" });
    const second = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "second" });
    const deps = { ...x.deps, recordNativeTargetReplaced: (id: string) => {
      const item = id === first.qitemId ? first : second;
      repo.recordNativeTargetReplaced(item.qitemId);
      if (id === first.qitemId) throw new Error("notice failed after recording");
    } };
    const seatDirectory = reason === "removed" ? { fate: () => ({ kind: "removed" as const, reason }) } : x.io.seatDirectory;
    const getById = (id: string) => {
      const row = x.io.getById(id);
      return row ? { ...row, auditPointer: id === "wake-intent-a" ? first.qitemId : second.qitemId } : undefined;
    };
    await expect(failOverToTmux(deps, { ...x.io, seatDirectory, getById }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a", "wake-intent-b"], sessionName: SEAT, senderSession: "queue@system", body: "a\nb", auditPointer: first.qitemId, wake: true }])).resolves.toBeUndefined();
    expect(x.settled).toEqual([["wake-intent-a", "indeterminate"], ["wake-intent-b", "indeterminate"]]);
    for (const item of [first, second]) {
      expect(repo.listTransitions(item.qitemId).filter((t) => t.transitionNote === "delivery unconfirmed: target replaced after a native write")).toHaveLength(1);
      expect(repo.getById(item.qitemId)?.lastNudgeWireResult).toBe("indeterminate:native_target_replaced");
    }
  });
  it.each(["removed", "guard_target_changed"])("logs a handler failure before the note and continues on %s", async (reason) => {
    const x = io({ ok: false, reason });
    const d = db();
    const outbox = new OutboxHandler(d);
    const repo = composeQueueRepository(d, new EventBus(new SqliteRigEventLog(d)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const first = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "first" });
    const second = await repo.create({ nudge: false, sourceSession: SENDER, destinationSession: SEAT, body: "second" });
    const deps = { ...x.deps, recordNativeTargetReplaced: (id: string) => {
      if (id === first.qitemId) throw new Error("recording unavailable");
      repo.recordNativeTargetReplaced(second.qitemId);
    } };
    for (const [id, item] of [["wake-intent-a", first], ["wake-intent-b", second]] as const) {
      outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "queue@system", destinationSession: SEAT, body: id, auditPointer: item.qitemId }, targetNode.noLocalNode());
      expect(outbox.claimNative(id, "e".repeat(24), "2000-01-01T00:00:00.000Z", null, must(outbox.claimDelivery([id], "wake")))).toBe(true);
      expect(outbox.completeNativeWrite(id)).toBe(true);
      expect(outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed", detail: "boundary_without_ack" })).toBe(true);
    }
    const seatDirectory = reason === "removed" ? { fate: () => ({ kind: "removed" as const, reason }) } : x.io.seatDirectory;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
    try {
      await expect(failOverToTmux(deps, { ...x.io, seatDirectory, getById: (id) => outbox.getById(id), settleFallback: (id, state, label) => outbox.settleFallback(id, state, label) }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a", "wake-intent-b"], sessionName: SEAT, senderSession: "queue@system", body: "a\nb", auditPointer: first.qitemId, wake: true }])).resolves.toBeUndefined();
      for (const id of ["wake-intent-a", "wake-intent-b"]) {
        expect(outbox.getById(id)).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "native", ackEvidence: "target_replaced" });
      }
      expect(repo.listTransitions(first.qitemId).filter((t) => t.transitionNote === "delivery unconfirmed: target replaced after a native write")).toHaveLength(0);
      expect(repo.listTransitions(second.qitemId).filter((t) => t.transitionNote === "delivery unconfirmed: target replaced after a native write")).toHaveLength(1);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.join(" ")).toContain("wake-intent-a");
    } finally { warn.mockRestore(); }
  });
  it("one send for the group, every row settled on its result and reported to its own qitem", async () => {
    const x = io({ ok: true, verified: true });
    await failOverToTmux(x.deps, x.io, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a", "wake-intent-b"], sessionName: SEAT, senderSession: "queue@system", body: "a\nb", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([{ body: "a\nb", ids: ["wake-intent-a", "wake-intent-b"] }]);
    expect(x.settled).toEqual([["wake-intent-a", "delivered"], ["wake-intent-b", "delivered"]]);
    expect(x.recorded).toEqual([["qitem-a", "verified"], ["qitem-b", "verified"]]);
  });
  it.each(["ambiguous", "wrong-node", "unreadable"])("rearms a recorded-node row when its target is %s", async (kind) => {
    const x = io({ ok: true, verified: true });
    const row = { ...entry("wake-intent-a", "qitem-a"), targetNode: targetNode.node(mintNodeId("node-a")) };
    const seatDirectory = { fate: () => { if (kind === "unreadable") throw new Error("unreadable"); return kind === "ambiguous" ? { kind: "ambiguous" as const } : { kind: "live" as const, nodeId: mintNodeId("node-b"), occupantGeneration: null }; } };
    await failOverToTmux(x.deps, { ...x.io, seatDirectory, getById: () => row }, [{ outboxId: row.outboxId, outboxIds: [row.outboxId], sessionName: SEAT, senderSession: row.senderSession, body: row.body, auditPointer: row.auditPointer, wake: true }]);
    expect(x.sent).toEqual([]);
    expect(x.settled).toEqual([[row.outboxId, "sending"]]);
    expect(x.recorded).toEqual([]);
  });
  it("rearms every member instead of sending a group whose targets disagree", async () => {
    const x = io({ ok: true, verified: true });
    const rows = new Map(["a", "b"].map((suffix) => { const id = `wake-intent-${suffix}`; return [id, { ...entry(id, `qitem-${suffix}`), targetNode: targetNode.node(mintNodeId(`node-${suffix}`)) }] as const; }));
    let checked = 0;
    const seatDirectory = { fate: () => ({ kind: "live" as const, nodeId: mintNodeId(++checked === 1 ? "node-a" : "node-b"), occupantGeneration: null }) };
    await failOverToTmux(x.deps, { ...x.io, seatDirectory, getById: (id) => rows.get(id) }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a", "wake-intent-b"], sessionName: SEAT, senderSession: "queue@system", body: "a\nb", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([]);
    expect(x.settled).toEqual([["wake-intent-a", "sending"], ["wake-intent-b", "sending"]]);
  });
  it("rechecks each fallback row and excludes a peer whose node was replaced after the sweep", async () => {
    const x = io({ ok: true, verified: true });
    let checked = 0;
    const seatDirectory = { fate: () => ++checked === 1 ? { kind: "live" as const, occupantGeneration: null } : { kind: "removed" as const, reason: "node replaced" } };
    await failOverToTmux(x.deps, { ...x.io, seatDirectory }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a", "wake-intent-b"], sessionName: SEAT, senderSession: "queue@system", body: "a\nb", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([{ body: "a", ids: ["wake-intent-a"] }]);
    expect(x.settled).toEqual([["wake-intent-b", "indeterminate"], ["wake-intent-a", "delivered"]]);
  });
  it("does not report a replaced fallback if its settlement lost the compare-and-set", async () => {
    const x = io({ ok: true, verified: true });
    let replacementReports = 0;
    const deps = { ...x.deps, recordNativeTargetReplaced: () => { replacementReports += 1; } };
    const seatDirectory = { fate: () => ({ kind: "removed" as const, reason: "node replaced" }) };
    await failOverToTmux(deps, { ...x.io, seatDirectory, settleFallback: () => false }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a"], sessionName: SEAT, senderSession: "queue@system", body: "a", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([]);
    expect(replacementReports).toBe(0);
    expect(x.recorded).toEqual([]);
  });
  it("reports only the group members whose target-change settlement wins", async () => {
    const x = io({ ok: false, reason: "guard_target_changed" });
    const reported: string[] = [];
    const deps = { ...x.deps, recordNativeTargetReplaced: (id: string) => { reported.push(id); } };
    const settleFallback = (id: string) => id === "wake-intent-a";
    await failOverToTmux(deps, { ...x.io, settleFallback }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a", "wake-intent-b"], sessionName: SEAT, senderSession: "queue@system", body: "a\nb", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([{ body: "a\nb", ids: ["wake-intent-a", "wake-intent-b"] }]);
    expect(reported).toEqual(["qitem-a"]);
    expect(x.recorded).toEqual([]);
  });
  it("settles a native fallback indeterminate with seat_gone when its seat was removed from a live rig (workspaces-k5id)", async () => {
    const x = io({ ok: true, verified: true });
    const seatDirectory = { fate: () => ({ kind: "gone" as const, reason: `seat ${SEAT} was removed from rig rig`, removedFromRig: "rig" }) };
    await failOverToTmux(x.deps, { ...x.io, seatDirectory }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a"], sessionName: SEAT, senderSession: SENDER, body: "a", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([]);
    expect(x.settled).toEqual([["wake-intent-a", "indeterminate"]]);
  });
  it("keeps an unbound native fallback waiting when its seat name is ambiguous", async () => {
    const x = io({ ok: true, verified: true });
    const seatDirectory = { fate: () => ({ kind: "ambiguous" as const }) };
    await failOverToTmux(x.deps, { ...x.io, seatDirectory }, [{ outboxId: "wake-intent-a", outboxIds: ["wake-intent-a"], sessionName: SEAT, senderSession: SENDER, body: "a", auditPointer: "qitem-a", wake: true }]);
    expect(x.sent).toEqual([]);
    expect(x.settled).toEqual([]);
  });
});

// OF-191: the daemon keeps a proven process's pass only through this start-time lookup; without it wired in startup the
// fix is inert in production (the inbox then keeps nothing).
describe("OF-191: the start-time lookup the daemon wires into the inbox", () => {
  it("processStart reports when a live process began: this test process, started before now and after 2020", async () => {
    const { processStart } = await import("../src/adapters/native-inbox-os.js");
    const started = await processStart(process.pid);
    expect(started).toBeInstanceOf(Date);
    expect(must(started).getTime()).toBeLessThanOrEqual(Date.now());
    expect(must(started).getTime()).toBeGreaterThan(Date.parse("2020-01-01T00:00:00Z"));
  });

  it("processStart of a pid that does not exist is null (a missing start time keeps nothing)", async () => {
    const { processStart } = await import("../src/adapters/native-inbox-os.js");
    expect(await processStart(2147483646)).toBeNull();
  });

  it("startup.ts passes processStart to the ClaudeNativeInbox it constructs", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    const construction = /new ClaudeNativeInbox\(\{[\s\S]*?\n {2}\}\);/.exec(source)?.[0] ?? "";
    expect(construction).toContain("resolveExecPath: resolveClaudeExecPath");
    expect(construction).toContain("processStartedAt: processStart,");
  });
});

// OF-212: the PATH fallback and the transcript reader are inert unless the daemon wires them into the inbox it constructs.
describe("OF-212: the binary fallback the daemon wires into the inbox", () => {
  it("startup.ts passes claudeOnPath and transcriptRunningVersion to the ClaudeNativeInbox it constructs", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    const construction = /new ClaudeNativeInbox\(\{[\s\S]*?\n {2}\}\);/.exec(source)?.[0] ?? "";
    expect(construction).toContain("fallbackExecPath: () => claudeOnPath(),");
    expect(construction).toContain("runningVersion: transcriptRunningVersion,");
  });
});
