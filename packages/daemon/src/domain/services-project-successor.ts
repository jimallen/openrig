// workspaces-43k2.4.4: whether a services teardown may run `compose down` on a project, decided here rather than in the rig-repository
// adapter's SQL. The adapter reports facts through RigRepositoryRecords.readServicesProjectUsers; this module owns the rule.
import type { RigId } from "./rig-id.js";

/** One generation of a rig as a services teardown sees it: its name, whether it is archived, and its place in creation order. */
export interface ServicesGeneration {
  readonly id: RigId;
  readonly name: string;
  readonly archived: boolean;
  /** Position in the order the rigs were created (earlier is smaller); never equal for two rigs. */
  readonly creationOrder: number;
}

/** What the rig records say about one Compose project at teardown, or that they could not be read. */
export type ServicesProjectUsers =
  | {
    readonly kind: "read";
    /** The generation being torn down. */
    readonly target: ServicesGeneration;
    /** Every other rig whose services record names the same project. */
    readonly others: readonly ServicesGeneration[];
  }
  | { readonly kind: "unreadable"; readonly reason: string };

export type ServicesProjectTeardown =
  | { readonly kind: "tear_down" }
  | { readonly kind: "keep"; readonly successor: { readonly id: RigId; readonly name: string } }
  | { readonly kind: "unreadable"; readonly reason: string };

/**
 * A live generation supersedes the one being torn down when it carries the same rig name, is not archived, and either the torn-down
 * generation is archived (it was replaced) or the live one was created after it (an older generation brought back by `rig unarchive`
 * must not take its successor's services with it). The newest live generation supersedes nothing, so its own teardown always runs.
 */
export function supersedes(live: ServicesGeneration, target: ServicesGeneration): boolean {
  return live.id !== target.id
    && live.name === target.name
    && !live.archived
    && (target.archived || live.creationOrder > target.creationOrder);
}

/**
 * The invariant: a teardown never removes a Compose project that a live successor generation still uses, and when the records that
 * say so cannot be read it removes nothing (fails closed). When several successors use the project the newest is named.
 */
export function decideServicesProjectTeardown(users: ServicesProjectUsers): ServicesProjectTeardown {
  if (users.kind === "unreadable") return { kind: "unreadable", reason: users.reason };
  let newest: ServicesGeneration | null = null;
  for (const other of users.others) {
    if (!supersedes(other, users.target)) continue;
    if (newest === null || other.creationOrder > newest.creationOrder) newest = other;
  }
  return newest === null ? { kind: "tear_down" } : { kind: "keep", successor: { id: newest.id, name: newest.name } };
}
