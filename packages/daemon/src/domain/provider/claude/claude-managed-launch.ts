import type { CliProbe } from "../../cli-probe.js";
import type { HostEnvVars } from "../../host-environment.js";
import { SEAT_CREDENTIAL_ENV } from "../../seat-identity/ports.js";
import path from "node:path";
import { publicSeatEnvironment, seatGitHookOverride } from "../../seat-launch-environment.js";
import { NON_INTERACTIVE_GIT_EDITOR, SEAT_GIT_EDITOR_KEYS } from "../../seat/ports.js";
import { shellQuote } from "../../shell-quote.js";
import { claudeClassicRendererEnvPrefix } from "../../yolo-mode.js";
import { parseClaudePermissionModes } from "../../permission-drift.js";
import { validateNativePermissionSelection } from "../../native-permission-selection.js";
import { claudeConfigDirLaunchRefusal } from "./claude-config-dir.js";
import type { SeatCwdFault } from "../../cwd-resolution.js";
import type { NodeId } from "../../node-id.js";
import { programOfNative } from "../../runtime.js";

export interface ClaudeLaunchTarget {
  nodeId: NodeId;
  cwd?: string | undefined;
  session?: string;
  pane?: string | null;
  /** A successor may have a reserved generation before its tenure is committed. */
  generation?: string | undefined;
}

export interface ClaudeLaunchTargetSnapshot {
  nodeId: NodeId; runtime: string; cwd: string | null; bindingId: string | null;
  session: string | null; pane: string | null; generation: string | null;
  /** The seat's own Claude config home (nodes.claude_config_dir); null = the daemon's own selection. */
  claudeConfigDir: string | null;
}

export interface ClaudeManagedLaunchStore {
  target(nodeId: NodeId): ClaudeLaunchTargetSnapshot | undefined;
  seatConfigDir(nodeId: NodeId): string | null;
  knownSeatHomes(): string[];
}

export interface ClaudeManagedLaunchFiles {
  findExecutable(searchDirs: readonly string[], program: string): string | undefined;
  fileIdentity(filePath: string): readonly [string, number, number, number, number, number, number];
  seatCwdFault(dir: string): SeatCwdFault | null;
}

/** Dynamic choices use the managed launch environment, not an interactive shell's
 * aliases or startup files. No cache and no persisted environment/credentials.
 * The help child has only the capability environment. Launch adds the existing
 * managed identity/auth channel by variable NAME, never secret values in text.
 */
export class ClaudeManagedLaunch {
  private readonly store: ClaudeManagedLaunchStore;
  private readonly files: ClaudeManagedLaunchFiles;
  private readonly sessionEnv: Readonly<Record<string, string | undefined>>;
  private readonly rendererEnv: HostEnvVars;
  /** The seat PATH head (SeatLaunchEnvironment.pathHead): prepended to the bound PATH, never searched for claude. */
  private readonly pathHead: () => readonly string[];
  /** `claude --help`, to learn which permission modes the pinned executable accepts. */
  private readonly probe: CliProbe;
  constructor(store: ClaudeManagedLaunchStore,
    files: ClaudeManagedLaunchFiles,
    sessionEnv: Readonly<Record<string, string | undefined>>,
    rendererEnv: HostEnvVars,
    pathHead: () => readonly string[],
    probe: CliProbe) {
    this.store = store;
    this.files = files;
    this.sessionEnv = sessionEnv;
    this.rendererEnv = rendererEnv;
    this.pathHead = pathHead;
    this.probe = probe;
  }

  private target(nodeId: NodeId): ClaudeLaunchTargetSnapshot & { cwd: string } {
    const row = this.store.target(nodeId);
    if (row?.runtime !== "claude-code" || !row.cwd || !path.isAbsolute(row.cwd)) {
      throw new Error("Claude managed launch context is unresolved: an absolute seat cwd and Claude node are required.");
    }
    return { ...row, cwd: row.cwd };
  }

  /** Bootstrap shares prepare's stored-node cwd when the binding omits it. */
  boundCwd(nodeId: NodeId): string {
    return this.target(nodeId).cwd;
  }

  /** The seat's own Claude config home, or null when it runs on the daemon's own selection (or the node is unknown). */
  seatConfigDir(nodeId: NodeId): string | null {
    return this.store.seatConfigDir(nodeId);
  }

  /** Every seat-owned Claude config home on this daemon (distinct; none when the column is absent). */
  knownSeatHomes(): string[] {
    return this.store.knownSeatHomes();
  }

  /** Bootstrap and the launched child must use the same native selection.
   * Unset config uses HOME/.claude.json; even an explicit default-looking
   * directory selects <configDir>/.claude.json instead (#154/#225).
   * A seat's own home (already canonical and absolute) wins over the daemon's selection.
   */
  configPaths(cwd: string, seatHome?: string | null): { configDir: string; statePath: string } {
    const { HOME, CLAUDE_CONFIG_DIR } = this.sessionEnv;
    if (!HOME || !path.isAbsolute(HOME)) throw new Error("Claude managed launch context is unresolved: absolute HOME is required.");
    if (seatHome) return { configDir: seatHome, statePath: path.join(seatHome, ".claude.json") };
    const configDir = path.resolve(cwd, CLAUDE_CONFIG_DIR ?? path.join(HOME, ".claude"));
    return { configDir, statePath: path.join(CLAUDE_CONFIG_DIR === undefined ? HOME : configDir, ".claude.json") };
  }

  /** The state file under the daemon's own non-empty CLAUDE_CONFIG_DIR, or undefined when the daemon
   * selects none. Classic bootstrap provisions it in addition to HOME/.claude.json. */
  selectedStatePath(cwd: string): string | undefined {
    return this.sessionEnv["CLAUDE_CONFIG_DIR"] ? this.configPaths(cwd).statePath : undefined;
  }

  private context(cwd: string, seatHome: string | null, head: readonly string[]) {
    const { PATH, HOME, CLAUDE_CONFIG_DIR } = this.sessionEnv;
    if (!PATH || !HOME || !path.isAbsolute(HOME)) throw new Error("Claude managed launch context is unresolved: managed PATH and absolute HOME are required.");
    // Relative/empty PATH entries are interpreted at the intended seat cwd,
    // including for /usr/bin/env shebangs inside the selected executable.
    const search = PATH.split(path.delimiter).map(p => path.resolve(cwd, p));
    const { configDir } = this.configPaths(cwd, seatHome);
    // `env -i` drops the pane's PATH, so the seat PATH head goes first here; the executable is still found on the bound PATH alone.
    const env: Record<string, string> = { PATH: [...head, ...search].join(path.delimiter), HOME };
    // Session storage needs a directory, but exporting the default changes
    // Claude's global config selection. Preserve an unset native selection.
    // `env -i` drops the pane's environment, so a seat's own home is stated here.
    if (seatHome || CLAUDE_CONFIG_DIR !== undefined) env["CLAUDE_CONFIG_DIR"] = configDir;
    if (claudeClassicRendererEnvPrefix(this.rendererEnv)) env["CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"] = "1";
    const executable = this.files.findExecutable(search, programOfNative("claude-code"));
    if (!executable) throw new Error("Claude managed launch executable is unavailable on the intended PATH; no fallback was selected.");
    return Object.freeze({ env: Object.freeze(env), configDir, executable,
      fileIdentity: Object.freeze(this.files.fileIdentity(executable)), cwdIdentity: Object.freeze(this.files.fileIdentity(cwd).slice(0, 3)) });
  }

  async prepare(request: ClaudeLaunchTarget, mode: string): Promise<{
    assertCurrent: () => void; command: (args: readonly string[], launchEnv?: Readonly<Record<string, string>>) => string; configDir: string; executable: string;
  }> {
    const target = Object.freeze({ ...request });
    const before = this.target(target.nodeId);
    const cwd = before.cwd;
    if (target.session !== undefined && (!before.pane || !before.generation)) {
      throw new Error("Claude managed launch context is unresolved: a bound pane and current occupant are required.");
    }
    if ((target.cwd !== undefined && target.cwd !== cwd)
      || (target.session !== undefined && target.session !== before.session)
      || (target.pane != null && target.pane !== before.pane)) {
      throw new Error("Claude managed launch target disagrees with the current binding; no input or selection changed.");
    }
    const seatHome = before.claudeConfigDir;
    const homeRefusal = claudeConfigDirLaunchRefusal(seatHome, (dir) => this.files.seatCwdFault(dir));
    if (homeRefusal) throw new Error(homeRefusal);
    // A head that cannot be built is left out with one diagnostic, as the unmanaged launch falls back: never a new refusal.
    let head: readonly string[] = [];
    try { head = this.pathHead(); }
    catch { console.warn(`[seat launch] Managed launch for ${target.session ?? target.nodeId} has no seat PATH head (seat_bin_unavailable); using the bound PATH.`); }
    const context = this.context(cwd, seatHome, head);
    // This is the existing managed session channel, not arbitrary shell variables.
    // Filter out the explicit capability environment and overwrite launch identity.
    const excludedFromInherited: Set<string> = new Set(["PATH", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", ...SEAT_GIT_EDITOR_KEYS]);
    const inherited = Object.keys(this.sessionEnv).filter(key => this.sessionEnv[key] !== undefined && !excludedFromInherited.has(key));
    if (inherited.some(key => !/^[A-Z_][A-Z0-9_]*$/.test(key))) throw new Error("Invalid managed environment key.");
    const assertCurrent = () => {
      if (JSON.stringify(this.target(target.nodeId)) !== JSON.stringify(before)
        || JSON.stringify(this.context(cwd, seatHome, head)) !== JSON.stringify(context)
        || JSON.stringify(Object.keys(this.sessionEnv).filter(key => this.sessionEnv[key] !== undefined
          && !excludedFromInherited.has(key))) !== JSON.stringify(inherited)) {
        throw new Error("Claude managed launch context changed during capability discovery/input; retry explicitly.");
      }
    };
    const help = await this.probe.toolHelp({ executable: context.executable, cwd, env: context.env, timeoutMs: 5000 })
      .catch(() => { throw new Error("Claude managed capability query failed; no fallback was selected."); });
    assertCurrent();
    validateNativePermissionSelection("claude-code", mode, parseClaudePermissionModes(help));
    const generation = target.generation ?? before.generation;
    const identity: Record<string, string> = { OPENRIG_NODE_ID: target.nodeId, OPENRIG_RUNTIME: "claude-code",
      ...(before.session ? { OPENRIG_SESSION_NAME: before.session } : {}),
      ...(generation ? { OPENRIG_OCCUPANT_GENERATION: generation } : {}) };
    const publicEnv = publicSeatEnvironment(this.sessionEnv);
    const assignments = Object.entries({ ...context.env, ...publicEnv, ...identity }).map(([key, value]) => shellQuote(`${key}=${value}`));
    // workspaces-8en0: the seat's own credential is not the daemon's session env, so it is named here. Like the rest it is forwarded as
    // "${NAME-}", expanded by the pane shell from the env the launch channel set, so its value never appears on the typed line.
    const forwarded = [...new Set([...inherited.filter(key => !(key in identity) && !(key in publicEnv)), SEAT_CREDENTIAL_ENV, "BEADS_ACTOR"])].map(key => `"${key}=\${${key}-}"`);
    // workspaces-0ik2: Claude seats run Bash tool commands non-interactively. Preserve any non-empty user/seat
    // value in the pane shell (daemon env, launch env, or rc) and default unset/empty to `true`.
    const gitEditors = SEAT_GIT_EDITOR_KEYS.map(key => `"${key}=\${${key}:-${NON_INTERACTIVE_GIT_EDITOR}}"`);
    // workspaces-f286 review F1: env -i passes only what it is given, so the git hook override is given here too, after the forwarded
    // git config entries the seat inherits (they are in sessionEnv), so it appends to them (env takes the last of a repeated name).
    const gitHooks = Object.entries(seatGitHookOverride(this.sessionEnv)).map(([key, value]) => shellQuote(`${key}=${value}`));
    // Expand in the target pane shell, whose terminal can differ from the daemon.
    // Empty and absent values remain absent after env -i.
    const terminal = ["TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
      "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"]
      .map(key => `\${${key}:+"${key}=$${key}"}`);
    return Object.freeze({ assertCurrent, configDir: context.configDir, executable: context.executable, command: (args: readonly string[], launchEnv: Readonly<Record<string, string>> = {}) => {
      assertCurrent();
      const launch = Object.entries(launchEnv).map(([key, value]) => shellQuote(`${key}=${value}`));
      return `cd ${shellQuote(cwd)} && /usr/bin/env -i ${[...assignments, ...forwarded, ...gitHooks, ...gitEditors, ...terminal, ...launch, shellQuote(context.executable), ...args.map(shellQuote)].join(" ")}`;
    } });
  }
}
