// workspaces-egy6.1 S2a: the node:fs adapter for the files context's ports (domain/files/files-ports.ts).
// It owns the descriptor lifetime, the temp-file name (pid and a random suffix) and the open/write/fchmod/fsync/rename and
// open/write/fsync/link/unlink sequences, in the same order the domain ran them before the move.
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AppendResult, CreateResult, FileIo, FileKind, FileReader, FileWriter, PathFacts, ReadBytesResult, ReplaceResult,
} from "../domain/files/files-ports.js";

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function kindOf(stat: fs.Stats): FileKind {
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  return "other";
}

export class NodeFileReader implements FileReader {
  realPath(target: string): string | undefined {
    try {
      return fs.realpathSync(target);
    } catch {
      return undefined;
    }
  }

  facts(target: string): PathFacts {
    try {
      const stat = fs.statSync(target);
      return { kind: kindOf(stat), mtime: stat.mtime.toISOString(), size: stat.size, mode: stat.mode };
    } catch (err) {
      return { kind: "unreadable", message: messageOf(err) };
    }
  }

  exists(target: string): boolean {
    return fs.existsSync(target);
  }

  readBytes(target: string): ReadBytesResult {
    try {
      return { kind: "read", bytes: fs.readFileSync(target) };
    } catch (err) {
      return { kind: "unreadable", message: messageOf(err) };
    }
  }
}

function tempPathFor(target: string): string {
  const tmpName = `.openrig-write-${process.pid}-${Math.random().toString(36).slice(2, 10)}-${path.basename(target)}`;
  return path.join(path.dirname(target), tmpName);
}

/** Write the content to a new temp file and sync it, closing the descriptor on every path; the temp file is removed when anything fails. */
function writeTemp(tempPath: string, content: string, mode: number | undefined): { ok: true } | { ok: false; message: string } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "w");
    fs.writeFileSync(fd, content);
    if (mode !== undefined) fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    return { ok: true };
  } catch (err) {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
    return { ok: false, message: messageOf(err) };
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export class NodeFileWriter implements FileWriter {
  replaceAtomically(target: string, content: string, options: { mode: number }): ReplaceResult {
    const tempPath = tempPathFor(target);
    const wrote = writeTemp(tempPath, content, options.mode);
    if (!wrote.ok) return { kind: "failed", step: "temp_write", message: wrote.message, tempPath };
    try {
      fs.renameSync(tempPath, target);
    } catch (err) {
      try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
      return { kind: "failed", step: "replace", message: messageOf(err), tempPath };
    }
    return { kind: "written" };
  }

  createExclusively(target: string, content: string): CreateResult {
    const tempPath = tempPathFor(target);
    const wrote = writeTemp(tempPath, content, undefined);
    if (!wrote.ok) return { kind: "failed", step: "temp_write", message: wrote.message, tempPath };
    try {
      // linkSync fails if the target appeared meanwhile: a true exclusive create.
      fs.linkSync(tempPath, target);
      fs.unlinkSync(tempPath);
    } catch (err) {
      try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return { kind: "exists", message: messageOf(err), tempPath };
      return { kind: "failed", step: "create", message: messageOf(err), tempPath };
    }
    return { kind: "created" };
  }

  appendLine(target: string, line: string): AppendResult {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.appendFileSync(target, line);
      return { kind: "appended" };
    } catch (err) {
      return { kind: "failed", message: messageOf(err) };
    }
  }
}

export function createNodeFileIo(): FileIo {
  return { reader: new NodeFileReader(), writer: new NodeFileWriter() };
}
