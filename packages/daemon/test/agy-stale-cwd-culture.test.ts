import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import { agySeatPaths, stripShadowingCwdAgentsManagedBlocks, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  hasManagedBlocks,
  isCwdAgentsSharedByOtherRuntime,
  isRigCultureBlockId,
  staleCultureBlockIds,
  stripManagedBlocksChecked,
  type ActiveCwdGuidanceReadPort,
  type AgentsManagedBlockDestination,
} from "../src/domain/managed-blocks.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const STALE_CULTURE_ID = "/home/jima/.agents-release/current/rigs/jims-team/CULTURE.md";
const STALE_SPARKY_CULTURE_ID = "/home/jima/.openrig/specs/jims-team-sparky/rigs/jims-team/CULTURE.md";
const CURRENT_CULTURE_ID = "/home/jima/.openrig/shared-docs/rigs/openrig/CULTURE.md";

function managedBlock(id: string, body: string): string {
  return `${MANAGED_BLOCK_START(id)}\n${body}\n${MANAGED_BLOCK_END(id)}`;
}

function legacyManagedBlock(id: string, body: string): string {
  return `<!-- BEGIN RIGGED MANAGED BLOCK: ${id} -->\n${body}\n<!-- END RIGGED MANAGED BLOCK: ${id} -->`;
}

function makeTmux(): AgyTmuxSurface {
  return {
    sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    getPaneCommand: vi.fn(() => Promise.resolve("agy")),
    capturePaneContent: vi.fn(() => Promise.resolve("? for shortcuts   auto · Gemini 4 Neon · high")),
  };
}

function makeLstat(): (p: string) => AgyLstatKind {
  return (p: string): AgyLstatKind => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
}

function makeRealAgyFs(): AgyAdapterFsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    writeFile: (p, content) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); },
    mkdir0700: (p) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    removeFile: (p) => { fs.unlinkSync(p); },
    lstat: makeLstat(),
    readdir: (dir) => fs.readdirSync(dir),
  };
}

function makeBinding(cwd: string, session: string): NodeBinding {
  return {
    id: `binding-${session}`,
    nodeId: mintNodeId(`node-${session}`),
    tmuxSession: mintSessionName(session),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-06T18:00:00.000Z"),
    cwd,
    model: "gemini-4-neon-high",
  };
}

describe("workspaces-g44p: agy seats read one current culture (no stale seat-folder AGENTS.md shadow)", () => {
  let tmpRoot: string;
  let stateRoot: string;
  let fixturesDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-g44p-"));
    stateRoot = path.join(tmpRoot, "state", "agy");
    fixturesDir = path.join(tmpRoot, "fixtures");
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(fixturesDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeFixture(name: string, content: string): string {
    const filePath = path.join(fixturesDir, name);
    fs.writeFileSync(filePath, content, "utf-8");
    return filePath;
  }

  function startupGuidance(blockId: string, absPath: string): ResolvedStartupFile {
    return {
      path: blockId,
      absolutePath: absPath,
      ownerRoot: fixturesDir,
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["fresh_start"],
    };
  }

  it("unlinks leftover untracked managed-only seat-folder AGENTS.md on agy deliverStartup (cutover / rig seat continue)", async () => {
    const seatCwd = path.join(tmpRoot, "repo", ".workspaces", "build-impl2");
    fs.mkdirSync(seatCwd, { recursive: true });
    const seatAgents = path.join(seatCwd, "AGENTS.md");
    fs.writeFileSync(
      seatAgents,
      [
        managedBlock("CULTURE-default.md", "# Default culture (old)"),
        managedBlock(STALE_CULTURE_ID, "# Stale jims-team culture"),
        managedBlock("openrig-start.md", "# Old start"),
      ].join("\n\n"),
      "utf-8",
    );

    const defaultCultureFile = writeFixture("CULTURE-default.md", "# Default culture (current)");
    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");

    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository: createNodeWorkspaceRepository(),
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    const binding = makeBinding(seatCwd, "build-impl2@openrig");
    const result = await adapter.deliverStartup(
      [
        startupGuidance("CULTURE-default.md", defaultCultureFile),
        startupGuidance(CURRENT_CULTURE_ID, currentCultureFile),
      ],
      binding,
    );

    expect(result.failed).toEqual([]);
    const agyAgentsPath = agySeatPaths(stateRoot, "build-impl2@openrig").agentsMdPath;
    const agyAgents = fs.readFileSync(agyAgentsPath, "utf-8");
    expect(agyAgents).toContain(MANAGED_BLOCK_START(CURRENT_CULTURE_ID));
    expect(agyAgents).toContain("# Current openrig culture");

    expect(fs.existsSync(seatAgents)).toBe(false);
  });

  it("surfaces unbalanced-marker refusal in deliverStartup warnings without altering the file", async () => {
    const seatCwd = path.join(tmpRoot, "repo", ".workspaces", "build-impl-unbalanced");
    fs.mkdirSync(seatCwd, { recursive: true });
    const seatAgents = path.join(seatCwd, "AGENTS.md");
    const malformed = `<!-- BEGIN OpenRig MANAGED BLOCK: ${STALE_CULTURE_ID} -->\ntruncated\n# User text\n`;
    fs.writeFileSync(seatAgents, malformed, "utf-8");

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository: createNodeWorkspaceRepository(),
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    const result = await adapter.deliverStartup(
      [startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)],
      makeBinding(seatCwd, "build-impl-unbalanced@openrig"),
    );

    expect(result.warnings?.some((w) => w.includes("unbalanced_markers"))).toBe(true);
    expect(fs.readFileSync(seatAgents, "utf-8")).toBe(malformed);
  });

  it("preserves user-authored text in seat-folder AGENTS.md while stripping OpenRig and legacy RIGGED blocks", async () => {
    const seatCwd = path.join(tmpRoot, "repo", ".workspaces", "verify-qa2");
    fs.mkdirSync(seatCwd, { recursive: true });
    const seatAgents = path.join(seatCwd, "AGENTS.md");
    fs.writeFileSync(
      seatAgents,
      [
        "# Local seat notes",
        "Keep these operator instructions.",
        managedBlock(STALE_SPARKY_CULTURE_ID, "# Stale sparky culture"),
        legacyManagedBlock("openrig-start.md", "# Legacy block"),
      ].join("\n\n"),
      "utf-8",
    );

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository: createNodeWorkspaceRepository(),
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    await adapter.deliverStartup(
      [startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)],
      makeBinding(seatCwd, "verify-qa2@openrig"),
    );

    expect(fs.existsSync(seatAgents)).toBe(true);
    const updated = fs.readFileSync(seatAgents, "utf-8");
    expect(updated).toContain("# Local seat notes");
    expect(updated).toContain("Keep these operator instructions.");
    expect(updated).not.toContain(STALE_SPARKY_CULTURE_ID);
    expect(updated).not.toContain("OpenRig MANAGED BLOCK");
    expect(updated).not.toContain("RIGGED MANAGED BLOCK");
  });

  it("leaves a user-only seat-folder AGENTS.md (no OpenRig managed blocks) byte-for-byte untouched", async () => {
    const seatCwd = path.join(tmpRoot, "repo", ".workspaces", "build-impl3");
    fs.mkdirSync(seatCwd, { recursive: true });
    const seatAgents = path.join(seatCwd, "AGENTS.md");
    const userOnly = "# Project rules\n\n\nKeep exact triple-newline formatting.   \n";
    fs.writeFileSync(seatAgents, userOnly, "utf-8");

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository: createNodeWorkspaceRepository(),
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    const binding = makeBinding(seatCwd, "build-impl3@openrig");
    await adapter.deliverStartup([startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)], binding);
    const launch = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(launch.ok).toBe(true);
    expect(fs.readFileSync(seatAgents, "utf-8")).toBe(userOnly);

    const writeSpy = vi.fn();
    const directRes = stripShadowingCwdAgentsManagedBlocks(
      { ...makeRealAgyFs(), writeFile: writeSpy },
      {
        cwd: seatCwd,
        workspaceAgentsMdPath: agySeatPaths(stateRoot, "build-impl3@openrig").agentsMdPath,
        workspaceRepository: createNodeWorkspaceRepository(),
      },
    );
    expect(directRes).toEqual({ cleaned: false, reason: "no_managed_blocks" });
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("strips stale seat-folder managed blocks on agy project, launchHarness, and AgyResumeAdapter.resume", async () => {
    const repo = createNodeWorkspaceRepository();
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository: repo,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    // 1. project()
    const projCwd = path.join(tmpRoot, "repo", ".workspaces", "build-impl");
    fs.mkdirSync(projCwd, { recursive: true });
    const projSeatAgents = path.join(projCwd, "AGENTS.md");
    fs.writeFileSync(projSeatAgents, managedBlock(STALE_CULTURE_ID, "# Stale"), "utf-8");
    const projSource = writeFixture("proj-guidance.md", "# Projected guidance");
    const plan: ProjectionPlan = {
      runtime: "agy",
      cwd: projCwd,
      entries: [
        {
          effectiveId: "openrig-start.md",
          category: "guidance",
          mergeStrategy: "managed_block",
          sourceSpec: "test",
          sourcePath: "openrig-start.md",
          resourcePath: "openrig-start.md",
          absolutePath: projSource,
          classification: "managed_merge",
        },
      ],
      startup: { files: [], actions: [] },
      conflicts: [],
      noOps: [],
      diagnostics: [],
    };
    const projRes = await adapter.project(plan, makeBinding(projCwd, "build-impl@openrig"));
    expect(projRes.failed).toEqual([]);
    expect(fs.existsSync(projSeatAgents)).toBe(false);

    // 2. launchHarness()
    const launchCwd = path.join(tmpRoot, "repo", ".workspaces", "build-arch");
    fs.mkdirSync(launchCwd, { recursive: true });
    const launchSeatAgents = path.join(launchCwd, "AGENTS.md");
    fs.writeFileSync(launchSeatAgents, managedBlock(STALE_CULTURE_ID, "# Stale"), "utf-8");
    const launchBinding = makeBinding(launchCwd, "build-arch@openrig");
    const launchRes = await adapter.launchHarness(launchBinding, { name: must(launchBinding.tmuxSession) });
    expect(launchRes.ok).toBe(true);
    expect(fs.existsSync(launchSeatAgents)).toBe(false);

    // 3. AgyResumeAdapter.resume()
    const resumeCwd = path.join(tmpRoot, "repo", ".workspaces", "verify-qa");
    fs.mkdirSync(resumeCwd, { recursive: true });
    const resumeSeatAgents = path.join(resumeCwd, "AGENTS.md");
    fs.writeFileSync(resumeSeatAgents, managedBlock(STALE_CULTURE_ID, "# Stale"), "utf-8");
    const resumer = new AgyResumeAdapter(
      makeTmux(),
      makeRealAgyFs(),
      { stateRoot, statusHookPath: "/assets/agy-status-hook.mjs" },
      { workspaceRepository: repo, sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 10 },
    );
    const resumeRes = await resumer.resume(
      mintSessionName("verify-qa@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      resumeCwd,
    );
    expect(resumeRes.ok).toBe(true);
    expect(fs.existsSync(resumeSeatAgents)).toBe(false);
  });

  it("replaces stale rig culture blocks (OpenRig and legacy RIGGED) inside the agy workspace AGENTS.md when culture_file path changes", async () => {
    const seatCwd = path.join(tmpRoot, "repo", ".workspaces", "build-impl2");
    fs.mkdirSync(seatCwd, { recursive: true });
    const agyPaths = agySeatPaths(stateRoot, "build-impl2@openrig");
    fs.mkdirSync(agyPaths.workspaceDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      agyPaths.agentsMdPath,
      [
        managedBlock("CULTURE-default.md", "# Default culture"),
        managedBlock(STALE_CULTURE_ID, "# Stale jims-team culture"),
        legacyManagedBlock(STALE_SPARKY_CULTURE_ID, "# Legacy sparky culture"),
        managedBlock("openrig-start.md", "# Start guide"),
      ].join("\n\n"),
      "utf-8",
    );

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    await adapter.deliverStartup(
      [startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)],
      makeBinding(seatCwd, "build-impl2@openrig"),
    );

    const agyAgents = fs.readFileSync(agyPaths.agentsMdPath, "utf-8");
    expect(agyAgents).toContain(MANAGED_BLOCK_START("CULTURE-default.md"));
    expect(agyAgents).toContain(MANAGED_BLOCK_START("openrig-start.md"));
    expect(agyAgents).toContain(MANAGED_BLOCK_START(CURRENT_CULTURE_ID));
    expect(agyAgents).not.toContain(STALE_CULTURE_ID);
    expect(agyAgents).not.toContain(STALE_SPARKY_CULTURE_ID);
    expect(agyAgents).not.toContain("# Stale jims-team culture");
    expect(agyAgents).not.toContain("# Legacy sparky culture");
  });

  it("refuses to follow a symlinked seat-folder AGENTS.md or symlinked cwd", async () => {
    const outsideDir = path.join(tmpRoot, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideSentinel = path.join(outsideDir, "sentinel.md");
    // Block-only body: if either symlink guard were dropped, stripShadowingCwdAgentsManagedBlocks would unlink/clear it.
    const sentinelBody = `${managedBlock(STALE_CULTURE_ID, "# Outside sentinel")}\n`;
    fs.writeFileSync(outsideSentinel, sentinelBody, "utf-8");

    // 1. Symlinked AGENTS.md file inside seat cwd
    const seatCwd1 = path.join(tmpRoot, "repo", ".workspaces", "sym-file");
    fs.mkdirSync(seatCwd1, { recursive: true });
    const symAgentsPath = path.join(seatCwd1, "AGENTS.md");
    fs.symlinkSync(outsideSentinel, symAgentsPath);

    // 2. Symlinked cwd directory
    const outsideCwdDir = path.join(outsideDir, "target-cwd");
    fs.mkdirSync(outsideCwdDir, { recursive: true });
    const outsideDirAgents = path.join(outsideCwdDir, "AGENTS.md");
    fs.writeFileSync(outsideDirAgents, sentinelBody, "utf-8");
    const seatCwd2 = path.join(tmpRoot, "repo", ".workspaces", "sym-dir");
    fs.symlinkSync(outsideCwdDir, seatCwd2);

    const workspaceRepository = createNodeWorkspaceRepository();
    const realFs = makeRealAgyFs();
    const directFileSym = stripShadowingCwdAgentsManagedBlocks(realFs, {
      cwd: seatCwd1,
      workspaceAgentsMdPath: agySeatPaths(stateRoot, "sym-file@openrig").agentsMdPath,
      workspaceRepository,
    });
    expect(directFileSym).toEqual({ cleaned: false, reason: "unsafe_target" });

    const directDirSym = stripShadowingCwdAgentsManagedBlocks(realFs, {
      cwd: seatCwd2,
      workspaceAgentsMdPath: agySeatPaths(stateRoot, "sym-dir@openrig").agentsMdPath,
      workspaceRepository,
    });
    expect(directDirSym).toEqual({ cleaned: false, reason: "unsafe_cwd" });

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: realFs,
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    await adapter.deliverStartup([startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)], makeBinding(seatCwd1, "sym-file@openrig"));
    await adapter.deliverStartup([startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)], makeBinding(seatCwd2, "sym-dir@openrig"));

    expect(fs.lstatSync(symAgentsPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outsideSentinel, "utf-8")).toBe(sentinelBody);
    expect(fs.readFileSync(outsideDirAgents, "utf-8")).toBe(sentinelBody);
  });

  it("skips stripping when cwd/AGENTS.md is shared by another live non-agy seat or equals workspaceDir/AGENTS.md", async () => {
    const sharedCwd = path.join(tmpRoot, "shared-repo");
    fs.mkdirSync(sharedCwd, { recursive: true });
    const sharedAgents = path.join(sharedCwd, "AGENTS.md");
    const sharedBody = managedBlock(STALE_CULTURE_ID, "# Live Codex sibling culture");
    fs.writeFileSync(sharedAgents, sharedBody, "utf-8");

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      workspaceRepository: createNodeWorkspaceRepository(),
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
      isSharedCwdAgents: () => true,
    });
    const sharedBinding = makeBinding(sharedCwd, "shared-agy@openrig");
    await adapter.deliverStartup([startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)], sharedBinding);
    const launchRes = await adapter.launchHarness(sharedBinding, { name: must(sharedBinding.tmuxSession) });
    expect(launchRes.ok).toBe(true);
    expect(fs.readFileSync(sharedAgents, "utf-8")).toBe(sharedBody);

    const resumer = new AgyResumeAdapter(
      makeTmux(),
      makeRealAgyFs(),
      { stateRoot, statusHookPath: "/assets/agy-status-hook.mjs" },
      { workspaceRepository: createNodeWorkspaceRepository(), sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 10, isSharedCwdAgents: () => true },
    );
    const resumeRes = await resumer.resume(
      mintSessionName("shared-agy@openrig"),
      "agy_id",
      "c637bdf6-8fb4-480b-ad20-20682d2269ee",
      sharedCwd,
    );
    expect(resumeRes.ok).toBe(true);
    expect(fs.readFileSync(sharedAgents, "utf-8")).toBe(sharedBody);

    // Same path as workspaceDir/AGENTS.md must never be stripped
    const agyPaths = agySeatPaths(stateRoot, "same-dir@openrig");
    fs.mkdirSync(agyPaths.workspaceDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(agyPaths.agentsMdPath, sharedBody, "utf-8");
    const sameRes = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: agyPaths.workspaceDir,
      workspaceAgentsMdPath: agyPaths.agentsMdPath,
    });
    expect(sameRes).toEqual({ cleaned: false, reason: "same_as_workspace" });
    expect(fs.readFileSync(agyPaths.agentsMdPath, "utf-8")).toBe(sharedBody);

    // Empty cwd is a no-op
    expect(stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: "   ",
      workspaceAgentsMdPath: agyPaths.agentsMdPath,
    })).toEqual({ cleaned: false, reason: "no_cwd" });
  });

  it("domain helpers classify managed blocks, rig culture IDs, and shared cwd ownership accurately", () => {
    expect(hasManagedBlocks("# Plain user doc")).toBe(false);
    expect(hasManagedBlocks("<!-- BEGIN OpenRig MANAGED BLOCK: lone.md -->\nmissing end")).toBe(false);
    expect(hasManagedBlocks(managedBlock("CULTURE.md", "hi"))).toBe(true);
    expect(hasManagedBlocks(legacyManagedBlock("CULTURE.md", "hi"))).toBe(true);

    expect(isRigCultureBlockId("CULTURE-default.md")).toBe(false);
    expect(isRigCultureBlockId("openrig-start.md")).toBe(false);
    expect(isRigCultureBlockId("my-culture.md")).toBe(false);
    expect(isRigCultureBlockId("CULTURE.md")).toBe(true);
    expect(isRigCultureBlockId(STALE_CULTURE_ID)).toBe(true);
    expect(isRigCultureBlockId("shipped:rigs/launch/kernel/culture/CULTURE.md")).toBe(true);

    const doc = [
      managedBlock("CULTURE-default.md", "default"),
      managedBlock(STALE_CULTURE_ID, "stale1"),
      legacyManagedBlock(STALE_SPARKY_CULTURE_ID, "stale2"),
      managedBlock(CURRENT_CULTURE_ID, "current"),
      "<!-- BEGIN OpenRig MANAGED BLOCK: /unclosed/CULTURE.md -->\nno end marker",
    ].join("\n\n");
    expect(staleCultureBlockIds(doc, CURRENT_CULTURE_ID)).toEqual([STALE_CULTURE_ID, STALE_SPARKY_CULTURE_ID]);

    // Prefix-scoped stripping narrows OpenRig vs RIGGED without casts (kills F4-M2).
    const mixed = `${managedBlock("openrig-only.md", "openrig body")}\n\n${legacyManagedBlock("rigged-only.md", "rigged body")}\n`;
    const onlyOpenRig = stripManagedBlocksChecked(mixed, { prefix: "OpenRig" });
    expect(onlyOpenRig.ok).toBe(true);
    expect(onlyOpenRig.content).not.toContain("openrig body");
    expect(onlyOpenRig.content).toContain("rigged body");

    const makePort = (
      nodes: { runtime?: string | null; cwd?: string | null }[],
      dests: Partial<Record<"codex" | "pi", AgentsManagedBlockDestination | null>> = {},
    ): ActiveCwdGuidanceReadPort => ({
      listRigs: () => [{ id: "rig-1" }],
      getRig: () => ({ nodes }),
      getRigManagedBlockDestination: (_id, rt) => dests[rt] ?? null,
    });

    const target = "/work/repo/AGENTS.md";
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "codex", cwd: "/work/repo" }]), target)).toBe(true);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "codex", cwd: "/work/repo" }], { codex: "seat_home" }), target)).toBe(false);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "pi", cwd: "/work/repo" }]), target)).toBe(true);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "pi", cwd: "/work/repo" }], { pi: "seat_home" }), target)).toBe(false);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "stub", cwd: "/work/repo" }]), target)).toBe(true);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "agy", cwd: "/work/repo" }]), target)).toBe(false);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "claude-code", cwd: "/work/repo" }]), target)).toBe(false);
    expect(isCwdAgentsSharedByOtherRuntime(makePort([{ runtime: "codex", cwd: "/other/repo" }]), target)).toBe(false);
  });

  it("negative control: leaves claude-code and codex seat-folder managed blocks unchanged", async () => {
    const cultureFile = writeFixture("CULTURE.md", "# Current openrig culture");

    // claude-code writes to <seatCwd>/CLAUDE.md unchanged
    const claudeCwd = path.join(tmpRoot, "repo", ".workspaces", "exec-cos");
    fs.mkdirSync(claudeCwd, { recursive: true });
    const claudeFs: ClaudeAdapterFsOps = {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
      exists: (p) => fs.existsSync(p),
      mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
      copyFile: (s, d) => { fs.copyFileSync(s, d); },
      listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
      homedir: tmpRoot,
    };
    const claudeAdapter = new ClaudeCodeAdapter({ tmux: tmuxStub({}), fsOps: claudeFs });
    await claudeAdapter.deliverStartup(
      [startupGuidance(CURRENT_CULTURE_ID, cultureFile)],
      makeBinding(claudeCwd, "exec-cos@openrig"),
    );
    const claudeMd = fs.readFileSync(path.join(claudeCwd, "CLAUDE.md"), "utf-8");
    expect(claudeMd).toContain(MANAGED_BLOCK_START(CURRENT_CULTURE_ID));
    expect(claudeMd).toContain("# Current openrig culture");

    // codex (default destination) writes to <seatCwd>/AGENTS.md unchanged
    const codexCwd = path.join(tmpRoot, "repo", ".workspaces", "verify-ops");
    fs.mkdirSync(codexCwd, { recursive: true });
    const codexFs: CodexAdapterFsOps = {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
      exists: (p) => fs.existsSync(p),
      mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
      listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
      homedir: tmpRoot,
    };
    const codexAdapter = new CodexRuntimeAdapter({ tmux: tmuxStub({}), fsOps: codexFs });
    await codexAdapter.deliverStartup(
      [startupGuidance(CURRENT_CULTURE_ID, cultureFile)],
      makeBinding(codexCwd, "verify-ops@openrig"),
    );
    const codexAgents = fs.readFileSync(path.join(codexCwd, "AGENTS.md"), "utf-8");
    expect(codexAgents).toContain(MANAGED_BLOCK_START(CURRENT_CULTURE_ID));
    expect(codexAgents).toContain("# Current openrig culture");
  });

  it("composition root wires workspaceRepository, isSharedCwdAgents, and removeFile into both AgyResumeAdapter and AgyRuntimeAdapter", () => {
    const startupSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/startup.ts"), "utf-8");
    const findNewExpression = (className: string): string => {
      const sf = ts.createSourceFile("startup.ts", startupSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      let matched = "";
      const visit = (node: ts.Node): void => {
        if (matched) return;
        if (ts.isNewExpression(node) && node.expression.getText(sf) === className) {
          matched = node.getText(sf);
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return matched;
    };
    expect(startupSrc).toContain("isCwdAgentsSharedByOtherRuntime(rigRepo, cwdAgentsPath)");
    const resumeBlock = findNewExpression("AgyResumeAdapter");
    const adapterBlock = findNewExpression("AgyRuntimeAdapter");
    expect(resumeBlock).toMatch(/^new AgyResumeAdapter\([\s\S]*workspaceRepository,\s*isSharedCwdAgents\s*\}/);
    expect(adapterBlock).toMatch(/^new AgyRuntimeAdapter\(\{\s*workspaceRepository,[\s\S]*isSharedCwdAgents\s*\}\)$/);
    expect(resumeBlock).toContain("removeFile:");
    expect(adapterBlock).toContain("removeFile:");
  });

  // ---- verify-qa F1, F2, N1 pins (RED at a7a8bde86) ----

  it("F1: unclosed BEGIN before user prose and a later valid block leaves the file untouched byte-for-byte and reports unbalanced_markers", () => {
    const seatCwd = path.join(tmpRoot, "f1-unclosed");
    fs.mkdirSync(seatCwd, { recursive: true });
    const cwdAgents = path.join(seatCwd, "AGENTS.md");
    const original = [
      "<!-- BEGIN OpenRig MANAGED BLOCK: CULTURE.md -->",
      "stale truncated block",
      "",
      "# User Notes",
      "PRECIOUS USER PROSE MUST NOT BE DELETED",
      "",
      managedBlock("openrig-start.md", "start"),
      "",
    ].join("\n");
    fs.writeFileSync(cwdAgents, original, "utf-8");
    const warnings: string[] = [];
    const res = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: seatCwd,
      workspaceAgentsMdPath: path.join(stateRoot, "f1-unclosed@openrig", "workspace", "AGENTS.md"),
      workspaceRepository: createNodeWorkspaceRepository(),
      warnings,
    });
    expect(res).toMatchObject({ cleaned: false, reason: "unbalanced_markers" });
    expect(warnings.some((w) => w.includes("unbalanced"))).toBe(true);
    expect(fs.existsSync(cwdAgents)).toBe(true);
    expect(fs.readFileSync(cwdAgents, "utf-8")).toBe(original);
  });

  it("F1: mismatched BEGIN: A ... END: B around user prose leaves the file untouched byte-for-byte and reports mismatched_markers", () => {
    const seatCwd = path.join(tmpRoot, "f1-mismatched");
    fs.mkdirSync(seatCwd, { recursive: true });
    const cwdAgents = path.join(seatCwd, "AGENTS.md");
    const original = [
      "<!-- BEGIN OpenRig MANAGED BLOCK: CULTURE.md -->",
      "# User Notes",
      "PRECIOUS USER PROSE BETWEEN MISMATCHED IDS",
      "<!-- END OpenRig MANAGED BLOCK: other.md -->",
      "",
    ].join("\n");
    fs.writeFileSync(cwdAgents, original, "utf-8");
    const warnings: string[] = [];
    const res = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: seatCwd,
      workspaceAgentsMdPath: path.join(stateRoot, "f1-mismatched@openrig", "workspace", "AGENTS.md"),
      workspaceRepository: createNodeWorkspaceRepository(),
      warnings,
    });
    expect(res).toMatchObject({ cleaned: false, reason: "mismatched_markers" });
    expect(warnings.some((w) => w.includes("mismatched"))).toBe(true);
    expect(fs.existsSync(cwdAgents)).toBe(true);
    expect(fs.readFileSync(cwdAgents, "utf-8")).toBe(original);
  });

  it("F1 + N1 (kills M1b): preserves user text before, between, and after valid blocks byte-for-byte including triple newlines and trailing spaces", () => {
    const seatCwd = path.join(tmpRoot, "f1-n1-around");
    fs.mkdirSync(seatCwd, { recursive: true });
    const cwdAgents = path.join(seatCwd, "AGENTS.md");
    const before = "# Before   \n\n\nkeep before spacing   \n\n";
    const middle = "# Middle   \n\n\nkeep middle spacing   \n\n";
    const after = "# After   \n\n\nUSER TEXT AFTER END MUST SURVIVE   \n";
    const original = `${before}${managedBlock(STALE_CULTURE_ID, "stale 1")}\n\n${middle}${legacyManagedBlock("openrig-start.md", "stale 2")}\n\n${after}`;
    fs.writeFileSync(cwdAgents, original, "utf-8");
    const res = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: seatCwd,
      workspaceAgentsMdPath: path.join(stateRoot, "f1-n1@openrig", "workspace", "AGENTS.md"),
      workspaceRepository: createNodeWorkspaceRepository(),
    });
    expect(res).toEqual({ cleaned: true, action: "stripped" });
    expect(fs.readFileSync(cwdAgents, "utf-8")).toBe(`${before}${middle}${after}`);
  });

  it("F2: never edits or unlinks a git-tracked AGENTS.md (both with and without managed blocks) and fails closed when git status is unknown", () => {
    const repoDir = path.join(tmpRoot, "f2-git-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf-8", env: hermeticGitEnv() });
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");

    const trackedAgents = path.join(repoDir, "AGENTS.md");
    const repo = createNodeWorkspaceRepository();
    const wsAgents = path.join(stateRoot, "f2-seat@openrig", "workspace", "AGENTS.md");

    // Case 1: tracked AGENTS.md WITHOUT managed blocks
    const plainTracked = "# Repo tracked rules\nNever touch me.\n";
    fs.writeFileSync(trackedAgents, plainTracked, "utf-8");
    git("add", "AGENTS.md");
    git("commit", "-m", "add plain tracked AGENTS.md");
    const plainRes = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: repoDir,
      workspaceAgentsMdPath: wsAgents,
      workspaceRepository: repo,
    });
    expect(plainRes).toEqual({ cleaned: false, reason: "git_tracked" });
    expect(fs.readFileSync(trackedAgents, "utf-8")).toBe(plainTracked);
    expect(git("status", "--porcelain")).toBe("");

    // Case 2: tracked AGENTS.md WITH a managed block
    const blockTracked = `${managedBlock(STALE_CULTURE_ID, "stale tracked culture")}\n`;
    fs.writeFileSync(trackedAgents, blockTracked, "utf-8");
    git("add", "AGENTS.md");
    git("commit", "-m", "add tracked AGENTS.md with managed block");
    const blockRes = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: repoDir,
      workspaceAgentsMdPath: wsAgents,
      workspaceRepository: repo,
    });
    expect(blockRes).toEqual({ cleaned: false, reason: "git_tracked" });
    expect(fs.existsSync(trackedAgents)).toBe(true);
    expect(fs.readFileSync(trackedAgents, "utf-8")).toBe(blockTracked);
    expect(git("status", "--porcelain")).toBe("");

    // Case 3: untracked seat-folder AGENTS.md inside the SAME git repo (excluded via .git/info/exclude) IS safely unlinked
    const excludedSeatDir = path.join(repoDir, ".workspaces", "build-impl3");
    fs.mkdirSync(excludedSeatDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".git", "info"), { recursive: true });
    fs.appendFileSync(path.join(repoDir, ".git", "info", "exclude"), "\n.workspaces/\n", "utf-8");
    const excludedAgents = path.join(excludedSeatDir, "AGENTS.md");
    fs.writeFileSync(excludedAgents, blockTracked, "utf-8");
    const excludedRes = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: excludedSeatDir,
      workspaceAgentsMdPath: wsAgents,
      workspaceRepository: repo,
    });
    expect(excludedRes).toEqual({ cleaned: true, action: "removed" });
    expect(fs.existsSync(excludedAgents)).toBe(false);
    expect(git("status", "--porcelain")).toBe("");

    // Case 4: fail closed when workspaceRepository cannot answer (UNAVAILABLE_WORKSPACE_REPOSITORY)
    const seatDir = path.join(tmpRoot, "f2-unavailable");
    fs.mkdirSync(seatDir, { recursive: true });
    const unknownAgents = path.join(seatDir, "AGENTS.md");
    fs.writeFileSync(unknownAgents, blockTracked, "utf-8");
    const unknownRes = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: seatDir,
      workspaceAgentsMdPath: wsAgents,
      workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
    });
    expect(unknownRes).toEqual({ cleaned: false, reason: "git_status_unknown" });
    expect(fs.readFileSync(unknownAgents, "utf-8")).toBe(blockTracked);
  });

  // ---- verify-qa F3 pin (RED at c167dcd61): Pi context precedence + unlink fallback ----

  it("F3: unlinks untracked block-only AGENTS.md so Pi context lookup still finds CLAUDE.md, and falls back to clearing only when unlink fails", () => {
    // Pi's loadContextFileFromDir order (resource-loader.js:129-149): stops on first existing regular file even if 0 bytes.
    const piLoadContextFromDir = (dir: string): { base: string; content: string } | null => {
      for (const candidate of ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
        const p = path.join(dir, candidate);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          return { base: candidate, content: fs.readFileSync(p, "utf-8") };
        }
      }
      return null;
    };

    const seatDir = path.join(tmpRoot, "f3-pi-shadow");
    fs.mkdirSync(seatDir, { recursive: true });
    const claudeMd = path.join(seatDir, "CLAUDE.md");
    const claudeBody = "# Pi / Claude seat instructions\nKeep visible.\n";
    fs.writeFileSync(claudeMd, claudeBody, "utf-8");
    const agentsMd = path.join(seatDir, "AGENTS.md");
    fs.writeFileSync(agentsMd, `${managedBlock(STALE_CULTURE_ID, "# Stale culture")}\n`, "utf-8");

    const wsAgents = path.join(stateRoot, "f3-seat@openrig", "workspace", "AGENTS.md");
    const res = stripShadowingCwdAgentsManagedBlocks(makeRealAgyFs(), {
      cwd: seatDir,
      workspaceAgentsMdPath: wsAgents,
      workspaceRepository: createNodeWorkspaceRepository(),
    });
    expect(res).toEqual({ cleaned: true, action: "removed" });
    expect(fs.existsSync(agentsMd)).toBe(false);
    // Pi must resolve CLAUDE.md (not an empty 0-byte AGENTS.md shadow).
    expect(piLoadContextFromDir(seatDir)).toEqual({ base: "CLAUDE.md", content: claudeBody });

    // Unlink failure fallback: when removeFile throws, fall back to emptying the file so stale culture is still neutralized.
    const fallbackDir = path.join(tmpRoot, "f3-unlink-fallback");
    fs.mkdirSync(fallbackDir, { recursive: true });
    const fallbackAgents = path.join(fallbackDir, "AGENTS.md");
    fs.writeFileSync(fallbackAgents, `${managedBlock(STALE_CULTURE_ID, "# Stale culture")}\n`, "utf-8");
    const fallbackRes = stripShadowingCwdAgentsManagedBlocks(
      { ...makeRealAgyFs(), removeFile: () => { throw new Error("EACCES: unlink denied"); } },
      {
        cwd: fallbackDir,
        workspaceAgentsMdPath: wsAgents,
        workspaceRepository: createNodeWorkspaceRepository(),
      },
    );
    expect(fallbackRes).toEqual({ cleaned: true, action: "cleared" });
    expect(fs.existsSync(fallbackAgents)).toBe(true);
    expect(fs.readFileSync(fallbackAgents, "utf-8")).toBe("");
  });
});
