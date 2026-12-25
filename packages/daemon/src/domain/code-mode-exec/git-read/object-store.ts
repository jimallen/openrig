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
  private packs: readonly LoadedPack[] | null = null;
  private readonly cache: Map<string, GitObject> = new Map();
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
    return this.packs ?? this.listPacks();
  }

  /** List the pack directory now. An index already read is kept: a pack is named by its contents, so it never changes. */
  private listPacks(): readonly LoadedPack[] {
    const known = new Map((this.packs ?? []).map((pack) => [pack.name, pack]));
    const names = this.files.listGitDir(PACK_DIR, MAX_PACKS * 4) ?? [];
    const packs: LoadedPack[] = [];
    for (const file of [...names].sort()) {
      const match = firstMatch(file, /^(pack-[0-9a-f]+)\.idx$/);
      if (!match?.[1]) continue;
      const name = match[1];
      const size = this.files.gitFileSize(`${PACK_DIR}/${name}.pack`);
      if (size === null) continue; // an index without its pack is ignored, as git does
      const read = known.get(name);
      if (read) {
        packs.push(read);
        continue;
      }
      const idxBytes = this.files.readGitFile(`${PACK_DIR}/${name}.idx`, this.budget.maxBytesRead);
      if (!idxBytes) continue;
      this.charge(idxBytes.length);
      packs.push({ name, index: PackIndex.parse(idxBytes, this.format), size });
      if (packs.length > MAX_PACKS) throw new GitReadError("git_budget_exceeded", `the repository has more than ${String(MAX_PACKS)} packs`);
    }
    this.packs = packs;
    return packs;
  }

  /**
   * The pack that holds an object, or null. git may repack while a read runs (its commands start maintenance in the background):
   * the object is then in a pack written after the packs were listed, and its loose file is gone. So a miss lists the packs again
   * before it counts as absent, as git does (workspaces-hswxw).
   */
  private findPacked(id: ObjectId): PackedAt | null {
    return findIn(this.loadPacks(), id) ?? findIn(this.listPacks(), id);
  }

  /** Every pack's object count: git's "approximate object count", which sets the default abbreviation length. */
  packedObjectCount(): number {
    return this.loadPacks().reduce((sum, pack) => sum + pack.index.count, 0);
  }

  has(id: ObjectId): boolean {
    if (this.cache.has(id.hex)) return true;
    if (this.files.gitFileSize(this.loosePath(id)) !== null) return true;
    return this.findPacked(id) !== null;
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
    const cached = this.cache.get(id.hex);
    if (cached) return cached.type;
    const rel = this.loosePath(id);
    const size = this.files.gitFileSize(rel);
    if (size !== null) {
      for (const window of LOOSE_HEADER_WINDOWS) {
        const prefix = this.files.readGitRange(rel, 0, Math.min(window, size));
        this.charge(prefix.length);
        const type = looseObjectType(this.inflater, prefix);
        if (type !== null) return type;
        if (prefix.length === size) break;
      }
      return this.readAt(id, depth).type;
    }
    const packed = this.findPacked(id);
    return packed ? this.packedTypeAt(packed.pack, packed.offset, depth) : null;
  }

  private packedTypeAt(pack: LoadedPack, offset: number, depth: number): GitObjectType {
    if (depth > this.budget.maxDeltaDepth) throw new GitReadError("git_budget_exceeded", `a delta chain is deeper than ${String(this.budget.maxDeltaDepth)}`);
    this.checkPackHeader(pack);
    const end = pack.index.entryEnd(offset, pack.size, HEX_LENGTH[this.format] / 2);
    if (offset < 12 || end <= offset || end > pack.size) throw new GitReadError("git_read_failed", "a pack offset is out of range");
    const bytes = this.files.readGitRange(`${PACK_DIR}/${pack.name}.pack`, offset, Math.min(end - offset, PACK_ENTRY_HEADER_BYTES));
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
    const loose = this.files.readGitFile(this.loosePath(id), this.budget.maxObjectBytes * 2 + 1024);
    let object: GitObject | null = null;
    if (loose) {
      this.charge(loose.length);
      object = parseLooseObject(this.inflater, loose, { maxObjectBytes: this.budget.maxObjectBytes });
    } else {
      const packed = this.findPacked(id);
      if (packed) object = this.readPacked(packed.pack, packed.offset, depth);
    }
    if (!object) throw new GitReadError("git_object_missing", `object ${id.hex} is not in the repository`);
    this.cache.set(id.hex, object);
    return object;
  }

  private checkPackHeader(pack: LoadedPack): void {
    if (this.checkedPacks.has(pack.name)) return;
    const header = this.files.readGitRange(`${PACK_DIR}/${pack.name}.pack`, 0, 12);
    const version = header.readUInt32BE(4);
    if (header.subarray(0, 4).toString("latin1") !== "PACK" || (version !== 2 && version !== 3)) {
      throw new GitReadError("git_repo_unsupported", "a pack has an unknown header or version");
    }
    if (header.readUInt32BE(8) !== pack.index.count) throw new GitReadError("git_read_failed", "a pack and its index disagree on the object count");
    this.checkedPacks.add(pack.name);
  }

  private readPacked(pack: LoadedPack, offset: number, depth: number): GitObject {
    if (depth > this.budget.maxDeltaDepth) throw new GitReadError("git_budget_exceeded", `a delta chain is deeper than ${String(this.budget.maxDeltaDepth)}`);
    this.checkPackHeader(pack);
    const idBytes = HEX_LENGTH[this.format] / 2;
    const end = pack.index.entryEnd(offset, pack.size, idBytes);
    if (offset < 12 || end <= offset || end > pack.size) throw new GitReadError("git_read_failed", "a pack offset is out of range");
    if (end - offset > this.budget.maxObjectBytes * 2 + 1024) {
      throw new GitReadError("git_budget_exceeded", `a packed object is over ${String(this.budget.maxObjectBytes)} bytes`);
    }
    const entry = this.files.readGitRange(`${PACK_DIR}/${pack.name}.pack`, offset, end - offset);
    this.charge(entry.length);
    const header = parsePackEntryHeader(entry, offset, this.format);
    if (header.size > this.budget.maxObjectBytes) {
      throw new GitReadError("git_budget_exceeded", `a packed object is ${String(header.size)} bytes, over ${String(this.budget.maxObjectBytes)}`);
    }
    const data = inflateBounded(this.inflater, entry.subarray(header.dataAt), header.size);
    if (data.length !== header.size) throw new GitReadError("git_read_failed", "a packed object's size does not match its header");
    if (header.kind === "whole") return { type: header.type, body: data };
    const base = header.kind === "ofs-delta" ? this.readPacked(pack, header.baseOffset, depth + 1) : this.readAt(header.base, depth + 1);
    return { type: base.type, body: applyDelta(base.body, data, this.budget.maxObjectBytes) };
  }

  private addPackedWithPrefix(found: Map<string, ObjectId>, packs: readonly LoadedPack[], prefix: string, limit: number): void {
    for (const pack of packs) {
      for (const id of pack.index.idsWithPrefix(prefix, this.format, limit)) found.set(id.hex, id);
      if (found.size >= limit) return;
    }
  }

  /** Every object whose name starts with `prefix` (4+ lowercase hex), at most `limit` of them, loose and packed. */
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
    if (found.size === 0) this.addPackedWithPrefix(found, this.listPacks(), prefix, limit); // as in findPacked
    return [...found.values()].slice(0, limit);
  }
}
