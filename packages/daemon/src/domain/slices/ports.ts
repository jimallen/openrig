// The slices context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of slices goes through this file.
export { inMissionView, parseScopeTags } from "./qitem-membership.js";
export { parseFrontmatter } from "./slice-indexer.js";
export type { SliceIndexer, SliceRecord } from "./slice-indexer.js";
