// workspaces-o2ic U2: the worktree sweep's pure core (src/domain/worktree-sweep.ts): the classes and their precedence, the owner marker, the
// escaping of on-disk text, the row cap, and the fingerprint the ledger compares.
import { describe, expect, it } from "vitest";
import {
  SWEEP_GC_NOTE, SWEEP_ROWS_MAX, classifyWorktree, escapeSweepField, extractSweepNoticeKey, normalizeSweepFingerprint, parseOwnerMarker, renderSweep, shellQuote, sweepRepo, validOwnerMarker,
  type LiveSeats, type ProcessCwds, type SweepRepo, type WorktreeFacts,
} from "../src/domain/worktree-sweep.js";
import { within } from "../src/domain/worktree/worktree-removal.js";
import { must } from "./helpers/must.js";

const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
const none: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
const noProcs: ProcessCwds = { ok: true, cwds: [] };
const marker = "session=build-impl@openrig\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\ncreated=2026-11-25T10:00:00Z\n";

function tree(over: Partial<WorktreeFacts> = {}): WorktreeFacts {
  return {
    path: "/r/.rig-worktrees/t1", prunable: false, locked: false, branch: null, head: "abc123", dirtyEntries: 0,
    ownerMarker: marker, factError: null, ...over,
  };
}

const cls = (t: WorktreeFacts, live: LiveSeats = none, procs: ProcessCwds = noProcs) => classifyWorktree(t, repo, live, procs).cls;

it("preserves unknown fingerprints and refuses incomplete notice rows", () => {
  expect(normalizeSweepFingerprint("unrecognized row")).toBe("unrecognized row");
  expect(normalizeSweepFingerprint("/w | owner | dirty | why | command")).toBe("/w | dirty");
  expect(normalizeSweepFingerprint("/w | dirty")).toBe("/w | dirty");
  const body = ["Worktree sweep of rig r after startup (now). Report only:", "path | owner | class | why | command", "/w | owner | dirty"].join("\n");
  expect(extractSweepNoticeKey(body)).toBeNull();
});


describe("worktree sweep core: one class per tree, in precedence order", () => {
  it.each([
    ["LIVE", { dirtyEntries: 0 }, { ok: true, cwds: ["/r/.rig-worktrees/t1/sub"] }],
    ["LOCKED", { locked: true }, noProcs],
    ["DIRTY", { dirtyEntries: 2 }, noProcs],
  ] as const)("keeps independently established %s when its owner marker is malformed", (expected, facts, procs) => {
    const candidate = tree({ ...facts, ownerMarker: "session=\uFFFD\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\n" });
    expect(cls(candidate, none, procs)).toBe(expected);
    expect(sweepRepo(repo, { trees: [candidate], rigWorktreeEntries: [] }, none, procs).rows[0]?.cls).toBe(expected);
  });
  it("OWNER_STOPPED only when clean, owner known and not running, and nothing inside", () => {
    expect(cls(tree())).toBe("OWNER_STOPPED");
  });

  it.each([
    ["PRUNABLE", tree({ prunable: true, dirtyEntries: null })],
    ["OUTSIDE", tree({ path: "/home/u/.openrig/rsi/build/deadbeef" })],
    ["OUTSIDE", tree({ path: "/r/.rig-worktreesX/t1" })],
    ["OUTSIDE", tree({ path: "/r/.rig-worktrees" })],
    ["LOCKED", tree({ locked: true })],
    ["UNREADABLE", tree({ dirtyEntries: null, factError: "status: boom" })],
    ["UNREADABLE", tree({ ownerMarker: null, factError: "owner marker: EACCES" })],
    ["DIRTY", tree({ dirtyEntries: 2 })],
    ["UNKNOWN_OWNER", tree({ ownerMarker: null })],
    ["UNREADABLE", tree({ ownerMarker: "created=2026-11-25T10:00:00Z\n" })],
  ] as const)("%s", (expected, t) => {
    expect(cls(t)).toBe(expected);
  });

  it("LIVE by the owner's session, by its node id, or by a process inside; a process in a sibling with a longer name is not inside", () => {
    expect(cls(tree(), { sessions: new Set(["build-impl@openrig"]), nodeIds: new Set() })).toBe("LIVE");
    expect(cls(tree(), { sessions: new Set(), nodeIds: new Set(["01M8NX6AYH5V8XB1ZQJ356XVAN"]) })).toBe("LIVE");
    expect(cls(tree({ ownerMarker: null }), none, { ok: true, cwds: ["/r/.rig-worktrees/t1/packages/daemon"] })).toBe("LIVE");
    expect(cls(tree(), none, { ok: true, cwds: ["/r/.rig-worktrees/t10"] })).toBe("OWNER_STOPPED");
  });

  it("precedence: prunable beats outside; outside beats live; live beats locked and dirty; unreadable beats dirty; dirty beats unknown owner", () => {
    const liveSeat: LiveSeats = { sessions: new Set(["build-impl@openrig"]), nodeIds: new Set() };
    expect(cls(tree({ prunable: true, path: "/elsewhere" }))).toBe("PRUNABLE");
    expect(cls(tree({ path: "/elsewhere" }), liveSeat)).toBe("OUTSIDE");
    expect(cls(tree({ locked: true, dirtyEntries: 3 }), liveSeat)).toBe("LIVE");
    expect(cls(tree({ locked: true, dirtyEntries: 3 }))).toBe("LOCKED");
    expect(cls(tree({ dirtyEntries: 1, factError: "owner marker: EACCES" }))).toBe("UNREADABLE");
    expect(cls(tree({ dirtyEntries: 1, ownerMarker: null }))).toBe("DIRTY");
  });

  it("a process table that could not be read never lets a tree be called idle", () => {
    const failed: ProcessCwds = { ok: false, reason: "EACCES" };
    const judged = classifyWorktree(tree(), repo, none, failed);
    expect(judged.cls).toBe("UNREADABLE");
    expect(judged.why).toContain("EACCES");
    expect(cls(tree({ dirtyEntries: 4 }), none, failed)).toBe("UNREADABLE");
    // A live owner is still live without the table.
    expect(cls(tree(), { sessions: new Set(["build-impl@openrig"]), nodeIds: new Set() }, failed)).toBe("LIVE");
  });
});

describe("worktree sweep core: the owner marker and paths", () => {
  it("parses the shim's three keys and ignores the rest", () => {
    expect(parseOwnerMarker(marker)).toEqual({ session: "build-impl@openrig", node: "01M8NX6AYH5V8XB1ZQJ356XVAN", created: "2026-11-25T10:00:00Z" });
    expect(parseOwnerMarker("node=n-2\nx=y\n=z\n")).toEqual({ session: null, node: "n-2", created: null });
    expect(parseOwnerMarker("")).toBeNull();
    expect(parseOwnerMarker("session=\n")).toBeNull();
  });

  it.each([
    "session=\uFFFD\n", "session=@rig\n", "session=bad name@rig\n", "node=not-a-node\n",
    "session=build-impl@rig\nnode=not-a-node\n", "session=a@r\nsession=b@r\n", "created=now\n", "broken-line\n",
  ])("rejects malformed owner evidence %s", (bad) => {
    expect(validOwnerMarker(bad)).toBe(false);
    expect(cls(tree({ ownerMarker: bad }))).toBe("UNREADABLE");
  });
  it("accepts a valid session, a valid node, and the shim's empty optional node", () => {
    expect(validOwnerMarker("session=build-impl@openrig\nnode=\n")).toBe(true);
    expect(validOwnerMarker("node=01M8NX6AYH5V8XB1ZQJ356XVAN\n")).toBe(true);
    expect(validOwnerMarker(marker)).toBe(true);
  });

  it("a stray is an entry under .rig-worktrees that is no registered tree and holds none; a nested tree's parent folder is not one", () => {
    const listing = {
      trees: [tree({ path: "/r/.rig-worktrees/a/b" }), tree({ path: "/r/.rig-worktrees/c" })],
      rigWorktreeEntries: ["/r/.rig-worktrees/a", "/r/.rig-worktrees/ab", "/r/.rig-worktrees/c", "/r/.rig-worktrees/x.log"],
    };
    const strays = sweepRepo(repo, listing, none, noProcs).rows.filter((r) => r.cls === "STRAY").map((r) => r.path);
    expect(strays).toEqual(["/r/.rig-worktrees/ab", "/r/.rig-worktrees/x.log"]);
  });

  it("inside is by segment (within, the one definition the sweep shares with the removal rule: workspaces-j98a)", () => {
    expect(within("/a/b", "/a/b")).toBe(true);
    expect(within("/a/b/", "/a/b/c")).toBe(true);
    expect(within("/a/b", "/a/bc")).toBe(false);
    expect(within("/a/b", "/a")).toBe(false);
  });
});

describe("worktree sweep core: the notice is data-safe and capped", () => {
  it("reports every PID even beyond the ordinary worktree row cap", () => {
    const trees = Array.from({ length: SWEEP_ROWS_MAX + 1 }, (_, i) => tree({ path: `/r/.rig-worktrees/p${String(i).padStart(3, "0")}`, ownerMarker: null }));
    const processes = trees.map((t, i) => ({ pid: i + 100, ppid: 1, startedAt: "time", cwd: t.path, command: "sleep" }));
    const report = { rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees, rigWorktreeEntries: [] }, none, { ok: true, cwds: processes.map((p) => p.cwd), processes })] };
    const body = renderSweep(report, "test", "time", "footer").body;
    for (const p of processes) expect(body).toContain(`pid ${String(p.pid)} parent`);
  });
  it("control characters, C1, DEL, bidi controls and the column bar are escaped; a long field is cut", () => {
    expect(escapeSweepField("a\x1b[31mb\nc\x7f\x85|d‮e")).toBe("a\\x1b[31mb\\x0ac\\x7f\\x85\\x7cd\\u{202e}e");
    expect(escapeSweepField("x".repeat(300), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("a hostile path reaches the body escaped, and its command quoted", () => {
    const evil = "/r/.rig-worktrees/a\x1b]0;pwned\x07'; rm -rf ~ #";
    const report = { rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [tree({ path: evil, ownerMarker: null })], rigWorktreeEntries: [] }, none, noProcs)] };
    const { body } = renderSweep(report, "daemon start", "2026-11-25T20:00:00.000Z", "footer");
    const raw = Array.from(body).filter((ch) => { const cp = must(ch.codePointAt(0)); return (cp < 0x20 && cp !== 0x0a) || cp === 0x7f; });
    expect(raw).toEqual([]);
    expect(body).toContain("a\\x1b]0;pwned\\x07");
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });

  it("lists every tree but the live ones, sorted by class, and caps the rows", () => {
    const trees = Array.from({ length: SWEEP_ROWS_MAX + 5 }, (_, i) => tree({ path: `/r/.rig-worktrees/t${String(i).padStart(3, "0")}`, ownerMarker: null }));
    trees.push(tree({ path: "/r/.rig-worktrees/zz-dirty", dirtyEntries: 1 }));
    trees.push(tree({ path: "/r/.rig-worktrees/live" }));
    const live: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
    const procs: ProcessCwds = { ok: true, cwds: ["/r/.rig-worktrees/live"] };
    const report = { rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees, rigWorktreeEntries: ["/r/.rig-worktrees/stray.log"] }, live, procs)] };
    const r = renderSweep(report, "daemon start", "2026-11-25T20:00:00.000Z", "footer");
    expect(r.listed).toBe(SWEEP_ROWS_MAX + 7);
    expect(r.live).toBe(1);
    const rows = r.body.split("\n").filter((l) => l.startsWith("/r/"));
    expect(rows).toHaveLength(SWEEP_ROWS_MAX);
    expect(rows[0]).toContain("| STRAY |");
    expect(rows[1]).toContain("| DIRTY |");
    expect(r.body).toContain(`… and 7 more row(s) not shown (cap ${String(SWEEP_ROWS_MAX)}).`);
    expect(r.body).not.toContain("/r/.rig-worktrees/live ");
    expect(r.summary).toBe(`openrig: worktree sweep after daemon start: ${String(SWEEP_ROWS_MAX + 7)} to look at (stray 1, dirty 1, unknown owner ${String(SWEEP_ROWS_MAX + 5)}), 1 held by a live seat`);
    // The fingerprint holds every row, the hidden ones too.
    expect(r.fingerprint.split("\n")).toHaveLength(SWEEP_ROWS_MAX + 7);
  });

  it("the fingerprint ignores the trigger, the time and the live count, and changes with a row or an error", () => {
    const base = { rigName: "openrig", errors: [] as string[], repos: [sweepRepo(repo, { trees: [tree({ dirtyEntries: 1 })], rigWorktreeEntries: [] }, none, noProcs)] };
    const a = renderSweep(base, "daemon start", "2026-11-25T20:00:00.000Z", "f1");
    const withLive = { ...base, repos: [sweepRepo(repo, { trees: [tree({ dirtyEntries: 1 }), tree({ path: "/r/.rig-worktrees/l" })] , rigWorktreeEntries: [] }, none, { ok: true, cwds: ["/r/.rig-worktrees/l"] })] };
    const b = renderSweep(withLive, "seat launch ×3", "2026-11-26T01:00:00.000Z", "f2");
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(renderSweep({ ...base, errors: ["the process table could not be read: x"] }, "t", "t", "f").fingerprint).not.toBe(a.fingerprint);
    // workspaces-ggqr: same (path + class) with different dirtyEntries keeps the same fingerprint; class change or added tree changes it.
    expect(renderSweep({ ...base, repos: [sweepRepo(repo, { trees: [tree({ dirtyEntries: 2 })], rigWorktreeEntries: [] }, none, noProcs)] }, "t", "t", "f").fingerprint).toBe(a.fingerprint);
    expect(renderSweep({ ...base, repos: [sweepRepo(repo, { trees: [tree({ dirtyEntries: 0 })], rigWorktreeEntries: [] }, none, noProcs)] }, "t", "t", "f").fingerprint).not.toBe(a.fingerprint);
  });

  it("nothing to tell: an empty fingerprint", () => {
    const r = renderSweep({ rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [tree({ path: "/r/.rig-worktrees/l" })], rigWorktreeEntries: [] }, none, { ok: true, cwds: ["/r/.rig-worktrees/l"] })] }, "t", "t", "f");
    expect(r.fingerprint).toBe("");
    expect(r.listed).toBe(0);
  });

  it("every worktree row's next command is gc's dry run for its repo, --into its origin/HEAD; a stray's is ls; no row names a removal", () => {
    const rows = sweepRepo(repo, {
      trees: [tree({ prunable: true }), tree({ path: "/o/x" }), tree({ locked: true }), tree({ dirtyEntries: 1 }), tree({ ownerMarker: null }), tree()],
      rigWorktreeEntries: ["/r/.rig-worktrees/s"],
    }, none, noProcs).rows;
    expect(rows.map((r) => [r.cls, r.command])).toEqual([
      ["PRUNABLE", "rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run"],
      ["OUTSIDE", "rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run"],
      ["LOCKED", "rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run"],
      ["DIRTY", "rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run"],
      ["UNKNOWN_OWNER", "rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run"],
      ["OWNER_STOPPED", "rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run"],
      ["STRAY", "ls -la /r/.rig-worktrees/s"],
    ]);
    expect(rows.some((r) => /\b(remove|prune|--apply|rm)\b/.test(r.command))).toBe(false);
    expect(must(sweepRepo({ commonDir: "/a b/.git", mainWorktree: "/a b", mergeTarget: "up stream/x" }, { trees: [tree({ path: "/a b/.rig-worktrees/t" })], rigWorktreeEntries: [] }, none, noProcs).rows[0]).command)
      .toBe("rig worktree gc --repo '/a b' --merged --older-than 24h --into 'up stream/x' --dry-run");
    expect(must(rows[5]).owner).toBe("build-impl@openrig, node 01M8NX6AYH5V8XB1ZQJ356XVAN, since 2026-11-25T10:00:00Z");
  });

  // verify-qa F3: gc with no --into in a repo with no origin/HEAD exits 1 ("cannot determine the merge target"), so no command is printed there.
  // workspaces-2kk9 U2: the notice says once how gc's dry run marks and how to remove; a stray-only notice names no gc.
  it("a notice with a gc row carries the gc note once, outside the fingerprint; a stray-only notice has none", () => {
    const withGc = renderSweep({ rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [tree(), tree({ path: "/r/.rig-worktrees/d", dirtyEntries: 1 })], rigWorktreeEntries: [] }, none, noProcs)] }, "seat removed", "t", "footer");
    const lines = withGc.body.split("\n");
    expect(lines.filter((l) => l === SWEEP_GC_NOTE)).toHaveLength(1);
    expect(lines.indexOf(SWEEP_GC_NOTE)).toBeGreaterThan(lines.indexOf("path | owner | class | why | command"));
    expect(lines.indexOf(SWEEP_GC_NOTE)).toBeLessThan(lines.indexOf("footer"));
    expect(SWEEP_GC_NOTE).toContain("REMOVE or KEEP, with the reason for each KEEP, and removes nothing");
    // verify-qa2 F1/F2: a REMOVE line has no reason, and a removal run re-checks every tree rather than replaying the preview.
    expect(SWEEP_GC_NOTE).toContain("without --dry-run checks every tree again and removes those it then finds removable");
    expect(SWEEP_GC_NOTE).not.toMatch(/exactly|each with its reason/);
    expect(SWEEP_GC_NOTE).toContain("never --force");
    expect(SWEEP_GC_NOTE).toContain("configured repository integration branch, or origin/HEAD when none is configured");
    expect(withGc.fingerprint.includes(SWEEP_GC_NOTE)).toBe(false);
    // Every class but a stray names gc: a notice whose one row is DIRTY (its owner may be live elsewhere) carries the note too.
    const dirtyOnly = renderSweep({ rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [tree({ dirtyEntries: 1 })], rigWorktreeEntries: [] }, none, noProcs)] }, "seat removed", "t", "footer");
    expect(dirtyOnly.listed).toBe(1);
    expect(dirtyOnly.body.split("\n").filter((l) => l === SWEEP_GC_NOTE)).toHaveLength(1);
    const strayOnly = renderSweep({ rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [], rigWorktreeEntries: ["/r/.rig-worktrees/s"] }, none, noProcs)] }, "seat removed", "t", "footer");
    expect(strayOnly.listed).toBe(1);
    expect(strayOnly.body).not.toContain(SWEEP_GC_NOTE);
    expect(strayOnly.body).not.toContain("worktree gc");
    const empty = renderSweep({ rigName: "openrig", errors: [], repos: [sweepRepo(repo, { trees: [], rigWorktreeEntries: [] }, none, noProcs)] }, "seat removed", "t", "footer");
    expect(empty.body).not.toContain(SWEEP_GC_NOTE);
  });

  it("a repo with no origin/HEAD: the row names no runnable command, says why, and how to name a target", () => {
    const rows = sweepRepo({ ...repo, mergeTarget: null }, { trees: [tree(), tree({ dirtyEntries: 1 })], rigWorktreeEntries: ["/r/.rig-worktrees/s"] }, none, noProcs).rows;
    const NONE = 'none runnable: the repo has no origin/HEAD and OpenRig records no integration branch, so no merge target can be named; '
      + 'add --into <branch> to "rig worktree gc --repo /r --merged --older-than 24h --dry-run"';
    expect(rows.map((r) => [r.cls, r.command])).toEqual([["OWNER_STOPPED", NONE], ["DIRTY", NONE], ["STRAY", "ls -la /r/.rig-worktrees/s"]]);
  });
});
