import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  type ActiveCwdGuidanceReadPort,
  type AgentsManagedBlockDestination,
} from "../src/domain/managed-blocks.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { tmuxStub } from "./helpers/tmux-stub.js";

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

function makeRealAgyFs(opts?: { omitRemoveFile?: boolean }): AgyAdapterFsOps {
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
    lstat: makeLstat(),
    readdir: (dir) => fs.readdirSync(dir),
    ...(opts?.omitRemoveFile ? {} : { removeFile: (p: string) => { fs.unlinkSync(p); } }),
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

  it("removes leftover managed-only seat-folder AGENTS.md on agy deliverStartup (cutover / rig seat continue)", async () => {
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
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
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

  it("clears managed-only seat-folder AGENTS.md when removeFile is unavailable", async () => {
    const seatCwd = path.join(tmpRoot, "repo", ".workspaces", "build-impl-no-rm");
    fs.mkdirSync(seatCwd, { recursive: true });
    const seatAgents = path.join(seatCwd, "AGENTS.md");
    fs.writeFileSync(seatAgents, managedBlock(STALE_CULTURE_ID, "# Stale"), "utf-8");

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      tmux: makeTmux(),
      fsOps: makeRealAgyFs({ omitRemoveFile: true }),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    await adapter.deliverStartup(
      [startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)],
      makeBinding(seatCwd, "build-impl-no-rm@openrig"),
    );

    expect(fs.existsSync(seatAgents)).toBe(true);
    expect(fs.readFileSync(seatAgents, "utf-8")).toBe("");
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
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });

    const binding = makeBinding(seatCwd, "build-impl3@openrig");
    await adapter.deliverStartup([startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)], binding);
    const launch = await adapter.launchHarness(binding, { name: binding.tmuxSession! });
    expect(launch.ok).toBe(true);
    expect(fs.readFileSync(seatAgents, "utf-8")).toBe(userOnly);
  });

  it("strips stale seat-folder managed blocks on agy project, launchHarness, and AgyResumeAdapter.resume", async () => {
    const adapter = new AgyRuntimeAdapter({
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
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
    const launchRes = await adapter.launchHarness(launchBinding, { name: launchBinding.tmuxSession! });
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
      { sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 10 },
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
    const sentinelBody = `# Outside user notes\n\n${managedBlock(STALE_CULTURE_ID, "# Outside sentinel")}\n`;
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

    const currentCultureFile = writeFixture("CULTURE.md", "# Current openrig culture");
    const adapter = new AgyRuntimeAdapter({
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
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
      tmux: makeTmux(),
      fsOps: makeRealAgyFs(),
      stateRoot,
      statusHookPath: "/assets/agy-status-hook.mjs",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
      isSharedCwdAgents: () => true,
    });
    const sharedBinding = makeBinding(sharedCwd, "shared-agy@openrig");
    await adapter.deliverStartup([startupGuidance(CURRENT_CULTURE_ID, currentCultureFile)], sharedBinding);
    const launchRes = await adapter.launchHarness(sharedBinding, { name: sharedBinding.tmuxSession! });
    expect(launchRes.ok).toBe(true);
    expect(fs.readFileSync(sharedAgents, "utf-8")).toBe(sharedBody);

    const resumer = new AgyResumeAdapter(
      makeTmux(),
      makeRealAgyFs(),
      { stateRoot, statusHookPath: "/assets/agy-status-hook.mjs" },
      { sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 10, isSharedCwdAgents: () => true },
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

    const makePort = (
      nodes: Array<{ runtime?: string | null; cwd?: string | null }>,
      dests: Partial<Record<"codex" | "pi", AgentsManagedBlockDestination | null>> = {},
    ): ActiveCwdGuidanceReadPort<string> => ({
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

  it("composition root wires removeFile and isSharedCwdAgents into both AgyResumeAdapter and AgyRuntimeAdapter", () => {
    const startupSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/startup.ts"), "utf-8");
    expect(startupSrc).toContain("isCwdAgentsSharedByOtherRuntime(rigRepo, cwdAgentsPath)");
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?removeFile:\s*\(p:\s*string\)\s*=>\s*fs\.unlinkSync\(p\)[\s\S]*?isSharedCwdAgents\s*\}/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\(\{[\s\S]*?removeFile:\s*\(p:\s*string\)\s*=>\s*fs\.unlinkSync\(p\)[\s\S]*?isSharedCwdAgents\s*\}\)/);
  });
});
