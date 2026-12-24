// workspaces-hsx5w: which trees a process that hides its working directory may stand in. Every process table here is made up.
import { describe, expect, it } from "vitest";
import { cmdlineArguments, linuxProcCwds, type ProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";
import { defaultCwdProbe } from "../src/adapters/node-worktree-removal-facts.js";
import type { SeatLaunchRecord } from "../src/domain/worktree/unplaced-process.js";
import { removalKeepReasons, type PresentTreeFacts } from "../src/domain/worktree/worktree-removal.js";
import { must } from "./helpers/must.js";

const TREE = "/r/.rig-worktrees/done";
const SEAT = "/r/.workspaces/verify-qa";
const SCRIPT = "/tmp/openrig-tmux-send-1179405-7bdf41ec-313e-403e-b103-d2269d2f2c25.txt";
const STAGED = ["/bin/sh", SCRIPT];
const WRAPPER = ["/bin/sh", "-c", "a script", "openrig-codex-seat", "/usr/bin/codex"];

/** `recorded` is what launch shells wrote down; absent: this very shell, where it stands now. */
interface Shell { argv: readonly string[]; cwd: string; uid?: number; recorded?: readonly SeatLaunchRecord[] }
const OWN: SeatLaunchRecord = { pid: 20, startTicks: "777", bootId: "boot-1", cwd: SEAT };
const statLine = (pid: string, comm: string, ppid: string, start: string): string => [pid, "(" + comm + ")", "S", ppid, ...Array.from({ length: 17 }, () => "0"), start, "0"].join(" ");

/** A terminal host, a launch shell under it, and one process of this user under that shell which hides its directory. */
function table(shell: Shell, over: { command?: string; refused?: string; parents?: string[] } = {}): ProcCwdsIo {
  const parents = [...(over.parents ?? [])];
  const refuse = (code: string): Promise<never> => Promise.reject(Object.assign(new Error(code), { code }));
  const stat: Record<string, () => string> = {
    "1": () => "1 (systemd) S 0", "10": () => "10 (herdr-core) S 1", "20": () => statLine("20", "sh", "10", OWN.startTicks),
    "30": () => "30 (" + (over.command ?? "codex") + ") S " + (parents.shift() ?? "20"),
  };
  return {
    platform: "linux", uid: 1000,
    listPids: () => Promise.resolve(["1", "10", "20", "30"]),
    ownerUid: (pid) => Promise.resolve(pid === "1" ? 0 : pid === "20" ? shell.uid ?? 1000 : 1000),
    cwdOf: (pid) => pid === "1" || pid === "30" ? refuse(over.refused ?? "EACCES") : Promise.resolve(pid === "20" ? shell.cwd : "/elsewhere"),
    statOf: (pid) => Promise.resolve(must(stat[pid])()),
    argvOf: (pid) => pid === "20" ? Promise.resolve(shell.argv) : refuse("ENOENT"),
    bootId: () => Promise.resolve(OWN.bootId),
    launchRecords: () => Promise.resolve(shell.recorded ?? [{ ...OWN, cwd: shell.cwd }]),
    openrigRootPids: () => new Set([20]),
  };
}
const hidden = async (io: ProcCwdsIo) => {
  const out = await linuxProcCwds(io)();
  return out.ok ? null : out.unplaced;
};

describe("where a hidden Codex was launched", () => {
  it.each([["staged launch script", STAGED], ["socket seat wrapper", WRAPPER]])("is the directory its %s recorded at the launch", async (_name, argv) => {
    expect(await hidden(table({ argv, cwd: SEAT }))).toEqual([{ pid: 30, command: "codex", launchCwd: SEAT }]);
  });
  it.each<[string, Shell, Parameters<typeof table>[1]?]>([
    ["another program under the launch shell", { argv: STAGED, cwd: SEAT }, { command: "agent" }],
    ["a shell a person types in", { argv: ["/bin/sh"], cwd: SEAT }],
    ["a script OpenRig did not stage", { argv: ["/bin/sh", "/tmp/run.sh"], cwd: SEAT }],
    ["a staged script with more arguments", { argv: [...STAGED, "x"], cwd: SEAT }],
    ["a staged script run by another program", { argv: ["/usr/bin/env", SCRIPT], cwd: SEAT }],
    ["the wrapper name anywhere but in its place", { argv: ["/bin/sh", "-c", "a script", "other", "openrig-codex-seat"], cwd: SEAT }],
    ["the wrapper name after a program that is not a shell", { argv: ["/usr/bin/env", "-c", "a script", "openrig-codex-seat"], cwd: SEAT }],
    ["the wrapper name without -c", { argv: ["/bin/sh", "-x", "a script", "openrig-codex-seat"], cwd: SEAT }],
    ["a launch shell of another user", { argv: STAGED, cwd: SEAT, uid: 1001 }],
    ["a launch shell whose directory was deleted", { argv: STAGED, cwd: SEAT + " (deleted)" }],
    ["a launch shell whose directory is not absolute", { argv: STAGED, cwd: "(unreachable)/x", recorded: [OWN] }],
    ["a launch shell that recorded nothing", { argv: STAGED, cwd: SEAT, recorded: [] }],
    ["a launch shell that moved since its record", { argv: STAGED, cwd: SEAT, recorded: [{ ...OWN, cwd: TREE }] }],
    ["the record of another process", { argv: STAGED, cwd: SEAT, recorded: [{ ...OWN, pid: 21 }] }],
    ["the record of an earlier process with the same pid", { argv: STAGED, cwd: SEAT, recorded: [{ ...OWN, startTicks: "776" }] }],
    ["the record of an earlier boot", { argv: STAGED, cwd: SEAT, recorded: [{ ...OWN, bootId: "boot-0" }] }],
    ["a launch shell that replaced itself by Codex", { argv: ["/usr/bin/codex"], cwd: SEAT }],
    ["a process that lost that parent meanwhile", { argv: STAGED, cwd: SEAT }, { parents: ["20", "1"] }],
  ])("is unknown for %s", async (_name, shell, over) => {
    expect(await hidden(table(shell, over))).toEqual([{ pid: 30, command: over?.command ?? "codex" }]);
  });
  it.each([["wrapper name", ["/bin/sh", "-c", "cd " + TREE + "; codex & cd " + SEAT + "; wait", "openrig-codex-seat", "/usr/bin/codex"]], ["staged script name", STAGED]])(
    "is unknown for a shell that only carries the %s and moved away after it started Codex", async (_name, argv) => {
      expect(await hidden(table({ argv, cwd: SEAT, recorded: [] }))).toEqual([{ pid: 30, command: "codex" }]);
    });
  it("is found among the records of other seats", async () => {
    const recorded = [{ ...OWN, pid: 21, cwd: TREE }, OWN, { ...OWN, startTicks: "5", cwd: TREE }];
    expect(await hidden(table({ argv: STAGED, cwd: SEAT, recorded }))).toEqual([{ pid: 30, command: "codex", launchCwd: SEAT }]);
  });
  it("is unknown when the start of its parent cannot be told", async () => {
    const statOf = (pid: string) => Promise.resolve(pid === "1" ? "1 (systemd) S 0" : pid === "20" ? "20 (sh) S 10" : "30 (codex) S 20");
    expect(await hidden({ ...table({ argv: STAGED, cwd: SEAT }), statOf })).toEqual([{ pid: 30, command: "codex" }]);
  });
  it("is unknown when the records cannot be read", async () => {
    const io = table({ argv: STAGED, cwd: SEAT });
    expect(await hidden({ ...io, launchRecords: () => Promise.reject(new Error("EIO")) })).toEqual([{ pid: 30, command: "codex" }]);
  });
  it("is unknown when the arguments of its parent cannot be read", async () => {
    const io = table({ argv: STAGED, cwd: SEAT });
    expect(await hidden({ ...io, argvOf: () => Promise.reject(new Error("gone")) })).toEqual([{ pid: 30, command: "codex" }]);
  });
  it("reads exact arguments, empty ones included", () => {
    expect(cmdlineArguments(["/bin/sh", "-c", "", "a b", ""].join("\0"))).toEqual(["/bin/sh", "-c", "", "a b"]);
    expect(cmdlineArguments("")).toEqual([]);
  });
});

describe("the probe that gc and the sweep share", () => {
  it("hands on the hidden process and the directory of its launch shell", async () => {
    const probe = await defaultCwdProbe({ platform: "linux", proc: table({ argv: STAGED, cwd: SEAT }) });
    expect(probe).toMatchObject({ cwds: ["/elsewhere", SEAT], unreadable: 2, unplaced: [{ pid: 30, command: "codex", launchCwd: SEAT }] });
  });
  it("names no hidden process when the table itself could not be read, only the error", async () => {
    const probe = await defaultCwdProbe({ platform: "linux", proc: table({ argv: STAGED, cwd: SEAT }, { refused: "EIO" }) });
    expect(probe.processDetailsError).toContain("EIO");
    expect(probe).not.toHaveProperty("unplaced");
  });
});

describe("the removal rule for a hidden process", () => {
  const reasons = (unplaced: PresentTreeFacts["unplaced"], cwds: string[] = ["/"]) => removalKeepReasons({
    realPath: TREE, locked: null, mainRealPath: "/r", otherWorktreeRealPaths: [],
    directory: { present: { processCwds: { ok: true, value: cwds }, unplaced, status: { changedPaths: 0, error: null },
      ignored: { files: [], packageJsonDirs: [], nestedRepos: [], error: null }, indexEntries: { ok: true, value: [] },
      gitDir: { ok: true, value: { operations: [], activity: { ms: 0, error: null } } }, merge: "merged" } },
  }, { mergeTarget: "main", olderThanMs: 0, nowMs: 1 });
  const codex = (launchCwd?: string) => ({ ok: true as const, value: [{ pid: 30, command: "codex", ...(launchCwd === undefined ? {} : { launchCwd }) }] });

  it("keeps the tree when nothing shows where the process is", () => {
    expect(reasons(codex())).toEqual([{ code: "in-use-unknown", detail: "1 process(es) of this user do not show their working directory (pid 30 codex), so one may stand in this worktree" }]);
  });
  it.each([TREE, TREE + "/packages"])("keeps the tree when it was launched in %s", (cwd) => {
    expect(reasons(codex(cwd)).map((r) => r.code)).toEqual(["in-use-unknown"]);
  });
  it.each([SEAT, TREE + "-2", "/r"])("lets the tree go when it was launched in %s", (cwd) => {
    expect(reasons(codex(cwd))).toEqual([]);
  });
  it("names only the processes that may be inside", () => {
    const [reason] = reasons({ ok: true, value: [{ pid: 30, command: "codex", launchCwd: SEAT }, { pid: 31, command: "agent" }] });
    expect(reason?.detail).toContain("pid 31 agent");
    expect(reason?.detail).not.toContain("pid 30");
  });
  it("keeps the tree, with the error, when the processes of this user could not be inspected", () => {
    expect(reasons({ ok: false, error: "EIO" })).toEqual([{ code: "in-use-unknown", detail: "the processes of this user could not all be inspected, so one may stand in this worktree: EIO" }]);
  });
  it("says in-use alone when a process is known to be inside", () => {
    expect(reasons(codex(), [TREE]).map((r) => r.code)).toEqual(["in-use"]);
  });
});
