import type { CliProbe } from "../../cli-probe.js";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { SEAT_CREDENTIAL_ENV } from "../../seat-identity/seat-credential.js";
import path from "node:path";
import type Database from "better-sqlite3";
import { publicSeatEnvironment } from "../../seat-launch-environment.js";
import { shellQuote } from "../../shell-quote.js";
import { claudeClassicRendererEnvPrefix } from "../../yolo-mode.js";
import { parseClaudePermissionModes } from "../../permission-drift.js";
import { validateNativePermissionSelection } from "../../native-permission-selection.js";
import { registeredPaneSql } from "../../binding-pane.js";
import { claudeConfigDirLaunchRefusal } from "./claude-config-dir.js";
import type { NodeId } from "../../node-id.js";
import { programOfNative } from "../../runtime.js";

export interface ClaudeLaunchTarget {
  nodeId: NodeId;
  cwd?: string;
  session?: string;
  pane?: string | null;
  /** A successor may have a reserved generation before its tenure is committed. */
  generation?: string;
}

interface TargetSnapshot {
  nodeId: NodeId; runtime: string; cwd: string | null; bindingId: string | null;
  session: string | null; pane: string | null; generation: string | null;
  /** The seat's own Claude config home (nodes.claude_config_dir); null = the daemon's own selection. */
  claudeConfigDir: string | null;
}

/** Dynamic choices use the managed launch environment, not an interactive shell's
 * aliases or startup files. No cache and no persisted environment/credentials.
 * The help child has only the capability environment. Launch adds the existing
 * managed identity/auth channel by variable NAME, never secret values in text.
 */
export class ClaudeManagedLaunch {
  constructor(private readonly db: Database.Database,
    private readonly sessionEnv: Readonly<Record<string, string | undefined>>,
    private readonly rendererEnv: Readonly<NodeJS.ProcessEnv>,
    /** The seat PATH head (SeatLaunchEnvironment.pathHead): prepended to the bound PATH, never searched for claude. */
    private readonly pathHead: () => readonly string[],
    /** `claude --help`, to learn which permission modes the pinned executable accepts. */
    private readonly probe: CliProbe) {}

  private target(nodeId: NodeId): TargetSnapshot {
    // claude_config_dir arrived in migration 129; without it every seat reads as on the daemon's own home.
    const home = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined
      ? "n.claude_config_dir" : "NULL";
    const row = this.db.prepare(`SELECT n.id AS nodeId, n.runtime, n.cwd, ${home} AS claudeConfigDir,
      b.id AS bindingId, b.tmux_session AS session, ${registeredPaneSql(this.db)} AS pane,
      (SELECT generation_uuid FROM occupant_tenures WHERE node_id=n.id
       ORDER BY generation_ordinal DESC LIMIT 1) AS generation
      FROM nodes n LEFT JOIN bindings b ON b.node_id=n.id WHERE n.id=?`).get(nodeId) as TargetSnapshot | undefined;
    if (!row || row.runtime !== "claude-code" || !row.cwd || !path.isAbsolute(row.cwd)) {
      throw new Error("Claude managed launch context is unresolved: an absolute seat cwd and Claude node are required.");
    }
    return row;
  }

  /** Bootstrap shares prepare's stored-node cwd when the binding omits it. */
  boundCwd(nodeId: NodeId): string {
    return this.target(nodeId).cwd!;
  }

  /** The seat's own Claude config home, or null when it runs on the daemon's own selection (or the node is unknown). */
  seatConfigDir(nodeId: NodeId): string | null {
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() === undefined) return null;
    const row = this.db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(nodeId) as { dir: string | null } | undefined;
    return row?.dir ?? null;
  }

  /** Every seat-owned Claude config home on this daemon (distinct; none when the column is absent). */
  knownSeatHomes(): string[] {
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() === undefined) return [];
    return (this.db.prepare("SELECT DISTINCT claude_config_dir AS dir FROM nodes WHERE claude_config_dir IS NOT NULL ORDER BY claude_config_dir").all() as Array<{ dir: string }>).map((r) => r.dir);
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
    return this.sessionEnv.CLAUDE_CONFIG_DIR ? this.configPaths(cwd).statePath : undefined;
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
    if (seatHome || CLAUDE_CONFIG_DIR !== undefined) env.CLAUDE_CONFIG_DIR = configDir;
    if (claudeClassicRendererEnvPrefix(this.rendererEnv)) env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = "1";
    let executable: string | undefined;
    for (const dir of search) {
      const candidate = path.join(dir, programOfNative("claude-code"));
      try { accessSync(candidate, constants.X_OK); if (!statSync(candidate).isFile()) continue; }
      catch { continue; }
      executable = realpathSync(candidate); break;
    }
    if (!executable) throw new Error("Claude managed launch executable is unavailable on the intended PATH; no fallback was selected.");
    const identity = (file: string) => {
      const s = statSync(file);
      return [realpathSync(file), s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs];
    };
    return Object.freeze({ env: Object.freeze(env), configDir, executable,
      fileIdentity: Object.freeze(identity(executable)), cwdIdentity: Object.freeze(identity(cwd).slice(0, 3)) });
  }

  async prepare(request: ClaudeLaunchTarget, mode: string): Promise<{
    assertCurrent: () => void; command: (args: readonly string[], launchEnv?: Readonly<Record<string, string>>) => string; configDir: string; executable: string;
  }> {
    const target = Object.freeze({ ...request });
    const before = this.target(target.nodeId);
    const cwd = before.cwd!;
    if (target.session !== undefined && (!before.pane || !before.generation)) {
      throw new Error("Claude managed launch context is unresolved: a bound pane and current occupant are required.");
    }
    if ((target.cwd !== undefined && target.cwd !== cwd)
      || (target.session !== undefined && target.session !== before.session)
      || (target.pane != null && target.pane !== before.pane)) {
      throw new Error("Claude managed launch target disagrees with the current binding; no input or selection changed.");
    }
    const seatHome = before.claudeConfigDir;
    const homeRefusal = claudeConfigDirLaunchRefusal(seatHome);
    if (homeRefusal) throw new Error(homeRefusal);
    // A head that cannot be built is left out with one diagnostic, as the unmanaged launch falls back: never a new refusal.
    let head: readonly string[] = [];
    try { head = this.pathHead(); }
    catch { console.warn(`[seat launch] Managed launch for ${target.session ?? target.nodeId} has no seat PATH head (seat_bin_unavailable); using the bound PATH.`); }
    const context = this.context(cwd, seatHome, head);
    // This is the existing managed session channel, not arbitrary shell variables.
    // Filter out the explicit capability environment and overwrite launch identity.
    const inherited = Object.keys(this.sessionEnv).filter(key => this.sessionEnv[key] !== undefined
      && !["PATH", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"].includes(key));
    if (inherited.some(key => !/^[A-Z_][A-Z0-9_]*$/.test(key))) throw new Error("Invalid managed environment key.");
    const assertCurrent = () => {
      if (JSON.stringify(this.target(target.nodeId)) !== JSON.stringify(before)
        || JSON.stringify(this.context(cwd, seatHome, head)) !== JSON.stringify(context)
        || JSON.stringify(Object.keys(this.sessionEnv).filter(key => this.sessionEnv[key] !== undefined
          && !["PATH", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"].includes(key))) !== JSON.stringify(inherited)) {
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
    // Expand in the target pane shell, whose terminal can differ from the daemon.
    // Empty and absent values remain absent after env -i.
    const terminal = ["TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
      "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"]
      .map(key => `\${${key}:+"${key}=$${key}"}`);
    return Object.freeze({ assertCurrent, configDir: context.configDir, executable: context.executable, command: (args: readonly string[], launchEnv: Readonly<Record<string, string>> = {}) => {
      assertCurrent();
      const launch = Object.entries(launchEnv).map(([key, value]) => shellQuote(`${key}=${value}`));
      return `cd ${shellQuote(cwd)} && /usr/bin/env -i ${[...assignments, ...forwarded, ...terminal, ...launch, shellQuote(context.executable), ...args.map(shellQuote)].join(" ")}`;
    } });
  }
}
