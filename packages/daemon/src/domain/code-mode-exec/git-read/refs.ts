// workspaces-q0ygw.9a: references (loose and packed) and HEAD. A ref name is validated as git's check-ref-format does before it
// becomes a file path, so no name taken from a caller or from a symbolic ref can step outside `.git`.
import { GitReadError, ObjectId, type ObjectFormat } from "./git-objects.js";
import { isGitRelPath, type RepositoryFiles } from "./repository-files.js";

const MAX_REF_FILE_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 16 * 1024 * 1024;
const MAX_SYMREF_DEPTH = 5;
const MAX_LOOSE_REFS = 20_000;

/** Pseudo-refs read from the top of `.git` (git's own list of all-caps names ending in HEAD). */
export function isPseudoRefName(name: string): boolean {
  return /^(?:[A-Z][A-Z_]*)?HEAD$/.test(name);
}

/** git check-ref-format, for a full name under refs/ or a pseudo-ref. */
export function isValidRefName(name: string): boolean {
  if (isPseudoRefName(name)) return true;
  if (!name.startsWith("refs/") || name.endsWith("/") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;
  // Control characters (below 0x20, and DEL) and the characters git reserves for revision syntax are refused.
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || " ~^:?*[\\".includes(ch)) return false;
  }
  return isGitRelPath(name) && name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

export interface RefValue {
  readonly name: string;
  readonly id: ObjectId;
  /** The object an annotated tag peels to, when packed-refs records it. */
  readonly peeled: ObjectId | null;
}

export type HeadState =
  | { readonly kind: "symbolic"; readonly target: string; readonly id: ObjectId | null }
  | { readonly kind: "detached"; readonly id: ObjectId };

type RawRef = { readonly kind: "symbolic"; readonly target: string } | { readonly kind: "direct"; readonly id: ObjectId };

export class RefStore {
  private readonly files: RepositoryFiles;
  private readonly format: ObjectFormat;
  private readonly checkTime: () => void;
  private packed: { readonly bytes: Buffer; readonly refs: ReadonlyMap<string, RefValue> } | null = null;

  /** `checkTime` throws once the call is past its time budget. */
  constructor(files: RepositoryFiles, format: ObjectFormat, checkTime: () => void) {
    this.files = files;
    this.format = format;
    this.checkTime = checkTime;
  }

  private parseRefFile(text: string, name: string): RawRef {
    const line = text.split("\n")[0]?.trim() ?? "";
    if (line.startsWith("ref:")) {
      const target = line.slice(4).trim();
      if (!isValidRefName(target)) throw new GitReadError("git_read_failed", `ref ${name} points at an invalid name`);
      return { kind: "symbolic", target };
    }
    const id = ObjectId.parse(line.slice(0, this.format === "sha256" ? 64 : 40), this.format);
    if (!id) throw new GitReadError("git_read_failed", `ref ${name} holds no object name`);
    return { kind: "direct", id };
  }

  /**
   * The refs packed-refs holds now. git may pack the refs while a read runs: it writes packed-refs, then deletes the loose files. So
   * whoever finds no loose file reads packed-refs after that, never a copy from earlier in the call, which may lack the ref or hold
   * an older commit for it (workspaces-ov8jm). Text that did not change is not parsed again.
   */
  private packedRefs(): ReadonlyMap<string, RefValue> {
    this.checkTime();
    const bytes = this.files.readGitFile("packed-refs", MAX_PACKED_REFS_BYTES) ?? Buffer.alloc(0);
    if (this.packed?.bytes.equals(bytes) !== true) this.packed = { bytes, refs: this.parsePackedRefs(bytes) };
    return this.packed.refs;
  }

  private parsePackedRefs(bytes: Buffer): Map<string, RefValue> {
    const map: Map<string, RefValue> = new Map();
    let previous: { name: string; id: ObjectId } | null = null;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (line === "" || line.startsWith("#")) continue;
      if (line.startsWith("^")) {
        const peeled = ObjectId.parse(line.slice(1).trim(), this.format);
        if (!peeled || !previous) throw new GitReadError("git_read_failed", "packed-refs has a stray peeled line");
        map.set(previous.name, { name: previous.name, id: previous.id, peeled });
        continue;
      }
      const space = line.indexOf(" ");
      const id = ObjectId.parse(line.slice(0, space), this.format);
      const name = line.slice(space + 1).trim();
      if (!id || !isValidRefName(name)) throw new GitReadError("git_read_failed", "packed-refs has a malformed line");
      map.set(name, { name, id, peeled: null });
      previous = { name, id };
    }
    return map;
  }

  private readRaw(name: string): RawRef | null {
    if (!isValidRefName(name)) return null;
    const loose = this.files.readGitFile(name, MAX_REF_FILE_BYTES);
    if (loose) return this.parseRefFile(loose.toString("utf8"), name);
    const packed = this.packedRefs().get(name);
    return packed ? { kind: "direct", id: packed.id } : null;
  }

  /** The object a ref names after following symbolic refs, or null when the ref does not exist (or is unborn). */
  resolve(name: string): ObjectId | null {
    let current = name;
    for (let depth = 0; depth <= MAX_SYMREF_DEPTH; depth++) {
      const raw = this.readRaw(current);
      if (!raw) return null;
      if (raw.kind === "direct") return raw.id;
      current = raw.target;
    }
    throw new GitReadError("git_read_failed", `ref ${name} is a symbolic-ref chain deeper than ${String(MAX_SYMREF_DEPTH)}`);
  }

  /** True when `name` exists as a ref (symbolic or direct), whether or not it resolves. */
  exists(name: string): boolean {
    return this.readRaw(name) !== null;
  }

  /** The full name a symbolic ref points at after following every level, or null when `name` is not symbolic. */
  symbolicTarget(name: string): string | null {
    let current = name;
    let followed = false;
    for (let depth = 0; depth <= MAX_SYMREF_DEPTH; depth++) {
      const raw = this.readRaw(current);
      if (raw?.kind !== "symbolic") return followed ? current : null;
      current = raw.target;
      followed = true;
    }
    throw new GitReadError("git_read_failed", `ref ${name} is a symbolic-ref chain deeper than ${String(MAX_SYMREF_DEPTH)}`);
  }

  head(): HeadState {
    const raw = this.readRaw("HEAD");
    if (!raw) throw new GitReadError("git_read_failed", "the repository has no HEAD");
    if (raw.kind === "direct") return { kind: "detached", id: raw.id };
    return { kind: "symbolic", target: raw.target, id: this.resolve(raw.target) };
  }

  /**
   * Every ref under `prefix` (e.g. "refs/heads/"), loose refs overriding packed ones, sorted by name. Symbolic refs resolve.
   * packed-refs is read last, after the loose files (see packedRefs).
   */
  list(prefix: string): RefValue[] {
    const out: Map<string, RefValue> = new Map();
    const dir = prefix.replace(/\/$/, "");
    const stack = [dir];
    let seen = 0;
    while (stack.length > 0) {
      const current = stack.pop() ?? "";
      const names = this.files.listGitDir(current, MAX_LOOSE_REFS) ?? [];
      for (const entry of names) {
        const full = `${current}/${entry}`;
        if (++seen > MAX_LOOSE_REFS) throw new GitReadError("git_budget_exceeded", `the repository has more than ${String(MAX_LOOSE_REFS)} loose refs`);
        if (!isValidRefName(full)) continue;
        if (this.files.listGitDir(full, MAX_LOOSE_REFS) !== null) {
          stack.push(full);
          continue;
        }
        const id = this.resolve(full);
        if (id) out.set(full, { name: full, id, peeled: null });
      }
    }
    for (const [name, value] of this.packedRefs()) if (name.startsWith(prefix) && !out.has(name)) out.set(name, value);
    return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}

/** git's dwim order for a short name (ref_rev_parse_rules). */
export function refCandidates(name: string): string[] {
  return [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`];
}

/** The first dwim candidate that exists, as git's dwim_ref does; null when none does. */
export function dwimRef(refs: RefStore, name: string): string | null {
  for (const candidate of refCandidates(name)) {
    if (candidate === name && !isPseudoRefName(name) && !name.startsWith("refs/")) continue;
    if (refs.exists(candidate)) return candidate;
  }
  return null;
}
