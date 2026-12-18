import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-ja6y: the idle-seat alert end to end, with a REAL QueueRepository, topology, node inventory and AgentActivityStore (the notifier is the
// OF-286 pattern: injected inventory and queue, a single-flight tick, a queue item from daemon@kernel to the rig's Chief of Staff). What the CoS
// receives is counted as queue ROWS. Claude Code seats record their own hook vocabulary and Pi seats the hook-named events their runner posts; the
// process table is built from the shapes MEASURED on this host (a seat's permanent helpers share its terminal group; a background shell is its own
// session with no controlling terminal).

import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { QueueCreateInput } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { inventoryOfLiveRigsWithActivity } from "../src/domain/seat-lost-health.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { IDLE_SEAT_NOTICE_SOURCE, IdleSeatAlertNotifier, liveStateOf } from "../src/domain/idle-seat-alert-notice.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import { IDLE_SEAT_ALERT_TAG, parseIdleAlertSeats } from "../src/domain/idle-seat-alert.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { SeatActivity } from "../src/domain/types.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

const T0 = Date.parse("2026-11-22T10:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const STARTED = "2026-11-21T00:00:00.000Z";

interface Fixture { db: Database.Database; stop: () => void }
const open: Fixture[] = [];
afterEach(() => { for (const f of open.splice(0)) f.stop(); });

type Runtime = "claude-code" | "pi";
interface SeatSpec { logicalId: string; runtime: Runtime; startup?: "ready" | "pending"; running?: boolean }

function world(seats: SeatSpec[], opts: { minutes?: number; prefixes?: string; ownedWork?: (session: string, nodeId?: string) => number } = {}) {
  const db = createFullTestDb();
  open.push({ db, stop: () => db.close() });
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessions = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const queue = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  // As production wires it (startup.ts): the live occupant generation is the node's current tenure; a carried one is checked against the registry.
  const store = new AgentActivityStore({
    sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, clock: c5ClockFromDate(() => new Date(T0)),
    resolveOccupantGeneration: (nodeId) => sessions.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (nodeId, generation) => sessions.isOccupantGenerationRegistered(nodeId, generation),
  });
  const rig = rigs.createRig("openrig");
  const cos = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
  const cosSession = sessions.registerSession(cos.id, mintSessionName("exec-cos@openrig"));
  forceSessionStatus(sessions, cosSession.id, "running");
  forceStartupStatus(sessions, cosSession.id, "ready", iso(-600));
  const byLogical: Map<string, { nodeId: string; sessionName: string; runtime: Runtime; pane: number }> = new Map();
  byLogical.set("exec.cos", { nodeId: cos.id, sessionName: "exec-cos@openrig", runtime: "claude-code", pane: 1000 });
  seats.forEach((spec, i) => {
    const node = rigs.addNode(rig.id, mintLogicalId(spec.logicalId), { runtime: spec.runtime });
    const sessionName = `${spec.logicalId.replace(".", "-")}@openrig`;
    const session = sessions.registerSession(node.id, mintSessionName(sessionName));
    if (spec.running !== false) forceSessionStatus(sessions, session.id, "running");
    forceStartupStatus(sessions, session.id, spec.startup ?? "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, node.id, "delegates_to");
    byLogical.set(spec.logicalId, { nodeId: node.id, sessionName, runtime: spec.runtime, pane: 20_000 * (i + 1) });
  });

  let clock = T0;
  // A hook carries the emitting occupant's generation (activity-relay.cjs); by default the seat's current one. `generation` overrides it (null = untagged).
  const generationOf = (logicalId: string): string => must(sessions.currentOccupantTenure(mintNodeId(must(byLogical.get(logicalId)).nodeId))).generationUuid;
  const record = (logicalId: string, hookEvent: string, subtype: string | null, minute: number, generation: string | null = generationOf(logicalId)) => {
    const s = must(byLogical.get(logicalId));
    const result = store.recordHookEvent({ runtime: s.runtime, sessionName: s.sessionName, hookEvent, subtype, occurredAt: iso(minute), ...(generation ? { generation } : {}) });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  };
  // The seat is relaunched: a new occupant tenure (a new generation); what the predecessor recorded stays in the node's history.
  const relaunch = (logicalId: string) => { sessions.mintOccupantTenure(mintNodeId(must(byLogical.get(logicalId)).nodeId), "fresh", null); };
  // The pane-motion observation `rig ps` also reads (SeatActivityService): a seat whose terminal is moving is working, whatever its last hook said.
  const motion: Set<string> = new Set();
  const seatActivity = {
    getSeatActivity: (sessionName: string): SeatActivity | null => motion.has(sessionName)
      ? { paneId: sessionName, isActiveWithinWindow: true, silenceWindowSeconds: 30, lastObservedAt: new Date(clock).toISOString(), lastActivityAt: new Date(clock - 5_000).toISOString() }
      : null,
  };
  // The measured shapes: the pane's root (a shell) leads the foreground group; Claude and its helpers are in it; a background shell is its own session.
  const jobs: Map<string, number> = new Map();
  const table = (): NativeProcessRow[] => {
    const rows: NativeProcessRow[] = [];
    for (const [, s] of byLogical) {
      if (s.runtime !== "claude-code") continue;
      const g = s.pane;
      rows.push({ pid: g, ppid: 1, command: "-zsh", executableName: "zsh", pgid: g, tpgid: g, startedAt: STARTED });
      rows.push({ pid: g + 3, ppid: g, command: "claude --dangerously-skip-permissions", executableName: "claude", pgid: g, tpgid: g, startedAt: STARTED });
      rows.push({ pid: g + 10, ppid: g + 3, command: "/home/jima/.local/bin/codebase-memory-mcp", pgid: g, tpgid: g, startedAt: STARTED });
      rows.push({ pid: g + 11, ppid: g + 3, command: "node /home/jima/.local/bin/typescript-language-server --stdio", pgid: g, tpgid: g, startedAt: STARTED });
      for (let j = 0; j < (jobs.get(s.sessionName) ?? 0); j += 1) {
        rows.push({ pid: g + 100 + j * 2, ppid: g + 3, command: "/usr/bin/zsh -c source snapshot.sh && eval 'sleep 90'", pgid: g + 100 + j * 2, tpgid: -1, startedAt: STARTED });
        rows.push({ pid: g + 101 + j * 2, ppid: g + 100 + j * 2, command: "sleep 90", pgid: g + 100 + j * 2, tpgid: -1, startedAt: STARTED });
      }
    }
    return rows;
  };
  const config = { minutes: opts.minutes ?? 20, prefixes: opts.prefixes ?? "build.impl,build.ux,verify." };
  const logs: string[] = [];
  const panePid = new Map([...byLogical.values()].map((s) => [s.sessionName, s.pane]));
  const failCreate = { times: 0 };
  const slowTable: { gate: Promise<void> | null; reads: number } = { gate: null, reads: 0 };
  const inventoryReads = { count: 0 };
  // The test schema may predate the summary column, so what the notifier files is captured at its seam.
  const created: QueueCreateInput[] = [];
  const notifier = new IdleSeatAlertNotifier({
    topology: new SqliteRigTopologyFacts(db),
    queue: {
      create: async (input) => { if (failCreate.times > 0) { failCreate.times -= 1; throw new Error("queue unavailable (fixture)"); } created.push(input); return queue.create(input); },
      getById: (id) => queue.getById(mintQitemId(id)),
    },
    // THE production composition (startup.ts hands the same function the real services); tmux is never reached on its capture-free path.
    inventory: () => { inventoryReads.count += 1; return inventoryOfLiveRigsWithActivity(new SqliteArchivedRigFacts(db), inventoryOver(db), { host: fixedHostEnvironment(),
      tmuxAdapter: new TmuxAdapter(() => Promise.reject(new Error("tmux must not be reached by the capture-free enrichment"))),
      activityStore: store, seatActivity,
    }, { now: () => c1InstantOf(new Date(clock)) }); },
    recentActivity: (nodeId) => store.recentRecorded(nodeId),
    ownedWork: (session, nodeId) => (opts.ownedWork ? opts.ownedWork(session, nodeId) : queue.countOpenFor(session)),
    tmux: { getPanePid: (target) => Promise.resolve(panePid.get(target) ?? null) },
    listProcesses: async () => { slowTable.reads += 1; if (slowTable.gate) await slowTable.gate; return table(); },
    config: () => ({ minutes: config.minutes, seatPrefixes: parseIdleAlertSeats(config.prefixes) }),
    clock: { now: () => c1InstantOf((() => new Date(clock))()) },
    log: (line) => logs.push(line),
  });
  const rows = () => db.prepare("SELECT qitem_id, source_session, destination_session, state, body, tags FROM queue_items WHERE tags LIKE ? ORDER BY ts_created, qitem_id")
    .all(`%"${IDLE_SEAT_ALERT_TAG}"%`) as { qitem_id: string; source_session: string; destination_session: string; state: string; body: string; tags: string }[];
  const seatsOf = () => rows().map((r) => must(/^Seat: (\S+)/m.exec(r.body))[1]);
  const tickAt = async (minute: number) => { clock = T0 + minute * 60_000; await notifier.tick(); };
  return { db, queue, record, relaunch, motion, jobs, config, logs, notifier, rows, seatsOf, created, tickAt, slowTable, inventoryReads, setClock: (minute: number) => { clock = T0 + minute * 60_000; }, failCreate, byLogical };
}

describe("the idle-seat alert, end to end", () => {
  it("tells the CoS, once, that an idle Claude Code builder has been idle with no work: seat, idle since and minutes in the row", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "UserPromptSubmit", null, 0);
    w.record("build.impl4", "PreToolUse", "Bash", 1);
    w.record("build.impl4", "Stop", null, 3);
    await w.tickAt(10);
    expect(w.rows()).toEqual([]); // idle 7 min, below the 20
    await w.tickAt(37);
    expect(w.logs).toEqual([`[idle-seat-alert] told exec-cos@openrig that build-impl4@openrig has been idle 34 min (since ${iso(3)})`]);
    const [row, ...rest] = w.rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ source_session: IDLE_SEAT_NOTICE_SOURCE, destination_session: "exec-cos@openrig", state: "pending" });
    expect(w.created).toHaveLength(1);
    expect(must(w.created[0]).summary).toContain("build-impl4@openrig");
    expect(must(w.created[0]).summary).toContain("34 min");
    expect(must(w.created[0]).nudge).toBeUndefined(); // waking, by the create path's default: an idle seat is worth the CoS's attention
    expect(must(row).body).toContain(`Idle since: ${iso(3)}`);
    expect(must(row).body).toContain("34 min");
    expect(must(row).body).toContain("Background jobs: none running.");
    expect(JSON.parse(must(row).tags)).toEqual(expect.arrayContaining([IDLE_SEAT_ALERT_TAG, `idle-seat:build-impl4@openrig:${iso(3)}`, "rig:openrig"]));
    for (const minute of [38, 60, 200]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1); // once per spell, however many sweeps see it
  });

  it("tells the CoS the same of a Pi reviewer, from the hook-named events its runner posts", async () => {
    const w = world([{ logicalId: "verify.qa", runtime: "pi" }]);
    w.record("verify.qa", "active", "agent_start", 0);
    w.record("verify.qa", "PreToolUse", "bash", 1);
    w.record("verify.qa", "PostToolUse", "bash", 2);
    w.record("verify.qa", "Stop", "agent_end", 5);
    await w.tickAt(40);
    const [row] = w.rows();
    expect(w.rows()).toHaveLength(1);
    expect(must(row).destination_session).toBe("exec-cos@openrig");
    expect(must(row).body).toContain(`Idle since: ${iso(5)}`);
    // a Pi seat's tool commands were not measured: the row says so rather than claiming none
    expect(must(row).body).toContain("Background jobs: not observed for this seat");
  });

  it("a settled alert does not come back: the spell was reported, whatever happened to its row", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    await w.tickAt(30);
    expect(w.rows()).toHaveLength(1);
    w.db.prepare("UPDATE queue_items SET state = 'done' WHERE tags LIKE ?").run(`%"${IDLE_SEAT_ALERT_TAG}"%`);
    await w.tickAt(90);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).state).toBe("done");
  });

  it("the seat's next idle spell is a new alert, beside the first", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    await w.tickAt(30);
    w.record("build.impl4", "UserPromptSubmit", null, 40);
    w.record("build.impl4", "Stop", null, 50);
    await w.tickAt(60);
    expect(w.rows()).toHaveLength(1); // idle only 10 min into its second spell
    await w.tickAt(75);
    expect(w.rows()).toHaveLength(2);
    expect(w.rows().map((r) => must(/Idle since: (\S+)/.exec(r.body))[1])).toEqual([iso(0), iso(50)]);
  });

  it("a builder waiting on its own background job is not alerted although its Stop hook is hours old; another with none is", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }, { logicalId: "build.impl5", runtime: "claude-code" }]);
    for (const seat of ["build.impl4", "build.impl5"]) w.record(seat, "Stop", null, 0);
    w.jobs.set("build-impl4@openrig", 1); // a heavy-run suite in the background
    await w.tickAt(300);
    expect(w.seatsOf()).toEqual(["build-impl5@openrig"]);
    w.jobs.set("build-impl4@openrig", 0); // the suite finishes: the seat is idle again, and its spell began at its Stop
    await w.tickAt(301);
    expect(w.seatsOf().sort()).toEqual(["build-impl4@openrig", "build-impl5@openrig"]);
  });

  it("a seat with queue work addressed to it is not idle", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    await w.queue.create({ sourceSession: "exec-cos@openrig", destinationSession: "build-impl4@openrig", body: "take unit z79g", tags: ["unit"] });
    await w.tickAt(120);
    expect(w.rows()).toEqual([]);
  });

  it("a runner that exited is not an idle seat, and a seat that is not running is not alerted", async () => {
    const w = world([{ logicalId: "verify.qa", runtime: "pi" }, { logicalId: "build.ux", runtime: "claude-code", running: false }, { logicalId: "build.impl4", runtime: "claude-code", startup: "pending" }]);
    w.record("verify.qa", "Stop", "agent_end", 0);
    w.record("verify.qa", "Stop", "pi_exited", 1);
    w.record("build.ux", "Stop", null, 0);
    w.record("build.impl4", "Stop", null, 0);
    await w.tickAt(200);
    expect(w.rows()).toEqual([]);
  });

  it("a seat whose terminal is moving is working whatever its last hook said (the veto reads the production enrichment); a quiet one is not", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }, { logicalId: "build.impl5", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    w.record("build.impl5", "Stop", null, 0);
    w.motion.add("build-impl4@openrig"); // pane motion: the hooks went quiet but the terminal did not
    await w.tickAt(120);
    expect(w.seatsOf()).toEqual(["build-impl5@openrig"]);
    w.motion.delete("build-impl4@openrig"); // it stopped moving: idle again, and its spell began at its Stop
    await w.tickAt(121);
    expect(w.seatsOf().sort()).toEqual(["build-impl4@openrig", "build-impl5@openrig"]);
  });

  it("a seat that asks its human something (a fresh needs_input hook) is not idle: nothing is filed", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    w.record("build.impl4", "PermissionRequest", null, 100);
    await w.tickAt(110);
    expect(w.rows()).toEqual([]);
  });

  // verify-qa2 F1: only the CURRENT occupant's events count.
  it("a relaunched seat is not alerted from its predecessor's untagged Stop (the reviewer's probe)", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0, null); // the old occupant's Stop, untagged, long ago
    w.relaunch("build.impl4");
    w.record("build.impl4", "SessionStart", null, 100); // the new occupant, just started
    await w.tickAt(120);
    expect(w.rows()).toEqual([]);
  });

  it("nor from a predecessor's Stop that carries its own generation", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0); // tagged with the first occupant
    w.relaunch("build.impl4");
    await w.tickAt(120);
    expect(w.rows()).toEqual([]);
  });

  it("the new occupant's own idle Stop does start a spell, dated from that Stop and not from the predecessor's", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0, null);
    w.relaunch("build.impl4");
    w.record("build.impl4", "Stop", null, 90);
    await w.tickAt(120);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).body).toContain(`Idle since: ${iso(90)}`);
  });

  it("watches the seats the settings name, reads them fresh each pass, and is off at 0 minutes", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }, { logicalId: "verify.qa", runtime: "pi" }], { minutes: 0, prefixes: "build.impl" });
    w.record("build.impl4", "Stop", null, 0);
    w.record("verify.qa", "Stop", "agent_end", 0);
    await w.tickAt(120);
    expect(w.rows()).toEqual([]); // off
    w.config.minutes = 20;
    await w.tickAt(121);
    expect(w.seatsOf()).toEqual(["build-impl4@openrig"]); // verify.qa is not in the watched prefixes
    w.config.prefixes = "build.impl,verify.";
    await w.tickAt(122);
    expect(w.rows()).toHaveLength(2); // the set is configurable: a rig can watch its reviewers as well
  });

  // verify-qa2 N1: the alert is off by default, and off means no work: the inventory is not even read.
  it("while the alert is off (no minutes, or no seats named) a pass reads nothing: the inventory reader is not called", async () => {
    const off = world([{ logicalId: "build.impl4", runtime: "claude-code" }], { minutes: 0 });
    off.record("build.impl4", "Stop", null, 0);
    await off.tickAt(120);
    await off.tickAt(121);
    expect(off.inventoryReads.count).toBe(0);
    const noSeats = world([{ logicalId: "build.impl4", runtime: "claude-code" }], { prefixes: "" });
    noSeats.record("build.impl4", "Stop", null, 0);
    await noSeats.tickAt(120);
    expect(noSeats.inventoryReads.count).toBe(0);
    expect(off.rows()).toEqual([]);
    expect(noSeats.rows()).toEqual([]);
    const on = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    on.record("build.impl4", "Stop", null, 0);
    await on.tickAt(120);
    expect(on.inventoryReads.count).toBe(1); // positive control: a configured pass does read it, once
  });

  it("the CoS is never told about itself", async () => {
    // a builder beside it gives the rig its delegates_to root, so the CoS resolves (as itself); only the CoS is watched
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }], { prefixes: "exec." });
    w.record("exec.cos", "Stop", null, 0);
    w.record("build.impl4", "Stop", null, 0);
    await w.tickAt(120);
    expect(w.rows()).toEqual([]);
    expect(w.logs).toEqual(["[idle-seat-alert] no notice for exec-cos@openrig: it is the Chief of Staff"]);
  });

  it("a blocked row counts as owned work: the seat is not idle", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    const item = await w.queue.create({ sourceSession: "exec-cos@openrig", destinationSession: "build-impl4@openrig", body: "parked unit", tags: ["unit"] });
    w.db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = ?").run(item.qitemId);
    await w.tickAt(120);
    expect(w.rows()).toEqual([]);
  });

  it("one pass at a time: a tick that arrives while a pass waits on the process table files nothing of its own", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    let release: () => void = () => undefined;
    w.slowTable.gate = new Promise<void>((resolve) => { release = resolve; });
    w.setClock(30);
    const first = w.notifier.tick();
    await vi.waitFor(() => { expect(w.slowTable.reads).toBe(1); }); // the pass is in flight, waiting on the process table
    await w.notifier.tick(); // returns at once
    expect(w.slowTable.reads).toBe(1);
    release();
    await first;
    expect(w.created).toHaveLength(1);
    expect(w.slowTable.reads).toBe(1);
  });

  it("start() sweeps on its interval and stop() ends it", async () => {
    vi.useFakeTimers();
    try {
      const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
      w.record("build.impl4", "Stop", null, 0);
      w.setClock(30);
      w.notifier.start();
      w.notifier.start(); // a second start does not add a second timer
      await vi.advanceTimersByTimeAsync(61_000);
      expect(w.rows()).toHaveLength(1);
      w.notifier.stop();
      w.record("build.impl4", "UserPromptSubmit", null, 40);
      w.record("build.impl4", "Stop", null, 41);
      w.setClock(90);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(w.rows()).toHaveLength(1); // stopped: the second spell is not swept
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failure that came back after a clean pass is logged again", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    w.failCreate.times = 1;
    await w.tickAt(30); // fails, logged
    await w.tickAt(31); // files, clean
    w.record("build.impl4", "UserPromptSubmit", null, 40);
    w.record("build.impl4", "Stop", null, 41);
    w.failCreate.times = 1;
    await w.tickAt(70); // the same failure again, for the new spell
    expect(w.logs.filter((l) => l.includes("queue unavailable (fixture)"))).toHaveLength(2);
  });

  it("a queue that failed is tried again on the next pass, and raises the alert once", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    w.failCreate.times = 1;
    await w.tickAt(30);
    expect(w.rows()).toEqual([]);
    expect(w.logs.join("\n")).toContain("queue unavailable (fixture)");
    await w.tickAt(31);
    expect(w.rows()).toHaveLength(1);
    await w.tickAt(32);
    expect(w.rows()).toHaveLength(1);
  });

  it("an alert that failed is logged once per failure, not on every pass", async () => {
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }]);
    w.record("build.impl4", "Stop", null, 0);
    w.failCreate.times = 3;
    for (const minute of [30, 31, 32]) await w.tickAt(minute);
    expect(w.logs.filter((l) => l.includes("queue unavailable (fixture)"))).toHaveLength(1);
  });

  it("passes the inventory entry's nodeId to ownedWork (workspaces-39r49 L379)", async () => {
    const seen: [string, string | undefined][] = [];
    const w = world([{ logicalId: "build.impl4", runtime: "claude-code" }], {
      ownedWork: (session, nodeId) => {
        seen.push([session, nodeId]);
        return nodeId !== undefined ? 1 : 0;
      },
    });
    w.record("build.impl4", "Stop", null, 0);
    await w.tickAt(30);
    expect(seen).toEqual([["build-impl4@openrig", must(w.byLogical.get("build.impl4")).nodeId]]);
    expect(w.rows()).toEqual([]);
  });
});

describe("liveStateOf: what rig ps shows a seat doing, as the idle logic reads it", () => {
  const activity = (state: AgentActivity["state"]): AgentActivity => ({ state, reason: "x", evidenceSource: "runtime_hook", sampledAt: parseInstant(iso(0)), evidence: null });
  it.each([["running", "working"], ["needs_input", "needs_input"], ["idle", "idle"], ["unknown", "unknown"]] as const)("%s reads %s", (state, expected) => {
    expect(liveStateOf(activity(state))).toBe(expected);
  });
  it("no activity is no answer", () => {
    expect(liveStateOf(undefined)).toBe("unknown");
    expect(liveStateOf(null)).toBe("unknown");
  });
});
