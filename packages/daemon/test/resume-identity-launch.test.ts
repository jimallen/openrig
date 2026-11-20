// workspaces-sl1 (CoS ruling E', 2026-11-20): a launch's hook reports its conversation id before the registration that makes its
// session row. The id is held by the registry for that registration (the launch's exact generation), never written to the
// occupant it replaces; a retiree's late hook stays on its own row; a fork never takes an id another row holds; a failed launch
// leaves nothing; a launch the daemon forgot (a restart mid-launch) fails closed. Every hook here goes through the real HTTP route,
// on the same registry the handover service and node-launcher use, as in the daemon (startup.ts builds one SessionRegistry).
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { tmpdir } from "node:os";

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
      respawnPane: vi.fn(() => Promise.resolve({ ok: true as const })), setRemainOnExit: vi.fn(() => Promise.resolve({ ok: true as const })),
      signalPaneProcess: vi.fn(() => Promise.resolve({ ok: true as const })), isPaneDead: vi.fn(() => Promise.resolve(true)),
      capturePaneScreen: vi.fn(() => Promise.resolve("predecessor screen tail")),
      getDefaultShell: vi.fn(() => Promise.resolve("/bin/zsh")), getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
    });
    const codex = Object.assign(new StubRuntimeAdapter({ tmux: tmuxAdapter, runtime: "codex" }), {
      launchHarness: (): Promise<Launched> => { const launch = onLaunch; onLaunch = () => Promise.resolve(LAUNCHED); return launch(); },
      checkReady: () => Promise.resolve({ ready: true }),
    });
    return new SeatHandoverService({ credentialFiles: TMP_CREDENTIAL_FILES,
      db, rigRepo: built.rigRepo, sessionRegistry: built.sessionRegistry, discoveryRepo: built.discoveryRepo, eventBus: built.eventBus,
      tmuxAdapter, now: () => new Date("2026-04-24T18:30:00.000Z"), newSuccessorId: () => "01SUCCID0", seatCwdFault: () => null,
      runtimeAdapters: { codex },
      resumeTokenCapturer: { captureCodexThreadId: () => Promise.resolve(undefined) },
      readinessTimeoutMs: 50, sleep: async () => {},
    });
  }

  function seedSeat() {
    const reg = built.sessionRegistry;
    const rig = built.rigRepo.createRig("seat-rig");
    const node = built.rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" });
    const session = reg.registerSession(node.id, SEAT);
    reg.updateStatus(session.id, "running");
    reg.updateStartupStatus(session.id, "ready", "2026-04-20T12:00:00Z");
    reg.updateBinding(node.id, { tmuxSession: SEAT, tmuxPane: "%0" });
    reg.updateResumeToken(session.id, "codex_id", RETIREE_ID, "scrape");
    const retireeGeneration = reg.currentOccupantTenure(node.id)!.generationUuid;
    return { node, retiree: session.id, retireeGeneration };
  }

  /** The successor's generation: the one the handover reserves for its launch (on the launched process's environment). Read it
   *  once the reservation has happened. */
  function reservation(): () => string {
    const spy = vi.spyOn(built.sessionRegistry, "reserveOccupantGeneration");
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

describe("workspaces-sl1: node-launcher holds its launch's id the same way", () => {
  let db: Database.Database;
  afterEach(() => { db.close(); });

  /** A daemon whose tmux, on making the seat's session, runs the harness at once: its SessionStart hook posts the id before the
   *  launcher registers the session (the race the relay cannot retry). */
  function daemonWhoseLaunchHooks(id: string) {
    db = createFullTestDb();
    const box: { built?: ReturnType<typeof createTestApp> } = {};
    const createSession = vi.fn(async (_name: string, _cwd: string, env: Record<string, string | undefined>) => {
      await box.built!.app.request("/api/activity/hooks", {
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
    const node = built.rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: tmpdir() }); // node-launcher checks the folder exists
    const old = built.sessionRegistry.registerSession(node.id, "dev-impl@nl-rig");
    built.sessionRegistry.updateResumeToken(old.id, "codex_id", "old-occupant-id", "scrape");
    built.sessionRegistry.updateStatus(old.id, "exited");
    const launched = await built.nodeLauncher.launchNode(rig.id, "dev.impl");
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    const fresh = db.prepare("SELECT id, resume_token FROM sessions WHERE node_id = ? AND id != ?").get(node.id, old.id) as { id: string; resume_token: string | null };
    expect(fresh.resume_token).toBe("relaunch-own-id");
    expect(tokenOfRow(old.id)).toBe("old-occupant-id");
  });

  it("first-ever launch: a hook after the registration lands as today (the racing one finds no row yet, as before)", async () => {
    const built = daemonWhoseLaunchHooks("first-own-id");
    const rig = built.rigRepo.createRig("nl-rig");
    const node = built.rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: tmpdir() }); // node-launcher checks the folder exists
    const launched = await built.nodeLauncher.launchNode(rig.id, "dev.impl");
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    const row = db.prepare("SELECT id, session_name FROM sessions WHERE node_id = ?").get(node.id) as { id: string; session_name: string };
    const generation = built.sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    const res = await built.app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: row.session_name, runtime: "codex", sessionId: "first-own-id", generation }),
    });
    expect(await res.json()).toMatchObject({ tokenPersisted: true });
    expect(tokenOfRow(row.id)).toBe("first-own-id");
  });

  const tokenOfRow = (id: string) => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(id) as { resume_token: string | null }).resume_token;
});
