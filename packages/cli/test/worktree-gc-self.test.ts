// workspaces-re00: `rig worktree gc --merged --older-than <age> --self` — lets a live seat sweep
// its OWN clean, merged, unused worktrees while keeping every other safety check and preventing
// one seat from ever removing another live seat's tree.
//
// Threat line (workspaces-re00):
//   in scope: a live seat losing a tree it still uses or that holds unmerged or uncommitted work,
//             and one seat removing another live seat tree;
//   out of scope: a same-uid adversary and trees outside .rig-worktrees (already refused).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { restoreGitFixtureEnv } from "./helpers/restore-git-fixture-env.js";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { must } from "./helpers/must.js";
import { createDaemon } from "../../daemon/src/startup.js";
import { logicalId } from "../../daemon/src/domain/logical-id.js";
import { sessionName } from "../../daemon/src/domain/session-name.js";
import { forceSessionStatus } from "../../daemon/test/helpers/force-session-status.js";
import { createProgram } from "../src/index.js";
import type { GcRunReport } from "../src/worktree-gc.js";
import type { CwdProbeResult } from "../src/worktree-sweep.js";
import type { WorktreeSeatInventory } from "../src/worktree-seat-inventory.js";

// workspaces-6jlyp: gc reads the host process table once per tree it judges, and under merge-gate load that scan took the
// guard test below past its time budget. One CLI run here reads the real table once and every tree in that run sees the same
// snapshot; runCli starts each run with no snapshot, so the next run reads it afresh (the in-use guard still sees a real child).
// workspaces-hsx5w: a process of the host that hides its directory (a Codex started by hand) rightly keeps every tree, so it is left out here;
// worktree-unplaced-process.test.ts covers it with a survey of its own.
const cwdProbeRun = vi.hoisted(() => ({ current: null as Promise<CwdProbeResult> | null }));
vi.mock("../src/worktree-sweep.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/worktree-sweep.js")>();
  return { ...real, defaultCwdProbe: () => (cwdProbeRun.current ??= real.defaultCwdProbe().then(({ cwds, unreadable, processes }) => ({ cwds, unreadable, processes }))) };
});

const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries({
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => { restoreGitFixtureEnv(savedEnv); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: hermeticGitEnv(),
  }).trim();
}

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const TEN_DAYS_MS = 10 * 86_400_000;

interface Fixture {
  root: string;
  repo: string;
  add: (name: string, opts?: { detach?: boolean; marker?: string | null }) => string;
  commit: (tree: string, file: string) => string;
  mergeToMain: (branch: string) => void;
  age: (tree: string) => void;
  markerPath: (tree: string) => string;
}

function makeFixture(): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "re00-gc-")));
  roots.push(root);
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "-b", "main", repo);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".rig-worktrees/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "seed");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  fs.mkdirSync(path.join(repo, ".rig-worktrees"));
  const markerPath = (tree: string) => path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
  return {
    root,
    repo,
    markerPath,
    add: (name, opts = {}) => {
      const at = path.join(repo, ".rig-worktrees", name);
      if (opts.detach) git(repo, "worktree", "add", "--detach", at);
      else git(repo, "worktree", "add", "-b", name, at);
      const mp = markerPath(at);
      if (opts.marker !== null) {
        const body = opts.marker ?? "session=self-seat@rig\nnode=01J00000000000000000000002\n";
        fs.writeFileSync(mp, body.includes("created=") ? body : `${body}created=2026-12-01T00:00:00Z\n`);
      }
      return at;
    },
    commit: (tree, file) => {
      fs.writeFileSync(path.join(tree, file), `${file}\n`);
      git(tree, "add", file);
      git(tree, "commit", "-m", file);
      return git(tree, "rev-parse", "HEAD");
    },
    mergeToMain: (branch) => {
      git(repo, "merge", "--ff-only", branch);
      git(repo, "push", "origin", "main");
    },
    age: (tree) => {
      const past = new Date(Date.now() - TEN_DAYS_MS);
      const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
      for (const rel of ["HEAD", "index", "logs/HEAD"]) {
        const p = path.join(dir, rel);
        if (fs.existsSync(p)) fs.utimesSync(p, past, past);
      }
    },
  };
}

interface CliRun { exitCode: number; stdout: string; stderr: string; report: GcRunReport | null }

// workspaces-6jlyp: vitest does not stop a test that timed out; its pending runCli kept going and, when it finished, put back the
// console.log it had saved while a later test's run was capturing, so that run's JSON went to the real console and its report was
// null. Runs are serialized: each starts only after the previous one has restored the console.
let previousRun: Promise<unknown> = Promise.resolve();
function runCli(args: string[], inventory?: WorktreeSeatInventory): Promise<CliRun> {
  const run = previousRun.then(() => runCliAlone(args, inventory));
  previousRun = run.catch(() => undefined);
  return run;
}

async function runCliAlone(args: string[], inventory?: WorktreeSeatInventory): Promise<CliRun> {
  cwdProbeRun.current = null;
  const program = createProgram(inventory ? { worktreeSeatInventory: inventory } : undefined);
  program.exitOverride();
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const prevExit = process.exitCode;
  console.log = (...v: unknown[]) => void stdoutLines.push(v.join(" "));
  console.error = (...v: unknown[]) => void stderrLines.push(v.join(" "));
  process.exitCode = undefined;
  const readExitCode = () => process.exitCode;
  let exitCode: number;
  try {
    await program.parseAsync(["node", "rig", "worktree", "gc", ...args]);
    exitCode = Number(readExitCode() ?? 0);
  } catch (err) {
    exitCode = ((err as { exitCode?: number }).exitCode ?? process.exitCode ?? 1);
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
  }
  const stdout = stdoutLines.join("\n");
  const stderr = stderrLines.join("\n");
  let report: GcRunReport | null = null;
  if (args.includes("--json") && stdout.trim().startsWith("{")) {
    report = JSON.parse(stdout) as GcRunReport;
  }
  return { exitCode, stdout, stderr, report };
}

const verdictOf = (report: GcRunReport | null, treePath: string) =>
  report?.repos[0]?.worktrees.find((w) => w.path === treePath);

const codes = (v: { reasons: { code: string }[] } | undefined) => (v ? v.reasons.map((r) => r.code) : []);

describe("workspaces-re00: rig worktree gc --self (live seat sweeps its own merged trees)", () => {
  const NODE_LIVE_2 = "01J00000000000000000000002";
  const NODE_LIVE_1 = "01J00000000000000000000001";
  const NODE_DEPARTED_OLD = "01J00000000000000000000009";
  const NODE_LIVE_OTHER = "01J00000000000000000000003";

  it("sweeps the calling live seat's own clean merged >24h tree (including prior-tenure node) while keeping another live seat's tree untouched", async () => {
    const f = makeFixture();
    const ownCurrent = f.add("own-current", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const ownOlderTenure = f.add("own-older", { marker: `session=build-impl2@openrig\nnode=${NODE_DEPARTED_OLD}\n` });
    const otherSeat = f.add("other-seat", { marker: `session=build-impl@openrig\nnode=${NODE_LIVE_1}\n` });
    const unmarked = f.add("unmarked", { marker: null });
    for (const t of [ownCurrent, ownOlderTenure, otherSeat, unmarked]) f.age(t);

    vi.stubEnv("OPENRIG_SESSION_NAME", "build-impl2@openrig");
    vi.stubEnv("OPENRIG_NODE_ID", NODE_LIVE_2);
    const inventory: WorktreeSeatInventory = {
      read: () => Promise.resolve({
        ok: true,
        value: {
          sessions: ["build-impl@openrig", "build-impl2@openrig"],
          nodeIds: [NODE_LIVE_1, NODE_LIVE_2],
          caller: { verified: true, session: "build-impl2@openrig", nodeId: NODE_LIVE_2 },
        },
      }),
    };

    // Dry run: own trees would-remove; other seat & unmarked are out of scope (never touched).
    const dry = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--dry-run", "--json"], inventory);
    expect(dry.exitCode).toBe(0);
    expect(verdictOf(dry.report, ownCurrent)?.outcome).toBe("would-remove");
    expect(verdictOf(dry.report, ownOlderTenure)?.outcome).toBe("would-remove");
    expect(verdictOf(dry.report, otherSeat)).toBeUndefined();
    expect(verdictOf(dry.report, unmarked)).toBeUndefined();
    expect(fs.existsSync(ownCurrent)).toBe(true);

    // Apply: removes ONLY own clean merged trees; other seat & unmarked survive untouched; branches survive.
    const applied = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"], inventory);
    expect(applied.exitCode).toBe(0);
    expect(verdictOf(applied.report, ownCurrent)?.outcome).toBe("removed");
    expect(verdictOf(applied.report, ownOlderTenure)?.outcome).toBe("removed");
    expect(fs.existsSync(ownCurrent)).toBe(false);
    expect(fs.existsSync(ownOlderTenure)).toBe(false);
    expect(fs.existsSync(otherSeat)).toBe(true);
    expect(fs.existsSync(unmarked)).toBe(true);
    // Branches are never deleted.
    expect(git(f.repo, "branch", "--list", "own-current")).toContain("own-current");
  });

  it("keeps every other safety guard under --self: in-use, dirty, unmerged, too-recent, locked, unreachable detached HEAD, and split-marker naming another live seat", async () => {
    const f = makeFixture();
    const inUse = f.add("self-in-use", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const dirty = f.add("self-dirty", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const unmerged = f.add("self-unmerged", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const recent = f.add("self-recent", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const locked = f.add("self-locked", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const detached = f.add("self-detached", { detach: true, marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    const splitMarker = f.add("self-split", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_OTHER}\n` });

    // Make each tree fail its specific guard.
    fs.writeFileSync(path.join(dirty, "wip.txt"), "uncommitted\n");
    f.commit(unmerged, "unmerged.txt");
    git(f.repo, "worktree", "lock", locked);
    f.commit(detached, "orphan-detached.txt"); // detached HEAD unreachable after removal
    for (const t of [inUse, dirty, unmerged, locked, detached, splitMarker]) f.age(t);
    // Spawn a real child whose cwd is inside `inUse` so the real OS cwd probe detects it.
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd: inUse, stdio: "ignore" });
    children.push(sleeper);
    // The child's cwd is set before it execs, so once it has spawned the probe can see it.
    await once(sleeper, "spawn");

    vi.stubEnv("OPENRIG_SESSION_NAME", "build-impl2@openrig");
    vi.stubEnv("OPENRIG_NODE_ID", NODE_LIVE_2);
    const inventory: WorktreeSeatInventory = {
      read: () => Promise.resolve({
        ok: true,
        value: {
          sessions: ["build-impl2@openrig", "build-impl@openrig"],
          nodeIds: [NODE_LIVE_2, NODE_LIVE_OTHER],
          caller: { verified: true, session: "build-impl2@openrig", nodeId: NODE_LIVE_2 },
        },
      }),
    };

    const res = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"], inventory);
    expect(res.exitCode).toBe(0);
    expect(codes(verdictOf(res.report, inUse))).toContain("in-use");
    expect(codes(verdictOf(res.report, dirty))).toContain("uncommitted-changes");
    expect(codes(verdictOf(res.report, unmerged))).toContain("not-merged");
    expect(codes(verdictOf(res.report, recent))).toContain("too-recent");
    expect(codes(verdictOf(res.report, locked))).toContain("locked");
    expect(codes(verdictOf(res.report, detached))).toContain("unreachable-after-removal");
    expect(codes(verdictOf(res.report, splitMarker))).toContain("owner-present");

    for (const t of [inUse, dirty, unmerged, recent, locked, detached, splitMarker]) {
      expect(fs.existsSync(t), `must keep ${path.basename(t)}`).toBe(true);
    }
  });

  it("refuses --self with exit 2 when seat env is absent, or when combined with --owner or --owner-gone", async () => {
    const f = makeFixture();
    const t = f.add("refuse-check", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    f.age(t);
    const inventory: WorktreeSeatInventory = {
      read: () => Promise.resolve({ ok: true, value: { sessions: ["build-impl2@openrig"], nodeIds: [NODE_LIVE_2] } }),
    };

    // 1. No seat env -> exit 2
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("OPENRIG_NODE_ID", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    vi.stubEnv("RIGGED_NODE_ID", "");
    const noEnv = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self"], inventory);
    expect(noEnv.exitCode).toBe(2);
    expect(fs.existsSync(t)).toBe(true);

    // 2. --self + --owner-gone -> exit 2
    vi.stubEnv("OPENRIG_SESSION_NAME", "build-impl2@openrig");
    const withGone = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--owner-gone"], inventory);
    expect(withGone.exitCode).toBe(2);
    expect(fs.existsSync(t)).toBe(true);

    // 3. --self + --owner -> exit 2
    const withOwner = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--owner", "build-impl@openrig"], inventory);
    expect(withOwner.exitCode).toBe(2);
    expect(fs.existsSync(t)).toBe(true);
  });

  it("against a real private daemon with seat credentials: allows verified self, refuses spoofed OPENRIG_SESSION_NAME and invalid credentials", async () => {
    const f = makeFixture();
    const home = path.join(f.root, "openrig-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    let server: ServerType | undefined;
    try {
      const rig = daemon.deps.rigRepo.createRig("re00-rig");
      const nodeA = daemon.deps.rigRepo.addNode(rig.id, logicalId("build.a"), { cwd: f.repo });
      const nodeB = daemon.deps.rigRepo.addNode(rig.id, logicalId("build.b"), { cwd: f.repo });
      const sessA = daemon.deps.sessionRegistry.registerSession(nodeA.id, sessionName("build-a@re00-rig"), "initial", "gen-re00-a");
      const sessB = daemon.deps.sessionRegistry.registerSession(nodeB.id, sessionName("build-b@re00-rig"), "initial", "gen-re00-b");
      forceSessionStatus(daemon.deps.sessionRegistry, sessA.id, "running");
      forceSessionStatus(daemon.deps.sessionRegistry, sessB.id, "running");
      const credA = must(
        must(daemon.deps.seatCredentials, "daemon.deps.seatCredentials").mintForCurrent(nodeA.id),
        "minted credential for nodeA",
      ).credential.reveal();

      const treeA = f.add("tree-a", { marker: `session=build-a@re00-rig\nnode=${nodeA.id}\n` });
      const treeB = f.add("tree-b", { marker: `session=build-b@re00-rig\nnode=${nodeB.id}\n` });
      f.age(treeA);
      f.age(treeB);

      const port = await new Promise<number>((resolve) => {
        server = serve({ fetch: daemon.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => { resolve(info.port); });
      });
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }), { mode: 0o600 });

      // 0. F1 regression: NO OPENRIG_SEAT_CREDENTIAL + seat B's env identity -> MUST FAIL CLOSED (treeB kept)!
      vi.stubEnv("OPENRIG_SESSION_NAME", "build-b@re00-rig");
      vi.stubEnv("OPENRIG_NODE_ID", nodeB.id);
      vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", "");
      const absentCred = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"]);
      expect(verdictOf(absentCred.report, treeB)?.outcome).toBe("kept");
      expect(codes(verdictOf(absentCred.report, treeB))).toContain("owner-unreadable");
      expect(fs.existsSync(treeB)).toBe(true);

      // 1. Spoof attempt: seat A's credential with OPENRIG_SESSION_NAME=build-b@re00-rig -> MUST FAIL CLOSED!
      vi.stubEnv("OPENRIG_SESSION_NAME", "build-b@re00-rig");
      vi.stubEnv("OPENRIG_NODE_ID", nodeB.id);
      vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", credA);
      const spoofed = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"]);
      expect(verdictOf(spoofed.report, treeB)?.outcome).toBe("kept");
      expect(codes(verdictOf(spoofed.report, treeB))).toContain("owner-unreadable");
      expect(fs.existsSync(treeB)).toBe(true);

      // 2. Invalid credential -> MUST FAIL CLOSED!
      vi.stubEnv("OPENRIG_SESSION_NAME", "build-a@re00-rig");
      vi.stubEnv("OPENRIG_NODE_ID", nodeA.id);
      vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", "invalid-seat-token-xyz");
      const badCred = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"]);
      expect(verdictOf(badCred.report, treeA)?.outcome).toBe("kept");
      expect(codes(verdictOf(badCred.report, treeA))).toContain("owner-unreadable");
      expect(fs.existsSync(treeA)).toBe(true);

      // 3. Legitimate seat A with valid credential -> removes treeA, leaves treeB untouched!
      vi.stubEnv("OPENRIG_SESSION_NAME", "build-a@re00-rig");
      vi.stubEnv("OPENRIG_NODE_ID", nodeA.id);
      vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", credA);
      const ok = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"]);
      expect(ok.exitCode).toBe(0);
      expect(verdictOf(ok.report, treeA)?.outcome).toBe("removed");
      expect(verdictOf(ok.report, treeB)).toBeUndefined();
      expect(fs.existsSync(treeA)).toBe(false);
      expect(fs.existsSync(treeB)).toBe(true);
    } finally {
      const activeServer = server;
      if (activeServer) await new Promise<void>((resolve, reject) => activeServer.close((err) => { if (err) reject(err); else resolve(); }));
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.deps.seatActivityService?.stop();
      daemon.db.close();
    }
  }, 60_000);

  it("TOCTOU and daemon-down fail closed under --self: marker swapped to another live seat mid-run or unavailable inventory keeps the tree", async () => {
    const f = makeFixture();
    const swapped = f.add("swapped-mid-run", { marker: `session=build-impl2@openrig\nnode=${NODE_LIVE_2}\n` });
    f.age(swapped);
    vi.stubEnv("OPENRIG_SESSION_NAME", "build-impl2@openrig");
    vi.stubEnv("OPENRIG_NODE_ID", NODE_LIVE_2);

    // 1. Inventory unavailable -> kept with owner-unreadable.
    const downInventory: WorktreeSeatInventory = {
      read: () => Promise.resolve({ ok: false, error: "daemon unavailable" }),
    };
    const downRes = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"], downInventory);
    expect(verdictOf(downRes.report, swapped)?.outcome).toBe("kept");
    expect(codes(verdictOf(downRes.report, swapped))).toContain("owner-unreadable");
    expect(fs.existsSync(swapped)).toBe(true);

    // 2. TOCTOU: marker changes to another live seat between first check and recheck -> kept with changed-since-check + owner-present.
    let reads = 0;
    const raceInventory: WorktreeSeatInventory = {
      read: () => {
        reads += 1;
        if (reads === 1) {
          fs.writeFileSync(f.markerPath(swapped), `session=build-impl@openrig\nnode=${NODE_LIVE_1}\ncreated=2026-12-01T00:00:00Z\n`);
        }
        return Promise.resolve({
          ok: true,
          value: {
            sessions: ["build-impl@openrig", "build-impl2@openrig"],
            nodeIds: [NODE_LIVE_1, NODE_LIVE_2],
            caller: { verified: true, session: "build-impl2@openrig", nodeId: NODE_LIVE_2 },
          },
        });
      },
    };
    const raceRes = await runCli(["--repo", f.repo, "--merged", "--older-than", "24h", "--self", "--json"], raceInventory);
    expect(reads).toBe(2);
    expect(verdictOf(raceRes.report, swapped)?.outcome).toBe("kept");
    expect(codes(verdictOf(raceRes.report, swapped))).toEqual(["changed-since-check", "owner-present"]);
    expect(fs.existsSync(swapped)).toBe(true);
  });
});
