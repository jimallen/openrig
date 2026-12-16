// workspaces-ca02.4 (slice D of ca02): the Codex seat home and the seat launch environment decide on answers in their own words
// (a name claimed or taken, a name removed or absent, a folder made, already there or without a parent, the rig link made or already
// there), never on a platform errno. The node adapters map EEXIST and ENOENT; every other failure is thrown unchanged, so it still
// refuses the launch with the platform's own message (o5hv).
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs, mkdtempSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureCodexSeatHome, type CodexSeatHomeFs } from "../src/domain/provider/codex/codex-seat-home.js";
import { folderMakingOf, nameClaimOf, nameRemovalOf, nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SeatLaunchEnvironment, type SeatLaunchEnvironmentFiles } from "../src/domain/seat-launch-environment.js";
import { nodeSeatLaunchEnvironmentFiles, rigLinkClaimOf } from "../src/adapters/node-seat-launch-environment-files.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const DIRTY = 'approval_policy = "never"\n[shell_environment_policy.set]\nOPENRIG_SESSION_NAME = "verify-ops@jims-team"\n';
const SEAT = "a-b@r";

let tmp: string;
let openrigHome: string;
let shared: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "seat-names-domain-words-"));
  openrigHome = path.join(tmp, ".openrig");
  shared = path.join(tmp, ".codex");
  await fs.mkdir(shared, { recursive: true });
  await fs.writeFile(path.join(shared, "rig-yolo.config.toml"), "approval_policy = \"never\"\n");
});
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const launchWith = (seatFs: CodexSeatHomeFs) => ensureCodexSeatHome(mintSessionName(SEAT), {
  host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, fs: seatFs, openrigHome, sharedCodexHome: shared, log: () => {},
});

/** A seat home whose profile copy carries another seat's identity, so the next launch moves it aside. */
async function dirtySeatCopy(): Promise<string> {
  const first = await launchWith(nodeCodexSeatHomeFs);
  await fs.writeFile(path.join(first.path, "rig-yolo.config.toml"), DIRTY);
  return first.path;
}
const asidesIn = async (home: string) => (await fs.readdir(home)).filter((f) => f.includes(".refused-openrig-identity-"));

describe("making the seat home: the domain reads the folder answer, never an errno", () => {
  it("a home that is already there carries the launch on", async () => {
    const made: string[] = [];
    const home = await launchWith({ ...nodeCodexSeatHomeFs, makeFolder: async (p, mode) => { made.push(`${p}:${mode.toString(8)}`); await fs.mkdir(p, { recursive: true, mode }); return { kind: "exists" }; } });
    expect(made).toEqual([`${home.path}:700`]);
    expect(home.refusedProfiles).toEqual([]);
  });
  it("a missing parent is made, then the home is made again", async () => {
    const made: string[] = [];
    const parents: string[] = [];
    const home = await launchWith({
      ...nodeCodexSeatHomeFs,
      makeFolder: async (p, mode) => {
        made.push(p);
        if (made.length === 1) return { kind: "parent_missing", message: "no parent" };
        await fs.mkdir(p, { mode });
        return { kind: "made" };
      },
      mkdir: async (p, opts) => { parents.push(p); return fs.mkdir(p, opts); },
    });
    expect(made).toEqual([home.path, home.path]);
    expect(parents[0]).toBe(path.dirname(home.path));
  });
  it("a parent still missing after it was made refuses the launch with the platform's message", async () => {
    await expect(launchWith({ ...nodeCodexSeatHomeFs, makeFolder: () => Promise.resolve({ kind: "parent_missing", message: "ENOENT: no such file or directory, mkdir 'x'" }) }))
      .rejects.toThrow("ENOENT: no such file or directory, mkdir 'x'");
  });
  it("a non-directory at the home path refuses the launch with the platform's message (workspaces-jbbpg)", async () => {
    await expect(launchWith({ ...nodeCodexSeatHomeFs, makeFolder: () => Promise.resolve({ kind: "not_a_directory", message: "EEXIST: file already exists, mkdir 'x' (not a directory)" }) }))
      .rejects.toThrow("EEXIST: file already exists, mkdir 'x' (not a directory)");
  });
  it("a non-directory appearing after creating the missing parent also refuses the launch (workspaces-jbbpg)", async () => {
    let calls = 0;
    await expect(launchWith({
      ...nodeCodexSeatHomeFs,
      makeFolder: () => {
        calls += 1;
        return Promise.resolve(calls === 1
          ? { kind: "parent_missing", message: "no parent" }
          : { kind: "not_a_directory", message: "EEXIST: raced file (not a directory)" });
      },
    })).rejects.toThrow("EEXIST: raced file (not a directory)");
    expect(calls).toBe(2);
  });
  it("any other failure to make the home is thrown as it came", async () => {
    const failure = new Error("EACCES: permission denied, mkdir");
    await expect(launchWith({ ...nodeCodexSeatHomeFs, makeFolder: () => Promise.reject(failure) })).rejects.toBe(failure);
  });
});

describe("moving a refused profile aside: the domain reads the claim and the removal, never an errno", () => {
  it("a taken name tries the next one", async () => {
    const home = await dirtySeatCopy();
    const tried: string[] = [];
    const seatFs: CodexSeatHomeFs = {
      ...nodeCodexSeatHomeFs,
      claimHardLink: async (existing, newPath) => {
        tried.push(newPath);
        if (tried.length === 1) return { kind: "taken" };
        await fs.link(existing, newPath);
        return { kind: "claimed" };
      },
    };
    const again = await launchWith(seatFs);
    expect(again.refusedProfiles).toEqual(["rig-yolo.config.toml"]);
    expect(tried.map((t) => t.slice(-2))).toEqual(["-0", "-1"]);
    expect(await asidesIn(home)).toEqual([path.basename(tried[1]!)]);
  });
  it("a copy already gone when its name is claimed is the outcome wanted: nothing is removed, the launch carries on", async () => {
    const home = await dirtySeatCopy();
    const removed: string[] = [];
    const again = await launchWith({
      ...nodeCodexSeatHomeFs,
      claimHardLink: () => Promise.resolve({ kind: "missing" }),
      removeName: (p) => { removed.push(p); return Promise.resolve({ kind: "removed" }); },
    });
    expect(again.refusedProfiles).toEqual(["rig-yolo.config.toml"]);
    expect(removed).toEqual([]);
    expect(await asidesIn(home)).toEqual([]);
  });
  it("an original name already absent when it is removed carries the launch on", async () => {
    const home = await dirtySeatCopy();
    const again = await launchWith({ ...nodeCodexSeatHomeFs, removeName: () => Promise.resolve({ kind: "absent" }) });
    expect(again.refusedProfiles).toEqual(["rig-yolo.config.toml"]);
    expect(await asidesIn(home)).toHaveLength(1);
  });
  it("a symlinked profile copy is claimed as a new link to the same target", async () => {
    const home = await dirtySeatCopy();
    const elsewhere = path.join(tmp, "elsewhere.toml");
    await fs.writeFile(elsewhere, DIRTY);
    await fs.rm(path.join(home, "rig-yolo.config.toml"));
    await fs.symlink(elsewhere, path.join(home, "rig-yolo.config.toml"));
    const claimed: string[] = [];
    await launchWith({ ...nodeCodexSeatHomeFs, claimSymlink: async (target, p) => { claimed.push(target); await fs.symlink(target, p); return { kind: "claimed" }; } });
    expect(claimed).toEqual([elsewhere]);
  });
  it("any other failure to claim the name is thrown as it came", async () => {
    await dirtySeatCopy();
    const failure = new Error("EACCES: permission denied, link");
    await expect(launchWith({ ...nodeCodexSeatHomeFs, claimHardLink: () => Promise.reject(failure) })).rejects.toBe(failure);
  });
  it("any other failure to remove the original name is thrown as it came", async () => {
    await dirtySeatCopy();
    const failure = new Error("EPERM: operation not permitted, unlink");
    await expect(launchWith({ ...nodeCodexSeatHomeFs, removeName: () => Promise.reject(failure) })).rejects.toBe(failure);
  });
});

describe("the seat's rig link: the launch environment reads the link answer, never an errno", () => {
  function seatLaunch(files: SeatLaunchEnvironmentFiles) {
    const root = mkdtempSync(path.join(os.tmpdir(), "seat-names-rig-link-"));
    const cleanup = () => rmSync(root, { recursive: true, force: true });
    const cli = path.join(root, "cli", "rig");
    mkdirSync(path.dirname(cli));
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>({}), { PATH: "/usr/bin:/bin", OPENRIG_HOME: path.join(root, "instance") }, root, files, cli);
    return { launch, cli, cleanup };
  }
  it("a link already there is checked, not remade", () => {
    const claims: string[] = [];
    const f = seatLaunch({
      ...nodeSeatLaunchEnvironmentFiles,
      claimLink: (target, linkPath) => { claims.push(linkPath); nodeSeatLaunchEnvironmentFiles.claimLink(target, linkPath); return { kind: "exists" }; },
    });
    try {
      const [seatBin] = f.launch.pathHead();
      expect(claims).toEqual([path.join(seatBin!, "rig")]);
      expect(readlinkSync(path.join(seatBin!, "rig"))).toBe(f.cli);
    } finally { f.cleanup(); }
  });
  it("a link answered as there but not readable refuses the launch", () => {
    const f = seatLaunch({ ...nodeSeatLaunchEnvironmentFiles, claimLink: () => ({ kind: "exists" }) });
    try { expect(() => f.launch.pathHead()).toThrow(); } finally { f.cleanup(); }
  });
  it("any other failure to make the link is thrown as it came", () => {
    const failure = new Error("EACCES: permission denied, symlink");
    const f = seatLaunch({ ...nodeSeatLaunchEnvironmentFiles, claimLink: () => { throw failure; } });
    try { expect(() => f.launch.pathHead()).toThrow(failure); } finally { f.cleanup(); }
  });
});

describe("node adapter: each errno mapped once, at the edge", () => {
  const coded = (code: string) => Object.assign(new Error(`${code}: synthetic`), { code });
  // The failure is thrown inside the chain, so a non-Error reason reaches the mapping exactly as node:fs would never send it.
  const fails = (err: unknown) => () => Promise.resolve().then(() => { throw err; });
  const failsNow = (err: unknown) => () => { throw err; };

  it.each([
    ["EEXIST", { kind: "taken" }],
    ["ENOENT", { kind: "missing" }],
  ])("a claim that fails %s is %j", async (code, answer) => {
    expect(await nameClaimOf(fails(coded(code)))).toEqual(answer);
  });
  it("a claim that succeeds is claimed", async () => {
    expect(await nameClaimOf(() => Promise.resolve())).toEqual({ kind: "claimed" });
  });
  it("a removal that fails ENOENT is absent; one that succeeds is removed", async () => {
    expect(await nameRemovalOf(fails(coded("ENOENT")))).toEqual({ kind: "absent" });
    expect(await nameRemovalOf(() => Promise.resolve())).toEqual({ kind: "removed" });
  });
  it("making a folder: EEXIST checks whether the entry is a directory, ENOENT is parent_missing, success is made", async () => {
    let checked = 0;
    const isDir = (answer: boolean) => () => { checked += 1; return Promise.resolve(answer); };
    expect(await folderMakingOf(fails(coded("EEXIST")), isDir(true))).toEqual({ kind: "exists" });
    expect(await folderMakingOf(fails(coded("EEXIST")), isDir(false))).toEqual({ kind: "not_a_directory", message: "EEXIST: synthetic (not a directory)" });
    expect(checked).toBe(2);
    expect(await folderMakingOf(fails(coded("ENOENT")), isDir(true))).toEqual({ kind: "parent_missing", message: "ENOENT: synthetic" });
    expect(await folderMakingOf(() => Promise.resolve(undefined), isDir(true))).toEqual({ kind: "made" });
    expect(checked).toBe(2);
    const statFailure = coded("EACCES");
    await expect(folderMakingOf(fails(coded("EEXIST")), fails(statFailure))).rejects.toBe(statFailure);
  });
  it("the rig link: EEXIST is exists, success is made", () => {
    expect(rigLinkClaimOf(failsNow(coded("EEXIST")))).toEqual({ kind: "exists" });
    expect(rigLinkClaimOf(() => undefined)).toEqual({ kind: "made" });
  });

  // An unknown errno, an Error with no code and a thrown non-Error that only looks like one are each thrown unchanged (refused).
  const unmapped: [string, unknown][] = [
    ["an unknown errno", coded("EACCES")],
    ["an Error with no code", new Error("no code")],
    ["a non-Error carrying EEXIST", { code: "EEXIST" }],
    ["a non-Error carrying ENOENT", { code: "ENOENT" }],
  ];
  it.each(unmapped)("%s is thrown as it came from every mapping", async (_label, err) => {
    await expect(nameClaimOf(fails(err))).rejects.toBe(err);
    await expect(nameRemovalOf(fails(err))).rejects.toBe(err);
    await expect(folderMakingOf(fails(err), () => Promise.resolve(true))).rejects.toBe(err);
    expect(() => rigLinkClaimOf(failsNow(err))).toThrow();
    let thrown: unknown;
    try { rigLinkClaimOf(failsNow(err)); } catch (caught) { thrown = caught; }
    expect(thrown).toBe(err);
  });
  it("ENOENT on the rig link is not 'exists' (it is thrown, as before)", () => {
    const err = coded("ENOENT");
    expect(() => rigLinkClaimOf(failsNow(err))).toThrow(err);
  });

  it("the real filesystem: a taken name, a missing source, an absent name, an existing folder, a missing parent", async () => {
    const a = path.join(tmp, "a");
    await fs.writeFile(a, "x");
    expect(await nodeCodexSeatHomeFs.claimHardLink(a, path.join(tmp, "b"))).toEqual({ kind: "claimed" });
    expect(await nodeCodexSeatHomeFs.claimHardLink(a, path.join(tmp, "b"))).toEqual({ kind: "taken" });
    expect(await nodeCodexSeatHomeFs.claimHardLink(path.join(tmp, "gone"), path.join(tmp, "c"))).toEqual({ kind: "missing" });
    expect(await nodeCodexSeatHomeFs.claimSymlink(a, path.join(tmp, "b"))).toEqual({ kind: "taken" });
    expect(await nodeCodexSeatHomeFs.claimSymlink(a, path.join(tmp, "no-dir", "l"))).toEqual({ kind: "missing" });
    expect(await nodeCodexSeatHomeFs.removeName(path.join(tmp, "b"))).toEqual({ kind: "removed" });
    expect(await nodeCodexSeatHomeFs.removeName(path.join(tmp, "b"))).toEqual({ kind: "absent" });
    expect(await nodeCodexSeatHomeFs.makeFolder(path.join(tmp, "d"), 0o700)).toEqual({ kind: "made" });
    expect((await fs.stat(path.join(tmp, "d"))).mode & 0o777).toBe(0o700);
    expect(await nodeCodexSeatHomeFs.makeFolder(path.join(tmp, "d"), 0o700)).toEqual({ kind: "exists" });
    expect(await nodeCodexSeatHomeFs.makeFolder(path.join(tmp, "x", "y"), 0o700)).toMatchObject({ kind: "parent_missing" });
    expect(nodeSeatLaunchEnvironmentFiles.claimLink(a, path.join(tmp, "l"))).toEqual({ kind: "made" });
    expect(nodeSeatLaunchEnvironmentFiles.claimLink(a, path.join(tmp, "l"))).toEqual({ kind: "exists" });
  });
  it("the real filesystem: a parent that is not a folder is still thrown (ENOTDIR, o5hv)", async () => {
    const file = path.join(tmp, "plain");
    await fs.writeFile(file, "x");
    await expect(nodeCodexSeatHomeFs.makeFolder(path.join(file, "home"), 0o700)).rejects.toThrow(/ENOTDIR/);
  });
  it("the real filesystem: a non-directory at the folder path itself is not_a_directory; a symlink to a directory is exists (workspaces-jbbpg)", async () => {
    const regFile = path.join(tmp, "reg-file");
    await fs.writeFile(regFile, "x");
    expect(await nodeCodexSeatHomeFs.makeFolder(regFile, 0o700)).toMatchObject({ kind: "not_a_directory", message: expect.stringMatching(/not a directory/i) });

    const linkToFile = path.join(tmp, "link-to-file");
    await fs.symlink(regFile, linkToFile);
    expect(await nodeCodexSeatHomeFs.makeFolder(linkToFile, 0o700)).toMatchObject({ kind: "not_a_directory", message: expect.stringMatching(/not a directory/i) });

    const dangling = path.join(tmp, "dangling-link");
    await fs.symlink(path.join(tmp, "absent-target"), dangling);
    expect(await nodeCodexSeatHomeFs.makeFolder(dangling, 0o700)).toMatchObject({ kind: "not_a_directory", message: expect.stringMatching(/not a directory/i) });

    const loopA = path.join(tmp, "loop-a");
    const loopB = path.join(tmp, "loop-b");
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);
    expect(await nodeCodexSeatHomeFs.makeFolder(loopA, 0o700)).toMatchObject({ kind: "not_a_directory", message: expect.stringMatching(/not a directory/i) });

    const linkThroughFile = path.join(tmp, "link-through-file");
    await fs.symlink(path.join(regFile, "child"), linkThroughFile);
    expect(await nodeCodexSeatHomeFs.makeFolder(linkThroughFile, 0o700)).toMatchObject({ kind: "not_a_directory", message: expect.stringMatching(/not a directory/i) });

    const realDir = path.join(tmp, "real-dir");
    await fs.mkdir(realDir, { mode: 0o700 });
    const linkToDir = path.join(tmp, "link-to-dir");
    await fs.symlink(realDir, linkToDir);
    expect(await nodeCodexSeatHomeFs.makeFolder(linkToDir, 0o700)).toEqual({ kind: "exists" });

    const statDenied = coded("EACCES");
    const statSpy = vi.spyOn(fs, "stat").mockRejectedValueOnce(statDenied);
    try {
      await expect(nodeCodexSeatHomeFs.makeFolder(realDir, 0o700)).rejects.toBe(statDenied);
    } finally {
      statSpy.mockRestore();
    }
  });
});
