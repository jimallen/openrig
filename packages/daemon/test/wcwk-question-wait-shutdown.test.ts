import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSeatQuestionStore as SeatQuestionStore } from "../src/adapters/seat-question-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatQuestionService, activityBackedPorts, type SeatQuestionServiceDeps } from "../src/domain/seat-question-policy.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { type NodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { closeHttpServer, createDaemonShutdown, trackHttpServerResponses } from "../src/daemon-shutdown.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf, storedInstantOf } from "../src/domain/time-values.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";

// workspaces-wcwk: every release restart on Sparky and stu timed out in phase=connections. A Claude seat with an open AskUserQuestion dialog
// holds POST /api/activity/question-wait for 55 s at a time (OF-278) and the shutdown waited for it. The hook asks again after a `wait` or a
// failure under the same request id, so the daemon may answer `wait` at once when it stops.
const T0 = Date.parse("2031-03-04T10:00:00.000Z");
const MIN = 60_000;
const single = () => ({ questions: [{ question: "Which target?", header: "T", multiSelect: false, options: [{ label: "Staging (Recommended)" }, { label: "Production" }] }] });

describe("wcwk: question waits end when the daemon stops", () => {
  let db: Database.Database;
  let nodeId: NodeId; let sessionName: string;
  let clock: number;
  let events: unknown[]; let told: unknown[];
  let activity: AgentActivityStore; let store: SeatQuestionStore;
  const dirs: string[] = [];

  const asked = (over: Record<string, unknown> = {}) => ({ requestId: "req-aaaaaaaa", sessionName, nodeId, generation: "gen-1", toolInput: single(), askedAtMs: clock, ...over });
  const build = (over: Partial<SeatQuestionServiceDeps> = {}) => new SeatQuestionService({
    store, clock: { now: () => instantOf(new Date(clock)) }, monotonicClock: { nowMs: () => clock }, sleep: (ms) => { clock += ms; return Promise.resolve(); },
    resolveSeat: (i) => activity.resolveSession(i), ...activityBackedPorts(activity),
    emit: (e) => { events.push(e); }, tell: (n) => { told.push(n); return Promise.resolve(); },
    howToOverride: (seat) => `rig send ${seat} "<answer>"`, chunkMs: 5 * MIN, ...over,
  });
  const dialogOpens = () => activity.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "PermissionRequest", subtype: "AskUserQuestion", occurredAt: new Date(clock).toISOString(), generation: "gen-1" });

  beforeEach(() => {
    clock = T0;
    db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("qrig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" }); nodeId = node.id;
    sessionName = "dev-impl@qrig";
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(sessionName)).id, "running");
    events = []; told = [];
    store = new SeatQuestionStore(db);
    activity = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => new Date(clock)), onActivityRecorded: (a, s) => { store.settleFromActivity(s.nodeId, a.rawEvent ?? null, a.rawSubtype ?? null, (a.eventAt ? storedInstantOf(a.eventAt) : null) ?? instantOf(new Date(clock))); } });
  });
  afterEach(() => { db.close(); for (const d of dirs.splice(0)) { const receipt = path.join(d, "result.json"); if (fs.existsSync(receipt)) fs.unlinkSync(receipt); fs.rmdirSync(d); } });

  it("a held wait replies `wait` within a second of stop, long before its chunk ends, and answers nothing", async () => {
    dialogOpens();
    let sleeps = 0;
    const svc: SeatQuestionService = build({ sleep: (ms) => { clock += ms; if (++sleeps === 3) svc.stop(); return Promise.resolve(); } });
    const reply = await svc.wait(asked());
    expect(reply).toEqual({ action: "wait" });
    expect(clock - T0).toBeLessThanOrEqual(4_000);
    expect(store.get(SeatQuestionService.rowId(nodeId, "req-aaaaaaaa"))?.state).toBe("waiting");
    expect(events).toEqual([]); expect(told).toEqual([]);
  });

  it("a wait that arrives after stop replies `wait` at once and writes no question", async () => {
    dialogOpens();
    const svc = build();
    svc.stop();
    expect(await svc.wait(asked({ requestId: "req-bbbbbbbb" }))).toEqual({ action: "wait" });
    expect(clock).toBe(T0);
    expect(store.get(SeatQuestionService.rowId(nodeId, "req-bbbbbbbb"))).toBeFalsy();
    expect(events).toEqual([]); expect(told).toEqual([]);
  });

  it("a daemon shutdown with a question-wait held open is clean: the hook hears `wait` and the connections phase ends (the reported timeout)", async () => {
    clock = Date.now();
    dialogOpens();
    const svc = build({ clock: systemClock, monotonicClock: nodeMonotonicClock, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), chunkMs: 30_000 });
    const server = createServer((req, res) => {
      void svc.wait(asked({ askedAtMs: Date.now() })).then((reply) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, ...reply })); });
      req.resume();
    });
    trackHttpServerResponses(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
    let started!: () => void; const accepted: Promise<void> = new Promise((r) => { started = r; });
    const heard: Promise<string> = new Promise((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port: address.port, method: "POST", path: "/api/activity/question-wait" }, (response) => {
        let body = ""; response.setEncoding("utf8"); response.on("data", (c: string) => { body += c; }); response.on("end", () => { resolve(body); });
      });
      request.on("error", reject); request.on("socket", () => { started(); }); request.end("{}");
    });
    await accepted;
    await new Promise<void>((r) => setTimeout(r, 100));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wcwk-question-")); dirs.push(dir);
    const exit = vi.fn();
    const shutdown = createDaemonShutdown({
      phases: [["seat-questions", () => { svc.stop(); }], ["connections", () => closeHttpServer(server, 20)]],
      markClean: () => { return; }, exit, log: () => { return; }, receiptPath: path.join(dir, "result.json"), timeoutMs: 3_000,
    });
    try {
      shutdown("SIGTERM");
      await vi.waitFor(() => { expect(exit).toHaveBeenCalled(); }, { timeout: 5_000 });
      expect(JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"))).toMatchObject({ outcome: "clean", phase: "complete", failures: [] });
      expect(exit).toHaveBeenCalledWith(0);
      expect(JSON.parse(await heard)).toEqual({ ok: true, action: "wait" });
    } finally { server.closeAllConnections(); server.close(); }
  }, 15_000);

  it("the daemon stops the question waits before it closes its connections", () => {
    const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const stop = source.indexOf('["seat-questions", () => deps.seatQuestions?.stop()]');
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(source.indexOf('["connections", () => Promise.all(servers.map((srv) => closeHttpServer(srv)))]'));
  });
});
