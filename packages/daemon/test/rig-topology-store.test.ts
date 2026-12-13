import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { TopologyMaterialization } from "../src/domain/rig-materialization-store.js";
import { logicalId } from "../src/domain/logical-id.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { createFullTestDb, createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of open.splice(0)) db.close(); });
function world() {
  const db = createFullTestDb(); open.push(db);
  const setup = createTestApp(db);
  const pods = new SqlitePodRepository(db);
  return { db, rigs: setup.rigRepo, pods, events: setup.eventBus, store: new SqliteRigMaterializationStore(db, setup.composedRigRepo, new SqliteRigRecords(db, setup.composedRigRepo), pods, setup.eventBus) };
}
function plan(name: string): TopologyMaterialization {
  return { name, version: "0.2", pods: [{ id: "dev", label: "Dev",
    members: [{ logicalId: logicalId("dev.impl"), options: { ok: true, value: { runtime: "terminal", cwd: "/" } }, attachment: { ok: true, value: undefined } }], edges: [] }], edges: [] };
}
function counts(db: Database.Database) { return ["rigs", "pods", "nodes", "edges", "events"].map((table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()); }

describe("SQLite topology store contract", () => {
  it("creates a rig, seat and ordered events through one value-only plan", () => {
    const { db, rigs, store } = world(); const result = store.materializeTopology(plan("contract"));
    expect(result.ok).toBe(true); if (!result.ok) throw new Error("expected success");
    expect(rigs.getRig(result.rigId)?.nodes.map((node) => node.id)).toEqual(result.nodeIds);
    expect(db.prepare("SELECT type FROM events WHERE rig_id = ? ORDER BY seq").all(result.rigId)).toEqual(["rig.created", "pod.created", "node.added", "topology.roster_recorded", "rig.imported"].map((type) => ({ type })));
  });

  it("persists the domain continuity policy when creating a pod", () => {
    const { pods, store } = world(); const request = plan("continuity");
    const pod = request.pods[0]; if (!pod) throw new Error("missing fixture pod");
    pod.continuityPolicy = { enabled: true, syncTriggers: ["manual"] };
    const result = store.materializeTopology(request);
    expect(result.ok).toBe(true); if (!result.ok) throw new Error("expected success");
    expect(pods.getPodByNamespace(result.rigId, "dev")?.continuityPolicyJson).toBe(JSON.stringify({ enabled: true, syncTriggers: ["manual"] }));
  });

  it("persists managed-block destinations for claude-code, codex and pi inside the transaction", () => {
    const { rigs, store } = world();
    const request: TopologyMaterialization = {
      ...plan("managed-blocks"),
      managedBlocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" },
    };
    const result = store.materializeTopology(request);
    expect(result.ok).toBe(true); if (!result.ok) throw new Error("expected success");
    expect(rigs.getRigClaudeManagedBlockFile(result.rigId)).toBe("CLAUDE.local.md");
    expect(rigs.getRigManagedBlockDestination(result.rigId, "codex")).toBe("seat_home");
    expect(rigs.getRigManagedBlockDestination(result.rigId, "pi")).toBe("seat_home");
  });

  it("checks a newly conflicting pod inside the transaction after the plan was made", () => {
    const { db, rigs, store } = world(); const rig = rigs.createRig("conflict");
    const request = { ...plan("conflict"), targetRigId: rig.id };
    rigs.addNode(rig.id, logicalId("dev.existing"), { runtime: "terminal" }); const before = counts(db);
    expect(store.materializeTopology(request)).toEqual({ ok: false, conflict: { kind: "pod_exists", pod: "dev", rig: "conflict" } });
    expect(counts(db)).toEqual(before);
  });

  it("observes a pod conflict committed by another connection after planning", () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-topology-store-"));
    const file = join(dir, "fixture.sqlite");
    const db = createDb(file); migrate(db, migrationsForFullTestDb);
    const other = createDb(file);
    try {
      const setup = createTestApp(db); const rig = setup.rigRepo.createRig("external-change");
      const store = new SqliteRigMaterializationStore(db, setup.composedRigRepo, new SqliteRigRecords(db, setup.composedRigRepo), new SqlitePodRepository(db), setup.eventBus);
      const request = { ...plan("external-change"), targetRigId: rig.id };
      const writer = new RigRepository(new SqliteRigRepositoryRecords(other));
      writer.addNode(rig.id, logicalId("dev.other"), { runtime: "terminal" });
      const before = counts(db);
      expect(store.materializeTopology(request)).toEqual({ ok: false, conflict: { kind: "pod_exists", pod: "dev", rig: "external-change" } });
      expect(counts(db)).toEqual(before);
    } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("returns the duplicate logical id as a closed conflict", () => {
    const { db, rigs, pods, store } = world(); const rig = rigs.createRig("logical");
    pods.createPod(rig.id, "dev", "Dev"); rigs.addNode(rig.id, logicalId("dev.impl"), { runtime: "terminal" }); const before = counts(db);
    expect(store.materializeTopology({ ...plan("logical"), targetRigId: rig.id, existingPodNamespace: "dev" })).toEqual({ ok: false, conflict: { kind: "logical_id_exists", logicalId: "dev.impl", rig: "logical" } });
    expect(counts(db)).toEqual(before);
  });

  it("returns an existing-pod-missing conflict without creating rows", () => {
    const { db, rigs, store } = world(); const rig = rigs.createRig("missing"); const before = counts(db);
    expect(store.materializeTopology({ ...plan("missing"), targetRigId: rig.id, existingPodNamespace: "dev" })).toEqual({ ok: false, conflict: { kind: "existing_pod_missing", pod: "dev", rig: "missing" } });
    expect(counts(db)).toEqual(before);
  });

  it("rolls back the new rig for an unresolved pod-local edge", () => {
    const { db, store } = world(); const request = plan("local-edge"); const pod = request.pods[0]; if (!pod) throw new Error("missing fixture pod");
    pod.edges.push({ from: "impl", to: "missing", kind: "delegates_to" }); const before = counts(db);
    expect(store.materializeTopology(request)).toEqual({ ok: false, conflict: { kind: "pod_edge_missing_node", pod: "dev", from: "impl", to: "missing" } });
    expect(counts(db)).toEqual(before);
  });

  it("rolls back the new rig for an unresolved cross-pod edge", () => {
    const { db, store } = world(); const request = plan("cross-edge");
    request.edges.push({ from: "dev.impl", to: "ops.missing", kind: "delegates_to" }); const before = counts(db);
    expect(store.materializeTopology(request)).toEqual({ ok: false, conflict: { kind: "cross_edge_missing_node", from: "dev.impl", to: "ops.missing" } });
    expect(counts(db)).toEqual(before);
  });

  it("S27 (workspaces-pocg.9, U10) AST boundary: sqlite-rig-materialization-store holds zero persistWithinTransaction tokens and uses appendEventInTransaction", () => {
    const full = fileURLToPath(new URL("../src/adapters/sqlite-rig-materialization-store.ts", import.meta.url));
    const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const tokens: Set<string> = new Set();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) || ts.isStringLiteral(node)) tokens.add(node.text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(tokens.has("persistWithinTransaction")).toBe(false);
    expect(tokens.has("appendEventInTransaction")).toBe(true);
  });

  it("S27 (workspaces-pocg.9, U10) SQLite rollback & post-commit subscriber order: rolls back byte-identically with 0 notifications on event insert abort, then commits and delivers exact order", () => {
    const { db, events, store } = world();
    const heard: string[] = [];
    const unsub = events.subscribe((ev) => { heard.push(ev.type); });
    db.exec(`
      CREATE TRIGGER fail_rig_imported_insert
      BEFORE INSERT ON events
      WHEN NEW.type = 'rig.imported'
      BEGIN
        SELECT RAISE(ABORT, 'injected rig.imported failure');
      END;
    `);
    const beforeBytes = Buffer.from(db.serialize());
    try {
      expect(() => store.materializeTopology(plan("rb-event"))).toThrow("injected rig.imported failure");
      expect(Buffer.from(db.serialize()).equals(beforeBytes)).toBe(true);
      expect(heard).toEqual([]);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_rig_imported_insert;");
    }

    const ok = store.materializeTopology(plan("ok-event"));
    unsub();
    expect(ok.ok).toBe(true);
    expect(heard).toEqual(["rig.created", "pod.created", "node.added", "topology.roster_recorded", "rig.imported"]);
  });
});
