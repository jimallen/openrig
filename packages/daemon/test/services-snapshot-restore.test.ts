import { systemClock } from "../src/adapters/system-clock.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import type { RigServicesSpec } from "../src/domain/rig-services-types.js";
import { must } from "./helpers/must.js";

function mockExec(responses?: Record<string, string | Error>): ExecFn {
  return (cmd: string) => {
    if (responses) {
      for (const [pattern, response] of Object.entries(responses)) {
        if (cmd.includes(pattern)) {
          if (response instanceof Error) return Promise.reject(response);
          return Promise.resolve(response);
        }
      }
    }
    return Promise.resolve("");
  };
}

const COMPOSE_PS_HEALTHY = JSON.stringify({
  Service: "vault",
  State: "running",
  Status: "Up",
  Health: "healthy",
});

describe("Services snapshot/restore/teardown (T04)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
  });

  afterEach(() => { db.close(); });

  function seedRigWithServices(spec: RigServicesSpec) {
    const rig = setup.rigRepo.createRig("test-rig");
    setup.rigRepo.setServicesRecord(rig.id, {
      kind: "compose",
      specJson: JSON.stringify(spec),
      rigRoot: "/tmp/test-rig",
      composeFile: spec.composeFile,
      projectName: "test-rig",
      latestReceiptJson: JSON.stringify({
        kind: "compose",
        composeFile: spec.composeFile,
        projectName: "test-rig",
        services: [{ name: "vault", status: "running", health: "healthy" }],
        waitFor: [],
        capturedAt: new Date().toISOString(),
      }),
    });
    return rig;
  }

  it("snapshot captures env receipt from services record", () => {
    const spec: RigServicesSpec = { kind: "compose", composeFile: "docker-compose.yml" };
    const rig = seedRigWithServices(spec);

    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "manual");

    expect(snapshot.data.envReceipt).toBeDefined();
    expect(must(snapshot.data.envReceipt).kind).toBe("compose");
    expect(must(snapshot.data.envReceipt).services).toHaveLength(1);
    expect(must(must(snapshot.data.envReceipt).services[0]).name).toBe("vault");
  });

  // workspaces-pocg.15.3: the receipt's capture time is the daemon's clock reading, written as toISOString writes it; the services
  // record stores it and a snapshot copies it, byte for byte. The clock is fixed far from wall-clock time, with milliseconds.
  it("a captured receipt stores the clock's moment as toISOString text, and a snapshot copies it verbatim (workspaces-pocg.15.3)", async () => {
    const at = "2031-03-04T05:06:07.089Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(at));
      const spec: RigServicesSpec = { kind: "compose", composeFile: "docker-compose.yml" };
      const rig = seedRigWithServices(spec);
      const serviceOrch = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo: setup.rigRepo, composeAdapter: new ComposeServicesAdapter(mockExec({ " ps ": COMPOSE_PS_HEALTHY })) });

      const receipt = await serviceOrch.captureReceipt(rig.id);
      expect(receipt?.capturedAt).toBe(at);
      const stored = (db.prepare("SELECT latest_receipt_json FROM rig_services WHERE rig_id = ?").get(rig.id) as { latest_receipt_json: string }).latest_receipt_json;
      expect(stored).toContain(`"capturedAt":"${at}"`);

      const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "manual");
      const data = (db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshot.id) as { data: string }).data;
      expect(data).toContain(`"capturedAt":"${at}"`);
      expect(data.split(`"capturedAt":`)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("snapshot without services has null envReceipt", () => {
    const rig = setup.rigRepo.createRig("plain-rig");

    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "manual");

    expect(snapshot.data.envReceipt).toBeNull();
  });

  it("teardown calls service teardown for services-enabled rig", async () => {
    const spec: RigServicesSpec = { kind: "compose", composeFile: "docker-compose.yml", downPolicy: "down" };
    const rig = seedRigWithServices(spec);

    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const composeAdapter = new ComposeServicesAdapter(exec);
    const serviceOrch = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo: setup.rigRepo, composeAdapter });

    // Inject service orchestrator into teardown
    (Reflect.get(setup.teardownOrchestrator, "deps") as { serviceOrchestrator?: ServiceOrchestrator }).serviceOrchestrator = serviceOrch;

    const result = await setup.teardownOrchestrator.teardown(rig.id);

    expect(result.errors).toHaveLength(0);
    // Service teardown should have called docker compose down
    const downCalls = exec.mock.calls.filter((c) => (c[0]).includes("down"));
    expect(downCalls.length).toBeGreaterThan(0);
  });

  it("teardown with leave_running policy does not call compose down", async () => {
    const spec: RigServicesSpec = { kind: "compose", composeFile: "docker-compose.yml", downPolicy: "leave_running" };
    const rig = seedRigWithServices(spec);

    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const composeAdapter = new ComposeServicesAdapter(exec);
    const serviceOrch = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo: setup.rigRepo, composeAdapter });

    (Reflect.get(setup.teardownOrchestrator, "deps") as { serviceOrchestrator?: ServiceOrchestrator }).serviceOrchestrator = serviceOrch;

    const result = await setup.teardownOrchestrator.teardown(rig.id);

    expect(result.errors).toHaveLength(0);
    // leave_running = no docker compose down call
    const downCalls = exec.mock.calls.filter((c) => (c[0]).includes("down"));
    expect(downCalls).toHaveLength(0);
  });

  it("teardown without services does not attempt service teardown", async () => {
    const rig = setup.rigRepo.createRig("plain-rig");

    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const composeAdapter = new ComposeServicesAdapter(exec);
    const serviceOrch = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo: setup.rigRepo, composeAdapter });

    (Reflect.get(setup.teardownOrchestrator, "deps") as { serviceOrchestrator?: ServiceOrchestrator }).serviceOrchestrator = serviceOrch;

    const result = await setup.teardownOrchestrator.teardown(rig.id);

    expect(result.errors).toHaveLength(0);
    expect(exec).not.toHaveBeenCalled();
  });

  it("snapshot continuity is receipt_only without checkpoint hooks", () => {
    const spec: RigServicesSpec = { kind: "compose", composeFile: "docker-compose.yml" };
    const rig = seedRigWithServices(spec);

    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "manual");

    // envReceipt is present but there are no checkpoint artifacts
    expect(snapshot.data.envReceipt).toBeDefined();
    // No envCheckpoint field — receipt-only honesty
    const snapshotData: Record<string, unknown> = { ...snapshot.data };
    expect(snapshotData["envCheckpoint"]).toBeUndefined();
  });
});
