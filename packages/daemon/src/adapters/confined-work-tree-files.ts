// workspaces-q0ygw.9b: the adapter behind the WorkTreeFiles port. Directories are walked with Phase 1's walker, which refuses a
// symlinked component; files are opened through the C4 opener (O_NOFOLLOW|O_NONBLOCK, regular files only, the descriptor proved
// inside the workspace root). The workspace secret-file denylist applies here as well as in the domain (C2), and no path inside
// any `.git` is ever reached through this port. Every directory is read through a held descriptor (held-directory.ts), so a
// directory swapped for a link while a verb runs is never followed (workspaces-q0ygw.9b F1).
import fs from "node:fs";
import path from "node:path";
import { GitReadError } from "../domain/code-mode-exec/git-read/git-objects.js";
import { hasEdgeWhiteSpaceComponent } from "../domain/code-mode-exec/git-read/repository-files.js";
import { isWorkTreePath, type WorkTreeEntry, type WorkTreeFileSink, type WorkTreeFiles, type WorkTreeKind, type WorkTreePath, type WorkTreeStat } from "../domain/code-mode-exec/git-read/work-tree-files.js";
import { openWorkspaceFileC4, walkSafePathUnderRoot } from "./code-mode-executor.js";
import {
  darwinListHeldDir,
  darwinLstatHeldEntry,
  darwinReadlinkHeldEntry,
  withHeldDirectory,
} from "./held-directory.js";
import type { DarwinHeldDirAddon } from "./darwin-held-dir.js";

export interface ConfinedWorkTreeFilesOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly readlinkSync?: ((p: string) => string) | undefined;
  readonly darwinAddon?: DarwinHeldDirAddon | null | undefined;
  readonly onHeldHook?: (() => void) | undefined;
}

const PIECE_BYTES = 65_536;
const UINT32 = 0xffffffffn;
const NS_PER_SEC = 1_000_000_000n;

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}

/** A path that, or a directory above which, is absent, not a directory, or a symbolic link: git reads it as absent. */
function isAbsent(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  return error instanceof Error && error.message.startsWith("symlink_denied");
}

/** Translate the walker's and the C4 opener's refusals into the reader's error codes (anti-corruption at the edge). */
function translate(error: unknown, rel: string): never {
  if (error instanceof GitReadError) throw error;
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("budget_exceeded")) {
    throw new GitReadError("git_budget_exceeded", `work-tree directory ${rel} exceeded entry budget`);
  }
  if (message.startsWith("held_directory_unsupported")) {
    throw new GitReadError("git_repo_unsupported", `work-tree path ${rel} cannot be read here: ${message.slice(message.indexOf(":") + 2)}`);
  }
  if (code === "ELOOP" || /^(directory_moved|symlink_race_detected|fd_verification_failed|fd_deleted_mismatch|secret_path_denied|not_regular_file|invalid_path|outside_workspace)/.test(message)) {
    throw new GitReadError("git_repo_denied", `work-tree path ${rel} was refused: ${message.split(":")[0] ?? "denied"}`);
  }
  throw new GitReadError("git_read_failed", `work-tree path ${rel} could not be read (${code || "error"})`);
}

function kindOf(stat: { isFile(): boolean; isSymbolicLink(): boolean; isDirectory(): boolean }): WorkTreeKind {
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "dir";
  return "other";
}

/** Read at least one byte of an open work-tree file, or refuse: the file is shorter than it was when it was opened. */
function readSome(fd: number, into: Buffer, offset: number, length: number, position: number, rel: string): number {
  const n = fs.readSync(fd, into, offset, length, position);
  if (n <= 0) throw new GitReadError("git_read_failed", `work-tree file ${rel} changed size during the read`);
  return n;
}

export class ConfinedWorkTreeFiles implements WorkTreeFiles {
  private readonly root: string;
  private readonly opts: ConfinedWorkTreeFilesOptions;

  constructor(workspaceRootReal: string, opts: ConfinedWorkTreeFilesOptions = {}) {
    this.root = workspaceRootReal;
    this.opts = opts;
  }

  private checked(rel: WorkTreePath): string {
    if (!isWorkTreePath(rel)) throw new GitReadError("git_repo_denied", `work-tree path ${rel} is not a plain relative path`);
    // The workspace walker trims what it is given, so a component that starts or ends with white space would name a different file.
    if (hasEdgeWhiteSpaceComponent(rel)) {
      throw new GitReadError("git_repo_unsupported", `work-tree path ${JSON.stringify(rel)} has a component that starts or ends with white space`);
    }
    return rel;
  }

  /**
   * Run `use` on the directory `relDir` reached through a held descriptor; null when it, or a directory above it, is absent, not a
   * directory, or a link (git reads that as absent). Errors raised by `use` that mean "absent" also give null.
   */
  private viaDirectory<T>(relDir: string, rel: string, use: (via: string) => T): T | null {
    try {
      const dir = walkSafePathUnderRoot(this.root, relDir, true);
      return withHeldDirectory(dir, this.opts, use);
    } catch (error) {
      if (isAbsent(error)) return null;
      return translate(error, rel);
    }
  }

  private static split(rel: WorkTreePath): { readonly parent: string; readonly name: string } {
    const slash = rel.lastIndexOf("/");
    return slash === -1 ? { parent: "", name: rel } : { parent: rel.slice(0, slash), name: rel.slice(slash + 1) };
  }

  stat(rel: WorkTreePath): WorkTreeStat | null {
    const { parent, name } = ConfinedWorkTreeFiles.split(this.checked(rel));
    const platform = this.opts.platform ?? process.platform;
    if (platform === "darwin") {
      try {
        walkSafePathUnderRoot(this.root, parent, true);
        return darwinLstatHeldEntry(this.root, parent, name, this.opts);
      } catch (error) {
        if (isAbsent(error)) return null;
        return translate(error, rel);
      }
    }
    const st = this.viaDirectory(parent, rel, (via) => fs.lstatSync(path.join(via, name), { bigint: true }));
    if (st === null) return null;
    return {
      kind: kindOf(st),
      size: Number(st.size & UINT32),
      executable: (st.mode & 0o100n) !== 0n,
      ctimeSec: Number(st.ctimeNs / NS_PER_SEC),
      ctimeNsec: Number(st.ctimeNs % NS_PER_SEC),
      mtimeSec: Number(st.mtimeNs / NS_PER_SEC),
      mtimeNsec: Number(st.mtimeNs % NS_PER_SEC),
      dev: Number(st.dev & UINT32),
      ino: Number(st.ino & UINT32),
      uid: Number(st.uid & UINT32),
      gid: Number(st.gid & UINT32),
    };
  }

  /** Run the callback on a regular file's descriptor, opened through the C4 opener and closed after; null when the file is absent. */
  private withFile<T>(rel: WorkTreePath, use: (fd: number, size: number) => T): T | null {
    this.checked(rel);
    let opened: { readonly fd: number; readonly size: number };
    try {
      opened = openWorkspaceFileC4(this.root, rel, this.opts);
    } catch (error) {
      if (isAbsent(error)) return null;
      return translate(error, rel);
    }
    try {
      return use(opened.fd, opened.size);
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  readFile(rel: WorkTreePath, maxBytes: number): Buffer | null {
    return this.withFile(rel, (fd, size) => {
      if (size > maxBytes) throw new GitReadError("git_budget_exceeded", `work-tree file ${rel} is over ${String(maxBytes)} bytes`);
      const buf = Buffer.alloc(size);
      let done = 0;
      while (done < size) done += readSome(fd, buf, done, size - done, done, rel);
      return buf;
    });
  }

  readFileInPieces(rel: WorkTreePath, sink: WorkTreeFileSink): boolean {
    const read = this.withFile(rel, (fd, size) => {
      sink.begin(size);
      const buf = Buffer.alloc(Math.min(size, PIECE_BYTES));
      let done = 0;
      while (done < size) {
        const n = readSome(fd, buf, 0, Math.min(buf.length, size - done), done, rel);
        sink.piece(buf.subarray(0, n));
        done += n;
      }
      return true;
    });
    return read ?? false;
  }

  readLink(rel: WorkTreePath): Buffer | null {
    const { parent, name } = ConfinedWorkTreeFiles.split(this.checked(rel));
    const platform = this.opts.platform ?? process.platform;
    if (platform === "darwin") {
      try {
        walkSafePathUnderRoot(this.root, parent, true);
        return darwinReadlinkHeldEntry(this.root, parent, name, this.opts);
      } catch (error) {
        if (isAbsent(error) || errorCode(error) === "EINVAL") return null;
        return translate(error, rel);
      }
    }
    return this.viaDirectory(parent, rel, (via) => {
      const entry = path.join(via, name);
      if (!fs.lstatSync(entry).isSymbolicLink()) return null;
      try {
        return fs.readlinkSync(entry, { encoding: "buffer" });
      } catch (error) {
        if (errorCode(error) === "EINVAL") return null;
        throw error;
      }
    });
  }

  /** A directory's entries, read through a held descriptor. Names only: every file is still opened through the C4 opener. */
  listDir(rel: WorkTreePath, maxEntries: number): readonly WorkTreeEntry[] | null {
    if (rel !== "") this.checked(rel);
    const platform = this.opts.platform ?? process.platform;
    if (platform === "darwin") {
      try {
        walkSafePathUnderRoot(this.root, rel, true);
        const entries = darwinListHeldDir(this.root, rel, maxEntries, this.opts);
        if (entries === null) return null;
        return [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch (error) {
        if (isAbsent(error)) return null;
        return translate(error, rel);
      }
    }
    const entries = this.viaDirectory(rel, rel, (via) => fs.readdirSync(via, { withFileTypes: true }));
    if (entries === null) return null;
    if (entries.length > maxEntries) throw new GitReadError("git_budget_exceeded", `work-tree directory ${rel} has more than ${String(maxEntries)} entries`);
    return entries.map((entry) => ({ name: entry.name, kind: kindOf(entry) })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}
