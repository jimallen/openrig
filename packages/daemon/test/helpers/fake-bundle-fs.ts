import nodePath from "node:path";
import type {
  ArchiveEntry, ArchiveEntryKind, BundleArchiveStore, BundleFileReader, BundleFileWriter, DirectoryIdentity, DirectoryListing, FileWithoutFollowing, PathKind,
} from "../../src/domain/bundle/bundle-ports.js";

// workspaces-egy6.1: an in-memory bundle file system that implements all three of the bundle context's ports (reader, writer, archive store).
// The domain rules are driven against it, and bundle-ports-contract.test.ts runs the same invariants over it and over the node adapters, so it
// cannot drift from them unseen. It deliberately promises NO order from listFiles/listDirectory (`order: "reverse"` returns them backwards).

interface StoredFile { bytes: Uint8Array; mode: number }
interface StoredEntry { path: string; kind: ArchiveEntryKind; b64: string }

const posix = nodePath.posix;

export class FakeBundleFs implements BundleFileReader, BundleFileWriter, BundleArchiveStore {
  private readonly options: { order?: "reverse" | "insertion" };
  readonly files: Map<string, StoredFile> = new Map();
  readonly dirs: Map<string, string> = new Map();
  readonly links: Map<string, string> = new Map();
  /** Every path removeTree was asked to delete, in order. */
  readonly removed: string[] = [];
  /** The entries the last `create` was handed, in the order handed. */
  lastCreateEntries: readonly string[] = [];
  /** The time the last `create` was handed. */
  lastCreateTime: Date | undefined;
  private nextId = 1;
  private nextUnique = 1;

  constructor(options: { order?: "reverse" | "insertion" } = {}) {
    this.options = options;
  }

  private mint(path: string): void {
    if (!this.dirs.has(path)) this.dirs.set(path, `fake:${String(this.nextId++)}`);
  }

  private ordered<T>(items: T[]): T[] {
    return this.options.order === "reverse" ? [...items].reverse() : items;
  }

  /** Test setup: a link, which the file and directory maps do not hold. */
  addLink(path: string, target: string): void {
    this.ensureDirectory(posix.dirname(path));
    this.links.set(path, target);
  }

  /** Test setup: swap the directory at a path for another one (a new identity), as a rename-and-replace would. */
  replaceDirectory(path: string): void {
    this.dirs.set(path, `fake:${String(this.nextId++)}`);
  }

  // ---- BundleFileReader ----
  exists(path: string): boolean {
    return this.files.has(path) || this.dirs.has(path) || (this.links.has(path) && this.exists(this.links.get(path) ?? ""));
  }

  kind(path: string, options?: { followLinks: boolean }): PathKind {
    const target = this.links.get(path);
    if (target !== undefined) return options?.followLinks ? this.kind(target, options) : "link";
    if (this.files.has(path)) return "file";
    if (this.dirs.has(path)) return "directory";
    return "absent";
  }

  readText(path: string): string {
    return Buffer.from(this.readBytes(path)).toString("utf-8");
  }

  readBytes(path: string): Uint8Array {
    const file = this.files.get(path);
    if (!file) throw new Error(`fake: no file at ${path}`);
    return file.bytes;
  }

  listFiles(root: string): readonly string[] {
    const prefix = `${root}/`;
    return this.ordered([...this.files.keys(), ...this.links.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)));
  }

  listDirectory(path: string): readonly DirectoryListing[] {
    const prefix = `${path}/`;
    const names: Map<string, PathKind> = new Map();
    for (const p of this.files.keys()) if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) names.set(p.slice(prefix.length), "file");
    for (const p of this.links.keys()) if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) names.set(p.slice(prefix.length), "link");
    for (const p of this.dirs.keys()) if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) names.set(p.slice(prefix.length), "directory");
    return this.ordered([...names].map(([name, kind]) => ({ name, kind })));
  }

  realPath(path: string): string {
    if (!this.exists(path)) throw new Error(`fake: no such path ${path}`);
    return this.links.get(path) ?? path;
  }

  nativeRealPath(path: string): string {
    return this.realPath(path);
  }

  readFileWithoutFollowing(path: string, maxBytes: number): FileWithoutFollowing {
    if (this.links.has(path)) return { kind: "refused", reason: "link" };
    if (this.dirs.has(path)) return { kind: "refused", reason: "not-a-file" };
    const file = this.files.get(path);
    if (!file) return { kind: "refused", reason: "unreadable" };
    if (file.bytes.length > maxBytes) return { kind: "refused", reason: "too-large" };
    return { kind: "read", bytes: file.bytes, size: file.bytes.length };
  }

  identityOf(path: string): DirectoryIdentity {
    const id = this.dirs.get(path);
    if (id !== undefined) return { kind: "directory", id };
    return this.files.has(path) || this.links.has(path) ? { kind: "not-a-directory" } : { kind: "absent" };
  }

  // ---- BundleFileWriter ----
  ensureDirectory(path: string): void {
    for (let p = path; p !== "/" && p !== "." && p !== ""; p = posix.dirname(p)) this.mint(p);
  }

  /** Test setup: a file with its parent directories, which the real writeFile does not make. */
  seed(path: string, content: string | Uint8Array): void {
    this.ensureDirectory(posix.dirname(path));
    this.writeFile(path, content);
  }

  writeFile(path: string, content: string | Uint8Array, options?: { mode?: number }): void {
    if (!this.dirs.has(posix.dirname(path))) throw new Error(`fake: ENOENT, no directory ${posix.dirname(path)} to write ${path} in`);
    const bytes = typeof content === "string" ? new Uint8Array(Buffer.from(content, "utf-8")) : new Uint8Array(content);
    this.files.set(path, { bytes, mode: options?.mode ?? 0o644 });
  }

  copyFile(from: string, to: string): void {
    this.writeFile(to, this.readBytes(from));
  }

  copyForBackup(from: string, to: string): void {
    if (this.exists(to) || this.links.has(to)) throw new Error(`fake: ${to} exists`);
    const prefix = `${from}/`;
    this.ensureDirectory(to);
    for (const [p, f] of [...this.files]) if (p.startsWith(prefix)) { this.ensureDirectory(posix.dirname(`${to}/${p.slice(prefix.length)}`)); this.writeFile(`${to}/${p.slice(prefix.length)}`, f.bytes, { mode: f.mode }); }
    for (const [p, t] of [...this.links]) if (p.startsWith(prefix)) this.addLink(`${to}/${p.slice(prefix.length)}`, t);
    if (this.files.has(from)) this.writeFile(to, this.readBytes(from));
  }

  removeTree(path: string, options?: { failIfAbsent?: boolean }): void {
    this.removed.push(path);
    const present = this.files.has(path) || this.dirs.has(path) || this.links.has(path);
    if (!present && options?.failIfAbsent) throw new Error(`fake: ${path} is absent`);
    const prefix = `${path}/`;
    for (const map of [this.files, this.dirs, this.links] as const) for (const key of [...map.keys()]) if (key === path || key.startsWith(prefix)) map.delete(key);
  }

  makeUniqueDirectory(parent: string, prefix: string): string {
    if (!this.dirs.has(parent)) throw new Error(`fake: ENOENT, no directory ${parent} to make a directory in`);
    const dir = posix.join(parent, `${prefix}${String(this.nextUnique++)}`);
    this.mint(dir);
    return dir;
  }

  // ---- BundleArchiveStore: a JSON container, so equal entries give equal bytes and the entries are what was handed in, in order ----
  create(input: { stagingDir: string; archivePath: string; entries: readonly string[]; modifiedTime: Date }): Promise<void> {
    this.lastCreateEntries = [...input.entries];
    this.lastCreateTime = input.modifiedTime;
    const stored: StoredEntry[] = input.entries.map((entry) => {
      const full = `${input.stagingDir}/${entry}`;
      const kind: ArchiveEntryKind = this.links.has(full) ? "symlink" : "file";
      return { path: entry, kind, b64: kind === "file" ? Buffer.from(this.readBytes(full)).toString("base64") : "" };
    });
    this.writeFile(input.archivePath, JSON.stringify({ time: input.modifiedTime.toISOString(), stored }));
    return Promise.resolve();
  }

  private archiveEntries(archivePath: string): StoredEntry[] {
    return (JSON.parse(this.readText(archivePath)) as { stored: StoredEntry[] }).stored;
  }

  listEntries(archivePath: string): Promise<readonly ArchiveEntry[]> {
    return Promise.resolve(this.archiveEntries(archivePath).map((e) => ({ path: e.path, kind: e.kind })));
  }

  extract(input: { archivePath: string; outputDir: string; accept: (entry: ArchiveEntry) => boolean }): Promise<void> {
    for (const e of this.archiveEntries(input.archivePath)) {
      if (!input.accept({ path: e.path, kind: e.kind })) continue;
      if (e.kind === "file") this.seed(`${input.outputDir}/${e.path}`, new Uint8Array(Buffer.from(e.b64, "base64")));
    }
    return Promise.resolve();
  }
}
