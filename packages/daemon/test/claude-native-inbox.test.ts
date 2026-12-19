import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { assertNativeInboxConnections } from "../src/adapters/native-inbox-connections.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
// Native comms step 3 (design-native-comms-20261030 §8.1): ClaudeNativeInbox with every OS dependency faked. Nothing
// here reaches a live seat, socket, process or tmux server.
import { describe, it, expect, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { daemonOutboxIdAuthority, publicOutboxEntry, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import {
  ClaudeNativeInbox, nativeMarker, parseNativeMarkers, ACCEPT_SETTING_ARGV_FRAGMENT, type NativeEndpointRow, type NativeInboxDeps, type NativeSeatGate, type ProcessRow,
} from "../src/domain/claude-native-inbox.js";
import { FakeNativeEndpoints } from "./helpers/fake-native-endpoints.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { endpointLost } from "../src/domain/seat-messaging/endpoint-lost.js";
import { must } from "./helpers/must.js";

/** workspaces-7w59 (d), the design's list, written here independently of the module: the refusals that mean the registered Claude process
 *  is gone or is not the seat's own. Nothing re-registers such a process, so its socket comes back only with a new OpenRig launch. */
// 7w59 N1: seat_lacks_accept_setting is a live endpoint that lacks the setting, not a lost one.
const LOST_BY_DESIGN = new Set(["socket_missing", "claude_pid_dead", "claude_not_in_seat_pane"]);

describe("native endpoint storage boundary", () => {
  it("refuses registration when the supplied endpoint store is unavailable", async () => {
    const endpoints = new FakeNativeEndpoints(false);
    const overrides = { endpoints, enabled: () => true };
    const f = make(overrides);
    await expect(register(f)).resolves.toBeNull();
  });

  it("returns the endpoint supplied by the endpoint store", () => {
    const endpoints = new FakeNativeEndpoints();
    endpoints.put(sampleEndpoint());
    const f = make({ endpoints, enabled: () => true });
    expect(f.inbox.endpointFor(mintNodeId("node-a"))).toEqual(sampleEndpoint());
  });

  it("stores a registration in the supplied endpoint store", async () => {
    const endpoints = new FakeNativeEndpoints();
    const f = make({ endpoints, enabled: () => true });
    const registered = await register(f);
    expect(registered?.probeResult).toBe("pass");
    expect(endpoints.rowFor(mintNodeId("node-a"))).toEqual(registered);
    expect(f.db.prepare("SELECT count(*) AS n FROM seat_native_endpoints").get()).toEqual({ n: 0 });
  });

  it("reconciles the transcripts supplied by the endpoint store at boot", () => {
    const endpoints = new FakeNativeEndpoints();
    endpoints.put(sampleEndpoint());
    const calls: [string, (string | null)[]][] = [];
    const gate: NativeSeatGate = {
      reconcile: (seat, transcripts) => { calls.push([seat, transcripts]); return { received: [], cleared: [] }; },
      seenBy: () => null,
      markReceived: () => undefined,
    };
    const f = make({ endpoints, gate, enabled: () => true });
    f.inbox.reconcileAtBoot();
    expect(calls).toEqual([[SEAT, [TRANSCRIPT]]]);
  });

  it("heals a failed endpoint in the supplied store after a successful re-probe", async () => {
    const endpoints = new FakeNativeEndpoints();
    endpoints.put({ ...sampleEndpoint(), probeResult: "fail:exec_path_unresolved" });
    const f = make({ endpoints, enabled: () => true });
    expect(await f.inbox.eligibility(SEAT)).toMatchObject({ ok: false, reason: "probe_fail:exec_path_unresolved" });
    await f.inbox.idle();
    expect(endpoints.rowFor(mintNodeId("node-a"))).toMatchObject({ probeResult: "pass", claudeVersion: "2.1.314" });
  });

  it.each(["forward", "backward"] as const)("keeps the reprobe interval when wall time jumps %s", async (direction) => {
    const endpoints = new FakeNativeEndpoints();
    endpoints.put({ ...sampleEndpoint(), probeResult: "fail:exec_path_unresolved" });
    let elapsed = 1_000;
    const probe = vi.fn(() => Promise.resolve({ version: null, literal: false, replacedSinceStart: false }));
    const f = make({ endpoints, probeBinary: probe, ...{ monotonicClock: { nowMs: () => elapsed } } });
    const request = async () => { await f.inbox.eligibility(SEAT); await f.inbox.idle(); };
    await request();
    expect(probe).toHaveBeenCalledTimes(1);
    f.clock.t += direction === "forward" ? 86_400_000 : -86_400_000;
    elapsed += direction === "forward" ? 1_000 : 30_000;
    await request();
    expect(probe).toHaveBeenCalledTimes(direction === "forward" ? 1 : 2);
    if (direction === "forward") {
      elapsed += 30_000;
      await request();
      expect(probe).toHaveBeenCalledTimes(2);
    }
  });

  it("names the matched session when background re-probe repair fails", async () => {
    const endpoints = new FakeNativeEndpoints();
    endpoints.put({ ...sampleEndpoint(), probeResult: "fail:exec_path_unresolved" });
    vi.spyOn(endpoints, "repairProbe").mockImplementation(() => { throw new Error("repair failed"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => { return; });
    try {
      const f = make({ endpoints, enabled: () => true });
      expect(await f.inbox.eligibility(SEAT)).toMatchObject({ ok: false, reason: "probe_fail:exec_path_unresolved" });
      await f.inbox.idle();
      expect(warning).toHaveBeenCalledWith(`[native-inbox] re-probe of ${SEAT} failed: repair failed`);
    } finally { warning.mockRestore(); }
  });
});

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

const SEAT = "dev-impl@rig1";
const SENDER = "dev-lead@rig1";
const SOCK = "/tmp/cc-socks/4242.sock";
const TRANSCRIPT = "/fake/transcript.jsonl";
const ACCEPT_ARGS = `claude --dangerously-skip-permissions --settings {"skipDangerousModePermissionPrompt":true,${ACCEPT_SETTING_ARGV_FRAGMENT}}`;

function sampleEndpoint(): NativeEndpointRow {
  return { nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: SOCK,
    transcriptPath: TRANSCRIPT, claudePid: 4242, execPath: "/bin/claude", claudeVersion: "2.1.314", probeResult: "pass",
    nameEnvelope: false, registeredAt: timeTextOf("2026-10-30T12:00:00.000Z") };
}


interface Fake {
  db: Database.Database; outbox: OutboxHandler; inbox: ClaudeNativeInbox;
  enabled: boolean; panePid: number | null; procs: ProcessRow[]; sockets: Set<string>;
  writes: { path: string; lines: unknown[] }[]; writeResult: "none" | "all" | "partial"; onWrite?: () => void;
  files: Map<string, string>; liveGen: string | null; clock: { t: number };
  probe: { version: string | null; literal: boolean; replacedSinceStart: boolean; nameEnvelope?: boolean };
  settled: { id: string; kind: string; detail: string | null }[];
}

function seed(db: Database.Database) {
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig1')").run();
  for (const [node, logical, runtime, session] of [["node-a", "dev.impl", "claude-code", SEAT], ["node-b", "dev.lead", "claude-code", SENDER],
    ["node-h", "operator.human", "terminal", "operator-human@rig1"], ["node-c", "dev.codex", "codex", "dev-codex@rig1"]] as const) {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, 'rig-1', ?, ?)").run(node, logical, runtime);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s-${node}`, node, session);
  }
}

function make(over?: Partial<NativeInboxDeps>): Fake {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  dbs.push(db);
  seed(db);
  const f = {
    db, outbox: new OutboxHandler(db), enabled: true, panePid: 100,
    procs: [{ pid: 100, ppid: 1, args: "-zsh" }, { pid: 4242, ppid: 100, args: ACCEPT_ARGS }] as ProcessRow[],
    sockets: new Set([SOCK]), writes: [] as { path: string; lines: unknown[] }[], writeResult: "all",
    files: new Map<string, string>(), liveGen: "gen-1", clock: { t: Date.parse("2026-10-30T12:00:00.000Z") },
    probe: { version: "2.1.314", literal: true, replacedSinceStart: false },
    settled: [] as { id: string; kind: string; detail: string | null }[],
  } as Fake;
  f.inbox = new ClaudeNativeInbox({ seatDirectory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), eventLog: new SqliteRigEventLog(db),
    monotonicClock: { nowMs: () => f.clock.t },
    endpoints: new SqliteNativeEndpoints(db), sessionNames: new SqliteSessionNameLookup(db), outbox: f.outbox,
    enabled: () => f.enabled,
    panePid: () => Promise.resolve(f.panePid),
    listProcesses: () => Promise.resolve(f.procs),
    socketExists: (p) => f.sockets.has(p),
    write: (path, lines) => { f.writes.push({ path, lines }); f.onWrite?.(); return Promise.resolve(f.writeResult); },
    fileIncludes: (p, needle) => (f.files.get(p) ?? "").includes(needle),
    probeBinary: () => Promise.resolve(f.probe),
    liveGeneration: () => f.liveGen,
    clock: clockFromDate(() => new Date(f.clock.t)),
    sleep: async () => { await new Promise((r) => setTimeout(r, 0)); },
    ackWindowMs: 50,
    deadlineMs: 120_000,
    hardDeadlineMs: 1_800_000,
    onSettled: (row, outcome) => { f.settled.push({ id: row.outboxId, kind: outcome.kind, detail: outcome.detail }); },
    ...over,
  });
  return f;
}

async function register(f: Fake, over?: Partial<{ generation: string | null; claudePid: number | null; execPath: string | null; sessionName: string }>) {
  return f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(over?.sessionName ?? SEAT), generation: over?.generation === undefined ? "gen-1" : over.generation,
    socketPath: SOCK, transcriptPath: TRANSCRIPT, claudePid: over?.claudePid === undefined ? 4242 : over.claudePid, execPath: over?.execPath === undefined ? "/bin/claude" : over.execPath });
}

function contentOf(write: { lines: unknown[] }): string {
  const line = write.lines[0] as { type: string; message: { role: string; content: string } };
  expect(line.type).toBe("user");
  expect(line.message.role).toBe("user");
  return line.message.content;
}

function row(db: Database.Database, id: string) {
  return db.prepare("SELECT delivery_state AS state, delivery_path AS path, ack_evidence AS evidence, ack_detail AS detail, native_nonce AS nonce FROM outbox_entries WHERE outbox_id = ?").get(id) as
    { state: string; path: string | null; evidence: string | null; detail: string | null; nonce: string | null } | undefined;
}

function recordActivity(db: Database.Database, rawEvent: string, eventAt: string) {
  db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', 'node-a', 'agent.activity', ?)")
    .run(JSON.stringify({ type: "agent.activity", sessionName: SEAT, activity: { rawEvent, eventAt, state: "idle", evidenceSource: "runtime_hook" } }));
}

describe("markers", () => {
  it("a marker carries the row id and its nonce, and is parsed back out of a prompt with other text", () => {
    const m = nativeMarker("outbox-20261030-ab12", "0123456789abcdef01234567");
    expect(parseNativeMarkers(`hello\n\n${m}`)).toEqual([{ id: "outbox-20261030-ab12", nonce: "0123456789abcdef01234567" }]);
    expect(parseNativeMarkers("no marker here [openrig-msg x:short]")).toEqual([]);
  });
});

describe("registerEndpoint: the launch probe of the seat's claude binary (criterion 2)", () => {
  it.each([
    ["pass", { version: "2.1.314", literal: true, replacedSinceStart: false }, "pass"],
    ["unknown version", { version: null, literal: true, replacedSinceStart: false }, "fail:version_unknown"],
    ["binary replaced after the process started", { version: "2.1.314", literal: true, replacedSinceStart: true }, "fail:binary_replaced_since_start"],
    ["no inject literal", { version: "2.1.314", literal: false, replacedSinceStart: false }, "fail:inject_format_absent"],
  ] as const)("%s → %s", async (_label, probe, expected) => {
    const f = make();
    f.probe = { ...probe };
    const r = await register(f);
    expect([r?.probeResult, r?.claudeVersion]).toEqual([expected, probe.version]);
  });

  // ncomms-3c: a hook's environment has CLAUDE_PID but not CLAUDE_CODE_EXECPATH (measured, 2.1.314 Linux and macOS), so
  // the binary is found from the pid; the relay's value is a fallback only.
  it("the binary is resolved from the claude pid when the relay reports none, and that path is probed and recorded", async () => {
    const probed: string[] = [];
    const f = make({ resolveExecPath: (pid) => Promise.resolve((pid === 4242 ? "/opt/claude/versions/2.1.314" : null)),
      probeBinary: (p) => { probed.push(p); return Promise.resolve({ version: "2.1.314", literal: true, replacedSinceStart: false }); } });
    const r = await register(f, { execPath: null });
    expect([r?.probeResult, r?.execPath, probed]).toEqual(["pass", "/opt/claude/versions/2.1.314", ["/opt/claude/versions/2.1.314"]]);
  });

  it("an unresolvable binary (none from the pid, none from the relay) → fail:exec_path_unresolved; no pid → fail:no_claude_pid", async () => {
    const f = make({ resolveExecPath: () => Promise.resolve(null) });
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
    expect((await register(f, { claudePid: null }))?.probeResult).toBe("fail:no_claude_pid");
  });
});

// OF-191: every SessionStart (a /compact, /clear, /resume) re-posts the endpoint of the SAME claude process. The probe
// reads the binary file, so once the file was replaced or the host was too loaded for lsof/--version to answer, the
// re-registration downgraded a seat whose process had already passed, and its messages fell back to tmux for the rest
// of its life. Measured 2026-10-31: three seats re-registered as fail:exec_path_unresolved under their original pids.
describe("OF-191: a re-registration of the process that already passed keeps its pass", () => {
  const passing = { version: "2.1.316", literal: true, replacedSinceStart: false, nameEnvelope: true };
  const HOUR = 3_600_000;
  /** A seat that passed at launch (process started 1 h before the registration), then the file can no longer be read. */
  async function passedThen(over?: Partial<NativeInboxDeps>) {
    let resolves: string | null = "/opt/claude/bin/claude.exe";
    let probe: Awaited<ReturnType<NativeInboxDeps["probeBinary"]>> | "throw" = passing;
    let startedAt: Date | null | "throw" = null;
    const f = make({
      resolveExecPath: () => Promise.resolve(resolves),
      probeBinary: () => (probe === "throw" ? Promise.reject(new Error("spawn timed out")) : Promise.resolve(probe)),
      processStartedAt: () => (startedAt === "throw" ? Promise.reject(new Error("ps failed")) : Promise.resolve(startedAt)),
      ...over,
    });
    startedAt = new Date(f.clock.t - HOUR);
    const first = await register(f, { execPath: null });
    expect(first?.probeResult).toBe("pass");
    f.clock.t += 2 * HOUR;
    return {
      f, first,
      unreadable: () => { resolves = null; },
      probeIs: (p: typeof probe) => { probe = p; },
      startedIs: (s: typeof startedAt) => { startedAt = s; },
    };
  }

  it("the binary file cannot be resolved from the pid (replaced on disk, or lsof timed out) → the pass, version, path and envelope stand; registered_at moves; the seat stays native-eligible", async () => {
    const s = await passedThen();
    s.unreadable();
    const r = await register(s.f, { execPath: null });
    expect([r?.probeResult, r?.claudeVersion, r?.execPath, r?.nameEnvelope, r?.registeredAt])
      .toEqual(["pass", "2.1.316", "/opt/claude/bin/claude.exe", true, new Date(s.f.clock.t).toISOString()]);
    expect(s.f.inbox.endpointFor(mintNodeId("node-a"))).toMatchObject({ probeResult: "pass", claudeVersion: "2.1.316" });
    const e = await s.f.inbox.eligibility(SEAT);
    expect(e.ok).toBe(true);
  });

  it("a kept pass still records the new transcript and socket facts of this registration (a /clear moves the transcript)", async () => {
    const s = await passedThen();
    s.unreadable();
    const r = await s.f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: SOCK,
      transcriptPath: "/fake/after-clear.jsonl", claudePid: 4242, execPath: null });
    expect([r?.probeResult, r?.transcriptPath, s.f.inbox.endpointFor(mintNodeId("node-a"))?.transcriptPath]).toEqual(["pass", "/fake/after-clear.jsonl", "/fake/after-clear.jsonl"]);
  });

  it.each<readonly [string, Awaited<ReturnType<NativeInboxDeps["probeBinary"]>> | "throw"]>([
    ["--version came back empty (timed out under load)", { version: null, literal: true, replacedSinceStart: false }],
    ["the file was replaced after the process started", { version: "2.1.316", literal: true, replacedSinceStart: true }],
    ["the probe threw", "throw"],
  ])("%s → the pass stands", async (_label, probe) => {
    const s = await passedThen();
    s.probeIs(probe);
    const r = await register(s.f, { execPath: null });
    expect([r?.probeResult, r?.claudeVersion]).toEqual(["pass", "2.1.316"]);
  });

  it("a genuine inject-format failure still fails closed, even for the same process", async () => {
    const s = await passedThen();
    s.probeIs({ version: "2.1.316", literal: false, replacedSinceStart: false });
    expect((await register(s.f, { execPath: null }))?.probeResult).toBe("fail:inject_format_absent");
  });

  it("a readable binary is re-probed: the recorded version follows the probe, nothing is carried over", async () => {
    const s = await passedThen();
    s.probeIs({ version: "2.1.317", literal: true, replacedSinceStart: false, nameEnvelope: false });
    const r = await register(s.f, { execPath: null });
    expect([r?.probeResult, r?.claudeVersion, r?.nameEnvelope]).toEqual(["pass", "2.1.317", false]);
  });

  it("a new process (new pid) is probed afresh: unreadable binary → fail; readable → its own version", async () => {
    const s = await passedThen();
    s.unreadable();
    expect((await register(s.f, { execPath: null, claudePid: 4343 }))?.probeResult).toBe("fail:exec_path_unresolved");
    const t = await passedThen();
    t.probeIs({ version: "2.1.400", literal: true, replacedSinceStart: false });
    expect(await register(t.f, { execPath: null, claudePid: 4343 })).toMatchObject({ probeResult: "pass", claudeVersion: "2.1.400" });
  });

  it("a recycled pid (the process started after the earlier registration) is not the process that passed", async () => {
    const s = await passedThen();
    s.unreadable();
    s.startedIs(new Date(s.f.clock.t - 60_000));
    expect((await register(s.f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
  });

  it.each([
    ["offset", "2026-10-30T13:00:00+01:00", "fail:exec_path_unresolved"],
    ["malformed", "not a registration time", "fail:exec_path_unresolved"],
    ["canonical UTC", "2026-10-30T12:00:00.000Z", "pass"],
  ] as const)("pocg.9.49: %s registration only carries a prior proof when its time is known", async (_label, stored, expected) => {
    const s = await passedThen();
    s.f.db.prepare("UPDATE seat_native_endpoints SET registered_at = ? WHERE node_id = ?").run(stored, "node-a");
    s.unreadable();
    expect((await register(s.f, { execPath: null }))?.probeResult).toBe(expected);
  });

  it.each([
    ["2026-10-30T13:00:00+01:00", "fail:exec_path_unresolved"],
    ["2026-10-30T12:00:00.000Z", "pass"],
    ["not a registration time", "fail:exec_path_unresolved"],
  ] as const)("decides whether to retain a prior probe for stored registration time %s", async (stored, expected) => {
    const s = await passedThen();
    s.f.db.prepare("UPDATE seat_native_endpoints SET registered_at = ? WHERE node_id = ?").run(stored, "node-a");
    s.unreadable();
    expect((await register(s.f, { execPath: null }))?.probeResult).toBe(expected);
  });

  // OF-191 nit: the rule is "start time NOT AFTER the earlier registration". A process that started in the very
  // millisecond of its registration is the same process (kept); one millisecond later is a recycled pid (not kept).
  it.each([["the same millisecond as the earlier registration", 0, "pass"], ["one millisecond after it", 1, "fail:exec_path_unresolved"]] as const)(
    "a process started %s → %s", async (_label, afterMs, expected) => {
      const s = await passedThen();
      s.unreadable();
      s.startedIs(new Date(Date.parse(must(s.first).registeredAt) + afterMs));
      expect((await register(s.f, { execPath: null }))?.probeResult).toBe(expected);
    });

  it.each<readonly [string, Date | null | "throw"]>([["unknown start time", null], ["start time lookup failed", "throw"]])("%s → nothing is kept", async (_label, started) => {
    const s = await passedThen();
    s.unreadable();
    s.startedIs(started);
    expect((await register(s.f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
  });

  it("without a start-time lookup wired, nothing is kept", async () => {
    const s = await passedThen({ processStartedAt: undefined });
    s.unreadable();
    expect((await register(s.f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
  });

  it.each([
    ["another generation", { generation: "gen-2" }],
    ["another session name", { sessionName: "other@rig1" }],
  ] as const)("%s → a different launch, nothing is kept", async (_label, over) => {
    const s = await passedThen();
    s.unreadable();
    expect((await register(s.f, { execPath: null, ...over }))?.probeResult).toBe("fail:exec_path_unresolved");
  });

  it("another socket → nothing is kept", async () => {
    const s = await passedThen();
    s.unreadable();
    const r = await s.f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: "/tmp/cc-socks/9999.sock",
      transcriptPath: TRANSCRIPT, claudePid: 4242, execPath: null });
    expect(r?.probeResult).toBe("fail:exec_path_unresolved");
  });

  it.each([
    ["inject_format_absent", { version: "2.1.316", literal: false, replacedSinceStart: false }, "fail:inject_format_absent"],
    ["binary_replaced_since_start", { version: "2.1.316", literal: true, replacedSinceStart: true }, "fail:binary_replaced_since_start"],
  ] as const)("an earlier %s (version and path known) is never turned into a pass by a later unreadable binary", async (_label, probe, earlier) => {
    let resolves: string | null = "/opt/claude/bin/claude.exe";
    const f = make({ resolveExecPath: () => Promise.resolve(resolves), probeBinary: () => Promise.resolve(probe), processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)) });
    expect((await register(f, { execPath: null }))?.probeResult).toBe(earlier);
    f.clock.t += HOUR;
    resolves = null;
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
  });

  it("an earlier failure is never turned into a pass by a later failure", async () => {
    const f = make({ resolveExecPath: () => Promise.resolve(null), processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)) });
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
    f.clock.t += HOUR;
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
  });
});

// OF-212 (2026-11-03): all five eztrack Claude seats registered `fail:exec_path_unresolved`, a Claude message over the paste limit goes
// by socket only (decision 35), so each seat's queue stopped behind its first long message. A launch races the binary being rewritten
// (npm install --global ... 2.1.317 ran at 10:55, 11:00 and 11:01Z), and nothing ever looked at the endpoint again.
describe("OF-212: a failed endpoint is probed again, and a replaced binary is vouched for by the process itself", () => {
  const HOUR = 3_600_000;
  const PATH_A = "/opt/claude/bin/claude.exe";
  const good = { version: "2.1.317", literal: true, replacedSinceStart: false, nameEnvelope: true };

  /** A seat that registered while its binary could not be named, with every probe call counted. */
  async function failedAtLaunch(over?: Partial<NativeInboxDeps>) {
    const st = { resolves: null as string | null, probe: { ...good } as Awaited<ReturnType<NativeInboxDeps["probeBinary"]>>, probes: 0 };
    const f = make({
      resolveExecPath: () => Promise.resolve(st.resolves),
      probeBinary: () => { st.probes += 1; return Promise.resolve(st.probe); },
      processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)),
      ...over,
    });
    const first = await register(f, { execPath: null });
    expect(first?.probeResult).toBe("fail:exec_path_unresolved");
    return { f, st, first: must(first) };
  }

  it("the symptom: a seat that failed to resolve its binary at launch is socket-ineligible", async () => {
    const { f } = await failedAtLaunch();
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason: "probe_fail:exec_path_unresolved" });
  });

  it("the next send after the interval probes again: a binary that can be read now heals the seat, and registered_at stays the first registration's", async () => {
    const { f, st, first } = await failedAtLaunch();
    st.resolves = PATH_A;
    f.clock.t += 31_000;
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason: "probe_fail:exec_path_unresolved" }); // the asking send does not wait for the probe
    await f.inbox.idle();
    expect((await f.inbox.eligibility(SEAT)).ok).toBe(true);
    expect(f.inbox.endpointFor(mintNodeId("node-a"))).toMatchObject({ probeResult: "pass", claudeVersion: "2.1.317", execPath: PATH_A, nameEnvelope: true, registeredAt: first.registeredAt });
  });

  it("at most one probe per interval per seat: a pump retrying every 15 s does not run --version each time", async () => {
    const { f, st } = await failedAtLaunch();
    const ask = async () => { const e = await f.inbox.eligibility(SEAT); await f.inbox.idle(); return e.ok; };
    const before = st.probes;
    f.clock.t += 31_000;
    await ask();                               // the binary still cannot be named: one look, --version never runs
    st.resolves = PATH_A;
    f.clock.t += 15_000;
    expect(await ask()).toBe(false);           // inside the interval: no look, so not healed yet
    f.clock.t += 14_999;
    expect(await ask()).toBe(false);           // 29.999 s after the look
    expect(st.probes).toBe(before);
    f.clock.t += 1;                            // exactly 30 s after the look
    await ask();
    expect(st.probes).toBe(before + 1);
    expect(await ask()).toBe(true);
  });

  it.each([
    ["inject_format_absent", { version: "2.1.317", literal: false, replacedSinceStart: false }],
  ] as const)("a failure about the binary itself (%s) is never probed again", async (_label, bad) => {
    const st = { probes: 0 };
    const f = make({ resolveExecPath: () => Promise.resolve(PATH_A), probeBinary: () => { st.probes += 1; return Promise.resolve(bad); } });
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:inject_format_absent");
    st.probes = 0;
    f.clock.t += HOUR;
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason: "probe_fail:inject_format_absent" });
    await f.inbox.idle();
    expect(st.probes).toBe(0);
  });

  it("a re-probe that finishes after the row changed under it does not overwrite the newer answer (review F1)", async () => {
    const st = { resolves: null as string | null, calls: 0, probe: { ...good } as Awaited<ReturnType<NativeInboxDeps["probeBinary"]>>, release: null as (() => void) | null };
    const f = make({
      resolveExecPath: () => Promise.resolve(st.resolves),
      probeBinary: async () => { const mine = { ...st.probe }; if (++st.calls === 1) await new Promise<void>((r) => { st.release = r; }); return mine; },
      processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)),
    });
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:exec_path_unresolved");
    st.resolves = PATH_A;
    f.clock.t += 31_000;
    await f.inbox.eligibility(SEAT);                       // the re-probe starts and waits inside --version
    await vi.waitFor(() => { expect(st.release).not.toBeNull(); });
    st.probe = { ...good, literal: false };                // meanwhile the seat re-registers on a binary without the inject format
    expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:inject_format_absent");
    if (!st.release) throw new Error("Expected st.release");
    st.release();                                          // the old re-probe now finishes with a pass
    await f.inbox.idle();
    expect(f.inbox.endpointFor(mintNodeId("node-a"))?.probeResult).toBe("fail:inject_format_absent");
  });

  it("the throttle remembers only seats looked at within the interval (review F5)", async () => {
    const { f } = await failedAtLaunch();
    await f.inbox.registerEndpoint({ nodeId: mintNodeId("node-b"), sessionName: mintSessionName(SENDER), generation: "gen-1", socketPath: "/tmp/cc-socks/4343.sock", transcriptPath: null, claudePid: 4343, execPath: null });
    const ask = async (seat: string) => { await f.inbox.eligibility(seat); await f.inbox.idle(); };
    f.clock.t += 31_000; await ask(SEAT);
    f.clock.t += 10_000; await ask(SENDER);
    expect(f.inbox.throttledSeats).toBe(2);
    f.clock.t += 40_000; await ask(SEAT);                  // both earlier looks are over 30 s old; only this one is kept
    expect(f.inbox.throttledSeats).toBe(1);
  });

  it("a healed seat still has to be the process in its pane: a dead pid is refused after the re-probe", async () => {
    const { f, st } = await failedAtLaunch();
    st.resolves = PATH_A;
    f.clock.t += 31_000;
    await f.inbox.eligibility(SEAT);
    await f.inbox.idle();
    f.procs = [{ pid: 100, ppid: 1, args: "-zsh" }];
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason: "claude_pid_dead" });
  });

  describe("a file replaced since the process started (lsof then names a bare /claude)", () => {
    async function replaced(runningVersion: NativeInboxDeps["runningVersion"], probe = { ...good, replacedSinceStart: true }) {
      const seen: [string | null, number][] = [];
      const f = make({
        resolveExecPath: () => Promise.resolve(PATH_A),
        probeBinary: () => Promise.resolve(probe),
        processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)),
        runningVersion: (t, since) => { seen.push([t, since.getTime()]); return must(runningVersion)(t, since); },
      });
      return { f, seen, r: await register(f, { execPath: null }) };
    }

    it("the process's own transcript names the version the file now has → pass (the file is the running version)", async () => {
      const { f, seen, r } = await replaced(() => "2.1.317");
      expect(r?.probeResult).toBe("pass");
      expect(seen).toEqual([[TRANSCRIPT, f.clock.t - HOUR]]); // asked for this seat's transcript, since this process's start
    });

    it.each([
      ["a different version", (): string | null => "2.1.316"],
      ["no record since the start", (): string | null => null],
    ] as const)("%s → fail:binary_replaced_since_start", async (_label, rv) => {
      expect((await replaced(rv)).r?.probeResult).toBe("fail:binary_replaced_since_start");
    });

    it("without the transcript reader wired, nothing is vouched for", async () => {
      const f = make({ resolveExecPath: () => Promise.resolve(PATH_A), probeBinary: () => Promise.resolve({ ...good, replacedSinceStart: true }), processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)) });
      expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:binary_replaced_since_start");
    });

    it("a vouched version does not excuse a binary without the inject format", async () => {
      expect((await replaced(() => "2.1.317", { ...good, literal: false, replacedSinceStart: true })).r?.probeResult).toBe("fail:inject_format_absent");
    });

    it("an unknown process start vouches for nothing", async () => {
      const f = make({ resolveExecPath: () => Promise.resolve(PATH_A), probeBinary: () => Promise.resolve({ ...good, replacedSinceStart: true }), processStartedAt: () => Promise.resolve(null), runningVersion: () => "2.1.317" });
      expect((await register(f, { execPath: null }))?.probeResult).toBe("fail:binary_replaced_since_start");
    });
  });

  describe("a binary the pid cannot name falls back to claude on the daemon's PATH", () => {
    const FALLBACK = "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe";
    async function viaPath(runningVersion: NativeInboxDeps["runningVersion"], fallback: (() => string | null) | undefined = () => FALLBACK) {
      const probed: string[] = [];
      const f = make({
        resolveExecPath: () => Promise.resolve(null), fallbackExecPath: fallback,
        probeBinary: (p) => { probed.push(p); return Promise.resolve(good); }, // mtime is older than the start: the file-age rule alone would pass
        processStartedAt: () => Promise.resolve(new Date(f.clock.t - HOUR)), runningVersion,
      });
      return { probed, r: await register(f, { execPath: null }) };
    }

    it("the process's own transcript names that file's version → pass, with the fallback path recorded", async () => {
      const { probed, r } = await viaPath(() => "2.1.317");
      expect([r?.probeResult, r?.execPath, probed]).toEqual(["pass", FALLBACK, [FALLBACK]]);
    });

    it.each([["a different version", (): string | null => "2.1.316"], ["no record since the start", (): string | null => null]] as const)(
      "%s → fail:exec_path_unresolved: a file found only by name is not taken on its age", async (_label, rv) => {
        expect((await viaPath(rv)).r?.probeResult).toBe("fail:exec_path_unresolved");
      });

    it("no claude on PATH → fail:exec_path_unresolved, nothing probed", async () => {
      const { probed, r } = await viaPath(() => "2.1.317", () => null);
      expect([r?.probeResult, probed]).toEqual(["fail:exec_path_unresolved", []]);
    });

    it("the pid's own path and the relay's are preferred to the PATH", async () => {
      const probed: string[] = [];
      const f = make({ resolveExecPath: () => Promise.resolve(PATH_A), fallbackExecPath: () => FALLBACK, probeBinary: (p) => { probed.push(p); return Promise.resolve(good); } });
      expect([(await register(f, { execPath: null }))?.probeResult, probed]).toEqual(["pass", [PATH_A]]);
    });
  });
});

describe("ncomms-3d: the sender-name envelope", () => {
  it.each([
    ["the probe passes and finds the parser", { version: "2.1.314", literal: true, replacedSinceStart: false, nameEnvelope: true }, true],
    ["the parser literal is absent", { version: "2.1.314", literal: true, replacedSinceStart: false, nameEnvelope: false }, false],
    ["an older probe result without the field", { version: "2.1.314", literal: true, replacedSinceStart: false }, false],
    ["the parser is present but the probe fails", { version: "2.1.314", literal: false, replacedSinceStart: false, nameEnvelope: true }, false],
  ] as const)("register: %s → nameEnvelope %s", async (_label, probe, expected) => {
    const f = make();
    f.probe = { ...probe };
    expect((await register(f))?.nameEnvelope).toBe(expected);
    expect(f.inbox.endpointFor(mintNodeId("node-a"))?.nameEnvelope).toBe(expected);
  });

  it("a re-registration takes the new probe's answer (a seat relaunched on a binary without the parser)", async () => {
    const f = make();
    f.probe = { version: "2.1.314", literal: true, replacedSinceStart: false, nameEnvelope: true };
    await register(f);
    f.probe = { version: "2.1.320", literal: true, replacedSinceStart: false, nameEnvelope: false };
    await register(f, { generation: "gen-2" });
    expect(f.inbox.endpointFor(mintNodeId("node-a"))?.nameEnvelope).toBe(false);
  });

  async function deliverWith(probe: Fake["probe"], text: string) {
    const f = make();
    f.probe = probe;
    await register(f);
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text, endpoint: e.endpoint });
    const id = must(res.outboxIds[0]);
    return { f, id, content: contentOf(must(f.writes[0])), marker: nativeMarker(id, must(must(row(f.db, id)).nonce)) };
  }

  it("an endpoint that parses it: the content is wrapped with the sender's seat name; the marker is inside and is acked", async () => {
    const { f, id, content, marker } = await deliverWith({ version: "2.1.314", literal: true, replacedSinceStart: false, nameEnvelope: true }, "hello");
    expect(content).toBe(`<cross-session-message from-name="${SENDER}">\nhello\n\n${marker}\n</cross-session-message>`);
    const nonce = must(must(row(f.db, id)).nonce);
    expect(parseNativeMarkers(content)).toEqual([{ id, nonce }]);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: parseNativeMarkers(content) }).acked).toEqual([id]);
  });

  it("an endpoint that does not parse it: plain content, as before", async () => {
    const { content, marker } = await deliverWith({ version: "2.1.314", literal: true, replacedSinceStart: false, nameEnvelope: false }, "hello");
    expect(content).toBe(`hello\n\n${marker}`);
  });

  it("a body holding a closing-tag lookalike goes out plain even to an endpoint that parses the envelope", async () => {
    const text = "see </cross-session-message> here";
    const { content, marker } = await deliverWith({ version: "2.1.314", literal: true, replacedSinceStart: false, nameEnvelope: true }, text);
    expect(content).toBe(`${text}\n\n${marker}`);
  });
});

describe("the seat's gate", () => {
  function gated(over?: Partial<NativeInboxDeps>) {
    const calls = { reconcile: [] as (string | null)[][], marked: [] as string[] };
    const answers = { received: [] as { id: string; nonce: string }[], cleared: [] as { id: string; nonce: string }[],
      seen: null as { agentPid: number | null; durable: boolean } | null };
    const gate: NativeSeatGate = {
      reconcile: (_seat, transcripts) => { calls.reconcile.push(transcripts); return { received: answers.received, cleared: answers.cleared }; },
      seenBy: () => answers.seen,
      markReceived: (_seat, marker) => { calls.marked.push(marker.id); },
    };
    return { f: make({ gate, ...over }), calls, answers };
  }
  async function pendingRow(f: Fake) {
    const r = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hi", endpoint: must(f.inbox.endpointFor(mintNodeId("node-a"))) });
    return { id: must(r.outboxIds[0]), nonce: must(must(row(f.db, must(r.outboxIds[0]))).nonce) };
  }
  const pastDeadline = (f: Fake) => { f.clock.t += 121_000; };

  it("a new process reconciles, against the transcript it left and the one it opened", async () => {
    const { f, calls } = gated();
    await register(f);
    await f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: SOCK, transcriptPath: "/new.jsonl", claudePid: 5151, execPath: "/bin/claude" });
    expect(calls.reconcile).toEqual([[null, TRANSCRIPT], [TRANSCRIPT, "/new.jsonl"]]);
  });

  it("a /clear or /compact in the same process does not: its transcript lags, and a /clear changes the file", async () => {
    const { f, calls } = gated();
    await register(f);
    await register(f);
    expect(calls.reconcile).toHaveLength(1);
  });

  it("a prompt found with no record settles its row, and tells the sender's queue", async () => {
    const { f, answers } = gated();
    await register(f);
    const m = await pendingRow(f);
    answers.received = [m];
    await f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: SOCK, transcriptPath: TRANSCRIPT, claudePid: 5151, execPath: "/bin/claude" });
    expect(row(f.db, m.id)).toMatchObject({ state: "delivered", evidence: "native_transcript", detail: "no_seen_record" });
    expect(f.settled).toEqual([{ id: m.id, kind: "delivered", detail: "no_seen_record" }]);
  });

  it("a gate that throws does not stop the seat registering", async () => {
    const { f } = gated({ gate: { reconcile: () => { throw new Error("disk"); }, seenBy: () => null, markReceived: () => undefined } });
    expect(await register(f)).toMatchObject({ probeResult: "pass" });
  });

  it("the sweep settles a row from the seen record of the running process, with no ack and no boundary (the daemon was down)", async () => {
    const { f, answers } = gated();
    await register(f);
    const m = await pendingRow(f);
    answers.seen = { agentPid: 4242, durable: false };
    pastDeadline(f);
    expect(f.inbox.sweep()).toMatchObject({ fallbacks: [], settled: [{ outboxId: m.id, state: "delivered", evidence: "native_hook_delivered" }] });
    expect(row(f.db, m.id)).toMatchObject({ state: "delivered", detail: "seen_record" });
  });

  it("a durable record settles it whatever process made it", async () => {
    const { f, answers } = gated();
    await register(f);
    const m = await pendingRow(f);
    answers.seen = { agentPid: 1, durable: true };
    pastDeadline(f);
    f.inbox.sweep();
    expect(row(f.db, m.id)?.state).toBe("delivered");
  });

  it("a record left by a dead process proves nothing: the row falls to the boundary rule, and fails over", async () => {
    const { f, answers } = gated();
    await register(f);
    const m = await pendingRow(f);
    answers.seen = { agentPid: 1, durable: false };
    recordActivity(f.db, "Stop", new Date(f.clock.t + 1_000).toISOString());
    pastDeadline(f);
    expect(f.inbox.sweep().fallbacks.map((x) => x.outboxId)).toEqual([m.id]);
  });

  it("a live seat whose hook crashed: the marker in the transcript records it, so a repeat is refused", async () => {
    const { f, calls } = gated();
    await register(f);
    const m = await pendingRow(f);
    f.files.set(TRANSCRIPT, nativeMarker(m.id, m.nonce));
    recordActivity(f.db, "Stop", new Date(f.clock.t + 1_000).toISOString());
    pastDeadline(f);
    f.inbox.sweep();
    expect(calls.marked).toEqual([m.id]);
    expect(row(f.db, m.id)).toMatchObject({ state: "delivered", evidence: "native_transcript" });
  });
});

describe("eligibility: every condition, or tmux (criteria 4 and 5)", () => {
  it("control: a registered, probed, live seat with the accept setting is eligible for an agent sender", async () => {
    const f = make(); await register(f);
    expect(await f.inbox.eligibility(SEAT)).toMatchObject({ ok: true, nodeId: "node-a" });
  });

  it.each([
    ["the daemon's own identity", "watchdog@system"],
    ["a codex agent seat", "dev-codex@rig1"],
    ["a human terminal seat", "operator-human@rig1"],
    ["the operator's inbox address", "human@kernel"],
    ["no sender", null],
    ["an unknown sender", "unknown"],
    ["an unregistered name", "nobody@nowhere"],
  ] as const)("Jim's decision 5: %s takes the socket too; only the seat decides", async (_label, sender) => {
    const f = make(); await register(f);
    const r = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: sender ?? "unknown", text: "hi", endpoint: must(f.inbox.endpointFor(mintNodeId("node-a"))) });
    expect(r).toMatchObject({ kind: "written" });
    expect(f.writes).toHaveLength(1);
  });

  // workspaces-39r49 (L499, 865n): ClaudeNativeInbox.deliver records the caller's declared messageClass on the claimed outbox row.
  it("records the declared messageClass on the native delivery outbox row", async () => {
    const f = make({ enabled: () => true });
    await register(f);
    const res = await f.inbox.deliver({
      messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "class check",
      endpoint: must(f.inbox.endpointFor(mintNodeId("node-a"))),
    });
    expect(res).toMatchObject({ kind: "written" });
    if (res.kind !== "written") return;
    const stored = f.db.prepare("SELECT class FROM outbox_entries WHERE outbox_id = ?").get(must(res.outboxIds[0])) as { class: string | null } | undefined;
    expect(stored).toEqual({ class: "content" });
  });

  it("isNativeSender still tells a person from an agent, for the sender notice", () => {
    const f = make();
    expect([f.inbox.isNativeSender(SENDER), f.inbox.isNativeSender("watchdog@system"), f.inbox.isNativeSender("operator-human@rig1"), f.inbox.isNativeSender(null)]).toEqual([true, true, false, false]);
  });

  it.each([
    ["the setting is off", (f: Fake) => { f.enabled = false; }, "native_disabled"],
    ["the seat is not running", (f: Fake) => { f.db.prepare("UPDATE sessions SET status='stopped' WHERE session_name=?").run(SEAT); }, "seat_not_running"],
    ["the seat is not Claude", (f: Fake) => { f.db.prepare("UPDATE nodes SET runtime='codex' WHERE id='node-a'").run(); }, "runtime_not_claude"],
    ["the probe failed", (f: Fake) => { f.db.prepare("UPDATE seat_native_endpoints SET probe_result='fail:inject_format_absent'").run(); }, "probe_fail:inject_format_absent"],
    ["the endpoint names an older occupant", (f: Fake) => { f.liveGen = "gen-2"; }, "endpoint_generation_stale"],
    ["the socket is gone", (f: Fake) => { f.sockets.clear(); }, "socket_missing"],
    ["the pane pid is unknown", (f: Fake) => { f.panePid = null; }, "pane_pid_unknown"],
    ["the claude pid is dead (a stale socket file, measured after SIGKILL)", (f: Fake) => { f.procs = f.procs.filter((p) => p.pid !== 4242); }, "claude_pid_dead"],
    ["the claude pid is not in the seat's pane (pid reuse, another session)", (f: Fake) => { f.procs = [{ pid: 100, ppid: 1, args: "-zsh" }, { pid: 4242, ppid: 999, args: ACCEPT_ARGS }]; }, "claude_not_in_seat_pane"],
    ["the running claude lacks the accept setting (launched before it was enabled)", (f: Fake) => { f.procs = [{ pid: 100, ppid: 1, args: "-zsh" }, { pid: 4242, ppid: 100, args: "claude --dangerously-skip-permissions" }]; }, "seat_lacks_accept_setting"],
  ])("%s → tmux (%s)", async (_label, mutate, reason) => {
    const f = make(); await register(f);
    mutate(f);
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason });
    // workspaces-7w59 (d): every refusal eligibility returns is classified here, where it is produced: the four that say the registered
    // Claude process is gone or is not the seat's own are "endpoint lost", the rest are not.
    expect(endpointLost(reason)).toBe(LOST_BY_DESIGN.has(reason));
  });

  it("no endpoint registered → tmux", async () => {
    const f = make();
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason: "no_endpoint" });
    expect(endpointLost("no_endpoint")).toBe(false);  // 7w59 (d): no process ever registered, so nothing was lost
  });
});

describe("deliver: the row first, then the write (R1)", () => {
  async function eligible(f: Fake) {
    await register(f);
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    return e.endpoint;
  }

  it("a plain send creates and claims its row before the write; the text carries the row's marker; an in-window ack settles it", async () => {
    const f = make();
    const endpoint = await eligible(f);
    let idAtWrite: string | undefined;
    const beforeWrite = vi.fn();
    f.onWrite = () => {
      expect(beforeWrite).toHaveBeenCalledOnce();
      idAtWrite = f.outbox.listForSender(SENDER)[0]?.outboxId; // the in-flight row exists before bytes leave
      const r = must(row(f.db, must(idAtWrite)));
      setTimeout(() => f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id: must(idAtWrite), nonce: must(r.nonce) }] }), 0);
    };
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint, beforeWrite });
    expect(res).toMatchObject({ kind: "written", write: "all", acked: true });
    expect(res.outboxIds).toEqual([idAtWrite]);
    const content = contentOf(must(f.writes[0]));
    expect(content.startsWith("hello\n\n")).toBe(true);
    expect(parseNativeMarkers(content)).toEqual([{ id: idAtWrite, nonce: must(row(f.db, must(idAtWrite))).nonce }]);
    expect(row(f.db, must(idAtWrite))).toMatchObject({ state: "delivered", path: "native", evidence: "native_hook_delivered" });
  });

  it("no ack within the window → returned unconfirmed; the row stays sending, native / native_written", async () => {
    const f = make();
    const endpoint = await eligible(f);
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    expect(res).toMatchObject({ kind: "written", acked: false });
    expect(row(f.db, must(res.outboxIds[0]))).toMatchObject({ state: "sending", path: "native", evidence: "native_written" });
  });

  it("legacy native-written claims settle unknown without fallback and remain visible and ackable", async () => {
    const f = make();
    const endpoint = await eligible(f);
    const delivered = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    const id = must(delivered.outboxIds[0]);
    f.db.prepare("UPDATE outbox_entries SET ack_detail = NULL WHERE outbox_id = ?").run(id);
    f.clock.t += 130_000;
    recordActivity(f.db, "Stop", new Date(f.clock.t).toISOString());
    const result = f.inbox.sweep();
    expect(result.fallbacks).toEqual([]);
    expect(result.settled).toContainEqual({ outboxId: id, state: "indeterminate", evidence: "native_unconfirmed" });
    expect(row(f.db, id)).toMatchObject({ state: "indeterminate", evidence: "native_unconfirmed", detail: "legacy_write_unknown" });
    const visible = f.outbox.listForSender(SENDER).find((entry) => entry.outboxId === id);
    expect(visible).toBeDefined();
    expect(publicOutboxEntry(must(visible))).toMatchObject({ outboxId: id, deliveryState: "indeterminate", ackEvidence: "native_unconfirmed" });
    const nonce = must(must(row(f.db, id)).nonce);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] }).acked).toEqual([id]);
    expect(row(f.db, id)?.state).toBe("delivered");
  });

  it("an acknowledgement during the write wins over completion", async () => {
    const f = make();
    const endpoint = await eligible(f);
    f.onWrite = () => {
      const entry = must(f.outbox.listForSender(SENDER)[0]);
      expect(entry.deliveryState).toBe("indeterminate");
      expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id: entry.outboxId, nonce: must(entry.nativeNonce) }] }).acked).toEqual([entry.outboxId]);
    };
    const result = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    expect(result).toMatchObject({ kind: "written", acked: true });
    expect(row(f.db, must(result.outboxIds[0]))?.state).toBe("delivered");
  });

  it("a full write followed by an acknowledgement-window error stays indeterminate without fallback", async () => {
    const f = make({ sleep: () => Promise.reject(new Error("ack wait failed")) });
    const endpoint = await eligible(f);
    await expect(f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint, deliveryId: "ack-wait-error" })).rejects.toThrow("ack wait failed");
    expect(row(f.db, "ack-wait-error")).toMatchObject({ state: "indeterminate", evidence: "native_unconfirmed", detail: "write_in_flight" });
    f.clock.t += 130_000;
    recordActivity(f.db, "Stop", new Date(f.clock.t).toISOString());
    expect(f.inbox.sweep().fallbacks).toEqual([]);
    const nonce = must(must(row(f.db, "ack-wait-error")).nonce);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id: "ack-wait-error", nonce }] }).acked).toEqual(["ack-wait-error"]);
  });

  it("a lost settlement race cannot schedule a fallback", async () => {
    const f = make();
    const endpoint = await eligible(f);
    const result = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    const id = must(result.outboxIds[0]);
    recordActivity(f.db, "Stop", new Date(f.clock.t + 1_000).toISOString());
    f.clock.t += 130_000;
    const settle = vi.spyOn(f.outbox, "settleNative").mockReturnValueOnce(false);
    const sweep = f.inbox.sweep();
    expect(settle).toHaveBeenCalledOnce();
    expect(sweep.fallbacks).toEqual([]);
    expect(sweep.settled).toEqual([]);
    expect(row(f.db, id)?.state).toBe("sending");
  });

  it("nothing written → no row is left behind and the caller uses tmux", async () => {
    const f = make();
    const endpoint = await eligible(f);
    f.writeResult = "none";
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    expect(res).toMatchObject({ kind: "fallback", reason: "socket_write_failed" });
    expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({ n: 0 });
  });

  it("a partial write → indeterminate, native_unconfirmed / write_partial, never re-sent by the sweeper", async () => {
    const f = make();
    const endpoint = await eligible(f);
    f.writeResult = "partial";
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    expect(res).toMatchObject({ kind: "written", write: "partial", acked: false });
    expect(row(f.db, must(res.outboxIds[0]))).toMatchObject({ state: "indeterminate", path: "native", evidence: "native_unconfirmed", detail: "write_partial" });
    f.clock.t += 3_600_000;
    expect(f.inbox.sweep().fallbacks).toEqual([]);
  });

  it("a throwing socket write is unknown and never falls back to another write", async () => {
    const f = make({ write: () => Promise.reject(new Error("socket outcome unknown")) });
    const endpoint = await eligible(f);
    const result = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint });
    expect(result).toMatchObject({ kind: "written", write: "partial", acked: false });
    expect(row(f.db, must(result.outboxIds[0]))).toMatchObject({ state: "indeterminate", path: "native", evidence: "native_unconfirmed" });
    expect(f.inbox.sweep().fallbacks).toEqual([]);
  });

  it("a failed partial-write settlement cannot trigger a second transport", async () => {
    const f = make();
    const endpoint = await eligible(f);
    f.writeResult = "partial";
    vi.spyOn(f.outbox, "settleNative").mockImplementation(() => { throw new Error("settlement unavailable"); });
    await expect(f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint, deliveryId: "partial-settle" })).rejects.toThrow("settlement unavailable");
    expect(f.writes).toHaveLength(1);
    expect(row(f.db, "partial-settle")).toMatchObject({ state: "indeterminate", path: "native", evidence: "native_unconfirmed", detail: "write_in_flight" });
    expect(f.inbox.sweep().fallbacks).toEqual([]);
  });

  it("a failed ack wait after a socket write never falls back to another write", async () => {
    const f = make({ sleep: () => Promise.reject(new Error("ack wait failed")) });
    const endpoint = await eligible(f);
    await expect(f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint, deliveryId: "ack-wait" })).rejects.toThrow("ack wait failed");
    expect(f.writes).toHaveLength(1);
    expect(row(f.db, "ack-wait")).toMatchObject({ state: "indeterminate", path: "native", evidence: "native_unconfirmed", detail: "write_in_flight" });
    expect(f.inbox.sweep().fallbacks).toEqual([]);
  });

  it("a claimed reattempt of a settled id uses its own native attempt row", async () => {
    const f = make();
    const endpoint = await eligible(f);
    const id = f.outbox.record({ messageClass: "content", outboxId: "settled-native", senderSession: SENDER, destinationSession: SEAT, body: "hello" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), SEAT)).outboxId;
    f.outbox.markDelivered(id);
    const deliveryCustody = must(f.outbox.claimDelivery([id]));
    const result = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint, deliveryId: id, deliveryCustody });
    expect(result.outboxIds).toEqual([`${id}.r1`]);
    f.outbox.releaseDelivery(deliveryCustody);
    expect(f.outbox.getById(id)?.deliveryState).toBe("delivered");
    expect(f.outbox.getById(`${id}.r1`)?.deliveryState).toBe("sending");
  });

  it("committed wake rows are adopted (one marker each); nothing written returns them to sending, unlabelled", async () => {
    const f = make();
    const endpoint = await eligible(f);
    const ids = ["w1", "w2"].map((s) => f.outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}${s}`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}${s}`), senderSession: "queue@system", destinationSession: SEAT, body: s }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), SEAT)).outboxId);
    const deliveryCustody = must(f.outbox.claimDelivery(ids, "wake"));
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "queue@system", text: "w1\nw2", endpoint, committedOutboxIds: ids, deliveryCustody });
    expect(res.outboxIds).toEqual(ids);
    expect(parseNativeMarkers(contentOf(must(f.writes[0]))).map((m) => m.id)).toEqual(ids);
    expect(new Set(parseNativeMarkers(contentOf(must(f.writes[0]))).map((m) => m.nonce)).size).toBe(2);
    const f2 = make();
    const endpoint2 = await eligible(f2);
    const ids2 = ["w3"].map((s) => f2.outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}${s}`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}${s}`), senderSession: "queue@system", destinationSession: SEAT, body: s }, targetNodeAtAdmission(new DbSeatDirectory(f2.db, new SqliteSessionRecords(f2.db)), SEAT)).outboxId);
    const deliveryCustody2 = must(f2.outbox.claimDelivery(ids2, "wake"));
    f2.writeResult = "none";
    await f2.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "queue@system", text: "w3", endpoint: endpoint2, committedOutboxIds: ids2, deliveryCustody: deliveryCustody2 });
    expect(row(f2.db, must(ids2[0]))).toMatchObject({ state: "sending", path: null, evidence: null, nonce: null });
  });

  it("a committed group refuses atomically when its second row is already native", async () => {
    const f = make(); const endpoint = await eligible(f);
    const ids = ["group-first", "group-second"];
    for (const id of ids) f.outbox.record({ messageClass: "content", outboxId: id, senderSession: SENDER, destinationSession: SEAT, body: id }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), SEAT));
    const custody = must(f.outbox.claimDelivery(ids, "wake"));
    expect(f.outbox.claimNative(must(ids[1]), "a".repeat(24), "2001-02-03T04:05:06.000Z", null, custody)).toBe(true);
    await expect(f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "group", endpoint, committedOutboxIds: ids, deliveryCustody: custody })).rejects.toThrow("native: row group-second is not claimable");
    expect(row(f.db, must(ids[0]))).toMatchObject({ state: "sending", path: null, nonce: null });
    expect(row(f.db, must(ids[1]))).toMatchObject({ state: "indeterminate", path: "native", nonce: "a".repeat(24) });
    expect(f.writes).toHaveLength(0);
  });

  it("a held (retained) or retired id is refused, so the caller keeps today's path (its readback sends nothing)", async () => {
    const f = make();
    const endpoint = await eligible(f);
    const binding = { nodeId: mintNodeId("node-a"), session: SEAT, occupant: null, pane: null };
    const id = f.outbox.retain({ messageClass: "content", outboxId: "guard-watchdog-1", daemonIdAuthority: daemonOutboxIdAuthority("guard-watchdog-1"), senderSession: "watchdog@system", destinationSession: SEAT, body: "x" }, binding).outboxId;
    const beforeWrite = vi.fn();
    await expect(f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "x", endpoint, deliveryId: id, beforeWrite })).rejects.toThrow(/not claimable/);
    f.outbox.retire(id, binding.nodeId, "operator@rig1", "done");
    await expect(f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "x", endpoint, deliveryId: id })).rejects.toThrow(/not claimable/);
    expect(f.writes).toHaveLength(0);
    expect(beforeWrite).not.toHaveBeenCalled();
  });
});

describe("ack: only the matching native row, at the hooking seat (R2); late duplicates are blocked (R4)", () => {
  async function pending(f: Fake) {
    await register(f);
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    const id = must(res.outboxIds[0]);
    return { id, nonce: must(must(row(f.db, id)).nonce) };
  }

  it("a wrong nonce (a quoted or forwarded marker) acks nothing and blocks nothing", async () => {
    const f = make(); const { id } = await pending(f);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce: "f".repeat(24) }] })).toEqual({ acked: [], block: false });
    expect(row(f.db, id)?.state).toBe("sending");
  });

  it("the right marker at ANOTHER seat acks nothing", async () => {
    const f = make(); const { id, nonce } = await pending(f);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-b"), sessionName: mintSessionName(SENDER), markers: [{ id, nonce }] })).toEqual({ acked: [], block: false });
  });

  it("the right marker at the seat acks once; a second copy is blocked as a duplicate", async () => {
    const f = make(); const { id, nonce } = await pending(f);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [id], block: false });
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [], block: true });
  });

  it("a copy arriving while its tmux fallback is in flight is blocked", async () => {
    const f = make(); const { id, nonce } = await pending(f);
    f.outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed" });
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] }).block).toBe(true);
  });
  it("rearming a refused fallback does not overwrite a concurrently settled row", async () => {
    const f = make(); const { id } = await pending(f);
    expect(f.outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed" })).toBe(true);
    expect(f.outbox.settleFallback(id, "delivered", { path: "tmux", evidence: "render_verified" })).toBe(true);
    expect(f.outbox.settleFallback(id, "sending", { path: "native", evidence: "native_written" })).toBe(false);
    expect(row(f.db, id)?.state).toBe("delivered");
  });

  it("a copy arriving after the tmux fallback FAILED is the delivery: acked, not blocked", async () => {
    const f = make(); const { id, nonce } = await pending(f);
    f.outbox.settleNative(id, "failed", { path: "native", evidence: "native_unconfirmed" });
    f.outbox.settleFallback(id, "failed", { path: "tmux", evidence: "send_failed", detail: "target_needs_input" });
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [id], block: false });
    expect(row(f.db, id)).toMatchObject({ state: "delivered", path: "native", evidence: "native_hook_delivered" });
  });

  it("a prompt with one new and one duplicate marker is let through (not every marker is a duplicate)", async () => {
    const f = make(); const a = await pending(f); const b = await pending(f);
    f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [a] });
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [a, b] })).toEqual({ acked: [b.id], block: false });
  });
});

describe("sweep: the deadline rule (R3)", () => {
  async function pending(f: Fake) {
    await register(f);
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    return must(res.outboxIds[0]);
  }
  const at = (f: Fake, ms: number) => new Date(f.clock.t + ms).toISOString();

  it("does not fall back to a different node that now answers the same seat name", async () => {
    const f = make(); const id = await pending(f);
    f.db.prepare("UPDATE outbox_entries SET target_node_id = 'removed-node' WHERE outbox_id = ?").run(id);
    recordActivity(f.db, "Stop", at(f, 5_000));
    f.clock.t += 130_000;
    expect(f.inbox.sweep().fallbacks).toEqual([]);
    expect(row(f.db, id)).toMatchObject({ state: "indeterminate", evidence: "target_replaced" });
  });

  it("settles indeterminate with seat_gone when its seat was removed from a live rig (workspaces-k5id)", async () => {
    const f = make({ seatDirectory: { fate: () => ({ kind: "gone" as const, reason: "seat dev-a@rig1 was removed from rig rig1", removedFromRig: "rig1" }) } }); const id = await pending(f);
    recordActivity(f.db, "Stop", at(f, 5_000));
    f.clock.t += 130_000;
    expect(f.inbox.sweep()).toEqual({ fallbacks: [], settled: [{ outboxId: id, state: "indeterminate", evidence: "seat_gone" }] });
    expect(row(f.db, id)).toMatchObject({ state: "indeterminate", evidence: "seat_gone" });
  });

  it("waits when its seat name is ambiguous: no fallback, nothing settled", async () => {
    const f = make({ seatDirectory: { fate: () => ({ kind: "ambiguous" as const }) } }); const id = await pending(f);
    f.db.prepare("UPDATE outbox_entries SET target_node_id = NULL, target_node_recorded = 1 WHERE outbox_id = ?").run(id);
    recordActivity(f.db, "Stop", at(f, 5_000));
    f.clock.t += 130_000;
    expect(f.inbox.sweep()).toEqual({ fallbacks: [], settled: [] });
    expect(row(f.db, id)?.state).toBe("sending");
  });

  it("before the deadline nothing moves, even after a boundary", async () => {
    const f = make(); const id = await pending(f);
    recordActivity(f.db, "Stop", at(f, 5_000));
    f.clock.t += 60_000;
    expect(f.inbox.sweep()).toEqual({ fallbacks: [], settled: [] });
    expect(row(f.db, id)?.state).toBe("sending");
  });

  it("past the deadline with NO boundary since the write, the row waits (it may still be queued) and is never re-sent", async () => {
    const f = make(); const id = await pending(f);
    recordActivity(f.db, "Stop", at(f, -5_000)); // a boundary BEFORE the write does not count
    f.clock.t += 300_000;
    expect(f.inbox.sweep().fallbacks).toEqual([]);
    expect(row(f.db, id)?.state).toBe("sending");
  });

  it("past the HARD deadline with no boundary → indeterminate, no_boundary_by_hard_deadline, no fallback", async () => {
    const f = make(); const id = await pending(f);
    f.clock.t += 1_800_000;
    expect(f.inbox.sweep().fallbacks).toEqual([]);
    expect(row(f.db, id)).toMatchObject({ state: "indeterminate", evidence: "native_unconfirmed", detail: "no_boundary_by_hard_deadline" });
  });

  it("a boundary since the write and the marker IN the transcript → delivered, native_transcript (the ack was lost), no fallback", async () => {
    const f = make(); const id = await pending(f);
    recordActivity(f.db, "Stop", at(f, 5_000));
    f.files.set(TRANSCRIPT, `{"type":"user","message":{"content":"hello\\n\\n${nativeMarker(id, must(must(row(f.db, id)).nonce))}"}}`);
    f.clock.t += 130_000;
    const r = f.inbox.sweep();
    expect(r.fallbacks).toEqual([]);
    expect(row(f.db, id)).toMatchObject({ state: "delivered", path: "native", evidence: "native_transcript" });
  });

  it("a boundary since the write and NO marker in the transcript → failed native_unconfirmed, returned for the tmux path", async () => {
    const f = make(); const id = await pending(f);
    recordActivity(f.db, "UserPromptSubmit", at(f, 5_000));
    f.files.set(TRANSCRIPT, "unrelated");
    f.clock.t += 130_000;
    const r = f.inbox.sweep();
    expect(r.fallbacks).toEqual([{ outboxId: id, outboxIds: [id], sessionName: SEAT, senderSession: SENDER, body: "hello", auditPointer: null, wake: false }]);
    expect(row(f.db, id)).toMatchObject({ state: "failed", evidence: "native_unconfirmed", detail: "boundary_without_ack" });
    // a second sweep does not return it again
    expect(f.inbox.sweep().fallbacks).toEqual([]);
  });

  it("a PostToolUse is not a boundary (the queued message is taken right after it, measured)", async () => {
    const f = make(); const id = await pending(f);
    recordActivity(f.db, "PostToolUse", at(f, 5_000));
    f.clock.t += 300_000;
    expect(f.inbox.sweep().fallbacks).toEqual([]);
    expect(row(f.db, id)?.state).toBe("sending");
  });

  it("works from the database alone: a fresh inbox (a daemon restart) settles rows the old one wrote", async () => {
    const f = make(); const id = await pending(f);
    recordActivity(f.db, "Stop", at(f, 5_000));
    f.clock.t += 130_000;
    const restarted = new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, seatDirectory: new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), eventLog: new SqliteRigEventLog(f.db), endpoints: new SqliteNativeEndpoints(f.db), sessionNames: new SqliteSessionNameLookup(f.db), outbox: new OutboxHandler(f.db), enabled: () => true, panePid: () => Promise.resolve(100),
      listProcesses: () => Promise.resolve(f.procs), socketExists: () => true, write: () => Promise.resolve("all"), fileIncludes: () => false,
      probeBinary: () => Promise.resolve(f.probe), liveGeneration: () => "gen-1", clock: clockFromDate(() => new Date(f.clock.t)) });
    expect(restarted.sweep().fallbacks.map((x) => x.outboxId)).toEqual([id]);
  });

  it("refuses, at construction, an event log that writes through another connection than the inbox's own", () => {
    const other = createDb();
    const f = make();
    expect(() => { assertNativeInboxConnections(f.db, { sessionNames: new SqliteSessionNameLookup(f.db), eventLog: new SqliteRigEventLog(other), outbox: f.outbox }); }).toThrow(/same database connection/);
    other.close();
  });
});

// Review F1 (blocking): a late native copy of an `indeterminate` row is the delivery, never a duplicate to block.
describe("review F1: a late copy of an indeterminate row is acked, not blocked", () => {
  async function written(f: Fake, write: "all" | "partial" = "all") {
    await register(f);
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    f.writeResult = write;
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    return { id: must(res.outboxIds[0]), nonce: must(must(row(f.db, must(res.outboxIds[0]))).nonce) };
  }

  it("indeterminate after the hard deadline (the seat parked at a prompt > 30 min), then taken: acked, delivered (late)", async () => {
    const f = make(); const { id, nonce } = await written(f);
    f.clock.t += 1_800_000;
    f.inbox.sweep();
    expect(row(f.db, id)?.state).toBe("indeterminate"); // positive control: the cause happened
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [id], block: false });
    expect(row(f.db, id)).toMatchObject({ state: "delivered", evidence: "native_hook_delivered", detail: "late, after indeterminate (no_boundary_by_hard_deadline)" });
  });

  it("indeterminate after a partial write, then taken: acked, delivered (late)", async () => {
    const f = make(); const { id, nonce } = await written(f, "partial");
    expect(row(f.db, id)?.state).toBe("indeterminate");
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }] })).toEqual({ acked: [id], block: false });
    expect(row(f.db, id)?.state).toBe("delivered");
  });

  it("the same prompt's hook running twice is one delivery (not a self-block); another prompt with it is a duplicate", async () => {
    const f = make(); const { id, nonce } = await written(f);
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }], promptId: "p-1" })).toEqual({ acked: [id], block: false });
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }], promptId: "p-1" })).toEqual({ acked: [id], block: false });
    expect(f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id, nonce }], promptId: "p-2" })).toEqual({ acked: [], block: true });
  });
});

describe("review F2 at the inbox: a repeated delivery id", () => {
  async function endpoint(f: Fake) {
    await register(f);
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    return e.endpoint;
  }

  it("while the first native write awaits its ack, a repeat coalesces: nothing is written again", async () => {
    const f = make(); const ep = await endpoint(f);
    const first = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "wake", endpoint: ep, deliveryId: "guard-watchdog-job1" });
    const again = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "wake", endpoint: ep, deliveryId: "guard-watchdog-job1" });
    expect([first.kind, again.kind, again.outboxIds, f.writes.length]).toEqual(["written", "pending", ["guard-watchdog-job1"], 1]);
  });

  it("after the first settled, a repeat is a new attempt with its own row (<id>.r1) and is written natively", async () => {
    const f = make(); const ep = await endpoint(f);
    await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "wake", endpoint: ep, deliveryId: "guard-watchdog-job1" });
    const first = must(row(f.db, "guard-watchdog-job1"));
    f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id: "guard-watchdog-job1", nonce: must(first.nonce) }] });
    const again = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "wake", endpoint: ep, deliveryId: "guard-watchdog-job1" });
    expect([again.kind, again.outboxIds, f.writes.length]).toEqual(["written", ["guard-watchdog-job1.r1"], 2]);
    expect(row(f.db, "guard-watchdog-job1.r1")).toMatchObject({ state: "sending", path: "native", evidence: "native_written" });
    expect(f.db.prepare("SELECT message_id AS m FROM outbox_entries WHERE outbox_id = 'guard-watchdog-job1.r1'").get()).toEqual({ m: "guard-watchdog-job1" }); // the attempt keeps the message's id
    // D4: a second repeat after .r1 settled is .r2, not .r1 again
    f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [{ id: "guard-watchdog-job1.r1", nonce: must(must(row(f.db, "guard-watchdog-job1.r1")).nonce) }] });
    const third = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "watchdog@system", text: "wake", endpoint: ep, deliveryId: "guard-watchdog-job1" });
    expect([third.kind, third.outboxIds, f.writes.length]).toEqual(["written", ["guard-watchdog-job1.r2"], 3]);
  });
});

describe("review N3 and N5", () => {
  it("N3: after a /clear moved the seat to a new transcript, the marker is still found in the transcript of the write", async () => {
    const f = make(); await register(f);
    const e = await f.inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    const id = must(res.outboxIds[0]);
    f.files.set(TRANSCRIPT, `...${nativeMarker(id, must(must(row(f.db, id)).nonce))}...`);
    await f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: SOCK, transcriptPath: "/fake/after-clear.jsonl", claudePid: 4242, execPath: "/bin/claude" });
    recordActivity(f.db, "Stop", new Date(f.clock.t + 5_000).toISOString());
    f.clock.t += 130_000;
    expect(f.inbox.sweep().fallbacks).toEqual([]);
    expect(row(f.db, id)).toMatchObject({ state: "delivered", evidence: "native_transcript" });
  });

  it("N5: a socket named for another pid than the endpoint's claude → tmux", async () => {
    const f = make();
    await f.inbox.registerEndpoint({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), generation: "gen-1", socketPath: "/tmp/cc-socks/9999.sock", transcriptPath: TRANSCRIPT, claudePid: 4242, execPath: "/bin/claude" });
    f.sockets.add("/tmp/cc-socks/9999.sock");
    expect(await f.inbox.eligibility(SEAT)).toEqual({ ok: false, reason: "socket_pid_mismatch" });
  });
});

describe("settlement notifications (review F3 and the R3 notice)", () => {
  async function pending(f: Fake) {
    await register(f);
    const e = await f.inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    return { id: must(res.outboxIds[0]), nonce: must(must(row(f.db, must(res.outboxIds[0]))).nonce) };
  }

  it("each settlement is reported once, with its kind", async () => {
    const f = make();
    const a = await pending(f);
    f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [a] });
    f.inbox.ack({ nodeId: mintNodeId("node-a"), sessionName: mintSessionName(SEAT), markers: [a] }); // duplicate: no second report
    const b = await pending(f);
    f.clock.t += 1_800_000;
    f.inbox.sweep();
    f.inbox.sweep();
    const c = await pending(f);
    recordActivity(f.db, "Stop", new Date(f.clock.t + 1_000).toISOString());
    f.clock.t += 130_000;
    f.inbox.sweep();
    expect(f.settled).toEqual([
      { id: a.id, kind: "delivered", detail: null },
      { id: b.id, kind: "unconfirmed", detail: "no_boundary_by_hard_deadline" },
      { id: c.id, kind: "failing_over", detail: "boundary_without_ack" },
    ]);
  });

  it("D12: a partial write is reported unconfirmed (write_partial), once", async () => {
    const f = make(); await register(f);
    const e = await f.inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    f.writeResult = "partial";
    const res = await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    f.clock.t += 3_600_000;
    f.inbox.sweep();
    expect(f.settled).toEqual([{ id: res.outboxIds[0], kind: "unconfirmed", detail: "write_partial" }]);
  });
});

// OF-181 N2: which binary path is probed when the pid and the relay both offer one.
describe("OF-181 N2: the pid-derived binary beats the relay's", () => {
  const passing = { version: "2.1.314", literal: true, replacedSinceStart: false };
  it("both offered → the path found from the pid is probed and recorded, never the relay's", async () => {
    const probed: string[] = [];
    const f = make({ resolveExecPath: () => Promise.resolve("/from-pid/claude"), probeBinary: (p) => { probed.push(p); return Promise.resolve(passing); } });
    const r = await register(f, { execPath: "/from-relay/claude" });
    expect([r?.execPath, probed]).toEqual(["/from-pid/claude", ["/from-pid/claude"]]);
  });
  it("the pid gives none (null) → the relay's path is the fallback", async () => {
    const probed: string[] = [];
    const f = make({ resolveExecPath: () => Promise.resolve(null), probeBinary: (p) => { probed.push(p); return Promise.resolve(passing); } });
    const r = await register(f, { execPath: "/from-relay/claude" });
    expect([r?.execPath, probed]).toEqual(["/from-relay/claude", ["/from-relay/claude"]]);
  });
  it("the pid lookup throws → the relay's path is the fallback", async () => {
    const probed: string[] = [];
    const f = make({ resolveExecPath: () => Promise.reject(new Error("lsof failed")), probeBinary: (p) => { probed.push(p); return Promise.resolve(passing); } });
    const r = await register(f, { execPath: "/from-relay/claude" });
    expect([r?.execPath, probed]).toEqual(["/from-relay/claude", ["/from-relay/claude"]]);
  });
});

// OF-181 N3: the ack window's default.
describe("OF-181 N3: the default ack window is 1.5 s", () => {
  it("with no ackWindowMs given, a send waits for its ack 1500 ms (the CLI request is 5 s)", async () => {
    const waits: number[] = [];
    const f = make({ ackWindowMs: undefined, sleep: (ms) => { waits.push(ms);  return Promise.resolve(); } });
    await register(f);
    const e = await f.inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    expect(waits).toEqual([1_500]);
  });
});

// OF-180 N7: a wake group that fails over is resent once, as the text it was written as.
describe("OF-180 N7: a wake group's tmux fallback is one message", () => {
  type Eligible = Extract<Awaited<ReturnType<ClaudeNativeInbox["eligibility"]>>, { ok: true }>;
  async function wakeGroup(f: Fake, names: string[], sender: string, eligibleFor: Eligible) {
    const ids = names.map((s) => f.outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}${s}`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}${s}`), senderSession: sender, destinationSession: SEAT, body: s }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), SEAT)).outboxId);
    const deliveryCustody = must(f.outbox.claimDelivery(ids, "wake"));
    await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: sender, text: names.join("\n"), endpoint: eligibleFor.endpoint, committedOutboxIds: ids, deliveryCustody });
    return ids;
  }
  async function eligibleFor(f: Fake): Promise<Eligible> {
    const e = await f.inbox.eligibility(SEAT);
    if (!e.ok) throw new Error(e.reason);
    return e;
  }
  it("two rows written together are one fallback (their bodies, one per line); another group and a plain send stay separate", async () => {
    const f = make(); await register(f);
    const plain = must((await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "plain", endpoint: (await eligibleFor(f)).endpoint })).outboxIds[0]);
    const g1 = await wakeGroup(f, ["w1", "w2"], "queue@system", await eligibleFor(f));
    f.clock.t += 2_000;
    const g2 = await wakeGroup(f, ["w3"], "queue@system", await eligibleFor(f));
    recordActivity(f.db, "Stop", new Date(f.clock.t + 3_000).toISOString());
    f.clock.t += 130_000;
    const fallbacks = f.inbox.sweep().fallbacks.sort((a, b) => a.outboxId.localeCompare(b.outboxId));
    expect(fallbacks).toEqual([
      { outboxId: plain, outboxIds: [plain], sessionName: SEAT, senderSession: SENDER, body: "plain", auditPointer: null, wake: false },
      { outboxId: g1[0], outboxIds: g1, sessionName: SEAT, senderSession: "queue@system", body: "w1\nw2", auditPointer: null, wake: true },
      { outboxId: g2[0], outboxIds: g2, sessionName: SEAT, senderSession: "queue@system", body: "w3", auditPointer: null, wake: true },
    ]);
    for (const id of [plain, ...g1, ...g2]) expect(row(f.db, id)).toMatchObject({ state: "failed", evidence: "native_unconfirmed" });
  });
  // OF-190: only wake rows merge. Two ordinary sends to one seat from one sender with one write time (same clock tick)
  // are two messages; merging them would resend them as one text and settle both rows on one send.
  it("two plain rows with the same destination, sender and write time stay two fallbacks", async () => {
    const f = make(); await register(f);
    const e = await eligibleFor(f);
    const one = must((await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "first", endpoint: e.endpoint })).outboxIds[0]);
    const two = must((await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "second", endpoint: e.endpoint })).outboxIds[0]);
    const writtenAt = (id: string) => (f.db.prepare("SELECT native_written_at AS at FROM outbox_entries WHERE outbox_id = ?").get(id) as { at: string | null }).at;
    expect(writtenAt(one)).not.toBeNull();
    expect(writtenAt(one)).toBe(writtenAt(two)); // the premise: one write time
    recordActivity(f.db, "Stop", new Date(f.clock.t + 3_000).toISOString());
    f.clock.t += 130_000;
    const fallbacks = f.inbox.sweep().fallbacks.sort((a, b) => a.body.localeCompare(b.body));
    expect(fallbacks.map((x) => [x.outboxIds.length, x.body, x.wake])).toEqual([[1, "first", false], [1, "second", false]]);
    expect(new Set(fallbacks.flatMap((x) => x.outboxIds))).toEqual(new Set([one, two]));
  });
  // OF-190: the resend text must read in the order the wake was written (staging order), not in outbox-id string order,
  // where "blocker-10" sorts before "blocker-9". A resent wake that lists a later blocker first misleads the seat.
  it("a wake group resent over tmux reads in the order it was written, not in id order (blocker-9 before blocker-10)", async () => {
    const f = make(); await register(f);
    const e = await eligibleFor(f);
    const staged = ["blocker-9", "blocker-10", "blocker-11"]; // staged (and written) in this order
    const ids = staged.map((s) => f.outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}${s}`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}${s}`), senderSession: "queue@system", destinationSession: SEAT, body: s }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), SEAT)).outboxId);
    const deliveryCustody = must(f.outbox.claimDelivery(ids, "wake"));
    await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "queue@system", text: staged.join("\n"), endpoint: e.endpoint, committedOutboxIds: ids, deliveryCustody });
    recordActivity(f.db, "Stop", new Date(f.clock.t + 3_000).toISOString());
    f.clock.t += 130_000;
    const fallbacks = f.inbox.sweep().fallbacks;
    expect(fallbacks.map((x) => [x.outboxIds, x.body])).toEqual([[ids, "blocker-9\nblocker-10\nblocker-11"]]);
  });
  // OF-190 (unsettled claim, now measured): two wake groups to one seat from one sender written in the same millisecond
  // carry the same (destination, sender, write time). Nothing stored tells the groups apart, so they come back as ONE
  // fallback holding both texts in write order, and every row of both settles on that one send. Nothing is lost or
  // reordered across groups; the two sends become one message. Telling them apart needs a stored group id (a migration).
  it("two wake groups written in the same millisecond come back as one fallback, both texts in write order, every row settled", async () => {
    const f = make(); await register(f);
    const e = await eligibleFor(f);
    const g1 = await wakeGroup(f, ["w1", "w2"], "queue@system", e);
    const g2 = await wakeGroup(f, ["w3"], "queue@system", e); // clock not advanced: the same write time
    recordActivity(f.db, "Stop", new Date(f.clock.t + 3_000).toISOString());
    f.clock.t += 130_000;
    const fallbacks = f.inbox.sweep().fallbacks;
    expect(fallbacks.map((x) => [x.outboxIds, x.body])).toEqual([[[...g1, ...g2], "w1\nw2\nw3"]]);
  });
  // workspaces-pocg.15.1: the group key is the stored write time as text (it was before the Instant); the same moment written in two forms is two groups.
  it("two wake groups of one moment stored in two text forms stay two fallbacks (the key is the stored text)", async () => {
    const f = make(); await register(f);
    const e = await eligibleFor(f);
    const g1 = await wakeGroup(f, ["w1"], "queue@system", e);
    const g2 = await wakeGroup(f, ["w2"], "queue@system", e); // clock not advanced: the same moment
    const at = (f.db.prepare("SELECT native_written_at AS at FROM outbox_entries WHERE outbox_id = ?").get(g2[0]) as { at: string }).at;
    expect(at).toMatch(/\.000Z$/); // a whole second, so SQLite's own UTC text (no fraction: what datetime('now') writes) names the same moment
    f.db.prepare("UPDATE outbox_entries SET native_written_at = ? WHERE outbox_id = ?").run(at.replace("T", " ").replace(/\.000Z$/, ""), g2[0]);
    recordActivity(f.db, "Stop", new Date(f.clock.t + 3_000).toISOString());
    f.clock.t += 130_000;
    expect(f.inbox.sweep().fallbacks.map((x) => x.outboxIds).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([g1, g2]);
  });
  it("wake rows of one write time but another sender are not merged", async () => {
    const f = make(); await register(f);
    const a = await wakeGroup(f, ["a1"], "queue@system", await eligibleFor(f));
    const b = await wakeGroup(f, ["b1"], "watchdog@system", await eligibleFor(f));
    recordActivity(f.db, "Stop", new Date(f.clock.t + 3_000).toISOString());
    f.clock.t += 130_000;
    expect(f.inbox.sweep().fallbacks.map((x) => x.outboxIds)).toEqual([a, b]);
  });
  it("wake rows of one write time and sender for different seats are not merged", async () => {
    const f = make(); await register(f);
    const e = await eligibleFor(f);
    const mk = (id: string, dest: string) => f.outbox.record({ messageClass: "content", outboxId: `${WAKE_INTENT_PREFIX}${id}`, daemonIdAuthority: daemonOutboxIdAuthority(`${WAKE_INTENT_PREFIX}${id}`), senderSession: "queue@system", destinationSession: dest, body: id }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), dest)).outboxId;
    const a = mk("a1", SEAT); const b = mk("b1", SENDER); // SENDER is a second running claude seat (node-b)
    const custodyA = must(f.outbox.claimDelivery([a], "wake")); const custodyB = must(f.outbox.claimDelivery([b], "wake"));
    await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: "queue@system", text: "a1", endpoint: e.endpoint, committedOutboxIds: [a], deliveryCustody: custodyA });
    await f.inbox.deliver({ messageClass: "content", sessionName: SENDER, senderSession: "queue@system", text: "b1", endpoint: e.endpoint, committedOutboxIds: [b], deliveryCustody: custodyB });
    const stop = new Date(f.clock.t + 3_000).toISOString();
    for (const node of ["node-a", "node-b"]) {
      f.db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('rig-1', ?, 'agent.activity', ?)")
        .run(node, JSON.stringify({ type: "agent.activity", activity: { rawEvent: "Stop", eventAt: stop, state: "idle", evidenceSource: "runtime_hook" } }));
    }
    f.clock.t += 130_000;
    expect(f.inbox.sweep().fallbacks.map((x) => [x.sessionName, x.outboxIds])).toEqual([[SEAT, [a]], [SENDER, [b]]]);
  });
});

// OF-180 N2: a native row that sits unacked with no boundary is named once (a managed override would look like this).
describe("OF-180 N2: a stalled native row is named once", () => {
  async function stalled(over?: Partial<NativeInboxDeps>) {
    const calls: { id: string; ageMs: number }[] = [];
    const f = make({ onStalled: (r, ageMs) => { calls.push({ id: r.outboxId, ageMs }); }, ...over });
    await register(f);
    const e = await f.inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    const id = must((await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint })).outboxIds[0]);
    return { f, calls, id };
  }
  it("not before the deadline; once past it with no boundary, with the row's age; not again on the next sweep", async () => {
    const { f, calls, id } = await stalled();
    f.clock.t += 60_000; f.inbox.sweep();
    expect(calls).toEqual([]);
    f.clock.t += 70_000; f.inbox.sweep(); f.inbox.sweep();
    expect(calls).toEqual([{ id, ageMs: 130_000 }]);
    expect(row(f.db, id)?.state).toBe("sending"); // naming it settles nothing
  });
  it("not when the seat has had a boundary (that row fails over instead), nor once the hard deadline settles it", async () => {
    const a = await stalled();
    recordActivity(a.f.db, "Stop", new Date(a.f.clock.t + 1_000).toISOString());
    a.f.clock.t += 130_000; a.f.inbox.sweep();
    expect(a.calls).toEqual([]);
    const b = await stalled();
    b.f.clock.t += 1_800_000; b.f.inbox.sweep();
    expect(b.calls).toEqual([]);
  });
  it("a callback that throws does not stop the sweep", async () => {
    const f = make({ onStalled: () => { throw new Error("log failed"); } });
    await register(f);
    const e = await f.inbox.eligibility(SEAT); if (!e.ok) throw new Error(e.reason);
    await f.inbox.deliver({ messageClass: "content", sessionName: SEAT, senderSession: SENDER, text: "hello", endpoint: e.endpoint });
    f.clock.t += 130_000;
    expect(() => f.inbox.sweep()).not.toThrow();
  });
});

describe("native sender resolves the newest running session", () => {
  it("keeps creation-time ordering and does not let a newer stopped row mask a running sender", () => {
    const f = make();
    f.db.prepare("UPDATE sessions SET created_at='2026-01-01' WHERE id='s-node-b'").run();
    f.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-x','rig-1','other.terminal','terminal')").run();
    f.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('z-node-x','node-x',?,'running','2025-01-01')").run(SENDER);
    expect(f.inbox.isNativeSender(SENDER)).toBe(true);
    f.db.prepare("UPDATE sessions SET created_at='2026-06-01' WHERE id='z-node-x'").run();
    expect(f.inbox.isNativeSender(SENDER)).toBe(false);
    f.db.prepare("UPDATE sessions SET status='stopped' WHERE id='z-node-x'").run();
    expect(f.inbox.isNativeSender(SENDER)).toBe(true);
  });

  it("resolves a native sender with one session-name lookup read (workspaces-39r49 L189/L192)", () => {
    const f = make();
    const lookup = new SqliteSessionNameLookup(f.db);
    const readSpy = vi.spyOn(lookup, "newestRunningSeat");
    const inbox = new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, clock: systemClock,
      seatDirectory: new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)),
      eventLog: new SqliteRigEventLog(f.db),
      endpoints: new SqliteNativeEndpoints(f.db),
      sessionNames: lookup,
      outbox: f.outbox,
      enabled: () => true,
      panePid: () => Promise.resolve(f.panePid),
      listProcesses: () => Promise.resolve(f.procs),
      socketExists: (p) => f.sockets.has(p),
      write: () => Promise.resolve("all"),
      fileIncludes: () => false,
      probeBinary: () => Promise.resolve(f.probe),
      liveGeneration: () => f.liveGen,
    });
    expect(inbox.isNativeSender(SENDER)).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).toHaveBeenCalledWith(SENDER);
  });
});
