import type Database from "better-sqlite3";
import { applyEdgSnapshot } from "../domain/edg/edg-snapshot-record.js";
import type { EdgGraphSnapshot, EdgRecordResult } from "../domain/edg/edg-snapshot.js";
import { timeTextOf, type TimeText } from "../domain/time-values.js";
import type { BypassedBoundary, EdgGraphStore, ExecutionStatus, GraphScope, GraphStatus, SelectorKind, StoredEdgCertificate, StoredEdgExecution, StoredEdgGraph } from "../domain/edg/edg-graph-store.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

type Row = Record<string, unknown>;
function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`invalid stored EDG ${key}`);
  return value;
}
function nullableText(row: Row, key: string): string | null {
  return row[key] === null ? null : text(row, key);
}
function integer(row: Row, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`invalid stored EDG ${key}`);
  return value;
}
function member<T extends string>(row: Row, key: string, values: readonly T[]): T {
  const value = text(row, key);
  const found = values.find(candidate => candidate === value);
  if (found === undefined) throw new Error(`invalid stored EDG ${key}`);
  return found;
}
const boundaries: readonly BypassedBoundary["kind"][] = ["in_seat_turn", "daemon_workflow_step", "seat_wakeup"];
const selectorKinds: readonly SelectorKind["kind"][] = ["deterministic", "jev"];
const graphScopes: readonly GraphScope["kind"][] = ["in_seat", "workflow", "queue_continuation"];
const graphStatuses: readonly GraphStatus["kind"][] = ["active", "completed", "aborted_fallback", "failed"];
const executionStatuses: readonly ExecutionStatus["kind"][] = ["running", "ok", "failed", "skipped", "timeout"];

export class SqliteEdgGraphStore implements EdgGraphStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }
  recordSnapshot(snapshot: EdgGraphSnapshot): EdgRecordResult {
    return this.db.transaction(() => applyEdgSnapshot(this, snapshot)).immediate();
  }
  insertGraph(g: StoredEdgGraph): void {
    this.db.prepare(`INSERT INTO edg_graphs (graph_id,graph_hash,scope,rig_id,owner_session,workflow_instance_id,root_qitem_id,spec_json,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(g.graphId,g.graphHash,g.scope.kind,g.rigId,g.ownerSession,g.workflowInstanceId,g.rootQitemId,g.specJson,g.status.kind,g.createdAt,g.updatedAt);
  }
  insertGraphIfAbsent(g: StoredEdgGraph): boolean {
    const res = this.db.prepare(`INSERT OR IGNORE INTO edg_graphs (graph_id,graph_hash,scope,rig_id,owner_session,workflow_instance_id,root_qitem_id,spec_json,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(g.graphId,g.graphHash,g.scope.kind,g.rigId,g.ownerSession,g.workflowInstanceId,g.rootQitemId,g.specJson,g.status.kind,g.createdAt,g.updatedAt);
    return res.changes > 0;
  }
  updateGraphStatus(id: string, status: GraphStatus, updatedAt: TimeText): boolean {
    return this.db.prepare("UPDATE edg_graphs SET status = ?, updated_at = ? WHERE graph_id = ?").run(status.kind, updatedAt, id).changes === 1;
  }
  compareAndSwapGraphStatus(id: string, expectedStatus: GraphStatus, nextStatus: GraphStatus, updatedAt: TimeText): boolean {
    return this.db.prepare("UPDATE edg_graphs SET status = ?, updated_at = ? WHERE graph_id = ? AND status = ?")
      .run(nextStatus.kind, updatedAt, id, expectedStatus.kind).changes === 1;
  }
  insertExecution(e: StoredEdgExecution): void {
    const attempt = safeSqliteInteger(e.attempt, "edg_node_executions.attempt");
    const exitCode = e.exitCode === null ? null : safeSqliteInteger(e.exitCode, "edg_node_executions.exit_code");
    this.db.prepare(`INSERT INTO edg_node_executions (execution_id,graph_id,node_id,attempt,status,exit_code,stdout_tail,stderr_tail,spill_path,receipt_hash,started_at,finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.executionId,e.graphId,e.nodeId,attempt,e.status.kind,exitCode,e.stdoutTail,e.stderrTail,e.spillPath,e.receiptHash,e.startedAt,e.finishedAt);
  }
  insertExecutionIfAbsent(e: StoredEdgExecution): boolean {
    const attempt = safeSqliteInteger(e.attempt, "edg_node_executions.attempt");
    const exitCode = e.exitCode === null ? null : safeSqliteInteger(e.exitCode, "edg_node_executions.exit_code");
    return this.db.prepare(`INSERT OR IGNORE INTO edg_node_executions (execution_id,graph_id,node_id,attempt,status,exit_code,stdout_tail,stderr_tail,spill_path,receipt_hash,started_at,finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.executionId,e.graphId,e.nodeId,attempt,e.status.kind,exitCode,e.stdoutTail,e.stderrTail,e.spillPath,e.receiptHash,e.startedAt,e.finishedAt).changes === 1;
  }
  updateExecution(e: StoredEdgExecution): boolean {
    const attempt = safeSqliteInteger(e.attempt, "edg_node_executions.attempt");
    const exitCode = e.exitCode === null ? null : safeSqliteInteger(e.exitCode, "edg_node_executions.exit_code");
    return this.db.prepare(`UPDATE edg_node_executions SET status = ?, exit_code = ?, stdout_tail = ?, stderr_tail = ?, spill_path = ?,
      receipt_hash = ?, started_at = ?, finished_at = ? WHERE execution_id = ? AND graph_id = ? AND node_id = ? AND attempt = ?`)
      .run(e.status.kind,exitCode,e.stdoutTail,e.stderrTail,e.spillPath,e.receiptHash,e.startedAt,e.finishedAt,e.executionId,e.graphId,e.nodeId,attempt).changes === 1;
  }
  insertCertificate(c: StoredEdgCertificate): void {
    const selectorTokens = c.selectorTokens.kind === "unmeasured" ? null : safeSqliteInteger(c.selectorTokens.value, "edg_substitution_certificates.selector_tokens");
    this.db.prepare(`INSERT INTO edg_substitution_certificates (cert_id,graph_id,graph_hash,node_id,pred_receipt_hashes_json,exact_args_hash,receipt_hash,bypassed_boundary,selector_kind,selector_tokens,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(c.certId,c.graphId,c.graphHash,c.nodeId,c.predReceiptHashesJson,c.exactArgsHash,c.receiptHash,c.bypassedBoundary.kind,c.selectorKind.kind,selectorTokens,c.createdAt);
  }
  getGraph(id: string): StoredEdgGraph | null {
    const r = this.db.prepare("SELECT * FROM edg_graphs WHERE graph_id = ?").get(id) as Row | undefined;
    return r === undefined ? null : this.graphFromRow(r);
  }
  listGraphs(): StoredEdgGraph[] {
    return (this.db.prepare("SELECT * FROM edg_graphs ORDER BY rowid").all() as Row[]).map(r => this.graphFromRow(r));
  }
  listActiveGraphsByScope(scope: GraphScope): StoredEdgGraph[] {
    return (this.db.prepare("SELECT * FROM edg_graphs WHERE scope = ? AND status = 'active' ORDER BY rowid").all(scope.kind) as Row[]).map(r => this.graphFromRow(r));
  }
  private graphFromRow(r: Row): StoredEdgGraph {
    return { graphId: text(r,"graph_id"), graphHash: text(r,"graph_hash"), scope: { kind: member(r,"scope",graphScopes) },
      rigId: nullableText(r,"rig_id"), ownerSession: nullableText(r,"owner_session"), workflowInstanceId: nullableText(r,"workflow_instance_id"),
      rootQitemId: nullableText(r,"root_qitem_id"), specJson: text(r,"spec_json"), status: { kind: member(r,"status",graphStatuses) },
      createdAt: timeTextOf(text(r,"created_at")), updatedAt: timeTextOf(text(r,"updated_at")) };
  }
  listExecutions(id: string): StoredEdgExecution[] {
    const rows = this.db.prepare("SELECT * FROM edg_node_executions WHERE graph_id = ? ORDER BY rowid").all(id) as Row[];
    return rows.map(r => this.executionFromRow(r));
  }
  getExecution(id: string): StoredEdgExecution | null {
    const r = this.db.prepare("SELECT * FROM edg_node_executions WHERE execution_id = ?").get(id) as Row | undefined;
    return r === undefined ? null : this.executionFromRow(r);
  }
  private executionFromRow(r: Row): StoredEdgExecution {
    return { executionId: text(r,"execution_id"), graphId: text(r,"graph_id"), nodeId: text(r,"node_id"),
      attempt: integer(r,"attempt"), status: { kind: member(r,"status",executionStatuses) }, exitCode: r["exit_code"] === null ? null : integer(r,"exit_code"),
      stdoutTail: nullableText(r,"stdout_tail"), stderrTail: nullableText(r,"stderr_tail"), spillPath: nullableText(r,"spill_path"),
      receiptHash: text(r,"receipt_hash"), startedAt: timeTextOf(text(r,"started_at")), finishedAt: r["finished_at"] === null ? null : timeTextOf(text(r,"finished_at")) };
  }
  listCertificates(id: string): StoredEdgCertificate[] {
    const rows = this.db.prepare("SELECT * FROM edg_substitution_certificates WHERE graph_id = ? ORDER BY rowid").all(id) as Row[];
    return rows.map(r => this.certificateFromRow(r));
  }
  getCertificate(id: string): StoredEdgCertificate | null {
    const r = this.db.prepare("SELECT * FROM edg_substitution_certificates WHERE cert_id = ?").get(id) as Row | undefined;
    return r === undefined ? null : this.certificateFromRow(r);
  }
  private certificateFromRow(r: Row): StoredEdgCertificate {
    return { certId: text(r,"cert_id"), graphId: text(r,"graph_id"), graphHash: text(r,"graph_hash"), nodeId: text(r,"node_id"),
      predReceiptHashesJson: text(r,"pred_receipt_hashes_json"), exactArgsHash: text(r,"exact_args_hash"), receiptHash: text(r,"receipt_hash"),
      bypassedBoundary: { kind: member(r,"bypassed_boundary",boundaries) }, selectorKind: { kind: member(r,"selector_kind",selectorKinds) }, selectorTokens: r["selector_tokens"] === null ? { kind: "unmeasured" } : { kind: "measured", value: integer(r,"selector_tokens") }, createdAt: timeTextOf(text(r,"created_at")) };
  }
}
