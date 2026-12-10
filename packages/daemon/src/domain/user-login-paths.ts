// user-login-paths.ts — the user's runtime logins outside the instance home, as the file routes refuse them (workspaces-oqgv). An
// allowlist root may cover the user's HOME, and the instance list (instance-credential-paths.ts) names only the home's own files, so the
// user's runtime logins are listed here, at every location the daemon resolves and at each runtime's default beside it (a login left at
// ~/.codex after CODEX_HOME moved is still a login). The composition root (startup.ts) passes each Codex home and Claude home
// with their defaults, since it resolves those defaults already; this module adds the two no other code places, ~/.claude.json and
// Pi's default folder, from the user's home:
// - each Codex home (startup.ts codexHome: CODEX_HOME, and ~/.codex): auth.json is the login every Codex seat links to (codex-seat-home.ts),
//   config.toml can carry MCP servers' environment and keys, and the saved logins folder (CODEX_SAVED_LOGINS_FOLDER) holds what rig auth
//   copies into auth.json;
// - each Claude home: the daemon's (CLAUDE_CONFIG_DIR), the default (~/.claude) and every seat's own (nodes and sessions
//   claude_config_dir): .credentials.json is the login, and .claude.json holds the user's MCP servers with their environment values
//   (measured on Claude Code 2.1.332 in a scratch HOME: `claude mcp add --scope user -e KEY=value` writes the value there in clear);
//   with no CLAUDE_CONFIG_DIR, Claude Code keeps that file in HOME itself (~/.claude.json);
// - Pi's logins, auth.json and models.json: in the operator's Pi login folder (pi.operator_login_dir), which pi-operator-login.ts links
//   into each Pi seat, and in Pi's default folder (~/.pi/agent, `pi --help`: PI_CODING_AGENT_DIR "default: ~/.pi/agent").
// - Antigravity (agy, workspaces-pt4r): ~/.gemini/antigravity-cli holds every conversation (conversations/, brain/, implicit/,
//   annotations/), the shared summaries and the login's account scope (jetski_state.pbtxt, installation_id); the config folder
//   `antigravity` holds credential-user-scope and the file-based secret store plugin-secrets.json. Measured on agy 1.5.26 in a private
//   HOME (2026-12-08): the config folder follows XDG_CONFIG_HOME and defaults to ~/.config, while .gemini stays under HOME. Both
//   folders are listed whole: agy falls back to a token file when the keyring is unreachable, and no token file is named here.
//   ~/.gemini/config/mcp_config.json holds the user's MCP servers and can carry their environment, so it is refused as
//   ~/.claude.json is (exec-cos, 2026-12-08: protected without measuring what agy writes there, fail closed).
//   A seat's own agy HOME and workspace (with their MCP configs) lie under the instance's state/agy, which
//   instance-credential-paths.ts refuses whole.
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
export const CODEX_LOGIN_FILES: readonly string[] = sharedLoginFiles("codex");

/** In a Claude home: the login Claude Code keeps. */
export const CLAUDE_LOGIN_FILE = ".credentials.json";

/** In a Claude home, and in HOME for the default home: the config Claude Code keeps, with the user's MCP servers and their environment. */
export const CLAUDE_CONFIG_FILE = ".claude.json";

/** In the operator's Pi login folder: what a Pi seat links to (pi-operator-login.ts); Pi keeps the same two in its default folder. */
export const PI_OPERATOR_LOGIN_FILES: readonly string[] = sharedLoginFiles("pi");

/** Pi's default agent folder under HOME, where `pi` keeps its login when PI_CODING_AGENT_DIR is not set. */
export const PI_DEFAULT_AGENT_DIR: string = path.join(".pi", "agent");

/** agy's folder under HOME: every conversation, the summaries and the login's account scope. */
export const AGY_CLI_FOLDER: string = path.join(".gemini", "antigravity-cli");

/** agy's MCP servers under HOME, which can carry their environment values: refused like Claude Code's ~/.claude.json. */
export const AGY_MCP_CONFIG_FILE: string = path.join(".gemini", "config", "mcp_config.json");

/** agy's folder in the user's config folder (XDG_CONFIG_HOME, default ~/.config): the account scope and the file-based secret store. */
export const AGY_CONFIG_FOLDER = "antigravity";

/** The user's config folder under HOME when XDG_CONFIG_HOME is not set. */
const DEFAULT_CONFIG_HOME = ".config";

/** Where the daemon resolves each runtime's login, and each runtime's default beside it. Every location is absolute. */
export interface UserLoginLocations {
  /** The daemon's HOME: Claude Code's config for the default home (~/.claude.json) and Pi's default folder (~/.pi/agent) are under it. */
  readonly userHome: string;
  /** The Codex home seats launch with, and the default one. */
  readonly codexHomes: readonly string[];
  /** The daemon's Claude home, the default one and each seat's own, as stored. */
  readonly claudeHomes: readonly string[];
  /** The operator's Pi login folder, or null when the host declares none. */
  readonly piOperatorLoginDir: string | null;
  /** PI_CODING_AGENT_DIR from this process; undefined or empty means Pi default. */
  readonly piRuntimeAgentDir?: string | undefined;
  /** XDG_CONFIG_HOME from this process, where agy keeps its config folder; undefined or empty means ~/.config. Every consumer names it. */
  readonly xdgConfigHome: string | undefined;
}

/** A login location this list cannot place: refusing it keeps the list from protecting another file than the one the runtime reads. */
export class RelativeUserLoginLocationError extends Error {
  readonly location: keyof UserLoginLocations;
  readonly value: string;
  constructor(location: keyof UserLoginLocations, value: string) {
    super(`The ${{ userHome: "user's home", codexHomes: "Codex home", claudeHomes: "Claude home", piOperatorLoginDir: "Pi operator login folder", piRuntimeAgentDir: "PI_CODING_AGENT_DIR", xdgConfigHome: "XDG_CONFIG_HOME" }[location]} must be named by an absolute path, not "${value}"`);
    this.location = location;
    this.value = value;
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
  throw new RelativeUserLoginLocationError("piRuntimeAgentDir", value);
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
  const configHomes = [
    ...(locations.xdgConfigHome ? [absolute("xdgConfigHome", locations.xdgConfigHome)] : []),
    childPath(userHome, DEFAULT_CONFIG_HOME),
  ];
  return {
    files: bothForms([
      ...codexHomes.flatMap((home) => CODEX_LOGIN_FILES.map((name) => childPath(home, name))),
      ...claudeHomes.flatMap((home) => [childPath(home, CLAUDE_LOGIN_FILE), childPath(home, CLAUDE_CONFIG_FILE)]),
      childPath(userHome, CLAUDE_CONFIG_FILE),
      // A retired integration may have left its token on disk; keep it private.
      childPath(userHome, ".pi-durable/token"),
      childPath(userHome, AGY_MCP_CONFIG_FILE),
      ...piDirs.flatMap((dir) => PI_OPERATOR_LOGIN_FILES.map((name) => childPath(dir, name))),
    ]),
    folders: bothForms([
      ...codexHomes.map((home) => childPath(home, CODEX_SAVED_LOGINS_FOLDER)),
      ...codexHomes.map((home) => childPath(home, "sessions")),
      ...claudeHomes.map((home) => childPath(home, "projects")),
      childPath(userHome, AGY_CLI_FOLDER),
      ...configHomes.map((home) => childPath(home, AGY_CONFIG_FOLDER)),
    ]),
  };
}
