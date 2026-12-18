import type Database from "better-sqlite3";
import { applyEdgSnapshot } from "../domain/edg/edg-snapshot-record.js";
import type { EdgGraphSnapshot, EdgRecordOptions, EdgRecordResult } from "../domain/edg/edg-snapshot.js";
import { timeTextOf, type TimeText } from "../domain/time-values.js";
import { isFallbackCause } from "../domain/edg/edg-fallback-cause.js";
import type { BypassedBoundary, EdgGraphStore, ExecutionStatus, GraphScope, GraphStatus, SelectorKind, StoredEdgCertificate, StoredEdgExecution, StoredEdgGraph } from "../domain/edg/edg-graph-store.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";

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

function nullableCodeMode(row: Row, key: string): boolean | null {
  const value = row[key];
  if (value === undefined || value === null) return null;
  const checked = integer(row, key);
  if (checked === 1) return true;
  if (checked === 0) return false;
  throw new Error(`invalid stored EDG ${key}`);
}
/** workspaces-q082e: the cause is stored only on a fallback; NULL elsewhere and for a fallback without one. */
function encodeFallbackCause(status: GraphStatus): string | null {
  return status.kind === "aborted_fallback" ? status.cause ?? null : null;
}
/** A stored cause outside the known set (a newer build wrote it) reads as no cause, i.e. "unknown": never as a guard miss, never a throw. */
function graphStatusFromRow(row: Row): GraphStatus {
  const kind = member(row, "status", graphStatuses);
  const cause = row["fallback_cause"];
  return kind === "aborted_fallback" && isFallbackCause(cause) ? { kind, cause } : { kind };
}
function encodeCodeMode(value: boolean | null | undefined): number | null {
  if (value === true) return 1;
  if (value === false) return 0;
  return null;
}

/**
 * workspaces-q0ygw.8 (Code Mode Phase 2): resolve the authoritative `sessions.code_mode`
 * state for an EDG graph's `ownerSession` without fabricating a value when no session row exists.
 * - `true`  when the latest matching `sessions` row has `code_mode = 1`
 * - `false` when a matching `sessions` row exists with `code_mode IS NULL` (or `0`)
 * - `null`  when no `sessions` row exists (e.g. `daemon:edg`, unknown session, or minimal DB)
 */
export function resolveSessionCodeModeForEdg(db: Database.Database, ownerSession: string): boolean | null {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").all() as { name: string }[]).map((r) => r.name),
  );
  if (!tables.has("sessions")) return null;
  const cols = new Set(
    (db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("code_mode")) return null;
  const match = new SqliteSessionNameLookup(db).latest(ownerSession);
  if (!match) return null;
  const row = db.prepare("SELECT code_mode FROM sessions WHERE id = ?").get(match.id) as Row | undefined;
  if (!row) return null;
  return nullableCodeMode(row, "code_mode") === true;
}

export class SqliteEdgGraphStore implements EdgGraphStore {
  private readonly db: Database.Database;
  private readonly hasCodeModeColumn: boolean;
  private readonly hasFallbackCauseColumn: boolean;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    const columns = new Set((this.db.prepare("PRAGMA table_info(edg_graphs)").all() as { name: string }[]).map((col) => col.name));
    this.hasCodeModeColumn = columns.has("code_mode");
    this.hasFallbackCauseColumn = columns.has("fallback_cause");
  }
  recordSnapshot(snapshot: EdgGraphSnapshot, opts?: EdgRecordOptions): EdgRecordResult {
    return this.db.transaction(() => applyEdgSnapshot(this, snapshot, opts)).immediate();
  }
  insertGraph(g: StoredEdgGraph): void {
    this.insertGraphRow(g, "INSERT");
  }
  insertGraphIfAbsent(g: StoredEdgGraph): boolean {
    return this.insertGraphRow(g, "INSERT OR IGNORE") > 0;
  }
  /** One insert for both verbs; code_mode and fallback_cause are written only where this database has those columns. */
  private insertGraphRow(g: StoredEdgGraph, verb: "INSERT" | "INSERT OR IGNORE"): number {
    const columns = ["graph_id","graph_hash","scope","rig_id","owner_session","workflow_instance_id","root_qitem_id","spec_json","status"];
    const values: (string | number | null)[] = [g.graphId,g.graphHash,g.scope.kind,g.rigId,g.ownerSession,g.workflowInstanceId,g.rootQitemId,g.specJson,g.status.kind];
    if (this.hasCodeModeColumn) { columns.push("code_mode"); values.push(encodeCodeMode(g.codeMode)); }
    if (this.hasFallbackCauseColumn) { columns.push("fallback_cause"); values.push(encodeFallbackCause(g.status)); }
    columns.push("created_at","updated_at"); values.push(g.createdAt,g.updatedAt);
    return this.db.prepare(`${verb} INTO edg_graphs (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...values).changes;
  }
  updateGraphStatus(id: string, status: GraphStatus, updatedAt: TimeText): boolean {
    if (this.hasFallbackCauseColumn) {
      return this.db.prepare("UPDATE edg_graphs SET status = ?, fallback_cause = ?, updated_at = ? WHERE graph_id = ?")
        .run(status.kind, encodeFallbackCause(status), updatedAt, id).changes === 1;
    }
    return this.db.prepare("UPDATE edg_graphs SET status = ?, updated_at = ? WHERE graph_id = ?").run(status.kind, updatedAt, id).changes === 1;
  }
  compareAndSwapGraphStatus(id: string, expectedStatus: GraphStatus, nextStatus: GraphStatus, updatedAt: TimeText): boolean {
    if (this.hasFallbackCauseColumn) {
      return this.db.prepare("UPDATE edg_graphs SET status = ?, fallback_cause = ?, updated_at = ? WHERE graph_id = ? AND status = ?")
        .run(nextStatus.kind, encodeFallbackCause(nextStatus), updatedAt, id, expectedStatus.kind).changes === 1;
    }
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
      rootQitemId: nullableText(r,"root_qitem_id"), specJson: text(r,"spec_json"), status: graphStatusFromRow(r),
      codeMode: nullableCodeMode(r,"code_mode"),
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
