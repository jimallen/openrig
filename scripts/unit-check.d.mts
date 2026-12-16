// Types for the census-set exports of scripts/unit-check.mjs (workspaces-d0dsu), so a daemon census imports the one definition checked.
/** Whether a packages/daemon/test file name belongs to the census set: *census*.test.ts, *-wiring.test.ts or fork-hexagonal-boundary.test.ts. */
export function isCensusSetMember(name: string): boolean;
/** The census set of a tree, as test/<name> paths relative to packages/daemon, sorted. Throws when the tree has no census. */
export function discoverCensuses(repoRoot: string): string[];
