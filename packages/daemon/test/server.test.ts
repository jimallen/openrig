import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { SqlitePackageRepository as PackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { SqliteInstallRepository as InstallRepository } from "../src/adapters/sqlite-install-repository.js";
import { createApp } from "../src/server.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const UI_INDEX_HTML = "<!doctype html><html><body><div id=\"root\">OpenRig UI</div></body></html>";

function createTempUiDist() {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rigged-ui-dist-"));
  fs.mkdirSync(nodePath.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(nodePath.join(dir, "index.html"), UI_INDEX_HTML, "utf-8");
  fs.writeFileSync(nodePath.join(dir, "assets", "app.js"), "console.log('rig');", "utf-8");
  return dir;
}

function createAppWithUiDist(db: ReturnType<typeof createFullTestDb>, uiDistDir: string, extra: { terminalBearerToken?: string | null; missionControlBearerToken?: string | null; launchGenerations?: ReturnType<typeof testLaunchGenerations> } = {}) {
  const fullSetup = createTestApp(db);
  return createApp({ ...seatPersistence(db), seatLifecycleStore: fullSetup.seatLifecycleStore, bundleIo: fullSetup.bundleIo, hostEnvironment: fixedHostEnvironment(), fileIo: createNodeFileIo(), protectedPaths: fullSetup.protectedPaths, listProcesses: fullSetup.listProcesses, resolveHomeDirByPid: fullSetup.resolveHomeDirByPid, generationCensus: fullSetup.generationCensus, generationThreadIds: fullSetup.generationThreadIds, seatInventory: fullSetup.seatInventory, attentionBoard: fullSetup.attentionBoard, authStatusCommand: fullSetup.authStatusCommand,
    composedRigRepo: fullSetup.composedRigRepo,
    archivedRigReconciler: fullSetup.archivedRigReconciler, rigEdges: fullSetup.rigEdges,
    seatLookup: fullSetup.seatLookup, piUsage: fullSetup.piUsage,
    sessionRegistry: fullSetup.sessionRegistry,
    seatWriter: fullSetup.seatWriter,
    sessionRecords: fullSetup.sessionRecords,
    launchGenerations: fullSetup.launchGenerations,
    eventBus: fullSetup.eventBus,
    nodeLauncher: fullSetup.nodeLauncher,
    tmuxAdapter: fullSetup.tmuxAdapter ?? mockTmuxAdapter(),
    snapshotCapture: fullSetup.snapshotCapture,
    snapshotRepo: fullSetup.snapshotRepo,
    restoreOrchestrator: fullSetup.composedRestore,
    rigSpecExporter: fullSetup.composedRigSpecExporter,
    rigSpecPreflight: fullSetup.composedRigSpecPreflight,
    rigInstantiator: fullSetup.rigInstantiator,
    packageRepo: fullSetup.packageRepo,
    installRepo: fullSetup.installRepo,
    installEngine: fullSetup.installEngine,
    installVerifier: fullSetup.installVerifier,
    bootstrapOrchestrator: fullSetup.bootstrapOrchestrator,
    bootstrapRepo: fullSetup.bootstrapRepo,
    
    discoveryRepo: fullSetup.discoveryRepo,
    sessionReconciler: fullSetup.sessionReconciler,
    psProjectionService: fullSetup.psProjectionService,
    upRouter: fullSetup.upRouter,
    teardownOrchestrator: fullSetup.teardownOrchestrator,
    podInstantiator: fullSetup.podInstantiator,
    podBundleSourceResolver: fullSetup.podBundleSourceResolver,
    uiDistDir,
    webUiEnabled: true,
    ...extra,
  });
}

// workspaces-uxth, carried by workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token"): the daemon holds
// no token, so the page has none to hand out. These rows pin that the page goes out byte for byte as built (nothing injected) to every
// trusted peer, and that an outside peer gets no page at all: the peer-trust gate refuses it 403 like any request. The peer is the
// connection @hono/node-server hands every request (env.incoming.socket: the remote address and the listener address it arrived on).
// They replace the per-address "carries no token" rows, whose loopback cases passed on any body once the gate refused them.
describe("the web UI page: byte for byte to a trusted peer, refused to an outside one", () => {
  const PAGE = "<!doctype html><html><head><title>OpenRig</title></head><body></body></html>";
  const page = (dir: string) => fs.writeFileSync(nodePath.join(dir, "index.html"), PAGE, "utf-8");
  const THIS_HOST_TAILNET = "100.64.7.8";
  const peer = (remote: string, local: string | undefined) => ({ incoming: { socket: { remoteAddress: remote, localAddress: local } }, outgoing: {} });
  const TRUSTED = [
    ["this host on its tailnet address", peer(THIS_HOST_TAILNET, THIS_HOST_TAILNET)],
    ["another tailnet device", peer("100.64.1.2", THIS_HOST_TAILNET)],
    ["loopback on the loopback test listener", peer("127.0.0.1", "127.0.0.1")],
    ["an in-process request", undefined],
  ] as const;
  const OUTSIDE = [
    ["a LAN device", peer("192.168.1.9", THIS_HOST_TAILNET)],
    ["loopback arriving on the tailnet listener", peer("127.0.0.1", THIS_HOST_TAILNET)],
    ["a peer whose listener address cannot be read", peer("100.64.1.2", undefined)],
  ] as const;

  for (const path of ["/topology", "/", "/index.html"]) {
    it.each(TRUSTED)(`${path}: %s gets the page exactly as built`, async (_name, env) => {
      const db = createFullTestDb(); const dir = createTempUiDist(); page(dir);
      try {
        const res = await createAppWithUiDist(db, dir).request(path, {}, env);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(PAGE);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); db.close(); }
    });
    it.each(OUTSIDE)(`${path}: %s is refused 403 and gets no page`, async (_name, env) => {
      const db = createFullTestDb(); const dir = createTempUiDist(); page(dir);
      try {
        const res = await createAppWithUiDist(db, dir).request(path, {}, env);
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain("<title>OpenRig</title>");
      } finally { fs.rmSync(dir, { recursive: true, force: true }); db.close(); }
    });
  }
});

// workspaces-o9o.78 review F3, carried by workspaces-06u5: the operator (mission-control) token and the terminal token are both gone, so
// a mission-control route is trusted by where the request came from, like every route. No bearer admits an outside peer; a tailnet peer
// needs none.
describe("a mission-control write is gated by the peer, not a token", () => {
  const post = (app: ReturnType<typeof createAppWithUiDist>, remote: string, headers: Record<string, string> = {}) =>
    app.request("/api/mission-control/action", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" },
      { incoming: { socket: { remoteAddress: remote, localAddress: "100.64.7.8" } }, outgoing: {} });

  it("an outside peer is refused 403 with or without a bearer; a tailnet peer passes the gate with none", async () => {
    const db = createFullTestDb(); const dir = createTempUiDist();
    try {
      const app = createAppWithUiDist(db, dir);
      for (const headers of [{}, { authorization: "Bearer anything" }] as Array<Record<string, string>>) {
        const refused = await post(app, "192.168.1.9", headers);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ error: "outside_tailnet" });
      }
      const trusted = await post(app, "100.64.0.9");
      expect(trusted.status).not.toBe(403);
      expect(await trusted.text()).not.toContain("outside_tailnet");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); db.close(); }
  });
});

// workspaces-pocg.9.25a: the handover route builds its service through the composed persistence factory, so a collaborator
// on another connection is refused there with the base error text and no handover runs. LaunchGenerations is the guard this unit adds.
describe("the handover route refuses a launch-generation ledger on another connection", () => {
  // An API route needs no UI bundle; a folder that is never created keeps these rows free of temp directories.
  const NO_UI_BUNDLE = nodePath.join(os.tmpdir(), "openrig-pocg925a-no-ui-bundle");
  it("answers 500 with the factory's guard error and leaves the event log as it was", async () => {
    const db = createFullTestDb(); const other = createFullTestDb();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const foreign = testLaunchGenerations(other, new SessionRegistry(new SqliteSessionRecords(other)));
      const app = createAppWithUiDist(db, NO_UI_BUNDLE, { launchGenerations: foreign });
      const before = (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
      const res = await app.request("/api/seat/handover/dev-impl@any", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(500);
      const thrown = errors.mock.calls.map(([e]) => (e as Error)?.message);
      expect(thrown).toContain("SeatHandoverService: launchGenerations must share the same db handle");
      expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(before);
    } finally {
      errors.mockRestore(); other.close(); db.close();
    }
  });

  it("control: the same composition on one connection constructs and answers with a seat refusal, not a guard error", async () => {
    const db = createFullTestDb();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createAppWithUiDist(db, NO_UI_BUNDLE);
      const res = await app.request("/api/seat/handover/dev-impl@any", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).not.toBe(500);
      expect(errors.mock.calls.map(([e]) => (e as Error)?.message).filter((m) => /must share the same db handle/.test(m ?? ""))).toEqual([]);
    } finally {
      errors.mockRestore(); db.close();
    }
  });
});

describe("Hono server (production app)", () => {
  it("GET /healthz returns 200 with status ok", async () => {
    const db = createFullTestDb();
    const { app } = createTestApp(db);
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: "ok", pid: process.pid });
    db.close();
  });

  it("unknown API routes return the JSON 404 contract for every method", async () => {
    const db = createFullTestDb();
    const uiDistDir = createTempUiDist();
    const app = createAppWithUiDist(db, uiDistDir);
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
      for (const requestPath of ["/api/unknown", "/api/unknown/deep"]) {
        const res = await app.request(requestPath, { method });
        expect(res.status, `${method} ${requestPath}`).toBe(404);
        expect(res.headers.get("content-type"), `${method} ${requestPath}`).toContain("application/json");
        const text = await res.text();
        expect(text, `${method} ${requestPath}`).not.toContain("OpenRig UI");
        if (method === "HEAD") {
          expect(text, `${method} ${requestPath}`).toBe("");
        } else {
          expect(JSON.parse(text), `${method} ${requestPath}`).toEqual({ error: "not_found", path: requestPath });
        }
      }
    }
    fs.rmSync(uiDistDir, { recursive: true, force: true });
    db.close();
  });

  it("serves index.html for root and SPA deep links when a UI bundle exists", async () => {
    const db = createFullTestDb();
    const uiDistDir = createTempUiDist();
    const app = createAppWithUiDist(db, uiDistDir);

    const rootRes = await app.request("/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    expect(await rootRes.text()).toBe(UI_INDEX_HTML);

    const deepLinkRes = await app.request("/specs");
    expect(deepLinkRes.status).toBe(200);
    expect(deepLinkRes.headers.get("content-type")).toContain("text/html");
    expect(await deepLinkRes.text()).toBe(UI_INDEX_HTML);

    const dottedLogicalIdRes = await app.request("/rigs/rig-1/nodes/dev.impl");
    expect(dottedLogicalIdRes.status).toBe(200);
    expect(dottedLogicalIdRes.headers.get("content-type")).toContain("text/html");
    expect(await dottedLogicalIdRes.text()).toBe(UI_INDEX_HTML);

    for (const lookalikePath of ["/api", "/apiX", "/healthz-adjacent"]) {
      const lookalikeRes = await app.request(lookalikePath);
      expect(lookalikeRes.status, lookalikePath).toBe(200);
      expect(lookalikeRes.headers.get("content-type"), lookalikePath).toContain("text/html");
      expect(await lookalikeRes.text(), lookalikePath).toBe(UI_INDEX_HTML);
    }

    fs.rmSync(uiDistDir, { recursive: true, force: true });
    db.close();
  });

  it("serves built assets directly when a UI bundle exists", async () => {
    const db = createFullTestDb();
    const uiDistDir = createTempUiDist();
    const app = createAppWithUiDist(db, uiDistDir);

    const res = await app.request("/assets/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(await res.text()).toContain("console.log('rig');");

    fs.rmSync(uiDistDir, { recursive: true, force: true });
    db.close();
  });

  it("production app mounts /api/rigs (not healthz-only)", async () => {
    const db = createFullTestDb();
    const { app } = createTestApp(db);
    const res = await app.request("/api/rigs");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    db.close();
  });

  it("createApp throws if rigRepo and eventBus use different db handles", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    expect(() => createTestApp(db1, { appDeps: { eventBus: new EventBus(new SqliteRigEventLog(db2)) } })).toThrow(/same db handle/);

    db1.close();
    db2.close();
  });

  it("createApp throws if snapshotRepo uses different db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    // Build valid deps on db1, then swap snapshotRepo to db2
    expect(() => createTestApp(db1, { appDeps: { snapshotRepo: new SqliteSnapshotRepository(db2) } })).toThrow(/snapshotRepo.*same db handle/);

    db1.close();
    db2.close();
  });

  it("createApp throws if snapshotCapture uses different db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    // Build a self-consistent snapshotCapture on db2
    const r2 = new RigRepository(new SqliteRigRepositoryRecords(db2));
    const s2 = new SessionRegistry(new SqliteSessionRecords(db2));
    const e2 = new EventBus(new SqliteRigEventLog(db2));
    const sr2 = new SqliteSnapshotRepository(db2);
    const cs2 = new SqliteCheckpointStore(db2);
    const otherCapture = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), rigRepo: r2, sessionRegistry: s2, sessionRecords: s2.sessionRecords, eventBus: e2, snapshotRepo: sr2, checkpointStore: cs2, continuityStates: new SqliteContinuityStates(db2) });

    // Build valid deps on db1, then swap snapshotCapture to db2
    expect(() => createTestApp(db1, { appDeps: { snapshotCapture: otherCapture } })).toThrow(/snapshotCapture.*same db handle/);

    db1.close();
    db2.close();
  });

  it("createApp throws if restoreOrchestrator uses different db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    // Build a self-consistent orchestrator on db2
    const composedR2 = composeRigRepository(db2), r2 = composedR2.repository;
    const s2 = new SessionRegistry(new SqliteSessionRecords(db2));
    const e2 = new EventBus(new SqliteRigEventLog(db2));
    const sr2 = new SqliteSnapshotRepository(db2);
    const cs2 = new SqliteCheckpointStore(db2);
    const cap2 = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), rigRepo: r2, sessionRegistry: s2, sessionRecords: s2.sessionRecords, eventBus: e2, snapshotRepo: sr2, checkpointStore: cs2, continuityStates: new SqliteContinuityStates(db2) });
    const tmux2 = mockTmuxAdapter();
    const nl2 = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db2, s2), launchGenerations: testLaunchGenerations(db2, s2), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db2), rigRepo: r2, sessionRegistry: s2, sessionRecords: s2.sessionRecords, eventBus: e2, tmuxAdapter: tmux2 });
    const otherComposedRestore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), ...testSeatStartupPorts(db2), seatWriter: new SqliteSeatWriter(db2, s2), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(),
      db: db2, composedRigRepo: composedR2, sessionRecords: s2.sessionRecords, eventBus: e2,
      snapshotRepo: sr2, snapshotCapture: cap2, checkpointStore: cs2,
      nodeLauncher: nl2, tmuxAdapter: tmux2,
      claudeResume: new ClaudeResumeAdapter(tmux2), codexResume: new CodexResumeAdapter(tmux2),
    }));

    // Build valid deps on db1, then swap restoreOrchestrator to db2
    expect(() => createTestApp(db1, { appDeps: { restoreOrchestrator: otherComposedRestore } })).toThrow(/restoreOrchestrator.*same db handle/);

    db1.close();
    db2.close();
  });

  it("createApp throws if packageRepo uses different db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    expect(() => createTestApp(db1, { appDeps: { packageRepo: new PackageRepository(db2) } })).toThrow(/packageRepo.*same db handle/);

    db1.close();
    db2.close();
  });

  it("createApp throws if installRepo uses different db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    expect(() => createTestApp(db1, { appDeps: { installRepo: new InstallRepository(db2) } })).toThrow(/installRepo.*same db handle/);

    db1.close();
    db2.close();
  });

  it("createApp throws if podInstantiator uses different db handle", () => {
    const db1 = createFullTestDb();
    const db2 = createFullTestDb();

    expect(() => createTestApp(db1, { appDeps: { podInstantiator: stubOf<NonNullable<Parameters<typeof createApp>[0]["podInstantiator"]>>({ sharesConnectionWith: (handle: unknown) => handle === db2, isConnectionSharedBy: (peer) => peer.sharesConnectionWith(db2) }) } })).toThrow(/podInstantiator.*same db handle/);

    db1.close();
    db2.close();
  });
});
