// workspaces-42t: rig destroy removes its targets recursively, and they come from configuration (OPENRIG_HOME, the database and
// transcripts settings). A target that is the filesystem root, the home directory or an ancestor of it is refused before anything is
// touched: no daemon stop, no seat kill, no remove and no move. The deletes here are fakes that record their calls; nothing real is
// removed, and the "home" is a directory this test made.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executeDestroy, unsafeDestroyTarget, type DestroyDeps, type DestroyPlan } from "../src/destroy-helpers.js";
import { must } from "./helpers/must.js";

let scratch: string;
let home: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "destroy-refusal-"));
  home = join(scratch, "home", "me");
  mkdirSync(home, { recursive: true });
});
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

function deps(overrides: Partial<DestroyDeps> = {}): DestroyDeps {
  return {
    stopDaemon: vi.fn(async () => { /* noop */ }),
    inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
    findListeningPid: vi.fn(() => null),
    killProcess: vi.fn(),
    exists: vi.fn(() => true),
    renamePath: vi.fn(),
    removePath: vi.fn(),
    mkdirp: vi.fn(),
    listManagedTmuxSessions: vi.fn(() => []),
    listManagedHcSeats: vi.fn(() => []),
    killHcSeat: vi.fn(() => Promise.resolve("killed" as const)),
    sleep: vi.fn(async () => { /* noop */ }),
    now: vi.fn(() => new Date("2026-11-19T12:00:00Z")),
    claimDatabase: (dbPath: string) => ({ kind: "owned" as const, lockPath: `${dbPath}.owner`, release: () => { /* noop */ } }),
    findOpenFileHolders: () => ({ kind: "found" as const, pids: [] }),
    homeDir: () => home,
    ...overrides,
  };
}

function plan(targets: DestroyPlan["targets"], backup = false): DestroyPlan {
  const firstTarget = must(targets[0], "first destroy target");
  return {
    scope: "state", backup, stateRoot: firstTarget.path, dbPath: `${firstTarget.path}/openrig.sqlite`, daemonHost: "127.0.0.1", daemonPort: 7433,
    managedTmuxSessions: [], managedHcSeats: [], seatEnumerationFailures: [], targets, warnings: [],
  };
}

describe("rig destroy never removes or moves the root, the home directory or an ancestor of it (workspaces-42t)", () => {
  function splitPath() {
    const actual = join(scratch, "actual");
    const links = join(scratch, "links");
    mkdirSync(join(actual, "nested"), { recursive: true });
    mkdirSync(join(actual, "panes"));
    mkdirSync(join(links, "panes"), { recursive: true });
    symlinkSync(join(actual, "nested"), join(links, "jump"));
    return { raw: `${links}/jump/../panes`, lexical: join(links, "panes"), physical: join(actual, "panes") };
  }

  it.each(["state_root", "db_file", "db_shm", "db_wal", "transcripts_dir"] as const)("refuses an ambiguous %s before any effects", async (kind) => {
    const paths = splitPath();
    const d = deps();
    const targets: DestroyPlan["targets"] = kind === "state_root"
      ? [{ path: paths.raw, kind }]
      : [{ path: join(scratch, "state"), kind: "state_root" }, { path: paths.raw, kind }];
    const error = await executeDestroy(plan(targets), d).then(() => "allowed", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(error).toContain("refuses");
    expect(error).toContain(paths.lexical);
    expect(error).toContain(paths.physical);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
    expect(d.stopDaemon).not.toHaveBeenCalled();
  });

  it("refuses an OS-resolved home even when the lexical spelling names a different directory", async () => {
    const paths = splitPath();
    const d = deps({ homeDir: () => paths.physical });
    const error = await executeDestroy(plan([{ path: paths.raw, kind: "transcripts_dir" }]), d).then(() => "allowed", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(error).toContain("home directory");
    expect(error).toContain(paths.lexical);
    expect(error).toContain(paths.physical);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
  });

  it("refuses ambiguous missing tails and backup moves", async () => {
    const paths = splitPath();
    const missing = `${paths.raw}/missing/child`;
    const reason = unsafeDestroyTarget(missing, home);
    expect(reason).toContain(join(paths.lexical, "missing", "child"));
    expect(reason).toContain(join(paths.physical, "missing", "child"));
    const d = deps();
    await expect(executeDestroy(plan([{ path: paths.raw, kind: "state_root", backupPath: `${paths.raw}.backup` }], true), d)).rejects.toThrow(/refuses/);
    expect(d.renamePath).not.toHaveBeenCalled();
    expect(d.removePath).not.toHaveBeenCalled();
  });

  it("checks the lexical home too when the OS path is elsewhere", () => {
    const elsewhere = join(scratch, "elsewhere");
    mkdirSync(join(elsewhere, "nested"), { recursive: true });
    symlinkSync(join(elsewhere, "nested"), join(home, "jump"));
    const reason = unsafeDestroyTarget(`${home}/jump/..`, home);
    expect(reason).toContain("home directory");
    expect(reason).toContain(home);
    expect(reason).toContain(elsewhere);
  });

  it("protects both home locations when home itself contains symlink and dot-dot", () => {
    const paths = splitPath();
    expect(unsafeDestroyTarget(paths.physical, paths.raw)).toBe("it is the home directory");
    expect(unsafeDestroyTarget(paths.lexical, paths.raw)).toBe("it is the home directory");
  });

  // A `..` or `.` in the part that does not exist yet: path.join collapses it to an existing folder, but the OS cannot walk
  // through the missing folder, so the judged location is not the one an effect on the raw spelling reaches.
  it.each(["..", "."])("refuses a %s in the missing tail, naming both readings, before any effect", async (step) => {
    const state = join(scratch, "state");
    mkdirSync(join(state, "victim"), { recursive: true });
    const raw = `${state}/absent/${step}/victim`;
    const collapsed = step === ".." ? join(state, "victim") : join(state, "absent", "victim");
    const reason = unsafeDestroyTarget(raw, home);
    expect(reason).toContain("could not be safely resolved");
    expect(reason).toContain(raw);
    expect(reason).toContain(collapsed);
    const d = deps();
    const error = await executeDestroy(plan([{ path: join(scratch, "other"), kind: "state_root" }, { path: raw, kind: "transcripts_dir" }]), d).then(() => "allowed", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(error).toContain("refuses");
    expect(error).toContain(raw);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
    expect(d.stopDaemon).not.toHaveBeenCalled();
  });

  it("refuses when a dangling symlink makes the OS location unknowable", () => {
    const dangling = join(scratch, "dangling");
    symlinkSync(join(scratch, "absent"), dangling);
    expect(unsafeDestroyTarget(`${dangling}/child`, home)).toContain("could not be safely resolved");
  });

  it("refuses an unresolvable symlink loop rather than guessing a location", () => {
    const loop = join(scratch, "loop");
    symlinkSync(loop, loop);
    expect(unsafeDestroyTarget(loop, home)).toContain("could not be safely resolved");
  });

  it("allows a normal symlink whose two resolution orders agree", () => {
    const target = join(scratch, "ordinary");
    const alias = join(scratch, "alias");
    mkdirSync(target);
    symlinkSync(target, alias);
    expect(unsafeDestroyTarget(alias, home)).toBeNull();
  });

  it.each([false, true])("refuses when the judged target changes before removal or backup (backup=%s)", async (backup) => {
    const first = join(scratch, "first");
    const second = join(scratch, "second");
    const alias = join(scratch, "moving-alias");
    mkdirSync(first);
    mkdirSync(second);
    symlinkSync(first, alias);
    const d = deps({ stopDaemon: vi.fn(() => { unlinkSync(alias); symlinkSync(second, alias); return Promise.resolve(); }) });
    const error = await executeDestroy(plan([{ path: alias, kind: "state_root", ...(backup ? { backupPath: `${alias}.backup` } : {}) }], backup), d)
      .then(() => "allowed", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(error).toContain("refuses");
    expect(error).toContain(first);
    expect(error).toContain(second);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
  });

  it.each([false, true])("re-judges every target before the first effect: a later target swapped during the awaits leaves the earlier one in place (backup=%s)", async (backup) => {
    const kept = join(scratch, "kept");
    const first = join(scratch, "first");
    const second = join(scratch, "second");
    const alias = join(scratch, "moving-alias");
    mkdirSync(kept);
    mkdirSync(first);
    mkdirSync(second);
    symlinkSync(first, alias);
    const d = deps({ stopDaemon: vi.fn(() => { unlinkSync(alias); symlinkSync(second, alias); return Promise.resolve(); }) });
    const targets: DestroyPlan["targets"] = [
      { path: kept, kind: "state_root", ...(backup ? { backupPath: `${kept}.backup` } : {}) },
      { path: alias, kind: "transcripts_dir", ...(backup ? { backupPath: `${alias}.backup` } : {}) },
    ];
    const error = await executeDestroy(plan(targets, backup), d).then(() => "allowed", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(error).toContain("refuses");
    expect(error).toContain(alias);
    expect(error).toContain(second);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
    expect(d.mkdirp).not.toHaveBeenCalled();
  });

  it("rechecks the refusal when the target changes to the user's home", async () => {
    const first = join(scratch, "first");
    const alias = join(scratch, "moving-alias");
    mkdirSync(first);
    symlinkSync(first, alias);
    const d = deps({ stopDaemon: vi.fn(() => { unlinkSync(alias); symlinkSync(home, alias); return Promise.resolve(); }) });
    await expect(executeDestroy(plan([{ path: alias, kind: "state_root" }]), d)).rejects.toThrow(/home directory/);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
  });

  it.each([
    ["the home directory as the state root", () => [{ path: home, kind: "state_root" as const }]],
    ["an ancestor of home as the state root", () => [{ path: dirname(home), kind: "state_root" as const }]],
    ["the filesystem root as the state root", () => [{ path: "/", kind: "state_root" as const }]],
    ["home as the transcripts dir, the state root fine", () => [{ path: join(home, ".openrig"), kind: "state_root" as const }, { path: home, kind: "transcripts_dir" as const }]],
  ])("refuses %s before anything is touched", async (_name, targets) => {
    const d = deps();
    await expect(executeDestroy(plan(targets()), d)).rejects.toThrow(/rig destroy refuses to remove or move/);
    expect(d.removePath).not.toHaveBeenCalled();
    expect(d.renamePath).not.toHaveBeenCalled();
    expect(d.stopDaemon).not.toHaveBeenCalled();
    expect(d.mkdirp).not.toHaveBeenCalled();
  });

  it("refuses a backup move of home too: moving it aside is as bad", async () => {
    const d = deps();
    await expect(executeDestroy(plan([{ path: home, kind: "state_root", backupPath: `${home}.backup` }], true), d)).rejects.toThrow(/refuses/);
    expect(d.renamePath).not.toHaveBeenCalled();
  });

  it("control: a state root inside home is removed as before", async () => {
    const stateRoot = join(home, ".openrig");
    const d = deps();
    await executeDestroy(plan([{ path: stateRoot, kind: "state_root" }]), d);
    expect(d.removePath).toHaveBeenCalledWith(stateRoot);
  });

  it("unsafeDestroyTarget names each case and passes a directory inside home or beside it", () => {
    expect(unsafeDestroyTarget("/", home)).toBe("it is the filesystem root");
    expect(unsafeDestroyTarget(home, home)).toBe("it is the home directory");
    expect(unsafeDestroyTarget(dirname(home), home)).toBe("it contains the home directory");
    expect(unsafeDestroyTarget(join(home, ".openrig"), home)).toBeNull();
    expect(unsafeDestroyTarget(join(scratch, "elsewhere"), home)).toBeNull();
    expect(unsafeDestroyTarget(`${home}-other`, home)).toBeNull(); // a sibling whose name starts with home's is not inside it
  });
});
