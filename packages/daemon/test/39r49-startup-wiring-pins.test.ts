// workspaces-39r49 batch A: startup and server wiring that no test observed. Each case drives the real createDaemon composition and
// captures the one closure it wires, then checks what that closure does (the P16 wiring-pin pattern, startup-wiring-pins.test.ts).
//   L226/L229 R9: the internal handover reports a refused final cutover as deferred, so the renewal stays pending.
//   L245 P11: both runtime adapters record a projection with ISO-8601 written_at text.
//   L490 M10: the pod instantiator's archived-rig reconcile reaches the root reconciler.
//   L529 M4/M5: the renewal observer counts only an own runtime key as registered, and reads a Claude seat's background jobs.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import * as runningNameComposition from "../src/adapters/sqlite-running-name-composition.js";
import { PendingRenewalRunner } from "../src/adapters/pending-renewal-runner.js";
import * as seatRoutes from "../src/routes/seat.js";
import { Reconciler } from "../src/domain/reconciler.js";
import type { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import * as seatLostHealth from "../src/domain/seat-lost-health.js";
import * as seatBackgroundJobs from "../src/domain/seat-background-jobs.js";
import * as queueSeatTasksModule from "../src/adapters/queue-seat-tasks.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import type { PendingRenewal } from "../src/domain/seat-pending-renewal.js";
import { instantOf } from "../src/domain/time-values.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";

const podComposition = vi.spyOn(runningNameComposition, "composePodRigInstantiator");
const renewalBind = vi.spyOn(PendingRenewalRunner.prototype, "bind");
// startup destructures these two from their modules while it composes, so they are spied before createDaemon runs.
const inventory = vi.spyOn(seatLostHealth, "inventoryOfLiveRigsWithActivity");
const jobs = vi.spyOn(seatBackgroundJobs, "claudeSeatBackgroundJobs");
const queueTasksSpy = vi.spyOn(queueSeatTasksModule, "queueSeatTasks");
let db: Database.Database;
let deps: AppDeps;
let app: Awaited<ReturnType<typeof createDaemon>>["app"];

beforeAll(async () => {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null });
  db = daemon.db;
  deps = daemon.deps;
  app = daemon.app;
}, 60_000);

afterAll(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("the internal renewal handover reports a refused final cutover as deferred, an allowed one as failed with its message (L226/L229 R9)", async () => {
  const ports = renewalBind.mock.calls.at(-1)?.[0];
  if (!ports) throw new Error("createApp did not bind the pending renewal runner");
  expect(deps.tmuxAdapter.deliveryGuard).toBeDefined();
  const cutovers: boolean[] = [];
  const service = vi.spyOn(seatRoutes, "seatHandoverService").mockImplementation(() => stubOf<SeatHandoverService>({
    handover: async (_input, beforeTermination) => {
      if (!beforeTermination) throw new Error("the renewal handover passed no final cutover check");
      cutovers.push(await beforeTermination());
      return { ok: false, code: "missing_reason", message: "the successor was not started", guidance: "retry" };
    },
  }));
  const row = stubOf<PendingRenewal>({ seat: "build-impl@renewal-rig", source: "fresh", reason: "test refresh", requestedBy: "exec-cos@renewal-rig" });
  expect(await ports.handover(row, () => Promise.resolve(false))).toEqual({ ok: false, deferred: true });
  expect(await ports.handover(row, () => Promise.resolve(true))).toEqual({ ok: false, deferred: false, message: "the successor was not started" });
  expect(cutovers).toEqual([false, true]);
  service.mockRestore();
});

it("both runtime adapters record a projection with ISO-8601 written_at text (L245 P11)", () => {
  const adapters = deps.runtimeAdapters;
  if (!adapters) throw new Error("runtime adapters not wired");
  for (const runtime of ["claude-code", "codex"]) {
    const adapter = adapters[runtime];
    const record: unknown = Reflect.get(adapter ?? {}, "recordProjection");
    if (typeof record !== "function") throw new Error(runtime + " adapter has no recordProjection");
    const target = "/projection-probe/" + runtime + "/settings.json";
    Reflect.apply(record, adapter, [target, "{}"]);
    const row: unknown = db.prepare("SELECT written_at FROM projection_manifest WHERE target_path = ?").get(target);
    const writtenAt = typeof row === "object" && row !== null && "written_at" in row ? row.written_at : null;
    expect(typeof writtenAt, runtime).toBe("string");
    expect(String(writtenAt), runtime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
});

it("the pod instantiator's archived-rig reconcile reaches the root reconciler with the rig id (L490 M10)", async () => {
  const wired = podComposition.mock.calls.at(-1)?.[0]?.archivedRigReconciler;
  if (!wired) throw new Error("createDaemon did not wire the pod instantiator's archived-rig reconciler");
  const reconcile = vi.spyOn(Reconciler.prototype, "reconcileArchivedRigs").mockResolvedValue({ checked: 0, detached: 0, errors: [] });
  const rig = deps.rigRepo.createRig("reconcile-rig");
  await wired.reconcile(rig.id);
  expect(reconcile).toHaveBeenCalledWith(rig.id);
  reconcile.mockRestore();
});

it("the renewal observer counts only an own runtime key as registered and reads a Claude seat's background jobs (L529 M4/M5)", async () => {
  const runner = deps.pendingRenewalRunner;
  const store = deps.pendingRenewals;
  const activity = deps.agentActivityStore;
  if (!runner || !store || !activity) throw new Error("pending renewal dependencies not wired");
  jobs.mockResolvedValue(0);
  const rig = deps.rigRepo.createRig("renewal-rig");
  const node = deps.rigRepo.addNode(rig.id, logicalId("build.impl"), { runtime: "claude-code" });
  const seat = sessionName("build-impl@renewal-rig");
  const session = deps.sessionRegistry.registerSession(node.id, seat);
  forceSessionStatus(deps.sessionRegistry, session.id, "running");
  seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: seat });
  const now = instantOf(new Date());
  const idle: AgentActivity = { state: "idle", reason: "Stop", evidenceSource: "runtime_hook", sampledAt: now, eventAt: now, evidence: "Stop", rawEvent: "Stop", runtime: "claude-code" };
  const entry = stubOf<NodeInventoryEntry>({ nodeId: node.id, rigId: rig.id, rigName: "renewal-rig", logicalId: logicalId("build.impl"), canonicalSessionName: seat, runtime: "constructor", sessionStatus: "running", startupStatus: "ready", agentActivity: idle });
  inventory.mockResolvedValue([entry]);
  vi.spyOn(activity, "recentRecorded").mockReturnValue([idle]);
  const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
  runner.bind({ hold: () => Promise.resolve(null), handover });
  const request = () => app.request("/api/seat/handover/" + encodeURIComponent(seat), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "test refresh" }),
  });

  // M4: a prototype key such as "constructor" is not a registered runtime adapter; its background jobs cannot be read.
  expect((await request()).status).toBe(202);
  await runner.tick();
  await runner.tick();
  expect(handover).not.toHaveBeenCalled();
  const unregistered = store.list(seat).at(-1);
  expect(unregistered?.state).toBe("pending");
  expect(unregistered && "detail" in unregistered ? unregistered.detail : undefined).toContain("background jobs could not be read");
  if (!unregistered) throw new Error("missing pending request");
  expect(store.cancel(unregistered.id)).toBe(true);

  // M5: a Claude seat's background jobs are read from its pane; none running lets the handover go ahead.
  entry.runtime = "claude-code";
  expect((await request()).status).toBe(202);
  await runner.tick();
  await runner.tick();
  expect(jobs).toHaveBeenCalledWith(expect.objectContaining({ target: seat }));
  expect(handover).toHaveBeenCalledTimes(1);
  expect(store.list(seat).at(-1)).toMatchObject({ state: "completed" });
}, 60_000);

it("sqliteOpenQueueRows wired at startup excludes prior-node rows via seatDirectory when liveNodeId is omitted (workspaces-39r49 L920 R260)", async () => {
  const wiredQueueRows = queueTasksSpy.mock.calls.at(-1)?.[0];
  if (!wiredQueueRows) throw new Error("createDaemon did not wire sqliteOpenQueueRows into queueSeatTasks");
  if (!deps.queueRepo) throw new Error("queueRepo not wired");
  const rig = deps.rigRepo.createRig("dir-fallback-rig");
  const node = deps.rigRepo.addNode(rig.id, logicalId("dev.dir"), { runtime: "terminal" });
  const seat = sessionName("dev-dir@dir-fallback-rig");
  const session = deps.sessionRegistry.registerSession(node.id, seat);
  forceSessionStatus(deps.sessionRegistry, session.id, "running");

  const item = await deps.queueRepo.create({ sourceSession: seat, destinationSession: seat, body: "directory-fallback pin", nudge: false });
  expect(wiredQueueRows.openIdsFor(seat, 20)).toContain(item.qitemId);

  db.prepare("UPDATE queue_items SET destination_node_id = ?, destination_node_recorded = 1 WHERE qitem_id = ?").run("node-replaced-before-dir-fallback", item.qitemId);
  // Call WITHOUT liveNodeId so openIdsFor must use the seatDirectory passed to sqliteOpenQueueRows(db, seatDirectory).
  expect(wiredQueueRows.openIdsFor(seat, 20)).toEqual([]);
});
