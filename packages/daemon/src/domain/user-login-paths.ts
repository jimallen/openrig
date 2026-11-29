// user-login-paths.ts — the user's runtime logins outside the instance home, as the file routes refuse them (workspaces-oqgv). An
// allowlist root may cover the user's HOME, and the instance list (instance-credential-paths.ts) names only the home's own files, so the
// user's runtime logins are listed here, at every location the daemon resolves and at each runtime's default beside it (a login left at
// ~/.codex after CODEX_HOME moved is still a login). The composition root (startup.ts) passes each Codex home, Claude home and PDA token
// file with its default, since it resolves those defaults already; this module adds the two no other code places, ~/.claude.json and
// Pi's default folder, from the user's home:
// - each Codex home (startup.ts codexHome: CODEX_HOME, and ~/.codex): auth.json is the login every Codex seat links to (codex-seat-home.ts),
//   config.toml can carry MCP servers' environment and keys, and the saved logins folder (CODEX_SAVED_LOGINS_FOLDER) holds what rig auth
//   copies into auth.json;
// - each Claude home: the daemon's (CLAUDE_CONFIG_DIR), the default (~/.claude) and every seat's own (nodes and sessions
//   claude_config_dir): .credentials.json is the login, and .claude.json holds the user's MCP servers with their environment values
//   (measured on Claude Code 2.1.332 in a scratch HOME: `claude mcp add --scope user -e KEY=value` writes the value there in clear);
//   with no CLAUDE_CONFIG_DIR, Claude Code keeps that file in HOME itself (~/.claude.json);
// - the PDA token file (pda-runtime-adapter.ts resolvePdaTokenFile: OPENRIG_PDA_TOKEN_FILE, and ~/.pi-durable/token);
// - Pi's logins, auth.json and models.json: in the operator's Pi login folder (pi.operator_login_dir), which pi-operator-login.ts links
//   into each Pi seat, and in Pi's default folder (~/.pi/agent, `pi --help`: PI_CODING_AGENT_DIR "default: ~/.pi/agent").
// Login files, saved logins and conversation folders are listed, not the homes: skills and plugins use other folders in those homes.
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CODEX_SAVED_LOGINS_FOLDER, SEAT_CREDENTIAL_LINKS } from "./credential-file.js";
import type { ProtectedPaths } from "./files/path-safety.js";

/** The shared files a runtime's seats link to (credential-file.ts SEAT_CREDENTIAL_LINKS), by name: a link added there is protected here. */
function sharedLoginFiles(runtime: string): readonly string[] {
  return Object.values(SEAT_CREDENTIAL_LINKS).filter((link) => link.runtime === runtime).map((link) => path.basename(link.sharedFile));
}

/** In the shared Codex home: the login, and the config that can hold MCP servers' keys. */
export const CODEX_LOGIN_FILES = sharedLoginFiles("codex");

/** In a Claude home: the login Claude Code keeps. */
export const CLAUDE_LOGIN_FILE = ".credentials.json";

/** In a Claude home, and in HOME for the default home: the config Claude Code keeps, with the user's MCP servers and their environment. */
export const CLAUDE_CONFIG_FILE = ".claude.json";

/** In the operator's Pi login folder: what a Pi seat links to (pi-operator-login.ts); Pi keeps the same two in its default folder. */
export const PI_OPERATOR_LOGIN_FILES = sharedLoginFiles("pi");

/** Pi's default agent folder under HOME, where `pi` keeps its login when PI_CODING_AGENT_DIR is not set. */
export const PI_DEFAULT_AGENT_DIR = path.join(".pi", "agent");

/** Where the daemon resolves each runtime's login, and each runtime's default beside it. Every location is absolute. */
export interface UserLoginLocations {
  /** The daemon's HOME: Claude Code's config for the default home (~/.claude.json) and Pi's default folder (~/.pi/agent) are under it. */
  readonly userHome: string;
  /** The Codex home seats launch with, and the default one. */
  readonly codexHomes: readonly string[];
  /** The daemon's Claude home, the default one and each seat's own, as stored. */
  readonly claudeHomes: readonly string[];
  /** The PDA token file the adapter opens, and the default one. */
  readonly pdaTokenFiles: readonly string[];
  /** The operator's Pi login folder, or null when the host declares none. */
  readonly piOperatorLoginDir: string | null;
  /** PI_CODING_AGENT_DIR from this process; undefined or empty means Pi default. */
  readonly piRuntimeAgentDir?: string;
}

/** A login location this list cannot place: refusing it keeps the list from protecting another file than the one the runtime reads. */
export class RelativeUserLoginLocationError extends Error {
  constructor(readonly location: keyof UserLoginLocations, readonly value: string) {
    super(`The ${{ userHome: "user's home", codexHomes: "Codex home", claudeHomes: "Claude home", pdaTokenFiles: "PDA token file", piOperatorLoginDir: "Pi operator login folder", piRuntimeAgentDir: "PI_CODING_AGENT_DIR" }[location]} must be named by an absolute path, not "${value}"`);
    this.name = "RelativeUserLoginLocationError";
  }
}

function absolute(location: keyof UserLoginLocations, value: string): string {
  if (!path.isAbsolute(value)) throw new RelativeUserLoginLocationError(location, value);
  return value;
}

/** Append without collapsing symlink/.. before the filesystem resolves it. */
function childPath(parent: string, child: string): string {
  let end = parent.length;
  while (end > 0 && parent[end - 1] === path.sep) end--;
  return `${parent.slice(0, end)}${path.sep}${child}`;
}

/** Runtimes may open a spelling directly or normalize it before opening. Protect both locations. */
function bothForms(paths: string[]): string[] {
  return [...new Set(paths.flatMap((value) => [value, path.normalize(value)]))];
}

/** Resolve Pi's override syntax without guessing the working directory for a relative location. */
function piRuntimeDirectory(value: string | undefined, userHome: string): string | null {
  if (!value) return null;
  try {
    const expanded = value === "~" ? userHome : value.startsWith("~/") ? path.join(userHome, value.slice(2))
      : value.startsWith("file://") ? fileURLToPath(value) : value;
    if (path.isAbsolute(expanded)) return path.normalize(expanded);
  } catch { /* Refuse an invalid URL instead of dropping the protection. */ }
  throw new Error(`PI_CODING_AGENT_DIR cannot be placed as an absolute path: ${JSON.stringify(value)}`);
}

/** Runtime login files, saved logins and conversation folders; relative or empty locations throw RelativeUserLoginLocationError. */
export function userLoginPaths(locations: UserLoginLocations): ProtectedPaths {
  const userHome = absolute("userHome", locations.userHome);
  const codexHomes = locations.codexHomes.map((home) => absolute("codexHomes", home));
  const claudeHomes = locations.claudeHomes.map((home) => absolute("claudeHomes", home));
  const piRuntimeDir = piRuntimeDirectory(locations.piRuntimeAgentDir, userHome);
  const piDirs = [
    ...(piRuntimeDir === null ? [] : [piRuntimeDir]),
    ...(locations.piOperatorLoginDir === null ? [] : [absolute("piOperatorLoginDir", locations.piOperatorLoginDir)]),
    childPath(userHome, PI_DEFAULT_AGENT_DIR),
  ];
  return {
    files: bothForms([
      ...codexHomes.flatMap((home) => CODEX_LOGIN_FILES.map((name) => childPath(home, name))),
      ...claudeHomes.flatMap((home) => [childPath(home, CLAUDE_LOGIN_FILE), childPath(home, CLAUDE_CONFIG_FILE)]),
      childPath(userHome, CLAUDE_CONFIG_FILE),
      ...locations.pdaTokenFiles.map((file) => absolute("pdaTokenFiles", file)),
      ...piDirs.flatMap((dir) => PI_OPERATOR_LOGIN_FILES.map((name) => childPath(dir, name))),
    ]),
    folders: bothForms([
      ...codexHomes.map((home) => childPath(home, CODEX_SAVED_LOGINS_FOLDER)),
      ...codexHomes.map((home) => childPath(home, "sessions")),
      ...claudeHomes.map((home) => childPath(home, "projects")),
    ]),
  };
}
