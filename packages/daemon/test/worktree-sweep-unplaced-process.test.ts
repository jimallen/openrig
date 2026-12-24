// workspaces-31yzx: a process of our own uid whose working directory the kernel refuses (a live Codex seat, on Linux) is not a failed process
// table. The sweep never calls a tree idle while one lives, and it does not file a notice for it, or the same trees again because of it.
import { describe, expect, it } from "vitest";
import { linuxProcCwds, type ProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";
import { parseInstant } from "../src/domain/time-values.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import { unplacedText, type ProcessCwds, type SweepRepo, type WorktreeFacts } from "../src/domain/worktree-sweep.js";
import { WorktreeSweepService, type SweepNotice, type WorktreeSweepPorts } from "../src/domain/worktree-sweep-service.js";
import { must } from "./helpers/must.js";

const RIG = rigId("rig-31yzx");
const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
const tree = (name: string, over: Partial<WorktreeFacts> = {}): WorktreeFacts => ({
  path: `/r/.rig-worktrees/${name}`, prunable: false, locked: false, branch: name, head: "abc", dirtyEntries: 0,
  ownerMarker: "session=build-impl@openrig\n", factError: null, ...over,
});

interface Proc { uid: number; ppid: number; comm: string; cwd?: string; refused?: string }

const CODEX: Proc = { uid: 1000, ppid: 2045251, comm: "codex", refused: "EACCES" };
/** Sparky on 2026-12-24: a Codex under sh under the terminal holder, whose own cwd the kernel refuses. */
const host = (codexPid: number | null): Record<number, Proc> => ({
  1: { uid: 0, ppid: 0, comm: "systemd" },
  2873: { uid: 1000, ppid: 1, comm: "systemd", refused: "EACCES" },
  1469227: { uid: 1000, ppid: 2873, comm: "herdr-core", cwd: "/r/.workspaces/verify-ops" },
  2045251: { uid: 1000, ppid: 1469227, comm: "sh", cwd: "/r/.workspaces/verify-qa" },
  ...(codexPid === null ? {} : { [codexPid]: CODEX }),
});

function io(table: Record<number, Proc>): ProcCwdsIo {
  const of = (pid: string): Proc => must(table[Number(pid)]);
  return {
    platform: "linux", uid: 1000,
    listPids: () => Promise.resolve(Object.keys(table)),
    ownerUid: (pid) => Promise.resolve(of(pid).uid),
    cwdOf: (pid) => {
      const { refused, cwd } = of(pid);
      return refused === undefined ? Promise.resolve(cwd ?? "/")
        : Promise.reject(Object.assign(new Error(`${refused}: readlink /proc/${pid}/cwd`), { code: refused }));
    },
    statOf: (pid) => Promise.resolve(`${pid} (${of(pid).comm}) S ${String(of(pid).ppid)} 0 0`),
    openrigRootPids: () => new Set([2045251]),
  };
}
const survey = (table: Record<number, Proc>): Promise<ProcessCwds> => linuxProcCwds(io(table))();

function sweeper(trees: readonly WorktreeFacts[]) {
  const filed: SweepNotice[] = [];
  const ledger: Map<RigId, string> = new Map();
  const now = { table: host(null), trees };
  const closed = { all: false };
  const ports: WorktreeSweepPorts = {
    rigs: () => [], rig: (id) => ({ rigId: id, rigName: "openrig", seatCwds: ["/r/.workspaces/a"] }),
    liveSeats: () => ({ sessions: new Set(), nodeIds: new Set() }), existingSeats: () => ({ sessions: new Set(), nodeIds: new Set() }),
    inventory: { repoOf: () => Promise.resolve(repo), list: () => Promise.resolve({ trees: now.trees, rigWorktreeEntries: [] }) },
    processCwds: () => survey(now.table),
    assessRemoval: () => Promise.resolve([]),
    recipient: () => ({ ok: true, session: "exec-cos@openrig", basis: "agent_ref" }),
    ledger: { lastFiled: (id) => ledger.get(id) ?? null, record: (id, fp) => { ledger.set(id, fp); } },
    file: (n) => { filed.push(n); return Promise.resolve(); },
    closedNoticeBodies: () => (closed.all ? filed.map((n) => n.body) : []),
    subscribe: () => () => undefined, defer: () => ({ cancel: () => undefined }),
    clock: { now: () => parseInstant("2026-12-24T15:00:00.000Z") }, log: () => undefined,
  };
  const service = new WorktreeSweepService(ports);
  return { filed, now, closed, sweep: () => service.sweepAndFile(RIG, "seat launch") };
}
const classOf = (body: string | undefined, name: string): string | undefined =>
  body?.split("\n").find((l) => l.startsWith(`/r/.rig-worktrees/${name} | `))?.split(" | ")[2];

describe("workspaces-31yzx: the reader tells an unplaced process from a table it could not read", () => {
  it("names the refused process, keeps every cwd it could read, and still does not answer ok", async () => {
    const out = await survey(host(2046014));
    expect(out).toMatchObject({ ok: false, unplaced: [{ pid: 2046014, command: "codex" }] });
    expect(out.cwds).toEqual(["/r/.workspaces/verify-ops", "/r/.workspaces/verify-qa"]);
  });
  it.each(["EIO", "EPERM"])("with a %s beside it the table could not be read, and nothing is passed off as only unplaced", async (code) => {
    const out = await survey({ ...host(2046014), 77: { uid: 1000, ppid: 1, comm: "node", refused: code } });
    expect(out.ok).toBe(false);
    expect(out).not.toHaveProperty("unplaced");
  });
});

describe("workspaces-31yzx: the sweep while an unplaced process lives", () => {
  it("files nothing when every tree is locked", async () => {
    const s = sweeper([tree("kept", { locked: true })]);
    s.now.table = host(2046014);
    expect(await s.sweep()).toMatchObject({ filed: false, reason: "nothing to tell" });
  });
  it("never calls a clean tree with a stopped owner idle or safe, and names the process that is the reason", async () => {
    const s = sweeper([tree("stopped")]);
    s.now.table = host(2046014);
    const held = (await s.sweep()).rendered?.body;
    expect(classOf(held, "stopped")).toBe("UNREADABLE");
    expect(held).toContain("pid 2046014 codex");
    expect(held).not.toContain("Errors (");
    s.now.table = host(null);
    expect(classOf((await s.sweep()).rendered?.body, "stopped")).toBe("SAFE_TO_REMOVE");
  });
  it("still names what it can judge: a dirty tree, one with no owner marker, one with a process inside", async () => {
    const s = sweeper([tree("dirty", { dirtyEntries: 2 }), tree("unmarked", { ownerMarker: null }), tree("used", { dirtyEntries: 1 })]);
    s.now.table = { ...host(2046014), 90: { uid: 1000, ppid: 1, comm: "sleep", cwd: "/r/.rig-worktrees/used" } };
    const out = await s.sweep();
    expect(classOf(out.rendered?.body, "dirty")).toBe("DIRTY");
    expect(classOf(out.rendered?.body, "unmarked")).toBe("UNKNOWN_OWNER");
    expect(out.rendered?.live).toBe(1);
    expect(out.rendered?.body).toContain("\nNote: 1 process(es) of this user do not show their working directory (pid 2046014 codex). No tree is called idle");
  });
  it("does not file the same trees again when the process starts, is replaced, or ends", async () => {
    const s = sweeper([tree("stopped"), tree("dirty", { dirtyEntries: 2 })]);
    expect((await s.sweep()).filed).toBe(true);
    for (const pid of [2046014, 3000001, null]) {
      s.now.table = host(pid);
      expect(await s.sweep()).toMatchObject({ filed: false, reason: "same as the last notice" });
    }
    expect(s.filed).toHaveLength(1);
  });
  it("does not file again when one such process replaces another after a notice filed under the first", async () => {
    const s = sweeper([tree("stopped")]);
    s.now.table = host(2046014);
    expect((await s.sweep()).filed).toBe(true);
    s.now.table = host(3000001);
    expect((await s.sweep()).filed).toBe(false);
  });
  it("does not file again what a closed notice already listed as idle, after the ledger moved on", async () => {
    const s = sweeper([tree("stopped"), tree("dirty", { dirtyEntries: 2 })]);
    expect((await s.sweep()).filed).toBe(true);
    s.closed.all = true;
    s.now.trees = [tree("stopped", { locked: true }), tree("dirty", { locked: true })];
    expect((await s.sweep()).filed).toBe(false);
    s.now.trees = [tree("stopped"), tree("dirty", { dirtyEntries: 2 })];
    s.now.table = host(2046014);
    expect(await s.sweep()).toMatchObject({ filed: false, reason: "already closed unchanged" });
    s.now.table = host(null);
    expect(await s.sweep()).toMatchObject({ filed: false, reason: "same as the last notice" });
  });
  it("after a notice filed for other news while one lives, does not send the held tree again when it ends", async () => {
    const s = sweeper([tree("stopped")]);
    expect((await s.sweep()).filed).toBe(true);
    s.now.table = host(2046014);
    s.now.trees = [tree("stopped"), tree("dirty", { dirtyEntries: 1 })];
    expect((await s.sweep()).filed).toBe(true);
    s.now.table = host(null);
    expect(await s.sweep()).toMatchObject({ filed: false, reason: "same as the last notice" });
  });
  it("files a tree listed as idle whose own facts can no longer be read, while one lives", async () => {
    const s = sweeper([tree("stopped")]);
    expect((await s.sweep()).filed).toBe(true);
    s.now.table = host(2046014);
    s.now.trees = [tree("stopped", { dirtyEntries: null, factError: "git status failed" })];
    expect((await s.sweep()).filed).toBe(true);
  });
  it("names at most five of them and counts the rest", () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ pid: i + 1, command: i === 0 ? "a|b" : "codex" }));
    expect(unplacedText(many)).toContain("7 process(es)");
    expect(unplacedText(many)).toMatch(/pid 5 codex and 2 more\)$/);
    expect(unplacedText(many)).not.toContain("a|b");
    expect(unplacedText(many.slice(0, 5))).not.toContain("more");
  });
  it("files a real change while one lives: a dirty tree that became clean, then a new tree", async () => {
    const s = sweeper([tree("a", { dirtyEntries: 1 })]);
    expect((await s.sweep()).filed).toBe(true);
    s.now.table = host(2046014);
    s.now.trees = [tree("a")];
    expect((await s.sweep()).filed).toBe(true);
    s.now.trees = [tree("a"), tree("b")];
    expect((await s.sweep()).filed).toBe(true);
    expect(s.filed).toHaveLength(3);
  });
});
