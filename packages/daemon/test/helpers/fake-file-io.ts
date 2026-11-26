// workspaces-egy6.1 S2a: a strict in-memory FileIo for the files context's domain tests. It answers only what the ports promise
// (files-ports.ts) and records every temp file it ever created, so a test can prove none survives a failure.
import type {
  AppendResult, CreateResult, FileIo, FileKind, FileReader, FileWriter, PathFacts, ReadBytesResult, ReplaceResult,
} from "../../src/domain/files/files-ports.js";

interface Entry { kind: FileKind; bytes: Uint8Array; mtime: string; mode: number }

export interface FailureScript {
  /** Fail the next temp write (step temp_write). */
  tempWrite?: string;
  /** Fail the next appendLine. */
  append?: string;
  /** Fail the next rename/link step (step replace / create). */
  replace?: string;
}

export class FakeFileIo implements FileIo {
  readonly entries = new Map<string, Entry>();
  readonly links = new Map<string, string>();
  readonly everCreatedTemps: string[] = [];
  fail: FailureScript = {};
  private clock = Date.UTC(2026, 10, 26, 0, 0, 0);
  private serial = 0;

  readonly reader: FileReader = {
    realPath: (p) => this.links.get(p) ?? (this.entries.has(p) ? p : undefined),
    facts: (p): PathFacts => {
      const entry = this.entries.get(this.links.get(p) ?? p);
      if (!entry) return { kind: "unreadable", message: `ENOENT: no such file or directory, stat '${p}'` };
      return { kind: entry.kind, mtime: entry.mtime, size: entry.bytes.byteLength, mode: entry.mode };
    },
    exists: (p) => this.entries.has(this.links.get(p) ?? p),
    readBytes: (p): ReadBytesResult => {
      const entry = this.entries.get(this.links.get(p) ?? p);
      return entry ? { kind: "read", bytes: entry.bytes } : { kind: "unreadable", message: `ENOENT: no such file or directory, open '${p}'` };
    },
  };

  readonly writer: FileWriter = {
    replaceAtomically: (target, content, options): ReplaceResult => {
      const tempPath = this.newTemp(target);
      if (this.fail.tempWrite !== undefined) {
        const message = this.fail.tempWrite; this.fail = {}; this.entries.delete(tempPath);
        return { kind: "failed", step: "temp_write", message, tempPath };
      }
      if (this.fail.replace !== undefined) {
        const message = this.fail.replace; this.fail = {}; this.entries.delete(tempPath);
        return { kind: "failed", step: "replace", message, tempPath };
      }
      this.entries.delete(tempPath);
      this.put(target, content, options.mode);
      return { kind: "written" };
    },
    createExclusively: (target, content): CreateResult => {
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
      this.put(target, content, 0o644);
      return { kind: "created" };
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
  }

  /** The temp files still present: none may survive any write. */
  survivingTemps(): string[] {
    return this.everCreatedTemps.filter((t) => this.entries.has(t));
  }

  private newTemp(target: string): string {
    const tempPath = `${target.slice(0, target.lastIndexOf("/"))}/.openrig-write-fake-${this.serial++}`;
    this.everCreatedTemps.push(tempPath);
    this.entries.set(tempPath, { kind: "file", bytes: new Uint8Array(), mtime: new Date(this.clock).toISOString(), mode: 0o600 });
    return tempPath;
  }

  private put(target: string, content: string, mode: number): void {
    this.clock += 1000;
    this.entries.set(target, { kind: "file", bytes: new TextEncoder().encode(content), mtime: new Date(this.clock).toISOString(), mode });
  }
}
