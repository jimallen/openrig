// instance-credential-paths.ts — the credential files an OpenRig instance keeps, as one list (workspaces-lxf5 R5). The file routes
// refuse them under every allowlist root (domain/files/path-safety.ts ProtectedPaths), because each one is, or carries, a credential:
// - the terminal token (adapters/terminal-token-file.ts), which authorises every write on this daemon;
// - the activity hook token and the endpoint file that carries it (adapters/activity-endpoint-file.ts);
// - the folder of paired host tokens (routes/hosts.ts);
// - the seat runtime homes, whole (review F2 census): each Codex seat's CODEX_HOME (codex-seat-home.ts; its auth.json is the seat's
//   login), and each Pi and OMP seat's state (<seat>/agent/auth.json and models.json may be the seat's own login, pi-operator-login.ts;
//   <seat>/sessions holds the conversation);
// - the daemon database with its SQLite sidecars (workspaces-lxf5 review F2): `sessions.resume_token` (migration 006) lets its holder
//   resume a seat's conversation. Both the home's default database and the one the daemon actually opens (OPENRIG_DB / db.path may
//   put it outside the home) are listed;
// - the pane transcripts folders (workspaces-70be, lxf5 residual R6): a transcript holds a seat's full terminal output, secrets
//   included. The home's default folder is listed, and each folder the caller names: the one the transcript store writes to
//   (transcripts.path, else the compatible state path, which can be the legacy ~/.rigged/transcripts).
// Files that only name a secret held elsewhere (hosts.yaml's bearer_file, slack-connector.json's secrets file) are not in it, nor are
// logins outside the home (~/.codex, ~/.pi-durable): under a root that holds the home, a link to them leaves the root (path_escape).
import * as path from "node:path";
import { ACTIVITY_ENDPOINT_FILE, ACTIVITY_HOOK_TOKEN_FILE } from "./activity-endpoint.js";
import type { ProtectedPaths } from "./files/path-safety.js";
import { DB_SIDECARS, DEFAULT_DB_FILE, TRANSCRIPTS_FOLDER } from "./instance-privacy.js";
import { TERMINAL_TOKEN_FILE } from "./terminal-token-policy.js";

/** The folder under the home that holds each paired host's token (host-<id>.token). */
export const HOST_TOKENS_FOLDER = "secrets";

/** Under the home: each Codex seat's CODEX_HOME (codex-seat-home.ts codexSeatHomePath). */
export const CODEX_SEATS_FOLDER = "codex-seats";

/** Under the home: the Pi and OMP seats' state roots (startup.ts; the layout is pi-runner-protocol.ts piSeatPaths). */
export const PI_STATE_FOLDER = path.join("state", "pi");
export const OMP_STATE_FOLDER = path.join("state", "omp");

/** A database file and every sidecar SQLite keeps beside it. */
function databaseFiles(dbPath: string): string[] {
  return [dbPath, ...DB_SIDECARS.map((suffix) => `${dbPath}${suffix}`)];
}

/** What the caller knows about where this instance keeps the files it was configured to put elsewhere. */
export interface InstanceCredentialLocations {
  /** The database the daemon opens, or null when the caller cannot name one (or it is in memory). */
  readonly dbPath: string | null;
  /** Each folder pane transcripts are written to or read from, as the caller resolved it; empty when it cannot name one. */
  readonly transcriptsRoots: readonly string[];
}

/**
 * The instance's credential files and folders, for the file routes to refuse. The home's default database and default transcripts
 * folder are refused whatever the caller names.
 */
export function instanceCredentialPaths(openrigHome: string, locations: InstanceCredentialLocations): ProtectedPaths {
  const { dbPath, transcriptsRoots } = locations;
  const databases = new Set([path.join(openrigHome, DEFAULT_DB_FILE)]);
  if (dbPath !== null && dbPath.length > 0 && dbPath !== ":memory:") databases.add(path.resolve(dbPath));
  const transcripts = new Set([path.join(openrigHome, TRANSCRIPTS_FOLDER)]);
  for (const root of transcriptsRoots) if (root.length > 0) transcripts.add(path.resolve(root));
  return {
    files: [
      ...[TERMINAL_TOKEN_FILE, ACTIVITY_HOOK_TOKEN_FILE, ACTIVITY_ENDPOINT_FILE].map((name) => path.join(openrigHome, name)),
      ...[...databases].flatMap(databaseFiles),
    ],
    folders: [
      ...[HOST_TOKENS_FOLDER, CODEX_SEATS_FOLDER, PI_STATE_FOLDER, OMP_STATE_FOLDER].map((name) => path.join(openrigHome, name)),
      ...transcripts,
    ],
  };
}
