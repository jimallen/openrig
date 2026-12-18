import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// OF-267 — a sender must be able to tell a busy seat from a broken delivery path.
//
// The measured case (build-arch@eztrack, a Pi seat, 2026-11-06): PreToolUse bash at 16:04:41Z, no hook of any kind until
// 17:20:10Z. After 16:09:41Z the store reads `unknown / stale_runtime_hook`, and every `rig send` said only "Accepted, not yet
// received". These tests replay that shape on an injected clock far from wall clock (2031) and pin what the posture may say.
//
// Production path: startup.ts constructs SessionTransport (whose pump hand-off builds the send answer) and the node-inventory
// route calls attachAgentActivity (the `rig ps` rows); both read the AgentActivityStore's newest hook for the seat.
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { attachAgentActivity } from "../src/domain/node-inventory.js";
import { deriveSeatPosture, formatToolAge, refineSeatPosture, withTerminalStatus, type SeatPosture, type SeatTerminalStatus, type SeatTerminalStatusReader } from "../src/domain/seat-posture.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2031-03-04T16:04:41.008Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

function hook(over: Partial<AgentActivity>): AgentActivity {
  return {
    state: "running", reason: "bash", evidenceSource: "runtime_hook", sampledAt: instantOf(new Date(T0)), evidence: "bash",
    eventAt: instantOf(new Date(T0)), rawEvent: "PreToolUse", rawSubtype: "bash", runtime: "pi", fallback: false, stale: false, ...over,
  };
}

describe("deriveSeatPosture", () => {
  it("a fresh tool start is busy and names the running call and how long it has run (workspaces-o9o.4)", () => {
    const p = deriveSeatPosture(hook({}), "pi", at(2));
    expect(p).toMatchObject({ kind: "busy", source: "runtime_hook", tool: "bash", at: "2031-03-04T16:04:41.008Z" });
    expect(p.line).toBe("busy: running bash for 2 min (since 16:04Z)");
  });

  it("a fresh PostToolUse (the call ended) is busy with no tool: nothing is open", () => {
    const p = deriveSeatPosture(hook({ rawEvent: "PostToolUse", rawSubtype: "Bash", runtime: "claude-code" }), "claude-code", at(1));
    expect(p).toMatchObject({ kind: "busy", tool: null });
    expect(p.line).toBe("busy: turn running, last hook PostToolUse 16:04Z");
  });

  it("the measured case: the same hook 66 minutes on is unknown-open-turn, never busy, and the line states the facts", () => {
    const stale = hook({ state: "unknown", reason: "stale_runtime_hook", stale: true });
    const p = deriveSeatPosture(stale, "pi", at(66));
    expect(p.kind).toBe("unknown-open-turn");
    expect(p.line).toBe("unknown: bash started 16:04Z, 66 min ago, no end recorded");
    expect(JSON.stringify(p)).not.toMatch(/busy/);
  });

  it("an event on an earlier UTC day carries its date", () => {
    const stale = hook({ state: "unknown", reason: "stale_runtime_hook", stale: true });
    expect(deriveSeatPosture(stale, "pi", at(24 * 60 + 5)).line).toBe("unknown: bash started 03-04 16:04Z, 24 h 5 min ago, no end recorded");
  });

  it("a stale Stop is still idle, and a stale unanswered prompt still waits on a person", () => {
    const stop = hook({ state: "unknown", reason: "stale_runtime_hook", stale: true, rawEvent: "Stop", rawSubtype: "agent_end" });
    expect(deriveSeatPosture(stop, "pi", at(90))).toMatchObject({ kind: "idle", line: "idle: last hook Stop 16:04Z" });
    const prompt = hook({ state: "unknown", reason: "stale_runtime_hook", stale: true, rawEvent: "Notification", rawSubtype: "permission_prompt" });
    expect(deriveSeatPosture(prompt, "claude-code", at(90))).toMatchObject({ kind: "needs_input", line: "needs input: permission prompt since 16:04Z" });
  });

  it("evidence of a dead tenure or an unresolvable generation says unknown, even when the retained event was a tool start", () => {
    // workspaces-9cx: the line gives the reason in words; the token stays the machine field (activity.reason).
    const cases: [string, string][] = [["generation_mismatch", "generation mismatch"], ["generation_unresolvable", "generation unresolvable"],
      ["generation_unverifiable", "generation unverifiable"], ["generation_resolver_error", "generation resolver error"]];
    for (const [reason, words] of cases) {
      const p = deriveSeatPosture(hook({ state: "unknown", reason, stale: true }), "pi", at(1));
      expect(p.kind, reason).toBe("unknown");
      expect(p.line).toBe(`unknown: ${words}`);
    }
  });

  it("no hook at all is unknown, not idle", () => {
    expect(deriveSeatPosture(null, "pi", at(1))).toMatchObject({ kind: "unknown", source: null, at: null, line: "unknown: no runtime hook recorded" });
    expect(deriveSeatPosture(undefined, null, at(1)).kind).toBe("unknown");
  });

  it("a pda held report is display evidence and is never busy or waiting", () => {
    const held = hook({ state: "needs_input", rawEvent: "Notification", rawSubtype: "pda_message_held" });
    expect(deriveSeatPosture(held, "pda", at(1)).kind).not.toBe("needs_input");
  });
});

describe("the measured case replayed through the real store", () => {
  function build() {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("eztrack");
    const node = rigRepo.addNode(rig.id, mintLogicalId("arch"), { role: "worker", runtime: "pi" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName("build-arch@eztrack")).id, "running");
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    return { db, store, node };
  }
  const SEAT = "build-arch@eztrack";
  const fire = (store: AgentActivityStore, hookEvent: string, subtype: string | null, minutes: number) =>
    store.recordHookEvent({ sessionName: SEAT, runtime: "pi", hookEvent, subtype, occurredAt: at(minutes).toISOString() });

  it("busy for the first minutes, unknown-open-turn for the next hour, idle after the Stop", () => {
    const { store } = build();
    fire(store, "PreToolUse", "bash", 0);
    const read = (minutes: number) => deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now: at(minutes) }), "pi", at(minutes));
    expect(read(4).kind).toBe("busy");
    expect(read(7).kind).toBe("unknown-open-turn");
    expect(read(66).line).toBe("unknown: bash started 16:04Z, 66 min ago, no end recorded");
    fire(store, "PreToolUse", "bash", 75);
    expect(read(76).kind).toBe("busy");
    fire(store, "Stop", "agent_end", 80);
    expect(read(81).kind).toBe("idle");
  });

  it("attachAgentActivity (the rig ps rows) carries the posture beside agentActivity", async () => {
    const { store } = build();
    fire(store, "PreToolUse", "bash", 0);
    const rows = await attachAgentActivity(
      [stubOf<NodeInventoryEntry>({ canonicalSessionName: mintSessionName(SEAT), runtime: "pi", attachmentType: "hc", logicalId: mintLogicalId("build.arch"), sessionStatus: "running" })],
      { host: fixedHostEnvironment(), tmuxAdapter: stubOf<TmuxAdapter>({}), activityStore: store, clock: { now: () => c1InstantOf(at(66)) } },
    );
    expect(must(rows[0]).agentActivity).toMatchObject({ state: "unknown", reason: "stale_runtime_hook" });
    expect(must(rows[0]).seatPosture).toMatchObject({ kind: "unknown-open-turn", source: "runtime_hook", tool: "bash" });
  });

  it("a seat whose session is confirmed missing gets no posture (no hook speaks for a seat that is not there)", async () => {
    const { store } = build();
    fire(store, "PreToolUse", "bash", 0);
    const rows = await attachAgentActivity(
      [stubOf<NodeInventoryEntry>({ canonicalSessionName: mintSessionName(SEAT), runtime: "pi", attachmentType: "hc", logicalId: mintLogicalId("build.arch"),
        identityVerdict: stubOf<NonNullable<NodeInventoryEntry["identityVerdict"]>>({ reason: "session_missing", observedAt: timeTextOf(at(1).toISOString()) }) })],
      { host: fixedHostEnvironment(), tmuxAdapter: stubOf<TmuxAdapter>({}), activityStore: store, clock: { now: () => c1InstantOf(at(2)) } },
    );
    expect(must(rows[0]).seatPosture).toBeUndefined();
  });
});

// OF-267 (B). The facts the rows rest on are measured on a private hc core in seat-hc-status.real.test.ts (working at every poll through a
// silent call, status_ms unmoving and the epoch start of the run, a dead runner never live-and-working).
describe("refineSeatPosture: a Pi seat's hc terminal status settles an open turn", () => {
  const stale = hook({ state: "unknown", reason: "stale_runtime_hook", stale: true });
  const open = (): SeatPosture => deriveSeatPosture(stale, "pi", at(66));
  // An open turn with no open tool call (the run started, no tool yet): what hc can add is only when the run began.
  const openNoTool = (): SeatPosture => deriveSeatPosture(hook({ state: "unknown", reason: "stale_runtime_hook", stale: true, rawEvent: "active", rawSubtype: "agent_start" }), "pi", at(66));
  const SINCE = T0 - 1_000; // the run began a second before the recorded tool start
  const working: SeatTerminalStatus = { live: true, status: "working", sinceMs: SINCE };

  it("working, with no open tool call: busy since the status began, sourced to hc status, not to the hook", async () => {
    const p = await refineSeatPosture(openNoTool(), "pi", "build-arch@eztrack", () => Promise.resolve(working), at(66));
    expect(p).toEqual({ kind: "busy", source: "hc_status", at: "2031-03-04T16:04:40.008Z", tool: null, toolStartedAt: null, toolConfirmed: false, otherOpenCalls: 0, line: "busy: working since 16:04Z (hc status)",
      lineParts: [{ text: "busy: working since " }, { instant: "at" }, { text: " (hc status)" }] });
  });

  // workspaces-o9o.4, verify-qa F1: hc status is run-level (status_ms is the run's start), so it confirms the run, never that this call is
  // still going after a lost end: the call is named as unended.
  it("working, with an open tool call: busy for the run, the call named as started and unended, never as running", async () => {
    const p = await refineSeatPosture(open(), "pi", "build-arch@eztrack", () => Promise.resolve(working), at(66));
    expect(p).toEqual({ kind: "busy", source: "hc_status", at: "2031-03-04T16:04:40.008Z", tool: "bash", toolStartedAt: "2031-03-04T16:04:41.008Z", toolConfirmed: false, otherOpenCalls: 0,
      line: "busy: working since 16:04Z (hc status); bash started 16:04Z, 66 min ago, no end recorded",
      // workspaces-9z6: the two 16:04Z are two instants (the run's start, the call's start), each its own slot
      lineParts: [{ text: "busy: working since " }, { instant: "at" }, { text: " (hc status)" }, { text: "; " }, { text: "bash started " },
        { instant: "toolStartedAt" }, { text: ", 66 min ago, no end recorded" }] });
  });

  it("names a date when the run began on an earlier UTC day", async () => {
    const p = await refineSeatPosture(openNoTool(), "pi", "s", () => Promise.resolve({ ...working, sinceMs: T0 - 26 * 3_600_000 }), at(66));
    expect(p.line).toBe("busy: working since 03-03 14:04Z (hc status)");
  });

  it.each([
    ["idle", { live: true, status: "idle", sinceMs: SINCE }],
    ["blocked", { live: true, status: "blocked", sinceMs: SINCE }],
    ["unreported", { live: true, status: null, sinceMs: null }],
    ["finished with working left on it", { live: false, status: "working", sinceMs: SINCE }],
    ["working with no start time", { live: true, status: "working", sinceMs: null }],
    ["working with a start time in the future (clock skew)", { live: true, status: "working", sinceMs: T0 + 3 * 3_600_000 }],
    ["working with a non-finite start time", { live: true, status: "working", sinceMs: Number.NaN }],
  ] as [string, SeatTerminalStatus][])("%s keeps the hook answer", async (_n, status) => {
    expect(await refineSeatPosture(open(), "pi", "s", () => Promise.resolve(status), at(66))).toEqual(open());
  });

  it("the pure refinement itself keeps the hook answer for a start time it cannot print (no reliance on the caller's catch)", () => {
    expect(withTerminalStatus(open(), { live: true, status: "working", sinceMs: Number.NaN }, at(66))).toEqual(open());
    expect(withTerminalStatus(open(), { live: true, status: "working", sinceMs: Number.POSITIVE_INFINITY }, at(66))).toEqual(open());
  });

  it("a read that returns null, throws or rejects keeps the hook answer", async () => {
    expect(await refineSeatPosture(open(), "pi", "s", () => Promise.resolve(null), at(66))).toEqual(open());
    expect(await refineSeatPosture(open(), "pi", "s", () => { return Promise.reject(new Error("socket closed")); }, at(66))).toEqual(open());
    expect(await refineSeatPosture(open(), "pi", "s", () => { throw new Error("sync throw"); }, at(66))).toEqual(open());
  });

  it("only an open turn is refined: busy, idle, needs-input and unknown postures never ask the reader", async () => {
    let asked = 0;
    const reader = () => { asked++; return Promise.resolve(working); };
    const postures = [
      deriveSeatPosture(hook({}), "pi", at(1)),
      deriveSeatPosture(hook({ state: "unknown", reason: "stale_runtime_hook", stale: true, rawEvent: "Stop", rawSubtype: "agent_end" }), "pi", at(90)),
      deriveSeatPosture(hook({ state: "unknown", reason: "stale_runtime_hook", stale: true, rawEvent: "Notification", rawSubtype: "permission_prompt" }), "pi", at(90)),
      deriveSeatPosture(null, "pi", at(1)),
    ];
    expect(postures.map((p) => p.kind)).toEqual(["busy", "idle", "needs_input", "unknown"]);
    for (const p of postures) expect(await refineSeatPosture(p, "pi", "s", reader, at(66))).toEqual(p);
    expect(asked).toBe(0);
  });

  it.each(["claude-code", "omp", "pda", "terminal", null])("a %s seat is never asked: only runtimes with authoritative hc status are", async (runtime) => {
    let asked = 0;
    const p = deriveSeatPosture(stale, runtime, at(66));
    expect(p.kind).toBe("unknown-open-turn");
    expect(await refineSeatPosture(p, runtime, "s", () => { asked++; return Promise.resolve(working); }, at(66))).toEqual(p);
    expect(asked).toBe(0);
  });

  it("no reader is no change", async () => {
    expect(await refineSeatPosture(open(), "pi", "s", undefined, at(66))).toEqual(open());
    expect(withTerminalStatus(open(), undefined, at(66))).toEqual(open());
  });

  it("attachAgentActivity (the rig ps rows) refines the open-turn row and leaves the others", async () => {
    const asked: string[] = [];
    const { store } = (() => {
      const db = createDb();
      migrate(db, ALL_MIGRATIONS);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = repo.createRig("eztrack");
      for (const [logical, session] of [["arch", "build-arch@eztrack"], ["impl", "build-impl@eztrack"]] as const) {
        const node = repo.addNode(rig.id, mintLogicalId(logical), { role: "worker", runtime: "pi" });
        forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(session)).id, "running");
      }
      return { store: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)) }) };
    })();
    store.recordHookEvent({ sessionName: "build-arch@eztrack", runtime: "pi", hookEvent: "PreToolUse", subtype: "bash", occurredAt: at(0).toISOString() });
    store.recordHookEvent({ sessionName: "build-impl@eztrack", runtime: "pi", hookEvent: "Stop", subtype: "agent_end", occurredAt: at(0).toISOString() });
    const entry = (s: string) => stubOf<NodeInventoryEntry>({ canonicalSessionName: mintSessionName(s), runtime: "pi", attachmentType: "hc", logicalId: mintLogicalId(must(s.split("@")[0])), sessionStatus: "running" });
    const rows = await attachAgentActivity([entry("build-arch@eztrack"), entry("build-impl@eztrack")], { host: fixedHostEnvironment(),
      tmuxAdapter: stubOf<TmuxAdapter>({}), activityStore: store, clock: { now: () => c1InstantOf(at(66)) },
      seatTerminalStatus: (seat) => { asked.push(seat); return Promise.resolve(working); },
    });
    expect(must(rows[0]).seatPosture).toMatchObject({ kind: "busy", source: "hc_status", tool: "bash", toolConfirmed: false, at: "2031-03-04T16:04:40.008Z", toolStartedAt: "2031-03-04T16:04:41.008Z" });
    expect(must(rows[1]).seatPosture).toMatchObject({ kind: "idle", source: "runtime_hook" });
    expect(asked).toEqual(["build-arch@eztrack"]);
    expect(must(rows[0]).agentActivity).toMatchObject({ state: "unknown", reason: "stale_runtime_hook" }); // ACTIVITY is untouched
  });
});

// Review F2: a hook dated ahead of the daemon clock (skew, or a bad producer) is read by the store as fresh (a negative age is never past the
// window), so the posture said "busy" for hours. For the posture only, a hook more than 60 s ahead is not trusted: plain unknown.
// (The store's own rule is left alone; OF-275 tracks it.) 60 s is B's existing future guard.
describe("a hook dated ahead of the clock never reads busy", () => {
  const ahead = (seconds: number, over: Partial<AgentActivity> = {}) => hook({ eventAt: instantOf(new Date(T0 + seconds * 1000)), ...over });

  it("3 h ahead: unknown, with the date it claims", () => {
    const p = deriveSeatPosture(ahead(3 * 3600), "pi", at(0));
    expect(p).toMatchObject({ kind: "unknown", source: "runtime_hook" });
    expect(p.line).toBe("unknown: last hook PreToolUse bash is dated 19:04Z, ahead of the clock");
  });

  it("the edge: 60 s ahead is still the store's fresh busy, 61 s ahead is unknown", () => {
    expect(deriveSeatPosture(ahead(60), "pi", at(0)).kind).toBe("busy");
    expect(deriveSeatPosture(ahead(61), "pi", at(0)).kind).toBe("unknown");
  });

  it("every kind of future hook is unknown: a skewed Stop does not claim idle, a skewed prompt does not claim a wait", () => {
    expect(deriveSeatPosture(ahead(3600, { rawEvent: "Stop", rawSubtype: "agent_end", state: "idle" }), "pi", at(0)).kind).toBe("unknown");
    expect(deriveSeatPosture(ahead(3600, { rawEvent: "Notification", rawSubtype: "permission_prompt", state: "needs_input" }), "claude-code", at(0)).kind).toBe("unknown");
  });

  it("through the real store on an injected clock: busy when the clock reaches it only if it was within the guard", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = repo.createRig("eztrack");
    const node = repo.addNode(rig.id, mintLogicalId("arch"), { role: "worker", runtime: "pi" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName("build-arch@eztrack")).id, "running");
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)) });
    store.recordHookEvent({ sessionName: "build-arch@eztrack", runtime: "pi", hookEvent: "PreToolUse", subtype: "bash", occurredAt: at(180).toISOString() });
    const read = (minutes: number) => deriveSeatPosture(store.getLatestForNode({ sessionName: "build-arch@eztrack", now: at(minutes) }), "pi", at(minutes));
    expect(store.getLatestForNode({ sessionName: "build-arch@eztrack", now: at(0) })).toMatchObject({ state: "running", stale: false }); // the store's own rule, unchanged
    expect(read(0).kind).toBe("unknown");
    expect(read(120).kind).toBe("unknown"); // 60 min ahead
    expect(read(179).kind).toBe("busy");     // 1 min ahead: inside the guard
    expect(read(180).kind).toBe("busy");
    expect(read(180 + 6).kind).toBe("unknown-open-turn");
  });
});

// Review F3: the freshness edge is the store's (`age > window` is stale), so exactly 5 min is still busy and 5 min + 1 ms is an open turn.
// A change to the store's comparison, or to the posture's reading of it, moves these rows.
describe("the freshness edge", () => {
  const db = () => {
    const d = createDb();
    migrate(d, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(d));
    const sessions = new SessionRegistry(new SqliteSessionRecords(d));
    const rig = repo.createRig("eztrack");
    const node = repo.addNode(rig.id, mintLogicalId("arch"), { role: "worker", runtime: "pi" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName("build-arch@eztrack")).id, "running");
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(d, new SqliteSessionNameLookup(d)), eventBus: new EventBus(new SqliteRigEventLog(d)) });
    store.recordHookEvent({ sessionName: "build-arch@eztrack", runtime: "pi", hookEvent: "PreToolUse", subtype: "bash", occurredAt: new Date(T0).toISOString() });
    return store;
  };
  const kindAt = (store: AgentActivityStore, ms: number) => {
    const now = new Date(T0 + ms);
    return deriveSeatPosture(store.getLatestForNode({ sessionName: "build-arch@eztrack", now }), "pi", now).kind;
  };

  it("exactly 5 min is busy, 5 min + 1 ms is unknown-open-turn, 1 ms short of 5 min is busy", () => {
    const store = db();
    expect(kindAt(store, 5 * 60_000 - 1)).toBe("busy");
    expect(kindAt(store, 5 * 60_000)).toBe("busy");
    expect(kindAt(store, 5 * 60_000 + 1)).toBe("unknown-open-turn");
  });

  it("the age prints in minutes up to 119 min and in hours from 2 h", () => {
    const stale = hook({ state: "unknown", reason: "stale_runtime_hook", stale: true });
    expect(deriveSeatPosture(stale, "pi", at(119)).line).toContain(", 119 min ago,");
    expect(deriveSeatPosture(stale, "pi", at(120)).line).toContain(", 2 h ago,");
    expect(deriveSeatPosture(stale, "pi", at(121)).line).toContain(", 2 h 1 min ago,");
  });
});

// Review F5: a seat whose session is not running (exited, detached) has no busy report: on the DB copy at 17:53Z, 30 exited seats in archived rigs
// read "busy" from the hook they left behind. Measured, not reproduced for an unarchived rig (every row there was running).
describe("a seat that is not running gets no posture", () => {
  const store = () => {
    const d = createDb();
    migrate(d, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(d));
    const sessions = new SessionRegistry(new SqliteSessionRecords(d));
    const rig = repo.createRig("eztrack");
    const node = repo.addNode(rig.id, mintLogicalId("arch"), { role: "worker", runtime: "pi" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName("build-arch@eztrack")).id, "running");
    const s = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(d, new SqliteSessionNameLookup(d)), eventBus: new EventBus(new SqliteRigEventLog(d)) });
    s.recordHookEvent({ sessionName: "build-arch@eztrack", runtime: "pi", hookEvent: "PreToolUse", subtype: "bash", occurredAt: at(0).toISOString() });
    return s;
  };
  const rowFor = async (sessionStatus: NodeInventoryEntry["sessionStatus"] | undefined) => must((await attachAgentActivity(
    [stubOf<NodeInventoryEntry>({ canonicalSessionName: mintSessionName("build-arch@eztrack"), runtime: "pi", attachmentType: "hc", logicalId: mintLogicalId("build.arch"), ...(sessionStatus === undefined ? {} : { sessionStatus }) })],
    { host: fixedHostEnvironment(), tmuxAdapter: stubOf<TmuxAdapter>({}), activityStore: store(), clock: { now: () => c1InstantOf(at(2)) } },
  ))[0]);

  it("running gets the posture", async () => {
    expect((await rowFor("running")).seatPosture?.kind).toBe("busy");
  });

  it.each(["exited", "detached", "stopped", null, undefined] as const)("%s gets none", async (status) => {
    expect((await rowFor(status)).seatPosture).toBeUndefined();
  });
});

// workspaces-o9o.4 — the reported symptom (verify-sec@eztrack diagnosis, 2026-11-16): status said "working" through a 20-minute tool call,
// with nothing to tell a hung tool from a long one. Replayed through the real store on the 2031 clock: a seat ends a Read, then starts a
// Bash call that runs for 20 minutes. Claude relays PreToolUse (async) since this unit; the Pi and pda runners post a PostToolUse at each end.
describe("the running tool and how long it has run (workspaces-o9o.4)", () => {
  const SEAT = "verify-sec@eztrack";
  function seat(runtime: string) {
    const d = createDb();
    migrate(d, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(d));
    const sessions = new SessionRegistry(new SqliteSessionRecords(d));
    const rig = repo.createRig("eztrack");
    const node = repo.addNode(rig.id, mintLogicalId("sec"), { role: "worker", runtime });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(d, new SqliteSessionNameLookup(d)), eventBus: new EventBus(new SqliteRigEventLog(d)) });
    const fire = (hookEvent: string, subtype: string | null, ms: number) =>
      store.recordHookEvent({ sessionName: SEAT, runtime, hookEvent, subtype, occurredAt: new Date(T0 + ms).toISOString() });
    const read = (ms: number) => {
      const now = new Date(T0 + ms);
      return deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now }), runtime, now);
    };
    return { fire, read };
  }
  const MIN = 60_000;

  it("a Claude seat 20 minutes into a Bash call: the status names Bash and 20 min, not a bare working", () => {
    const { fire, read } = seat("claude-code");
    fire("UserPromptSubmit", null, 0);
    fire("PostToolUse", "Read", 30_000);
    fire("PreToolUse", "Bash", MIN);
    expect(read(MIN + 45_000)).toMatchObject({ kind: "busy", source: "runtime_hook", tool: "Bash", line: "busy: running Bash for 45 s (since 16:05Z)" });
    expect(read(4 * MIN).line).toBe("busy: running Bash for 3 min (since 16:05Z)");
    const twenty = read(21 * MIN);
    expect(twenty).toMatchObject({ kind: "unknown-open-turn", tool: "Bash", at: new Date(T0 + MIN).toISOString() });
    expect(twenty.line).toBe("unknown: Bash started 16:05Z, 20 min ago, no end recorded");
  });

  it("when the call ends the tool is gone: a PostToolUse after the start names no tool (the Pi runner's new end post)", () => {
    const { fire, read } = seat("pi");
    fire("active", "agent_start", 0);
    fire("PreToolUse", "bash", 10_000);
    fire("PostToolUse", "bash", MIN);
    expect(read(MIN + 30_000)).toMatchObject({ kind: "busy", tool: null, line: "busy: turn running, last hook PostToolUse 16:05Z" });
    fire("PreToolUse", "read", 2 * MIN);
    expect(read(2 * MIN + 5_000)).toMatchObject({ kind: "busy", tool: "read", line: "busy: running read for 5 s (since 16:06Z)" });
  });

  it("a tool start relayed late does not displace the permission prompt that followed it", () => {
    const { fire, read } = seat("claude-code");
    fire("UserPromptSubmit", null, 0);
    fire("Notification", "permission_prompt", 2_000); // synchronous, arrives first
    fire("PreToolUse", "Bash", 1_000);                // async, dated before the prompt, arrives after it
    expect(read(5_000)).toMatchObject({ kind: "needs_input", tool: null });
  });

  // verify-qa F3: a tool start answers no prompt, and the async relay can stamp it after a prompt it preceded, so it never displaces one.
  it("a tool start never displaces a waiting prompt, even one stamped after it", () => {
    const { fire, read } = seat("claude-code");
    fire("UserPromptSubmit", null, 0);
    fire("Notification", "permission_prompt", 2_000);
    fire("PreToolUse", "Bash", 12_000); // 10 s after it: past the 2 s window, so only the never-displaces rule keeps the prompt
    expect(read(15_000)).toMatchObject({ kind: "needs_input" });
  });

  it("a Codex seat records no tool events: the turn line is unchanged", () => {
    const { fire, read } = seat("codex");
    fire("UserPromptSubmit", null, 0);
    expect(read(2 * MIN)).toMatchObject({ kind: "busy", tool: null, line: "busy: turn running, last hook UserPromptSubmit 16:04Z" });
  });

  it("formatToolAge: seconds under a minute, then minutes and hours as the posture age", () => {
    expect([0, 999, 59_999, 60_000, 119 * MIN, 120 * MIN, -5_000].map(formatToolAge)).toEqual(["0 s", "0 s", "59 s", "1 min", "119 min", "2 h", "0 s"]);
  });
});

// workspaces-yys2 (seen in qy9c live proof, handoffs/workspaces-qy9c-live.md): Codex installs no per-tool end hook, so after
// an approval its latest hook remains PermissionRequest (needs_input) until Stop while hc status moves to working (or done/idle/error).
describe("workspaces-yys2: Codex hc terminal status clears an answered PermissionRequest and settles an open turn", () => {
  const codexPrompt = (over: Partial<AgentActivity> = {}) =>
    deriveSeatPosture(
      hook({ runtime: "codex", state: "needs_input", reason: "permission_request", rawEvent: "PermissionRequest", rawSubtype: "Bash", ...over }),
      "codex",
      at(1),
    );
  const AFTER = T0 + 9_000;

  it("after approval, hc working strictly after the PermissionRequest clears needs_input to busy (hc status)", async () => {
    const prompt = codexPrompt();
    expect(prompt).toMatchObject({ kind: "needs_input", source: "runtime_hook", line: "needs input: Bash since 16:04Z" });
    const refined = await refineSeatPosture(prompt, "codex", "p-cx@qy9c", () => Promise.resolve({ live: true, status: "working", sinceMs: AFTER }), at(1));
    expect(refined).toEqual({
      kind: "busy",
      source: "hc_status",
      at: new Date(AFTER).toISOString(),
      tool: null,
      toolStartedAt: null,
      toolConfirmed: false,
      otherOpenCalls: 0,
      line: "busy: working since 16:04Z (hc status)",
      lineParts: [{ text: "busy: working since " }, { instant: "at" }, { text: " (hc status)" }],
    });
  });

  it("after the turn finishes, domain idle strictly after the PermissionRequest clears needs_input to idle (hc status)", async () => {
    const prompt = codexPrompt();
    const refined = await refineSeatPosture(prompt, "codex", "p-cx@qy9c", () => Promise.resolve({ live: true, status: "idle", sinceMs: AFTER }), at(1));
    expect(refined).toEqual({
      kind: "idle",
      source: "hc_status",
      at: new Date(AFTER).toISOString(),
      tool: null,
      toolStartedAt: null,
      toolConfirmed: false,
      otherOpenCalls: 0,
      line: "idle: idle since 16:04Z (hc status)",
      lineParts: [{ text: "idle: idle since " }, { instant: "at" }, { text: " (hc status)" }],
    });
  });

  it.each([
    ["pre-prompt working (sinceMs < hookAtMs)", { live: true, status: "working", sinceMs: T0 - 2_000 }],
    ["same-ms working (sinceMs === hookAtMs)", { live: true, status: "working", sinceMs: T0 }],
    ["pre-prompt idle (sinceMs < hookAtMs)", { live: true, status: "idle", sinceMs: T0 - 1_000 }],
    ["still blocked", { live: true, status: "blocked", sinceMs: AFTER }],
    ["finished terminal", { live: false, status: "working", sinceMs: AFTER }],
    ["unreported status", { live: true, status: null, sinceMs: AFTER }],
    ["missing sinceMs", { live: true, status: "working", sinceMs: null }],
    ["non-finite sinceMs", { live: true, status: "working", sinceMs: Number.NaN }],
    ["future-skewed sinceMs", { live: true, status: "working", sinceMs: at(1).getTime() + 120_000 }],
  ] as [string, SeatTerminalStatus][])("keeps needs_input when hc status is %s", async (_label, status) => {
    const prompt = codexPrompt();
    expect(await refineSeatPosture(prompt, "codex", "p-cx@qy9c", () => Promise.resolve(status), at(1))).toEqual(prompt);
  });

  it("workspaces-5di4: domain withTerminalStatus ignores raw hc words (done/error/mystery) rather than interpreting host vocabulary", () => {
    const prompt = codexPrompt();
    for (const rawWord of ["done", "error", "mystery"]) {
      const result: unknown = Reflect.apply(withTerminalStatus, undefined, [prompt, { live: true, status: rawWord, sinceMs: AFTER }, at(1)]);
      expect(result, `raw hc word ${rawWord}`).toEqual(prompt);
    }
  });

  it("keeps needs_input when the hook has no timestamp, or the reader returns null / rejects", async () => {
    const noAt: SeatPosture = { ...codexPrompt(), at: null };
    expect(withTerminalStatus(noAt, { live: true, status: "working", sinceMs: AFTER }, at(1))).toEqual(noAt);
    const prompt = codexPrompt();
    expect(await refineSeatPosture(prompt, "codex", "p-cx@qy9c", () => Promise.resolve(null), at(1))).toEqual(prompt);
    expect(await refineSeatPosture(prompt, "codex", "p-cx@qy9c", () => Promise.reject(new Error("down")), at(1))).toEqual(prompt);
  });

  it("settles a Codex unknown-open-turn when hc reports working", async () => {
    const open = deriveSeatPosture(hook({ runtime: "codex", state: "unknown", reason: "stale_runtime_hook", stale: true, rawEvent: "UserPromptSubmit", rawSubtype: null }), "codex", at(10));
    expect(open.kind).toBe("unknown-open-turn");
    const refined = await refineSeatPosture(open, "codex", "p-cx@qy9c", () => Promise.resolve({ live: true, status: "working", sinceMs: T0 }), at(10));
    expect(refined).toMatchObject({ kind: "busy", source: "hc_status", line: "busy: working since 16:04Z (hc status)" });
  });

  it("Codex busy, idle and unknown postures never ask the reader; Claude needs_input never asks the reader", async () => {
    let asked = 0;
    const reader: SeatTerminalStatusReader = () => { asked++; return Promise.resolve({ live: true, status: "working", sinceMs: AFTER }); };
    const codexSkipped = [
      deriveSeatPosture(hook({ runtime: "codex", rawEvent: "UserPromptSubmit", rawSubtype: null }), "codex", at(1)),
      deriveSeatPosture(hook({ runtime: "codex", state: "idle", rawEvent: "Stop", rawSubtype: null }), "codex", at(1)),
      deriveSeatPosture(null, "codex", at(1)),
    ];
    for (const p of codexSkipped) expect(await refineSeatPosture(p, "codex", "p-cx@qy9c", reader, at(1))).toEqual(p);
    const claudePrompt = deriveSeatPosture(hook({ runtime: "claude-code", state: "needs_input", rawEvent: "PermissionRequest", rawSubtype: "Bash" }), "claude-code", at(1));
    expect(await refineSeatPosture(claudePrompt, "claude-code", "c@r", reader, at(1))).toEqual(claudePrompt);
    expect(asked).toBe(0);
  });

  it("through AgentActivityStore and attachAgentActivity: approved Codex seat reads busy (hc status), not needs input: Bash", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = repo.createRig("qy9c");
    const node = repo.addNode(rig.id, mintLogicalId("p.cx"), { role: "worker", runtime: "codex" });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName("p-cx@qy9c")).id, "running");
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)) });
    store.recordHookEvent({ sessionName: "p-cx@qy9c", runtime: "codex", hookEvent: "PermissionRequest", subtype: "Bash", occurredAt: new Date(T0).toISOString() });
    const rows = await attachAgentActivity(
      [stubOf<NodeInventoryEntry>({ canonicalSessionName: mintSessionName("p-cx@qy9c"), runtime: "codex", attachmentType: "hc", logicalId: mintLogicalId("p.cx"), sessionStatus: "running" })],
      { host: fixedHostEnvironment(), tmuxAdapter: stubOf<TmuxAdapter>({}), activityStore: store, clock: { now: () => c1InstantOf(at(1)) },
        seatTerminalStatus: () => Promise.resolve({ live: true, status: "working", sinceMs: AFTER }) },
    );
    expect(must(rows[0]).seatPosture).toMatchObject({ kind: "busy", source: "hc_status", line: "busy: working since 16:04Z (hc status)" });
  });
});
