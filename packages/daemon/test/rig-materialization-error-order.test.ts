import { afterEach, describe, expect, it, vi } from "vitest";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { logicalId } from "../src/domain/logical-id.js";
import { taskRef } from "../src/domain/seat-tasks/seat-tasks.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";

const fault = vi.hoisted((): { ref: string | null } => ({ ref: null }));
vi.mock("../src/domain/permission-policy/policy-ref.js", async (loadOriginal) => {
  const actual = await loadOriginal<typeof import("../src/domain/permission-policy/policy-ref.js")>();
  return { ...actual, resolvePermissionPolicyAttachment: (...args: Parameters<typeof actual.resolvePermissionPolicyAttachment>) => {
    if (args[0] === fault.ref) throw new Error("attachment-fault");
    return actual.resolvePermissionPolicyAttachment(...args);
  } };
});

afterEach(() => { fault.ref = null; vi.restoreAllMocks(); });

function spec(name: string, member: Record<string, unknown>, policy?: string) {
  return RigSpecSchema.normalize({ version: "0.2", name, ...(policy ? { permission_policy: policy } : {}),
    pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/", ...member }], edges: [] }], edges: [] });
}

const rigRoot = existingRigRoot("rig");
const agentYaml = `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n`;
const bootstrapYaml = `version: "0.2"\nname: bootstrap-order\npermission_policy: builtin:yolo\npods:\n  - id: dev\n    label: Dev\n    members:\n      - id: impl\n        runtime: claude-code\n        agent_ref: local:agents/impl\n        profile: default\n        permission_policy: builtin:locked\n        cwd: .\n    edges: []\nedges: []\n`;

describe("rig materialization preserves which fault wins", () => {
  it("reports node creation before a later member attachment fault", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      fault.ref = "builtin:locked";
      const control = await setup.podInstantiator.materializeValidatedSpec(spec("member-control", { permission_policy: "builtin:locked" }), rigRoot, []);
      expect(control).toEqual({ ok: false, code: "materialize_error", message: "attachment-fault" });
      vi.spyOn(setup.rigRepo, "addNode").mockImplementation(() => { throw new Error("node-write-fault"); });
      const result = await setup.podInstantiator.materializeValidatedSpec(spec("member-order", { permission_policy: "builtin:locked" }), rigRoot, []);
      expect(result).toEqual({ ok: false, code: "materialize_error", message: "node-write-fault" });
      expect(setup.rigRepo.findRigsByName("member-order")).toHaveLength(0);
    } finally { db.close(); }
  });

  it("reports an existing pod before a later invalid Claude home", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const control = await setup.podInstantiator.materializeValidatedSpec(spec("home-control", { claude_config_dir: "relative" }), rigRoot, []);
      expect(control.ok).toBe(false);
      if (control.ok || !("message" in control)) throw new Error("expected Claude-home refusal");
      expect(control.code).toBe("materialize_conflict");
      expect(control.message).toContain("claude_config_dir");
      const rig = setup.rigRepo.createRig("conflict-order");
      setup.rigRepo.addNode(rig.id, logicalId("dev.existing"), { runtime: "claude-code", cwd: "/" });
      const task = taskRef("workspaces-order");
      if (!task) throw new Error("bad fixture task");
      const result = await setup.podInstantiator.materializeValidatedSpec(spec("conflict-order", { claude_config_dir: "relative" }), rigRoot, [], { targetRigId: rig.id, memberTasks: new Map([[logicalId("dev.impl"), task]]) });
      expect(result).toEqual({ ok: false, code: "materialize_conflict", message: "Pod id 'dev' already exists in rig 'conflict-order'" });
      expect(setup.rigRepo.getRig(rig.id)?.nodes).toHaveLength(1);
    } finally { db.close(); }
  });

  it("reports a rig attachment fault before a later existing-pod conflict", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const rig = setup.rigRepo.createRig("rig-order");
      setup.rigRepo.addNode(rig.id, logicalId("dev.existing"), { runtime: "claude-code", cwd: "/" });
      const task = taskRef("workspaces-order");
      if (!task) throw new Error("bad fixture task");
      const options = { targetRigId: rig.id, memberTasks: new Map([[logicalId("dev.impl"), task]]) };
      const control = await setup.podInstantiator.materializeValidatedSpec(spec("rig-order", {}, "builtin:yolo"), rigRoot, [], options);
      expect(control).toEqual({ ok: false, code: "materialize_conflict", message: "Pod id 'dev' already exists in rig 'rig-order'" });
      fault.ref = "builtin:yolo";
      const result = await setup.podInstantiator.materializeValidatedSpec(spec("rig-order", {}, "builtin:yolo"), rigRoot, [], options);
      expect(result).toEqual({ ok: false, code: "materialize_error", message: "attachment-fault" });
      expect(setup.rigRepo.getRig(rig.id)?.nodes).toHaveLength(1);
    } finally { db.close(); }
  });

  it("reports bootstrap node creation before its later member attachment fault", async () => {
    const adapter: RuntimeAdapter = { runtime: "claude-code", listInstalled: () => Promise.resolve([]), project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }), deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }), launchHarness: () => Promise.resolve({ ok: true }), checkReady: () => Promise.resolve({ ready: true }) };
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db, { adapters: { "claude-code": adapter }, podInstantiatorFsOps: { exists: (p) => p.includes("agents/impl"), readFile: (p) => { if (p.includes("agents/impl")) return agentYaml; throw new Error(`not found: ${p}`); } } });
      const create = setup.rigRepo.createRig.bind(setup.rigRepo);
      vi.spyOn(setup.rigRepo, "createRig").mockImplementation((...args) => { const rig = create(...args); fault.ref = "builtin:locked"; return rig; });
      const control = await setup.podInstantiator.instantiate(bootstrapYaml, rigRoot);
      expect(control.ok).toBe(false);
      expect(JSON.stringify(control)).toContain("attachment-fault");
      fault.ref = null;
      vi.spyOn(setup.rigRepo, "addNode").mockImplementation(() => { throw new Error("node-write-fault"); });
      const result = await setup.podInstantiator.instantiate(bootstrapYaml.replace("bootstrap-order", "bootstrap-second"), rigRoot);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).toContain("node-write-fault");
      expect(JSON.stringify(result)).not.toContain("attachment-fault");
    } finally { db.close(); }
  });
});
