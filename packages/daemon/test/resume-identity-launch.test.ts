import { instantOf } from "../src/domain/time-values.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
// workspaces-sl1 (CoS ruling E', 2026-11-20): a launch's hook reports its conversation id before the registration that makes its
// session row. The id is held by the registry for that registration (the launch's exact generation), never written to the
// occupant it replaces; a retiree's late hook stays on its own row; a fork never takes an id another row holds; a failed launch
// leaves nothing; a launch the daemon forgot (a restart mid-launch) fails closed. Every hook here goes through the real HTTP route,
// on the same registry the handover service and node-launcher use, as in the daemon (startup.ts builds one SessionRegistry).
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { TmuxOptionDefaultsApplier } from "../src/adapters/tmux-option-defaults.js";
import { tmpdir } from "node:os";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { launchHostOf } from "./helpers/host-environment.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
type Launched = Awaited<ReturnType<RuntimeAdapter["launchHarness"]>>;
const LAUNCHED: Launched = { ok: true, resumeType: "codex_id" };

const SEAT = "dev-impl@seat-rig";
const RETIREE_ID = "native-abc";

describe("workspaces-sl1: a launch's own conversation id, reported while it launches", () => {
  let db: Database.Database;
  let built: ReturnType<typeof createTestApp>;
  /** What the successor's launch does, the next time the harness launches (then the plain launch again). */
  let onLaunch: () => Promise<Launched>;

  beforeEach(() => {
    db = createFullTestDb();
    built = createTestApp(db, { activityHookToken: "tok" });
    onLaunch = () => Promise.resolve(LAUNCHED);
  });
  afterEach(() => { db.close(); });

  function service(): SeatHandoverService {
    const tmuxAdapter = Object.assign(mockTmuxAdapter(), {
      hasSession: vi.fn(() => Promise.resolve(true)), probeSession: probeSessionFromHasSession,
      listPanes: vi.fn(() => Promise.resolve([{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }])),
      respawnPane: vi.fn(() => Promise.resolve({ ok: true as const })), holdPane: vi.fn(() => Promise.resolve({ ok: true as const })),
      signalPaneProcess: vi.fn(() => Promise.resolve({ ok: true as const })), isPaneDead: vi.fn(() => Promise.resolve(true)),
      capturePaneScreen: vi.fn(() => Promise.resolve("predecessor screen tail")),
      getDefaultShell: vi.fn(() => Promise.resolve("/bin/zsh")), getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
    });
    const codex = Object.assign(new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux: tmuxAdapter, runtime: "codex" }), {
      launchHarness: (): Promise<Launched> => { const launch = onLaunch; onLaunch = () => Promise.resolve(LAUNCHED); return launch(); },
      checkReady: () => Promise.resolve({ ready: true }),
    });
    return new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(built.db)), launchObservations: new SqliteAppliedLaunchObservations(built.db), launchGenerations: built.launchGenerations, sessionRecords: new SqliteSessionRecords(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(db), inventory: inventoryOver(db), rigRepo: built.rigRepo, sessionRegistry: built.sessionRegistry, discoveryRepo: built.discoveryRepo, eventBus: built.eventBus,
      tmuxAdapter, clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) }, newSuccessorId: () => "01SUCCID0", seatCwdFault: () => null,
      runtimeAdapters: { codex },
      resumeTokenCapturer: { captureCodexThreadId: () => Promise.resolve(undefined) },
      readinessTimeoutMs: 50, sleep: async () => { await Promise.resolve(); },
    });
  }

  function seedSeat() {
    const reg = built.sessionRegistry;
    const rig = built.rigRepo.createRig("seat-rig");
    const node = built.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    const session = reg.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(reg, session.id, "running");
    forceStartupStatus(reg, session.id, "ready", "2026-04-20T12:00:00Z");
    seedSeatBinding(reg, node.id, { tmuxSession: SEAT, tmuxPane: "%0" });
    updateResumeToken(reg, session.id, "codex_id", RETIREE_ID, "scrape");
    const retireeGeneration = must(reg.currentOccupantTenure(node.id)).generationUuid;
    return { node, retiree: session.id, retireeGeneration };
  }

  /** The successor's generation: the one the handover reserves for its launch (on the launched process's environment). Read it
   *  once the reservation has happened. */
  function reservation(): () => string {
    const spy = vi.spyOn(built.launchGenerations, "reserve");
    return () => {
      const generation: unknown = spy.mock.results[0]?.value;
      if (typeof generation !== "string") throw new Error("the handover reserved no generation");
      return generation;
    };
  }

  /** A Codex SessionStart hook through the real route, as the relay posts it. */
  async function hook(sessionId: string, generation: string | null, app = built.app): Promise<unknown> {
    const res = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime: "codex", sessionId, ...(generation ? { generation } : {}) }),
    });
    return ((await res.json()) as { tokenPersisted?: unknown }).tokenPersisted;
  }

  const tokenOf = (id: string) => db.prepare("SELECT status, resume_token FROM sessions WHERE id = ?").get(id) as { status: string; resume_token: string | null };
  const rows = () => db.prepare("SELECT id, status, resume_token FROM sessions ORDER BY id").all();

  it("the successor's own id, reported DURING the launch, lands on its running row; the retiree keeps its own", async () => {
    const { retiree } = seedSeat();
    const successorGeneration = reservation();
    onLaunch = (async () => { await hook("fork-own-id", successorGeneration()); return LAUNCHED; });
    const result = await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fork:dev-impl@seat-rig" });
    if (!result.ok || !("result" in result)) throw new Error(`expected a handover result: ${JSON.stringify(result)}`);
    expect(tokenOf(retiree)).toEqual({ status: "superseded", resume_token: RETIREE_ID });
    expect(tokenOf(result.result.newSessionId)).toEqual({ status: "running", resume_token: "fork-own-id" });
  });

  it("F1: the RETIREE's late hook during the launch stays on its own row, and the running row never gets it", async () => {
    const { retiree, retireeGeneration } = seedSeat();
    onLaunch = (async () => { await hook("retiree-late-id", retireeGeneration); return LAUNCHED; });
    const result = await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fresh" });
    if (!result.ok || !("result" in result)) throw new Error(`expected a handover result: ${JSON.stringify(result)}`);
    expect(tokenOf(retiree)).toEqual({ status: "superseded", resume_token: "retiree-late-id" });
    expect(tokenOf(result.result.newSessionId).resume_token).toBeNull();
    expect(await hook("retiree-later-id", retireeGeneration), "after the commit the retiree generation is superseded").toBe(false);
    expect(tokenOf(retiree).resume_token).toBe("retiree-late-id");
  });

  it("F2: after a fork commits, the successor's hook naming the fork PARENT's id (held by the retiree's row) writes nothing", async () => {
    const { retiree } = seedSeat();
    const successorGeneration = reservation();
    const result = await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fork:dev-impl@seat-rig" });
    if (!result.ok || !("result" in result)) throw new Error(`expected a handover result: ${JSON.stringify(result)}`);
    expect(await hook(RETIREE_ID, successorGeneration())).toBe(false);
    expect(tokenOf(result.result.newSessionId).resume_token).toBeNull();
    expect(tokenOf(retiree).resume_token).toBe(RETIREE_ID);
  });

  it("F2 during the launch: the parent's id the successor's hook reports is held, then refused at the commit", async () => {
    const { retiree } = seedSeat();
    const successorGeneration = reservation();
    onLaunch = (async () => { await hook(RETIREE_ID, successorGeneration()); return LAUNCHED; });
    const result = await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fork:dev-impl@seat-rig" });
    if (!result.ok || !("result" in result)) throw new Error(`expected a handover result: ${JSON.stringify(result)}`);
    expect(tokenOf(result.result.newSessionId).resume_token).toBeNull();
    expect(tokenOf(retiree)).toEqual({ status: "superseded", resume_token: RETIREE_ID });
  });

  it("a failed launch leaves nothing: no new row, the retiree's id untouched, and that launch's generation refused afterwards", async () => {
    const { retiree } = seedSeat();
    const successorGeneration = reservation();
    const before = rows();
    onLaunch = (async () => { await hook("failed-launch-id", successorGeneration()); return { ok: false, error: "the harness did not start" }; });
    const result = await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fresh" });
    expect(result.ok).toBe(false);
    expect(rows()).toEqual(before);
    expect(await hook("failed-launch-later-id", successorGeneration())).toBe(false);
    expect(tokenOf(retiree)).toEqual({ status: "running", resume_token: RETIREE_ID });
  });

  it("a restart mid-launch fails closed: a daemon that never saw the launch writes the successor's id nowhere", async () => {
    const { retiree } = seedSeat();
    const successorGeneration = reservation();
    const restarted = createTestApp(db, { activityHookToken: "tok" }); // a fresh daemon on the same database: no launch in memory
    let during: unknown[] = [];
    onLaunch = (async () => {
      during = rows();
      expect(await hook("forgotten-launch-id", successorGeneration(), restarted.app)).toBe(false);
      expect(rows()).toEqual(during);
      return LAUNCHED;
    });
    await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fresh" });
    expect(tokenOf(retiree).resume_token).toBe(RETIREE_ID);
  });
});

describe("workspaces-sl1 (verify-qa2 F2): a handover that THROWS drops its launch too", () => {
  let db: Database.Database;
  let built: ReturnType<typeof createTestApp>;
  let records: SqliteSessionRecords;
  let onLaunch: () => Promise<Launched>;
  beforeEach(() => {
    db = createFullTestDb();
    built = createTestApp(db, { activityHookToken: "tok" });
    records = new SqliteSessionRecords(db);
    onLaunch = () => Promise.resolve(LAUNCHED);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function service(): SeatHandoverService {
    const tmuxAdapter = Object.assign(mockTmuxAdapter(), {
      hasSession: vi.fn(() => Promise.resolve(true)), probeSession: probeSessionFromHasSession,
      listPanes: vi.fn(() => Promise.resolve([{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }])),
      respawnPane: vi.fn(() => Promise.resolve({ ok: true as const })), holdPane: vi.fn(() => Promise.resolve({ ok: true as const })),
      signalPaneProcess: vi.fn(() => Promise.resolve({ ok: true as const })), isPaneDead: vi.fn(() => Promise.resolve(true)),
      capturePaneScreen: vi.fn(() => Promise.resolve("predecessor screen tail")),
      getDefaultShell: vi.fn(() => Promise.resolve("/bin/zsh")), getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
    });
    const codex = Object.assign(new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux: tmuxAdapter, runtime: "codex" }), {
      launchHarness: (): Promise<Launched> => { const launch = onLaunch; onLaunch = () => Promise.resolve(LAUNCHED); return launch(); },
      checkReady: () => Promise.resolve({ ready: true }),
    });
    return new SeatHandoverService({ monotonicClock: { nowMs: () => Date.now() }, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(built.db)), launchObservations: new SqliteAppliedLaunchObservations(built.db), launchGenerations: built.launchGenerations, sessionRecords: records, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(db), inventory: inventoryOver(db), rigRepo: built.rigRepo, sessionRegistry: built.sessionRegistry, discoveryRepo: built.discoveryRepo, eventBus: built.eventBus,
      tmuxAdapter, clock: { now: () => instantOf(new Date("2026-04-24T18:30:00.000Z")) }, newSuccessorId: () => "01SUCCID0", seatCwdFault: () => null,
      runtimeAdapters: { codex },
      resumeTokenCapturer: { captureCodexThreadId: () => Promise.resolve(undefined) },
      readinessTimeoutMs: 50, sleep: async () => { await Promise.resolve(); },
    });
  }

  function seedSeat() {
    const reg = built.sessionRegistry;
    const rig = built.rigRepo.createRig("seat-rig");
    const node = built.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    const session = reg.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(reg, session.id, "running");
    forceStartupStatus(reg, session.id, "ready", "2026-04-20T12:00:00Z");
    seedSeatBinding(reg, node.id, { tmuxSession: SEAT, tmuxPane: "%0" });
    updateResumeToken(reg, session.id, "codex_id", RETIREE_ID, "scrape");
    return { node, retiree: session.id };
  }

  async function hook(sessionId: string, generation: string): Promise<unknown> {
    const res = await built.app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime: "codex", sessionId, generation }),
    });
    return ((await res.json()) as { tokenPersisted?: unknown }).tokenPersisted;
  }

  /** Runs a handover whose launch posts its own id and records the in-flight launch it saw, then fails as `inject` arranges.
   *  Returns what was thrown (if anything), the launch seen in flight, and the node's in-flight launch afterwards. */
  async function failingHandover(inject: () => void, launch?: () => Promise<Launched>) {
    const { node, retiree } = seedSeat();
    const reserve = vi.spyOn(built.launchGenerations, "reserve");
    let during: string | null = null;
    onLaunch = launch ?? (async () => {
      const generation = must(reserve.mock.results[0]).value as string;
      during = built.launchGenerations.ledger.inFlight(node.id);
      await hook("handover-own-id", generation);
      return LAUNCHED;
    });
    inject();
    let thrown = "";
    try { await service().handover({ seatRef: SEAT, reason: "context-wall", source: "fresh" }); }
    catch (error) { thrown = error instanceof Error ? error.message : String(error); }
    const generation: unknown = reserve.mock.results[0]?.value;
    return { node, retiree, thrown, generation, during, after: built.launchGenerations.ledger.inFlight(node.id) };
  }

  it("the discovery record failing to write after the successor launched", async () => {
    const r = await failingHandover(() => {
      vi.spyOn(built.discoveryRepo, "upsertDiscoveredSession").mockImplementation(() => { throw new Error("synthetic discovery insert failure"); });
    });
    expect(r.thrown).toBe("synthetic discovery insert failure");
    expect(r.during, "control: the launch was in flight while it ran").toBe(r.generation);
    expect(r.after).toBeNull();
  });

  it("the successor's harness launch throwing", async () => {
    const r = await failingHandover(() => { return; }, () => Promise.reject(new Error("synthetic harness launch failure")));
    expect(typeof r.generation).toBe("string");
    expect(r.after).toBeNull();
  });

  it("the commit's registration throwing", async () => {
    const r = await failingHandover(() => {
      vi.spyOn(records, "registerClaimedSession").mockImplementation(() => { throw new Error("synthetic register failure"); });
    });
    expect(r.during).toBe(r.generation);
    expect(r.after).toBeNull();
    expect(db.prepare("SELECT status, resume_token FROM sessions WHERE id = ?").get(r.retiree)).toEqual({ status: "running", resume_token: RETIREE_ID });
  });

  it("control: a handover that commits leaves no launch in flight, and its held id is on the new row", async () => {
    const r = await failingHandover(() => { return; });
    expect(r.thrown).toBe("");
    expect(r.during).toBe(r.generation);
    expect(r.after).toBeNull();
    const fresh = db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND id != ?").get(r.node.id, r.retiree) as { resume_token: string | null };
    expect(fresh.resume_token).toBe("handover-own-id");
  });
});

describe("workspaces-sl1: node-launcher holds its launch's id the same way", () => {
  let db: Database.Database;
  afterEach(() => { db.close(); });

  /** A daemon whose tmux, on making the seat's session, runs the harness at once: its SessionStart hook posts the id before the
   *  launcher registers the session (the race the relay cannot retry). */
  function daemonWhoseLaunchHooks(id: string) {
    db = createFullTestDb();
    const box: { built?: ReturnType<typeof createTestApp> } = {};
    const createSession = vi.fn(async (_name: string, _cwd: string, env: Record<string, string | undefined>) => {
      await must(box.built).app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
        body: JSON.stringify({ eventFamily: "session_identity", sessionName: env["OPENRIG_SESSION_NAME"], nodeId: env["OPENRIG_NODE_ID"],
          runtime: "codex", sessionId: id, generation: env["OPENRIG_OCCUPANT_GENERATION"] }),
      });
      return { ok: true as const };
    });
    box.built = createTestApp(db, { activityHookToken: "tok", tmux: Object.assign(mockTmuxAdapter(), { createSession }) });
    return box.built;
  }

  it("a relaunch's first hook, racing its registration, lands on the NEW row, never the old occupant's", async () => {
    const built = daemonWhoseLaunchHooks("relaunch-own-id");
    const rig = built.rigRepo.createRig("nl-rig");
    const node = built.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: tmpdir() }); // node-launcher checks the folder exists
    const old = built.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@nl-rig"));
    updateResumeToken(built.sessionRegistry, old.id, "codex_id", "old-occupant-id", "scrape");
    forceSessionStatus(built.sessionRegistry, old.id, "exited");
    const launched = await built.nodeLauncher.launchNode(rig.id, mintLogicalId("dev.impl"));
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    const fresh = db.prepare("SELECT id, resume_token FROM sessions WHERE node_id = ? AND id != ?").get(node.id, old.id) as { id: string; resume_token: string | null };
    expect(fresh.resume_token).toBe("relaunch-own-id");
    expect(tokenOfRow(old.id)).toBe("old-occupant-id");
  });

  it("first-ever launch: a hook after the registration lands as today (the racing one finds no row yet, as before)", async () => {
    const built = daemonWhoseLaunchHooks("first-own-id");
    const rig = built.rigRepo.createRig("nl-rig");
    const node = built.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: tmpdir() }); // node-launcher checks the folder exists
    const launched = await built.nodeLauncher.launchNode(rig.id, mintLogicalId("dev.impl"));
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    const row = db.prepare("SELECT id, session_name FROM sessions WHERE node_id = ?").get(node.id) as { id: string; session_name: string };
    const generation = must(built.sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
    const res = await built.app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: row.session_name, runtime: "codex", sessionId: "first-own-id", generation }),
    });
    expect(await res.json()).toMatchObject({ tokenPersisted: true });
    expect(tokenOfRow(row.id)).toBe("first-own-id");
  });

  const tokenOfRow = (id: string) => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(id) as { resume_token: string | null }).resume_token;

  // verify-qa2 (second review, F2): a launch that THROWS after its reservation drops it, like one that returns a failure.
  /** A daemon whose tmux posts the launch's hook from createSession, then fails as `fail` says. */
  function daemonWhoseLaunchThrows(fail: "createSession" | "tmux option defaults") {
    db = createFullTestDb();
    const box: { built?: ReturnType<typeof createTestApp>; during?: string | null; nodeId?: string } = {};
    const createSession = vi.fn(async (_name: string, _cwd: string, env: Record<string, string | undefined>) => {
      box.during = must(box.built).launchGenerations.ledger.inFlight(mintNodeId(env["OPENRIG_NODE_ID"] ?? ""));
      await must(box.built).app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
        body: JSON.stringify({ eventFamily: "session_identity", sessionName: env["OPENRIG_SESSION_NAME"], nodeId: env["OPENRIG_NODE_ID"],
          runtime: "codex", sessionId: "failed-launch-own-id", generation: env["OPENRIG_OCCUPANT_GENERATION"] }),
      });
      if (fail === "createSession") throw new Error("synthetic createSession exception");
      return { ok: true as const };
    });
    const tmux = Object.assign(mockTmuxAdapter(), { createSession });
    box.built = createTestApp(db, { activityHookToken: "tok", tmux });
    // The applier runs after the session is made and before the registration: a rejection there throws out of launchNode.
    const tmuxOptionDefaults = new TmuxOptionDefaultsApplier({ hasCommand: () => false, terminalOptions: { supported: true }, tmuxAdapter: tmux });
    if (fail === "tmux option defaults") {
      vi.spyOn(tmuxOptionDefaults, "applyToFreshSession").mockImplementation(() => Promise.reject(new Error("synthetic tmux option defaults exception")));
    }
    const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, box.built.sessionRegistry), launchGenerations: box.built.launchGenerations, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: box.built.sessionRegistry, sessionRecords: box.built.sessionRegistry.sessionRecords, eventBus: box.built.eventBus, tmuxAdapter: tmux, tmuxOptionDefaults, db });
    const rig = box.built.rigRepo.createRig("nl-rig");
    const node = box.built.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: tmpdir() });
    const old = box.built.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@nl-rig"));
    forceSessionStatus(box.built.sessionRegistry, old.id, "exited");
    const reserve = vi.spyOn(box.built.launchGenerations, "reserve");
    return { built: box.built, launcher, rigId: rig.id, nodeId: node.id, reserve, during: () => box.during };
  }

  for (const fail of ["createSession", "tmux option defaults"] as const) {
    it(`${fail} throwing after the reservation drops the launch`, async () => {
      const d = daemonWhoseLaunchThrows(fail);
      let thrown = "";
      try { await d.launcher.launchNode(d.rigId, mintLogicalId("dev.impl")); }
      catch (error) { thrown = error instanceof Error ? error.message : String(error); }
      expect(thrown).toBe(`synthetic ${fail} exception`);
      expect(d.during(), "control: the launch was in flight while tmux made the session").toBe(d.reserve.mock.results[0]?.value);
      expect(d.built.launchGenerations.ledger.inFlight(d.nodeId)).toBeNull();
    });
  }
});
