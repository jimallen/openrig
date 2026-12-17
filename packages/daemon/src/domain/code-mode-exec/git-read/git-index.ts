// workspaces-q0ygw.9: pure Git DIRC index parser (versions 2, 3, 4; sha1 & sha256).
// Pure: bytes in, verified IndexEntry[] out. Spawns nothing; imports only ./git-objects.js and node:crypto.
import { createHash, timingSafeEqual } from "node:crypto";
import { GitReadError, HEX_LENGTH, ObjectId, type ObjectFormat } from "./git-objects.js";

export type IndexEntryMode = "100644" | "100755" | "120000" | "160000";
export type IndexStage = 0 | 1 | 2 | 3;

export interface IndexEntry {
  readonly path: string;
  readonly mode: IndexEntryMode;
  readonly id: ObjectId;
  readonly stage: IndexStage;
  readonly ctimeSec: number;
  readonly ctimeNsec: number;
  readonly mtimeSec: number;
  readonly mtimeNsec: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly assumeValid: boolean;
  readonly skipWorktree: boolean;
  readonly intentToAdd: boolean;
}

export interface ParsedIndex {
  readonly version: 2 | 3 | 4;
  readonly entries: IndexEntry[];
}

const DIRC_MAGIC = 0x44495243; // "DIRC"
const HEADER_BYTES = 12;
const FIXED_STAT_BYTES = 40;
const MODE_REGULAR = 0o100644;
const MODE_EXEC = 0o100755;
const MODE_SYMLINK = 0o120000;
const MODE_GITLINK = 0o160000;
const MODE_SPARSE_DIR = 0o040000;
const FLAG_ASSUME_VALID = 0x8000;
const FLAG_EXTENDED = 0x4000;
const FLAG_STAGE_MASK = 0x3000;
const FLAG_NAME_LEN_MASK = 0x0fff;
const EXT_FLAG_SKIP_WORKTREE = 0x4000;
const EXT_FLAG_INTENT_TO_ADD = 0x2000;
const MAX_INDEX_ENTRIES = 1_000_000;

function decodeMode(rawMode: number): IndexEntryMode {
  switch (rawMode) {
    case MODE_REGULAR:
      return "100644";
    case MODE_EXEC:
      return "100755";
    case MODE_SYMLINK:
      return "120000";
    case MODE_GITLINK:
      return "160000";
    case MODE_SPARSE_DIR:
      throw new GitReadError("git_repo_unsupported", "sparse index directory entries (mode 040000) are not supported");
    default:
      throw new GitReadError("git_read_failed", `index entry has unsupported mode 0${rawMode.toString(8)}`);
  }
}

function decodeStage(flags: number): IndexStage {
  const s = (flags & FLAG_STAGE_MASK) >>> 12;
  if (s === 0 || s === 1 || s === 2 || s === 3) return s;
  throw new GitReadError("git_read_failed", `invalid index stage ${String(s)}`);
}

/** Git verify_path rules: non-empty, no leading/trailing '/', no empty/'.'/'..' component, no case-insensitive '.git' component, no NUL. */
export function isValidIndexPath(entryPath: string): boolean {
  if (entryPath.length === 0) return false;
  if (entryPath.startsWith("/") || entryPath.endsWith("/")) return false;
  if (entryPath.includes("\0")) return false;
  const parts = entryPath.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") return false;
    if (part.toLowerCase() === ".git") return false;
  }
  return true;
}

/** Git's offset-varint decoder (varint.c): each continuation byte adds 1 before shifting left 7 bits. */
function decodeGitVarint(buf: Buffer, offset: number): { readonly value: number; readonly nextOffset: number } {
  if (offset >= buf.length) {
    throw new GitReadError("git_read_failed", "truncated varint in v4 index entry");
  }
  let pos = offset;
  let b = buf.readUInt8(pos++);
  let value = b & 0x7f;
  while ((b & 0x80) !== 0) {
    value += 1;
    if (pos >= buf.length || value > 0x01ffffff) {
      throw new GitReadError("git_read_failed", "truncated or overflowing varint in v4 index entry");
    }
    b = buf.readUInt8(pos++);
    value = (value << 7) + (b & 0x7f);
  }
  return { value, nextOffset: pos };
}

function verifyTrailingChecksum(bytes: Buffer, format: ObjectFormat): Buffer {
  const hashLen = HEX_LENGTH[format] / 2;
  if (bytes.length < HEADER_BYTES + hashLen) {
    throw new GitReadError("git_read_failed", "index file is truncated");
  }
  const content = bytes.subarray(0, bytes.length - hashLen);
  const expected = bytes.subarray(bytes.length - hashLen);
  const actual = createHash(format).update(content).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new GitReadError("git_read_failed", "index checksum mismatch");
  }
  return content;
}

function parseExtensions(content: Buffer, startPos: number): void {
  let pos = startPos;
  while (pos < content.length) {
    if (pos + 8 > content.length) {
      throw new GitReadError("git_read_failed", "truncated index extension header");
    }
    const sig = content.subarray(pos, pos + 4).toString("latin1");
    const extSize = content.readUInt32BE(pos + 4);
    pos += 8;
    if (pos + extSize > content.length) {
      throw new GitReadError("git_read_failed", `truncated index extension "${sig}"`);
    }
    if (sig === "link") {
      throw new GitReadError("git_repo_unsupported", "split-index (\"link\" extension) is not supported");
    }
    if (sig === "sdir") {
      throw new GitReadError("git_repo_unsupported", "sparse-index (\"sdir\" extension) is not supported");
    }
    // Per Git index-format.txt: extension signatures starting with 'a'..'z' are mandatory to understand;
    // signatures starting with 'A'..'Z' (TREE, REUC, UNTR, FSMN, EOIE, IEOT) are optional and safely skipped.
    const firstByte = sig.charCodeAt(0);
    if (firstByte >= 0x61 && firstByte <= 0x7a) {
      throw new GitReadError("git_repo_unsupported", `mandatory index extension "${sig}" is not supported`);
    }
    pos += extSize;
  }
}

export function parseIndex(bytes: Buffer, format: ObjectFormat): ParsedIndex {
  const content = verifyTrailingChecksum(bytes, format);

  const magic = content.readUInt32BE(0);
  if (magic !== DIRC_MAGIC) {
    throw new GitReadError("git_read_failed", "index header does not start with DIRC");
  }
  const rawVersion = content.readUInt32BE(4);
  if (rawVersion !== 2 && rawVersion !== 3 && rawVersion !== 4) {
    throw new GitReadError("git_repo_unsupported", `index version ${String(rawVersion)} is not supported (expected 2, 3, or 4)`);
  }
  const version: 2 | 3 | 4 = rawVersion;
  const entryCount = content.readUInt32BE(8);
  if (entryCount > MAX_INDEX_ENTRIES) {
    throw new GitReadError("git_budget_exceeded", `index entry count ${String(entryCount)} exceeds cap ${String(MAX_INDEX_ENTRIES)}`);
  }

  const hashLen = HEX_LENGTH[format] / 2;
  const fixedEntryBytes = FIXED_STAT_BYTES + hashLen + 2;
  if (entryCount > Math.floor((content.length - HEADER_BYTES) / fixedEntryBytes)) {
    throw new GitReadError("git_read_failed", "index entry count exceeds file size");
  }

  const entries: IndexEntry[] = [];
  let pos = HEADER_BYTES;
  let prevPathBytes: Buffer = Buffer.alloc(0);

  for (let i = 0; i < entryCount; i++) {
    const entryStart = pos;
    if (pos + fixedEntryBytes > content.length) {
      throw new GitReadError("git_read_failed", `truncated index entry at #${String(i)}`);
    }

    const ctimeSec = content.readUInt32BE(pos);
    const ctimeNsec = content.readUInt32BE(pos + 4);
    const mtimeSec = content.readUInt32BE(pos + 8);
    const mtimeNsec = content.readUInt32BE(pos + 12);
    const dev = content.readUInt32BE(pos + 16);
    const ino = content.readUInt32BE(pos + 20);
    const rawMode = content.readUInt32BE(pos + 24);
    const uid = content.readUInt32BE(pos + 28);
    const gid = content.readUInt32BE(pos + 32);
    const size = content.readUInt32BE(pos + 36);
    const id = ObjectId.fromBytes(content.subarray(pos + 40, pos + 40 + hashLen), format);
    const flags = content.readUInt16BE(pos + 40 + hashLen);
    pos += fixedEntryBytes;

    const mode = decodeMode(rawMode);
    const assumeValid = (flags & FLAG_ASSUME_VALID) !== 0;
    const extended = (flags & FLAG_EXTENDED) !== 0;
    const stage = decodeStage(flags);
    const nameLen = flags & FLAG_NAME_LEN_MASK;

    let skipWorktree = false;
    let intentToAdd = false;
    if (extended) {
      if (version < 3) {
        throw new GitReadError("git_read_failed", "index v2 entry must not set extended flag");
      }
      if (pos + 2 > content.length) {
        throw new GitReadError("git_read_failed", `truncated extended flags at entry #${String(i)}`);
      }
      const extFlags = content.readUInt16BE(pos);
      pos += 2;
      skipWorktree = (extFlags & EXT_FLAG_SKIP_WORKTREE) !== 0;
      intentToAdd = (extFlags & EXT_FLAG_INTENT_TO_ADD) !== 0;
    }

    let pathBytes: Buffer;
    if (version === 4) {
      const decoded = decodeGitVarint(content, pos);
      const stripLen = decoded.value;
      pos = decoded.nextOffset;
      if (stripLen > prevPathBytes.length) {
        throw new GitReadError("git_read_failed", `v4 index entry #${String(i)} strip length ${String(stripLen)} exceeds previous path`);
      }
      const nul = content.indexOf(0, pos);
      if (nul === -1) {
        throw new GitReadError("git_read_failed", `unterminated path in v4 index entry #${String(i)}`);
      }
      const suffix = content.subarray(pos, nul);
      const prefixLen = prevPathBytes.length - stripLen;
      pathBytes = prefixLen === 0 ? Buffer.from(suffix) : Buffer.concat([prevPathBytes.subarray(0, prefixLen), suffix]);
      prevPathBytes = pathBytes;
      pos = nul + 1;
    } else {
      const nul = content.indexOf(0, pos);
      if (nul === -1) {
        throw new GitReadError("git_read_failed", `unterminated path in index entry #${String(i)}`);
      }
      const rawNameLen = nul - pos;
      if (nameLen < FLAG_NAME_LEN_MASK && rawNameLen !== nameLen) {
        throw new GitReadError("git_read_failed", `index entry #${String(i)} path length mismatch`);
      }
      pathBytes = content.subarray(pos, nul);
      // v2/v3 pad each entry with 1..8 NUL bytes to an 8-byte boundary from entryStart.
      const consumed = nul - entryStart;
      const pad = 8 - (consumed % 8);
      if (nul + pad > content.length) {
        throw new GitReadError("git_read_failed", `truncated padding in index entry #${String(i)}`);
      }
      pos = nul + pad;
    }

    const entryPath = pathBytes.toString("utf8");

    entries.push({
      path: entryPath,
      mode,
      id,
      stage,
      ctimeSec,
      ctimeNsec,
      mtimeSec,
      mtimeNsec,
      dev,
      ino,
      uid,
      gid,
      size,
      assumeValid,
      skipWorktree,
      intentToAdd,
    });
  }

  // Check extensions before verify_path: split-index ("link") replacement entries carry empty paths,
  // and their extension follows the entry table, so refusal must report git_repo_unsupported first.
  parseExtensions(content, pos);

  for (const [i, entry] of entries.entries()) {
    const entryPath = entry.path;
    if (!isValidIndexPath(entryPath)) {
      throw new GitReadError("git_read_failed", `index entry #${String(i)} has invalid path "${entryPath}"`);
    }
  }

  return { version, entries };
}
