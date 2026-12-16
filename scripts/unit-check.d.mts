// Types for the census-set exports of scripts/unit-check.mjs (workspaces-d0dsu), so a daemon census imports the one definition checked.
/** Whether a packages/{daemon,cli,tui}/test file name belongs to the census set: *census*.test.ts, *-wiring.test.ts or fork-hexagonal-boundary.test.ts. */
export function isCensusSetMember(name: string): boolean;
/** The packages whose test trees hold census set members. */
export const CENSUS_PACKAGES: readonly ["daemon", "cli", "tui"];
/** The census set of a tree per package, as test/<name> paths relative to that package, sorted. Throws when a package has no census. */
export function discoverCensuses(repoRoot: string): Record<"daemon" | "cli" | "tui", string[]>;
