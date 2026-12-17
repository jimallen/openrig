// workspaces-1bfm: rig culture managed blocks never stack across upgrades or path-format changes.
// Pins:
//   1. All 5 runtime adapters (claude-code, codex, pi, agy, stub) across both workspace and state-root
//      targets replace stacked CULTURE.md + full-path culture blocks in place with exactly one active
//      culture block, leaving all non-culture blocks and user text byte-identical.
//   2. Domain mergeManagedBlock enforces the rule once for every caller:
//      - 2-deep and 3-deep stacked rig culture blocks (CULTURE.md, .agents-release path, shared-docs path,
//        Windows path, shipped: path, legacy RIGGED markers) collapse to 1 active block in place;
//      - active block already present beside earlier/later stale blocks updates in place and excises stale ones;
//      - non-culture blocks (CULTURE-default.md, my-culture.md, openrig-start.md) and user text stay byte-identical;
//      - literal $ sequences ($$, $&, $`, $') survive replacement unchanged;
//      - out-of-scope malformed/unclosed culture markers are never stripped;
//      - restoreMissingGuidance cleans stale rig culture blocks and stays cleanup-safe.
import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { agySeatPaths, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { PiRuntimeAdapter, type PiAdapterFsOps } from "../src/adapters/pi-runtime-adapter.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { StubRuntimeAdapter, type StubAdapterFsOps } from "../src/adapters/stub-runtime-adapter.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { nodeGeneratedFileHygieneFiles } from "../src/adapters/node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { guardedReadOpsFrom } from "../src/adapters/node-guarded-read-ops.js";
import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  isRigCultureBlockId,
  mergeManagedBlock,
  staleCultureBlockIds,
  type ManagedBlockMergeFsOps,
} from "../src/domain/managed-blocks.js";
import { appendIsCleanupSafe, restoreMissingGuidance } from "../src/domain/restore-guidance.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const BARE_CULTURE_ID = "CULTURE.md";
const STALE_RELEASE_CULTURE_ID = "/home/jima/.agents-release/current/rigs/jims-team/CULTURE.md";
const ACTIVE_SHARED_CULTURE_ID = "/home/jima/.openrig/shared-docs/rigs/openrig/CULTURE.md";

function managedBlock(id: string, body: string): string {
  return `${MANAGED_BLOCK_START(id)}\n${body}\n${MANAGED_BLOCK_END(id)}`;
}

function legacyBlock(id: string, body: string): string {
  return `<!-- BEGIN RIGGED MANAGED BLOCK: ${id} -->\n${body}\n<!-- END RIGGED MANAGED BLOCK: ${id} -->`;
}

function countRigCultureBlocks(content: string): number {
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    const m = /^[ \t]*<!-- BEGIN (?:OpenRig|RIGGED) MANAGED BLOCK: ([^\r\n>]+?) -->[ \t]*$/.exec(line);
    if (m && isRigCultureBlockId(must(m[1]))) count += 1;
  }
  return count;
}

function stackedSeatDoc(): string {
  return [
    "# Seat user header",
    managedBlock("CULTURE-default.md", "# OpenRig default culture\nKeep verbatim."),
    managedBlock(BARE_CULTURE_ID, "# Stale bare CULTURE.md body"),
    managedBlock("openrig-start.md", "# OpenRig start\nKeep byte-identical."),
    managedBlock(STALE_RELEASE_CULTURE_ID, "# Stale agents-release culture body"),
    "# Seat user footer\n",
  ].join("\n\n");
}

function expectedCleanedSeatDoc(activeId: string, activeBody: string): string {
  return [
    "# Seat user header",
    managedBlock("CULTURE-default.md", "# OpenRig default culture\nKeep verbatim."),
    managedBlock(activeId, activeBody),
    managedBlock("openrig-start.md", "# OpenRig start\nKeep byte-identical."),
    "# Seat user footer\n",
  ].join("\n\n");
}

function memoryFs(initial: Record<string, string> = {}): ManagedBlockMergeFsOps & { store: Record<string, string> } {
  const store: Record<string, string> = { ...initial };
  return {
    store,
    exists: (p) => p in store,
    readFile: (p) => {
      if (p in store) return must(store[p]);
      throw new Error(`ENOENT: ${p}`);
    },
    writeFile: (p, c) => { store[p] = c; },
    mkdirp: () => { return; },
  };
}

describe("workspaces-1bfm: rig culture managed blocks replace every stale rig culture block in place", () => {
  let tmpRoot: string;
  let fixturesDir: string;
  let cultureFixturePath: string;
  const activeBody = "# Active openrig rig culture (v2)\nSingle source of truth.";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-1bfm-"));
    fixturesDir = path.join(tmpRoot, "fixtures");
    fs.mkdirSync(fixturesDir, { recursive: true });
    cultureFixturePath = path.join(fixturesDir, "CULTURE.md");
    fs.writeFileSync(cultureFixturePath, activeBody, "utf-8");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function startupCulture(blockId = ACTIVE_SHARED_CULTURE_ID): ResolvedStartupFile {
    return {
      path: blockId,
      absolutePath: cultureFixturePath,
      ownerRoot: fixturesDir,
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["fresh_start"],
    };
  }

  function makeBinding(
    cwd: string,
    session: string | null,
    extra: Partial<NodeBinding> = {},
  ): NodeBinding {
    return {
      id: `binding-${session ?? "nosess"}`,
      nodeId: mintNodeId(`node-${session ?? "nosess"}`),
      tmuxSession: session ? mintSessionName(session) : null,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-07T11:00:00.000Z"),
      cwd,
      ...extra,
    };
  }

  it("every runtime adapter (claude-code, codex, pi, agy, stub) replaces stacked CULTURE.md + full-path culture blocks with exactly one active culture block across workspace and state-root targets, leaving other blocks and user text byte-identical", async () => {
    const expected = expectedCleanedSeatDoc(ACTIVE_SHARED_CULTURE_ID, activeBody);

    const assertCleaned = (targetFile: string, label: string): void => {
      const actual = fs.readFileSync(targetFile, "utf-8");
      expect(staleCultureBlockIds(actual, ACTIVE_SHARED_CULTURE_ID), `${label}: staleCultureBlockIds`).toEqual([]);
      expect(countRigCultureBlocks(actual), `${label}: rig culture block count`).toBe(1);
      expect(actual, `${label}: exact cleaned content`).toBe(expected);
      expect(actual, `${label}: stale bare body removed`).not.toContain("# Stale bare CULTURE.md body");
      expect(actual, `${label}: stale release body removed`).not.toContain("# Stale agents-release culture body");
    };

    // 1a. claude-code: workspace CLAUDE.md
    {
      const seatCwd = path.join(tmpRoot, "claude-default");
      fs.mkdirSync(seatCwd, { recursive: true });
      const target = path.join(seatCwd, "CLAUDE.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const claudeFs: ClaudeAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        copyFile: (s, d) => { fs.copyFileSync(s, d); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
        homedir: tmpRoot,
      };
      const adapter = new ClaudeCodeAdapter({ tmux: tmuxStub({}), fsOps: claudeFs });
      const res = await adapter.deliverStartup([startupCulture()], makeBinding(seatCwd, "exec-cos@openrig"));
      expect(res.failed).toEqual([]);
      assertCleaned(target, "claude-code CLAUDE.md");
    }

    // 1b. claude-code: workspace CLAUDE.local.md
    {
      const seatCwd = path.join(tmpRoot, "claude-local");
      fs.mkdirSync(seatCwd, { recursive: true });
      const target = path.join(seatCwd, "CLAUDE.local.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const claudeFs: ClaudeAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        copyFile: (s, d) => { fs.copyFileSync(s, d); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
        homedir: tmpRoot,
      };
      const adapter = new ClaudeCodeAdapter({ tmux: tmuxStub({}), fsOps: claudeFs });
      const res = await adapter.deliverStartup(
        [startupCulture()],
        makeBinding(seatCwd, "build-ux@openrig", { claudeManagedBlockFile: "CLAUDE.local.md" }),
      );
      expect(res.failed).toEqual([]);
      assertCleaned(target, "claude-code CLAUDE.local.md");
    }

    // 2a. codex: workspace AGENTS.md
    {
      const seatCwd = path.join(tmpRoot, "codex-workspace");
      fs.mkdirSync(seatCwd, { recursive: true });
      const target = path.join(seatCwd, "AGENTS.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const codexFs: CodexAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
        homedir: tmpRoot,
      };
      const adapter = new CodexRuntimeAdapter({ tmux: tmuxStub({}), fsOps: codexFs });
      const res = await adapter.deliverStartup([startupCulture()], makeBinding(seatCwd, "build-impl@openrig"));
      expect(res.failed).toEqual([]);
      assertCleaned(target, "codex workspace AGENTS.md");
    }

    // 2b. codex: seat state root (seat_home) AGENTS.md
    {
      const stateDir = path.join(tmpRoot, "state");
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const seatCwd = path.join(tmpRoot, "codex-seat-home-cwd");
      fs.mkdirSync(seatCwd, { recursive: true });
      const session = "verify-qa@openrig";
      const seatHome = codexSeatHomePath(stateDir, session);
      fs.mkdirSync(seatHome, { recursive: true, mode: 0o700 });
      const target = path.join(seatHome, "AGENTS.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const codexFs: CodexAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
        homedir: tmpRoot,
      };
      const adapter = new CodexRuntimeAdapter({ tmux: tmuxStub({}), fsOps: codexFs, stateDir });
      const res = await adapter.deliverStartup(
        [startupCulture()],
        makeBinding(seatCwd, session, { codexManagedBlockDestination: "seat_home" }),
      );
      expect(res.failed).toEqual([]);
      assertCleaned(target, "codex seat_home AGENTS.md");
    }

    // 3a. pi: workspace AGENTS.md
    {
      const stateRoot = path.join(tmpRoot, "state", "pi-ws");
      fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      const seatCwd = path.join(tmpRoot, "pi-workspace");
      fs.mkdirSync(seatCwd, { recursive: true });
      const target = path.join(seatCwd, "AGENTS.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const piFs: PiAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
      };
      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux: tmuxStub({}),
        fsOps: piFs,
        stateRoot,
        runnerEntryPath: "/unused/pi-runner.js",
      });
      const res = await adapter.deliverStartup([startupCulture()], makeBinding(seatCwd, "build-pi@openrig"));
      expect(res.failed).toEqual([]);
      assertCleaned(target, "pi workspace AGENTS.md");
    }

    // 3b. pi: seat state root (seat_home) AGENTS.md
    {
      const stateRoot = path.join(tmpRoot, "state", "pi-home");
      fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      const seatCwd = path.join(tmpRoot, "pi-seat-home-cwd");
      fs.mkdirSync(seatCwd, { recursive: true });
      const session = "verify-pi@openrig";
      const { agentDir } = piSeatPaths(stateRoot, session);
      fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      const target = path.join(agentDir, "AGENTS.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const piFs: PiAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
      };
      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux: tmuxStub({}),
        fsOps: piFs,
        stateRoot,
        runnerEntryPath: "/unused/pi-runner.js",
      });
      const res = await adapter.deliverStartup(
        [startupCulture()],
        makeBinding(seatCwd, session, { piManagedBlockDestination: "seat_home" }),
      );
      expect(res.failed).toEqual([]);
      assertCleaned(target, "pi seat_home AGENTS.md");
    }

    // 4a. agy: seat state root workspace/AGENTS.md
    {
      const stateRoot = path.join(tmpRoot, "state", "agy");
      fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      const seatCwd = path.join(tmpRoot, "agy-cwd");
      fs.mkdirSync(seatCwd, { recursive: true });
      const session = "build-impl3@openrig";
      const agyPaths = agySeatPaths(stateRoot, session);
      fs.mkdirSync(agyPaths.workspaceDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(agyPaths.agentsMdPath, stackedSeatDoc(), "utf-8");
      const lstat = (p: string): AgyLstatKind => {
        try {
          const st = fs.lstatSync(p);
          return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
        } catch {
          return null;
        }
      };
      const agyFs: AgyAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); },
        mkdir0700: (p) => { fs.mkdirSync(p, { mode: 0o700 }); fs.chmodSync(p, 0o700); },
        writeFileAtomic: (p, c, mode = 0o600) => { writeFileAtomicWithMode(p, c, mode); },
        removeFile: (p) => { fs.unlinkSync(p); },
        lstat,
        readdir: (d) => fs.readdirSync(d),
      };
      const agyTmux: AgyTmuxSurface = {
        sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
        hasSession: vi.fn(() => Promise.resolve(true)),
        getPaneCommand: vi.fn(() => Promise.resolve("agy")),
        capturePaneContent: vi.fn(() => Promise.resolve("? for shortcuts")),
      };
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: agyTmux,
        fsOps: agyFs,
        stateRoot,
        statusHookPath: "/unused/agy-status-hook.mjs",
        workspaceRepository: createNodeWorkspaceRepository(),
      });
      const res = await adapter.deliverStartup([startupCulture()], makeBinding(seatCwd, session));
      expect(res.failed).toEqual([]);
      assertCleaned(agyPaths.agentsMdPath, "agy stateRoot workspace/AGENTS.md");
    }

    // 4b. agy: fallback workspace cwd AGENTS.md (when tmuxSession is null — outside stateRoot)
    {
      const stateRoot = path.join(tmpRoot, "state", "agy-fallback");
      fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      const seatCwd = path.join(tmpRoot, "agy-fallback-cwd");
      fs.mkdirSync(seatCwd, { recursive: true });
      const target = path.join(seatCwd, "AGENTS.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const agyFs: AgyAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); },
        mkdir0700: (p) => { fs.mkdirSync(p, { mode: 0o700 }); fs.chmodSync(p, 0o700); },
        writeFileAtomic: (p, c, mode = 0o600) => { writeFileAtomicWithMode(p, c, mode); },
      };
      const agyTmux: AgyTmuxSurface = {
        sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
        hasSession: vi.fn(() => Promise.resolve(true)),
        getPaneCommand: vi.fn(() => Promise.resolve("agy")),
        capturePaneContent: vi.fn(() => Promise.resolve("? for shortcuts")),
      };
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: agyTmux,
        fsOps: agyFs,
        stateRoot,
        statusHookPath: "/unused/agy-status-hook.mjs",
        workspaceRepository: createNodeWorkspaceRepository(),
      });
      const res = await adapter.deliverStartup([startupCulture()], makeBinding(seatCwd, null));
      expect(res.failed).toEqual([]);
      assertCleaned(target, "agy fallback cwd AGENTS.md");
    }

    // 5. stub: workspace AGENTS.md
    {
      const seatCwd = path.join(tmpRoot, "stub-workspace");
      fs.mkdirSync(seatCwd, { recursive: true });
      const target = path.join(seatCwd, "AGENTS.md");
      fs.writeFileSync(target, stackedSeatDoc(), "utf-8");
      const stubFs: StubAdapterFsOps = {
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
        listFiles: (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []),
      };
      const adapter = new StubRuntimeAdapter({
        tmux: tmuxStub({}),
        fsOps: stubFs,
        workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
      });
      const res = await adapter.deliverStartup([startupCulture()], makeBinding(seatCwd, "stub-seat@openrig"));
      expect(res.failed).toEqual([]);
      assertCleaned(target, "stub workspace AGENTS.md");
    }
  });

  it("domain mergeManagedBlock collapses 3-deep stacked rig culture blocks (OpenRig + legacy RIGGED + active already present) and keeps non-culture blocks, user prose, literal $, and malformed markers untouched", () => {
    const file = "/ws/AGENTS.md";

    // Case 1: 3-deep stacked blocks where the active id is ALREADY the 3rd block (eztrack shape)
    const eztrack = [
      managedBlock("CULTURE-default.md", "default body"),
      managedBlock(BARE_CULTURE_ID, "stale 1"),
      managedBlock("my-culture.md", "non-rig custom block"),
      legacyBlock(STALE_RELEASE_CULTURE_ID, "stale 2 legacy"),
      managedBlock("openrig-start.md", "start body"),
      managedBlock(ACTIVE_SHARED_CULTURE_ID, "old active body"),
    ].join("\n\n") + "\n";

    const m1 = memoryFs({ [file]: eztrack });
    const dollarBody = "Active $$ and $& and $` and $' culture";
    mergeManagedBlock(m1, file, ACTIVE_SHARED_CULTURE_ID, dollarBody);
    expect(m1.store[file]).toBe(
      [
        managedBlock("CULTURE-default.md", "default body"),
        managedBlock("my-culture.md", "non-rig custom block"),
        managedBlock("openrig-start.md", "start body"),
        managedBlock(ACTIVE_SHARED_CULTURE_ID, dollarBody),
      ].join("\n\n") + "\n",
    );
    expect(countRigCultureBlocks(must(m1.store[file]))).toBe(1);
    expect(staleCultureBlockIds(must(m1.store[file]), ACTIVE_SHARED_CULTURE_ID)).toEqual([]);

    // Case 2: active block is 1st, stale blocks sit after a non-culture block at EOF
    const activeFirst = [
      managedBlock(ACTIVE_SHARED_CULTURE_ID, "v1"),
      managedBlock("openrig-start.md", "keep me"),
      managedBlock(BARE_CULTURE_ID, "stale trailing 1"),
      managedBlock("shipped:rigs/launch/kernel/culture/CULTURE.md", "stale trailing 2"),
    ].join("\n\n");
    const m2 = memoryFs({ [file]: activeFirst });
    mergeManagedBlock(m2, file, ACTIVE_SHARED_CULTURE_ID, "v2");
    expect(m2.store[file]).toBe(
      [
        managedBlock(ACTIVE_SHARED_CULTURE_ID, "v2"),
        managedBlock("openrig-start.md", "keep me"),
      ].join("\n\n") + "\n",
    );

    // Case 3: writing a NON-culture block never removes any existing culture block
    const nonCultureDoc = [
      managedBlock(BARE_CULTURE_ID, "existing bare culture"),
      managedBlock("openrig-start.md", "old start"),
    ].join("\n\n") + "\n";
    const m3 = memoryFs({ [file]: nonCultureDoc });
    mergeManagedBlock(m3, file, "openrig-start.md", "new start");
    expect(m3.store[file]).toBe(
      [
        managedBlock(BARE_CULTURE_ID, "existing bare culture"),
        managedBlock("openrig-start.md", "new start"),
      ].join("\n\n") + "\n",
    );

    // Case 4: out-of-scope malformed/unclosed culture marker is left untouched while valid stale culture block is replaced
    const malformedDoc = [
      "# User intro",
      "<!-- BEGIN OpenRig MANAGED BLOCK: /unclosed/CULTURE.md -->\nhand-edited text",
      managedBlock(BARE_CULTURE_ID, "valid stale"),
      managedBlock("CULTURE-default.md", "default"),
    ].join("\n\n") + "\n";
    const m4 = memoryFs({ [file]: malformedDoc });
    mergeManagedBlock(m4, file, ACTIVE_SHARED_CULTURE_ID, "fresh");
    expect(m4.store[file]).toContain("<!-- BEGIN OpenRig MANAGED BLOCK: /unclosed/CULTURE.md -->\nhand-edited text");
    expect(m4.store[file]).toContain(managedBlock("CULTURE-default.md", "default"));
    expect(m4.store[file]).toContain(managedBlock(ACTIVE_SHARED_CULTURE_ID, "fresh"));
    expect(m4.store[file]).not.toContain(MANAGED_BLOCK_START(BARE_CULTURE_ID));

    // Case 5: CRLF file preserves CRLF line endings and excises trailing stale culture cleanly
    const crlfDoc = [
      managedBlock("CULTURE-default.md", "default"),
      managedBlock(ACTIVE_SHARED_CULTURE_ID, "v1"),
      managedBlock(BARE_CULTURE_ID, "stale crlf"),
    ].join("\r\n\r\n").replace(/\n/g, "\r\n").replace(/\r\r\n/g, "\r\n");
    const m5 = memoryFs({ [file]: crlfDoc });
    mergeManagedBlock(m5, file, ACTIVE_SHARED_CULTURE_ID, "v2");
    expect(staleCultureBlockIds(must(m5.store[file]), ACTIVE_SHARED_CULTURE_ID)).toEqual([]);
    expect(countRigCultureBlocks(must(m5.store[file]))).toBe(1);
    expect(m5.store[file]).not.toContain("stale crlf");
    expect(must(m5.store[file]).endsWith(`${MANAGED_BLOCK_END(ACTIVE_SHARED_CULTURE_ID)}\r\n`)).toBe(true);
    expect(must(m5.store[file]).endsWith("\r\n\r\n")).toBe(false);

    // Case 6: explicit replaceBlockIds (using-openrig.md -> openrig-start.md) still replaces in place without touching culture
    const startDoc = [
      managedBlock("using-openrig.md", "old start"),
      managedBlock(BARE_CULTURE_ID, "keep culture"),
    ].join("\n\n") + "\n";
    const m6 = memoryFs({ [file]: startDoc });
    mergeManagedBlock(m6, file, "openrig-start.md", "new start", { replaceBlockIds: ["using-openrig.md"] });
    expect(m6.store[file]).toBe(
      [
        managedBlock("openrig-start.md", "new start"),
        managedBlock(BARE_CULTURE_ID, "keep culture"),
      ].join("\n\n") + "\n",
    );
  });

  it("restoreMissingGuidance replaces stale rig culture blocks and stays cleanup-safe", () => {
    const targetPath = path.join(tmpRoot, "restore-seat", "CLAUDE.md");
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const initial = stackedSeatDoc();
    fs.writeFileSync(targetPath, initial, "utf-8");

    expect(
      appendIsCleanupSafe(initial, [{ blockId: ACTIVE_SHARED_CULTURE_ID, content: activeBody }]),
    ).toBe(true);

    const diskFs: ManagedBlockMergeFsOps = {
      exists: (p) => fs.existsSync(p),
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
      mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
    };
    const repair = restoreMissingGuidance(
      {
        targetPath,
        items: [{ blockId: ACTIVE_SHARED_CULTURE_ID, sourcePath: cultureFixturePath }],
      },
      diskFs,
      guardedReadOpsFrom(fs),
      UNAVAILABLE_WORKSPACE_REPOSITORY,
      nodeGeneratedFileHygieneFiles,
      nodeMonotonicClock,
    );
    expect(repair.gaps).toEqual([]);
    expect(repair.restored).toEqual([ACTIVE_SHARED_CULTURE_ID]);
    const after = fs.readFileSync(targetPath, "utf-8");
    expect(staleCultureBlockIds(after, ACTIVE_SHARED_CULTURE_ID)).toEqual([]);
    expect(countRigCultureBlocks(after)).toBe(1);
    expect(after).toBe(expectedCleanedSeatDoc(ACTIVE_SHARED_CULTURE_ID, activeBody));
  });
});
