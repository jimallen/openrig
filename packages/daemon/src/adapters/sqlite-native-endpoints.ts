import type Database from "better-sqlite3";
import type { NativeEndpointProbeRepair, NativeEndpointRow, NativeEndpointSnapshot, NativeEndpointWrite, NativeEndpoints } from "../domain/native-endpoints.js";
import { nodeId as mintNodeId, type NodeId } from "../domain/node-id.js";
import { sessionName, type SessionName } from "../domain/session-name.js";
import { instantOf, timeTextOf } from "../domain/time-values.js";

/** Preserve the Date.parse decision used for an existing native registration, including offset spellings. */
function legacyRegistrationTime(text: string): NativeEndpointSnapshot["registration"] {
  const ms = Date.parse(text);
  return { text: timeTextOf(text), at: Number.isFinite(ms) ? instantOf(new Date(ms)) : null };
}

export class SqliteNativeEndpoints implements NativeEndpoints {
  constructor(private readonly db: Database.Database) {}

  available(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_native_endpoints'").get() !== undefined;
  }

  get(nodeId: NodeId): NativeEndpointSnapshot | null {
    const row = this.db.prepare("SELECT * FROM seat_native_endpoints WHERE node_id = ?").get(nodeId) as NativeEndpointRow | undefined;
    if (!row) return null;
    const { registered_at, ...endpoint } = row;
    return { ...endpoint, node_id: mintNodeId(endpoint.node_id), session_name: endpoint.session_name === null ? null : sessionName(endpoint.session_name),
      registration: legacyRegistrationTime(registered_at) };
  }

  upsert(endpoint: NativeEndpointWrite): void {
    const { registeredAtText, ...fields } = endpoint;
    this.db.prepare(`INSERT INTO seat_native_endpoints (node_id, session_name, generation, socket_path, transcript_path, claude_pid, exec_path, claude_version, probe_result, name_envelope, registered_at)
      VALUES (@node_id, @session_name, @generation, @socket_path, @transcript_path, @claude_pid, @exec_path, @claude_version, @probe_result, @name_envelope, @registered_at)
      ON CONFLICT(node_id) DO UPDATE SET session_name=excluded.session_name, generation=excluded.generation, socket_path=excluded.socket_path,
        transcript_path=excluded.transcript_path, claude_pid=excluded.claude_pid, exec_path=excluded.exec_path, claude_version=excluded.claude_version,
        probe_result=excluded.probe_result, name_envelope=excluded.name_envelope, registered_at=excluded.registered_at`).run({ ...fields, registered_at: registeredAtText });
  }

  repairProbe(input: NativeEndpointProbeRepair): void {
    this.db.prepare("UPDATE seat_native_endpoints SET exec_path=@exec_path, claude_version=@claude_version, probe_result='pass', name_envelope=@name_envelope WHERE node_id=@node_id AND claude_pid=@claude_pid AND probe_result=@was")
      .run({ exec_path: input.execPath, claude_version: input.version, name_envelope: input.nameEnvelope ? 1 : 0, node_id: input.nodeId, claude_pid: input.claudePid, was: input.was });
  }

  sessions(): Array<{ seat: SessionName; transcript: string | null }> {
    const rows = this.db.prepare("SELECT session_name AS seat, transcript_path AS transcript FROM seat_native_endpoints WHERE session_name IS NOT NULL").all() as Array<{ seat: string; transcript: string | null }>;
    return rows.map((row) => ({ seat: sessionName(row.seat), transcript: row.transcript }));
  }
}
