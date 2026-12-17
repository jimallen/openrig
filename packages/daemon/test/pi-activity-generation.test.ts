import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";
import { instantOf } from "../src/domain/time-values.js";
import { buildPiChildEnv } from "../src/adapters/pi-runner-protocol.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { activityRoutes } from "../src/routes/activity.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

// Real runner -> in-process HTTP route -> real store/read gate. Only persistence
// scaffolding, the tenure lookup and runner effects are injected; no daemon or Pi.
const SESSION = "worker@pi-test";
const NODE = "pi-node";
const GENERATION = "pi-current";
const NOW = new Date("2026-09-27T12:00:00Z");
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(generation: string | null = GENERATION) {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(`
    CREATE TABLE nodes (id TEXT, rig_id TEXT, runtime TEXT);
    CREATE TABLE sessions (id INTEGER, node_id TEXT, session_name TEXT);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, node_id TEXT, type TEXT, payload TEXT);
    INSERT INTO nodes VALUES ('pi-node', 'rig', 'pi'), ('other-node', 'rig', 'pi');
    INSERT INTO sessions VALUES (1, 'pi-node', 'worker@pi-test'), (2, 'other-node', 'other@pi-test');
  `);
  let liveGeneration: string | null = GENERATION;
  const eventBus = stubOf<EventBus>({ emit(event) {
    db.prepare("INSERT INTO events (node_id, type, payload) VALUES (?, ?, ?)")
      .run("nodeId" in event ? event.nodeId : null, event.type, JSON.stringify(event));
    return stubOf<ReturnType<EventBus["emit"]>>({});
  }, eventLog: new SqliteRigEventLog(db) });
  const store = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, clock: c5ClockFromDate(() => NOW),
    resolveOccupantGeneration: node => node === NODE ? liveGeneration : "other-current",
    isRegisteredOccupantGeneration: (node, gen) => node === NODE
      ? [GENERATION, "pi-prior"].includes(gen) : gen === "other-current",
  });
  const app: Hono<{ Variables: { agentActivityStore: AgentActivityStore; activityHookToken: string } }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore", store);
    c.set("activityHookToken", "fixture-token");
    await next();
  });
  app.route("/api/activity", activityRoutes);
  const post = (payload: Record<string, unknown>) => app.request("/api/activity/hooks", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-token" },
    body: JSON.stringify(payload),
  });
  const payloads: Record<string, unknown>[] = [];
  const pending: Promise<Response>[] = [];
  const io: RunnerIo = {
    sendRpc() { return; }, mirrorLine() { return; }, mirrorAppend() { return; }, writeSidecar() { return; }, clock: { now: () => instantOf(NOW) },
    postActivity(payload) {
      payloads.push(payload);
      if (!payload["eventFamily"]) pending.push(Promise.resolve(post(payload)));
    },
  };
  const core = new RunnerCore(io, { sessionName: SESSION, nodeId: NODE, generation: generation ?? undefined, launchId: "launch-not-generation" });
  return { core, payloads, post, store,
    setLiveGeneration: (value: string | null) => { liveGeneration = value; },
    flush: () => Promise.all(pending.splice(0)),
    read: () => store.getLatestForNode({ nodeId: mintNodeId(NODE), sessionName: SESSION }),
  };
}

describe("Pi occupant-bound activity (#29)", () => {
  it("carries the launch identity on every hook, ignoring identity claims in Pi events", async () => {
    const f = fixture();
    f.core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state",
      data: { sessionId: "native-id", sessionFile: "/fixture/session.jsonl", generation: "spoofed" } }));
    for (const type of ["agent_start", "tool_execution_start", "compaction_start", "auto_retry_start", "agent_end"]) {
      f.core.handlePiLine(JSON.stringify({ type, nodeId: "other-node", sessionName: "other@pi-test", generation: "other-current" }));
    }
    f.core.handlePiExit(0);
    const responses = await f.flush();
    expect(f.payloads).toHaveLength(7);
    for (const payload of f.payloads) expect(payload).toMatchObject({
      nodeId: NODE, sessionName: SESSION, runtime: "pi", generation: GENERATION,
    });
    expect(responses.every(r => r.status === 200)).toBe(true);
    expect(f.store.getLatestForNode({ nodeId: mintNodeId("other-node") })).toBeNull();
  });

  it("projects current running and idle activity through the actual HTTP/store seam", async () => {
    const f = fixture();
    for (const [type, state] of [["agent_start", "running"], ["agent_end", "idle"]]) {
      f.core.handlePiLine(JSON.stringify({ type }));
      expect(must((await f.flush())[0]).status).toBe(200);
      expect(f.read()).toMatchObject({ state, generation: GENERATION, generationProvenance: "resolved", stale: false });
    }
  });

  it.each([
    [null, "generation_unverifiable"],
    ["", "generation_unverifiable"],
    ["pi-prior", "generation_mismatch"],
    ["other-current", "generation_unresolvable"],
  ])("never presents generation %s as the current occupant", async (generation, reason) => {
    const f = fixture(generation);
    f.core.handlePiLine(JSON.stringify({ type: "agent_start", generation: GENERATION }));
    await f.flush();
    expect(f.read()).toMatchObject({ state: "unknown", stale: true, reason });
  });

  it("does not restamp an old runner after renewal or invent a missing live tenure", async () => {
    const f = fixture();
    f.core.handlePiLine(JSON.stringify({ type: "agent_start" }));
    await f.flush();
    expect(f.read()).toMatchObject({ state: "running", generation: GENERATION });
    f.setLiveGeneration("pi-next");
    f.core.handlePiLine(JSON.stringify({ type: "agent_end" }));
    await f.flush();
    expect(f.read()).toMatchObject({ reason: "generation_mismatch", generation: GENERATION });
    f.setLiveGeneration(null);
    expect(f.read()).toMatchObject({ state: "unknown", reason: "generation_unresolvable" });
    const response = await f.post({ runtime: "pi", nodeId: "missing", sessionName: "missing@pi-test", generation: GENERATION, hookEvent: "active" });
    expect(response.status).toBe(404);
  });

  it("preserves the accepted child identity allowlist without forwarding hook credentials", () => {
    const env = buildPiChildEnv({ OPENRIG_SESSION_NAME: SESSION, OPENRIG_NODE_ID: NODE,
      OPENRIG_OCCUPANT_GENERATION: GENERATION, OPENRIG_ACTIVITY_HOOK_TOKEN: "fixture-only",
      OPENRIG_TERMINAL_BEARER_TOKEN: "fixture-only", OPENRIG_UNREVIEWED_SETTING: "exclude",
    }, { agentDir: "/fixture/agent", sessionsDir: "/fixture/sessions" });
    expect(env).toEqual({ GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", OPENRIG_SESSION_NAME: SESSION, OPENRIG_NODE_ID: NODE,
      OPENRIG_OCCUPANT_GENERATION: GENERATION, PI_CODING_AGENT_DIR: "/fixture/agent", PI_CODING_AGENT_SESSION_DIR: "/fixture/sessions" });
    expect(buildPiChildEnv({}, { agentDir: "/a", sessionsDir: "/s" })).not.toHaveProperty("OPENRIG_OCCUPANT_GENERATION");
  });
});
