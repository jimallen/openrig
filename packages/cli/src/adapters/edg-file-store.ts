import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { sqlite } from "../sqlite-binding.js";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GRAPH_ID_PATTERN, STEP_ID_PATTERN, type GraphId, type GraphStore, type SpillTarget, type StepId } from "@openrig/daemon/edg";

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
function privateDirectory(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (!isCode(error, "EEXIST")) throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) throw new Error("graph directory is not private");
}

/** Stores opaque graph documents and output paths in a private per-run directory. */
export class EdgFileStore implements GraphStore {
  private readonly locks: Map<GraphId, Database.Database> = new Map();
  private readonly home: string;
  private readonly replace: (source: string, target: string) => void;
  constructor(home: string, replace: (source: string, target: string) => void = renameSync) { this.home = home; this.replace = replace; }
  private directory(id: GraphId): string {
    if (GRAPH_ID_PATTERN.exec(id)?.[0] !== id) throw new Error("invalid graph id");
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const graphs = join(this.home, "graphs");
    privateDirectory(graphs);
    const run = join(graphs, id);
    privateDirectory(run);
    return run;
  }
  lock(id: GraphId): boolean {
    const path = join(this.directory(id), "lock.sqlite");
    if (this.locks.has(id)) return false;
    try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)); }
    catch (error) { if (!isCode(error, "EEXIST")) throw error; }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) throw new Error("graph lock is not a private file");
    const DatabaseConstructor = sqlite();
    const db = new DatabaseConstructor(path, { timeout: 0 });
    try {
      db.pragma("locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE");
      this.locks.set(id, db);
      return true;
    } catch (error) {
      db.close();
      if (isCode(error, "SQLITE_BUSY")) return false;
      throw error;
    }
  }
  unlock(id: GraphId): void {
    const db = this.locks.get(id);
    if (db === undefined) return;
    db.close();
    this.locks.delete(id);
  }
  read(id: GraphId, document: "spec" | "run"): string | null {
    const path = join(this.directory(id), `${document}.json`);
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) { if (isCode(error, "ENOENT")) return null; throw error; }
    try {
      if (!fstatSync(fd).isFile()) throw new Error("graph document is not a file");
      return readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  }
  write(id: GraphId, document: "spec" | "run", text: string): void {
    const dir = this.directory(id);
    const target = join(dir, `${document}.json`);
    const temporary = join(dir, `.${document}-${randomUUID()}.tmp`);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { writeFileSync(fd, text, "utf8"); } finally { closeSync(fd); }
      this.replace(temporary, target);
    } catch (error) {
      try { unlinkSync(temporary); } catch (cleanupError) { if (!isCode(cleanupError, "ENOENT")) throw cleanupError; }
      throw error;
    }
  }
  spillTarget(id: GraphId, step: StepId, attempt: number): SpillTarget {
    if (STEP_ID_PATTERN.exec(step)?.[0] !== step || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error("invalid spill identity");
    const dir = this.directory(id);
    return { stdoutPath: join(dir, `${step}-${String(attempt)}.stdout`), stderrPath: join(dir, `${step}-${String(attempt)}.stderr`) };
  }
}
