import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import ts from "typescript";
import { readSeatMcpServers } from "../src/adapters/sqlite-seat-mcp-servers.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkTemp } from "./helpers/temp-roots.js";
import Database from "better-sqlite3";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { validateNativePermissionSelection } from "../src/domain/native-permission-selection.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { observeCodexSandbox, observeClaudePermission, diagnoseRuntimePosture, parseClaudePermissionModes } from "../src/domain/permission-drift.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { Hono } from "hono";
import { seatRoutes } from "../src/routes/seat.js";
import { codexPostureArg } from "../src/adapters/yolo-mode.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { GUARD_ARGV } from "./helpers/claude-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// Legacy unit seams below isolate argument/store behavior. Production context
// resolution and race controls live in s03-bound-launch.test.ts.
function fakeManaged(modes: readonly string[] | null): ClaudeManagedLaunch {
  return stubOf<ClaudeManagedLaunch>({ prepare: (_target, mode) => {
    validateNativePermissionSelection("claude-code", mode, modes);
    return Promise.resolve(stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ configDir: "/inert/.claude", assertCurrent: () => { return; }, command: (args: readonly string[]) => "claude " + args.join(" ") }));
  } });
}
const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) if (db.open) db.close(); vi.unstubAllEnvs(); });
function fixture(runtime = "codex", file = ":memory:") {
  const db = new Database(file); opened.push(db); db.pragma("foreign_keys = ON"); migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); const rig = rigRepo.createRig("permissions");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.owner"), { runtime, cwd: "/inert/project" });
  const sibling = rigRepo.addNode(rig.id, mintLogicalId("dev.sibling"), { runtime, cwd: "/inert/project" });
  const registry = new SessionRegistry(new SqliteSessionRecords(db)); const session = registry.registerSession(node.id, mintSessionName("dev-owner@permissions"));
  forceSessionStatus(registry, session.id, "running");
  updateResumeToken(registry, session.id, "native-id", "retained-history", "hook");
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const tmux = new Proxy({}, { get: (_, key) => key === "deliveryGuard" ? undefined : () => { throw new Error("No lifecycle effect permitted"); } }) as TmuxAdapter;
  const service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, registry), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus,
    tmuxAdapter: tmux,
    runtimeAdapters: { "claude-code": { claudeManagedLaunch: fakeManaged(["default", "acceptEdits", "auto", "bypassPermissions"]) } as RuntimeAdapter } }));
  const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));
  return { db, rigRepo, rig, node, sibling, registry, session, eventBus, service, store };
}
const input = (mode: string) => ({ seatRef: "dev-owner@permissions", mode, reason: "deliberate operator choice", actor: "operator@permissions" });
const lineage = (db: Database.Database) => JSON.stringify(["nodes", "sessions", "occupant_tenures", "node_startup_context"].map(t => db.prepare(`SELECT * FROM ${t}`).all()));
const binding = (nodeId = "node"): NodeBinding => ({ id: "binding", nodeId: mintNodeId(nodeId), attachmentType: "tmux", tmuxSession: mintSessionName("seat"), tmuxWindow: null, tmuxPane: "%1", updatedAt: timeTextOf(""), cwd: "/inert/project" });

describe("S03 future native permission selections (offline; no native effect claim)", () => {
  it("migration 088 preserves prior launch observations and histories and applies only once", () => {
    const db = new Database(":memory:"); opened.push(db); db.pragma("foreign_keys = ON");
    migrate(db, ALL_MIGRATIONS.filter(m => !m.name.startsWith("088_")));
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db)); const rig = repo.createRig("upgrade");
    const node = repo.addNode(rig.id, mintLogicalId("owner"), { runtime: "codex", cwd: "/inert" });
    const registry = new SessionRegistry(new SqliteSessionRecords(db)); registry.registerSession(node.id, mintSessionName("owner@upgrade"));
    const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
    db.prepare("INSERT INTO applied_launch_observations(generation_uuid,runtime,axis,observation_state,value) VALUES (?, 'codex','sandbox','observed','workspace-write')").run(generation);
    const before = lineage(db); const prior = db.prepare("SELECT * FROM applied_launch_observations").get();
    migrate(db, ALL_MIGRATIONS); migrate(db, ALL_MIGRATIONS);
    expect(lineage(db)).toBe(before);
    expect(db.prepare("SELECT * FROM applied_launch_observations").get()).toEqual({ ...prior as object, approval_policy: null });
    expect(db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE name LIKE '088_%'").get()).toEqual({ n: 1 });
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });
  it("audits one seat atomically without changing siblings, sessions or native history", async () => {
    const f = fixture(); const before = lineage(f.db);
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: true, changed: true, to: { mode: "full_bypass" } });
    expect(lineage(f.db)).toBe(before); expect(f.store.read(f.sibling.id)).toBeNull();
    const events = f.db.prepare("SELECT payload FROM events WHERE type='node.permissions_changed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(must(events[0]).payload)).toMatchObject({ nodeId: f.node.id, actor: input("").actor, reason: input("").reason, source: "seat_selection", effect: "future_launches_only" });
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: true, changed: false });
    expect(f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='node.permissions_changed'").get()).toEqual({ n: 1 });
    expect(await f.service.setPermissions(input("inherit"))).toMatchObject({ ok: true, changed: true, to: null });
    expect(f.store.read(f.node.id)).toBeNull(); expect(lineage(f.db)).toBe(before);
    expect(f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='node.permissions_changed'").get()).toEqual({ n: 2 });
  });
  it("reports and audits the previous selection's time as the text the store holds (workspaces-pocg.15 F1)", async () => {
    const f = fixture();
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: true, changed: true });
    const held = "2020-01-02T03:04:05+02:00";
    f.db.prepare("UPDATE node_permission_selections SET updated_at = ? WHERE node_id = ?").run(held, f.node.id);
    const second = await f.service.setPermissions(input("floor"));
    expect(second.ok && second.from).toEqual(expect.objectContaining({ mode: "full_bypass", updatedAt: held }));
    expect(JSON.stringify(second)).toContain(`"updatedAt":"${held}"`);
    const events = f.db.prepare("SELECT payload FROM events WHERE type='node.permissions_changed' ORDER BY seq").all() as { payload: string }[];
    expect(events).toHaveLength(2);
    expect((JSON.parse(must(events[1]).payload) as { from: { updatedAt: unknown } }).from.updatedAt).toBe(held);
    expect(must(events[1]).payload).toContain(`"updatedAt":"${held}"`);
  });
  it("rolls back the selection if the audit append fails", async () => {
    const f = fixture(); // pocg.9.25b2: the audit append now runs in the seat writer's transaction; the failure is injected there, at the events table.
    f.db.exec("CREATE TRIGGER test_fail_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;");
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: false, message: "audit unavailable" });
    expect(f.store.read(f.node.id)).toBeNull();
  });
  it("requires reason, actor and a compatible runtime/mode", async () => {
    const f = fixture();
    for (const request of [{ ...input("floor"), reason: " " }, { ...input("floor"), actor: "" }, input("auto")]) {
      expect(await f.service.setPermissions(request)).toMatchObject({ ok: false });
    }
    expect(f.store.read(f.node.id)).toBeNull();
    expect(() => validateNativePermissionSelection("pi", "full_bypass")).toThrow(/trust is separate/);
  });
  it("persists selection across DB reopen, applies explicit precedence and rejects runtime drift", async () => {
    const file = join(mkTemp(join(tmpdir(), "s03-native-permissions-")), "perm.sqlite"); const f = fixture("codex", file);
    await f.service.setPermissions(input("full_bypass")); f.db.close();
    const db = new Database(file); opened.push(db); const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));
    expect(store.apply({ ...binding(f.node.id), launchPosture: "floor" }, "codex").launchPosture).toBe("full_bypass");
    expect(() => store.apply(binding(f.node.id), "claude-code")).toThrow(/runtime changed/);
  });
  it("keeps desired choice separate from generation-bound launch arguments and native effect", async () => {
    const f = fixture(); const tenure = must(f.registry.currentOccupantTenure(f.node.id));
    const observations = new SqliteAppliedLaunchObservations(f.db);
    expect(observations.recordGeneration(tenure.generationUuid, observeCodexSandbox("-s danger-full-access -a never"))).toBe(true);
    await f.service.setPermissions(input("floor"));
    const status = new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), launchObservations: new SqliteAppliedLaunchObservations(f.db), eventLog: new SqliteRigEventLog(f.db), rigRepo: f.rigRepo, inventory: inventoryOver(f.db) }).getStatus(input("").seatRef);
    expect(status).toMatchObject({ ok: true, status: { permissions: { desired: { mode: "floor" }, lastLaunchArguments: { value: "danger-full-access", approvalPolicy: "never" }, nativeEffect: "unverified" } } });
    // workspaces-pocg.15: the store reads its time as a StoredTime; the status still reports the text the store holds, byte for byte.
    const stored = (f.db.prepare("SELECT updated_at FROM node_permission_selections WHERE node_id = ?").get(f.node.id) as { updated_at: string }).updated_at;
    expect(status.ok && status.status.permissions.desired?.updatedAt).toBe(stored);
    expect(stored).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    f.registry.mintOccupantTenure(f.node.id, "handover");
    expect(observations.readCurrent(f.node.id)).toBeNull();
  });
  it("does not call an unreadable selection inherit", () => {
    const f = fixture(); f.db.exec("DROP TABLE node_permission_selections");
    expect(new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), launchObservations: new SqliteAppliedLaunchObservations(f.db), eventLog: new SqliteRigEventLog(f.db), rigRepo: f.rigRepo, inventory: inventoryOver(f.db) }).getStatus(input("").seatRef)).toMatchObject({ ok: true, status: { permissions: { selectionState: "unknown", nativeEffect: "unverified" } } });
    expect(() => f.store.apply(binding(f.node.id), "codex")).toThrow();
  });
  it.each([
    { sender: undefined, operator: " human@example.test ", expected: "human@example.test" },
    { sender: "real-operator", operator: " human@example.test ", expected: "real-operator" },
    { sender: "real-operator", operator: undefined, expected: "real-operator" },
  ])("real HTTP route audits header or fallback: %j", async ({ sender, operator, expected }) => {
    const f = fixture(); const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    app.use("*", async (c, next) => {
      const seatWriter = new SqliteSeatWriter(f.db, f.registry);
      const sessionRecords = new SqliteSessionRecords(f.db);
      const persistence = seatPersistence(f.db);
      const seatLifecycleStore = persistence.seatLifecycleStoreFor({ rigRepo: f.rigRepo, sessionRecords, eventBus: f.eventBus, seatWriter });
      for (const [key, value] of Object.entries({ daemonStartedAt: new Date("2020-01-01T00:00:00.000Z"), rigRepo: f.rigRepo, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), sessionRegistry: f.registry, eventBus: f.eventBus, tmuxAdapter: {}, startupReadPorts: testSeatStartupPorts(f.db).startupStore, seatInventory: inventoryOver(f.db), seatWriter, sessionRecords, ...persistence, seatLifecycleStore })) c.set(key, value);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    const url = "/api/seat/set-permissions/dev-owner%40permissions";
    const request = { method: "POST", body: JSON.stringify({ mode: "full_bypass", reason: "explicit choice", operator, actor: "ignored" }),
      headers: { "content-type": "application/json", ...(sender ? { "x-openrig-session": sender } : {}) } };
    const before = lineage(f.db);
    const response = await app.request(url, request);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true, changed: true });
    expect(f.store.read(f.node.id)?.actor).toBe(expected);
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.permissions_changed'").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ actor: expected, reason: "explicit choice", effect: "future_launches_only" });
    expect(lineage(f.db)).toBe(before);
  });
  it.each([
    [{ mode: "floor", reason: "choice", actor: "not-the-operator-field" }, "Sender identity is required; pass --operator <address> when running outside a managed seat."],
    [{ operator: "human@example.test", reason: "choice" }, "mode is required"],
    [{ operator: "human@example.test", mode: "floor" }, "reason is required"],
  ])("names the missing set-permissions field for %j", async (body, error) => {
    const app = new Hono(); app.route("/api/seat", seatRoutes);
    const response = await app.request("/api/seat/set-permissions/dev-owner%40permissions", {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
  });
  it.each(["null", "[]", "{"])("keeps malformed or non-object body %s a missing-mode error with a sender", async (body) => {
    const app = new Hono(); app.route("/api/seat", seatRoutes);
    const response = await app.request("/api/seat/set-permissions/dev-owner%40permissions", {
      method: "POST", body, headers: { "content-type": "application/json", "x-openrig-session": "operator" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "mode is required" });
  });
  it.each(["codex", "claude-code"])("legacy restore resolves current stored selection for %s", async runtime => {
    const f = fixture(runtime); await f.service.setPermissions(input(runtime === "codex" ? "full_bypass" : "auto"));
    const resume = vi.fn(() => Promise.resolve({ ok: false, code: "offline", message: "stop" }));
    const ctx = { seatMcpSelection: { selection: (id: Parameters<typeof readSeatMcpServers>[1]) => readSeatMcpServers(f.db, id) }, restoreSeatFacts: testSeatInventoryFacts(f.db), db: f.db, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), rigRepo: f.rigRepo, sessionRegistry: f.registry, sessionRecords: new SqliteSessionRecords(f.db), appliedLaunchStore: new SqliteAppliedLaunchObservations(f.db),
      claudeResume: { canResume: () => runtime === "claude-code", resume }, codexResume: { canResume: () => runtime === "codex", resume } };
    const attemptResume = Reflect.get(RestoreOrchestrator.prototype, "attemptResume") as (
      nodeId: string, session: string, resumeType: string, token: string, cwd: string, extra: unknown, model: string, posture: string,
    ) => Promise<unknown>;
    await attemptResume.call(ctx, f.node.id, "seat", runtime === "codex" ? "codex_id" : "claude_id", "original", "/inert", null, "model", "floor");
    expect(resume).toHaveBeenCalledWith(...(runtime === "codex"
      ? ["seat", "codex_id", "original", "/inert", null, "full_bypass", "model"]
      : ["seat", "claude_id", "original", "/inert", "floor", "model", "auto", f.node.id]));
  });
  it.each(["fresh", "resume", "fork"])("shared startup applies selected Claude auto on %s and keeps inherited posture separate", async path => {
    const f = fixture("claude-code"); await f.service.setPermissions(input("auto"));
    const launchHarness = vi.fn(() => Promise.resolve({ ok: false as const, error: "offline stop before native launch" }));
    const adapter = stubOf<RuntimeAdapter>({ runtime: "claude-code", project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }), launchHarness });
    const orchestrator = composeStartupOrchestrator(composeRigRepository(f.db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: f.db, launchObservations: new SqliteAppliedLaunchObservations(f.db), seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), seatWriter: new SqliteSeatWriter(f.db, f.registry), outboxPorts: testOutboxPorts(f.db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(f.db), sessionRecords: f.registry.sessionRecords, eventBus: f.eventBus, tmuxAdapter: {} as TmuxAdapter });
    await orchestrator.startNode({ rigId: f.rig.id, nodeId: f.node.id, sessionId: f.session.id,
      binding: { ...binding(f.node.id), launchPosture: "full_bypass" }, adapter, plan: stubOf<ProjectionPlan>({ entries: [] }),
      resolvedStartupFiles: [], startupActions: [], isRestore: path === "resume",
      ...(path === "resume" ? { resumeToken: "retained", resumeType: "claude_id" } : {}),
      ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
    expect(launchHarness).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "auto", launchPosture: "full_bypass" }), expect.anything());
  });
});

// workspaces-pocg.15.4: the domain no longer builds its NativePermissionStore, so its wiring is read where it is built. A text scan of
// each construction: the store must be built on the handle the domain used before (the daemon db; a route's rigRepo.db).
describe("the native permission store is handed in on the handle the domain used to build it on (workspaces-pocg.15.4)", () => {
  const STORE_ON_DB = "nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db))";
  const src = (rel: string) => readFileSync(join(import.meta.dirname, "../src", rel), "utf-8");
  const constructions = (text: string, ctor: string) => {
    const found: string[] = [];
    for (let at = text.indexOf(`new ${ctor}({`); at >= 0; at = text.indexOf(`new ${ctor}({`, at + 1)) found.push(text.slice(at, text.indexOf("});", at)));
    return found;
  };

  it("startup.ts composes both orchestrators with a store on the daemon db", () => {
    const startup = src("startup.ts");
    const source = ts.createSourceFile("startup.ts", startup, ts.ScriptTarget.Latest, true);
    const restores: ts.CallExpression[] = [];
    const startups: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeRestoreOrchestrator") restores.push(node);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeStartupOrchestrator") startups.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(restores, "exactly one restore composition is built").toHaveLength(1);
    expect(must(restores[0]).getText(source)).toContain(STORE_ON_DB);
    expect(startups).toHaveLength(1);
    expect(must(startups[0]).getText(source)).toContain(STORE_ON_DB);
  });

  it("a restore hands its own store to the StartupOrchestrator it builds", () => {
    const restore = src("adapters/sqlite-restore-composition.ts");
    expect(restore.match(/composeStartupOrchestrator\(deps\.composedRigRepo,/g)).toHaveLength(1);
    expect(restore).toMatch(/composeStartupOrchestrator\(deps\.composedRigRepo,\s*\{[^}]*nativePermissions: deps\.nativePermissions/s);
    const built = constructions(src("adapters/sqlite-lifecycle-a-composition.ts"), "StartupOrchestrator");
    expect(built).toHaveLength(1);
    expect(built[0]).toContain("nativePermissions: deps.nativePermissions");
  });

  it("createApp builds the one store on the rig database, and every seat route reads it from the context", () => {
    const server = src("server.ts");
    expect(server).toContain("const nativePermissions = new NativePermissionStore(new SqliteNativePermissionRecords(rigDb));");
    expect(server).toMatch(/c\.set\("nativePermissions"[^)]*, nativePermissions\);/);
    const routes = src("routes/seat.ts");
    const serverSource = ts.createSourceFile("server.ts", server, ts.ScriptTarget.Latest, true);
    const statusCompositions: ts.CallExpression[] = [];
    const findStatusCompositions = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeSeatStatusService") {
        statusCompositions.push(node);
      }
      ts.forEachChild(node, findStatusCompositions);
    };
    findStatusCompositions(serverSource);
    expect(statusCompositions, "exactly one seatStatusService composition in createApp").toHaveLength(1);
    const statusCall = must(statusCompositions[0]);
    expect(statusCall.arguments[0]?.getText(serverSource)).toBe("deps.composedRigRepo");
    const statusArg = statusCall.arguments[1];
    expect(statusArg !== undefined && ts.isObjectLiteralExpression(statusArg)).toBe(true);
    const statusProps = statusArg !== undefined && ts.isObjectLiteralExpression(statusArg)
      ? statusArg.properties.map((prop) => prop.getText(serverSource))
      : [];
    expect(statusProps).toContain("eventLog: deps.eventBus.eventLog");
    expect(statusProps).toContain("inventory: deps.seatInventory");
    expect(statusProps).toContain("nativePermissions");
    expect(statusProps).toContain("launchObservations");
    expect(server).toMatch(/c\.set\("seatStatusService", seatStatusService\)/);
    expect(routes.match(/seatStatusService\(c\)/g)).toHaveLength(3);
    expect(routes).toMatch(/c\.get\("seatStatusService"\)/);
    for (const name of ["composeSeatHandoverService", "composeSeatSwitchClientService"]) {
      const calls = routes.match(new RegExp(`${name}\\(c\\.get\\([\\s\\S]*?\\n  \\}\\);`, "g")) ?? [];
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("nativePermissions: nativePermissionsOf(c)");
    }
    expect(src("routes/native-permissions-of.ts")).toMatch(/c\.get\("nativePermissions"[^)]*\)/);
  });
});

// The adapters run their real command builders; injected transport refuses before any input.
const fsOps = { readFile: () => { throw new Error("absent fixture"); }, writeFile: () => { throw new Error("unexpected write"); }, exists: () => false, mkdirp: () => { return; }, copyFile: () => { return; } };
function refusedTransport() {
  const send = vi.fn<(...args: unknown[]) => Promise<{ ok: false; code: string; message: string }>>(() => Promise.resolve({ ok: false as const, code: "offline", message: "offline transport" }));
  return { tmux: stubOf<TmuxAdapter>({ sendShellCommand: send, sendText: send }), send };
}
describe("S03 selected arguments and unchanged defaults", () => {
  it.each(["fresh", "resume", "fork"])("Codex explicit full_bypass includes sandbox AND approval for %s", async path => {
    const t = refusedTransport(); const adapter = new CodexRuntimeAdapter({ tmux: t.tmux, fsOps });
    await adapter.launchHarness({ ...binding(), launchPosture: "full_bypass" }, { name: mintSessionName("seat"),
      ...(path === "resume" ? { resumeToken: "original" } : {}),
      ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
    expect(t.send.mock.calls[0]?.[1]).toContain("codex -s danger-full-access -a never");
  });
  it("Codex legacy resume uses the same explicit selection", async () => {
    const t = refusedTransport(); await new CodexResumeAdapter(t.tmux, { settleMs: 1 }).resume(mintSessionName("seat"), "codex_id", "original", "/inert", null, "full_bypass");
    expect(t.send.mock.calls[0]?.[1]).toContain("codex -s danger-full-access -a never '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' resume");
  });
  it("keeps unset, floor and named-profile behavior while legacy YOLO sets full bypass", () => {
    expect(codexPostureArg("", {})).toBe(" -s workspace-write");
    expect(codexPostureArg(" -p 'custom'", {})).toBe(" -p 'custom'");
    expect(codexPostureArg("", { OPENRIG_YOLO: "1" })).toBe(" -s danger-full-access -a never");
    expect(codexPostureArg("", { OPENRIG_YOLO: "1" }, "floor")).toBe(" -s workspace-write");
  });
  it.each(["fresh", "resume", "fork"])("Claude supported auto wins over inherited bypass on %s", async path => {
    vi.stubEnv("OPENRIG_YOLO", "1"); const t = refusedTransport();
    const adapter = new ClaudeCodeAdapter({ tmux: t.tmux, fsOps, claudeManagedLaunch: fakeManaged(["acceptEdits", "auto"]) });
    await adapter.launchHarness({ ...binding(), launchPosture: "full_bypass", permissionMode: "auto" }, { name: mintSessionName("seat"),
      ...(path === "resume" ? { resumeToken: "original" } : {}),
      ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
    const command = t.send.mock.calls[0]?.[1]; expect(command).toContain("--permission-mode auto");
    expect(command).not.toContain("skip-permissions"); expect(command).not.toContain("acceptEdits");
  });
  it.each([null, ["acceptEdits"]])("refuses unknown/unsupported Claude auto before any transport call (%j)", async modes => {
    const t = refusedTransport();
    const adapter = new ClaudeCodeAdapter({ tmux: t.tmux, fsOps, claudeManagedLaunch: fakeManaged(modes) });
    expect(await adapter.launchHarness({ ...binding(), permissionMode: "auto" }, { name: mintSessionName("seat") })).toMatchObject({ ok: false });
    expect(t.send).not.toHaveBeenCalled();
    expect(await new ClaudeResumeAdapter(t.tmux, { settleMs: 1, claudeManagedLaunch: fakeManaged(modes) }).resume(mintSessionName("seat"), "claude_id", "original", "/inert", "full_bypass", null, "auto", mintNodeId("node"))).toMatchObject({ ok: false, code: "permission_selection_refused" });
    expect(t.send).not.toHaveBeenCalled();
  });
  it("Claude legacy resume carries the supported explicit mode", async () => {
    const t = refusedTransport(); await new ClaudeResumeAdapter(t.tmux, { settleMs: 1, claudeManagedLaunch: fakeManaged(["auto"]) }).resume(mintSessionName("seat"), "claude_id", "original", "/inert", "full_bypass", null, "auto", mintNodeId("node"));
    expect(t.send.mock.calls[0]?.[1]).toContain(`--permission-mode auto ${GUARD_ARGV.join(" ")} --resume`); // OF-250
    expect(observeClaudePermission("--permission-mode auto")).toMatchObject({ value: "auto" });
  });
  it("separates normalized launch arguments from native enforcement and refuses missing help semantics", () => {
    for (const applied of [observeCodexSandbox("-s danger-full-access -a never"), observeClaudePermission("--permission-mode auto")]) {
      const result = diagnoseRuntimePosture({ runtime: applied.runtime, cwd: "/inert", applied, fs: stubOf<NonNullable<Parameters<typeof diagnoseRuntimePosture>[0]["fs"]>>({}), clock: systemClock });
      expect(result.enforcement).toMatchObject({ state: "unknown", expected: applied.value, effective: null, reason: "native_permission_effect_unverified" });
    }
    expect(parseClaudePermissionModes('--permission-mode <mode>  (choices: "default", "acceptEdits", "auto")')).toEqual(["default", "acceptEdits", "auto"]);
    expect(parseClaudePermissionModes("unreadable options")).toBeNull();
    expect(() => validateNativePermissionSelection("claude-code", "auto", null)).toThrow(/unavailable/);
  });
});
