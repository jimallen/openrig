// workspaces-hcp4: the gc use case of seat worktree placement (domain/worktree/worktree-gc.ts), driven through in-memory fakes of its three ports.
// The rule: a tree is in scope only when it sits surely inside the canonical <main>/.rig-worktrees and its registered path is its canonical
// path; it is removable when the placement rule (removalKeepReasons) finds nothing, except that "not-merged" is lifted when every commit is
// patch-equivalent on the target; and only when every commit stays reachable from a surviving ref. With apply, each removable tree is read
// and judged again just before the remove; a tree that changed is kept. Without apply the remover is never asked.
import { describe, expect, it } from "vitest";
import {
  collectMergedWorktrees, evaluateOwnerPresence, gcKeepReasons, scopeKeepReasons, ownerScopeOf, ownerScopeOfSelf, seatMatchesSelf, seatOwnsTree,
  type DaemonSeatInventorySnapshot, type GcInventory, type GcListedTree, type GcPolicy, type GcTreeFacts, type SelfSeatIdentity, type WorktreeGcPorts,
} from "../src/domain/worktree/worktree-gc.js";
import type { WorktreeRemovalFacts } from "../src/domain/worktree/worktree-removal.js";
import { must } from "./helpers/must.js";

const MAIN = "/w/repo";
const RIG = "/w/repo/.rig-worktrees";
const tree = (name: string, over: Partial<GcListedTree> = {}): GcListedTree =>
  ({ registeredPath: `${RIG}/${name}`, realPath: { ok: true, value: `${RIG}/${name}` }, branch: name, head: "c0ffee", ...over });
const inventory = (trees: GcListedTree[], over: Partial<GcInventory> = {}): GcInventory =>
  ({ mainRealPath: MAIN, rigWorktrees: { registeredPath: RIG, realPath: { ok: true, value: RIG } }, trees, ...over });

function removal(realPath: string): WorktreeRemovalFacts {
  return {
    realPath, locked: null, mainRealPath: MAIN, otherWorktreeRealPaths: [],
    directory: { present: {
      processCwds: { ok: true, value: ["/elsewhere"] }, unplaced: { ok: true, value: [] },
      status: { changedPaths: 0, error: null },
      ignored: { files: [], packageJsonDirs: [], nestedRepos: [], error: null },
      indexEntries: { ok: true, value: [] },
      gitDir: { ok: true, value: { operations: [], activity: { ms: 0, error: null } } },
      merge: "merged",
    } },
  };
}
function facts(realPath: string, over: { merge?: "merged" | "not-merged"; changedPaths?: number; patch?: GcTreeFacts["patchEquivalent"]; reach?: GcTreeFacts["reachableFromSurvivingRef"] } = {}): GcTreeFacts {
  const r = removal(realPath);
  if ("present" in r.directory) {
    if (over.merge) r.directory.present.merge = over.merge;
    if (over.changedPaths) r.directory.present.status = { changedPaths: over.changedPaths, error: null };
  }
  return { removal: r, patchEquivalent: over.patch ?? { ok: true, value: true }, reachableFromSurvivingRef: over.reach ?? { ok: true, value: true } };
}
const POLICY: GcPolicy = { mergeTarget: "origin/main", olderThanMs: 86_400_000, nowMs: 10 * 86_400_000, apply: true };

/** Fakes that record every call. `reads` gives the facts for each successive read of a tree (the last one repeats). */
function ports(inv: GcInventory | { error: string }, reads: Record<string, GcTreeFacts[]>, refuse: string[] = []) {
  const calls = { list: 0, read: [] as string[], remove: [] as string[] };
  const p: WorktreeGcPorts = {
    ownerPresence: { check: () => Promise.resolve({ ok: true, present: false }) },
    inventory: { list: () => { calls.list++; return Promise.resolve("error" in inv ? { ok: false as const, error: inv.error } : { ok: true as const, value: inv }); } },
    facts: { read: (t) => {
      calls.read.push(t.registeredPath);
      const seq = reads[t.registeredPath];
      if (!seq) return Promise.reject(new Error(`unexpected read of ${t.registeredPath}`));
      const n = calls.read.filter((x) => x === t.registeredPath).length;
      return Promise.resolve(must(seq[Math.min(n, seq.length) - 1]));
    } },
    remover: { remove: (t) => {
      calls.remove.push(t.registeredPath);
      return Promise.resolve(refuse.includes(t.registeredPath) ? { ok: false as const, error: "fatal: refused" } : { ok: true as const, value: undefined });
    } },
  };
  return { p, calls };
}
const codes = (r: { code: string }[]): string[] => r.map((x) => x.code);

describe("workspaces-2kk9: owner presence at removal", () => {
  it("keeps patch-equivalent non-ancestors in owner-gone mode while retaining ordinary gc behavior", async () => {
    const t = tree("patch-equivalent");
    const f = facts(t.registeredPath, { merge: "not-merged" });
    const h = ports(inventory([t]), { [t.registeredPath]: [f] });
    expect((await collectMergedWorktrees(h.p, { ...POLICY, ownerGone: true })).worktrees[0]?.reasons.map((r) => r.code)).toContain("not-merged");
    expect((await collectMergedWorktrees(h.p, POLICY)).worktrees[0]?.outcome).toBe("removed");
  });
  it("enforces the 24-hour floor in owner-gone mode but honors shorter ordinary gc ages", async () => {
    const t = tree("recent");
    const f = facts(t.registeredPath);
    if ("present" in f.removal.directory) f.removal.directory.present.gitDir = { ok: true, value: { operations: [], activity: { ms: POLICY.nowMs - 3_600_000, error: null } } };
    const h = ports(inventory([t]), { [t.registeredPath]: [f] });
    const policy = { ...POLICY, olderThanMs: 1_000 };
    expect((await collectMergedWorktrees(h.p, { ...policy, ownerGone: true })).worktrees[0]?.reasons.map((r) => r.code)).toContain("too-recent");
    expect((await collectMergedWorktrees(h.p, policy)).worktrees[0]?.outcome).toBe("removed");
  });
  it("keeps a tree when its previously absent owner appears before removal", async () => {
    const t = tree("returned", { ownerMarker: { ok: true, value: "session=build-gone@rig\n" } });
    const { p, calls } = ports(inventory([t]), { [t.registeredPath]: [facts(t.registeredPath)] });
    let checks = 0;
    const withOwner = { ...p, ownerPresence: { check: () => Promise.resolve(++checks === 1 ? { ok: true as const, present: false } : { ok: true as const, present: true }) } };
    const result = await collectMergedWorktrees(withOwner, { ...POLICY, ownerGone: true });
    expect(calls.remove).toEqual([]);
    expect(result.worktrees[0]?.outcome).toBe("kept");
    expect(checks).toBe(2);
  });
  it.each(["present", "unavailable", "throws"] as const)("keeps a tree when owner evidence is %s", async (kind) => {
    const t = tree(kind, { ownerMarker: { ok: true, value: "session=build-gone@rig\n" } });
    const { p, calls } = ports(inventory([t]), { [t.registeredPath]: [facts(t.registeredPath)] });
    const ownerPresence = { check: () => kind === "throws" ? Promise.reject(new Error("inventory unavailable"))
      : Promise.resolve(kind === "present" ? { ok: true as const, present: true } : { ok: false as const, error: "inventory unavailable" }) };
    const result = await collectMergedWorktrees({ ...p, ownerPresence }, { ...POLICY, ownerGone: true });
    expect(result.worktrees[0]?.outcome).toBe("kept");
    expect(calls.remove).toEqual([]);
    expect(result.worktrees[0]?.reasons[0]?.code).toBe(kind === "present" ? "owner-present" : "owner-unreadable");
  });
});

describe("workspaces-hcp4: the scope rule", () => {
  it("keeps a tree that is not surely inside .rig-worktrees, the .rig-worktrees root itself, and a tree not at its canonical path", () => {
    const inv = inventory([]);
    expect(codes(scopeKeepReasons(tree("x", { registeredPath: "/w/other/x", realPath: { ok: true, value: "/w/other/x" } }), inv))).toEqual(["outside-rig-worktrees"]);
    expect(codes(scopeKeepReasons(tree("x", { registeredPath: `${RIG}/../x`, realPath: { ok: true, value: "/w/repo/x" } }), inv))).toEqual(["outside-rig-worktrees"]);
    expect(codes(scopeKeepReasons(tree("x", { registeredPath: RIG, realPath: { ok: true, value: RIG } }), inv))).toEqual(["outside-rig-worktrees"]);
    expect(codes(scopeKeepReasons(tree("x", { realPath: { ok: true, value: "/w/moved/x" } }), inv))).toEqual(["symlinked-path"]);
    expect(codes(scopeKeepReasons(tree("x", { realPath: { ok: false, error: "EACCES" } }), inv))).toEqual(["symlinked-path"]);
    expect(codes(scopeKeepReasons(tree("x"), inv))).toEqual([]);
  });

  it("keeps every tree when .rig-worktrees itself is a symlink or cannot be resolved", () => {
    expect(codes(scopeKeepReasons(tree("x"), inventory([], { rigWorktrees: { registeredPath: RIG, realPath: { ok: true, value: "/w/elsewhere" } } })))).toEqual(["symlinked-path"]);
    expect(codes(scopeKeepReasons(tree("x"), inventory([], { rigWorktrees: { registeredPath: RIG, realPath: { ok: false, error: "ENOENT" } } })))).toEqual(["symlinked-path"]);
  });
});

describe("workspaces-hcp4: the merge proof and reachability", () => {
  it("lifts not-merged only when every commit is patch-equivalent; a failed check keeps the tree", () => {
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { merge: "not-merged", patch: { ok: true, value: true } }), POLICY))).toEqual([]);
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { merge: "not-merged", patch: { ok: true, value: false } }), POLICY))).toEqual(["not-merged"]);
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { merge: "not-merged", patch: { ok: false, error: "git cherry failed" } }), POLICY))).toEqual(["not-merged", "patch-check-failed"]);
  });

  it("keeps a tree whose commits no surviving ref would reach, or whose reachability could not be read", () => {
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { reach: { ok: true, value: false } }), POLICY))).toEqual(["unreachable-after-removal"]);
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { reach: { ok: false, error: "for-each-ref failed" } }), POLICY))).toEqual(["reachability-unreadable"]);
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { merge: "not-merged", patch: { ok: true, value: true }, reach: { ok: true, value: false } }), POLICY))).toEqual(["unreachable-after-removal"]);
  });

  it("keeps the placement rule's own reasons", () => {
    expect(codes(gcKeepReasons(facts(`${RIG}/x`, { changedPaths: 2 }), POLICY))).toEqual(["uncommitted-changes"]);
  });
});

describe("workspaces-hcp4: collectMergedWorktrees", () => {
  it("reads no facts and removes nothing for a tree out of scope", async () => {
    const out = tree("x", { registeredPath: "/w/other/x", realPath: { ok: true, value: "/w/other/x" } });
    const { p, calls } = ports(inventory([out]), {});
    const report = await collectMergedWorktrees(p, POLICY);
    expect(report.worktrees.map((w) => [w.path, w.outcome, codes(w.reasons)])).toEqual([["/w/other/x", "kept", ["outside-rig-worktrees"]]]);
    expect(calls.read).toEqual([]);
    expect(calls.remove).toEqual([]);
  });

  it("without apply, reports would-remove and never asks the remover", async () => {
    const t = tree("done");
    const { p, calls } = ports(inventory([t]), { [t.registeredPath]: [facts(t.registeredPath)] });
    const report = await collectMergedWorktrees(p, { ...POLICY, apply: false });
    expect(report.worktrees.map((w) => w.outcome)).toEqual(["would-remove"]);
    expect(calls.read).toEqual([t.registeredPath]);
    expect(calls.remove).toEqual([]);
  });

  it("with apply, reads the tree again just before the remove, and removes it once when it is unchanged", async () => {
    const t = tree("done");
    const { p, calls } = ports(inventory([t]), { [t.registeredPath]: [facts(t.registeredPath)] });
    const report = await collectMergedWorktrees(p, POLICY);
    expect(report.worktrees.map((w) => [w.outcome, codes(w.reasons)])).toEqual([["removed", []]]);
    expect(calls.read).toEqual([t.registeredPath, t.registeredPath]);
    expect(calls.remove).toEqual([t.registeredPath]);
  });

  it("keeps a tree that changed between the check and the remove (the race), naming what changed, and never asks the remover", async () => {
    const dirty = tree("dirty");
    const busy = tree("busy");
    const busyFacts = facts(busy.registeredPath);
    if ("present" in busyFacts.removal.directory) busyFacts.removal.directory.present.processCwds = { ok: true, value: [`${busy.registeredPath}/sub`] };
    const { p, calls } = ports(inventory([dirty, busy]), {
      [dirty.registeredPath]: [facts(dirty.registeredPath), facts(dirty.registeredPath, { changedPaths: 1 })],
      [busy.registeredPath]: [facts(busy.registeredPath), busyFacts],
    });
    const report = await collectMergedWorktrees(p, POLICY);
    expect(report.worktrees.map((w) => [w.path, w.outcome, codes(w.reasons)])).toEqual([
      [dirty.registeredPath, "kept", ["changed-since-check", "uncommitted-changes"]],
      [busy.registeredPath, "kept", ["changed-since-check", "in-use"]],
    ]);
    expect(calls.remove).toEqual([]);
  });

  it("keeps a tree the remover refused, with its error", async () => {
    const t = tree("done");
    const { p } = ports(inventory([t]), { [t.registeredPath]: [facts(t.registeredPath)] }, [t.registeredPath]);
    const report = await collectMergedWorktrees(p, POLICY);
    expect(report.worktrees.map((w) => [w.outcome, w.reasons])).toEqual([["kept", [{ code: "remove-refused", detail: "fatal: refused" }]]]);
  });

  it("an unreadable inventory is the report's error; nothing is read or removed", async () => {
    const { p, calls } = ports({ error: "not a git repository" }, {});
    const report = await collectMergedWorktrees(p, POLICY);
    expect(report.error).toBe("not a git repository");
    expect(report.worktrees).toEqual([]);
    expect(calls.read).toEqual([]);
    expect(calls.remove).toEqual([]);
  });
});

// workspaces-2kk9 U3: `--owner <seat>` narrows gc to the trees whose owner marker (the shim's: session=, node=, created=) names the seat by its
// session name or node id. Every other tree is out of the report and is never read or removed; a marker that could not be read keeps its tree,
// with the reason, so a failed read never reads as "not mine".
describe("workspaces-2kk9 U3: the owner filter", () => {
  const SEAT = "build-arch@openrig";
  const NODE = "01M9SANDG1A5NPA229EWDYJDX1";
  const marker = (session: string, node: string): { ok: true; value: string } => ({ ok: true, value: `session=${session}\nnode=${node}\ncreated=2026-12-01T00:00:00Z\n` });

  it("a tree is the seat's when its marker names the seat's session or its node id; no marker, another seat or an empty marker is not", () => {
    expect(seatOwnsTree(marker(SEAT, "01M8NX6AYH5V8XB1ZQJ356XVAN"), SEAT)).toEqual({ owned: true });
    expect(seatOwnsTree(marker("build-impl@openrig", NODE), NODE)).toEqual({ owned: true });
    expect(seatOwnsTree(marker("build-impl@openrig", "01M8NX6AYH5V8XB1ZQJ356XVAN"), SEAT)).toEqual({ owned: false });
    expect(seatOwnsTree({ ok: true, value: null }, SEAT)).toEqual({ owned: false });
    expect(seatOwnsTree({ ok: true, value: "created=2026-12-01T00:00:00Z\n" }, SEAT)).toEqual({ owned: false });
    // A prefix or the seat's rig-less name is another seat.
    expect(seatOwnsTree(marker("build-arch@openrig2", "01M8NX6AYH5V8XB1ZQJ356XVAN"), SEAT)).toEqual({ owned: false });
    expect(seatOwnsTree(marker(SEAT, "01M8NX6AYH5V8XB1ZQJ356XVAN"), "build-arch")).toEqual({ owned: false });
    expect(seatOwnsTree({ ok: true, value: `session=${SEAT}\nsession=${SEAT}\n` }, SEAT)).toEqual({ unreadable: "owner marker is malformed" });
    expect(seatOwnsTree({ ok: false, error: "EACCES" }, SEAT)).toEqual({ unreadable: "EACCES" });
  });

  it("ownerScopeOf is the one rule gc and sweep apply: judge the seat's tree, leave out the rest, keep an unreadable or unread one with the reason", () => {
    expect(ownerScopeOf(marker(SEAT, "01M8NX6AYH5V8XB1ZQJ356XVAN"), SEAT)).toEqual({ scope: "judge" });
    expect(ownerScopeOf(marker("build-impl@openrig", "01M7HTSQR0V2RY1TF6NW9NJ7PG"), SEAT)).toEqual({ scope: "out" });
    expect(ownerScopeOf({ ok: true, value: null }, SEAT)).toEqual({ scope: "out" });
    expect(ownerScopeOf({ ok: false, error: "EACCES" }, SEAT)).toEqual({ scope: "kept", reason: { code: "owner-unreadable", detail: `its owner marker could not be read, so whether ${SEAT} owns it is unknown: EACCES` } });
    expect(ownerScopeOf(undefined, SEAT)).toEqual({ scope: "kept", reason: { code: "owner-unreadable", detail: `its owner marker could not be read, so whether ${SEAT} owns it is unknown: the inventory read no owner marker` } });
  });

  it("with apply, judges and removes only the seat's trees; another seat's and an unmarked tree are neither reported, read nor removed", async () => {
    const inv = inventory([
      tree("mine", { ownerMarker: marker(SEAT, "01M8NX6AYH5V8XB1ZQJ356XVAN") }),
      tree("mine-by-node", { ownerMarker: marker("old-name@openrig", NODE) }),
      tree("theirs", { ownerMarker: marker("build-impl@openrig", "01M7HTSQR0V2RY1TF6NW9NJ7PG") }),
      tree("unmarked", { ownerMarker: { ok: true, value: null } }),
    ]);
    const all = Object.fromEntries(["mine", "mine-by-node", "theirs", "unmarked"].map((n) => [`${RIG}/${n}`, [facts(`${RIG}/${n}`)]]));
    const { p, calls } = ports(inv, all);
    const r = await collectMergedWorktrees(p, { ...POLICY, owner: SEAT });
    expect(r.worktrees.map((w) => [w.path, w.outcome])).toEqual([[`${RIG}/mine`, "removed"]]);
    expect(calls.remove).toEqual([`${RIG}/mine`]);
    expect(calls.read.filter((x) => !x.endsWith("/mine"))).toEqual([]);
    const byNode = await collectMergedWorktrees(ports(inv, all).p, { ...POLICY, owner: NODE, apply: false });
    expect(byNode.worktrees.map((w) => [w.path, w.outcome])).toEqual([[`${RIG}/mine-by-node`, "would-remove"]]);
  });

  it("a marker that could not be read, or was not read at all, keeps its tree with the reason: never judged, never removed", async () => {
    const inv = inventory([tree("locked-out", { ownerMarker: { ok: false, error: "EACCES: permission denied" } }), tree("unread")]);
    const { p, calls } = ports(inv, {});
    const r = await collectMergedWorktrees(p, { ...POLICY, owner: SEAT });
    expect(r.worktrees.map((w) => [w.path, w.outcome, codes(w.reasons)])).toEqual([
      [`${RIG}/locked-out`, "kept", ["owner-unreadable"]],
      [`${RIG}/unread`, "kept", ["owner-unreadable"]],
    ]);
    expect(must(must(r.worktrees[0]).reasons[0]).detail).toContain(`whether ${SEAT} owns it is unknown: EACCES: permission denied`);
    expect(must(must(r.worktrees[1]).reasons[0]).detail).toContain("the inventory read no owner marker");
    expect(calls).toMatchObject({ read: [], remove: [] });
  });

  it("control: without an owner, every listed tree is judged whatever its marker says", async () => {
    const inv = inventory([tree("theirs", { ownerMarker: marker("build-impl@openrig", "01M7HTSQR0V2RY1TF6NW9NJ7PG") }), tree("unmarked")]);
    const { p, calls } = ports(inv, { [`${RIG}/theirs`]: [facts(`${RIG}/theirs`)], [`${RIG}/unmarked`]: [facts(`${RIG}/unmarked`)] });
    const r = await collectMergedWorktrees(p, POLICY);
    expect(r.worktrees.map((w) => w.outcome)).toEqual(["removed", "removed"]);
    expect(calls.remove).toEqual([`${RIG}/theirs`, `${RIG}/unmarked`]);
  });
});

describe("workspaces-re00: --self domain rules (evaluateOwnerPresence, seatMatchesSelf, collectMergedWorktrees)", () => {
  const NODE_SELF = "01J00000000000000000000002";
  const NODE_OTHER = "01J00000000000000000000001";
  const NODE_DEPARTED = "01J00000000000000000000009";
  const SELF: SelfSeatIdentity = { session: "build-impl2@openrig", nodeId: NODE_SELF };
  const LIVE_SEATS: DaemonSeatInventorySnapshot = {
    sessions: ["build-impl@openrig", "build-impl2@openrig"],
    nodeIds: [NODE_OTHER, NODE_SELF],
  };
  const VERIFIED_SELF_SEATS: DaemonSeatInventorySnapshot = {
    ...LIVE_SEATS,
    caller: { verified: true, session: "build-impl2@openrig", nodeId: NODE_SELF },
  };
  const mk = (session: string, node: string): { ok: true; value: string } => ({
    ok: true,
    value: `session=${session}\nnode=${node}\ncreated=2026-12-01T00:00:00Z\n`,
  });

  it("evaluateOwnerPresence lifts owner-present ONLY when the marker names self and no other live seat", () => {
    // Own live tree (same session + same node) -> allowed (present: false)
    expect(evaluateOwnerPresence(mk("build-impl2@openrig", NODE_SELF), { ok: true, value: VERIFIED_SELF_SEATS }, SELF))
      .toEqual({ ok: true, present: false });
    // Own older-tenure tree (same session + departed node not in live nodeIds) -> allowed (present: false)
    expect(evaluateOwnerPresence(mk("build-impl2@openrig", NODE_DEPARTED), { ok: true, value: VERIFIED_SELF_SEATS }, SELF))
      .toEqual({ ok: true, present: false });
    // Another live seat's tree -> blocked (present: true)
    expect(evaluateOwnerPresence(mk("build-impl@openrig", NODE_OTHER), { ok: true, value: VERIFIED_SELF_SEATS }, SELF))
      .toEqual({ ok: true, present: true });
    // Another DEPARTED seat's tree -> STILL blocked under --self (never authorizes removing a non-self tree)
    expect(evaluateOwnerPresence(mk("gone-seat@openrig", NODE_DEPARTED), { ok: true, value: VERIFIED_SELF_SEATS }, SELF))
      .toEqual({ ok: true, present: true });
    // Split marker: self's session + ANOTHER live node -> blocked (present: true)
    expect(evaluateOwnerPresence(mk("build-impl2@openrig", NODE_OTHER), { ok: true, value: VERIFIED_SELF_SEATS }, SELF))
      .toEqual({ ok: true, present: true });
    // Split marker: another live session + self's node -> blocked (present: true)
    expect(evaluateOwnerPresence(mk("build-impl@openrig", NODE_SELF), { ok: true, value: VERIFIED_SELF_SEATS }, SELF))
      .toEqual({ ok: true, present: true });
    // Without self: own live tree stays blocked (present: true)
    expect(evaluateOwnerPresence(mk("build-impl2@openrig", NODE_SELF), { ok: true, value: LIVE_SEATS }))
      .toEqual({ ok: true, present: true });
    // Daemon inventory unavailable -> fails closed even with self
    expect(evaluateOwnerPresence(mk("build-impl2@openrig", NODE_SELF), { ok: false, error: "daemon down" }, SELF))
      .toEqual({ ok: false, error: "daemon down" });
  });

  it("evaluateOwnerPresence fails closed on invalid or mismatched daemon-certified caller credential", () => {
    const marker = mk("build-impl2@openrig", NODE_SELF);
    // Valid matching credential -> allowed
    expect(evaluateOwnerPresence(marker, { ok: true, value: { ...LIVE_SEATS, caller: { verified: true, session: "build-impl2@openrig", nodeId: NODE_SELF } } }, SELF))
      .toEqual({ ok: true, present: false });
    // Spoofed session-only self against another seat's verified credential -> fails closed
    const mismatchSessionOnly = evaluateOwnerPresence(
      marker,
      { ok: true, value: { ...LIVE_SEATS, caller: { verified: true, session: "build-impl@openrig", nodeId: NODE_SELF } } },
      { session: "build-impl2@openrig", nodeId: null },
    );
    expect(mismatchSessionOnly.ok).toBe(false);
    // Spoofed nodeId-only self against another seat's verified credential -> fails closed
    const mismatchNodeOnly = evaluateOwnerPresence(
      marker,
      { ok: true, value: { ...LIVE_SEATS, caller: { verified: true, session: "build-impl2@openrig", nodeId: NODE_OTHER } } },
      { session: null, nodeId: NODE_SELF },
    );
    expect(mismatchNodeOnly.ok).toBe(false);
    // Revoked/stale/unknown credential -> fails closed
    const revoked = evaluateOwnerPresence(marker, { ok: true, value: { ...LIVE_SEATS, caller: { verified: false, reason: "revoked" } } }, SELF);
    expect(revoked.ok).toBe(false);
    // F1 regression: absent credential (caller undefined) -> MUST fail closed (never trust env alone)
    const absent = evaluateOwnerPresence(marker, { ok: true, value: LIVE_SEATS }, SELF);
    expect(absent.ok).toBe(false);
  });

  it("seatMatchesSelf and ownerScopeOfSelf reject explicit cross-seat sessions, unmarked trees, and unreadable markers", () => {
    expect(seatMatchesSelf(mk("build-impl2@openrig", NODE_SELF), SELF)).toEqual({ owned: true });
    expect(seatMatchesSelf(mk("build-impl@openrig", NODE_SELF), SELF)).toEqual({ owned: false });
    expect(seatMatchesSelf({ ok: true, value: null }, SELF)).toEqual({ owned: false });
    expect(ownerScopeOfSelf({ ok: false, error: "EACCES" }, SELF).scope).toBe("kept");
    expect(ownerScopeOfSelf({ ok: true, value: "session=@bad\n" }, SELF).scope).toBe("kept");
  });

  it("collectMergedWorktrees enforces mutual exclusion of self with owner/ownerGone and empty self", async () => {
    const { p, calls } = ports(inventory([tree("a")]), {});
    expect((await collectMergedWorktrees(p, { ...POLICY, self: SELF, ownerGone: true })).error).toContain("--owner-gone");
    expect((await collectMergedWorktrees(p, { ...POLICY, self: SELF, owner: "build-impl@openrig" })).error).toContain("--owner");
    expect((await collectMergedWorktrees(p, { ...POLICY, self: { session: null, nodeId: null } })).error).toContain("session name or node id");
    expect(calls.list).toBe(0);
    expect(calls.remove).toEqual([]);
  });
});

describe("workspaces-cbpmh: a removed seat's session name answered only by a same-named archived rig", () => {
  const ARCHIVED = "01M89ZMRB3VVPHT4XEC5TVJDJH"; // the archived rig's verify.sec
  const REMOVED = "01M9WDEK13B35YM5RCB02VQGAH"; // the live rig's verify.sec, removed
  const LIVE = "01MA48E8MFT05N7TP6VFEKSJVC";
  const SEATS: DaemonSeatInventorySnapshot = {
    sessions: ["verify-sec@openrig", "build-impl@openrig"], nodeIds: [ARCHIVED, LIVE], activeRigSessions: ["build-impl@openrig"],
  };
  const marker = (...lines: string[]): { ok: true; value: string } => ({ ok: true, value: lines.join("\n") + "\n" });
  it.each([
    { row: "removed node, name only in an archived rig: absent", m: ["session=verify-sec@openrig", `node=${REMOVED}`], present: false },
    { row: "the archived seat's own node: present", m: ["session=verify-sec@openrig", `node=${ARCHIVED}`], present: true },
    { row: "a name-only marker keeps the name rule: present", m: ["session=verify-sec@openrig"], present: true },
    { row: "removed node, name answered by a live rig: present", m: ["session=build-impl@openrig", `node=${REMOVED}`], present: true },
    { row: "a node-only marker of a removed node: absent", m: [`node=${REMOVED}`], present: false },
    { row: "a node-only marker of an archived node: present", m: [`node=${ARCHIVED}`], present: true },
  ])("$row", ({ m, present }) => {
    expect(evaluateOwnerPresence(marker(...m), { ok: true, value: SEATS })).toEqual({ ok: true, present });
  });
  it("an inventory without activeRigSessions (an older daemon) keeps every name answering", () => {
    const older: DaemonSeatInventorySnapshot = { sessions: SEATS.sessions, nodeIds: SEATS.nodeIds };
    expect(evaluateOwnerPresence(marker("session=verify-sec@openrig", `node=${REMOVED}`), { ok: true, value: older }))
      .toEqual({ ok: true, present: true });
  });
});
