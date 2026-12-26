// workspaces-q0ygw.9a: reading objects (loose and packed) through the RepositoryFiles port, within a per-call budget.
// Alternates are never consulted: an object that is only reachable through `objects/info/alternates` is missing here, and the
// repository opener refuses a repository that has alternates at all (R8, R17).
import {
  GitReadError,
  HEX_LENGTH,
  firstMatch,
  ObjectId,
  inflateBounded,
  looseObjectType,
  parseLooseObject,
  type GitObject,
  type GitObjectType,
  type ObjectFormat,
  type ZlibInflater,
} from "./git-objects.js";
import { PackIndex, applyDelta, parsePackEntryHeader } from "./packs.js";
import type { GitReadBudget, RepositoryFiles } from "./repository-files.js";

interface LoadedPack {
  readonly name: string; // "pack-<hash>" without extension
  readonly index: PackIndex;
  readonly size: number;
}

const MAX_PACKS = 512;
/** Compressed prefixes tried for a loose object's header (verify-sec N4); a zlib stream git wrote decodes it in the first. */
const LOOSE_HEADER_WINDOWS = [32, 128, 512] as const;
/** A pack entry header: the type and size varint (at most 8 bytes), then an OFS distance or a REF base name. */
const PACK_ENTRY_HEADER_BYTES = 16 + 32;
const PACK_DIR = "objects/pack";

/** The pack directory as one look found it. */
interface PackListing {
  readonly packs: readonly LoadedPack[];
  /** Every index in the directory and whether its pack could be read: two looks with the same text found the same packs. */
  readonly seen: string;
}

interface PackedAt {
  readonly pack: LoadedPack;
  readonly offset: number;
}

function findIn(packs: readonly LoadedPack[], id: ObjectId): PackedAt | null {
  for (const pack of packs) {
    const offset = pack.index.find(id);
    if (offset !== null) return { pack, offset };
  }
  return null;
}

export class ObjectStore {
  private readonly files: RepositoryFiles;
  readonly format: ObjectFormat;
  private readonly budget: GitReadBudget;
  private readonly inflater: ZlibInflater;
  private bytesRead = 0;
  private listing: PackListing | null = null;
  private readonly cache: Map<string, GitObject> = new Map();
  /** Types read from headers: an object never changes its type, so a look made again reads no header twice. */
  private readonly types: Map<string, GitObjectType> = new Map();
  private readonly checkedPacks: Set<string> = new Set();

  constructor(files: RepositoryFiles, format: ObjectFormat, budget: GitReadBudget, inflater: ZlibInflater) {
    this.files = files;
    this.format = format;
    this.budget = budget;
    this.inflater = inflater;
  }

  /** Charge `bytes` to the call's budget and check its deadline. */
  charge(bytes: number): void {
    this.bytesRead += bytes;
    if (this.bytesRead > this.budget.maxBytesRead) {
      throw new GitReadError("git_budget_exceeded", `the read needs more than ${String(this.budget.maxBytesRead)} bytes of repository data`);
    }
    if (this.budget.clock.nowMs() > this.budget.deadlineMs) throw new GitReadError("git_budget_exceeded", "the read ran past its time budget");
  }

  private loosePath(id: ObjectId): string {
    return `objects/${id.hex.slice(0, 2)}/${id.hex.slice(2)}`;
  }

  private loadPacks(): readonly LoadedPack[] {
    return (this.listing ?? this.listPacks()).packs;
  }

  /**
   * List the pack directory now; the listing held is returned itself when nothing changed. An index already read is kept: a pack
   * is named by its contents, so it never changes.
   */
  private listPacks(): PackListing {
    const known = new Map((this.listing?.packs ?? []).map((pack) => [pack.name, pack]));
    const names = this.files.listGitDir(PACK_DIR, MAX_PACKS * 4) ?? [];
    const packs: LoadedPack[] = [];
    const seen: string[] = [];
    for (const file of [...names].sort()) {
      const match = firstMatch(file, /^(pack-[0-9a-f]+)\.idx$/);
      if (!match?.[1]) continue;
      const name = match[1];
      const pack = this.loadPack(name, known.get(name));
      seen.push(`${name} ${pack ? "read" : "without its pack"}`);
      if (!pack) continue; // an index without its pack is ignored, as git does
      packs.push(pack);
      if (packs.length > MAX_PACKS) throw new GitReadError("git_budget_exceeded", `the repository has more than ${String(MAX_PACKS)} packs`);
    }
    const text = seen.join("\n");
    if (this.listing?.seen !== text) this.listing = { packs, seen: text };
    return this.listing;
  }

  /** One pack of the directory, its index read unless it is `known`; null when its files are not both there. */
  private loadPack(name: string, known: LoadedPack | undefined): LoadedPack | null {
    const size = this.files.gitFileSize(`${PACK_DIR}/${name}.pack`);
    if (size === null) return null;
    if (known) return known;
    const idxBytes = this.files.readGitFile(`${PACK_DIR}/${name}.idx`, this.budget.maxBytesRead);
    if (!idxBytes) return null;
    this.charge(idxBytes.length);
    return { name, index: PackIndex.parse(idxBytes, this.format), size };
  }

  /**
   * What `look` finds, or null when it finds nothing in the repository as it is now. git may repack while a read runs (its commands
   * start maintenance in the background): an object moves from a loose file or a pack to a new pack, or back to a loose file, and
   * git writes the new place before it deletes the old one. So a miss counts only when the packs were listed before the look and are
   * the same after it; otherwise the look is made again (workspaces-hswxw, workspaces-ov8jm). The time budget ends a repository that
   * never stops changing.
   */
  lookAgain<T>(look: () => T | null): T | null {
    for (;;) {
      const before = this.listing;
      const found = look();
      if (found !== null) return found;
      this.charge(0);
      if (this.listPacks() === before) return null;
    }
  }

  private findPacked(id: ObjectId): PackedAt | null {
    return findIn(this.loadPacks(), id);
  }

  /** Every pack's object count: git's "approximate object count", which sets the default abbreviation length. */
  packedObjectCount(): number {
    return this.loadPacks().reduce((sum, pack) => sum + pack.index.count, 0);
  }

  has(id: ObjectId): boolean {
    if (this.cache.has(id.hex)) return true;
    return this.lookAgain(() => (this.files.gitFileSize(this.loosePath(id)) !== null || this.findPacked(id) !== null ? true : null)) !== null;
  }

  read(id: ObjectId): GitObject {
    return this.readAt(id, 0);
  }

  /**
   * workspaces-q0ygw.9a (verify-sec N4): an object's type, or null when the object is absent, read from its header only - a
   * loose object's first compressed bytes, or a pack entry's header (a delta follows its base by header too). Resolving a
   * revision asks this, so the work does not grow with the size of an object the reader then refuses to show.
   */
  typeOf(id: ObjectId): GitObjectType | null {
    return this.typeAt(id, 0);
  }

  private typeAt(id: ObjectId, depth: number): GitObjectType | null {
    const known = this.cache.get(id.hex)?.type ?? this.types.get(id.hex);
    if (known) return known;
    const type = this.lookAgain(() => this.typeNow(id, depth));
    if (type) this.types.set(id.hex, type);
    return type;
  }

  /** One look for an object's type: null when it is in neither place, or left the pack it was in during the look. */
  private typeNow(id: ObjectId, depth: number): GitObjectType | null {
    const loose = this.looseTypeNow(id, depth);
    if (loose !== null) return loose;
    const packed = this.findPacked(id);
    return packed ? this.packedTypeAt(packed.pack, packed.offset, depth) : null;
  }

  /**
   * The type a loose file has, or null when there is none, or it went during the look: git deletes the loose copy of an object that a
   * pack holds, and that pack may be listed already, so the caller looks in the packs next (workspaces-ov8jm, review 384).
   */
  private looseTypeNow(id: ObjectId, depth: number): GitObjectType | null {
    const rel = this.loosePath(id);
    const size = this.files.gitFileSize(rel);
    if (size === null) return null;
    for (const window of LOOSE_HEADER_WINDOWS) {
      const prefix = this.files.readGitRange(rel, 0, Math.min(window, size));
      if (prefix === null) return null;
      this.charge(prefix.length);
      const type = looseObjectType(this.inflater, prefix);
      if (type !== null) return type;
      if (prefix.length === size) break;
    }
    return this.readAt(id, depth).type;
  }

  /** The type a pack entry has, or null when git has deleted the pack. */
  private packedTypeAt(pack: LoadedPack, offset: number, depth: number): GitObjectType | null {
    if (depth > this.budget.maxDeltaDepth) throw new GitReadError("git_budget_exceeded", `a delta chain is deeper than ${String(this.budget.maxDeltaDepth)}`);
    this.checkPackHeader(pack);
    const end = pack.index.entryEnd(offset, pack.size, HEX_LENGTH[this.format] / 2);
    if (offset < 12 || end <= offset || end > pack.size) throw new GitReadError("git_read_failed", "a pack offset is out of range");
    const bytes = this.files.readGitRange(`${PACK_DIR}/${pack.name}.pack`, offset, Math.min(end - offset, PACK_ENTRY_HEADER_BYTES));
    if (bytes === null) return null;
    this.charge(bytes.length);
    const header = parsePackEntryHeader(bytes, offset, this.format);
    if (header.kind === "whole") return header.type;
    if (header.kind === "ofs-delta") return this.packedTypeAt(pack, header.baseOffset, depth + 1);
    const base = this.typeAt(header.base, depth + 1);
    if (base === null) throw new GitReadError("git_object_missing", `a delta's base ${header.base.hex} is not in the repository`);
    return base;
  }

  private readAt(id: ObjectId, depth: number): GitObject {
    const cached = this.cache.get(id.hex);
    if (cached) return cached;
    const object = this.lookAgain(() => this.readNow(id, depth));
    if (!object) throw new GitReadError("git_object_missing", `object ${id.hex} is not in the repository`);
    this.cache.set(id.hex, object);
    return object;
  }

  /** One look for an object: null when it is in neither place, or left the pack it was in during the look. */
  private readNow(id: ObjectId, depth: number): GitObject | null {
    const loose = this.files.readGitFile(this.loosePath(id), this.budget.maxObjectBytes * 2 + 1024);
    if (loose) {
      this.charge(loose.length);
      return parseLooseObject(this.inflater, loose, { maxObjectBytes: this.budget.maxObjectBytes });
    }
    const packed = this.findPacked(id);
    return packed ? this.readPacked(packed.pack, packed.offset, depth) : null;
  }

  private checkPackHeader(pack: LoadedPack): void {
    if (this.checkedPacks.has(pack.name)) return;
    const header = this.files.readGitRange(`${PACK_DIR}/${pack.name}.pack`, 0, 12);
    if (header === null) return; // git has deleted the pack; the read of its entry finds that too
    const version = header.readUInt32BE(4);
    if (header.subarray(0, 4).toString("latin1") !== "PACK" || (version !== 2 && version !== 3)) {
      throw new GitReadError("git_repo_unsupported", "a pack has an unknown header or version");
    }
    if (header.readUInt32BE(8) !== pack.index.count) throw new GitReadError("git_read_failed", "a pack and its index disagree on the object count");
    this.checkedPacks.add(pack.name);
  }

  /** The object a pack entry holds, or null when git has deleted the pack. */
  private readPacked(pack: LoadedPack, offset: number, depth: number): GitObject | null {
    if (depth > this.budget.maxDeltaDepth) throw new GitReadError("git_budget_exceeded", `a delta chain is deeper than ${String(this.budget.maxDeltaDepth)}`);
    this.checkPackHeader(pack);
    const idBytes = HEX_LENGTH[this.format] / 2;
    const end = pack.index.entryEnd(offset, pack.size, idBytes);
    if (offset < 12 || end <= offset || end > pack.size) throw new GitReadError("git_read_failed", "a pack offset is out of range");
    if (end - offset > this.budget.maxObjectBytes * 2 + 1024) {
      throw new GitReadError("git_budget_exceeded", `a packed object is over ${String(this.budget.maxObjectBytes)} bytes`);
    }
    const entry = this.files.readGitRange(`${PACK_DIR}/${pack.name}.pack`, offset, end - offset);
    if (entry === null) return null;
    this.charge(entry.length);
    const header = parsePackEntryHeader(entry, offset, this.format);
    if (header.size > this.budget.maxObjectBytes) {
      throw new GitReadError("git_budget_exceeded", `a packed object is ${String(header.size)} bytes, over ${String(this.budget.maxObjectBytes)}`);
    }
    const data = inflateBounded(this.inflater, entry.subarray(header.dataAt), header.size);
    if (data.length !== header.size) throw new GitReadError("git_read_failed", "a packed object's size does not match its header");
    if (header.kind === "whole") return { type: header.type, body: data };
    const base = header.kind === "ofs-delta" ? this.readPacked(pack, header.baseOffset, depth + 1) : this.readAt(header.base, depth + 1);
    if (base === null) return null;
    return { type: base.type, body: applyDelta(base.body, data, this.budget.maxObjectBytes) };
  }

  private addPackedWithPrefix(found: Map<string, ObjectId>, packs: readonly LoadedPack[], prefix: string, limit: number): void {
    for (const pack of packs) {
      for (const id of pack.index.idsWithPrefix(prefix, this.format, limit)) found.set(id.hex, id);
      if (found.size >= limit) return;
    }
  }

  /** One look for the objects whose name starts with `prefix` (4+ lowercase hex), at most `limit` of them, loose and packed. */
  idsWithPrefix(prefix: string, limit: number): ObjectId[] {
    const found: Map<string, ObjectId> = new Map();
    if (prefix.length >= 2) {
      const dir = `objects/${prefix.slice(0, 2)}`;
      for (const rest of this.files.listGitDir(dir, 1 << 16) ?? []) {
        const id = ObjectId.parse(prefix.slice(0, 2) + rest, this.format);
        if (id?.hex.startsWith(prefix)) found.set(id.hex, id);
      }
    }
    this.addPackedWithPrefix(found, this.loadPacks(), prefix, limit);
    return [...found.values()].slice(0, limit);
  }
}
