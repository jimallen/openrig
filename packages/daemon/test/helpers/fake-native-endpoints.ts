import type { NativeEndpointRow } from "../../src/domain/claude-native-inbox.js";
import type { NativeEndpointProbeRepair, NativeEndpointSnapshot, NativeEndpointWrite, NativeEndpoints } from "../../src/domain/native-endpoints.js";
import type { NodeId } from "../../src/domain/node-id.js";
import type { SessionName } from "../../src/domain/session-name.js";
import { instantOf, timeTextOf } from "../../src/domain/time-values.js";

/** An in-memory endpoint store for domain and adapter contract tests. */
export class FakeNativeEndpoints implements NativeEndpoints {
  private readonly rows = new Map<string, NativeEndpointSnapshot>();
  private closed = false;
  constructor(private hasTable = true) {}
  private check(): void { if (this.closed) throw new Error("endpoint store is closed"); }
  private checkTable(): void { this.check(); if (!this.hasTable) throw new Error("endpoint table is missing"); }
  close(): void { this.closed = true; }
  drop(): void { this.hasTable = false; this.rows.clear(); }
  available(): boolean { this.check(); return this.hasTable; }
  get(nodeId: NodeId): NativeEndpointSnapshot | null {
    this.checkTable(); const row = this.rows.get(nodeId);
    return row ? { ...row, registration: { ...row.registration } } : null;
  }
  upsert(row: NativeEndpointWrite): void {
    this.checkTable();
    const { registeredAtText, ...endpoint } = row;
    const ms = Date.parse(registeredAtText);
    this.rows.set(row.node_id, { ...endpoint, registration: { text: registeredAtText, at: Number.isFinite(ms) ? instantOf(new Date(ms)) : null } });
  }
  repairProbe(input: NativeEndpointProbeRepair): void {
    this.checkTable();
    const row = this.rows.get(input.nodeId);
    // SQLite's equality comparison cannot match NULL for either predicate.
    if (row && input.claudePid !== null && input.was !== null && row.claude_pid === input.claudePid && row.probe_result === input.was) {
      this.rows.set(input.nodeId, { ...row, exec_path: input.execPath, claude_version: input.version, probe_result: "pass", name_envelope: input.nameEnvelope ? 1 : 0 });
    }
  }
  sessions(): Array<{ seat: SessionName; transcript: string | null }> {
    this.checkTable();
    return [...this.rows.values()].flatMap((row) => row.session_name === null ? [] : [{ seat: row.session_name, transcript: row.transcript_path }]);
  }
  put(row: NativeEndpointRow): void {
    const { registered_at, ...endpoint } = row;
    this.upsert({ ...endpoint, name_envelope: row.name_envelope ?? null, registeredAtText: timeTextOf(registered_at) });
  }
  rowFor(nodeId: NodeId): NativeEndpointRow | null {
    const row = this.get(nodeId);
    if (!row) return null;
    const { registration, ...endpoint } = row;
    return { ...endpoint, registered_at: registration.text };
  }
}
