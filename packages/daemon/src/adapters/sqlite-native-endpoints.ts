import type Database from "better-sqlite3";
import type { NativeEndpointProbeRepair, NativeEndpointSnapshot, NativeEndpointWrite, NativeEndpoints } from "../domain/native-endpoints.js";
import { nodeId as mintNodeId, type NodeId } from "../domain/node-id.js";
import { sessionName, type SessionName } from "../domain/session-name.js";
import { storedTimeOf } from "../domain/time-values.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

interface NativeEndpointSqlRow {
  node_id: string;
  session_name: string | null;
  generation: string | null;
  socket_path: string | null;
  transcript_path: string | null;
  claude_pid: number | null;
  exec_path: string | null;
  claude_version: string | null;
  probe_result: string | null;
  name_envelope?: number | null;
  registered_at: string;
}

export class SqliteNativeEndpoints implements NativeEndpoints {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  available(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_native_endpoints'").get() !== undefined;
  }

  get(nodeId: NodeId): NativeEndpointSnapshot | null {
    const row = this.db.prepare("SELECT * FROM seat_native_endpoints WHERE node_id = ?").get(nodeId) as NativeEndpointSqlRow | undefined;
    if (!row) return null;
    return {
      nodeId: mintNodeId(row.node_id),
      sessionName: row.session_name === null ? null : sessionName(row.session_name),
      generation: row.generation,
      socketPath: row.socket_path,
      transcriptPath: row.transcript_path,
      claudePid: row.claude_pid === null ? null : safeSqliteInteger(row.claude_pid, "seat_native_endpoints.claude_pid"),
      execPath: row.exec_path,
      claudeVersion: row.claude_version,
      probeResult: row.probe_result,
      nameEnvelope: row.name_envelope === null || row.name_envelope === undefined ? null : row.name_envelope === 1,
      registration: storedTimeOf(row.registered_at),
    };
  }

  upsert(endpoint: NativeEndpointWrite): void {
    this.db.prepare(`INSERT INTO seat_native_endpoints (node_id, session_name, generation, socket_path, transcript_path, claude_pid, exec_path, claude_version, probe_result, name_envelope, registered_at)
      VALUES (@node_id, @session_name, @generation, @socket_path, @transcript_path, @claude_pid, @exec_path, @claude_version, @probe_result, @name_envelope, @registered_at)
      ON CONFLICT(node_id) DO UPDATE SET session_name=excluded.session_name, generation=excluded.generation, socket_path=excluded.socket_path,
        transcript_path=excluded.transcript_path, claude_pid=excluded.claude_pid, exec_path=excluded.exec_path, claude_version=excluded.claude_version,
        probe_result=excluded.probe_result, name_envelope=excluded.name_envelope, registered_at=excluded.registered_at`).run({
      node_id: endpoint.nodeId,
      session_name: endpoint.sessionName,
      generation: endpoint.generation,
      socket_path: endpoint.socketPath,
      transcript_path: endpoint.transcriptPath,
      claude_pid: endpoint.claudePid === null ? null : safeSqliteInteger(endpoint.claudePid, "seat_native_endpoints.claude_pid"),
      exec_path: endpoint.execPath,
      claude_version: endpoint.claudeVersion,
      probe_result: endpoint.probeResult,
      name_envelope: endpoint.nameEnvelope === null ? null : endpoint.nameEnvelope ? 1 : 0,
      registered_at: endpoint.registeredAtText,
    });
  }

  repairProbe(input: NativeEndpointProbeRepair): void {
    const claudePid = input.claudePid === null ? null : safeSqliteInteger(input.claudePid, "seat_native_endpoints.claude_pid");
    this.db.prepare("UPDATE seat_native_endpoints SET exec_path=@exec_path, claude_version=@claude_version, probe_result='pass', name_envelope=@name_envelope WHERE node_id=@node_id AND claude_pid=@claude_pid AND probe_result=@was")
      .run({ exec_path: input.execPath, claude_version: input.version, name_envelope: input.nameEnvelope ? 1 : 0, node_id: input.nodeId, claude_pid: claudePid, was: input.was });
  }

  sessions(): { seat: SessionName; transcript: string | null }[] {
    const rows = this.db.prepare("SELECT session_name AS seat, transcript_path AS transcript FROM seat_native_endpoints WHERE session_name IS NOT NULL").all() as { seat: string; transcript: string | null }[];
    return rows.map((row) => ({ seat: sessionName(row.seat), transcript: row.transcript }));
  }
}
