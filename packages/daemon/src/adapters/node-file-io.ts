// workspaces-egy6.1 S2a: the node:fs adapter for the files context's ports (domain/files/files-ports.ts).
// It owns the descriptor lifetime, the temp-file name (pid and a random suffix) and the exclusive open/write/fchmod/fsync/rename and
// open/write/fsync/link/unlink sequences, in the same order the domain ran them before the move.
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AppendResult, CreateResult, FileIdentity, FileIo, FileKind, FileReader, FileSnapshot, FileSnapshotResult, FileWriter, PathFacts, ReadBytesResult, ReadResult, Unreadable, CopyTreeResult, MakeDirectoryResult, OverwriteResult, ReadDirectoryResult, ReplaceResult,
} from "../domain/files/files-ports.js";
import { instantOf } from "../domain/time-values.js";

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The node codes that mean "nothing is at this path" for a read. A port binding may also count ENOTDIR (a path under a file). */
export const ABSENT_CODES: readonly string[] = ["ENOENT"];

/** The node error's code, when it is a node error that carries one. */
function codeOf(err: unknown): string | undefined {
  if (!(err instanceof Error) || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}

/** The refusal in the port's words: the platform's message, whether the path is just absent, and the platform's reason code. Only a
 *  node error whose code is one of `absentCodes` is absent; any other code, an unknown one, or none at all is a refusal. */
export function unreadable(err: unknown, absentCodes: readonly string[] = ABSENT_CODES): Unreadable {
  const code = codeOf(err);
  return { kind: "unreadable", message: messageOf(err), absent: code !== undefined && absentCodes.includes(code), ...(code !== undefined ? { code } : {}) };
}

/** Run a node read and answer it as a ReadResult. */
export function readResultOf<T>(read: () => T, absentCodes: readonly string[] = ABSENT_CODES): ReadResult<T> {
  try {
    return { kind: "read", value: read() };
  } catch (err) {
    return unreadable(err, absentCodes);
  }
}

/** Run a node read; null when nothing is at the path. Any other failure is rethrown unchanged, so the domain refuses as it did. */
export function presentOrNull<T>(read: () => T, absentCodes: readonly string[] = ABSENT_CODES): T | null {
  try {
    return read();
  } catch (err) {
    const code = codeOf(err);
    if (code !== undefined && absentCodes.includes(code)) return null;
    throw err;
  }
}

function kindOf(stat: fs.Stats): FileKind {
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  return "other";
}

function identityOf(stat: fs.BigIntStats): FileIdentity {
  return { device: stat.dev.toString(), inode: stat.ino.toString() };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.device === right.device && left.inode === right.inode;
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
  return sameIdentity(left.identity, right.identity)
    && left.mtime === right.mtime
    && (left.mode & 0o777) === (right.mode & 0o777)
    && Buffer.from(left.content).equals(Buffer.from(right.content));
}

/** Read one open file and verify its directory entry still names that same regular file. */
function snapshotAt(target: string): FileSnapshot | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(fd);
    const entry = fs.lstatSync(target, { bigint: true });
    const identity = identityOf(fs.fstatSync(fd, { bigint: true }));
    if (!entry.isFile() || !sameIdentity(identity, identityOf(entry))) return null;
    return { identity, mtime: instantOf(stat.mtime), mode: stat.mode, content };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export class NodeFileReader implements FileReader {
  realPath(target: string): string | undefined {
    try {
      return fs.realpathSync.native(target);
    } catch {
      return undefined;
    }
  }

  facts(target: string): PathFacts {
    try {
      const stat = fs.statSync(target);
      return { kind: kindOf(stat), mtime: instantOf(stat.mtime), size: stat.size, mode: stat.mode };
    } catch (err) {
      return unreadable(err);
    }
  }

  exists(target: string): boolean {
    return fs.existsSync(target);
  }

  snapshot(target: string): FileSnapshotResult {
    let fd: number | null = null;
    try {
      fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { kind: "unreadable", message: `not a regular file: '${target}'` };
      const identity = identityOf(fs.fstatSync(fd, { bigint: true }));
      return { kind: "read", snapshot: { identity, mtime: instantOf(stat.mtime), mode: stat.mode, content: fs.readFileSync(fd) } };
    } catch (err) {
      return { kind: "unreadable", message: messageOf(err) };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* already closed */ }
      }
    }
  }

  isReadable(target: string): boolean {
    try {
      fs.accessSync(target, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  readDirectory(target: string): ReadDirectoryResult {
    try {
      const entries = fs.readdirSync(target, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        kind: entry.isFile() ? ("file" as const) : entry.isDirectory() ? ("directory" as const) : ("other" as const),
      }));
      return { kind: "listed", entries };
    } catch (err) {
      return unreadable(err);
    }
  }

  readBytes(target: string): ReadBytesResult {
    try {
      return { kind: "read", bytes: fs.readFileSync(target) };
    } catch (err) {
      return unreadable(err);
    }
  }
}

function tempPathFor(target: string): string {
  const tmpName = `.openrig-write-${String(process.pid)}-${Math.random().toString(36).slice(2, 10)}-${path.basename(target)}`;
  return path.join(path.dirname(target), tmpName);
}

/** Write the content to a new temp file and sync it, closing the descriptor on every path; the temp file is removed when anything fails.
 *  With an explicit `mode` the temp is created 0600 and given that mode after the write. Without one (a new file) it is created 0666, so the
 *  OS applies the umask or the directory's default ACL as a direct write would; that mode is recorded, the temp is made 0600 before any
 *  byte is written, and the recorded mode is restored after the write. The umask is never read. */
function writeTemp(tempPath: string, content: string, mode: number | undefined): { ok: true } | { ok: false; message: string } {
  let fd: number | null = null;
  let ownsTemp = false;
  try {
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode === undefined ? 0o666 : 0o600);
    ownsTemp = true;
    let finalMode = mode;
    if (finalMode === undefined) {
      finalMode = fs.fstatSync(fd).mode & 0o777;
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeFileSync(fd, content);
    fs.fchmodSync(fd, finalMode);
    fs.fsyncSync(fd);
    return { ok: true };
  } catch (err) {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    if (ownsTemp) try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
    return { ok: false, message: messageOf(err) };
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export class NodeFileWriter implements FileWriter {
  private readonly temporaryPathFor: (target: string) => string;
  constructor(temporaryPathFor: (target: string) => string = tempPathFor) {
    this.temporaryPathFor = temporaryPathFor;
  }

  replaceAtomically(target: string, content: string, options: { mode: number; expected: FileSnapshot }): ReplaceResult {
    const tempPath = this.temporaryPathFor(target);
    const wrote = writeTemp(tempPath, content, options.mode);
    if (!wrote.ok) return { kind: "failed", step: "temp_write", message: wrote.message, tempPath };
    // This final read catches ordinary writers that changed the file while the temp was being prepared. POSIX rename cannot
    // condition on this snapshot, so a non-cooperating writer can still race after this check.
    const current = snapshotAt(target);
    if (current === null || !sameSnapshot(options.expected, current)) {
      try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
      return { kind: "changed", current };
    }
    try {
      fs.renameSync(tempPath, target);
    } catch (err) {
      try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
      return { kind: "failed", step: "replace", message: messageOf(err), tempPath };
    }
    return { kind: "written" };
  }

  createExclusively(target: string, content: string, options?: { mode: number }): CreateResult {
    const tempPath = this.temporaryPathFor(target);
    const wrote = writeTemp(tempPath, content, options?.mode);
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

  makeDirectory(target: string): MakeDirectoryResult {
    try {
      fs.mkdirSync(target, { recursive: true });
      return { kind: "made" };
    } catch (err) {
      return { kind: "failed", message: messageOf(err) };
    }
  }

  copyTree(source: string, target: string): CopyTreeResult {
    try {
      fs.cpSync(source, target, { recursive: true });
      return { kind: "copied" };
    } catch (err) {
      return { kind: "failed", message: messageOf(err) };
    }
  }

  overwriteInPlace(target: string, content: string): OverwriteResult {
    try {
      fs.writeFileSync(target, content, "utf8");
      return { kind: "overwritten" };
    } catch (err) {
      return { kind: "failed", message: messageOf(err) };
    }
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
