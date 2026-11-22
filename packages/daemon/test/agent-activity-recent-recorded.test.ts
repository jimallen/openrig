// workspaces-ja6y: AgentActivityStore.recentRecorded, the history an idle spell is read from (idleSpellStart). The newest recorded activity of a
// node, newest arrival first, as recorded: no five-minute freshness window (a Stop eight hours old must still read as the seat's latest word) and no
// "unknown" transform. A relaunched seat's history spans occupants, so rows recorded under another known occupant generation are not its own.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ACTIVITY_SCAN_ROWS, AgentActivityStore } from "../src/domain/agent-activity-store.js";

const NOW = new Date("2026-11-22T18:00:00.000Z");
const at = (minutes: number): string => new Date(Date.parse("2026-11-22T10:00:00.000Z") + minutes * 60_000).toISOString();

describe("AgentActivityStore.recentRecorded", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let sessions: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    rigs = new RigRepository(db);
    sessions = new SessionRegistry(db);
    eventBus = new EventBus(db);
  });
  afterEach(() => { db.close(); });

  function seat(logicalId: string, runtime: "claude-code" | "pi") {
    const rig = rigs.findRigsByName("rig")[0] ?? rigs.createRig("rig");
    const node = rigs.addNode(rig.id, logicalId, { runtime });
    const sessionName = `${logicalId.replace(".", "-")}@rig`;
    const session = sessions.registerSession(node.id, sessionName);
    sessions.updateStatus(session.id, "running");
    return { nodeId: node.id, sessionName };
  }
  const record = (store: AgentActivityStore, s: { sessionName: string }, runtime: "claude-code" | "pi", hookEvent: string, subtype: string | null, minute: number, generation?: string) => {
    const result = store.recordHookEvent({ runtime, sessionName: s.sessionName, hookEvent, subtype, occurredAt: at(minute), ...(generation ? { generation } : {}) });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  };

  it("returns the node's activity newest first, whatever its age, for both runtimes", () => {
    const store = new AgentActivityStore({ db, eventBus, now: () => NOW });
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
    const store = new AgentActivityStore({ db, eventBus, now: () => NOW });
    const a = seat("build.impl4", "claude-code");
    const b = seat("build.impl5", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3);
    expect(store.recentRecorded(b.nodeId)).toEqual([]);
    expect(store.recentRecorded("no-such-node")).toEqual([]);
  });

  it("is bounded by the scan window: the newest ACTIVITY_SCAN_ROWS rows", () => {
    const store = new AgentActivityStore({ db, eventBus, now: () => NOW });
    const a = seat("build.impl4", "claude-code");
    for (let i = 0; i < ACTIVITY_SCAN_ROWS + 5; i += 1) record(store, a, "claude-code", "PreToolUse", "Bash", i);
    const recent = store.recentRecorded(a.nodeId);
    expect(recent).toHaveLength(ACTIVITY_SCAN_ROWS);
    expect(recent[0]!.eventAt).toBe(at(ACTIVITY_SCAN_ROWS + 4));
  });

  it("skips a row whose payload cannot be read, and keeps the rest", () => {
    const store = new AgentActivityStore({ db, eventBus, now: () => NOW });
    const a = seat("build.impl4", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3);
    db.prepare("INSERT INTO events (type, node_id, payload) VALUES ('agent.activity', ?, 'not json')").run(a.nodeId);
    expect(store.recentRecorded(a.nodeId).map((x) => x.rawEvent)).toEqual(["Stop"]);
  });

  it("a relaunched seat's history is its own: rows recorded under another known occupant generation are dropped", () => {
    let live: string | null = "gen-1";
    const store = new AgentActivityStore({ db, eventBus, now: () => NOW, resolveOccupantGeneration: () => live });
    const a = seat("build.impl4", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3, "gen-1");
    live = "gen-2"; // the seat was relaunched as a new occupant
    expect(store.recentRecorded(a.nodeId)).toEqual([]); // the old occupant's Stop is not the new one's idleness
    record(store, a, "claude-code", "Stop", null, 40, "gen-2");
    expect(store.recentRecorded(a.nodeId).map((x) => [x.rawEvent, x.eventAt])).toEqual([["Stop", at(40)]]);
  });

  it("with no generation to compare (no resolver, or a hook that carries none) every row is kept", () => {
    const store = new AgentActivityStore({ db, eventBus, now: () => NOW });
    const a = seat("build.impl4", "claude-code");
    record(store, a, "claude-code", "Stop", null, 3, "gen-1");
    expect(store.recentRecorded(a.nodeId)).toHaveLength(1);
    const withResolver = new AgentActivityStore({ db, eventBus, now: () => NOW, resolveOccupantGeneration: () => "gen-9" });
    record(withResolver, a, "claude-code", "Stop", null, 5); // carries no generation
    expect(withResolver.recentRecorded(a.nodeId).map((x) => x.eventAt)).toEqual([at(5)]);
  });
});
