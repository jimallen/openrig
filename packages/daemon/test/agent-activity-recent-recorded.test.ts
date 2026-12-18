import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-ja6y: AgentActivityStore.recentRecorded, the history an idle spell is read from (idleSpellStart). The newest recorded activity of a
// node, newest arrival first, as recorded: no five-minute freshness window (a Stop eight hours old must still read as the seat's latest word) and no
// "unknown" transform. Only the CURRENT occupant's events count (verify-qa2 F1): a seat's history spans its occupants, so a row recorded under
// another occupant generation, or under none, is evidence of nothing about the live one; and when the live occupant cannot be told, nothing counts.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { ACTIVITY_SCAN_ROWS, AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const NOW = new Date("2026-11-22T18:00:00.000Z");
const GEN = "gen-live";
const at = (minutes: number): string => new Date(Date.parse("2026-11-22T10:00:00.000Z") + minutes * 60_000).toISOString();

describe("AgentActivityStore.recentRecorded", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let sessions: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessions = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });
  afterEach(() => { db.close(); });

  const storeWith = (live: () => string | null = () => GEN) => new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, clock: c5ClockFromDate(() => NOW), resolveOccupantGeneration: live });

  function seat(logicalId: string, runtime: "claude-code" | "pi") {
    const rig = rigs.findRigsByName("rig")[0] ?? rigs.createRig("rig");
    const node = rigs.addNode(rig.id, mintLogicalId(logicalId), { runtime });
    const sessionName = `${logicalId.replace(".", "-")}@rig`;
    const session = sessions.registerSession(node.id, mintSessionName(sessionName));
    forceSessionStatus(sessions, session.id, "running");
    return { nodeId: node.id, sessionName };
  }
  const record = (store: AgentActivityStore, s: { sessionName: string }, runtime: "claude-code" | "pi", hookEvent: string, subtype: string | null, minute: number, generation: string | null = GEN) => {
    const result = store.recordHookEvent({ runtime, sessionName: s.sessionName, hookEvent, subtype, occurredAt: at(minute), ...(generation ? { generation } : {}) });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  };

  it("returns the current occupant's activity newest first, whatever its age, for both runtimes", () => {
    const store = storeWith();
    const claude = seat("build.impl4", "claude-code");
    const pi = seat("verify.qa", "pi");
    record(store, claude, "claude-code", "UserPromptSubmit", null, 0);
    record(store, claude, "claude-code", "Stop", null, 3);
    record(store, pi, "pi", "active", "agent_start", 1);
    record(store, pi, "pi", "Stop", "agent_end", 4);
    // read eight hours after the Stop: the store's own five-minute freshness window would call it unknown
    expect(store.recentRecorded(claude.nodeId).map((a) => [a.rawEvent, a.state, a.eventAt])).toEqual([["Stop", "idle", at(3)], ["UserPromptSubmit", "running", at(0)]]);
    expect(store.recentRecorded(pi.nodeId).map((a) => [a.rawEvent, a.rawSubtype, a.state])).toEqual([["Stop", "agent_end", "idle"], ["active", "agent_start", "running"]]);
  });

  it("returns nothing for a node that recorded nothing, and only that node's rows", () => {
    const store = storeWith();
    const a = seat("build.impl4", "claude-code");
    const b = seat("build.impl5", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3);
    expect(store.recentRecorded(b.nodeId)).toEqual([]);
    expect(store.recentRecorded(mintNodeId("no-such-node"))).toEqual([]);
  });

  it("is bounded by the scan window: the newest ACTIVITY_SCAN_ROWS rows", () => {
    const store = storeWith();
    const a = seat("build.impl4", "claude-code");
    for (let i = 0; i < ACTIVITY_SCAN_ROWS + 5; i += 1) record(store, a, "claude-code", "PreToolUse", "Bash", i);
    const recent = store.recentRecorded(a.nodeId);
    expect(recent).toHaveLength(ACTIVITY_SCAN_ROWS);
    expect(must(recent[0]).eventAt).toBe(at(ACTIVITY_SCAN_ROWS + 4));
  });

  it("skips a row whose payload cannot be read, and keeps the rest", () => {
    const store = storeWith();
    const a = seat("build.impl4", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3);
    db.prepare("INSERT INTO events (type, node_id, payload) VALUES ('agent.activity', ?, 'not json')").run(a.nodeId);
    expect(store.recentRecorded(a.nodeId).map((x) => x.rawEvent)).toEqual(["Stop"]);
  });

  it("a relaunched seat's history is its own: the predecessor's rows are dropped, whether they carry its generation or none (F1)", () => {
    let live: string | null = "gen-1";
    const store = storeWith(() => live);
    const a = seat("build.impl4", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3, "gen-1");
    record(store, a, "claude-code", "Stop", null, 4, null); // an untagged Stop of the predecessor
    live = "gen-2"; // the seat was relaunched as a new occupant
    expect(store.recentRecorded(a.nodeId)).toEqual([]); // neither is evidence of the new occupant's idleness
    record(store, a, "claude-code", "Stop", null, 40, "gen-2");
    record(store, a, "claude-code", "Stop", null, 41, null); // an untagged row is still evidence of nothing
    expect(store.recentRecorded(a.nodeId).map((x) => [x.rawEvent, x.eventAt])).toEqual([["Stop", at(40)]]);
  });

  it("when the live occupant cannot be told, nothing counts: no resolver, or one that answers null", () => {
    const a = seat("build.impl4", "claude-code");
    const unresolved = storeWith(() => null);
    record(unresolved, a, "claude-code", "Stop", null, 3, GEN);
    record(unresolved, a, "claude-code", "Stop", null, 4, null); // an untagged row must not match an unknown occupant either (null === null)
    expect(unresolved.recentRecorded(a.nodeId)).toEqual([]);
    const noResolver = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, clock: c5ClockFromDate(() => NOW) });
    expect(noResolver.recentRecorded(a.nodeId)).toEqual([]);
  });
});
