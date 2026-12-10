import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import { getSeatCwdFault } from "../domain/cwd-resolution.js";
import { nodeCwdFs } from "./node-cwd-fs.js";
import type { CliProbe } from "../domain/cli-probe.js";
import type { NodeId } from "../domain/node-id.js";
import {
  ClaudeManagedLaunch,
  type ClaudeLaunchTargetSnapshot,
  type ClaudeManagedLaunchFiles,
  type ClaudeManagedLaunchStore,
} from "../domain/provider/claude/claude-managed-launch.js";

export class SqliteClaudeManagedLaunchStore implements ClaudeManagedLaunchStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  target(nodeId: NodeId): ClaudeLaunchTargetSnapshot | undefined {
    // claude_config_dir arrived in migration 129; without it every seat reads as on the daemon's own home.
    const home = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined
      ? "n.claude_config_dir" : "NULL";
    return this.db.prepare(`SELECT n.id AS nodeId, n.runtime, n.cwd, ${home} AS claudeConfigDir,
      b.id AS bindingId, b.tmux_session AS session, ${registeredPaneSql(this.db)} AS pane,
      (SELECT generation_uuid FROM occupant_tenures WHERE node_id=n.id
       ORDER BY generation_ordinal DESC LIMIT 1) AS generation
      FROM nodes n LEFT JOIN bindings b ON b.node_id=n.id WHERE n.id=?`).get(nodeId) as ClaudeLaunchTargetSnapshot | undefined;
  }

  seatConfigDir(nodeId: NodeId): string | null {
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() === undefined) return null;
    const row = this.db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(nodeId) as { dir: string | null } | undefined;
    return row?.dir ?? null;
  }

  knownSeatHomes(): string[] {
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() === undefined) return [];
    return (this.db.prepare("SELECT DISTINCT claude_config_dir AS dir FROM nodes WHERE claude_config_dir IS NOT NULL ORDER BY claude_config_dir").all() as Array<{ dir: string }>).map((r) => r.dir);
  }
}

export const nodeClaudeManagedLaunchFiles: ClaudeManagedLaunchFiles = {
  findExecutable(searchDirs, program) {
    for (const dir of searchDirs) {
      const candidate = path.join(dir, program);
      try {
        accessSync(candidate, constants.X_OK);
        if (!statSync(candidate).isFile()) continue;
      } catch {
        continue;
      }
      return realpathSync(candidate);
    }
    return undefined;
  },
  fileIdentity(filePath) {
    const s = statSync(filePath);
    return [realpathSync(filePath), s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs];
  },
  seatCwdFault(dir) {
    return getSeatCwdFault(dir, nodeCwdFs.stat, nodeCwdFs.lstat);
  },
};

export function composeClaudeManagedLaunch(
  db: Database.Database,
  sessionEnv: Readonly<Record<string, string | undefined>>,
  rendererEnv: Readonly<NodeJS.ProcessEnv>,
  pathHead: () => readonly string[],
  probe: CliProbe,
): ClaudeManagedLaunch {
  return new ClaudeManagedLaunch(
    new SqliteClaudeManagedLaunchStore(db),
    nodeClaudeManagedLaunchFiles,
    sessionEnv,
    rendererEnv,
    pathHead,
    probe,
  );
}
