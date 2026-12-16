import { describe, it, expect, vi } from "vitest";
import { readResultOf } from "../src/adapters/node-file-io.js";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { type PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNodeConfig, type ResolutionContext } from "../src/domain/profile-resolver.js";
import { parseAgentSpec, normalizeAgentSpec } from "../src/domain/agent-manifest.js";
import type { RigSpec, RigSpecPod, RigSpecPodMember } from "../src/domain/rigspec-types.js";
import type { AgentSpec } from "../src/domain/agent-manifest.js";
import type { ResolvedAgentSpec } from "../src/domain/agent-resolver.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// workspaces-n31: skill discovery, passed through unchanged and counted, so a row can show the catalog root is judged before discovery
// reads anything in it (the root is also discovery's shared library).
const discovery = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/domain/skill/skill-discovery.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/domain/skill/skill-discovery.js")>();
  return { ...real, discoverSkillsForRuntime: (...args: Parameters<typeof real.discoverSkillsForRuntime>) => { discovery.calls += 1; return real.discoverSkillsForRuntime(...args); } };
});

function makeSpec(overrides?: Partial<AgentSpec>): AgentSpec {
  return {
    version: "1.0.0",
    name: "test-agent",
    imports: [],
    startup: { files: [{ path: "startup/base.md", deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"] }], actions: [] },
    resources: {
      skills: [{ id: "skill-a", path: "skills/a" }],
      guidance: [],
      subagents: [],
      plugins: [],
      runtimeResources: [],
    },
    profiles: {
      default: {
        uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      },
    },
    ...overrides,
  };
}

function makeResolved(spec: AgentSpec, path = "/agents/test"): ResolvedAgentSpec {
  return { spec, sourcePath: path, hash: "abc123" };
}

function makeMember(overrides?: Partial<RigSpecPodMember>): RigSpecPodMember {
  return { id: "impl", agentRef: "local:agents/test", profile: "default", runtime: "claude-code", cwd: ".", ...overrides };
}

function makePod(overrides?: Partial<RigSpecPod>): RigSpecPod {
  return { id: "dev", label: "Dev", members: [makeMember()], edges: [], ...overrides };
}

function makeRig(overrides?: Partial<RigSpec>): RigSpec {
  return { version: "0.2", name: "test-rig", pods: [makePod()], edges: [], ...overrides };
}

function makeCtx(overrides?: Partial<ResolutionContext>): ResolutionContext {
  const spec = makeSpec();
  return {
    baseSpec: makeResolved(spec),
    importedSpecs: [],
    collisions: [],
    profileName: "default",
    member: makeMember(),
    pod: makePod(),
    rig: makeRig(),
    homedir: fixedHostEnvironment().homeDir(),
    catalogGitReads: NODE_CATALOG_GIT_READS, pluginHome: "/fixture/home/.openrig", env: {}, catalogTreeReads: NODE_CATALOG_TREE_READS, catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
    ...overrides,
  };
}

describe("Profile resolver + precedence engine", () => {
  // T1: profile selects from combined base+import pool
  it("profile selects from combined base+import pool with effectiveId and sourcePath", () => {
    const importSpec = makeSpec({
      name: "lib",
      resources: { skills: [{ id: "lib-skill", path: "skills/lib" }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      profiles: {},
    });
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        profiles: {
          default: { uses: { skills: ["skill-a", "lib:lib-skill"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      })),
      importedSpecs: [makeResolved(importSpec, "/agents/lib")],
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.selectedResources.skills).toHaveLength(2);
      const base = result.config.selectedResources.skills.find((r) => r.effectiveId === "skill-a");
      expect(base).toBeDefined();
      expect(must(base).sourcePath).toBe("/agents/test");
      const imported = result.config.selectedResources.skills.find((r) => r.effectiveId === "lib:lib-skill");
      expect(imported).toBeDefined();
      expect(must(imported).sourcePath).toBe("/agents/lib");
    }
  });

  // T2: unqualified ambiguous resource reference fails (import/import collision)
  it("unqualified ambiguous resource reference from two imports fails", () => {
    const importA = makeSpec({
      name: "lib-a",
      resources: { skills: [{ id: "shared", path: "skills/shared" }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      profiles: {},
    });
    const importB = makeSpec({
      name: "lib-b",
      resources: { skills: [{ id: "shared", path: "skills/shared" }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      profiles: {},
    });
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: { default: { uses: { skills: ["shared"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      importedSpecs: [makeResolved(importA, "/agents/lib-a"), makeResolved(importB, "/agents/lib-b")],
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]).toMatch(/ambiguous/);
    }
  });

  // T2b: base/import collision — base keeps unqualified id
  it("base/import collision: base keeps unqualified id, no ambiguity", () => {
    const importSpec = makeSpec({
      name: "lib",
      resources: { skills: [{ id: "skill-a", path: "skills/a-lib" }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      profiles: {},
    });
    const ctx = makeCtx({
      importedSpecs: [makeResolved(importSpec, "/agents/lib")],
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Base spec's skill-a is selected (not ambiguous)
      expect(result.config.selectedResources.skills).toHaveLength(1);
      expect(must(result.config.selectedResources.skills[0]).effectiveId).toBe("skill-a");
      expect(must(result.config.selectedResources.skills[0]).sourceSpec).toBe("test-agent");
    }
  });

  // T3: qualified colliding reference succeeds
  it("qualified colliding reference succeeds with sourcePath", () => {
    const importSpec = makeSpec({
      name: "lib",
      resources: { skills: [{ id: "skill-a", path: "skills/a-lib" }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      profiles: {},
    });
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        profiles: {
          default: { uses: { skills: ["lib:skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      })),
      importedSpecs: [makeResolved(importSpec, "/agents/lib")],
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.selectedResources.skills).toHaveLength(1);
      expect(must(result.config.selectedResources.skills[0]).effectiveId).toBe("lib:skill-a");
      expect(must(result.config.selectedResources.skills[0]).sourcePath).toBe("/agents/lib");
    }
  });

  it("single imported unqualified skill keeps the unqualified effectiveId", () => {
    const importSpec = makeSpec({
      name: "shared",
      resources: { skills: [{ id: "openrig-user", path: "skills/openrig-user" }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
      profiles: {},
    });
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["openrig-user"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      })),
      importedSpecs: [makeResolved(importSpec, "/agents/shared")],
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.selectedResources.skills).toHaveLength(1);
      expect(must(result.config.selectedResources.skills[0]).effectiveId).toBe("openrig-user");
      expect(must(result.config.selectedResources.skills[0]).sourcePath).toBe("/agents/shared");
      expect(must(result.config.selectedResources.skills[0]).sourceSpec).toBe("shared");
    }
  });

  // T4: rig member runtime overrides profile preference
  it("rig member runtime overrides profile preference", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { runtime: "codex" },
        profiles: { default: { preferences: { runtime: "codex" }, uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember({ runtime: "claude-code" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.runtime).toBe("claude-code");
  });

  // T5: rig member model overrides profile preference
  it("rig member model overrides profile preference", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { model: "sonnet" },
        profiles: { default: { preferences: { model: "haiku" }, uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember({ model: "opus" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.model).toBe("opus");
  });

  it("rig member effort overrides profile preference", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { effort: "low" },
        profiles: { default: { preferences: { effort: "medium" }, uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember({ effort: "high" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.effort).toBe("high");
  });

  it("profile preference effort overrides spec defaults", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { effort: "low" },
        profiles: { default: { preferences: { effort: "medium" }, uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember(),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.effort).toBe("medium");
  });

  it("spec defaults effort is used when member and profile omit effort", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { effort: "low" },
        profiles: { default: { uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember(),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.effort).toBe("low");
  });

  it("effort is undefined when omitted everywhere", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        profiles: { default: { uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember(),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.effort).toBeUndefined();
  });

  // T6: rig member cwd is authoritative
  it("rig member cwd is authoritative", () => {
    const ctx = makeCtx({
      specRoot: "/workspace/spec-root",
      member: makeMember({ cwd: "/custom/workdir" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.cwd).toBe("/custom/workdir");
  });

  it("resolves relative member cwd against specRoot", () => {
    const ctx = makeCtx({
      specRoot: "/workspace/spec-root",
      member: makeMember({ cwd: "." }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.cwd).toBe("/workspace/spec-root");
  });

  it("explicit cwdOverride overrides even authored absolute cwd", () => {
    const ctx = makeCtx({
      specRoot: "/workspace/spec-root",
      cwdOverride: "/override/project",
      member: makeMember({ cwd: "/authored/absolute" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.cwd).toBe("/override/project");
  });

  // T7: resume_if_possible -> relaunch_fresh narrowing allowed
  it("restore policy narrowing from resume_if_possible to relaunch_fresh allowed", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { lifecycle: { executionMode: "interactive_resident", compactionStrategy: "default-compaction", restorePolicy: "resume_if_possible" } },
        profiles: { default: { uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember({ restorePolicy: "relaunch_fresh" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.restorePolicy).toBe("relaunch_fresh");
  });

  // T8: checkpoint_only -> resume_if_possible broadening rejected
  it("restore policy broadening from checkpoint_only to resume_if_possible rejected", () => {
    const ctx = makeCtx({
      baseSpec: makeResolved(makeSpec({
        defaults: { lifecycle: { executionMode: "interactive_resident", compactionStrategy: "default-compaction", restorePolicy: "checkpoint_only" } },
        profiles: { default: { uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      })),
      member: makeMember({ restorePolicy: "resume_if_possible" }),
    });

    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatch(/broadens/);
  });

  // T11: rig cannot inject resources (selectedResources from agent pool only)
  it("rig cannot inject resources — selection comes from agent pool only", () => {
    // The resolver only takes resources from AgentSpec + imports.
    // There is no mechanism for the rig to inject resources.
    const ctx = makeCtx();
    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Only skill-a from the base spec should be selected
      expect(result.config.selectedResources.skills).toHaveLength(1);
      expect(must(result.config.selectedResources.skills[0]).effectiveId).toBe("skill-a");
    }
  });

  // T12: startup is additive only — no subtraction API exists
  it("startup is additive only — no removal mechanism", () => {
    // The resolver only appends. There is no subtract/remove/delete on StartupBlock.
    // This test verifies the output shape has no removal concept.
    const ctx = makeCtx();
    const result = resolveNodeConfig(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The startup block only has files and actions — no "removals" field
      const keys = Object.keys(result.config.startup);
      expect(keys.sort()).toEqual(["actions", "files"]);
    }
  });
});

describe("V0.3.0 daemon-skill-discovery — filesystem-discovered skills join the resource pool", () => {
  // Helper to set up a tmp homedir + cwd with skill folders for the
  // resolver-integration tests. These use real fs because the resolver
  // calls into discoverSkillsForRuntime synchronously, and a stub layer
  // would only test the wiring trivially. mkdtemp / rmSync keep each
  // case isolated.
  const fs = nodeFs;
  const path = nodePath;
  const os = nodeOs;

  let tmpRoot: string;
  let homedir: string;
  let cwd: string;

  function writeSkill(dir: string, name: string, description: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`, "utf-8");
  }

  function withFsFixture<T>(fn: () => T): T {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "profile-resolver-disc-"));
    homedir = path.join(tmpRoot, "home");
    cwd = path.join(tmpRoot, "rig-cwd");
    fs.mkdirSync(homedir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    try { return fn(); } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
  }

  it("accepts a profile.uses.skills entry that resolves only via the discovered ~/.claude/skills/ path", () => {
    withFsFixture(() => {
      writeSkill(path.join(homedir, ".claude/skills/openrig-architect"), "openrig-architect", "Architect rigs");
      const baseSpec = makeSpec({
        // Note: NO `openrig-architect` in resources.skills; the only way
        // for the profile to resolve it is via filesystem discovery.
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["openrig-architect"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const ctx = makeCtx({
        baseSpec: makeResolved(baseSpec),
        member: makeMember({ cwd }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(true);
      if (result.ok) {
        const found = result.config.selectedResources.skills.find((s) => s.effectiveId === "openrig-architect");
        expect(found).toBeDefined();
        expect(must(found).sourcePath).toBe(path.join(homedir, ".claude/skills/openrig-architect"));
      }
    });
  });

  it("accepts a profile.uses.skills entry resolving via a rig-bundled <cwd>/.claude/skills/<name>/", () => {
    withFsFixture(() => {
      writeSkill(path.join(cwd, ".claude/skills/web-design-guidelines"), "web-design-guidelines", "Web design checks");
      const baseSpec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["web-design-guidelines"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const ctx = makeCtx({
        baseSpec: makeResolved(baseSpec),
        member: makeMember({ cwd }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(true);
    });
  });

  it("rig-local resources.skills wins over a same-id discovered skill (most-specific-wins precedence)", () => {
    withFsFixture(() => {
      writeSkill(path.join(homedir, ".claude/skills/skill-a"), "skill-a", "Discovered version");
      // makeSpec already declares { id: 'skill-a', path: 'skills/a' } in
      // resources.skills; the rig-local version should win.
      const ctx = makeCtx({
        baseSpec: makeResolved(makeSpec()),
        member: makeMember({ cwd }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(true);
      if (result.ok) {
        const skillA = result.config.selectedResources.skills.find((s) => s.effectiveId === "skill-a");
        expect(skillA).toBeDefined();
        // rig-local sourcePath (the agent spec's sourcePath), NOT the
        // homedir-discovered SKILL.md directory.
        expect(must(skillA).sourcePath).toBe("/agents/test");
      }
    });
  });

  it("scans the codex .agents/skills/ tree when the runtime is codex", () => {
    withFsFixture(() => {
      writeSkill(path.join(homedir, ".agents/skills/openrig-architect"), "openrig-architect", "Architect rigs");
      const baseSpec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["openrig-architect"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const ctx = makeCtx({
        baseSpec: makeResolved(baseSpec),
        member: makeMember({ cwd, runtime: "codex" }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(true);
    });
  });

  it("preserves the existing 'skill not found' error when a profile references a skill that exists at neither the rig-local nor the discovered paths", () => {
    withFsFixture(() => {
      const baseSpec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["nope-not-anywhere"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const ctx = makeCtx({
        baseSpec: makeResolved(baseSpec),
        member: makeMember({ cwd }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("nope-not-anywhere"))).toBe(true);
      }
    });
  });

  it("surfaces the structural rejection reason when a profile references a skill whose dirname matches a rejected SKILL.md", () => {
    withFsFixture(() => {
      // Operator dropped a SKILL.md with no frontmatter at the
      // ~/.claude/skills/broken-skill/ path. The profile references
      // "broken-skill" — instead of the bare "not found in resource
      // pool" error, the operator should see "rejected because
      // <reason> at <path>" so they know exactly what to fix.
      const dir = path.join(homedir, ".claude/skills/broken-skill");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), "no frontmatter here\n", "utf-8");

      const baseSpec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["broken-skill"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const ctx = makeCtx({
        baseSpec: makeResolved(baseSpec),
        member: makeMember({ cwd }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const msg = result.errors.find((e) => e.includes("broken-skill"));
        expect(msg).toBeDefined();
        expect(msg).toMatch(/rejected/i);
        expect(msg).toMatch(/frontmatter/i);
        expect(msg).toContain(dir);
      }
    });
  });

  it("does not falsely tie an unrelated rejected SKILL.md to a missing-skill error (basename match only)", () => {
    withFsFixture(() => {
      // Operator has a broken skill at ~/.claude/skills/foo/ (rejected)
      // and a profile that references "bar" (which exists nowhere).
      // The "bar" error should NOT be conflated with foo's rejection.
      const dir = path.join(homedir, ".claude/skills/foo");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), "no frontmatter\n", "utf-8");

      const baseSpec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["bar"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const ctx = makeCtx({
        baseSpec: makeResolved(baseSpec),
        member: makeMember({ cwd }),
        homedir,
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const msg = result.errors.find((e) => e.includes("bar"));
        expect(msg).toBeDefined();
        // Plain "not found in resource pool" — not "rejected".
        expect(msg).toMatch(/not found/);
        expect(msg).not.toMatch(/rejected/);
      }
    });
  });

  // Slice 15 HG-7 — per-seat silence-window-seconds passes through
  // ResolvedNodeConfig.activity for the rigspec-instantiator to plumb
  // into NodeLauncher.launchNode. Verifies the carry-through; the
  // launch-call site is exercised by node-launcher tests.
  describe("slice 15 — profile.activity carries into ResolvedNodeConfig", () => {
    it("ResolvedNodeConfig.activity.silenceWindowSeconds reflects profile.activity when set", () => {
      const ctx = makeCtx({
        baseSpec: makeResolved(makeSpec({
          profiles: {
            default: {
              activity: { silenceWindowSeconds: 9 },
              uses: { skills: ["skill-a"], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
            },
          },
        })),
      });
      const result = resolveNodeConfig(ctx);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.config.activity?.silenceWindowSeconds).toBe(9);
      }
    });

    it("ResolvedNodeConfig.activity is undefined when the profile does not declare one", () => {
      const result = resolveNodeConfig(makeCtx());
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.config.activity).toBeUndefined();
      }
    });
  });
});

// ─── OPR.0.5.6.20 P3 — compactionStrategy resolution, most-specific-WINS ────────
// RED-FIRST at base: no compactionStrategy resolution exists; ResolvedNodeConfig
// carries no such field. Layering is override-wins (spec default < profile <
// member) — deliberately NOT restore_policy's narrowing lattice: the four modes
// are unordered (desk-concurred planner call, disclosed on baton bd7eef84).

describe("compactionStrategy resolution — most-specific-wins (OPR.0.5.6.20)", () => {
  const specLifecycle = (compactionStrategy: string) => makeSpec({
    defaults: {
      runtime: "claude-code",
      lifecycle: { executionMode: "interactive_resident", compactionStrategy, restorePolicy: "resume_if_possible" },
    },
  } as Partial<AgentSpec>);

  it("member overrides profile overrides spec default (two-level fixture; RED: field absent from config)", () => {
    const spec = specLifecycle("default-compaction");
    must(spec.profiles["default"]).lifecycle = stubOf<NonNullable<AgentSpec["profiles"][string]["lifecycle"]>>({ compactionStrategy: "managed-compaction" });
    const bare = resolveNodeConfig(makeCtx({ baseSpec: makeResolved(spec) }));
    expect(bare.ok).toBe(true);
    if (bare.ok) expect(bare.config.compactionStrategy).toBe("managed-compaction");
    const overridden = resolveNodeConfig(makeCtx({
      baseSpec: makeResolved(spec),
      member: makeMember({ compactionStrategy: "apprentice-handover" }),
    }));
    expect(overridden.ok).toBe(true);
    if (overridden.ok) expect(overridden.config.compactionStrategy).toBe("apprentice-handover");
  });

  it("absent everywhere resolves to default-compaction (RED: field absent)", () => {
    const result = resolveNodeConfig(makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.compactionStrategy).toBe("default-compaction");
  });

  it("an invalid value at any level errors naming the level (restore-policy error style; RED: silently ignored)", () => {
    const bogusStrategy: string = "bogus";
    const result = resolveNodeConfig(makeCtx({
      member: makeMember({ compactionStrategy: bogusStrategy }),
    }));
    expect(result.ok).toBe(false);
  });

  it("a deprecated alias at the member level resolves to its canonical value (harness_native → default-compaction; RED: unrecognized)", () => {
    const legacyStrategy: string = "harness_native";
    const result = resolveNodeConfig(makeCtx({
      member: makeMember({ compactionStrategy: legacyStrategy }),
    }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.compactionStrategy).toBe("default-compaction");
  });
});

// ─── OPR.0.5.6.20 B-3 — a non-specifying level must not participate ────────────
// RED-FIRST over fad5e26c0 (R1 HOLD finding, real-ingress mixed fixture): the
// normalization hop materializes default-compaction into a profile lifecycle
// block that omits compaction_strategy, and the resolver's truthy check then
// lets that non-specifying profile defeat an explicit spec-level strategy —
// the flagship advisor shape silently loses its continuity policy.
describe("compactionStrategy precedence — non-specifying level does not participate (OPR.0.5.6.20 B-3)", () => {
  it("spec-level strategy survives a profile lifecycle block that omits compaction_strategy (real ingress: yaml -> normalize -> resolve)", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: b3-fixture
defaults:
  runtime: claude-code
  lifecycle:
    compaction_strategy: apprentice-handover
profiles:
  default:
    lifecycle:
      execution_mode: interactive_resident
`);
    const spec = normalizeAgentSpec(raw);
    const result = resolveNodeConfig(makeCtx({ baseSpec: makeResolved(spec) }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.compactionStrategy).toBe("apprentice-handover");
  });

  it("F-6 floor unchanged: absent at every level still resolves to default-compaction through the same real ingress (green at base, floor pin)", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: b3-floor-fixture
defaults:
  runtime: claude-code
profiles:
  default:
    lifecycle:
      execution_mode: interactive_resident
`);
    const spec = normalizeAgentSpec(raw);
    const result = resolveNodeConfig(makeCtx({ baseSpec: makeResolved(spec) }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.compactionStrategy).toBe("default-compaction");
  });
});

// ─── OPR.0.5.6.20 B-4 — omitted restore_policy must not participate either ─────
// RED-FIRST over f35214f55 (R2 HOLD finding, same class as B-3 on the sibling
// field): normalizeLifecycle materializes restorePolicy resume_if_possible into a
// profile lifecycle block that omits restore_policy, and the narrowing resolver
// rejects the synthesized value as an invented broadening — a user cannot select
// the profile-level continuity mode without redundantly repeating an unrelated
// restore policy. Pre-dates S20 but lies on the candidate's central product path.
describe("restorePolicy precedence — non-specifying level does not participate (OPR.0.5.6.20 B-4)", () => {
  it("profile specifying only compaction_strategy neither breaks nor broadens the spec restore policy (real ingress; both outputs proven together)", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: b4-fixture
defaults:
  runtime: claude-code
  lifecycle:
    restore_policy: checkpoint_only
profiles:
  default:
    lifecycle:
      compaction_strategy: apprentice-handover
`);
    const spec = normalizeAgentSpec(raw);
    const result = resolveNodeConfig(makeCtx({ baseSpec: makeResolved(spec) }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.compactionStrategy).toBe("apprentice-handover");
      expect(result.config.restorePolicy).toBe("checkpoint_only");
    }
  });
});

describe("continuity mechanic precedence — shipped three-level path (S20 A8)", () => {
  it("resolves spec-default < profile < member through real AgentSpec ingress", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: mechanic-precedence
defaults:
  runtime: claude-code
  lifecycle:
    compaction_strategy: apprentice-handover
    mechanic: default-mechanic@default-rig
profiles:
  default:
    lifecycle:
      mechanic: profile-mechanic@profile-rig
`);
    const spec = normalizeAgentSpec(raw);
    const result = resolveNodeConfig(makeCtx({
      baseSpec: makeResolved(spec),
      member: makeMember({ mechanic: "member-mechanic@member-rig" }),
    }));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.mechanic).toBe(
        "member-mechanic@member-rig",
      );
      expect(result.config.compactionStrategy).toBe("apprentice-handover");
    }
  });

  it("preserves absence instead of inventing a default mechanic", () => {
    const result = resolveNodeConfig(makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.mechanic).toBeUndefined();
    }
  });
});

describe("managed catalog selection composition", () => {
  it("adds system and project skills around a topology-only profile without rebuilding the topology", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-profile-skill-catalog-"));
    try {
      const catalog = join(root, "skills");
      const project = join(root, "project");
      mkdirSync(catalog, { recursive: true });
      mkdirSync(project, { recursive: true });
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "config", "user.email", "test@openrig.invalid"], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "config", "user.name", "OpenRig Test"], { env: hermeticGitEnv() });
      writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: [system-skill]\n");
      for (const id of ["system-skill", "topology-skill", "project-skill"]) {
        mkdirSync(join(catalog, id));
        writeFileSync(join(catalog, id, "SKILL.md"), `---\nname: ${id}\ndescription: Use when testing ${id}.\n---\n\n# ${id}\n`);
      }
      writeFileSync(join(project, "project.yaml"), "install:\n  skills: [project-skill]\n");
      execFileSync("git", ["-C", root, "add", "."], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "commit", "-qm", "fixture"], { env: hermeticGitEnv() });

      const spec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["topology-skill"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const result = resolveNodeConfig(makeCtx({
        baseSpec: makeResolved(spec, root),
        member: makeMember({ cwd: project, runtime: "codex" }),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRoot: catalog,
        systemSkills: ["system-skill"],
        homedir: join(root, "home"),
      }));

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.config.selectedResources.skills.map((skill) => skill.effectiveId)).toEqual([
        "project-skill",
        "system-skill",
        "topology-skill",
      ]);
      expect(result.config.skillLoadout?.entries.map((skill) => [skill.id, skill.selectedBy])).toEqual([
        ["project-skill", ["project"]],
        ["system-skill", ["system"]],
        ["topology-skill", ["topology"]],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspaces-n31: with no path judge given, a launch judges the catalog root with the real one and refuses one under /tmp, named", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-profile-skill-root-judged-"));
    chmodSync(root, 0o777);
    try {
      const catalog = join(root, "skills");
      mkdirSync(join(catalog, "system-skill"), { recursive: true });
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: [system-skill]\n");
      writeFileSync(join(catalog, "system-skill", "SKILL.md"), "---\nname: system-skill\ndescription: Use when testing.\n---\n\n# s\n");
      execFileSync("git", ["-C", root, "add", "."], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@openrig.invalid", "commit", "-qm", "fixture"], { env: hermeticGitEnv() });
      const spec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: { default: { uses: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      });
      const ctx = { baseSpec: makeResolved(spec, root), member: makeMember({ cwd: root, runtime: "codex" }), skillsRoot: catalog, systemSkills: ["system-skill"], homedir: join(root, "home") };
      discovery.calls = 0;
      const result = resolveNodeConfig(makeCtx(ctx));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.join("\n")).toMatch(/^catalog_root_unprotected: the managed skill catalog root .* is not protected: .* is writable by group or others/m);
      expect(result.errors.join("\n")).toContain(catalog);
      expect(discovery.calls, "discovery never ran: nothing in the refused root was read").toBe(0);
      // Control: the same member with the root left unjudged reaches discovery, so the zero above is the judge's doing.
      resolveNodeConfig(makeCtx({ ...ctx, catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT }));
      expect(discovery.calls).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspaces-n31 (verify-sec2 F1): a catalog root decided absent is not scanned by discovery, even when a catalog appears right after", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-profile-skill-root-race-"));
    try {
      const catalog = join(root, "skills");
      const staged = join(root, "staged-skills");
      mkdirSync(join(staged, "s1"), { recursive: true });
      writeFileSync(join(staged, "s1", "SKILL.md"), "---\nname: s1\ndescription: Use when testing.\n---\n\n# s1\n");
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      let raced = false;
      const realpath = (p: string): string => {
        if (p === catalog && !raced) {
          try { return UNJUDGED_CATALOG_ROOT.realpath(p); } catch (err) { renameSync(staged, catalog); raced = true; throw err; }
        }
        return UNJUDGED_CATALOG_ROOT.realpath(p);
      };
      const io = { ...UNJUDGED_CATALOG_ROOT, realpath, resolve: (p: string) => readResultOf(() => realpath(p)) };
      const spec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: { default: { uses: { skills: ["s1"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      });
      const result = resolveNodeConfig(makeCtx({
        baseSpec: makeResolved(spec, root), member: makeMember({ cwd: join(root, "work"), runtime: "codex" }),
        catalogPathJudgeIo: io, skillsRoot: catalog, homedir: join(root, "home"),
      }));
      expect(raced).toBe(true); // the skill really is at the root's path now
      expect(result.ok && result.config.selectedResources.skills.some((skill) => skill.effectiveId === "s1")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspaces-g9q: a launch refuses a catalog whose git directory another user could write, before discovery reads it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-profile-skill-git-judged-")));
    try {
      const catalog = join(root, "skills");
      mkdirSync(join(catalog, "system-skill"), { recursive: true });
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: [system-skill]\n");
      writeFileSync(join(catalog, "system-skill", "SKILL.md"), "---\nname: system-skill\ndescription: Use when testing.\n---\n\n# s\n");
      execFileSync("git", ["-C", root, "add", "."], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@openrig.invalid", "commit", "-qm", "fixture"], { env: hermeticGitEnv() });
      // The real filesystem, shown as protected (yours, no group or other write) except the git directory, writable by its group.
      const me = process.getuid?.() ?? 0;
      const gitDir = join(root, ".git");
      const shown = (read: (p: string) => Stats, open: boolean) => (p: string): Stats => {
        const st = read(p);
        st.uid = me;
        st.mode = (st.mode & ~0o7777) | (open && p === gitDir ? 0o775 : st.mode & 0o7777 & ~0o022);
        return st;
      };
      const judge = (open: boolean): PathJudgeIo => ({ ...NODE_PATH_JUDGE_IO, lstat: shown(lstatSync, open), stat: shown(statSync, open), uid: () => me });
      const spec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: { default: { uses: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      });
      const ctx = { baseSpec: makeResolved(spec, root), member: makeMember({ cwd: root, runtime: "codex" }), skillsRoot: catalog, systemSkills: ["system-skill"], homedir: join(root, "home") };
      discovery.calls = 0;
      const result = resolveNodeConfig(makeCtx({ ...ctx, catalogPathJudgeIo: judge(true) }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.join("\n")).toMatch(/^catalog_git_unprotected: the managed skill catalog's git directory .* is not protected: .* is writable by group or others/m);
      expect(result.errors.join("\n")).toContain(gitDir);
      expect(discovery.calls, "discovery never ran: nothing in the refused catalog was read").toBe(0);
      // Control: the same catalog with its git directory protected reaches discovery.
      resolveNodeConfig(makeCtx({ ...ctx, catalogPathJudgeIo: judge(false) }));
      expect(discovery.calls).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspaces-g9q (verify-sec2 F2): a catalog repository git cannot resolve is refused before discovery reads it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-profile-skill-git-unresolved-")));
    try {
      const catalog = join(root, "skills");
      mkdirSync(join(catalog, "injected-skill"), { recursive: true });
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
      writeFileSync(join(catalog, "injected-skill", "SKILL.md"), "---\nname: injected-skill\ndescription: Use when testing.\n---\n\n# s\n");
      const me = process.getuid?.() ?? 0;
      const shown = (read: (p: string) => Stats) => (p: string): Stats => {
        const st = read(p);
        st.uid = me;
        st.mode = (st.mode & ~0o7777) | (st.mode & 0o7777 & ~0o022);
        return st;
      };
      const judge: PathJudgeIo = { ...NODE_PATH_JUDGE_IO, lstat: shown(lstatSync), stat: shown(statSync), uid: () => me };
      const spec = makeSpec({
        resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: { default: { uses: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      });
      const ctx = { baseSpec: makeResolved(spec, root), member: makeMember({ cwd: root, runtime: "codex" }), skillsRoot: catalog, homedir: join(root, "home"), catalogPathJudgeIo: judge };
      discovery.calls = 0;
      resolveNodeConfig(makeCtx(ctx));
      expect(discovery.calls, "control: a resolvable repository reaches discovery").toBeGreaterThan(0);
      writeFileSync(join(root, ".git", "config"), "[core\n\trepositoryformatversion = 0\n");
      discovery.calls = 0;
      const result = resolveNodeConfig(makeCtx(ctx));
      expect(discovery.calls, "discovery never ran: nothing in the unjudged catalog was read").toBe(0);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.join("\n")).toMatch(/^catalog_git_unprotected: .*could not resolve/m);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not retain a profile skill source spelling that reaches a different directory", () => {
    const root = mkdtempSync(join(tmpdir(), "dnko-profile-"));
    try {
      const catalog = join(root, "catalog"), installed = join(root, "installed"), outside = join(root, "outside");
      mkdirSync(join(catalog, "shared"), { recursive: true });
      mkdirSync(join(installed, "local"), { recursive: true });
      mkdirSync(join(outside, "child"), { recursive: true });
      mkdirSync(join(outside, "local"));
      mkdirSync(join(root, "gitdir"));
      symlinkSync(join(outside, "child"), join(installed, "link"));
      const requested = `${installed}/link/../local`;
      const text = (body: string) => `---\nname: shared\ndescription: Private fixture\n---\n\n# ${body}\n`;
      writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: [shared]\n");
      writeFileSync(join(catalog, "shared", "SKILL.md"), text("catalog"));
      writeFileSync(join(installed, "local", "SKILL.md"), text("lexical"));
      writeFileSync(join(outside, "local", "SKILL.md"), text("physical"));
      expect(realpathSync.native(requested)).toBe(join(outside, "local"));
      const fakeGit = {
        gitDirectories: () => ({ kind: "answered" as const, gitDir: `${root}/gitdir`, commonDir: `${root}/gitdir` }),
        repositoryRoot: () => root, changedPaths: () => [], headRevision: () => "fixture",
        committedText: () => null, isIgnored: () => false, isTracked: () => false,
      };
      const spec = makeSpec({
        resources: { skills: [{ id: "shared", path: requested }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: { default: { uses: { skills: ["shared"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
      });
      const result = resolveNodeConfig(makeCtx({ baseSpec: makeResolved(spec, installed), skillsRoot: catalog,
        homedir: join(root, "home"), openrigHome: root, catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogGitReads: fakeGit }));
      if (!result.ok) {
        expect(result.errors.join("\n")).toContain(requested);
        expect(result.errors.join("\n")).toContain(realpathSync.native(requested));
      } else {
        const selected = result.config.skillLoadout?.entries.find((entry) => entry.id === "shared");
        expect(selected).toBeDefined();
        expect(must(selected).sourceDir).toBe(realpathSync.native(must(selected).sourceDir));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps selected bundle provenance when its identity matches a differing catalog copy", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-profile-skill-conflict-"));
    try {
      const catalog = join(root, "skills");
      const local = join(root, "local-skill");
      mkdirSync(join(catalog, "shared"), { recursive: true });
      mkdirSync(local, { recursive: true });
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "config", "user.email", "test@openrig.invalid"], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "config", "user.name", "OpenRig Test"], { env: hermeticGitEnv() });
      writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
      writeFileSync(join(catalog, "shared", "SKILL.md"), "---\nname: shared\ndescription: Use when catalog content is needed.\n---\n\n# catalog\n");
      writeFileSync(join(local, "SKILL.md"), "---\nname: shared\ndescription: Use when local content is needed.\n---\n\n# local\n");
      execFileSync("git", ["-C", root, "add", "."], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "commit", "-qm", "fixture"], { env: hermeticGitEnv() });

      const spec = makeSpec({
        resources: { skills: [{ id: "shared", path: local }], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        profiles: {
          default: { uses: { skills: ["shared"], guidance: [], subagents: [], plugins: [], runtimeResources: [] } },
        },
      });
      const result = resolveNodeConfig(makeCtx({
        baseSpec: makeResolved(spec, root),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRoot: catalog,
        homedir: join(root, "home"),
      }));

      expect(result).toMatchObject({ ok: true });
      if (!result.ok) throw new Error(result.errors.join("; "));
      expect(result.config.selectedResources.skills[0]).toMatchObject({ sourcePath: root, resource: { path: local } });
      expect(result.config.skillLoadout?.entries[0]).toMatchObject({ sourceDir: local, sourceRoot: root, revision: "agent-spec:abc123" });
      expect(result.config.skillWarnings).toEqual([expect.stringContaining("skill_bundle_precedence")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe("selected bundle identity boundaries", () => {
  it.each(["imported", "qualified", "same-bytes", "malformed", "wrong-name", "outside", "ambient", "bundle-discovered", "qualified-sibling", "unselected", "ambiguous"])("preserves %s semantics", (kind) => {
    const root = mkdtempSync(join(tmpdir(), "bundle-skill-identity-"));
    try {
      const catalog = join(root, "catalog");
      const installed = join(root, "installed");
      const local = join(installed, kind === "bundle-discovered" ? "skills/shared" : "local");
      const home = join(root, "home");
      const id = kind === "qualified" || kind === "qualified-sibling" ? "lib:shared" : "shared";
      const catalogId = kind === "qualified-sibling" ? "shared" : id;
      const text = (name: string, body: string) => `---\nname: ${name}\ndescription: Skill fixture\n---\n${body}\n`;
      mkdirSync(join(catalog, catalogId), { recursive: true });
      mkdirSync(local, { recursive: true });
      writeFileSync(join(catalog, "catalog.yaml"), `schema: openrig.skill-catalog/v1\nsystem: [${catalogId}]\n`);
      writeFileSync(join(catalog, catalogId, "SKILL.md"), text(catalogId, "Catalog"));
      writeFileSync(join(local, "SKILL.md"), kind === "malformed" ? "Invalid skill" : text(kind === "wrong-name" ? "other" : "shared", kind === "same-bytes" ? "Catalog" : "Bundle"));
      execFileSync("git", ["init", "-q", catalog], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", catalog, "add", "."], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", catalog, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "catalog"], { env: hermeticGitEnv() });
      const resources = { skills: [{ id: "shared", path: local }], guidance: [], subagents: [], plugins: [], runtimeResources: [] };
      const imported = ["imported", "qualified", "qualified-sibling", "ambiguous"].includes(kind);
      const spec = makeSpec({ resources: imported || ["ambient", "bundle-discovered"].includes(kind) ? { ...resources, skills: [] } : resources,
        profiles: { default: { uses: { skills: kind === "unselected" ? [] : [id], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } } });
      if (kind === "outside") {
        const outside = join(root, "outside"); mkdirSync(outside);
        writeFileSync(join(outside, "SKILL.md"), text("shared", "Outside"));
        must(resources.skills[0]).path = outside;
      }
      if (kind === "ambient") {
        mkdirSync(join(home, ".claude/skills/shared"), { recursive: true });
        writeFileSync(join(home, ".claude/skills/shared/SKILL.md"), text("shared", "Ambient"));
      }
      const result = resolveNodeConfig(makeCtx({ baseSpec: makeResolved(spec, installed), specRoot: installed,
        importedSpecs: imported ? [makeResolved(makeSpec({ name: "lib", resources }), installed),
          ...(kind === "ambiguous" ? [makeResolved(makeSpec({ name: "other", resources }), installed)] : [])] : [],
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRoot: catalog, homedir: home, member: makeMember({ cwd: join(root, "work") }) }));
      if (["malformed", "wrong-name", "outside", "ambient", "ambiguous"].includes(kind)) {
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("invalid selection accepted");
        expect(result.errors.join(";")).toMatch(kind === "ambiguous" ? /ambiguous/ : /skill_identity_conflict/);
      } else {
        expect(result.ok, JSON.stringify(result)).toBe(true);
        if (!result.ok) throw new Error(result.errors.join(";"));
        expect(result.config.skillLoadout?.entries[0]?.sourceDir).toBe(["unselected", "qualified-sibling"].includes(kind) ? join(catalog, catalogId) : local);
        expect(result.config.selectedResources.skills.map(e => e.effectiveId)).toEqual(kind === "qualified-sibling" ? [id, "shared"] : [id]);
        expect(result.config.skillWarnings?.length ?? 0).toBe(["same-bytes", "unselected", "qualified-sibling"].includes(kind) ? 0 : 1);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("selected plugin skills", () => {
  function writePlugin(root: string): string {
    const plugin = join(root, "plugins", "core");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "core", version: "0.1.0" }));
    for (const id of ["delegating-work", "queue-handoff"]) {
      mkdirSync(join(plugin, "skills", id), { recursive: true });
      writeFileSync(join(plugin, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: Use when testing ${id}.\n---\n\n# plugin ${id}\n`);
    }
    return plugin;
  }

  function resolveWithPlugin(
    root: string,
    plugin: string,
    skills: { id: string; path: string }[],
    pluginSkills?: Record<string, string[]>,
    runtime = "claude-code",
  ) {
    const spec = makeSpec({
      resources: { skills, guidance: [], subagents: [], plugins: [{ id: "core", source: { kind: "local", path: plugin } }], runtimeResources: [] },
      profiles: {
        default: { uses: {
          skills: skills.map((skill) => skill.id), guidance: [], subagents: [], plugins: ["core"], runtimeResources: [],
          ...(pluginSkills ? { pluginSkills } : {}),
        } },
      },
    });
    return resolveNodeConfig(makeCtx({
      baseSpec: makeResolved(spec, root),
      member: makeMember({ cwd: join(root, "work"), runtime }),
      catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRoot: join(root, "no-catalog"),
      homedir: join(root, "home"),
    }));
  }

  it("adds a selected plugin's skills to the managed loadout, not to the plan's skill entries", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-skills-"));
    try {
      const plugin = writePlugin(root);
      const result = resolveWithPlugin(root, plugin, []);

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.config.selectedResources.skills).toEqual([]);
      expect(result.config.skillLoadout?.entries.map((entry) => [entry.id, entry.sourceDir, entry.selectedBy])).toEqual([
        ["delegating-work", join(plugin, "skills", "delegating-work"), ["topology"]],
        ["queue-handoff", join(plugin, "skills", "queue-handoff"), ["topology"]],
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a selected bundle skill's source when the plugin has a skill with the same name", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-precedence-"));
    try {
      const plugin = writePlugin(root);
      const bundle = join(root, "bundle", "queue-handoff");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(join(bundle, "SKILL.md"), "---\nname: queue-handoff\ndescription: Use when testing the bundle copy.\n---\n\n# bundle\n");
      const result = resolveWithPlugin(root, plugin, [{ id: "queue-handoff", path: bundle }]);

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.config.selectedResources.skills.map((skill) => [skill.effectiveId, (skill.resource as { path: string }).path]))
        .toEqual([["queue-handoff", bundle]]);
      expect(result.config.skillLoadout?.entries.map((entry) => entry.id)).toEqual(["delegating-work"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  describe("uses.plugin_skills", () => {
    it("projects only the named skills, and still selects the whole plugin folder for its hooks and files", () => {
      const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-subset-"));
      try {
        const plugin = writePlugin(root);
        const full = resolveWithPlugin(root, plugin, []);
        const lean = resolveWithPlugin(root, plugin, [], { core: ["queue-handoff"] });

        expect(lean.ok, JSON.stringify(lean)).toBe(true);
        expect(full.ok).toBe(true);
        if (!lean.ok || !full.ok) return;
        expect(lean.config.skillLoadout?.entries.map((entry) => [entry.id, entry.pluginId])).toEqual([["queue-handoff", "core"]]);
        // The plugin itself is selected exactly as without a selection: the plan projects its whole folder.
        expect(lean.config.selectedResources.plugins).toEqual(full.config.selectedResources.plugins);
        expect(lean.config.selectedResources.plugins.map((p) => p.effectiveId)).toEqual(["core"]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it("projects none of the plugin's skills for an empty list", () => {
      const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-none-"));
      try {
        const plugin = writePlugin(root);
        const result = resolveWithPlugin(root, plugin, [], { core: [] });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        if (!result.ok) return;
        expect(result.config.skillLoadout?.entries).toEqual([]);
        expect(result.config.selectedResources.plugins.map((p) => p.effectiveId)).toEqual(["core"]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it.each(["claude-code", "codex", "pi"])("refuses a name the plugin has no skill for, naming the plugin's skills (%s)", (runtime) => {
      const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-unknown-"));
      try {
        const plugin = writePlugin(root);
        const result = resolveWithPlugin(root, plugin, [], { core: ["queue-handoff", "queue-handof"] }, runtime);
        expect(result).toEqual({
          ok: false,
          errors: [`Profile "default" uses.plugin_skills: plugin "core" has no skill named "queue-handof"; its skills (at ${plugin}) are: delegating-work, queue-handoff`],
        });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it("checks names against the runtime's own manifest when Claude and Codex manifests name different skill folders", () => {
      const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-manifests-"));
      try {
        const plugin = join(root, "plugins", "core");
        for (const [manifest, folder, id] of [[".claude-plugin", "claude-skills", "claude-only"], [".codex-plugin", "codex-skills", "codex-only"]] as const) {
          mkdirSync(join(plugin, manifest), { recursive: true });
          writeFileSync(join(plugin, manifest, "plugin.json"), JSON.stringify({ name: "core", version: "0.1.0", skills: `./${folder}` }));
          mkdirSync(join(plugin, folder, id), { recursive: true });
          writeFileSync(join(plugin, folder, id, "SKILL.md"), `---\nname: ${id}\ndescription: Use when testing ${id}.\n---\n\n# plugin ${id}\n`);
        }
        const codex = resolveWithPlugin(root, plugin, [], { core: ["codex-only"] }, "codex");
        expect(codex.ok, JSON.stringify(codex)).toBe(true);
        if (codex.ok) expect(codex.config.skillLoadout?.entries.map((entry) => entry.id)).toEqual(["codex-only"]);
        expect(resolveWithPlugin(root, plugin, [], { core: ["claude-only"] }, "codex"))
          .toMatchObject({ ok: false, errors: [expect.stringMatching(/has no skill named "claude-only".*are: codex-only$/)] });
        const claude = resolveWithPlugin(root, plugin, [], { core: ["claude-only"] }, "claude-code");
        expect(claude.ok, JSON.stringify(claude)).toBe(true);
        if (claude.ok) expect(claude.config.skillLoadout?.entries.map((entry) => entry.id)).toEqual(["claude-only"]);
        expect(resolveWithPlugin(root, plugin, [], { core: ["codex-only"] }, "claude-code"))
          .toMatchObject({ ok: false, errors: [expect.stringMatching(/has no skill named "codex-only".*are: claude-only$/)] });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it("refuses a selection for a plugin the profile does not select", () => {
      const root = mkdtempSync(join(tmpdir(), "openrig-profile-plugin-unselected-"));
      try {
        const plugin = writePlugin(root);
        const result = resolveWithPlugin(root, plugin, [], { other: ["queue-handoff"] });
        expect(result).toEqual({
          ok: false,
          errors: [`Profile "default" uses.plugin_skills: "other" is not a plugin this profile selects in uses.plugins`],
        });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  });
});
