// workspaces-egy6.1 S2a: a strict in-memory FileIo for the files context's domain tests. It answers only what the ports promise
// (files-ports.ts) and records every temp file it ever created, so a test can prove none survives a failure.
import type {
  AppendResult, CreateResult, FileIdentity, FileIo, FileKind, FileReader, FileSnapshot, FileWriter, PathFacts, ReadBytesResult, CopyTreeResult, MakeDirectoryResult, OverwriteResult, ReadDirectoryResult, ReplaceResult,
} from "../../src/domain/files/files-ports.js";
import { instantOf, type Instant } from "../../src/domain/time-values.js";
import { must } from "./must.js";

interface Entry { kind: FileKind; identity: FileIdentity; bytes: Uint8Array; mtime: Instant; mode: number }

export interface FailureScript {
  /** Fail the next temp write (step temp_write). */
  tempWrite?: string;
  /** Fail the next overwriteInPlace. */
  overwrite?: string;
  /** Fail the next appendLine. */
  append?: string;
  /** Fail the next rename/link step (step replace / create). */
  replace?: string;
}

export class FakeFileIo implements FileIo {
  readonly entries: Map<string, Entry> = new Map();
  readonly links: Map<string, string> = new Map();
  readonly directories: Set<string> = new Set();
  /** Paths that exist but may not be read (a permission-denied file). */
  readonly unreadable: Set<string> = new Set();
  readonly everCreatedTemps: string[] = [];
  fail: FailureScript = {};
  private clock = Date.UTC(2026, 10, 26, 0, 0, 0);
  private serial = 0;
  private identitySerial = 0;

  readonly reader: FileReader = {
    realPath: (p) => this.links.get(p) ?? (this.entries.has(p) ? p : undefined),
    facts: (p): PathFacts => {
      const entry = this.entries.get(this.links.get(p) ?? p);
      if (!entry) return { kind: "unreadable", message: `ENOENT: no such file or directory, stat '${p}'`, absent: true, code: "ENOENT" };
      return { kind: entry.kind, mtime: entry.mtime, size: entry.bytes.byteLength, mode: entry.mode };
    },
    exists: (p) => this.entries.has(this.links.get(p) ?? p),
    isReadable: (p) => this.entries.has(this.links.get(p) ?? p) && !this.unreadable.has(p),
    readDirectory: (p): ReadDirectoryResult => {
      if (this.entries.has(p) && !this.directories.has(p)) return { kind: "unreadable", message: `ENOTDIR: not a directory, scandir '${p}'`, absent: false, code: "ENOTDIR" };
      if (!this.directories.has(p)) return { kind: "unreadable", message: `ENOENT: no such file or directory, scandir '${p}'`, absent: true, code: "ENOENT" };
      const prefix = p.endsWith("/") ? p : `${p}/`;
      const seen: Map<string, "file" | "directory"> = new Map();
      for (const [path, entry] of this.entries) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (rest === "") continue;
        const slash = rest.indexOf("/");
        if (slash === -1) seen.set(rest, entry.kind === "directory" ? "directory" : "file");
        else seen.set(rest.slice(0, slash), "directory");
      }
      for (const dir of this.directories) {
        if (!dir.startsWith(prefix) || dir === p) continue;
        seen.set(must(dir.slice(prefix.length).split("/")[0]), "directory");
      }
      return { kind: "listed", entries: [...seen].map(([name, kind]) => ({ name, kind })) };
    },
    readBytes: (p): ReadBytesResult => {
      const entry = this.entries.get(this.links.get(p) ?? p);
      return entry ? { kind: "read", bytes: entry.bytes } : { kind: "unreadable", message: `ENOENT: no such file or directory, open '${p}'`, absent: true, code: "ENOENT" };
    },
    snapshot: (p) => {
      const entry = this.entries.get(this.links.get(p) ?? p);
      return entry
        ? { kind: "read", snapshot: { identity: entry.identity, mtime: entry.mtime, mode: entry.mode, content: entry.bytes } }
        : { kind: "unreadable", message: `ENOENT: no such file or directory, open '${p}'` };
    },
  };

  readonly writer: FileWriter = {
    replaceAtomically: (target, content, options: { mode: number; expected: FileSnapshot }): ReplaceResult => {
      const tempPath = this.newTemp(target);
      if (this.fail.tempWrite !== undefined) {
        const message = this.fail.tempWrite; this.fail = {}; this.entries.delete(tempPath);
        return { kind: "failed", step: "temp_write", message, tempPath };
      }
      if (this.fail.replace !== undefined) {
        const message = this.fail.replace; this.fail = {}; this.entries.delete(tempPath);
        return { kind: "failed", step: "replace", message, tempPath };
      }
      const current = this.entries.get(target);
      if (current === undefined) {
        this.entries.delete(tempPath);
        return { kind: "changed", current: null };
      }
      const currentSnapshot: FileSnapshot = { identity: current.identity, mtime: current.mtime, mode: current.mode, content: current.bytes };
      if (!this.matchesSnapshot(options.expected, currentSnapshot)) {
        this.entries.delete(tempPath);
        return { kind: "changed", current: currentSnapshot };
      }
      this.entries.delete(tempPath);
      this.put(target, content, options.mode);
      return { kind: "written" };
    },
    createExclusively: (target, content, options): CreateResult => {
      const tempPath = this.newTemp(target);
      if (this.fail.tempWrite !== undefined) {
        const message = this.fail.tempWrite; this.fail = {}; this.entries.delete(tempPath);
        return { kind: "failed", step: "temp_write", message, tempPath };
      }
      this.entries.delete(tempPath);
      if (this.entries.has(target)) return { kind: "exists", message: `EEXIST: file already exists, link '${tempPath}' -> '${target}'`, tempPath };
      if (this.fail.replace !== undefined) {
        const message = this.fail.replace; this.fail = {};
        return { kind: "failed", step: "create", message, tempPath };
      }
      this.put(target, content, options?.mode ?? 0o644);
      return { kind: "created" };
    },
    makeDirectory: (target): MakeDirectoryResult => {
      this.seedDirectory(target);
      return { kind: "made" };
    },
    copyTree: (source, target): CopyTreeResult => {
      if (!this.directories.has(source)) return { kind: "failed", message: `ENOENT: no such file or directory, cp '${source}'` };
      this.seedDirectory(target);
      for (const [path, entry] of [...this.entries]) {
        if (!path.startsWith(`${source}/`)) continue;
        const copied = `${target}${path.slice(source.length)}`;
        if (entry.kind === "directory") this.seedDirectory(copied);
        else this.put(copied, new TextDecoder().decode(entry.bytes), entry.mode);
      }
      return { kind: "copied" };
    },
    overwriteInPlace: (target, content): OverwriteResult => {
      if (this.fail.overwrite !== undefined) { const message = this.fail.overwrite; this.fail = {}; return { kind: "failed", message }; }
      const parent = target.slice(0, target.lastIndexOf("/")) || "/";
      if (!this.directories.has(parent)) return { kind: "failed", message: `ENOENT: no such file or directory, open '${target}'` };
      const prior = this.entries.get(target);
      this.put(target, content, prior?.mode ?? 0o644);
      return { kind: "overwritten" };
    },
    appendLine: (target, line): AppendResult => {
      if (this.fail.append !== undefined) { const message = this.fail.append; this.fail = {}; return { kind: "failed", message }; }
      const prior = this.entries.get(target);
      this.put(target, (prior ? new TextDecoder().decode(prior.bytes) : "") + line, prior?.mode ?? 0o644);
      return { kind: "appended" };
    },
  };

  seed(target: string, content: string, mode = 0o644): void {
    this.put(target, content, mode);
    this.seedDirectory(target.slice(0, target.lastIndexOf("/")) || "/");
  }

  /** Make a directory (and its parents) exist, so it lists and reports `directory`. */
  seedDirectory(path: string): void {
    for (let dir = path; dir !== "" && !this.directories.has(dir); dir = dir.slice(0, dir.lastIndexOf("/"))) {
      this.directories.add(dir);
      this.entries.set(dir, { kind: "directory", identity: { device: "fake", inode: String(++this.identitySerial) }, bytes: new Uint8Array(), mtime: instantOf(new Date(this.clock)), mode: 0o755 });
    }
  }

  /** The temp files still present: none may survive any write. */
  survivingTemps(): string[] {
    return this.everCreatedTemps.filter((t) => this.entries.has(t));
  }

  private newTemp(target: string): string {
    const tempPath = `${target.slice(0, target.lastIndexOf("/"))}/.openrig-write-fake-${String(this.serial++)}`;
    this.everCreatedTemps.push(tempPath);
    this.entries.set(tempPath, { kind: "file", identity: { device: "fake", inode: String(++this.identitySerial) }, bytes: new Uint8Array(), mtime: instantOf(new Date(this.clock)), mode: 0o600 });
    return tempPath;
  }

  private matchesSnapshot(expected: FileSnapshot, current: FileSnapshot): boolean {
    return expected.identity.device === current.identity.device
      && expected.identity.inode === current.identity.inode
      && expected.mtime === current.mtime
      && (expected.mode & 0o777) === (current.mode & 0o777)
      && Buffer.from(expected.content).equals(Buffer.from(current.content));
  }

  private put(target: string, content: string, mode: number): void {
    this.clock += 1000;
    this.entries.set(target, { kind: "file", identity: { device: "fake", inode: String(++this.identitySerial) }, bytes: new TextEncoder().encode(content), mtime: instantOf(new Date(this.clock)), mode });
  }
}
