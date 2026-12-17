import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { AgyRuntimeAdapter } from "../src/adapters/agy-runtime-adapter.js";
import { agySeatPaths, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { guardedAgentRefFsOps } from "../src/adapters/node-guarded-file-reader.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { resolveAgentRef } from "../src/domain/agent-resolver.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { resolveNodeConfig } from "../src/domain/profile-resolver.js";
import { planProjection } from "../src/domain/projection-planner.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { stubOf } from "./helpers/tmux-stub.js";

const SHIPPED_RIG_GRAPH_SKILL = nodePath.resolve(
  import.meta.dirname,
  "../specs/agents/shared/skills/core/rig-graph/SKILL.md",
);

function walkRelativeFiles(dir: string): string[] {
  const out: string[] = [];
  function visit(current: string, prefix: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const nextRel = prefix ? nodePath.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) visit(nodePath.join(current, entry.name), nextRel);
      else out.push(nextRel);
    }
  }
  visit(dir, "");
  return out;
}

function lstatKind(p: string): AgyLstatKind {
  try {
    const st = fs.lstatSync(p);
    return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
  } catch {
    return null;
  }
}

function noTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>(new Proxy<Partial<TmuxAdapter>>({}, {
    get() {
      throw new Error("No tmux calls allowed during skill projection test");
    },
  }));
}

type SupportedRuntime = "claude-code" | "codex" | "pi" | "agy";

function createAdapter(runtime: SupportedRuntime, tmpRoot: string): {
  adapter: RuntimeAdapter;
  expectedSkillPath: (cwd: string, session: string) => string;
} {
  const realFs = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); },
    mkdir0700: (p: string) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p: string, content: string, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    copyFile: (src: string, dest: string) => { fs.copyFileSync(src, dest); },
    listFiles: walkRelativeFiles,
    readdir: (dir: string) => fs.readdirSync(dir),
    statMode: (p: string) => fs.statSync(p).mode,
    chmod: (p: string, mode: number) => { fs.chmodSync(p, mode); },
    lstat: lstatKind,
    homedir: nodePath.join(tmpRoot, "fake-home"),
  };

  const tmux = noTmux();
  const stateDir = nodePath.join(tmpRoot, "openrig-home");
  if (runtime === "claude-code") {
    return {
      adapter: new ClaudeCodeAdapter({
        tmux,
        fsOps: realFs,
        stateDir,
        listProcesses: () => [],
      }),
      expectedSkillPath: (cwd) => nodePath.join(cwd, ".claude", "skills", "shared:rig-graph", "SKILL.md"),
    };
  }
  if (runtime === "codex") {
    return {
      adapter: new CodexRuntimeAdapter({
        tmux,
        fsOps: realFs,
        stateDir,
        listProcesses: () => [],
      }),
      expectedSkillPath: (cwd) => nodePath.join(cwd, ".agents", "skills", "shared:rig-graph", "SKILL.md"),
    };
  }
  if (runtime === "pi") {
    const stateRoot = nodePath.join(stateDir, "state", "pi");
    return {
      adapter: new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: realFs,
        stateRoot,
        runnerEntryPath: nodePath.join(tmpRoot, "unused-pi-runner.js"),
      }),
      expectedSkillPath: (_cwd, session) => nodePath.join(piSeatPaths(stateRoot, session).agentDir, "skills", "shared:rig-graph", "SKILL.md"),
    };
  }
  const stateRoot = nodePath.join(stateDir, "state", "agy");
  return {
    adapter: new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: realFs,
      stateRoot,
      statusHookPath: nodePath.join(tmpRoot, "unused-agy-status-hook.cjs"),
    }),
    expectedSkillPath: (_cwd, session) => nodePath.join(agySeatPaths(stateRoot, session).skillsDir, "shared:rig-graph", "SKILL.md"),
  };
}

describe("workspaces-18rxs: shared:rig-graph projection across all 4 runtimes", () => {
  it.each<SupportedRuntime>(["claude-code", "codex", "pi", "agy"])(
    "resolves shipped:agents/shared and projects rig-graph/SKILL.md for %s",
    async (runtime) => {
      const tmpRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), `openrig-18rxs-${runtime}-`));
      try {
        const rigRoot = nodePath.join(tmpRoot, "rig");
        const personaDir = nodePath.join(rigRoot, "agents", "engineer");
        const seatCwd = nodePath.join(tmpRoot, "seat-cwd");
        fs.mkdirSync(personaDir, { recursive: true });
        fs.mkdirSync(seatCwd, { recursive: true });
        fs.writeFileSync(
          nodePath.join(personaDir, "agent.yaml"),
          [
            "name: engineer",
            'version: "1.0.0"',
            "imports:",
            "  - ref: shipped:agents/shared",
            "profiles:",
            "  default:",
            "    uses:",
            "      skills:",
            "        - shared:rig-graph",
            "",
          ].join("\n"),
          "utf-8",
        );

        const resolveResult = resolveAgentRef("local:agents/engineer", rigRoot, {
          ...guardedAgentRefFsOps,
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          exists: (p) => fs.existsSync(p),
        });
        expect(resolveResult.ok).toBe(true);
        if (!resolveResult.ok) return;

        const rigSpecYaml = RigSpecCodec.serialize({
          version: "0.2",
          name: "proj-test",
          pods: [{
            id: "build",
            label: "Build",
            members: [{
              id: "impl",
              agentRef: "local:agents/engineer",
              profile: "default",
              runtime,
              cwd: seatCwd,
            }],
            edges: [],
          }],
          edges: [],
        });
        const rigSpec = RigSpecSchema.normalize(RigSpecCodec.parse(rigSpecYaml) as Record<string, unknown>);
        const pod = rigSpec.pods[0];
        const member = pod?.members[0];
        expect(pod).toBeDefined();
        expect(member).toBeDefined();
        if (!pod || !member) return;

        const fakeHome = nodePath.join(tmpRoot, "fake-home");
        const configResult = resolveNodeConfig({
          catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
          homedir: fakeHome,
          catalogGitReads: NODE_CATALOG_GIT_READS,
          pluginHome: nodePath.join(tmpRoot, "openrig-home"),
          env: {},
          catalogTreeReads: NODE_CATALOG_TREE_READS,
          baseSpec: resolveResult.resolved,
          importedSpecs: resolveResult.imports,
          collisions: resolveResult.collisions,
          profileName: member.profile,
          member,
          pod,
          rig: rigSpec,
        });
        expect(configResult.ok).toBe(true);
        if (!configResult.ok) return;
        expect(configResult.config.selectedResources.skills.map((s) => s.effectiveId).filter((id) => id.startsWith("shared:"))).toEqual(["shared:rig-graph"]);

        const planResult = planProjection({
          host: fixedHostEnvironment({ homeDir: fakeHome }),
          config: configResult.config,
          collisions: resolveResult.collisions,
          fsOps: {
            readFile: (p) => fs.readFileSync(p, "utf-8"),
            exists: (p) => fs.existsSync(p),
          },
        });
        expect(planResult.ok).toBe(true);
        if (!planResult.ok) return;
        expect(planResult.plan.entries.map((e) => e.effectiveId).filter((id) => id.startsWith("shared:"))).toEqual(["shared:rig-graph"]);

        const session = `build-impl-${runtime}@proj-test`;
        const binding: NodeBinding = {
          id: `binding-${runtime}`,
          nodeId: mintNodeId(`node-${runtime}`),
          tmuxSession: mintSessionName(session),
          tmuxWindow: null,
          tmuxPane: null,
          updatedAt: timeTextOf("2026-12-16T12:00:00.000Z"),
          cwd: seatCwd,
        };

        const { adapter, expectedSkillPath } = createAdapter(runtime, tmpRoot);
        const projected = await adapter.project(planResult.plan, binding);
        expect(projected.failed).toEqual([]);
        expect(projected.projected.filter((id) => id.startsWith("shared:"))).toEqual(["shared:rig-graph"]);

        const destSkill = expectedSkillPath(seatCwd, session);
        expect(fs.existsSync(destSkill)).toBe(true);
        expect(fs.readFileSync(destSkill, "utf-8")).toBe(fs.readFileSync(SHIPPED_RIG_GRAPH_SKILL, "utf-8"));

        const installed = await adapter.listInstalled(binding);
        expect(installed.some((r) => r.category === "skill" && r.effectiveId === "shared:rig-graph/SKILL.md")).toBe(true);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});
