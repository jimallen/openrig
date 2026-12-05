import { describe, expect, it, vi } from "vitest";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { MaterializeConflict, RigMaterializationStore, TopologyMaterialization } from "../src/domain/rig-materialization-store.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";

function functionPaths(value: unknown, prefix = "plan"): string[] {
  if (typeof value === "function") return [prefix];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, member]) => functionPaths(member, `${prefix}.${key}`));
}
function spec(home?: string) {
  return RigSpecSchema.normalize({ version: "0.2", name: "domain-plan", pods: [{ id: "dev", label: "Dev", continuity_policy: { enabled: true, sync_triggers: ["manual"] }, members: [{ id: "impl", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/", ...(home ? { claude_config_dir: home } : {}) }], edges: [] }], edges: [] });
}

const conflicts: Array<{ conflict: MaterializeConflict; message: string }> = [
  { conflict: { kind: "pod_exists", pod: "dev", rig: "rig" }, message: "Pod id 'dev' already exists in rig 'rig'" },
  { conflict: { kind: "logical_id_exists", logicalId: logicalId("dev.impl"), rig: "rig" }, message: "Logical ID 'dev.impl' already exists in rig 'rig'" },
  { conflict: { kind: "existing_pod_missing", pod: "dev", rig: "rig" }, message: "Existing pod 'dev' not found in rig 'rig'" },
  { conflict: { kind: "pod_edge_missing_node", pod: "dev", from: "a", to: "b" }, message: "Pod-local edge references missing node: dev.a -> dev.b" },
  { conflict: { kind: "cross_edge_missing_node", from: "dev.a", to: "ops.b" }, message: "Cross-pod edge references missing node: dev.a -> ops.b" },
];

describe("topology planning through the domain port", () => {
  it.each(conflicts)("renders the $conflict.kind conflict in domain words", async ({ conflict, message }) => {
    const apply = vi.fn<RigMaterializationStore["materializeTopology"]>(() => ({ ok: false, conflict }));
    const deps = stubOf<ConstructorParameters<typeof PodRigInstantiator>[0]>({
      materialization: stubOf<RigMaterializationStore>({ materializeTopology: apply }),
      rigRepo: stubOf<RigRepository>({ findRigsByName: () => [] }), host: fixedHostEnvironment(), env: {},
    });
    const result = await new PodRigInstantiator(deps).materializeValidatedSpec(spec(), "/", []);
    expect(apply).toHaveBeenCalledOnce();
    expect(result).toEqual({ ok: false, code: "materialize_conflict", message });
  });

  it.each([undefined, "relative"])('sends a value-only plan and replays its member decision for Claude home %s', async (home) => {
    let received: TopologyMaterialization | undefined;
    const apply = vi.fn<RigMaterializationStore["materializeTopology"]>((plan) => {
      received = plan;
      const member = plan.pods[0]?.members[0]; if (!member) throw new Error("missing member");
      if (!member.options.ok) throw member.options.failure;
      return { ok: true, rigId: rigId("rig-domain"), nodeIds: [] };
    });
    const deps = stubOf<ConstructorParameters<typeof PodRigInstantiator>[0]>({
      materialization: stubOf<RigMaterializationStore>({ materializeTopology: apply }),
      rigRepo: stubOf<RigRepository>({ findRigsByName: () => [] }), host: fixedHostEnvironment(), env: {},
    });
    const result = await new PodRigInstantiator(deps).materializeValidatedSpec(spec(home), "/", []);
    expect(apply).toHaveBeenCalledOnce();
    expect(received).toBeDefined();
    expect(functionPaths(received)).toEqual([]);
    expect(received?.pods[0]?.members[0]?.logicalId).toBe("dev.impl");
    expect(received?.pods[0]?.continuityPolicy).toEqual({ enabled: true, syncTriggers: ["manual"], artifacts: undefined, restoreProtocol: undefined });
    if (home) {
      expect(result.ok).toBe(false);
      if (result.ok || !("message" in result)) throw new Error("expected Claude-home refusal");
      expect(result.code).toBe("materialize_conflict");
      expect(result.message).toContain("claude_config_dir");
    } else expect(result).toMatchObject({ ok: true, result: { rigId: "rig-domain", nodes: [{ logicalId: "dev.impl", status: "materialized" }] } });
  });
});
