// workspaces-42t: rig destroy removes its targets recursively, and they come from configuration (OPENRIG_HOME, the database and
// transcripts settings). A target that is the filesystem root, the home directory or an ancestor of it is refused before anything is
// touched: no daemon stop, no seat kill, no remove and no move. The deletes here are fakes that record their calls; nothing real is
// removed, and the "home" is a directory this test made.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executeDestroy, unsafeDestroyTarget, type DestroyDeps, type DestroyPlan } from "../src/destroy-helpers.js";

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
    stopDaemon: vi.fn(async () => {}),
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
    sleep: vi.fn(async () => {}),
    now: vi.fn(() => new Date("2026-11-19T12:00:00Z")),
    claimDatabase: (dbPath: string) => ({ kind: "owned" as const, lockPath: `${dbPath}.owner`, release: () => {} }),
    findOpenFileHolders: () => ({ kind: "found" as const, pids: [] }),
    homeDir: () => home,
    ...overrides,
  };
}

function plan(targets: DestroyPlan["targets"], backup = false): DestroyPlan {
  return {
    scope: "state", backup, stateRoot: targets[0]!.path, dbPath: `${targets[0]!.path}/openrig.sqlite`, daemonHost: "127.0.0.1", daemonPort: 7433,
    managedTmuxSessions: [], managedHcSeats: [], seatEnumerationFailures: [], targets, warnings: [],
  };
}

describe("rig destroy never removes or moves the root, the home directory or an ancestor of it (workspaces-42t)", () => {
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
