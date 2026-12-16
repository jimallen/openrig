// OPR.0.4.8.3 Seam B (R6) — full-thread discrimination pins: the permission_policy REF +
// resolved posture survive materialize → columns → export → DB-REOPEN, with member-over-rig
// precedence and the dev-guard restart ruling (a custom surface:flag policy restores to
// full_bypass) proven against a REOPENED database handle. Every pin here discriminates
// against the pre-Seam-B tip (none of the columns/threading exist at 80336ff0/4694e86d).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFullTestDb, createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { resolvePermissionPolicyAttachment } from "../src/domain/permission-policy/policy-ref.js";
import { claudePostureFlag, codexPostureArg, piTrust } from "../src/adapters/yolo-mode.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { effortPrecedence } from "../src/domain/seat-effort.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { must } from "./helpers/must.js";

const RIG_ROOT = existingRigRoot("policy-rig");
const CUSTOM_POLICY = `---
policy_schema_version: 1
name: operator-full
source: custom
description: full-bypass flag policy (Seam-A-complete fixture)
surface: flag
launch_posture: full_bypass
---
# Operator full
`;

function agentYaml(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
}

function rawMember(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", ...over };
}

function rawSpec(members: Record<string, unknown>[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "0.2",
    name: "policy-rig",
    pods: [{ id: "dev", label: "Dev", members, edges: [] }],
    edges: [],
    ...over,
  };
}

function fsOps() {
  return {
    readFile: (p: string) => {
      if (p.includes("agents/impl")) return agentYaml("impl");
      if (p.includes("policies/operator-full.md")) return CUSTOM_POLICY;
      throw new Error(`Not found: ${p}`);
    },
    exists: (p: string) => p.includes("agents/impl") || p.includes("policies/operator-full.md"),
  };
}

describe("Seam B R6 — full-thread plumb (materialize → columns → export)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db, { podInstantiatorFsOps: fsOps() });
  });
  afterEach(() => { db.close(); });

  it("rig-level + member refs land on their rows; member OVERRIDES rig at resolution (precedence)", async () => {
    const spec = rawSpec(
      [rawMember("impl", { permission_policy: "builtin:locked" }), rawMember("helper")],
      { permission_policy: "builtin:yolo" },
    );
    const outcome = await setup.podInstantiator.materializeStructured(spec, RIG_ROOT);
    expect(outcome.ok).toBe(true);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;

    // rig row carries the rig ref
    expect(setup.rigRepo.getRigPermissionPolicy(mintRigId(rigId))).toBe("builtin:yolo");
    // member's OWN ref on its node column; ref-less pod-mate NULL (rig ref lives on the rig)
    const refOf = (lid: string) => (db.prepare("SELECT permission_policy FROM nodes WHERE logical_id = ?").get(lid) as { permission_policy: string | null }).permission_policy;
    expect(refOf("dev.impl")).toBe("builtin:locked");
    expect(refOf("dev.helper")).toBeNull();

    // provenance: member ref WINS over rig ref → impl floor (locked), helper full_bypass (rig yolo)
    const nodeId = (lid: string) => (db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get(lid) as { id: string }).id;
    expect(setup.rigRepo.getNodePolicyProvenance(mintNodeId(nodeId("dev.impl")))).toMatchObject({ origin: "builtin", launchPosture: "floor", resolvedTarget: "policies/builtin/locked.policy.md" });
    expect(setup.rigRepo.getNodePolicyProvenance(mintNodeId(nodeId("dev.helper")))).toMatchObject({ origin: "builtin", launchPosture: "full_bypass", resolvedTarget: "policies/builtin/yolo.policy.md" });
  });

  it("export round-trips BOTH levels: member ref on the pod member, rig ref at the top level", async () => {
    const spec = rawSpec(
      [rawMember("impl", { permission_policy: "policies/operator-full.md" })],
      { permission_policy: "builtin:standard" },
    );
    const outcome = await setup.podInstantiator.materializeStructured(spec, RIG_ROOT);
    expect(outcome.ok).toBe(true);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;

    const exported = setup.rigSpecExporter.exportRig(mintRigId(rigId)) as import("../src/domain/rigspec-types.js").RigSpec;
    expect(exported.permissionPolicy).toBe("builtin:standard");
    expect(must(must(exported.pods[0]).members[0]).permissionPolicy).toBe("policies/operator-full.md");
  });

  it("a CUSTOM surface:flag policy resolves to full_bypass at materialize with restart-stable provenance", async () => {
    const spec = rawSpec([rawMember("impl", { permission_policy: "policies/operator-full.md" })]);
    const outcome = await setup.podInstantiator.materializeStructured(spec, RIG_ROOT);
    expect(outcome.ok).toBe(true);
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id;
    const prov = setup.rigRepo.getNodePolicyProvenance(mintNodeId(nodeId));
    expect(prov).toMatchObject({
      origin: "custom",
      launchPosture: "full_bypass", // the guard ruling's crux: custom flag CAN be full_bypass
      declaringDir: RIG_ROOT,
      resolvedTarget: `${RIG_ROOT}/policies/operator-full.md`,
      nodeRef: "policies/operator-full.md",
    });
  });
});

// workspaces-43k2.34 pin: a relaunch from an edited spec re-records the member's CURRENT attachment as the node's
// provenance (restore and handover read the node), in both directions between the floor and full bypass.
describe("workspaces-43k2.34 — what a launch from the spec records on the seat", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true as const })),
    };
    setup = createTestApp(db, { adapters: { "claude-code": adapter }, podInstantiatorFsOps: fsOps() });
  });
  afterEach(() => { db.close(); });

  it.each([
    ["floor -> full_bypass", "builtin:locked", "builtin:yolo", { launchPosture: "full_bypass", resolvedTarget: "policies/builtin/yolo.policy.md" }],
    ["full_bypass -> floor", "builtin:yolo", "builtin:locked", { launchPosture: "floor", resolvedTarget: "policies/builtin/locked.policy.md" }],
  ])("%s", async (_label, before, after, expected) => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("impl", { permission_policy: before })]), RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
    const nodeId = mintNodeId((db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id);
    expect(setup.rigRepo.getNodePolicyProvenance(nodeId)?.launchPosture).toBe(expected.launchPosture === "floor" ? "full_bypass" : "floor");
    const edited = RigSpecSchema.normalize(rawSpec([rawMember("impl", { permission_policy: after })]));
    const pod = must(edited.pods[0]);
    const launched = await setup.podInstantiator.launchBinding({ rigId: mintRigId(rigId), rigSpec: edited, rigRoot: RIG_ROOT, pod, member: must(pod.members[0]), qualifiedId: mintLogicalId("dev.impl"), nodeId });
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(setup.rigRepo.getNodePolicyProvenance(nodeId)).toMatchObject({ origin: "builtin", ...expected });
  });

  // workspaces-43k2.34: what a launch from the spec writes on the seat, and how its failures are reported (the base swallowed them).
  async function materialized(member: Record<string, unknown>) {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("impl", member)]), RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const rigId = mintRigId((outcome as { ok: true; result: { rigId: string } }).result.rigId);
    const nodeId = mintNodeId((db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id);
    const spec = RigSpecSchema.normalize(rawSpec([rawMember("impl", member)]));
    const pod = must(spec.pods[0]);
    const launch = () => setup.podInstantiator.launchBinding({ rigId, rigSpec: spec, rigRoot: RIG_ROOT, pod, member: must(pod.members[0]), qualifiedId: mintLogicalId("dev.impl"), nodeId });
    return { rigId, nodeId, launch };
  }
  const nodeRow = (nodeId: string) => db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as Record<string, unknown>;
  const effortEvents = (nodeId: string) => db.prepare("SELECT payload FROM events WHERE type = 'node.effort_changed' AND node_id = ?").all(nodeId);

  it("43k2.34: a provenance refresh that fails is a launch warning, the seat still launches, and the stored provenance stands", async () => {
    const { nodeId, launch } = await materialized({ permission_policy: "builtin:yolo" });
    const before = setup.rigRepo.getNodePolicyProvenance(nodeId);
    db.exec("CREATE TRIGGER refuse_provenance BEFORE UPDATE OF policy_launch_posture ON nodes BEGIN SELECT RAISE(ABORT, 'provenance refused'); END");
    const launched = await launch();
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(launched.warnings?.filter((w) => w.startsWith("Permission policy provenance"))).toEqual([
      "Permission policy provenance was not refreshed at launch (provenance refused); the seat launched, and restart reads the provenance stored before this launch.",
    ]);
    expect(setup.rigRepo.getNodePolicyProvenance(nodeId)).toEqual(before);
  });

  it("43k2.34: a seat-config write that fails fails the launch with the reason, writes none of the config, and registers no session", async () => {
    const { nodeId, launch } = await materialized({ ask_in_modal: true, effort: "low" });
    db.prepare("UPDATE nodes SET resolved_spec_hash = 'sha256:before', effort = 'medium', ask_in_modal = NULL WHERE id = ?").run(nodeId);
    const before = nodeRow(nodeId);
    db.exec("CREATE TRIGGER refuse_code_mode BEFORE UPDATE OF code_mode ON nodes BEGIN SELECT RAISE(ABORT, 'code_mode refused'); END");
    const launched = await launch();
    expect(launched).toMatchObject({ status: "failed", error: "Seat dev.impl: its launch config could not be recorded: code_mode refused" });
    expect(nodeRow(nodeId)).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ?").get(nodeId)).toEqual({ n: 0 });
  });

  it("43k2.34: a refresh that clears the saved effort choice stores the clear and its event together, or neither", async () => {
    const { nodeId, launch } = await materialized({ effort: "low" });
    const columns = new SqliteRigRepositoryRecords(db);
    columns.setNodeEffortChoice(nodeId, "high");
    const clears = vi.spyOn(effortPrecedence, "specRefreshChoice").mockReturnValue("clear");
    try {
      db.exec("CREATE TRIGGER refuse_code_mode BEFORE UPDATE OF code_mode ON nodes BEGIN SELECT RAISE(ABORT, 'code_mode refused'); END");
      expect((await launch()).status).toBe("failed");
      expect(nodeRow(nodeId)["effort_choice"]).toBe("high");
      expect(effortEvents(nodeId)).toEqual([]);
      db.exec("DROP TRIGGER refuse_code_mode");
      expect((await launch()).status).toBe("launched");
      expect(nodeRow(nodeId)["effort_choice"]).toBeNull();
      expect(effortEvents(nodeId).map((r) => JSON.parse((r as { payload: string }).payload) as unknown)).toEqual([
        expect.objectContaining({ type: "node.effort_changed", from: "high", to: null, reason: "spec refresh cleared saved effort choice" }),
      ]);
    } finally {
      clears.mockRestore();
    }
  });

  it("43k2.34: a cleared effort choice whose subscribers cannot be told is still recorded, and the launch says so rather than failing", async () => {
    const { nodeId, launch } = await materialized({ effort: "low" });
    new SqliteRigRepositoryRecords(db).setNodeEffortChoice(nodeId, "high");
    const clears = vi.spyOn(effortPrecedence, "specRefreshChoice").mockReturnValue("clear");
    const notify = setup.eventBus.notifySubscribers.bind(setup.eventBus);
    const told = vi.spyOn(setup.eventBus, "notifySubscribers").mockImplementation((event) => {
      if (event.type === "node.effort_changed") throw new Error("drain boom");
      notify(event);
    });
    try {
      const launched = await launch();
      expect(launched.status, JSON.stringify(launched)).toBe("launched");
      expect(launched.warnings?.filter((w) => w.startsWith("Seat dev.impl"))).toEqual([
        "Seat dev.impl: its launch config was recorded, but its subscribers were not told (drain boom).",
      ]);
      expect(nodeRow(nodeId)["effort_choice"]).toBeNull();
      expect(effortEvents(nodeId)).toHaveLength(1);
    } finally {
      told.mockRestore();
      clears.mockRestore();
    }
  });

  it("43k2.34: a fresh rig up whose seat waits for attention still reports the provenance refresh that failed", async () => {
    const waits = vi.spyOn(setup.startupOrchestrator, "startNode").mockResolvedValue({
      ok: false,
      startupStatus: "attention_required",
      errors: ["Harness launch requires attention: trust_gate"],
      evidence: "Claude is waiting for workspace trust approval.",
    });
    try {
      const spec = RigSpecSchema.normalize(rawSpec([rawMember("impl", { permission_policy: "builtin:yolo" })]));
      // The seat's creation stores its provenance (from NULL); only the launch's refresh of a stored value is refused.
      db.exec("CREATE TRIGGER refuse_provenance BEFORE UPDATE OF policy_launch_posture ON nodes WHEN OLD.policy_launch_posture IS NOT NULL BEGIN SELECT RAISE(ABORT, 'provenance refused'); END");
      const outcome = await setup.podInstantiator.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
      expect(outcome.ok, JSON.stringify(outcome)).toBe(false);
      if (outcome.ok || outcome.code !== "attention_required") throw new Error(JSON.stringify(outcome));
      expect(outcome.warnings?.filter((w) => w.startsWith("Permission policy provenance"))).toEqual([
        "Permission policy provenance was not refreshed at launch (provenance refused); the seat launched, and restart reads the provenance stored before this launch.",
      ]);
    } finally {
      waits.mockRestore();
    }
  });
});

describe("Seam B R6 — DB-REOPEN restart proof (dev-guard ruling)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seam-b-reopen-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("a custom surface:flag=full_bypass attachment restores to full_bypass from a REOPENED database", async () => {
    const dbFile = join(dir, "daemon.sqlite");
    const db1 = createDb(dbFile);
    // identical canonical migration set as createFullTestDb, against the FILE-backED db
    migrate(db1, migrationsForFullTestDb);
    const setup1 = createTestApp(db1, { podInstantiatorFsOps: fsOps() });
    const outcome = await setup1.podInstantiator.materializeStructured(
      rawSpec([rawMember("impl", { permission_policy: "policies/operator-full.md" })]),
      RIG_ROOT,
    );
    expect(outcome.ok).toBe(true);
    const nodeId = (db1.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id;
    db1.close(); // ── daemon restart boundary ──

    const db2 = createDb(dbFile); // REOPEN: no in-memory RigSpec exists anymore
    const repo2 = new RigRepository(new SqliteRigRepositoryRecords(db2));
    const prov = repo2.getNodePolicyProvenance(mintNodeId(nodeId));
    expect(prov).not.toBeNull();
    expect(must(prov).launchPosture).toBe("full_bypass"); // persisted posture is restart-stable
    // AND the ruling's re-derivation: reopen + re-validate the policy from provenance alone
    const rederived = resolvePermissionPolicyAttachment(must(must(prov).nodeRef), must(must(prov).declaringDir), {
      readFile: (p) => { expect(p).toBe(`${RIG_ROOT}/policies/operator-full.md`); return CUSTOM_POLICY; },
    });
    expect(rederived.launchPosture).toBe("full_bypass");
    expect(rederived.surface).toBe("flag");
    db2.close();
  });
});

describe("Seam B R6 — resolved posture drives the REAL launch helpers on all three harnesses", () => {
  const yoloOn = { OPENRIG_YOLO: "1" } as NodeJS.ProcessEnv;
  const yoloOff = {} as NodeJS.ProcessEnv;

  it("full_bypass posture lifts a seat even with YOLO OFF (custom flag policy — the ruling)", () => {
    expect(claudePostureFlag(yoloOff, "full_bypass")).toBe("--dangerously-skip-permissions");
    expect(codexPostureArg("", yoloOff, "full_bypass")).toBe(" -s danger-full-access -a never");
    expect(piTrust(undefined, yoloOff, "full_bypass")).toBe("approve"); // Pi = resource trust, not a permission policy
  });

  it("floor posture HOLDS a seat at the floor even with global YOLO ON (attached policy is authoritative)", () => {
    expect(claudePostureFlag(yoloOn, "floor")).toBe("--permission-mode acceptEdits");
    expect(codexPostureArg(" -p prof", yoloOn, "floor")).toBe(" -p prof");
    expect(piTrust("no-approve", yoloOn, "floor")).toBe("no-approve");
  });

  it("the STANDALONE Slice-02 primitive keeps its env behavior when invoked BARE (non-lifecycle callers; Seam-B lifecycle surfaces always pass an explicit posture — absence binds the floor, pinned in the lifecycle suite)", () => {
    expect(claudePostureFlag(yoloOn)).toBe("--dangerously-skip-permissions");
    expect(claudePostureFlag(yoloOff)).toBe("--permission-mode acceptEdits");
    expect(codexPostureArg("", yoloOff)).toBe(" -s workspace-write");
    expect(piTrust(undefined, yoloOff)).toBe("no-approve");
  });
});
