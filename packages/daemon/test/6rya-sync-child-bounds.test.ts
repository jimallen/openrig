// workspaces-6rya: Behavioral tests proving every synchronous child-process adapter terminates
// hung children within its bound (even SIGTERM-ignoring children via SIGKILL) and fails closed
// with the domain's named SyncChildTimeoutError instead of blocking the event loop or silently
// collapsing a timeout into a negative domain answer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeCatalogGitReads } from "../src/adapters/skill-catalog-git-reads.js";
import { createOsLeaseProcessProbe, SeatLeaseStore } from "../src/adapters/seat-lease-store.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { nodeKindFollowingLinks, nodeKindOfEntry } from "../src/adapters/node-cwd-fs.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { fireCompaction } from "../src/adapters/stub-compaction.js";
import { fireRestore } from "../src/adapters/stub-restore.js";
import { prepareProjectRigWorkspaces, recreateProjectRigWorkspace, type ProjectRigFiles } from "../src/domain/project-rig.js";
import { judgeLeases, readLeasesOnce } from "../src/domain/relaunch-checks.js";
import { ChildProcessTimeoutError } from "../src/domain/child-process-timeout-error.js";
import { SyncChildTimeoutError } from "../src/domain/sync-child-timeout-error.js";
import { TmuxOptionDefaultsApplier } from "../src/domain/tmux-option-defaults.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { WorkspaceRepository } from "../src/domain/workspace-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";

const SHORT_BOUND_MS = 150;
const MAX_WALL_MS = 4_000;

let scratch: string;

function writeHangingExecutable(dir: string, name: string): string {
  const file = path.join(dir, name);
  // Ignore SIGTERM so only a real SIGKILL bound stops it promptly (proving killSignal: "SIGKILL").
  fs.writeFileSync(file, `#!/bin/sh\ntrap "" TERM\nexec sleep 30\n`, { mode: 0o755 });
  return file;
}

function writeHangingNodeScript(dir: string, name: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    `process.on("SIGTERM", () => {});\nsetTimeout(() => {}, 30000);\n`,
    "utf8",
  );
  return file;
}

function expectBoundedTimeout(fn: () => unknown, commandFragment: string): void {
  const started = Date.now();
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  const elapsed = Date.now() - started;
  expect(elapsed, `must terminate well under sleep(30s), elapsed=${elapsed}ms`).toBeLessThan(MAX_WALL_MS);
  expect(caught).toBeInstanceOf(SyncChildTimeoutError);
  if (caught instanceof SyncChildTimeoutError) {
    expect(caught.code).toBe("SYNC_CHILD_TIMEOUT");
    expect(caught.timeoutMs).toBe(SHORT_BOUND_MS);
    expect(caught.command).toContain(commandFragment);
  }
}

/** As expectBoundedTimeout, for a child run off the event loop: it rejects within the bound with ChildProcessTimeoutError. */
async function expectBoundedAsyncTimeout(fn: () => Promise<unknown>, commandFragment: string): Promise<void> {
  const started = Date.now();
  const caught = await fn().then(() => undefined, (err: unknown) => err);
  const elapsed = Date.now() - started;
  expect(elapsed, `must terminate well under sleep(30s), elapsed=${elapsed}ms`).toBeLessThan(MAX_WALL_MS);
  expect(caught).toBeInstanceOf(ChildProcessTimeoutError);
  if (caught instanceof ChildProcessTimeoutError) {
    expect(caught.code).toBe("CHILD_PROCESS_TIMEOUT");
    expect(caught.timeoutMs).toBe(SHORT_BOUND_MS);
    expect(caught.command).toContain(commandFragment);
  }
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "6rya-sync-bound-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("workspaces-6rya: bounded sync child processes fail closed with SyncChildTimeoutError", () => {
  it("skill-catalog-git-reads: all 7 git methods bound a hung git child and throw SyncChildTimeoutError", () => {
    const binDir = path.join(scratch, "bin");
    fs.mkdirSync(binDir);
    writeHangingExecutable(binDir, "git");
    vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);

    const reads = createNodeCatalogGitReads(SHORT_BOUND_MS);
    expectBoundedTimeout(() => reads.gitDirectories(scratch), "git");
    expectBoundedTimeout(() => reads.repositoryRoot(scratch), "git");
    expectBoundedTimeout(() => reads.statusPorcelain(scratch, "."), "git");
    expectBoundedTimeout(() => reads.headRevision(scratch), "git");
    expectBoundedTimeout(() => reads.committedText(scratch, "HEAD", "a.txt"), "git");
    expectBoundedTimeout(() => reads.isIgnored(scratch, path.join(scratch, "a.txt")), "git");
    expectBoundedTimeout(() => reads.isTracked(scratch, "a.txt"), "git");
  });

  it("seat-lease-store: osLeaseProcessProbe.startedAt bounds a hung ps child off the loop and rejects with ChildProcessTimeoutError; judgeLeases fails closed as unknown (workspaces-ckoha)", async () => {
    const binDir = path.join(scratch, "bin");
    fs.mkdirSync(binDir);
    writeHangingExecutable(binDir, "ps");
    vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);

    const probe = createOsLeaseProcessProbe(SHORT_BOUND_MS);
    await expectBoundedAsyncTimeout(() => probe.startedAt(process.pid), "ps");

    // Through SeatLeaseStore + judgeLeases: an existing lease whose ps probe times out fails closed as unknown.
    const leaseRoot = path.join(scratch, "leases");
    const seatDir = path.join(leaseRoot, encodeURIComponent("dev@rig"));
    fs.mkdirSync(seatDir, { recursive: true });
    fs.writeFileSync(
      path.join(seatDir, "hold.json"),
      JSON.stringify({ holder: "hold", pid: process.pid, registeredAt: "2026-12-08T00:00:00.000Z", holderStartedAt: "Mon Dec 8 00:00:00 2026" }),
    );
    const store = new SeatLeaseStore(leaseRoot, probe);
    await expectBoundedAsyncTimeout(() => store.leases("dev@rig"), "ps");
    expect(judgeLeases(await readLeasesOnce(() => store.leases("dev@rig")), [])).toMatchObject({ verdict: "unknown" });
  });

  it("node-workspace-repository: omitting boundMs still bounds git and reviewGit, throwing SyncChildTimeoutError", () => {
    const binDir = path.join(scratch, "bin");
    fs.mkdirSync(binDir);
    writeHangingExecutable(binDir, "git");
    vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);

    const repo = createNodeWorkspaceRepository({
      defaultSyncBoundMs: SHORT_BOUND_MS,
      reviewBoundMs: SHORT_BOUND_MS,
    });
    expectBoundedTimeout(() => repo.topLevel(scratch), "git");
    expectBoundedTimeout(() => repo.metadataPaths(scratch), "git");
    expectBoundedTimeout(() => repo.ignoresCase(scratch), "git");
    expectBoundedTimeout(() => repo.workTreeFiles(scratch, ["a.txt"], false), "git");
    expectBoundedTimeout(() => repo.ignoredAmong(scratch, [path.join(scratch, "a.txt")]), "git");
    expectBoundedTimeout(() => repo.worktreePaths(scratch), "git");
    expectBoundedTimeout(() => repo.tipShort(scratch), "git");
    expectBoundedTimeout(() => repo.findMergeCommit(scratch, "SLICE.1"), "git");
    expectBoundedTimeout(() => repo.isOnTip(scratch, "deadbeef"), "git");
    expectBoundedTimeout(() => repo.commitsBehindTip(scratch, "deadbeef"), "git");
  });

  it("node-cli-probe: toolPresent bounds a hung shell probe and throws SyncChildTimeoutError; TmuxOptionDefaultsApplier surfaces it as a warning", async () => {
    const binDir = path.join(scratch, "bin");
    fs.mkdirSync(binDir);
    const hangingShell = writeHangingExecutable(binDir, "hang-sh");

    const probe = createNodeCliProbe({
      toolPresentTimeoutMs: SHORT_BOUND_MS,
      shell: hangingShell,
    });
    expectBoundedTimeout(() => probe.toolPresent("wl-copy"), "command -v wl-copy");

    const okResult: TmuxResult = { ok: true };
    const adapter = stubOf<TmuxAdapter>({
      setSessionOption: vi.fn(() => Promise.resolve(okResult)),
      setServerOption: vi.fn(() => Promise.resolve(okResult)),
    });
    const applier = new TmuxOptionDefaultsApplier({
      host: fixedHostEnvironment(),
      tmuxAdapter: adapter,
      platform: "linux",
      hasCommand: (bin) => probe.toolPresent(bin),
    });
    const warnings = await applier.applyToFreshSession(mintSessionName("dev@rig"));
    expect(warnings.some((w) => w.includes('tmux "copy-command" probe failed') && w.includes("timed out"))).toBe(true);
  });

  it("stub-compaction and stub-restore: bound hung hook/bridge scripts and throw SyncChildTimeoutError", () => {
    const home = path.join(scratch, ".openrig");
    const hook = writeHangingNodeScript(scratch, "hang-precompact.mjs");
    const bridge = writeHangingNodeScript(scratch, "hang-restore.cjs");

    expectBoundedTimeout(
      () =>
        fireCompaction({
          hookScriptPath: hook,
          sessionName: "dev@rig",
          openrigHome: home,
          cwd: scratch,
          timeoutMs: SHORT_BOUND_MS,
        }),
      "precompact-hook",
    );

    expectBoundedTimeout(
      () =>
        fireRestore({
          bridgeScriptPath: bridge,
          sessionName: "dev@rig",
          transcriptPath: path.join(scratch, "t.jsonl"),
          openrigHome: home,
          cwd: scratch,
          timeoutMs: SHORT_BOUND_MS,
        }),
      "restore-bridge",
    );
  });

  it("project-rig (F1 regression): prepareProjectRigWorkspaces rethrows SyncChildTimeoutError from metadataPaths and recreateProjectRigWorkspace returns false", () => {
    const binDir = path.join(scratch, "bin");
    fs.mkdirSync(binDir);
    writeHangingExecutable(binDir, "git");
    vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);

    const projectRoot = path.join(scratch, "demo-proj");
    const seatWorkspace = path.join(projectRoot, ".workspaces", "build-impl");
    fs.mkdirSync(projectRoot, { recursive: true });

    const realRepo = createNodeWorkspaceRepository({ defaultSyncBoundMs: SHORT_BOUND_MS });
    // topLevel succeeds (identifies this as a git worktree), then metadataPaths hits the hanging git child.
    const repo: WorkspaceRepository = {
      ...realRepo,
      topLevel: () => ({ kind: "root", path: projectRoot }),
    };
    const files: ProjectRigFiles = {
      mkdirRecursive: (dir) => fs.mkdirSync(dir, { recursive: true }),
      realpath: (p) => fs.realpathSync(p),
      readText: (p) => fs.readFileSync(p, "utf8"),
      appendText: (p, text) => fs.appendFileSync(p, text, "utf8"),
      kindFollowingLinks: nodeKindFollowingLinks,
      kindOfEntry: nodeKindOfEntry,
    };

    expectBoundedTimeout(
      () => prepareProjectRigWorkspaces(repo, projectRoot, [seatWorkspace], files),
      "git",
    );

    // Clean the created seat workspace so recreateProjectRigWorkspace treats it as recreatable,
    // then confirm a metadataPaths timeout causes recreateProjectRigWorkspace to return false (not true).
    fs.rmSync(seatWorkspace, { recursive: true, force: true });
    const started = Date.now();
    const recreated = recreateProjectRigWorkspace(repo, "demo-proj", mintLogicalId("build.impl"), seatWorkspace, files);
    expect(Date.now() - started).toBeLessThan(MAX_WALL_MS);
    expect(recreated).toBe(false);
  });
});
