import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { parseRuntime } from "../src/domain/runtime.js";
import { SETTINGS_VALID_KEYS } from "../src/domain/user-settings/settings-store.js";
import { must } from "./helpers/must.js";

describe("retired pda runtime", () => {
  it("rejects pda in new rig specs with a clear runtime error", () => {
    const spec = {
      version: "0.2", name: "legacy-check", pods: [{ id: "dev", label: "Dev", members: [
        { id: "seat", agent_ref: "local:agents/seat", profile: "default", runtime: "pda", cwd: "/work", pda: { agent: "research" } },
      ], edges: [] }], edges: [],
    };
    const result = RigSpecSchema.validate(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/(?:unknown|unsupported|removed).*pda|pda.*(?:unknown|unsupported|removed)/i);
    const withoutBlock = { ...spec, pods: [{ ...must(spec.pods[0]), members: [
      { id: "seat", agent_ref: "local:agents/seat", profile: "default", runtime: "pda", cwd: "/work" },
    ] }] };
    const bareResult = RigSpecSchema.validate(withoutBlock);
    expect(bareResult.valid).toBe(false);
    expect(bareResult.errors.join("\n")).toMatch(/unsupported runtime 'pda'/i);
  });

  it("does not recognize pda or omp as runnable runtimes", () => {
    expect(parseRuntime("pda")).toBeNull();
    expect(parseRuntime("omp")).toBeNull();
    expect(parseRuntime("pi")).toBe("pi");
  });

  it("rejects omp in new rig specs with a clear runtime error", () => {
    const spec = {
      version: "0.2", name: "legacy-omp", pods: [{ id: "dev", label: "Dev", members: [
        { id: "seat", agent_ref: "local:agents/seat", profile: "default", runtime: "omp", cwd: "/work" },
      ], edges: [] }], edges: [],
    };
    const result = RigSpecSchema.validate(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/unsupported runtime 'omp'/i);
  });

  it("no longer exposes the retired cost setting", () => {
    expect(SETTINGS_VALID_KEYS).not.toContain("usage.pda_cost_facts");
    expect(SETTINGS_VALID_KEYS).toContain("usage.pi_cost_facts");
  });
});

it("keeps a stored pda seat visible as unsupported after daemon startup", async () => {
  const { createDb } = await import("../src/db/connection.js");
  const { migrate } = await import("../src/db/migrate.js");
  const { ALL_MIGRATIONS } = await import("../src/db/all-migrations.js");
  const { createDaemon } = await import("../src/startup.js");
  const root = mkdtempSync(join(tmpdir(), "k9ux-legacy-"));
  const path = join(root, "daemon.db");
  const db = createDb(path);
  migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs (id, name) VALUES ('rig-legacy', 'legacy');
    INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pda_binding)
      VALUES ('node-legacy', 'rig-legacy', 'dev.legacy', 'pda', '/project', '{"agent":"legacy"}'),
             ('node-control', 'rig-legacy', 'dev.control', 'terminal', '/project', NULL);`);
  db.prepare("UPDATE nodes SET cwd = ? WHERE rig_id = ?").run(root, "rig-legacy");
  db.close();
  const previous = process.env["OPENRIG_NO_KERNEL"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  try {
    const daemon = await createDaemon({ dbPath: path, tmuxExec: () => Promise.reject(new Error("can't find session")) });
    try {
      expect((await daemon.app.request("/api/activity/pda-usage")).status).toBe(404);
      expect((await daemon.app.request("/api/sessions/dev-legacy%40legacy/pda-release", { method: "POST" })).status).toBe(404);
      const response = await daemon.app.request("/api/rigs/rig-legacy/nodes");
      expect(response.status).toBe(200);
      const rows = await response.json() as { logicalId: string; runtime: string; runtimeSupport?: string }[];
      expect(rows.find((row) => row.logicalId === "dev.legacy")).toEqual(expect.objectContaining({ runtime: "pda", runtimeSupport: "unsupported" }));
      expect(rows.find((row) => row.logicalId === "dev.control")?.runtime).toBe("terminal");
      expect(daemon.db.prepare("SELECT pda_binding FROM nodes WHERE id = 'node-legacy'").get()).toEqual({ pda_binding: '{"agent":"legacy"}' });
      const { rigId } = await import("../src/domain/rig-id.js");
      const current = must(daemon.deps.rigRepo.getRig(rigId("rig-legacy")));
      const snapshot = daemon.deps.snapshotRepo.createSnapshot(current.rig.id, "auto-pre-down", {
        rig: current.rig, nodes: current.nodes, edges: current.edges, sessions: [], checkpoints: {},
      });
      const outcome = await daemon.deps.restoreOrchestrator.orchestrator.restore(snapshot.id, { adapters: {} });
      expect(JSON.stringify(outcome)).toMatch(/unsupported.*pda|pda.*unsupported/i);
      expect(daemon.db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE node_id = 'node-legacy'").get()).toEqual({ count: 0 });
      expect(daemon.db.prepare("SELECT pda_binding FROM nodes WHERE id = 'node-legacy'").get()).toEqual({ pda_binding: '{"agent":"legacy"}' });
    } finally { daemon.db.close(); }
  } finally {
    if (previous === undefined) delete process.env["OPENRIG_NO_KERNEL"]; else process.env["OPENRIG_NO_KERNEL"] = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it("keeps a stored omp seat visible as unsupported, refuses launchNode with unsupported_runtime, and restores as attention_required with 0 sessions (U9 F8)", async () => {
  const { createDb } = await import("../src/db/connection.js");
  const { migrate } = await import("../src/db/migrate.js");
  const { ALL_MIGRATIONS } = await import("../src/db/all-migrations.js");
  const { createDaemon } = await import("../src/startup.js");
  const { rigId } = await import("../src/domain/rig-id.js");
  const { logicalId } = await import("../src/domain/logical-id.js");
  const root = mkdtempSync(join(tmpdir(), "u9-legacy-omp-"));
  const path = join(root, "daemon.db");
  const db = createDb(path);
  migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs (id, name) VALUES ('rig-omp', 'legacy-omp');
    INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd)
      VALUES ('node-omp', 'rig-omp', 'dev.omp', 'omp', '/project'),
             ('node-ctrl', 'rig-omp', 'dev.ctrl', 'terminal', '/project');`);
  db.prepare("UPDATE nodes SET cwd = ? WHERE rig_id = ?").run(root, "rig-omp");
  db.close();
  const previous = process.env["OPENRIG_NO_KERNEL"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  try {
    const daemon = await createDaemon({ dbPath: path, tmuxExec: () => Promise.reject(new Error("can't find session")) });
    try {
      const response = await daemon.app.request("/api/rigs/rig-omp/nodes");
      expect(response.status).toBe(200);
      const rows = await response.json() as { logicalId: string; runtime: string; runtimeSupport?: string }[];
      expect(rows.find((row) => row.logicalId === "dev.omp")).toEqual(expect.objectContaining({ runtime: "omp", runtimeSupport: "unsupported" }));

      // Launcher refuses stored omp with unsupported_runtime and creates 0 sessions (kills M3)
      const launchRes = await daemon.deps.nodeLauncher.launchNode(rigId("rig-omp"), logicalId("dev.omp"));
      expect(launchRes.ok).toBe(false);
      if (!launchRes.ok) expect(launchRes).toMatchObject({ code: "unsupported_runtime", message: "Unsupported runtime 'omp' for dev.omp." });
      expect(daemon.db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE node_id = 'node-omp'").get()).toEqual({ count: 0 });

      // Restore refuses stored omp as attention_required with 0 sessions created (kills M4)
      const current = must(daemon.deps.rigRepo.getRig(rigId("rig-omp")));
      const snapshot = daemon.deps.snapshotRepo.createSnapshot(current.rig.id, "auto-pre-down", {
        rig: current.rig, nodes: current.nodes, edges: current.edges, sessions: [], checkpoints: {},
      });
      const outcome = await daemon.deps.restoreOrchestrator.orchestrator.restore(snapshot.id, { adapters: {} });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        const ompNode = outcome.result.nodes.find((n) => n.logicalId === "dev.omp");
        expect(ompNode?.status).toBe("attention_required");
        expect(ompNode?.error).toBe("Unsupported runtime 'omp' for dev.omp.");
      }
      expect(daemon.db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE node_id = 'node-omp'").get()).toEqual({ count: 0 });
    } finally {
      daemon.hcCoreWatch?.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
    }
  } finally {
    if (previous === undefined) delete process.env["OPENRIG_NO_KERNEL"]; else process.env["OPENRIG_NO_KERNEL"] = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
