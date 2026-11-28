// read-only-post-routes.ts — the daemon's one list of POST routes that only read (workspaces-annq review F2, CoS ruling 2026-11-26).
//
// A POST is a read ONLY if its handler, followed to the end, writes no durable state of any kind (rows, events, files, logs that
// matter); when in doubt it is a write (workspaces-o9o.169, CoS ruling 2026-11-18; the per-route call closure is on that bead). Every
// POST not listed here is a write. Two readers use this list, and neither keeps its own copy:
// - the write gate (middleware/auth-bearer-token.ts requestAction): an open read passes with no token from any peer, as GET does;
//   a credential read needs a token like a write, from loopback too (domain/remote-write-policy.ts, workspaces-lxf5);
// - the CLI (cli/src/client.ts, through the daemon's `read-only-post-routes` surface): a POST listed here that loses its response
//   did not write, so its outcome is not "unknown".
// Paths are the full request path, matched exactly (the caller strips the query string and folds a trailing slash).

/** POST routes that only read and return nothing secret: open beyond loopback with no token, like a GET. */
export const OPEN_READ_POST_ROUTES = [
  "/api/agents/validate", // a pure YAML validator
  "/api/rigs/import/validate", // parse and schema validation
  "/api/specs/review/rig", // parse, validate and project the graph
  "/api/specs/review/agent", // parse, validate and project
  "/api/workspace/validate", // reads workspace files
  "/api/workspace/doctor", // reads files and settings
] as const;

/** POST routes that only read but can return a credential. They write nothing, yet they stay behind the token from every peer, loopback
 *  included (workspaces-lxf5): a caller without the token must not be handed a secret it could act with. */
export const CREDENTIAL_READ_POST_ROUTES = [
  // Returns the seat's resume token (wake-resolver); a resume token lets its holder resume that seat's conversation.
  "/api/wake-resolve",
] as const;

/** Every POST route that writes no durable state: the open reads and the credential reads. */
export const READ_ONLY_POST_ROUTES: readonly string[] = [...OPEN_READ_POST_ROUTES, ...CREDENTIAL_READ_POST_ROUTES];

/** What a POST to `route` (the exact path) is: an open read, a credential read, or neither (a write). */
export function readOnlyPostRoute(route: string): "open-read" | "credential-read" | null {
  if ((OPEN_READ_POST_ROUTES as readonly string[]).includes(route)) return "open-read";
  if ((CREDENTIAL_READ_POST_ROUTES as readonly string[]).includes(route)) return "credential-read";
  return null;
}
