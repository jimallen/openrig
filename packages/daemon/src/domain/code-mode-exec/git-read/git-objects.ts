// workspaces-q0ygw.9a: the git object model for Code Mode's confined repository reader. Pure: bytes in, values out.
// The reader never runs git, so nothing here can run a program; the files it parses come through the RepositoryFiles port, and the
// zlib inflation git's object storage needs comes through the ZlibInflater port (adapter: src/adapters/node-zlib-inflater.ts).

export type ObjectFormat = "sha1" | "sha256";
export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export const HEX_LENGTH: Readonly<Record<ObjectFormat, number>> = { sha1: 40, sha256: 64 };

/** Why a git read was refused or failed. Every refusal of the reader carries one of these codes. */
export type GitReadErrorCode =
  | "git_repo_denied"      // the repository layout would read outside the workspace (a .git file, symlink, alternates, commondir)
  | "git_repo_unsupported" // a format this reader does not read (an unknown extension, split or sparse index, reftable)
  | "git_verb_refused"     // a verb or flag outside the closed Phase 2 set
  | "git_rev_invalid"      // a revision that names nothing, or names something ambiguous
  | "git_object_missing"   // an object the repository does not hold
  | "git_budget_exceeded"  // a size, depth or time cap
  | "git_read_failed";     // corrupt or inconsistent repository data (including a concurrent change mid-read)

export class GitReadError extends Error {
  readonly code: GitReadErrorCode;
  constructor(code: GitReadErrorCode, message: string) {
    super(message);
    this.name = "GitReadError";
    this.code = code;
  }
}

/** An object name in the repository's format: lowercase hex, 40 (sha1) or 64 (sha256) digits. */
export class ObjectId {
  readonly hex: string;
  private constructor(hex: string) {
    this.hex = hex;
  }

  static parse(text: string, format: ObjectFormat): ObjectId | null {
    const hex = text.toLowerCase();
    return hex.length === HEX_LENGTH[format] && /^[0-9a-f]+$/.test(hex) ? new ObjectId(hex) : null;
  }

  static fromBytes(bytes: Uint8Array, format: ObjectFormat): ObjectId {
    if (bytes.length !== HEX_LENGTH[format] / 2) throw new GitReadError("git_read_failed", "object id has the wrong length");
    return new ObjectId(Buffer.from(bytes).toString("hex"));
  }

  /** Value equality: two ids naming the same object (compared by their text, as a value object is). */
  equals(other: ObjectId): boolean {
    return this.toString() === other.toString();
  }

  toString(): string {
    return this.hex;
  }
}

export interface GitObject {
  readonly type: GitObjectType;
  readonly body: Buffer;
}

/** Caps on what one call may inflate, so a crafted object cannot exhaust the host. */
export interface InflateCaps {
  readonly maxObjectBytes: number;
}

/**
 * The first match of an anchored pattern, with its groups, or null. Written over matchAll rather than RegExp#exec because the Code Mode
 * no-git census (test/helpers/code-mode-no-git-census.ts) counts any call named `exec` as a process spawn and cannot tell a RegExp
 * from child_process without types; this reader spawns nothing, and the census stays exact.
 */
export function firstMatch(text: string, pattern: RegExp): RegExpMatchArray | null {
  const global = pattern.flags.includes("g") ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
  for (const match of text.matchAll(global)) return match;
  return null;
}

/** What one capped inflation produced: the bytes, a refusal because the output would pass the cap, or corrupt input. */
export type InflateOutcome =
  | { readonly kind: "inflated"; readonly bytes: Buffer }
  | { readonly kind: "over_cap" }
  | { readonly kind: "corrupt" };

/**
 * Outbound port (workspaces-q0ygw.9a, G130): the zlib inflation git's object storage needs. The domain declares it; the node:zlib
 * adapter implements it, and the git read's composition (runConfinedGitRead) wires it in. An implementation enforces `maxBytes`
 * while inflating, so a crafted stream is refused before its output is allocated; the domain re-checks the length it gets back.
 */
export interface ZlibInflater {
  /** A whole zlib stream, at most `maxBytes` of output. Truncated or corrupt input is `corrupt`. */
  inflate(compressed: Uint8Array, maxBytes: number): InflateOutcome;
  /** As much of a stream's PREFIX as decodes (a sync flush: a missing end is not an error), at most `maxBytes` of output. */
  inflatePrefix(compressedPrefix: Uint8Array, maxBytes: number): InflateOutcome;
}

/** The inflated bytes, or null when the output would pass `cap` (an implementation that returned more is treated as over the cap). */
function withinCap(outcome: InflateOutcome, cap: number): Buffer | null {
  if (outcome.kind === "corrupt") throw new GitReadError("git_read_failed", "an object's compressed data is corrupt or truncated");
  if (outcome.kind === "over_cap" || outcome.bytes.length > cap) return null;
  return outcome.bytes;
}

/** Inflate a zlib stream whose output must not exceed `maxBytes` (a zip bomb is a bounded refusal, not an allocation). */
export function inflateBounded(inflater: ZlibInflater, compressed: Uint8Array, maxBytes: number): Buffer {
  const cap = Math.max(1, maxBytes);
  const bytes = withinCap(inflater.inflate(compressed, cap), cap);
  if (bytes === null) throw new GitReadError("git_budget_exceeded", `an object inflates past ${String(maxBytes)} bytes`);
  return bytes;
}

const OBJECT_TYPES: ReadonlySet<string> = new Set(["commit", "tree", "blob", "tag"]);

export function isObjectType(value: string): value is GitObjectType {
  return OBJECT_TYPES.has(value);
}

/** The most a header-only inflate may produce; past it the caller reads the whole object instead. */
const LOOSE_HEADER_OUTPUT = 64 * 1024;

/**
 * workspaces-q0ygw.9a (verify-sec N4): the type of a loose object from a PREFIX of its compressed bytes, without inflating
 * the body. Null when the prefix does not reach the end of the header, or would inflate past LOOSE_HEADER_OUTPUT first.
 */
export function looseObjectType(inflater: ZlibInflater, compressedPrefix: Uint8Array): GitObjectType | null {
  const raw = withinCap(inflater.inflatePrefix(compressedPrefix, LOOSE_HEADER_OUTPUT), LOOSE_HEADER_OUTPUT);
  if (raw === null) return null;
  const nul = raw.indexOf(0);
  if (nul < 0) {
    if (raw.length > 32) throw new GitReadError("git_read_failed", "a loose object has a malformed header");
    return null;
  }
  const match = firstMatch(nul <= 32 ? raw.subarray(0, nul).toString("latin1") : "", /^([a-z]+) (\d+)$/);
  if (!match?.[1] || !isObjectType(match[1])) throw new GitReadError("git_read_failed", "a loose object has a malformed header");
  return match[1];
}

/** A loose object: zlib of `<type> <size>\0<body>`. */
export function parseLooseObject(inflater: ZlibInflater, compressed: Uint8Array, caps: InflateCaps): GitObject {
  const raw = inflateBounded(inflater, compressed, caps.maxObjectBytes + 32);
  const nul = raw.indexOf(0);
  const header = nul > 0 && nul <= 32 ? raw.subarray(0, nul).toString("latin1") : "";
  const match = firstMatch(header, /^([a-z]+) (\d+)$/);
  if (!match?.[1] || !match[2] || !isObjectType(match[1])) throw new GitReadError("git_read_failed", "a loose object has a malformed header");
  const size = Number(match[2]);
  if (size > caps.maxObjectBytes) throw new GitReadError("git_budget_exceeded", `an object is ${String(size)} bytes, over ${String(caps.maxObjectBytes)}`);
  const body = raw.subarray(nul + 1);
  if (body.length !== size) throw new GitReadError("git_read_failed", "a loose object's size does not match its header");
  return { type: match[1], body };
}

// ---------------------------------------------------------------------------
// Commits and tags
// ---------------------------------------------------------------------------

/** A person line: `Name <email> <epoch seconds> <+hhmm>`. */
export interface Signature {
  readonly name: string;
  readonly email: string;
  readonly seconds: number;
  /** The timezone as written, e.g. "+0100". */
  readonly tz: string;
}

export interface Commit {
  readonly tree: ObjectId;
  readonly parents: readonly ObjectId[];
  readonly author: Signature;
  readonly committer: Signature;
  /** The message as stored: everything after the first blank line. */
  readonly message: string;
  /** The `encoding` header, when present (the reader shows the bytes as UTF-8 either way). */
  readonly encoding: string | null;
}

export interface Tag {
  readonly object: ObjectId;
  readonly objectType: GitObjectType;
  readonly name: string;
  readonly tagger: Signature | null;
  readonly message: string;
}

export function parseSignature(text: string): Signature | null {
  const match = firstMatch(text, /^(.*?) ?<([^<>]*)> (-?\d+) ([+-]\d{4})$/);
  if (!match?.[3] || match[4] === undefined) return null;
  return { name: match[1] ?? "", email: match[2] ?? "", seconds: Number(match[3]), tz: match[4] };
}

/** Header lines (with continuation lines folded) and the message after the first blank line. */
function splitHeaderFields(body: Buffer): { fields: [string, string][]; message: string } {
  const text = body.toString("utf8");
  const end = text.indexOf("\n\n");
  const head = end === -1 ? text : text.slice(0, end);
  const message = end === -1 ? "" : text.slice(end + 2);
  const fields: [string, string][] = [];
  for (const line of head.split("\n")) {
    if (line.startsWith(" ") && fields.length > 0) {
      const last = fields[fields.length - 1];
      if (last) last[1] += `\n${line.slice(1)}`;
      continue;
    }
    const space = line.indexOf(" ");
    if (space > 0) fields.push([line.slice(0, space), line.slice(space + 1)]);
  }
  return { fields, message };
}

export function parseCommit(body: Buffer, format: ObjectFormat): Commit {
  const { fields, message } = splitHeaderFields(body);
  let tree: ObjectId | null = null;
  const parents: ObjectId[] = [];
  let author: Signature | null = null;
  let committer: Signature | null = null;
  let encoding: string | null = null;
  for (const [key, value] of fields) {
    if (key === "tree" && tree === null) tree = ObjectId.parse(value, format);
    else if (key === "parent") {
      const parent = ObjectId.parse(value, format);
      if (!parent) throw new GitReadError("git_read_failed", "a commit has a malformed parent line");
      parents.push(parent);
    } else if (key === "author" && author === null) author = parseSignature(value);
    else if (key === "committer" && committer === null) committer = parseSignature(value);
    else if (key === "encoding") encoding = value;
  }
  if (!tree || !author || !committer) throw new GitReadError("git_read_failed", "a commit is missing its tree, author or committer");
  return { tree, parents, author, committer, message, encoding };
}

export function parseTag(body: Buffer, format: ObjectFormat): Tag {
  const { fields, message } = splitHeaderFields(body);
  const field = (name: string): string | undefined => fields.find(([key]) => key === name)?.[1];
  const object = ObjectId.parse(field("object") ?? "", format);
  const objectType = field("type") ?? "";
  if (!object || !isObjectType(objectType)) throw new GitReadError("git_read_failed", "a tag is missing its object or type");
  const tagger = field("tagger");
  return { object, objectType, name: field("tag") ?? "", tagger: tagger === undefined ? null : parseSignature(tagger), message };
}

// ---------------------------------------------------------------------------
// Trees
// ---------------------------------------------------------------------------

export interface TreeEntry {
  /** The mode as git writes it in a tree, e.g. "100644", "100755", "120000", "40000", "160000". */
  readonly mode: string;
  readonly name: string;
  readonly id: ObjectId;
}

export function isTreeMode(mode: string): boolean {
  return mode === "40000";
}

export function isGitlinkMode(mode: string): boolean {
  return mode === "160000";
}

/** A tree: repeated `<octal mode> <name>\0<raw id>`. Names are validated so a crafted tree cannot name `..` or a path separator. */
export function parseTree(body: Buffer, format: ObjectFormat): TreeEntry[] {
  const idBytes = HEX_LENGTH[format] / 2;
  const entries: TreeEntry[] = [];
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    const nul = space === -1 ? -1 : body.indexOf(0, space + 1);
    if (space === -1 || nul === -1 || nul + 1 + idBytes > body.length) throw new GitReadError("git_read_failed", "a tree entry is truncated");
    const mode = body.subarray(at, space).toString("latin1");
    const name = body.subarray(space + 1, nul).toString("utf8");
    if (!/^[0-7]{5,6}$/.test(mode) || name.length === 0 || name === "." || name === ".." || name.includes("/")) {
      throw new GitReadError("git_read_failed", "a tree entry has a malformed mode or name");
    }
    entries.push({ mode, name, id: ObjectId.fromBytes(body.subarray(nul + 1, nul + 1 + idBytes), format) });
    at = nul + 1 + idBytes;
  }
  return entries;
}
