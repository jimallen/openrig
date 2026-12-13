import type { NativeEndpointRow } from "../../src/domain/claude-native-inbox.js";
import type { NativeEndpointProbeRepair, NativeEndpointSnapshot, NativeEndpointWrite, NativeEndpoints } from "../../src/domain/native-endpoints.js";
import type { NodeId } from "../../src/domain/node-id.js";
import type { SessionName } from "../../src/domain/session-name.js";
import { storedTimeOf, timeTextOf } from "../../src/domain/time-values.js";

/** An in-memory endpoint store for domain and adapter contract tests. */
export class FakeNativeEndpoints implements NativeEndpoints {
  private hasTable: boolean;
  private readonly rows: Map<string, NativeEndpointSnapshot> = new Map();
  private closed = false;
  constructor(hasTable = true) {
    this.hasTable = hasTable;
  }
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
    this.rows.set(row.nodeId, { ...endpoint, registration: storedTimeOf(registeredAtText) });
  }
  repairProbe(input: NativeEndpointProbeRepair): void {
    this.checkTable();
    const row = this.rows.get(input.nodeId);
    // SQLite's equality comparison cannot match NULL for either predicate.
    if (row && input.claudePid !== null && input.was !== null && row.claudePid === input.claudePid && row.probeResult === input.was) {
      this.rows.set(input.nodeId, { ...row, execPath: input.execPath, claudeVersion: input.version, probeResult: "pass", nameEnvelope: input.nameEnvelope });
    }
  }
  sessions(): { seat: SessionName; transcript: string | null }[] {
    this.checkTable();
    return [...this.rows.values()].flatMap((row) => row.sessionName === null ? [] : [{ seat: row.sessionName, transcript: row.transcriptPath }]);
  }
  put(row: NativeEndpointRow): void {
    const { registeredAt, ...endpoint } = row;
    this.upsert({ ...endpoint, nameEnvelope: row.nameEnvelope ?? null, registeredAtText: registeredAt });
  }
  rowFor(nodeId: NodeId): NativeEndpointRow | null {
    const row = this.get(nodeId);
    if (!row) return null;
    const { registration, ...endpoint } = row;
    return { ...endpoint, registeredAt: timeTextOf(registration.text) };
  }
}
