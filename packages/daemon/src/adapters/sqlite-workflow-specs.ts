// workspaces-pocg.9 U9b: the SQLite side of the workflow spec port (domain/workflow/workflow-specs.ts): the workflow_specs table (migrations 033, 040 and 050) and the
// read of the workflow_instances statuses on a version (the domain judges which pin it). It stores and finds; every judgement (is the stored copy current, does a file
// supersede a diagnostic) stays in the domain cache.
import type Database from "better-sqlite3";
import { ulid } from "ulid";
import {
  isWorkflowSpecPrunable,
  RETAINED_STATUS,
  type StoredWorkflowSpec,
  type WorkflowSpecDiagnostic,
  type WorkflowSpecScanMark,
  type WorkflowSpecs,
  type WorkflowSpecUnderFolder,
  type WorkflowSpecWrite,
} from "../domain/workflow/workflow-specs.js";
import { InvalidTimeValueError, parseInstant, type Instant } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface SpecRow {
  spec_id: string;
  name: string;
  version: string;
  purpose: string | null;
  target_rig: string | null;
  roles_json: string;
  steps_json: string;
  coordination_terminal_turn_rule: string;
  source_path: string;
  source_hash: string;
  cached_at: string;
  /** Migration 040 diagnostic columns; absent in legacy schema fixtures. */
  status?: string;
  error_message?: string | null;
  /** Migration 050: the FULL parsed spec. NULL on legacy rows. */
  spec_json?: string | null;
}

/** Defensive column probe: older test fixtures bypass the canonical migration list, so a later column may be absent. */
function detectSpecColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db
      .prepare("PRAGMA table_info(workflow_specs)")
      .all()
      .some((row) => (row as { name?: string }).name === columnName);
  } catch {
    return false;
  }
}

function stored(row: SpecRow): StoredWorkflowSpec {
  return {
    specId: row.spec_id,
    name: row.name,
    version: row.version,
    purpose: row.purpose,
    targetRig: row.target_rig,
    rolesJson: row.roles_json,
    stepsJson: row.steps_json,
    coordinationTerminalTurnRule: row.coordination_terminal_turn_rule,
    sourcePath: row.source_path,
    sourceHash: row.source_hash,
    cachedAt: instantOrNull(row.cached_at),
    cachedAtText: row.cached_at,
    ...(row.status !== undefined ? { status: row.status } : {}),
    ...(row.error_message !== undefined ? { errorMessage: row.error_message } : {}),
    ...(row.spec_json !== undefined ? { specJson: row.spec_json } : {}),
  };
}

export class SqliteWorkflowSpecs implements WorkflowSpecs {
  /** The handle this store was built on: the composition root and the domain class that runs it inside its own transaction compare it. */
  readonly db: Database.Database;
  private readonly hasSpecJsonColumn: boolean;
  private readonly hasDiagnosticColumns: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    this.hasSpecJsonColumn = detectSpecColumn(db, "spec_json");
    this.hasDiagnosticColumns = detectSpecColumn(db, "status") && detectSpecColumn(db, "error_message");
  }

  /** An error row that still holds a stored spec was a cached version blanked by an earlier diagnostic writer (#503): only rows with no stored spec are diagnostic-only. */
  private diagnosticOnly(): string {
    return `status = 'error'${this.hasSpecJsonColumn ? " AND spec_json IS NULL" : ""}`;
  }

  findByNameVersion(name: string, version: string): StoredWorkflowSpec | undefined {
    const row = this.db.prepare(`SELECT * FROM workflow_specs WHERE name = ? AND version = ?`).get(name, version) as SpecRow | undefined;
    return row ? stored(row) : undefined;
  }

  findByNameVersionIfStored(name: string, version: string): StoredWorkflowSpec | undefined {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_specs'").get() === undefined) return undefined;
    return this.findByNameVersion(name, version);
  }

  findById(specId: string): StoredWorkflowSpec | undefined {
    const row = this.db.prepare(`SELECT * FROM workflow_specs WHERE spec_id = ?`).get(specId) as SpecRow | undefined;
    return row ? stored(row) : undefined;
  }

  findDiagnosticOnlyBySourcePath(sourcePath: string): StoredWorkflowSpec | undefined {
    if (!this.hasDiagnosticColumns) return undefined;
    const row = this.db.prepare(`SELECT * FROM workflow_specs WHERE source_path = ? AND ${this.diagnosticOnly()}`).get(sourcePath) as SpecRow | undefined;
    return row ? stored(row) : undefined;
  }

  clearDiagnosticOnly(sourcePath: string, keepSpecId: string): number {
    if (!this.hasDiagnosticColumns) return 0;
    return this.db
      .prepare(`DELETE FROM workflow_specs WHERE source_path = ? AND ${this.diagnosticOnly()} AND version = '' AND spec_id != ?`)
      .run(sourcePath, keepSpecId).changes;
  }

  recordRepair(specId: string, cachedAt: Instant): void {
    this.db.prepare(`UPDATE workflow_specs SET cached_at = ? WHERE spec_id = ?`).run(cachedAt, specId);
  }

  backfillSpecJson(specId: string, specJson: string): void {
    if (!this.hasSpecJsonColumn) return;
    this.db.prepare(`UPDATE workflow_specs SET spec_json = ? WHERE spec_id = ?`).run(specJson, specId);
  }

  replace(specId: string, write: WorkflowSpecWrite): void {
    const specJsonSet = this.hasSpecJsonColumn ? ", spec_json = ?" : "";
    const diagnosticSet = this.hasDiagnosticColumns ? ", status = 'valid', error_message = NULL" : "";
    const params: (string | number | null)[] = [
      write.name,
      write.version,
      write.purpose,
      write.targetRig,
      write.rolesJson,
      write.stepsJson,
      write.coordinationTerminalTurnRule,
      write.sourcePath,
      write.sourceHash,
      write.cachedAt,
    ];
    if (this.hasSpecJsonColumn) params.push(write.specJson);
    params.push(specId);
    this.db
      .prepare(
        `UPDATE workflow_specs SET
           name = ?, version = ?,
           purpose = ?, target_rig = ?, roles_json = ?, steps_json = ?,
           coordination_terminal_turn_rule = ?, source_path = ?,
           source_hash = ?, cached_at = ?${specJsonSet}${diagnosticSet}
         WHERE spec_id = ?`,
      )
      .run(...params);
  }

  add(specId: string, write: WorkflowSpecWrite): void {
    const insertCols = this.hasSpecJsonColumn ? ", spec_json" : "";
    const insertPlaceholder = this.hasSpecJsonColumn ? ", ?" : "";
    const params: (string | number | null)[] = [
      specId,
      write.name,
      write.version,
      write.purpose,
      write.targetRig,
      write.rolesJson,
      write.stepsJson,
      write.coordinationTerminalTurnRule,
      write.sourcePath,
      write.sourceHash,
      write.cachedAt,
    ];
    if (this.hasSpecJsonColumn) params.push(write.specJson);
    this.db
      .prepare(
        `INSERT INTO workflow_specs (
           spec_id, name, version, purpose, target_rig,
           roles_json, steps_json, coordination_terminal_turn_rule,
           source_path, source_hash, cached_at${insertCols}
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${insertPlaceholder})`,
      )
      .run(...params);
  }

  resolveSourcePathByName(name: string): string | null {
    const row = this.db
      .prepare(
        `SELECT source_path FROM workflow_specs
           WHERE name = ? AND version != ''${this.hasDiagnosticColumns ? ` AND status != '${RETAINED_STATUS}'` : ""}
           ORDER BY version DESC LIMIT 1`,
      )
      .get(name) as { source_path: string } | undefined;
    return row?.source_path ?? null;
  }

  listDiscoverable(): StoredWorkflowSpec[] {
    const rows = this.db
      .prepare(`SELECT * FROM workflow_specs${this.hasDiagnosticColumns ? ` WHERE status != '${RETAINED_STATUS}'` : ""} ORDER BY name, version`)
      .all() as SpecRow[];
    return rows.map(stored);
  }

  recordDiagnostic(diagnostic: WorkflowSpecDiagnostic): void {
    const existing = this.db
      .prepare(`SELECT spec_id FROM workflow_specs WHERE source_path = ? AND status = 'error'`)
      .get(diagnostic.sourcePath) as { spec_id: string } | undefined;
    // A diagnostic row is named after its file. When another row already holds that name with no version (a retained version a previous writer blanked, or a
    // same-named file in another folder), use the file's path instead, which no other diagnostic row holds (#511).
    const basename = diagnostic.sourcePath.split("/").pop() ?? diagnostic.sourcePath;
    const basenameTaken = this.db
      .prepare(`SELECT 1 FROM workflow_specs WHERE name = ? AND version = '' AND spec_id != ?`)
      .get(basename, existing?.spec_id ?? "") !== undefined;
    const fallbackName = basenameTaken ? diagnostic.sourcePath : basename;
    if (existing) {
      this.db
        .prepare(
          `UPDATE workflow_specs SET
             status = 'error',
             error_message = ?,
             name = ?,
             version = '',
             purpose = NULL,
             target_rig = NULL,
             roles_json = '{}',
             steps_json = '[]',
             coordination_terminal_turn_rule = 'hot_potato',
             source_hash = ?,
             cached_at = ?
           WHERE spec_id = ?`,
        )
        .run(diagnostic.errorMessage, fallbackName, diagnostic.sourceHash, diagnostic.cachedAt, existing.spec_id);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO workflow_specs (
           spec_id, name, version, purpose, target_rig,
           roles_json, steps_json, coordination_terminal_turn_rule,
           source_path, source_hash, cached_at, status, error_message
         ) VALUES (?, ?, '', NULL, NULL, '{}', '[]', 'hot_potato', ?, ?, ?, 'error', ?)`,
      )
      .run(ulid(), fallbackName, diagnostic.sourcePath, diagnostic.sourceHash, diagnostic.cachedAt, diagnostic.errorMessage);
  }

  instanceStatusesOf(name: string, version: string): readonly string[] | "unreadable" {
    try {
      // A store built without the instances migration (legacy test fixtures) holds no instances; any other failure is unreadable.
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_instances'").get() === undefined) return [];
      const rows = this.db
        .prepare(`SELECT DISTINCT status FROM workflow_instances WHERE workflow_name = ? AND workflow_version = ?`)
        .all(name, version) as { status: unknown }[];
      const statuses = rows.map((row) => row.status);
      return statuses.every((status): status is string => typeof status === "string") ? statuses : "unreadable";
    } catch {
      return "unreadable";
    }
  }

  retain(specId: string): void {
    this.db.prepare(`UPDATE workflow_specs SET status = '${RETAINED_STATUS}' WHERE spec_id = ?`).run(specId);
  }

  removeBySpecId(specId: string): number {
    return this.db.prepare(`DELETE FROM workflow_specs WHERE spec_id = ?`).run(specId).changes;
  }

  removeBySourcePath(sourcePath: string): number {
    return this.db.prepare(`DELETE FROM workflow_specs WHERE source_path = ?`).run(sourcePath).changes;
  }

  pruneNoiseDirRows(installRoot?: string, shouldPrune?: (row: StoredWorkflowSpec) => boolean): number {
    const guardClause = installRoot ? ` AND source_path NOT LIKE ? || '%'` : "";
    const params: string[] = installRoot ? [installRoot] : [];
    const decide =
      shouldPrune ??
      ((row: StoredWorkflowSpec) =>
        isWorkflowSpecPrunable(row, (name, version) => this.instanceStatusesOf(name, version)));
    return this.db.transaction((): number => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM workflow_specs WHERE (
             source_path LIKE '%/.worktrees/%'
             OR source_path LIKE '%/node_modules/%'
             OR source_path LIKE '%/.git/%'
             OR source_path LIKE '%/dist/%'
             OR source_path LIKE '%/build/%'
             OR source_path LIKE '%/.turbo/%'
             OR source_path LIKE '%/.next/%'
           )${guardClause}`,
        )
        .all(...params) as SpecRow[];
      let removed = 0;
      for (const candidate of candidates) {
        if (!decide(stored(candidate))) continue;
        removed += this.removeBySpecId(candidate.spec_id);
      }
      return removed;
    })();
  }

  newestScanMark(sourcePath: string): WorkflowSpecScanMark | undefined {
    // A path can hold several cached versions plus a diagnostic row (#503); the most recently written row is the one that reflects the file's last scan.
    const row = this.db
      .prepare(`SELECT cached_at, source_hash FROM workflow_specs WHERE source_path = ? AND status != '${RETAINED_STATUS}' ORDER BY cached_at DESC, rowid DESC LIMIT 1`)
      .get(sourcePath) as { cached_at: string; source_hash: string } | undefined;
    return row ? { cachedAt: instantOrNull(row.cached_at), sourceHash: row.source_hash } : undefined;
  }

  listUnderFolder(folderPrefix: string): WorkflowSpecUnderFolder[] {
    const rows = this.db
      .prepare(`SELECT source_path, spec_id, name, version FROM workflow_specs WHERE source_path LIKE ?`)
      .all(`${folderPrefix}%`) as { source_path: string; spec_id: string | null; name: string | null; version: string | null }[];
    return rows.map((row) => ({ sourcePath: row.source_path, specId: row.spec_id, name: row.name, version: row.version }));
  }

  listForLibrary(): StoredWorkflowSpec[] {
    try {
      return (this.db.prepare(`SELECT * FROM workflow_specs ORDER BY name, version`).all() as SpecRow[]).map(stored);
    } catch {
      // workflow_specs table absent (a harness without the migration): an empty library.
      return [];
    }
  }

  findForLibrary(name: string, version: string): StoredWorkflowSpec | undefined {
    try {
      return this.findByNameVersion(name, version);
    } catch {
      return undefined;
    }
  }
}

/** A stored cached_at as the Instant it is, or null when the text is not the canonical form (a damaged or hand-written row): the read never refuses it (OF-136). */
function instantOrNull(text: string): Instant | null {
  try {
    return parseInstant(text, "workflow_specs.cached_at");
  } catch (error) {
    if (error instanceof InvalidTimeValueError) return null;
    throw error;
  }
}
