// instance-credential-paths.ts — the credential files an OpenRig instance keeps, as one list (workspaces-lxf5 R5). The file routes
// refuse them under every allowlist root (domain/files/path-safety.ts ProtectedPaths), because each one is, or carries, a credential:
// - the terminal token and activity hook token files an older daemon left in the home (workspaces-06u5: this daemon reads neither;
//   a leftover may still open an older daemon), and the activity endpoint file, whose URL decides where seats report
//   (adapters/activity-endpoint-file.ts);
// - the folder of paired host tokens (routes/hosts.ts);
// - the seat runtime homes, whole (review F2 census): each Codex seat's CODEX_HOME (codex-seat-home.ts; its auth.json is the seat's
//   login), and each Pi and OMP seat's state (<seat>/agent/auth.json and models.json may be the seat's own login, pi-operator-login.ts;
//   <seat>/sessions holds the conversation); retired runner state remains protected because its outbox can contain message bodies;
// - the daemon database with its SQLite sidecars (workspaces-lxf5 review F2): `sessions.resume_token` (migration 006) lets its holder
//   resume a seat's conversation. Both the home's default database and the one the daemon actually opens (OPENRIG_DB / db.path may
//   put it outside the home) are listed;
// - the pane transcripts folders (workspaces-70be, lxf5 residual R6): a transcript holds a seat's full terminal output, secrets
//   included. The home's default folder is listed, and each folder the caller names: the one the transcript store writes to
//   (transcripts.path, else the compatible state path). The legacy ~/.rigged/transcripts is refused whatever the caller names
//   (70be N1): a migrated install can still hold old transcripts there, while the compatible path never falls back to it once the
//   home has its own folder, which startServer creates before the daemon is composed.
// Files that only name a secret held elsewhere (slack-connector.json's secrets file) are not in it, nor are
// logins outside the home (~/.codex, ~/.pi-durable): under a root that holds the home, a link to them leaves the root (path_escape).
import * as path from "node:path";
import { ACTIVITY_ENDPOINT_FILE, ACTIVITY_HOOK_TOKEN_FILE } from "./activity-endpoint.js";
import type { ProtectedPaths } from "./files/path-safety.js";
import { DB_SIDECARS, DEFAULT_DB_FILE, TRANSCRIPTS_FOLDER } from "./instance-privacy.js";
import { PRE_MIGRATION_BACKUPS_FOLDER, preMigrationBackupDirForDb } from "./db-migration-backup.js";

export { PRE_MIGRATION_BACKUPS_FOLDER };

/** The terminal token file an older daemon kept under OPENRIG_HOME: still refused by the file routes, never read or made. */
export const TERMINAL_TOKEN_FILE = "terminal-token";

/** The folder under the home that holds each paired host's token (host-<id>.token). */
export const HOST_TOKENS_FOLDER = "secrets";

/** Under the home: each Codex seat's CODEX_HOME (codex-seat-home.ts codexSeatHomePath). */
export const CODEX_SEATS_FOLDER = "codex-seats";

/** Under the home: the Pi seats' state root (startup.ts; the layout is pi-runner-protocol.ts piSeatPaths). */
export const PI_STATE_FOLDER: string = path.join("state", "pi");
/** Retired OMP runtime state may still contain auth/session files from prior installs and remains protected. */
export const OMP_STATE_FOLDER: string = path.join("state", "omp");

/** Retired runtime state may contain message bodies and remains protected. */
export const PDA_STATE_FOLDER: string = path.join("state", "pda");

/** Under the home: the Antigravity (`agy`) seats' state root (per-seat HOME auth seeds, conversations, and daemon-private scripts; workspaces-dlno.4). */
export const AGY_STATE_FOLDER: string = path.join("state", "agy");

/** A database file and every sidecar SQLite keeps beside it. */
function databaseFiles(dbPath: string): string[] {
  return [dbPath, ...DB_SIDECARS.map((suffix) => `${dbPath}${suffix}`)];
}

/** What the caller knows about where this instance keeps the files it was configured to put elsewhere. Every location is absolute: a
 *  relative one means a folder this list cannot place (the daemon resolves it against the folder it was started from), so the caller
 *  resolves it where it knows that folder, or refuses (workspaces-70be review F001). */
export interface InstanceCredentialLocations {
  /** The database the daemon opens (absolute, or ":memory:"), or null when the caller cannot name one. */
  readonly dbPath: string | null;
  /** Each folder pane transcripts are written to or read from, absolute; an empty name names none. */
  readonly transcriptsRoots: readonly string[];
  /** The legacy home (~/.rigged, openrig-compat getLegacyRiggedHome), absolute: its transcripts folder is always refused (70be N1). */
  readonly legacyRiggedHome: string;
}

/** A location named relative to a working directory: refusing it is the invariant that keeps the list from protecting another folder
 *  than the one the daemon writes to. */
export class RelativeInstanceLocationError extends Error {
  readonly location: "openrigHome" | "dbPath" | "transcriptsRoots" | "legacyRiggedHome";
  readonly value: string;
  constructor(location: "openrigHome" | "dbPath" | "transcriptsRoots" | "legacyRiggedHome", value: string) {
    super(`The instance's ${{ openrigHome: "home", dbPath: "database", transcriptsRoots: "transcripts folder", legacyRiggedHome: "legacy home" }[location]} must be named by an absolute path, not "${value}"`);
    this.location = location;
    this.value = value;
    this.name = "RelativeInstanceLocationError";
  }
}

function absolute(location: RelativeInstanceLocationError["location"], value: string): string {
  if (!path.isAbsolute(value)) throw new RelativeInstanceLocationError(location, value);
  // Preserve symlink/.. ordering so the filesystem resolves the path it actually opens.
  return value;
}

/**
 * The instance's credential files and folders, for the file routes to refuse. The home's default database and default transcripts
 * folder, and the legacy home's transcripts folder, are refused whatever the caller names. A relative home or location throws RelativeInstanceLocationError.
 */
export function instanceCredentialPaths(home: string, locations: InstanceCredentialLocations): ProtectedPaths {
  // The home is a location like the others: every token file and default below is named under it (70be F7).
  const openrigHome = path.normalize(absolute("openrigHome", home));
  const { dbPath, transcriptsRoots, legacyRiggedHome } = locations;
  const databases = new Set([path.join(openrigHome, DEFAULT_DB_FILE)]);
  if (dbPath !== null && dbPath.length > 0 && dbPath !== ":memory:") databases.add(absolute("dbPath", dbPath));
  const transcripts = new Set([path.join(openrigHome, TRANSCRIPTS_FOLDER), path.join(absolute("legacyRiggedHome", legacyRiggedHome), TRANSCRIPTS_FOLDER)]);
  for (const root of transcriptsRoots) if (root.length > 0) transcripts.add(path.normalize(absolute("transcriptsRoots", root)));
  return {
    files: [
      ...[TERMINAL_TOKEN_FILE, ACTIVITY_HOOK_TOKEN_FILE, ACTIVITY_ENDPOINT_FILE].map((name) => path.join(openrigHome, name)),
      ...[...databases].flatMap(databaseFiles),
    ],
    folders: [
      ...[HOST_TOKENS_FOLDER, CODEX_SEATS_FOLDER, PI_STATE_FOLDER, OMP_STATE_FOLDER, PDA_STATE_FOLDER, AGY_STATE_FOLDER].map((name) => path.join(openrigHome, name)),
      ...new Set([...databases].map(preMigrationBackupDirForDb)),
      ...transcripts,
    ],
  };
}
