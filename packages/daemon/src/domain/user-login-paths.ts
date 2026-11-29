// user-login-paths.ts — the user's runtime logins outside the instance home, as the file routes refuse them (workspaces-oqgv). An
// allowlist root may cover the user's HOME, and the instance list (instance-credential-paths.ts) names only the home's own files, so the
// logins each runtime adapter reads are listed here, at the locations the daemon itself resolves:
// - the shared Codex home (startup.ts codexHome: CODEX_HOME, else ~/.codex): auth.json is the login every Codex seat links to
//   (codex-seat-home.ts), and config.toml can carry MCP servers' environment and keys;
// - each Claude home: the daemon's (CLAUDE_CONFIG_DIR, else ~/.claude) and every seat's own (nodes and sessions claude_config_dir):
//   .credentials.json is the login;
// - the PDA token file (pda-runtime-adapter.ts resolvePdaTokenFile: OPENRIG_PDA_TOKEN_FILE, else ~/.pi-durable/token);
// - the operator's Pi login folder (pi.operator_login_dir): auth.json and models.json, which pi-operator-login.ts links into each Pi seat.
// Only the login files are listed, not their folders: the skill and plugin readers serve skills/ and plugins/ from those same homes.
// The conversation folders beside them (~/.codex/sessions, ~/.claude/projects) are workspaces-9rda.
import * as path from "node:path";
import { SEAT_CREDENTIAL_LINKS } from "./credential-file.js";
import type { ProtectedPaths } from "./files/path-safety.js";

/** The shared files a runtime's seats link to (credential-file.ts SEAT_CREDENTIAL_LINKS), by name: a link added there is protected here. */
function sharedLoginFiles(runtime: string): readonly string[] {
  return Object.values(SEAT_CREDENTIAL_LINKS).filter((link) => link.runtime === runtime).map((link) => path.basename(link.sharedFile));
}

/** In the shared Codex home: the login, and the config that can hold MCP servers' keys. */
export const CODEX_LOGIN_FILES = sharedLoginFiles("codex");

/** In a Claude home: the login Claude Code keeps. */
export const CLAUDE_LOGIN_FILE = ".credentials.json";

/** In the operator's Pi login folder: what a Pi seat links to (pi-operator-login.ts). */
export const PI_OPERATOR_LOGIN_FILES = sharedLoginFiles("pi");

/** Where the daemon resolves each runtime's login. Every location is absolute. */
export interface UserLoginLocations {
  /** The Codex home seats launch with. */
  readonly codexHome: string;
  /** The daemon's Claude home and each seat's own, as stored. */
  readonly claudeHomes: readonly string[];
  /** The PDA token file. */
  readonly pdaTokenFile: string;
  /** The operator's Pi login folder, or null when the host declares none. */
  readonly piOperatorLoginDir: string | null;
}

/** A login location this list cannot place: refusing it keeps the list from protecting another file than the one the runtime reads. */
export class RelativeUserLoginLocationError extends Error {
  constructor(readonly location: keyof UserLoginLocations, readonly value: string) {
    super(`The ${{ codexHome: "Codex home", claudeHomes: "Claude home", pdaTokenFile: "PDA token file", piOperatorLoginDir: "Pi operator login folder" }[location]} must be named by an absolute path, not "${value}"`);
    this.name = "RelativeUserLoginLocationError";
  }
}

function absolute(location: keyof UserLoginLocations, value: string): string {
  if (!path.isAbsolute(value)) throw new RelativeUserLoginLocationError(location, value);
  return path.normalize(value);
}

/** The login files at each location, for the file routes to refuse. A relative (or empty) location throws RelativeUserLoginLocationError. */
export function userLoginPaths(locations: UserLoginLocations): ProtectedPaths {
  const codexHome = absolute("codexHome", locations.codexHome);
  const claudeHomes = locations.claudeHomes.map((home) => absolute("claudeHomes", home));
  const operatorDir = locations.piOperatorLoginDir === null ? null : absolute("piOperatorLoginDir", locations.piOperatorLoginDir);
  return {
    files: [...new Set([
      ...CODEX_LOGIN_FILES.map((name) => path.join(codexHome, name)),
      ...claudeHomes.map((home) => path.join(home, CLAUDE_LOGIN_FILE)),
      absolute("pdaTokenFile", locations.pdaTokenFile),
      ...(operatorDir === null ? [] : PI_OPERATOR_LOGIN_FILES.map((name) => path.join(operatorDir, name))),
    ])],
    folders: [],
  };
}
