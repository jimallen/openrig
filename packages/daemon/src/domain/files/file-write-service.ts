// UI Enhancement Pack v0 — atomic file write + JSONL audit.
//
// Item 4: operator-actionable write surface for STEERING.md /
// PROGRESS.md / spec YAML / any allowlisted file. Honors the dashboard
// precedent's mtime + content-hash invariants (cited as retired-but-
// instructive from `services/dashboard/bin/server.py:1269-1289`;
// reimplemented fresh in TypeScript per current OpenRig conventions).
//
// Atomic-write semantics:
//   1. Resolve target path under allowlist root (path-safety from
//      file-allowlist.ts).
//   2. Re-stat and re-hash the file: if mtime != expectedMtime OR contentHash !=
//      expectedContentHash, reject with WriteConflictError carrying the current values for the UI to surface.
//   3. The writer checks the same file snapshot again immediately before rename. This narrows (but cannot atomically close) the
//      lost-update window against a writer that does not cooperate with OpenRig.
//   4. Write content to an exclusive temp file in the same directory.
//   5. fsync the temp file so the write is durable before the rename.
//   6. Atomic rename over the target path. On POSIX this is a single
//      inode swap, so other readers either see the old file or the
//      new file — never a partial write.
//   7. Compute new mtime + contentHash from the rename'd target.
//   8. Append one JSONL row to the audit file.
//
// The audit file is named by the composition root (`<OpenRig home>/file-edit-audit.jsonl`). Append-only; never rotates at v0
// per PRD § Item 4 (rotation is a future concern).

import { createHash } from "node:crypto";
import type { FileIo } from "./files-ports.js";
import type { PathSafety } from "./path-safety.js";

export interface FileWriteRequest {
  rootName: string;
  /** Relative path under the allowlist root; same shape as item 3 routes. */
  path: string;
  content: string;
  /** Caller-known mtime (ISO string) at the time of last read. */
  expectedMtime: string;
  /** Caller-known SHA-256 content hash (hex) at the time of last read. */
  expectedContentHash: string;
  /** Operator session that initiated the write (for the audit row). */
  actor: string;
  /** P21 §4 era-stamp for the audit row: `transport:v1` when the actor came from the transport
   *  header chokepoint; null = claimed-era (the UI/MCP named-deferral path). */
  identityProvenance?: string | null;
}

export interface FileWriteResult {
  /** Resolved canonical absolute path that was written. */
  absolutePath: string;
  /** New mtime after the write (ISO string). */
  newMtime: string;
  /** New SHA-256 content hash (hex) after the write. */
  newContentHash: string;
  /** Byte-count delta (new - prev). */
  byteCountDelta: number;
}

export class WriteConflictError extends Error {
  public readonly currentMtime: string | null;
  public readonly currentContentHash: string | null;
  public readonly details: Record<string, unknown>;
  constructor(
    currentMtime: string | null,
    currentContentHash: string | null,
    details: Record<string, unknown>,
  ) {
    super("file changed externally; refresh required before writing");
    this.currentMtime = currentMtime;
    this.currentContentHash = currentContentHash;
    this.details = details;
    this.name = "WriteConflictError";
  }
}

export class FileWriteError extends Error {
  public readonly code: "stat_failed" | "tmp_write_failed" | "rename_failed" | "audit_write_failed" | "target_exists";
  public readonly details: Record<string, unknown> | undefined;
  constructor(
    code: "stat_failed" | "tmp_write_failed" | "rename_failed" | "audit_write_failed" | "target_exists",
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "FileWriteError";
  }
}

export interface FileWriteServiceOpts {
  /** The allowlist roots resolved at startup, with the resolution they are judged against. */
  pathSafety: PathSafety;
  /** The file system the service reads and writes through (workspaces-egy6.1 S2a). */
  io: FileIo;
  /** Where the edit audit rows are appended. The composition root names it (the OpenRig home's file-edit-audit.jsonl); the service has no default of its own
   *  (workspaces-ilu0: it used to build one from $HOME at module load). */
  auditFilePath: string;
  /** Override Date.now() for tests (returns ISO timestamp). */
  now?: () => Date;
}

// Residual, accepted 2026-11-16 by OpenRig's auto-answer under Jim's 2026-11-08 rule (queue record qa-f5c084b1679e94516e44aff1e88a8361):
// an ancestor folder swapped for a symlink between path validation and open/rename may redirect either write operation. o9o.17
// (936abf41b) accepted the same precondition: a concurrent same-user process writing inside the managed tree, which is outside the
// threat model because that process can already write those files directly. This service does not claim to close that race; the
// bounded check immediately before replacement addresses ordinary lost updates as far as Node permits.
export class FileWriteService {
  private readonly pathSafety: PathSafety;
  private readonly io: FileIo;
  private readonly auditFilePath: string;
  private readonly now: () => Date;

  constructor(opts: FileWriteServiceOpts) {
    this.pathSafety = opts.pathSafety;
    this.io = opts.io;
    this.auditFilePath = opts.auditFilePath;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Atomically write content to an allowlisted file. Throws
   * WriteConflictError when mtime/contentHash or the target snapshot changes before replacement; throws
   * FileWriteError on stat / temp-write / rename / audit failures. The adapter's final snapshot check is best-effort, not an atomic
   * compare-and-swap; an external writer racing after that check remains a residual.
   * Returns FileWriteResult with the new mtime + contentHash on
   * success.
   */
  writeAtomic(req: FileWriteRequest): FileWriteResult {
    const target = this.pathSafety.resolvePath(req.rootName, req.path);

    // Capture one opened-file snapshot for conflict detection and the writer's final recheck.
    const { reader, writer } = this.io;
    const previous = reader.snapshot(target);
    if (previous.kind === "unreadable") {
      throw new FileWriteError(
        "stat_failed",
        `failed to read '${target}' for conflict detection: ${previous.message}`,
        { target },
      );
    }
    const previousSnapshot = previous.snapshot;
    const prevContent = Buffer.from(previousSnapshot.content);
    const prevMtime = previousSnapshot.mtime;
    const prevContentHash = sha256Hex(prevContent);
    if (prevMtime !== req.expectedMtime || prevContentHash !== req.expectedContentHash) {
      throw new WriteConflictError(prevMtime, prevContentHash, {
        target,
        expectedMtime: req.expectedMtime,
        expectedContentHash: req.expectedContentHash,
      });
    }

    // The adapter writes and syncs a same-directory temp, then rechecks this snapshot immediately before rename. This narrows the
    // check/replace window; POSIX rename has no compare-and-swap, so a writer racing after that check can still be overwritten. The
    // replacement preserves the ordinary permissions read above.
    const replaced = writer.replaceAtomically(target, req.content, {
      mode: previousSnapshot.mode & 0o777,
      expected: previousSnapshot,
    });
    if (replaced.kind === "changed") {
      throw new WriteConflictError(
        replaced.current?.mtime ?? null,
        replaced.current === null ? null : sha256Hex(Buffer.from(replaced.current.content)),
        { target, expectedMtime: prevMtime, expectedContentHash: prevContentHash },
      );
    }
    if (replaced.kind === "failed") {
      throw new FileWriteError(
        replaced.step === "temp_write" ? "tmp_write_failed" : "rename_failed",
        replaced.step === "temp_write"
          ? `failed to write+fsync temp file at '${replaced.tempPath}': ${replaced.message}`
          : `failed to atomically rename '${replaced.tempPath}' over '${target}': ${replaced.message}`,
        { target, tmpPath: replaced.tempPath },
      );
    }

    // Re-stat to get the new mtime + content hash.
    const newFacts = reader.facts(target);
    const newRead = reader.readBytes(target);
    if (newFacts.kind === "unreadable") throw new Error(newFacts.message);
    if (newRead.kind === "unreadable") throw new Error(newRead.message);
    const newContent = Buffer.from(newRead.bytes);
    const newMtime = newFacts.mtime;
    const newContentHash = sha256Hex(newContent);
    const byteCountDelta = newContent.byteLength - prevContent.byteLength;

    // Append the audit JSONL row. Failure here is logged but does
    // NOT undo the write — the user's edit landed; we don't want
    // audit-system flakes to revert canon edits.
    const auditRow = {
      ts: this.now().toISOString(),
      actor: req.actor,
      identity_provenance: req.identityProvenance ?? null, // P21 §4 era-stamp (null = claimed-era / UI deferral)
      root: req.rootName,
      path: req.path,
      absolutePath: target,
      prevMtime,
      newMtime,
      prevContentHash,
      newContentHash,
      byteCountDelta,
    };
    try {
      this.appendAuditRow(auditRow);
    } catch (err) {
      throw new FileWriteError(
        "audit_write_failed",
        `write succeeded but audit append failed: ${err instanceof Error ? err.message : String(err)}`,
        { target, auditFilePath: this.auditFilePath, ...auditRow },
      );
    }

    return {
      absolutePath: target,
      newMtime,
      newContentHash,
      byteCountDelta,
    };
  }

  /**
   * Atomically CREATE a new allowlisted file (OPR.0.4.4.20 FR-6 — the frozen
   * review export). Exclusive: throws `target_exists` when the file is
   * already there (frozen exports are point-in-time snapshots, never
   * rewritten; re-invoking the freeze for the same approval is an idempotent
   * no-op at the caller). Same temp-write + fsync + audit-row machinery as
   * writeAtomic — one writer family, no parallel write path.
   */
  createAtomic(req: Omit<FileWriteRequest, "expectedMtime" | "expectedContentHash">): FileWriteResult {
    const target = this.pathSafety.resolvePath(req.rootName, req.path);
    const { reader, writer } = this.io;
    if (reader.exists(target)) {
      throw new FileWriteError("target_exists", `refusing to overwrite existing file '${target}'`, { target });
    }

    const created = writer.createExclusively(target, req.content);
    if (created.kind === "failed" && created.step === "temp_write") {
      throw new FileWriteError(
        "tmp_write_failed",
        `failed to write+fsync temp file at '${created.tempPath}': ${created.message}`,
        { target, tmpPath: created.tempPath },
      );
    }
    if (created.kind === "exists" || created.kind === "failed") {
      throw new FileWriteError(
        created.kind === "exists" ? "target_exists" : "rename_failed",
        `failed to atomically create '${target}': ${created.message}`,
        { target, tmpPath: created.tempPath },
      );
    }

    const newFacts = reader.facts(target);
    const newRead = reader.readBytes(target);
    if (newFacts.kind === "unreadable") throw new Error(newFacts.message);
    if (newRead.kind === "unreadable") throw new Error(newRead.message);
    const newContent = Buffer.from(newRead.bytes);
    const newMtime = newFacts.mtime;
    const newContentHash = sha256Hex(newContent);

    const auditRow = {
      ts: this.now().toISOString(),
      actor: req.actor,
      identity_provenance: req.identityProvenance ?? null, // P21 §4 era-stamp (null = claimed-era / UI deferral)
      root: req.rootName,
      path: req.path,
      absolutePath: target,
      prevMtime: null,
      newMtime,
      prevContentHash: null,
      newContentHash,
      byteCountDelta: newContent.byteLength,
    };
    try {
      this.appendAuditRow(auditRow);
    } catch (err) {
      throw new FileWriteError(
        "audit_write_failed",
        `create succeeded but audit append failed: ${err instanceof Error ? err.message : String(err)}`,
        { target, auditFilePath: this.auditFilePath, ...auditRow },
      );
    }

    return { absolutePath: target, newMtime, newContentHash, byteCountDelta: newContent.byteLength };
  }

  private appendAuditRow(row: Record<string, unknown>): void {
    const appended = this.io.writer.appendLine(this.auditFilePath, `${JSON.stringify(row)}\n`);
    if (appended.kind === "failed") throw new Error(appended.message);
  }

  /** Test/debug helper: returns the configured audit file path. */
  getAuditFilePath(): string {
    return this.auditFilePath;
  }
}

export function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}
