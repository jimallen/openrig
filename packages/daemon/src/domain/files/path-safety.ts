// UI Enhancement Pack v0 — file allowlist + path-safety helpers.
//
// Daemon-enforced fail-closed path-safety for the operator-allowlisted
// file browser surface (item 3 + item 4). Reused by all four
// /api/files/* routes.
//
// Allowlist source (driver pivot from PRD's suggested ConfigStore key
// family — see handoff): OPENRIG_FILES_ALLOWLIST env var, comma-
// separated `<name>:<absolute-path>` pairs. Operator sets via shell
// (or via `~/.openrig` env file). Empty / unset → no allowlist roots
// → routes return empty roots list with a structured "configure
// OPENRIG_FILES_ALLOWLIST" hint. Default after fresh install: nothing
// (the safe default per PRD § Item 3).
//
// Path-safety contract:
//   - Each request resolves <relativePath> against <rootName>'s
//     canonical absolute path.
//   - Any escape attempt (.., absolute-path passed as relativePath,
//     symlink whose realpath escapes the root) is rejected with a
//     structured error.
//   - Symlinks INSIDE the allowlisted tree resolve normally; symlinks
//     pointing OUTSIDE the tree are treated as escape attempts.
//   - Reads/lists never return content from outside the resolved root.
//
// MVP single-host context: no per-rig overrides, no remote allowlist
// management, no audit at allowlist-resolution time (allowlist
// resolution is read-only). Audit applies to writes only (item 4).

import * as path from "node:path";
import type { PathResolution } from "./files-ports.js";

export interface AllowlistRoot {
  /** Operator-supplied display name (e.g., "workspace"). */
  name: string;
  /** Canonical absolute path on disk. */
  canonicalPath: string;
}

export class FilePathSafetyError extends Error {
  public readonly code: "root_unknown" | "path_escape" | "path_invalid" | "path_protected" | "stat_failed" | "not_a_file" | "not_a_directory";
  public readonly details: Record<string, unknown> | undefined;
  constructor(
    code: "root_unknown" | "path_escape" | "path_invalid" | "path_protected" | "stat_failed" | "not_a_file" | "not_a_directory",
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "FilePathSafetyError";
  }
}

/**
 * Decodes a raw `name:/abs/path,name:/abs/path` allowlist string into
 * canonical AllowlistRoot[]. Whitespace around delimiters trimmed.
 * Invalid pairs (no colon, empty name, non-absolute path) silently
 * skipped. Duplicate names: last wins. Same shape both env-var and
 * settings-file-resolved values produce.
 */
export function decodeAllowlist(raw: string, resolution: Pick<PathResolution, "realPath">): AllowlistRoot[] {
  if (!raw.trim()) return [];
  const out: Map<string, string> = new Map();
  for (const pair of raw.split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const name = trimmed.slice(0, colon).trim();
    const rawPath = trimmed.slice(colon + 1).trim();
    if (!name || !rawPath) continue;
    if (!path.isAbsolute(rawPath)) continue;
    out.set(name, resolution.realPath(rawPath) ?? path.resolve(rawPath));
  }
  return Array.from(out.entries()).map(([name, canonicalPath]) => ({ name, canonicalPath }));
}

/**
 * The realpath of `candidate`, or, when it does not exist yet, the realpath of its nearest existing ancestor with the missing tail put back
 * (workspaces-vhux). A missing path is never judged by its unresolved text: a missing leaf under a directory symlink that points outside the
 * root resolves outside it, and the containment check sees that. Only a path whose every ancestor is unresolvable (none exists) is answered
 * unchanged; the caller's later stat or open then fails on its own.
 */
function realpathOfNearestAncestor(resolution: Pick<PathResolution, "realPath">, candidate: string): string {
  const missing: string[] = [];
  let existing = candidate;
  for (;;) {
    const resolved = resolution.realPath(existing);
    if (resolved !== undefined) return missing.length === 0 ? resolved : path.join(resolved, ...missing);
    const parent = path.dirname(existing);
    if (parent === existing) return candidate;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
}

/**
 * Resolves a relative path against an allowlist root. Throws
 * FilePathSafetyError on any unsafe condition. Returns the
 * canonical absolute path on success. Caller is expected to stat
 * the result to distinguish file/directory.
 *
 * Path-safety algorithm:
 *   1. Validate the root exists in the allowlist (reject "root_unknown").
 *   2. Reject relative paths that look absolute or contain `..`
 *      segments (reject "path_invalid" / "path_escape").
 *   3. Resolve the relative path against the canonical root.
 *   4. Resolve symlinks: if the realpath does not start with the
 *      canonical root + path separator, reject "path_escape".
 *   5. The base case `path = ""` resolves to the root itself (allowed
 *      so callers can list the root directory).
 */
function resolveAllowedPath(
  allowlist: AllowlistRoot[],
  resolution: PathResolution,
  rootName: string,
  relativePath: string,
): string {
  const root = allowlist.find((r) => r.name === rootName);
  if (!root) {
    throw new FilePathSafetyError(
      "root_unknown",
      `allowlist root '${rootName}' is not configured. Allowlist configured roots: ${allowlist.map((r) => r.name).join(", ") || "(none)"}.`,
      { rootName, configuredRoots: allowlist.map((r) => r.name) },
    );
  }
  // Reject ../ escape attempts BEFORE filesystem resolution. Even
  // though step 4 catches realpath escapes, this rejects the
  // expressed-intent-to-escape with a clearer error code.
  if (relativePath.includes("..")) {
    // Distinguish a literal ".." segment from a filename like "foo..bar"
    // — split on path.sep and `/` and inspect each segment.
    const segments = relativePath.split(/[\\/]/).filter((s) => s.length > 0);
    for (const seg of segments) {
      if (seg === "..") {
        throw new FilePathSafetyError(
          "path_escape",
          `relative path '${relativePath}' contains a '..' segment; reject.`,
          { rootName, relativePath },
        );
      }
    }
  }
  if (path.isAbsolute(relativePath)) {
    throw new FilePathSafetyError(
      "path_invalid",
      `relative path '${relativePath}' must not be absolute (reject).`,
      { rootName, relativePath },
    );
  }
  const candidate = path.resolve(root.canonicalPath, relativePath);
  const realpath = realpathOfNearestAncestor(resolution, candidate);
  // Containment check with path.sep boundary to avoid the
  // /foo/bar matching /foo/bar-other false-positive.
  const rootWithSep = root.canonicalPath.endsWith(path.sep)
    ? root.canonicalPath
    : `${root.canonicalPath}${path.sep}`;
  if (realpath !== root.canonicalPath && !realpath.startsWith(rootWithSep)) {
    throw new FilePathSafetyError(
      "path_escape",
      `resolved path '${realpath}' falls outside allowlist root '${rootName}' (${root.canonicalPath}).`,
      { rootName, relativePath, resolved: realpath, rootCanonical: root.canonicalPath },
    );
  }
  return realpath;
}

/** Convenience: resolve + assert the result is an existing regular file. */
function resolveAllowedFile(
  allowlist: AllowlistRoot[],
  resolution: PathResolution,
  rootName: string,
  relativePath: string,
): string {
  const resolved = resolveAllowedPath(allowlist, resolution, rootName, relativePath);
  const facts = resolution.facts(resolved);
  if (facts.kind === "unreadable") {
    throw new FilePathSafetyError(
      "stat_failed",
      `failed to stat '${resolved}': ${facts.message}`,
      { rootName, relativePath, resolved },
    );
  }
  if (facts.kind !== "file") {
    throw new FilePathSafetyError(
      "not_a_file",
      `resolved path '${resolved}' is not a regular file.`,
      { rootName, relativePath, resolved },
    );
  }
  return resolved;
}

/** Convenience: resolve + assert the result is an existing directory. */
function resolveAllowedDirectory(
  allowlist: AllowlistRoot[],
  resolution: PathResolution,
  rootName: string,
  relativePath: string,
): string {
  const resolved = resolveAllowedPath(allowlist, resolution, rootName, relativePath);
  const facts = resolution.facts(resolved);
  if (facts.kind === "unreadable") {
    throw new FilePathSafetyError(
      "stat_failed",
      `failed to stat '${resolved}': ${facts.message}`,
      { rootName, relativePath, resolved },
    );
  }
  if (facts.kind !== "directory") {
    throw new FilePathSafetyError(
      "not_a_directory",
      `resolved path '${resolved}' is not a directory.`,
      { rootName, relativePath, resolved },
    );
  }
  return resolved;
}

/**
 * Paths no allowlist root may serve or write, whatever root reaches them (workspaces-lxf5 R5): the instance's own credential files
 * (the token files an older daemon left, the activity endpoint file whose URL decides where seats report) and the folder of paired host
 * tokens. Since workspaces-06u5 the daemon reads none of those tokens, but a leftover one may still open an older daemon elsewhere. The
 * composition root names them (startup.ts); each is compared by its real path at every check, so a link to one under a root, or a root
 * that is itself the instance folder, is refused too. A hard link to one is a different path and is not caught (named in the bead).
 */
export interface ProtectedPaths {
  /** Files refused by their own real path. */
  readonly files: readonly string[];
  /** Folders refused with everything under them. */
  readonly folders: readonly string[];
}

/** Narrows a value read from an untyped request context to the protected paths, without a cast. */
export function isProtectedPaths(value: unknown): value is ProtectedPaths {
  return typeof value === "object" && value !== null && "files" in value && "folders" in value
    && Array.isArray(value.files) && Array.isArray(value.folders);
}

/**
 * Protected paths that change while the daemon runs (workspaces-oqgv): the user's runtime logins, which a setting or a seat's own Claude
 * home moves. `current()` builds the list for one check; when it cannot (a location it cannot place, a read that failed), it throws,
 * and the check refuses the path instead of judging it against a partial list.
 */
export interface ProtectedPathsSource {
  current(): ProtectedPaths;
}

/** What a surface is given: a fixed list, or a source asked at every check. */
export type ProtectedPathsInput = ProtectedPaths | ProtectedPathsSource;

/** Narrows a value read from an untyped request context to a protected-paths input, without a cast. */
export function isProtectedPathsInput(value: unknown): value is ProtectedPathsInput {
  return isProtectedPaths(value)
    || (typeof value === "object" && value !== null && "current" in value && typeof value.current === "function");
}

/** One list from several: each file and folder of every part, once. */
export function mergeProtectedPaths(...parts: readonly ProtectedPaths[]): ProtectedPaths {
  return {
    files: [...new Set(parts.flatMap((p) => p.files))],
    folders: [...new Set(parts.flatMap((p) => p.folders))],
  };
}

/** The list for one check; a source that cannot build it refuses the path (fail closed, workspaces-oqgv ruling 1). */
function protectedPathsNow(input: ProtectedPathsInput, rootName: string, relativePath: string): ProtectedPaths {
  if (isProtectedPaths(input)) return input;
  try {
    return input.current();
  } catch (err) {
    throw new FilePathSafetyError(
      "path_protected",
      `'${relativePath}' under root '${rootName}' is refused: this daemon could not build its list of protected files (${err instanceof Error ? err.message : String(err)}), so the file routes serve and write nothing until it can.`,
      { rootName, relativePath },
    );
  }
}

/** No protected paths: for a surface that serves no instance folder (tests of the path rules alone, or a synthetic root). */
export const NO_PROTECTED_PATHS: ProtectedPaths = { files: [], folders: [] };

function underOrAt(candidate: string, folder: string): boolean {
  if (candidate === folder) return true;
  return candidate.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
}

/**
 * One spelling per path for the protected-path comparison (workspaces-97wz): Unicode NFC, then lower case. On a case-insensitive volume
 * (APFS, a casefold ext4 folder) `.CLAUDE.json` opens the real `.claude.json`, and the JS realpath the adapter uses keeps the case the
 * caller typed, so a byte-exact comparison let such a request through. Folding is applied on every surface and on both sides. The accepted
 * cost: on a case-sensitive volume, a distinct file whose path differs from a protected one only in case or normalization is refused too.
 */
function fold(p: string): string {
  return p.normalize("NFC").toLowerCase();
}

/** Throws path_protected when `resolved` (a real path, as the resolvers return it) is a protected file or lies in a protected folder. */
export function refuseProtected(resolution: Pick<PathResolution, "realPath">, input: ProtectedPathsInput, resolved: string, rootName: string, relativePath: string, options: ProtectedPathOptions): void {
  const protectedPaths = protectedPathsNow(input, rootName, relativePath);
  const hit = protectedPaths.files.some((f) => fold(realpathOfNearestAncestor(resolution, f)) === fold(resolved))
    || protectedPaths.folders.some((d) => underOrAt(fold(resolved), fold(realpathOfNearestAncestor(resolution, d))));
  if (hit) {
    throw new FilePathSafetyError(
      "path_protected",
      options.refusalMessage ?? `'${relativePath}' under root '${rootName}' is a protected path; the file routes never serve or write it.`,
      { rootName, relativePath },
    );
  }
}

/**
 * The allowlist and the resolution it is judged against, built once in the composition root (workspaces-egy6.1 S2a). Callers take this one
 * value instead of an allowlist plus a file-system dependency; the rules above are unchanged.
 */
/** A surface's own refusal wording; without it the refusal names this daemon's credential files. */
export interface ProtectedPathOptions {
  readonly refusalMessage?: string;
}

export class PathSafety {
  readonly allowlist: AllowlistRoot[];
  private readonly resolution: PathResolution;
  /** workspaces-lxf5 R5: refused under every root. Required, so no surface leaves the instance's credential files out by omission. */
  private readonly protectedPaths: ProtectedPathsInput;
  private readonly options: ProtectedPathOptions;
  constructor(
    allowlist: AllowlistRoot[],
    resolution: PathResolution,
    protectedPaths: ProtectedPathsInput,
    options: ProtectedPathOptions = {},
  ) {
    this.allowlist = allowlist;
    this.resolution = resolution;
    this.protectedPaths = protectedPaths;
    this.options = options;
  }

  /** The canonical roots from a raw `name:/abs/path,...` string, resolved against `resolution` once. */
  static fromRaw(raw: string, resolution: PathResolution, protectedPaths: ProtectedPathsInput, options: ProtectedPathOptions = {}): PathSafety {
    return new PathSafety(decodeAllowlist(raw, resolution), resolution, protectedPaths, options);
  }

  /** The same resolution and the same protected paths over a different allowlist (a plugin's or a skill library's own roots). */
  withAllowlist(allowlist: AllowlistRoot[]): PathSafety {
    return new PathSafety(allowlist, this.resolution, this.protectedPaths, this.options);
  }

  resolvePath(rootName: string, relativePath: string): string {
    return this.unprotected(resolveAllowedPath(this.allowlist, this.resolution, rootName, relativePath), rootName, relativePath);
  }

  resolveFile(rootName: string, relativePath: string): string {
    return this.unprotected(resolveAllowedFile(this.allowlist, this.resolution, rootName, relativePath), rootName, relativePath);
  }

  resolveDirectory(rootName: string, relativePath: string): string {
    return this.unprotected(resolveAllowedDirectory(this.allowlist, this.resolution, rootName, relativePath), rootName, relativePath);
  }

  private unprotected(resolved: string, rootName: string, relativePath: string): string {
    refuseProtected(this.resolution, this.protectedPaths, resolved, rootName, relativePath, this.options);
    return resolved;
  }
}
