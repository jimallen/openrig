import type Database from "better-sqlite3";
import {
  CODE_MODE_EXEC_ERROR_CODES,
  type CodeModeExecErrorCode,
  type CodeModeExecStore,
  type StoredCodeModeExecInvocation,
} from "../domain/code-mode-exec/ports.js";
import { timeTextOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";

function nullableErrorCode(row: Row, key: string): CodeModeExecErrorCode | null {
  const raw = nullableText(row, key);
  if (raw === null) return null;
  return CODE_MODE_EXEC_ERROR_CODES.find((candidate) => candidate === raw) ?? null;
}

/** Resolve a verified seat node's runtime from `nodes.runtime` for authenticated Code Mode telemetry. */
export function resolveNodeRuntimeForCodeExec(db: Database.Database, nodeId: string): string | null {
  try {
    const raw = db.prepare("SELECT runtime FROM nodes WHERE id = ? LIMIT 1").get(nodeId);
    if (typeof raw !== "object" || raw === null) return null;
    const row: Row = Object.fromEntries(Object.entries(raw));
    return typeof row["runtime"] === "string" && row["runtime"].trim().length > 0 ? row["runtime"].trim() : null;
  } catch {
    return null;
  }
}

/**
 * review-282b F2: the runtime of a graph owner's latest seat session on record (sessions -> nodes.runtime), or null when there is
 * none or the lookup fails. A null leads to "unknown" Code Mode evidence, never to a measured zero.
 */
export function resolveSessionRuntimeForEdg(db: Database.Database, ownerSession: string): string | null {
  try {
    const match = new SqliteSessionNameLookup(db).latest(ownerSession);
    if (!match) return null;
    const raw = db.prepare("SELECT n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ? LIMIT 1").get(match.id);
    if (typeof raw !== "object" || raw === null) return null;
    const row: Row = Object.fromEntries(Object.entries(raw));
    return typeof row["runtime"] === "string" && row["runtime"].trim().length > 0 ? row["runtime"].trim() : null;
  } catch {
    return null;
  }
}

type Row = Record<string, unknown>;

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`invalid stored code_mode_exec ${key}`);
  return value;
}

function nullableText(row: Row, key: string): string | null {
  return row[key] === null || row[key] === undefined ? null : text(row, key);
}

function integer(row: Row, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`invalid stored code_mode_exec ${key}`);
  }
  return value;
}

function hasInvocationsTable(db: Database.Database): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'code_mode_exec_invocations'")
    .get();
  return row !== undefined;
}

/**
 * workspaces-vf4pb.2: SQLite adapter for real `openrig_code_exec` invocation telemetry.
 * Tolerates pre-158 databases on reads (returns `[]`) while persisting atomically and idempotently on migrated DBs.
 */
export class SqliteCodeModeExecStore implements CodeModeExecStore {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  recordInvocation(inv: StoredCodeModeExecInvocation): "inserted" | "duplicate" {
    if (!hasInvocationsTable(this.db)) {
      throw new Error("code_mode_exec_invocations table is unavailable");
    }
    const bridgeCalls = safeSqliteInteger(inv.bridgeCalls, "code_mode_exec_invocations.bridge_calls");
    const durationMs = safeSqliteInteger(inv.durationMs, "code_mode_exec_invocations.duration_ms");
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO code_mode_exec_invocations
         (invocation_id, rig_id, owner_session, runtime, tool_name, ok, error_code, bridge_calls, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        inv.invocationId,
        inv.rigId,
        inv.ownerSession,
        inv.runtime,
        inv.toolName,
        inv.ok ? 1 : 0,
        inv.errorCode,
        bridgeCalls,
        durationMs,
        inv.createdAt,
      );
    return res.changes > 0 ? "inserted" : "duplicate";
  }

  listInvocations(): StoredCodeModeExecInvocation[] {
    if (!hasInvocationsTable(this.db)) return [];
    const rows = this.db
      .prepare("SELECT * FROM code_mode_exec_invocations ORDER BY rowid")
      .all();
    const out: StoredCodeModeExecInvocation[] = [];
    for (const raw of rows) {
      if (typeof raw !== "object" || raw === null) continue;
      const r: Row = Object.fromEntries(Object.entries(raw));
      out.push({
        invocationId: text(r, "invocation_id"),
        rigId: nullableText(r, "rig_id"),
        ownerSession: nullableText(r, "owner_session"),
        runtime: nullableText(r, "runtime"),
        toolName: text(r, "tool_name"),
        ok: integer(r, "ok") === 1,
        errorCode: nullableErrorCode(r, "error_code"),
        bridgeCalls: integer(r, "bridge_calls"),
        durationMs: integer(r, "duration_ms"),
        createdAt: timeTextOf(text(r, "created_at")),
      });
    }
    return out;
  }
}
