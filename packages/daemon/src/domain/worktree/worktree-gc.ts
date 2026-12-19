// workspaces-hcp4: `rig worktree gc`, the opt-in removal of merged seat worktrees. Bounded context: seat worktree placement, beside the
// removal rule (worktree-removal.ts) it is built on and the sweep report (worktree-sweep.ts).
//
// PURE, apart from the use case's calls to its three outbound ports: nothing here runs git, reads the file system or the process table, or
// removes anything. The inventory port lists one repo's linked worktrees; the facts port reads one tree; the remover port removes one tree
// the way git does (`git worktree remove` without --force), so git's own refusal of a dirty or locked tree stays a second guard.
//
// The rule (threat line and rulings Q1-Q3, CoS 2026-12-02, on the bead), on top of removalKeepReasons:
//  - Scope: a tree is a candidate only when its registered path is its canonical path and lies surely inside the canonical
//    <main checkout>/.rig-worktrees, and that directory is itself at its canonical path. Anything else is KEPT before its facts are read,
//    so gc never follows a symlink out of .rig-worktrees and never reaches another place through one.
//  - Merged: HEAD is an ancestor of the target (the placement rule's merge fact), or every commit of HEAD is patch-equivalent on it.
//  - Reachable: every commit stays reachable from a ref that survives the removal (its own branch, which gc never deletes, or another ref).
//    A detached HEAD that no other ref reaches is KEPT: removing the worktree deletes its HEAD and reflog.
//  - The race: with apply, each tree judged removable is read and judged again just before the remove; any reason then keeps it.
// Every fact that could not be read keeps the tree, with its reason.

import { removalKeepReasons, surelyWithin, type KeepCode, type KeepReason, type Read, type RemovalPolicy, type WorktreeRemovalFacts } from "./worktree-removal.js";
import { parseOwnerMarker, validOwnerMarker } from "../worktree-sweep.js";

export type GcKeepCode =
  | KeepCode
  | "outside-rig-worktrees"
  | "symlinked-path"
  | "patch-check-failed"
  | "unreachable-after-removal"
  | "reachability-unreadable"
  | "changed-since-check";

export interface GcKeepReason {
  code: GcKeepCode;
  detail: string;
}

/** One linked worktree as the inventory listed it. */
export interface GcListedTree {
  /** The path git has registered for the tree. */
  registeredPath: string;
  /** That path resolved through every symlink, or why it could not be. */
  realPath: Read<string>;
  /** The branch checked out there, or null when HEAD is detached. */
  branch: string | null;
  head: string | null;
  /** The text of the tree's owner marker, null when it has none, or why it could not be read. Read only when the policy names an owner. */
  ownerMarker?: Read<string | null>;
}

/** One repo's linked worktrees and where its .rig-worktrees directory is. */
export interface GcInventory {
  mainRealPath: string;
  /** <main checkout>/.rig-worktrees as written, and resolved. */
  rigWorktrees: { registeredPath: string; realPath: Read<string> };
  trees: readonly GcListedTree[];
}

/** Everything the rule needs about one tree in scope. */
export interface GcTreeFacts {
  /** The placement rule's facts (worktree-removal.ts). */
  removal: WorktreeRemovalFacts;
  /** Whether every commit of HEAD that the target lacks has a patch-equivalent commit on it (true when HEAD is an ancestor). */
  patchEquivalent: Read<boolean>;
  /** Whether HEAD stays reachable from a ref that survives the removal (its branch, or any other ref). */
  reachableFromSurvivingRef: Read<boolean>;
}

/**
 * workspaces-re00: the calling live seat's own identity when sweeping its own merged trees (`--self`).
 * At least one of `session` or `nodeId` must be a non-empty string.
 */
export interface SelfSeatIdentity {
  readonly session: string | null;
  readonly nodeId: string | null;
}

/**
 * workspaces-re00: daemon seat-inventory snapshot as judged by the domain's owner-presence rule.
 * `caller` is present when the CLI presented a seat credential (`OPENRIG_SEAT_CREDENTIAL`) and the
 * local daemon resolved it; absent when no credential was presented (legacy/pre-credential seat or unit fake).
 */
export interface DaemonSeatInventorySnapshot {
  readonly sessions: readonly string[];
  readonly nodeIds: readonly string[];
  /** workspaces-cbpmh: the names answered by a seat of a non-archived rig (a subset of `sessions`). Absent from an older daemon, which then
   *  keeps the full name rule (ownerNamedBySeats). */
  readonly activeRigSessions?: readonly string[];
  readonly caller?:
    | { readonly verified: true; readonly session: string; readonly nodeId: string }
    | { readonly verified: false; readonly reason: string };
}

export interface GcPolicy extends RemovalPolicy {
  /** Remove the trees judged removable; without it nothing is removed and the remover is never asked. */
  apply: boolean;
  /** Only the trees this seat owns (workspaces-2kk9 U3, `--owner`): its session name or node id, as seatOwnsTree matches it. */
  owner?: string;
  /** Recheck the sweep's owner-gone verdict, including its 24-hour and ancestry bounds. */
  ownerGone?: boolean | undefined;
  /** Sweep this live seat's OWN merged worktrees (workspaces-re00, `--self`), lifting owner-present ONLY when the marker names this seat and no other live seat. Mutually exclusive with `owner` and `ownerGone`. */
  self?: SelfSeatIdentity;
}

/** Whether a tree belongs to a seat (workspaces-2kk9 U3). */
export type TreeOwnership = { owned: true } | { owned: false } | { unreadable: string };

/** The owner filter: a tree is the seat's when its owner marker (the shim's, U1) names the seat's session name or its node id. A tree with no
 *  marker, or one naming someone else, is not. A marker that could not be read is neither: the caller keeps such a tree in its report with the
 *  reason, so a failed read never reads as "not mine". */
export function seatOwnsTree(marker: Read<string | null>, seat: string): TreeOwnership {
  if (!marker.ok) return { unreadable: marker.error };
  if (marker.value !== null && parseOwnerMarker(marker.value) !== null && !validOwnerMarker(marker.value)) {
    return { unreadable: "owner marker is malformed" };
  }
  const owner = marker.value === null ? null : parseOwnerMarker(marker.value);
  return { owned: owner !== null && (owner.session === seat || owner.node === seat) };
}

/** workspaces-re00: whether a tree's owner marker belongs to the calling seat (`--self`). Rejects markers whose `session=` explicitly names a different seat. */
export function seatMatchesSelf(marker: Read<string | null>, self: SelfSeatIdentity): TreeOwnership {
  if (!marker.ok) return { unreadable: marker.error };
  if (marker.value === null) return { owned: false };
  if (!validOwnerMarker(marker.value)) return { unreadable: "owner marker is malformed" };
  const owner = parseOwnerMarker(marker.value);
  if (!owner) return { unreadable: "owner marker names no owner" };
  if (owner.session !== null && self.session !== null && owner.session !== self.session) {
    return { owned: false };
  }
  const matchesSession = owner.session !== null && self.session !== null && owner.session === self.session;
  const matchesNode = owner.node !== null && self.nodeId !== null && owner.node === self.nodeId;
  return { owned: matchesSession || matchesNode };
}

/** What the owner filter does with one listed tree, for gc and sweep alike (workspaces-2kk9 U3): judge it, leave it out of the report, or
 *  keep it unjudged with the reason. A marker the inventory did not read at all is unreadable too. */
export type OwnerScope = { scope: "judge" } | { scope: "out" } | { scope: "kept"; reason: KeepReason };

export function ownerScopeOf(marker: Read<string | null> | undefined, seat: string): OwnerScope {
  const ownership = seatOwnsTree(marker ?? { ok: false, error: "the inventory read no owner marker" }, seat);
  if ("unreadable" in ownership) {
    return { scope: "kept", reason: { code: "owner-unreadable", detail: `its owner marker could not be read, so whether ${seat} owns it is unknown: ${ownership.unreadable}` } };
  }
  return ownership.owned ? { scope: "judge" } : { scope: "out" };
}

/** workspaces-re00: self-scope filter for `--self`. Only trees owned by `self` are judged; unreadable markers are reported KEPT; other seats' trees are left out. */
export function ownerScopeOfSelf(marker: Read<string | null> | undefined, self: SelfSeatIdentity): OwnerScope {
  const label = self.session ?? self.nodeId ?? "this seat";
  const ownership = seatMatchesSelf(marker ?? { ok: false, error: "the inventory read no owner marker" }, self);
  if ("unreadable" in ownership) {
    return { scope: "kept", reason: { code: "owner-unreadable", detail: `its owner marker could not be read, so whether ${label} owns it is unknown: ${ownership.unreadable}` } };
  }
  return ownership.owned ? { scope: "judge" } : { scope: "out" };
}

/** The owner a marker names (its session name and node id; either may be absent). */
export interface MarkedOwner {
  readonly session: string | null;
  readonly node: string | null;
}

/** Every seat the daemon knows, as names and node ids; `activeRigSessions` are the names a seat of a non-archived rig answers. */
export interface KnownSeatNames {
  readonly sessions: ReadonlySet<string>;
  readonly nodeIds: ReadonlySet<string>;
  readonly activeRigSessions?: ReadonlySet<string> | undefined;
}

/**
 * workspaces-cbpmh: whether the daemon's seats still answer for the owner a marker names, by node id and by session name. The one owner
 * liveness rule for gc (evaluateOwnerPresence) and the sweep (WorktreeSweepService).
 *  - A node id answers by itself, in any rig, archived included: an archived rig keeps its nodes and their ids.
 *  - A marker with no node id: its session name answers from every rig (the name is the only identity it carries).
 *  - A marker whose node id the daemon no longer holds: its session name answers only from a non-archived rig. An archived rig of the same
 *    name derives the same session name for a different seat (archived openrig's verify.sec answered verify-sec@openrig for a removed seat
 *    of the live openrig, so that seat's trees were kept forever).
 *  - `activeRigSessions` absent (an older daemon): every name answers, as before. A missing fact never makes an owner absent.
 */
export function ownerNamedBySeats(owner: MarkedOwner, seats: KnownSeatNames): { sessionPresent: boolean; nodePresent: boolean } {
  const nodePresent = owner.node !== null && seats.nodeIds.has(owner.node);
  const names = owner.node === null || nodePresent ? seats.sessions : seats.activeRigSessions ?? seats.sessions;
  return { sessionPresent: owner.session !== null && names.has(owner.session), nodePresent };
}

/**
 * workspaces-re00: pure domain judgement of whether a worktree's owner is present and blocks removal.
 * Without `self`: the owner is present when ownerNamedBySeats finds its node id or its session name (workspaces-cbpmh rule).
 * With `self` (`--self`):
 *  - The daemon seat inventory MUST still be readable (any failure returns `{ ok: false }` -> `owner-unreadable`).
 *  - The daemon MUST certify a verified seat credential (`seats.value.caller?.verified === true`) that agrees
 *    with `self`; an absent, invalid, or mismatched credential fails closed (`{ ok: false }` -> `owner-unreadable`).
 *  - `present` is `false` ONLY when the marker names `effectiveSelf` AND names NO other live seat in `seats.value`.
 */
export function evaluateOwnerPresence(
  marker: Read<string | null>,
  seats: Read<DaemonSeatInventorySnapshot>,
  self?: SelfSeatIdentity,
): { ok: true; present: boolean } | { ok: false; error: string } {
  if (!marker.ok) return { ok: false, error: marker.error };
  if (marker.value === null || !validOwnerMarker(marker.value)) {
    return { ok: false, error: "owner marker is missing or malformed" };
  }
  const owner = parseOwnerMarker(marker.value);
  if (!owner) return { ok: false, error: "owner marker names no owner" };
  if (!seats.ok) return seats;

  const { sessionPresent, nodePresent } = ownerNamedBySeats(owner, {
    sessions: new Set(seats.value.sessions),
    nodeIds: new Set(seats.value.nodeIds),
    activeRigSessions: seats.value.activeRigSessions === undefined ? undefined : new Set(seats.value.activeRigSessions),
  });
  if (!self) {
    return { ok: true, present: sessionPresent || nodePresent };
  }

  if (seats.value.caller === undefined) {
    return { ok: false, error: "no daemon-verified seat credential was presented for --self (OPENRIG_SEAT_CREDENTIAL is required)" };
  }
  if (!seats.value.caller.verified) {
    return { ok: false, error: `seat credential is not valid for --self (${seats.value.caller.reason})` };
  }
  if (self.session !== null && self.session !== seats.value.caller.session) {
    return { ok: false, error: `seat credential names ${seats.value.caller.session}, not ${self.session}` };
  }
  if (self.nodeId !== null && self.nodeId !== seats.value.caller.nodeId) {
    return { ok: false, error: `seat credential names node ${seats.value.caller.nodeId}, not ${self.nodeId}` };
  }
  const effectiveSelf: SelfSeatIdentity = { session: seats.value.caller.session, nodeId: seats.value.caller.nodeId };

  const matchesSession = owner.session !== null && effectiveSelf.session !== null && owner.session === effectiveSelf.session;
  const matchesNode = owner.node !== null && effectiveSelf.nodeId !== null && owner.node === effectiveSelf.nodeId;
  if (!matchesSession && !matchesNode) {
    return { ok: true, present: true };
  }

  const otherSessionPresent = sessionPresent && owner.session !== effectiveSelf.session;
  const otherNodePresent = nodePresent && owner.node !== effectiveSelf.nodeId;
  return { ok: true, present: otherSessionPresent || otherNodePresent };
}

/** The outbound ports. */
export interface WorktreeGcInventory { list(): Promise<Read<GcInventory>> }
export interface WorktreeGcFactsReader { read(tree: GcListedTree): Promise<GcTreeFacts> }
export interface WorktreeRemover { remove(tree: GcListedTree): Promise<Read<void>> }
/** Re-read the owner marker and the complete seat inventory; any uncertainty is an error. */
export interface WorktreeOwnerPresence { check(tree: Pick<GcListedTree, "registeredPath">): Promise<{ ok: true; present: boolean } | { ok: false; error: string }> }
export interface WorktreeGcPorts {
  ownerPresence: WorktreeOwnerPresence;
  inventory: WorktreeGcInventory;
  facts: WorktreeGcFactsReader;
  remover: WorktreeRemover;
}

export type GcOutcome = "would-remove" | "removed" | "kept";
export interface GcVerdict {
  path: string;
  branch: string | null;
  head: string | null;
  outcome: GcOutcome;
  reasons: GcKeepReason[];
}
export interface GcReport {
  /** Why the repo could not be listed; nothing in it was read or removed. */
  error: string | null;
  worktrees: GcVerdict[];
}

/** The scope rule: why a listed tree is not a candidate at all (empty when it is). Read before any of its facts. */
export function scopeKeepReasons(tree: GcListedTree, inventory: GcInventory): GcKeepReason[] {
  const rig = inventory.rigWorktrees;
  if (!surelyWithin(rig.registeredPath, tree.registeredPath) || tree.registeredPath === rig.registeredPath) {
    return [{ code: "outside-rig-worktrees", detail: `not inside ${rig.registeredPath}` }];
  }
  if (!rig.realPath.ok) return [{ code: "symlinked-path", detail: `${rig.registeredPath} could not be resolved: ${rig.realPath.error}` }];
  if (rig.realPath.value !== rig.registeredPath) {
    return [{ code: "symlinked-path", detail: `${rig.registeredPath} resolves to ${rig.realPath.value}; gc follows no symlink` }];
  }
  if (!tree.realPath.ok) return [{ code: "symlinked-path", detail: `the path could not be resolved: ${tree.realPath.error}` }];
  if (tree.realPath.value !== tree.registeredPath) {
    return [{ code: "symlinked-path", detail: `the registered path resolves to ${tree.realPath.value}; gc follows no symlink` }];
  }
  return [];
}

/** The judgement for a tree in scope: every KEEP reason that holds. An empty list means gc may remove it. */
export function gcKeepReasons(facts: GcTreeFacts, policy: RemovalPolicy, ownerGone = false): GcKeepReason[] {
  const reasons: GcKeepReason[] = [];
  for (const r of removalKeepReasons(facts.removal, policy)) {
    if (r.code === "not-merged") {
      if (!ownerGone && facts.patchEquivalent.ok && facts.patchEquivalent.value) continue;
      reasons.push(r);
      if (!facts.patchEquivalent.ok) reasons.push({ code: "patch-check-failed", detail: facts.patchEquivalent.error });
    } else reasons.push(r);
  }
  if (!facts.reachableFromSurvivingRef.ok) reasons.push({ code: "reachability-unreadable", detail: facts.reachableFromSurvivingRef.error });
  else if (!facts.reachableFromSurvivingRef.value) {
    reasons.push({ code: "unreachable-after-removal", detail: "HEAD is detached and no other ref reaches it; removing the worktree would drop its commits" });
  }
  return reasons;
}

/** The inbound use case: judge every listed tree, and with apply remove each one that is still removable when read again. With an owner, only
 *  that seat's trees are judged, reported or removed; one whose marker could not be read is reported KEPT with the reason, and never removed. */
export async function collectMergedWorktrees(ports: WorktreeGcPorts, policy: GcPolicy): Promise<GcReport> {
  if (policy.self !== undefined) {
    if (policy.ownerGone) return { error: "--self and --owner-gone cannot be combined", worktrees: [] };
    if (policy.owner !== undefined) return { error: "--self and --owner cannot be combined", worktrees: [] };
    if (!policy.self.session && !policy.self.nodeId) return { error: "--self requires a seat session name or node id", worktrees: [] };
  }
  const effectivePolicy = policy.ownerGone ? { ...policy, olderThanMs: Math.max(policy.olderThanMs, 86_400_000) } : policy;
  const listed = await ports.inventory.list();
  if (!listed.ok) return { error: listed.error, worktrees: [] };
  const report: GcReport = { error: null, worktrees: [] };
  for (const tree of listed.value.trees) {
    if (policy.self !== undefined) {
      const owner = ownerScopeOfSelf(tree.ownerMarker, policy.self);
      if (owner.scope === "out") continue;
      if (owner.scope === "kept") {
        report.worktrees.push({ path: tree.registeredPath, branch: tree.branch, head: tree.head, outcome: "kept", reasons: [owner.reason] });
        continue;
      }
    } else if (policy.owner !== undefined) {
      const owner = ownerScopeOf(tree.ownerMarker, policy.owner);
      if (owner.scope === "out") continue;
      if (owner.scope === "kept") {
        report.worktrees.push({ path: tree.registeredPath, branch: tree.branch, head: tree.head, outcome: "kept", reasons: [owner.reason] });
        continue;
      }
    }
    const verdict: GcVerdict = { path: tree.registeredPath, branch: tree.branch, head: tree.head, outcome: "kept", reasons: scopeKeepReasons(tree, listed.value) };
    report.worktrees.push(verdict);
    if (verdict.reasons.length > 0) continue;
    verdict.reasons = gcKeepReasons(await ports.facts.read(tree), effectivePolicy, policy.ownerGone);
    if (verdict.reasons.length > 0) continue;
    const firstOwner = await checkOwnerPresence(ports.ownerPresence, tree);
    if (firstOwner !== null) { verdict.reasons = [firstOwner]; continue; }
    if (!policy.apply) { verdict.outcome = "would-remove"; continue; }
    const again = gcKeepReasons(await ports.facts.read(tree), effectivePolicy, policy.ownerGone);
    if (again.length > 0) {
      verdict.reasons = [{ code: "changed-since-check", detail: `changed after it was judged removable: ${again.map((r) => r.code).join(", ")}` }, ...again];
      continue;
    }
    const nextOwner = await checkOwnerPresence(ports.ownerPresence, tree);
    if (nextOwner !== null) {
      verdict.reasons = [{ code: "changed-since-check", detail: "owner presence changed or could not be verified after the first check" }, nextOwner];
      continue;
    }
    const removed = await ports.remover.remove(tree);
    if (removed.ok) verdict.outcome = "removed";
    else verdict.reasons = [{ code: "remove-refused", detail: removed.error }];
  }
  return report;
}

export async function checkOwnerPresence(port: WorktreeOwnerPresence, tree: Pick<GcListedTree, "registeredPath">): Promise<KeepReason | null> {
  try {
    const result = await port.check(tree);
    if (!result.ok) return { code: "owner-unreadable", detail: result.error };
    return result.present ? { code: "owner-present", detail: "the owner seat still exists" } : null;
  } catch (err) {
    return { code: "owner-unreadable", detail: err instanceof Error ? err.message : String(err) };
  }
}
