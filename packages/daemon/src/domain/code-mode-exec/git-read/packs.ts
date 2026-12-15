// workspaces-q0ygw.9a: pack index (v2) lookup, pack entry headers and delta application. Pure: bytes in, values out.
import { GitReadError, HEX_LENGTH, ObjectId, type GitObjectType, type ObjectFormat } from "./git-objects.js";

const IDX_MAGIC = 0xff744f63; // "\377tOc"

/** A pack's `.idx` file (version 2): sorted object names, their CRCs and their offsets in the `.pack`. */
export class PackIndex {
  readonly count: number;
  private readonly data: Buffer;
  private readonly idBytes: number;
  private readonly namesAt: number;
  private readonly offsetsAt: number;
  private readonly largeAt: number;
  private sortedOffsets: number[] | null = null;

  private constructor(data: Buffer, format: ObjectFormat) {
    this.data = data;
    this.idBytes = HEX_LENGTH[format] / 2;
    this.count = data.readUInt32BE(8 + 255 * 4);
    this.namesAt = 8 + 256 * 4;
    const crcAt = this.namesAt + this.count * this.idBytes;
    this.offsetsAt = crcAt + this.count * 4;
    this.largeAt = this.offsetsAt + this.count * 4;
    // The trailer holds two hashes (pack and idx); anything shorter is truncated.
    if (data.length < this.largeAt + 2 * this.idBytes) throw new GitReadError("git_read_failed", "a pack index is truncated");
  }

  static parse(data: Buffer, format: ObjectFormat): PackIndex {
    if (data.length < 8 + 256 * 4 || data.readUInt32BE(0) !== IDX_MAGIC) {
      throw new GitReadError("git_repo_unsupported", "a pack index is not version 2 (version 1 indexes are not read)");
    }
    if (data.readUInt32BE(4) !== 2) throw new GitReadError("git_repo_unsupported", "a pack index has an unknown version");
    let previous = 0;
    for (let i = 0; i < 256; i++) {
      const value = data.readUInt32BE(8 + i * 4);
      if (value < previous) throw new GitReadError("git_read_failed", "a pack index fan-out is not monotonic");
      previous = value;
    }
    return new PackIndex(data, format);
  }

  private nameAt(i: number): Buffer {
    const at = this.namesAt + i * this.idBytes;
    return this.data.subarray(at, at + this.idBytes);
  }

  idAt(i: number, format: ObjectFormat): ObjectId {
    return ObjectId.fromBytes(this.nameAt(i), format);
  }

  offsetAt(i: number): number {
    const small = this.data.readUInt32BE(this.offsetsAt + i * 4);
    if ((small & 0x80000000) === 0) return small;
    const at = this.largeAt + (small & 0x7fffffff) * 8;
    if (at + 8 > this.data.length) throw new GitReadError("git_read_failed", "a pack index large offset is out of range");
    const big = this.data.readBigUInt64BE(at);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new GitReadError("git_repo_unsupported", "a pack offset is too large");
    return Number(big);
  }

  /** The offset of `id` in the pack, or null when this pack does not hold it. */
  find(id: ObjectId): number | null {
    const target = Buffer.from(id.hex, "hex");
    const first = target[0] ?? 0;
    let lo = first === 0 ? 0 : this.data.readUInt32BE(8 + (first - 1) * 4);
    let hi = this.data.readUInt32BE(8 + first * 4);
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = Buffer.compare(this.nameAt(mid), target);
      if (cmp === 0) return this.offsetAt(mid);
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    return null;
  }

  /** Every object name that starts with `prefix` (lowercase hex), at most `limit` of them. */
  idsWithPrefix(prefix: string, format: ObjectFormat, limit: number): ObjectId[] {
    const first = Number.parseInt(prefix.slice(0, 2).padEnd(2, "0"), 16);
    const out: ObjectId[] = [];
    let i = first === 0 ? 0 : this.data.readUInt32BE(8 + (first - 1) * 4);
    const end = prefix.length >= 2 ? this.data.readUInt32BE(8 + first * 4) : this.count;
    for (; i < end && out.length < limit; i++) {
      const hex = this.nameAt(i).toString("hex");
      if (hex.startsWith(prefix)) out.push(this.idAt(i, format));
      else if (hex > prefix && !hex.startsWith(prefix)) break;
    }
    return out;
  }

  /**
   * Where the entry at `offset` ends: the next larger offset, or the pack's trailer. An entry's compressed length is
   * therefore known before it is read, so a read is one bounded range.
   */
  entryEnd(offset: number, packSize: number, idBytes: number): number {
    if (!this.sortedOffsets) {
      const offsets: number[] = [];
      for (let i = 0; i < this.count; i++) offsets.push(this.offsetAt(i));
      this.sortedOffsets = offsets.sort((a, b) => a - b);
    }
    const sorted = this.sortedOffsets;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((sorted[mid] ?? 0) <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo < sorted.length ? (sorted[lo] ?? packSize - idBytes) : packSize - idBytes;
  }
}

export type PackEntryHeader =
  | { readonly kind: "whole"; readonly type: GitObjectType; readonly size: number; readonly dataAt: number }
  | { readonly kind: "ofs-delta"; readonly size: number; readonly baseOffset: number; readonly dataAt: number }
  | { readonly kind: "ref-delta"; readonly size: number; readonly base: ObjectId; readonly dataAt: number };

const PACK_TYPES: Readonly<Record<number, GitObjectType>> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };

/** Parse the entry header at the start of `bytes`, which were read from the pack at `offset`. */
export function parsePackEntryHeader(bytes: Buffer, offset: number, format: ObjectFormat): PackEntryHeader {
  let at = 0;
  const next = (): number => {
    const byte = bytes[at++];
    if (byte === undefined) throw new GitReadError("git_read_failed", "a pack entry header is truncated");
    return byte;
  };
  let byte = next();
  const typeCode = (byte >> 4) & 7;
  let size = byte & 15;
  let shift = 4;
  while (byte & 0x80) {
    byte = next();
    size += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (shift > 49) throw new GitReadError("git_read_failed", "a pack entry size is too large");
  }
  if (typeCode === 6) {
    byte = next();
    let distance = byte & 0x7f;
    while (byte & 0x80) {
      byte = next();
      distance = (distance + 1) * 128 + (byte & 0x7f);
      if (distance > Number.MAX_SAFE_INTEGER / 256) throw new GitReadError("git_read_failed", "a delta base distance is too large");
    }
    if (distance <= 0 || distance > offset) throw new GitReadError("git_read_failed", "a delta base lies outside the pack");
    return { kind: "ofs-delta", size, baseOffset: offset - distance, dataAt: at };
  }
  if (typeCode === 7) {
    const idBytes = HEX_LENGTH[format] / 2;
    if (at + idBytes > bytes.length) throw new GitReadError("git_read_failed", "a delta base name is truncated");
    const base = ObjectId.fromBytes(bytes.subarray(at, at + idBytes), format);
    return { kind: "ref-delta", size, base, dataAt: at + idBytes };
  }
  const type = PACK_TYPES[typeCode];
  if (!type) throw new GitReadError("git_read_failed", "a pack entry has an unknown type");
  return { kind: "whole", type, size, dataAt: at };
}

/** Apply a git delta (copy/insert instructions) to `base`. Sizes are checked, so a crafted delta is a refusal, not an overrun. */
export function applyDelta(base: Buffer, delta: Buffer, maxBytes: number): Buffer {
  let at = 0;
  const varint = (): number => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = delta[at++];
      if (byte === undefined) throw new GitReadError("git_read_failed", "a delta header is truncated");
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) return value;
      if (shift > 49) throw new GitReadError("git_read_failed", "a delta size is too large");
    }
  };
  const sourceSize = varint();
  const targetSize = varint();
  if (sourceSize !== base.length) throw new GitReadError("git_read_failed", "a delta does not match its base");
  if (targetSize > maxBytes) throw new GitReadError("git_budget_exceeded", `a delta target is ${String(targetSize)} bytes, over ${String(maxBytes)}`);
  const out = Buffer.allocUnsafe(targetSize);
  let written = 0;
  while (at < delta.length) {
    const op = delta[at++] ?? 0;
    if (op & 0x80) {
      let copyOffset = 0;
      let copySize = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) copyOffset += (delta[at++] ?? 0) * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) copySize += (delta[at++] ?? 0) * 2 ** (8 * i);
      if (copySize === 0) copySize = 0x10000;
      if (copyOffset + copySize > base.length || written + copySize > targetSize) {
        throw new GitReadError("git_read_failed", "a delta copies outside its base or target");
      }
      base.copy(out, written, copyOffset, copyOffset + copySize);
      written += copySize;
    } else if (op !== 0) {
      if (at + op > delta.length || written + op > targetSize) throw new GitReadError("git_read_failed", "a delta inserts past its end");
      delta.copy(out, written, at, at + op);
      written += op;
      at += op;
    } else {
      throw new GitReadError("git_read_failed", "a delta has a reserved instruction");
    }
  }
  if (written !== targetSize) throw new GitReadError("git_read_failed", "a delta does not fill its target");
  return out;
}
