import { describe, it, expect, vi } from "vitest";
import { agentPreflight } from "../src/domain/agent-preflight.js";
import * as agentResolver from "../src/domain/agent-resolver.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import { must } from "./helpers/must.js";

function mockFs(files: Record<string, string>): AgentResolverFsOps {
  return {
    readFile: (p: string) => { if (p in files) return must(files[p]); throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  };
}

function validAgentYaml(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
}

const RIG_ROOT = "/project/rigs/my-rig";

describe("Agent preflight", () => {
  it("resolves valid agent ref successfully", () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl"),
    };
    const result = agentPreflight("local:agents/impl", RIG_ROOT, mockFs(files));
    expect(result.ready).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("fails on missing agent.yaml", () => {
    const result = agentPreflight("local:agents/missing", RIG_ROOT, mockFs({}));
    expect(result.ready).toBe(false);
    expect(result.errors[0]).toMatch(/agent\.yaml/);
  });

  it("reports import collisions as warnings", () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: `name: impl\nversion: "1.0.0"\nimports:\n  - ref: local:../lib\nresources:\n  skills:\n    - id: shared\n      path: skills/shared\nprofiles:\n  default:\n    uses:\n      skills: [shared]`,
      [`${RIG_ROOT}/agents/lib/agent.yaml`]: `name: lib\nversion: "1.0.0"\nresources:\n  skills:\n    - id: shared\n      path: skills/shared\nprofiles: {}`,
    };
    const result = agentPreflight("local:agents/impl", RIG_ROOT, mockFs(files));
    expect(result.ready).toBe(true);
    expect(result.warnings).toEqual(['Base/import collision in skills: "shared" — base keeps unqualified id, import addressable as lib:shared']);
  });

  it("keeps a collision warning when a malformed resolver result has no qualified import", () => {
    const files = { [`${RIG_ROOT}/agents/impl/agent.yaml`]: validAgentYaml("impl") };
    const fs = mockFs(files);
    const resolved = agentResolver.resolveAgentRef("local:agents/impl", RIG_ROOT, fs);
    if (!resolved.ok) throw new Error("fixture failed to resolve");
    const spy = vi.spyOn(agentResolver, "resolveAgentRef").mockReturnValue({ ...resolved, collisions: [{
      category: "skills", resourceId: "shared", sources: [{ specName: "impl", qualifiedId: "shared" }, { specName: "impl", qualifiedId: "shared" }],
    }] });
    try {
      expect(agentPreflight("local:agents/impl", RIG_ROOT, fs).warnings).toEqual([
        'Base/import collision in skills: "shared" — base keeps unqualified id; no qualified import was found',
      ]);
    } finally { spy.mockRestore(); }
  });
});
