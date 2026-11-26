// hosts-paths.ts — where the host add/pair route family is mounted, and the one route in it another host calls before it holds any
// token (the pairing request). The mount (server.ts), the router (routes/hosts.ts) and the tailnet write gate's request classifier
// (middleware/auth-bearer-token.ts) all read these, so renaming one moves all three (workspaces-annq review F1, DDD F001).

/** Where hostsRoutes() is mounted. */
export const HOSTS_MOUNT = "/api/hosts";

/** The target-side pairing request route, relative to {@link HOSTS_MOUNT}. */
export const PAIR_REQUEST_ROUTE = "/pair-request";
