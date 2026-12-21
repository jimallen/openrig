import { SqliteResumeTokenFacts } from "./sqlite-resume-token-facts.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type Database from "better-sqlite3";
import type { RigId } from "../domain/rig-id.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { HandoverSeat, SeatHandoverFacts } from "../domain/seat-handover-persistence.js";
import { NativePermissionStore } from "../domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "./sqlite-native-permission-records.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";
import { discoverResumeToken } from "../domain/agent-images/resume-token-discovery.js";
import { SqliteAppliedLaunchObservations } from "./sqlite-applied-launch-observations.js";
import type { DiscoveryOutcome } from "../domain/agent-images/resume-token-discovery.js";
import type { NodeBinding } from "../domain/runtime-adapter.js";
import type { EffortResolution } from "../domain/seat-effort.js";
interface NodeRow {
  id: NodeId;
  runtime: string | null;
  cwd: string | null;
  // 0.5.2-07: the seat's SPEC-pinned model, threaded onto the successor binding so handover
  // does not silently revert a spec-pinned seat to the runtime default (adapter emits -m/--model).
  model: string | null;
  // 0.5.2-07 A4-profile: the seat's SPEC-pinned codex config profile (nodes.codex_config_profile),
  // threaded onto the successor binding for the same reason as model — the adapter emits `-p <profile>`.
  codex_config_profile: string | null;
  // #75: the seat's authored reasoning effort (nodes.effort). The successor binding reads the shared
  // resolver (OPR.0.7.0.7: a saved seat choice first), not this column alone.
  effort: string | null;
  // The seat's declared remote_control (nodes.remote_control, 1/NULL), threaded onto the successor binding.
  remote_control: number | null;
  chrome: number | null;
  // The seat's declared ask_in_modal (nodes.ask_in_modal, 1/NULL; NULL when the column is missing), threaded onto the successor binding.
  ask_in_modal: number | null;
  // The seat's declared code_mode (nodes.code_mode, migration 133, 1/NULL; NULL when the column is missing), threaded the same way.
  code_mode: number | null;
  // The seat's own Claude config home (nodes.claude_config_dir; null = the daemon's own), carried to the successor's env.
  claude_config_dir: string | null;
}

export class SqliteSeatHandoverFacts implements SeatHandoverFacts {
  private readonly db: Database.Database;
  private readonly sessionNames: SqliteSessionNameLookup;
  private readonly resumeFacts: SqliteResumeTokenFacts;
  constructor(db: Database.Database) {
    this.db = db;
    this.sessionNames = new SqliteSessionNameLookup(db);
    this.resumeFacts = new SqliteResumeTokenFacts(db, this.sessionNames);
  }
  seat(rigId: RigId, logicalId: LogicalId): HandoverSeat | null {
    const row = this.db.prepare(
      "SELECT id, runtime, cwd, model, codex_config_profile, effort, remote_control FROM nodes WHERE rig_id = ? AND logical_id = ?"
    ).get(rigId, logicalId) as NodeRow | undefined;
    if (!row) return null;
    // The seat's own Claude home (migration 129); a database without the column reads as the daemon's own home.
    const hasClaudeHome = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined;
    row.claude_config_dir = hasClaudeHome
      ? (this.db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(row.id) as { dir: string | null }).dir : null;
    // The seat's ask_in_modal declaration (migration 131); a database without the column reads as undeclared.
    const hasAskInModal = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'ask_in_modal'").get() !== undefined;
    row.ask_in_modal = hasAskInModal
      ? (this.db.prepare("SELECT ask_in_modal AS v FROM nodes WHERE id = ?").get(row.id) as { v: number | null }).v : null;
    // The seat's code_mode declaration (migration 133, workspaces-o9o.123). A database without the column predates Code Mode and reads
    // as off, as at base; with the column, NULL is undeclared (the default-on policy decides) and 1 / 0 are explicit (workspaces-vf4pb.1).
    const hasCodeMode = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'code_mode'").get() !== undefined;
    row.code_mode = hasCodeMode
      ? (this.db.prepare("SELECT code_mode AS v FROM nodes WHERE id = ?").get(row.id) as { v: number | null }).v : null;
    const hasChrome = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'chrome'").get() !== undefined;
    row.chrome = hasChrome ? (this.db.prepare("SELECT chrome AS v FROM nodes WHERE id = ?").get(row.id) as { v: number | null }).v : null;
    return { id: row.id, runtime: row.runtime, cwd: row.cwd, model: row.model,
      codexConfigProfile: row.codex_config_profile, remoteControl: row.remote_control === 1, ...(row.chrome === 1 ? { chrome: true } : {}),
      askInModal: row.ask_in_modal === 1, ...(!hasCodeMode ? { codeMode: false } : row.code_mode === 1 ? { codeMode: true } : row.code_mode === 0 ? { codeMode: false } : {}), claudeConfigDir: row.claude_config_dir };
  }

  launchOverride(nodeId: NodeId, runtime: string): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault"> { return new NativePermissionStore(new SqliteNativePermissionRecords(this.db)).launchOverride(nodeId, runtime); }
  effort(nodeId: NodeId): EffortResolution | null { return new SqliteSeatReader(this.db).savedEffortOf(nodeId); }
  discoverResumeToken(source: string): DiscoveryOutcome { return discoverResumeToken(this.resumeFacts, source); }
  invalidateLaunchObservation(generation: string): void { new SqliteAppliedLaunchObservations(this.db).invalidateGeneration(generation); }
}
