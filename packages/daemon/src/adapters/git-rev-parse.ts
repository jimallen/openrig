// workspaces-xv0z (pocg.3 step 4b, verify-screen round 3 F3): the three `git rev-parse` questions both node git adapters ask, defined ONCE. The workspace adapter (node-workspace-repository.ts) and
// the catalog adapter (skill-catalog-git-reads.ts) answer different ports (WorkspaceRepository and CatalogRepositoryReads), so they stay two adapters; what they share is the git argument vector
// of these three questions, so a change to one (a flag, a spelling) cannot reach one adapter and miss the other. How each runs the command stays its own: the workspace adapter bounds it, the
// catalog adapter does not, and neither policy lives here. This module is on the adapter side: it imports nothing, and no domain file imports it.

/** The top of the work tree: `git rev-parse --show-toplevel`. */
export const REV_PARSE_SHOW_TOPLEVEL = ["rev-parse", "--show-toplevel"] as const;

/** The commit HEAD names: `git rev-parse HEAD`. */
export const REV_PARSE_HEAD = ["rev-parse", "HEAD"] as const;

/** The absolute git directory and the absolute common git directory, one per line: `git rev-parse --path-format=absolute --git-dir --git-common-dir`. */
export const REV_PARSE_GIT_DIRECTORIES = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"] as const;
