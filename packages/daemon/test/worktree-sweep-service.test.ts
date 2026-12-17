// workspaces-o2ic U2: the worktree sweep's use case (src/domain/worktree-sweep-service.ts), driven through in-memory fakes of every outbound
// port: when it sweeps (the triggers, the settle window, one sweep per rig at a time, boot never waits), what it files (one notice, to the
// Chief of Staff or human@kernel, only when the rows changed), and how a failure becomes a named error line rather than a thrown sweep.
import { describe, expect, it, vi } from "vitest";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import type { ProcessCwds, RepoListing, SweepRepo, WorktreeFacts } from "../src/domain/worktree-sweep.js";
import {
  SWEEP_SETTLE_MS, WORKTREE_SWEEP_HUMAN, WORKTREE_SWEEP_SOURCE, WorktreeSweepService, describeTriggers,
  type SweepNotice, type SweepRecipient, type SweepRig, type SweepTriggerEvent, type WorktreeSweepPorts,
} from "../src/domain/worktree-sweep-service.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const RIG = rigId("rig-1");
const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
const dirtyTree: WorktreeFacts = {
  path: "/r/.rig-worktrees/t1", prunable: false, locked: false, branch: null, head: "abc", dirtyEntries: 1,
  ownerMarker: null, factError: null,
};

interface Timer { run: () => void; ms: number; cancelled: boolean }

function harness(over: Partial<WorktreeSweepPorts> = {}) {
  const filed: SweepNotice[] = [];
  const logs: string[] = [];
  const timers: Timer[] = [];
  const ledger: Map<RigId, string> = new Map();
  let listener: ((e: SweepTriggerEvent) => void) | null = null;
  let listing: RepoListing = { trees: [dirtyTree], rigWorktreeEntries: [] };
  let recipient: SweepRecipient = { ok: true, session: "exec-cos@openrig", basis: "agent_ref" };
  const rigs: SweepRig[] = [{ rigId: RIG, rigName: "openrig", seatCwds: ["/r/.workspaces/a", "/r/.workspaces/b", "/r/.workspaces/a"] }];
  const listCalls: string[] = [];
  const ports: WorktreeSweepPorts = {
    rigs: () => rigs,
    rig: (id) => rigs.find((r) => r.rigId === id) ?? null,
    liveSeats: () => ({ sessions: new Set(), nodeIds: new Set() }),
    existingSeats: () => ({ sessions: new Set(), nodeIds: new Set() }),
    inventory: {
      repoOf: (cwd) => Promise.resolve(cwd.startsWith("/r/") ? repo : null),
      list: (r) => { listCalls.push(r.mainWorktree); return Promise.resolve(listing); },
    },
    processCwds: (): Promise<ProcessCwds> => Promise.resolve({ ok: true, cwds: [] }),
    assessRemoval: () => Promise.resolve([]),
    recipient: () => recipient,
    ledger: { lastFiled: (id) => ledger.get(id) ?? null, record: (id, fp) => { ledger.set(id, fp); } },
    file: (n) => { filed.push(n); return Promise.resolve(); },
    subscribe: (l) => { listener = l; return () => { listener = null; }; },
    defer: (run, ms) => {
      const t: Timer = { run, ms, cancelled: false };
      timers.push(t);
      return { cancel: () => { t.cancelled = true; } };
    },
    clock: { now: () => parseInstant("2026-11-25T20:00:00.000Z") },
    log: (line) => { logs.push(line); },
    ...over,
  };
  const service = new WorktreeSweepService(ports);
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
      const due = timers.filter((t) => !t.cancelled);
      for (const t of due) { t.cancelled = true; t.run(); }
      await new Promise((r) => setImmediate(r));
      if (!timers.some((t) => !t.cancelled)) return;
    }
  };
  return {
    service, filed, logs, timers, ledger, listCalls, flush,
    emit: (e: SweepTriggerEvent) => listener?.(e),
    hasListener: () => listener !== null,
    setListing: (l: RepoListing) => { listing = l; },
    setRecipient: (r: SweepRecipient) => { recipient = r; },
  };
}

describe("worktree sweep service: when it sweeps", () => {
  it("start() files nothing and returns at once: the daemon-start sweep waits out the settle window (boot never waits)", async () => {
    const h = harness();
    h.service.start();
    expect(h.filed).toEqual([]);
    expect(h.timers.map((t) => t.ms)).toEqual([SWEEP_SETTLE_MS]);
    await h.flush();
    expect(h.filed).toHaveLength(1);
    expect(must(h.filed[0]).summary).toContain("after daemon start");
  });

  it("restore and seat-launch events trigger a sweep of their rig; other events and events with no rig do not", async () => {
    const h = harness();
    h.service.start();
    await h.flush();
    h.ledger.clear();
    h.emit({ type: "rig.imported", rigId: RIG });
    h.emit({ type: "node.launched" });
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
    h.emit({ type: "restore.completed", rigId: RIG });
    h.emit({ type: "node.launched", rigId: RIG });
    h.emit({ type: "node.launched", rigId: RIG });
    h.emit({ type: "restore.subset_completed", rigId: RIG });
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(1);
    await h.flush();
    expect(h.filed).toHaveLength(2);
    expect(must(h.filed[1]).summary).toContain("after restore ×2, seat launch ×2");
  });

  it("2kk9 U1: a seat's removal (node.removed) triggers a sweep of its rig, named in the notice", async () => {
    const h = harness();
    h.service.start();
    await h.flush();
    h.ledger.clear();
    h.emit({ type: "node.removed" });
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
    h.emit({ type: "node.removed", rigId: RIG });
    expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(1);
    await h.flush();
    expect(h.filed).toHaveLength(2);
    expect(must(h.filed[1]).summary).toContain("after seat removed");
  });

  // verify-qa F1: the removed seat is no longer in the rig, so its cwd rides on the event; a repo only that seat worked in is still swept.
  it("2kk9 U1: a removed seat's cwd (node.removed) is swept with the rig, though the rig no longer lists it; the next sweep is the rig's own", async () => {
    const q: SweepRepo = { commonDir: "/q/.git", mainWorktree: "/q", mergeTarget: "origin/main" };
    const h = harness({ inventory: {
      repoOf: (cwd) => Promise.resolve(cwd.startsWith("/r/") ? repo : cwd.startsWith("/q/") ? q : null),
      list: (r) => Promise.resolve({ trees: [{ ...dirtyTree, path: `${r.mainWorktree}/.rig-worktrees/t1` }], rigWorktreeEntries: [] }),
    } });
    h.service.start();
    h.emit({ type: "node.removed", rigId: RIG, cwd: "/q/.workspaces/gone" });
    await h.flush();
    expect(h.filed).toHaveLength(1);
    expect(must(h.filed[0]).body).toContain("/q/.rig-worktrees/t1 | unknown | DIRTY");
    expect(must(h.filed[0]).body).toContain("/r/.rig-worktrees/t1 | unknown | DIRTY");
    h.ledger.clear();
    h.service.request(RIG, "seat launch");
    await h.flush();
    expect(h.filed).toHaveLength(2);
    expect(must(h.filed[1]).body).not.toContain("/q/");
  });

  it("2kk9 U1: a removed seat's cwd that arrives while the rig's sweep runs is swept by the sweep queued after it", async () => {
    let release!: () => void;
    const gate: Promise<void> = new Promise((r) => { release = r; });
    const swept: string[][] = [];
    const h = harness({
      inventory: { repoOf: (cwd) => Promise.resolve(cwd.startsWith("/r/") ? repo : null), list: () => Promise.resolve({ trees: [], rigWorktreeEntries: [] }) },
    });
    const report = h.service.report.bind(h.service);
    h.service.report = async (rig) => { swept.push([...rig.seatCwds]); if (swept.length === 1) await gate; return report(rig); };
    h.service.start();
    must(h.timers[0]).cancelled = true;
    must(h.timers[0]).run();
    await new Promise((r) => setImmediate(r));
    h.emit({ type: "node.removed", rigId: RIG, cwd: "/r/.workspaces/gone" });
    release();
    await h.flush();
    expect(swept).toHaveLength(2);
    expect(swept[0]).not.toContain("/r/.workspaces/gone");
    expect(swept[1]).toContain("/r/.workspaces/gone");
  });

  it("a request while the rig's sweep runs queues one more sweep after it, not a parallel one", async () => {
    let release!: () => void;
    const gate: Promise<void> = new Promise((r) => { release = r; });
    let inFlight = 0;
    let maxInFlight = 0;
    let sweeps = 0;
    const h = harness({
      processCwds: async () => {
        sweeps++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await gate;
        inFlight--;
        return { ok: true, cwds: [] };
      },
    });
    h.service.request(RIG, "restore");
    must(h.timers[0]).cancelled = true;
    must(h.timers[0]).run();
    await new Promise((r) => setImmediate(r));
    h.service.request(RIG, "seat launch");
    h.service.request(RIG, "seat launch");
    expect(h.timers).toHaveLength(1);
    release();
    await h.flush();
    expect(maxInFlight).toBe(1);
    expect(sweeps).toBe(2);
    expect(h.timers).toHaveLength(2);
    expect(h.filed).toHaveLength(1);
    expect(must(h.filed[0]).summary).toContain("after restore");
  });

  it("stop() unsubscribes and cancels a pending sweep", () => {
    const h = harness();
    h.service.start();
    h.service.stop();
    expect(h.hasListener()).toBe(false);
    expect(h.timers.every((t) => t.cancelled)).toBe(true);
    h.service.request(RIG, "restore");
    expect(h.timers).toHaveLength(1);
  });
});

describe("worktree sweep service: what it files", () => {
  it("one notice per rig, each repo listed once however many seats work in it, from daemon@kernel, not nudged", async () => {
    const h = harness();
    const out = await h.service.sweepAndFile(RIG, "daemon start");
    expect(out.filed).toBe(true);
    expect(h.listCalls).toEqual(["/r"]);
    expect(h.filed).toHaveLength(1);
    const n = must(h.filed[0]);
    expect(n).toMatchObject({ sourceSession: WORKTREE_SWEEP_SOURCE, destinationSession: "exec-cos@openrig", nudge: false, tags: ["worktree-sweep"] });
    expect(n.evidenceRef).toBe("worktree sweep of rig openrig after daemon start at 2026-11-25T20:00:00.000Z");
    expect(n.body).toContain("/r/.rig-worktrees/t1 | unknown | DIRTY | 1 changed or untracked path(s) | rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run");
    expect(n.body).toContain("Sent to exec-cos@openrig as the rig's Chief of Staff");
    expect(n.body).toContain("(found by agent_ref)");
  });

  it("the same (path + class) set again files nothing; a changed class or new tree files again", async () => {
    const h = harness();
    await h.service.sweepAndFile(RIG, "daemon start");
    expect(await h.service.sweepAndFile(RIG, "seat launch")).toMatchObject({ filed: false, reason: "same as the last notice" });
    expect(h.filed).toHaveLength(1);
    h.setListing({ trees: [{ ...dirtyTree, dirtyEntries: 2 }], rigWorktreeEntries: [] });
    expect(await h.service.sweepAndFile(RIG, "seat launch")).toMatchObject({ filed: false, reason: "same as the last notice" });
    expect(h.filed).toHaveLength(1);
    h.setListing({ trees: [{ ...dirtyTree, dirtyEntries: 0 }], rigWorktreeEntries: [] });
    expect((await h.service.sweepAndFile(RIG, "seat launch")).filed).toBe(true);
    expect(h.filed).toHaveLength(2);
  });

  it("nothing to tell files nothing; after a clear sweep the same leftovers coming back are told again", async () => {
    const h = harness();
    await h.service.sweepAndFile(RIG, "daemon start");
    h.setListing({ trees: [], rigWorktreeEntries: [] });
    expect(await h.service.sweepAndFile(RIG, "restore")).toMatchObject({ filed: false, reason: "nothing to tell" });
    expect(h.ledger.get(RIG)).toBe("");
    h.setListing({ trees: [dirtyTree], rigWorktreeEntries: [] });
    expect((await h.service.sweepAndFile(RIG, "restore")).filed).toBe(true);
    expect(h.filed).toHaveLength(2);
  });

  it("a filing that fails is not recorded, so the next sweep files it", async () => {
    let fail = true;
    const filed: SweepNotice[] = [];
    const h = harness({ file: (n) => { if (fail) return Promise.reject(new Error("queue down")); filed.push(n); return Promise.resolve(); } });
    h.service.request(RIG, "daemon start");
    await h.flush();
    expect(h.logs).toEqual(["worktree sweep of rig rig-1: failed: queue down"]);
    expect(h.ledger.has(RIG)).toBe(false);
    fail = false;
    expect((await h.service.sweepAndFile(RIG, "restore")).filed).toBe(true);
    expect(filed).toHaveLength(1);
  });

  it("no Chief of Staff: the notice goes to human@kernel and says why", async () => {
    const h = harness();
    h.setRecipient({ ok: false, reason: "several_roots: a, b" });
    await h.service.sweepAndFile(RIG, "daemon start");
    expect(must(h.filed[0]).destinationSession).toBe(WORKTREE_SWEEP_HUMAN);
    expect(must(h.filed[0]).body).toContain("Sent to human@kernel: the rig has no Chief of Staff by");
    expect(must(h.filed[0]).body).toContain("(several_roots: a, b)");
  });

  it("an unknown rig files nothing", async () => {
    const h = harness();
    expect(await h.service.sweepAndFile(rigId("gone"), "restore")).toMatchObject({ filed: false, reason: "no such rig" });
  });
});

describe("worktree sweep service: failures are named lines, never a thrown sweep", () => {
  it("a seat cwd that cannot be resolved, a repo that cannot be listed and an unreadable process table each name themselves", async () => {
    const h = harness({
      inventory: {
        repoOf: (cwd) => (cwd.endsWith("/b") ? Promise.reject(new Error("git timed out")) : Promise.resolve(repo)),
        list: () => Promise.reject(new Error("worktree list exited 128")),
      },
      processCwds: () => Promise.reject(new Error("EPERM")),
    });
    const out = await h.service.sweepAndFile(RIG, "daemon start");
    expect(out.filed).toBe(true);
    const body = must(h.filed[0]).body;
    expect(body).toContain("- repo /r: the worktrees could not be listed: worktree list exited 128");
    expect(body).toContain("- seat cwd /r/.workspaces/b: the repo could not be read: git timed out");
    expect(body).toContain("- the process table could not be read: EPERM");
    expect(must(h.filed[0]).summary).toContain("3 error(s)");
  });

  it("a process table that could not be read leaves no tree OWNER_STOPPED", async () => {
    const safe: WorktreeFacts = { ...dirtyTree, dirtyEntries: 0, ownerMarker: "session=x@y\n" };
    const h = harness({ processCwds: () => Promise.resolve({ ok: false, reason: "unsupported" }) });
    h.setListing({ trees: [safe], rigWorktreeEntries: [] });
    await h.service.sweepAndFile(RIG, "daemon start");
    expect(must(h.filed[0]).body).toContain("| UNREADABLE |");
    expect(must(h.filed[0]).body).not.toContain("| OWNER_STOPPED |");
  });

  it("live seats that could not be read leave no tree OWNER_STOPPED (o2ic U2 review F1)", async () => {
    const owned: WorktreeFacts = { ...dirtyTree, dirtyEntries: 0, ownerMarker: "session=dev-impl@openrig\n" };
    const h = harness({ liveSeats: () => { throw new Error("database is locked"); } });
    h.setListing({ trees: [owned], rigWorktreeEntries: [] });
    await h.service.sweepAndFile(RIG, "daemon start");
    const body = must(h.filed[0]).body;
    expect(body).toContain("| UNREADABLE |");
    expect(body).not.toContain("| OWNER_STOPPED |");
    expect(body).toContain("- the live seats could not be read: database is locked");
    // The row itself names why (o2ic U2 fix review N3), not only the error list.
    const row = body.split("\n").find((l) => l.includes("| UNREADABLE |"));
    expect(row).toContain("the live seats could not be read (database is locked), so no owner is called stopped");
  });

  it("the rigs failing to list at daemon start is logged, and start() still subscribes", () => {
    const h = harness({ rigs: () => { throw new Error("db closed"); } });
    h.service.start();
    expect(h.logs).toEqual(["worktree sweep: the rigs could not be listed at daemon start: db closed"]);
    expect(h.hasListener()).toBe(true);
  });
});

describe("worktree sweep service: absent owners", () => {
  const owned: WorktreeFacts = { ...dirtyTree, dirtyEntries: 0, ownerMarker: "session=build-old@other\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\n" };
  async function row(over: Partial<WorktreeSweepPorts> = {}, tree = owned, target: SweepRepo = repo) {
    const h = harness({ ...over, inventory: { repoOf: () => Promise.resolve(target), list: () => Promise.resolve({ trees: [tree], rigWorktreeEntries: [] }) } });
    const report = await h.service.report({ rigId: RIG, rigName: "openrig", seatCwds: ["/r/a"] });
    return { row: must(must(report.repos[0]).rows[0]), errors: report.errors };
  }

  it("marks an absent owner safe only when the removal checks pass", async () => {
    const result = await row();
    expect(result.row.cls).toBe("SAFE_TO_REMOVE");
    expect(result.row.command).toBe("rig worktree gc --repo /r --merged --older-than 24h --owner-gone --into origin/main --dry-run");
    expect(result.row.why).toContain("removal checks passed at sweep time");
  });

  it.each([
    ["node", { sessions: new Set<string>(), nodeIds: new Set(["01M8NX6AYH5V8XB1ZQJ356XVAN"]) }],
    ["session", { sessions: new Set(["build-old@other"]), nodeIds: new Set<string>() }],
  ])("retains a stopped owner found by %s", async (_label, seats) => {
    const assess = vi.fn(() => Promise.resolve([]));
    expect((await row({ existingSeats: () => seats, assessRemoval: assess })).row.cls).toBe("OWNER_STOPPED");
    expect(assess).not.toHaveBeenCalled();
  });

  it("fails closed when the owner inventory is unavailable", async () => {
    const result = await row({ existingSeats: () => { throw new Error("database unavailable"); } });
    expect(result.row.cls).toBe("UNREADABLE");
    expect(result.row.why).toContain("owner absence is unknown");
    expect(result.errors).toContain("the existing seats could not be read: database unavailable");
  });

  it("keeps a candidate if the merge target is unknown", async () => {
    const result = await row({}, owned, { ...repo, mergeTarget: null });
    expect(result.row.cls).toBe("OWNER_STOPPED");
    expect(result.row.why).toContain("no merge target is known");
  });

  it("names an invalid configured branch and never assesses its candidate", async () => {
    const assess = vi.fn(() => Promise.resolve([]));
    const result = await row({ assessRemoval: assess }, owned, { ...repo, mergeTarget: null, mergeTargetError: "openrig.integrationBranch is invalid" });
    expect(result.row.cls).toBe("OWNER_STOPPED");
    expect(result.row.why).toContain("openrig.integrationBranch is invalid");
    expect(result.row.command).toContain("none runnable: openrig.integrationBranch is invalid");
    expect(assess).not.toHaveBeenCalled();
  });

  it("keeps a candidate when removal checks find a reason", async () => {
    const result = await row({ assessRemoval: () => Promise.resolve([{ code: "not-merged", detail: "not merged" }]) });
    expect(result.row.cls).toBe("OWNER_STOPPED");
    expect(result.row.why).toContain("not merged");
  });

  it("fails closed when removal checks throw", async () => {
    const result = await row({ assessRemoval: () => Promise.reject(new Error("probe failed")) });
    expect(result.row).toMatchObject({ cls: "UNREADABLE", why: "removal checks failed: probe failed" });
  });

  it.each([
    ["missing owner", { ...owned, ownerMarker: null }, "UNKNOWN_OWNER"],
    ["unreadable owner", { ...owned, factError: "owner denied" }, "UNREADABLE"],
    ["dirty tree", { ...owned, dirtyEntries: 1 }, "DIRTY"],
  ])("does not assess a %s", async (_label, tree, cls) => {
    const assess = vi.fn(() => Promise.resolve([]));
    expect((await row({ assessRemoval: assess }, tree)).row.cls).toBe(cls);
    expect(assess).not.toHaveBeenCalled();
  });
});

describe("worktree sweep service: trigger words", () => {
  it("counts repeats", () => {
    expect(describeTriggers(["seat launch", "restore", "seat launch"])).toBe("seat launch ×2, restore");
    expect(describeTriggers([])).toBe("a request");
  });
});
