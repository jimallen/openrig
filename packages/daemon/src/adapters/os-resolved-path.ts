import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/**
 * The one resolver of a configured path to the location the operating system opens (workspaces-68co, r1xu, ijg2,
 * dnko, g0ec). JavaScript's path.resolve and fs.realpathSync collapse `..` before following links, so `link/..`
 * names the folder holding `link`; the OS follows `link` first and then goes up from its target. A guard that judges
 * one spelling while the effect acts on the other judges a folder it does not touch. Every judge-then-act site
 * resolves through here, so the judged location and the acted-on location are the same.
 */

/** Why a path has no location the OS can be shown to open. */
export type UnresolvableReason = "dangling-symlink" | "dotdot-in-absent-tail" | "no-existing-ancestor" | "error";

export class UnresolvablePathError extends Error {
  readonly path: string;
  readonly reason: UnresolvableReason;
  constructor(
    path: string,
    reason: UnresolvableReason,
    cause: unknown,
  ) {
    super(`${path} cannot be resolved as the operating system would (${reason}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.path = path;
    this.reason = reason;
    this.name = "UnresolvablePathError";
  }
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * The location the OS opens for `path`: the native real path of its longest existing prefix, resolved in the order
 * the OS walks it, followed by the components that do not exist yet (which hold no symlink). A relative path is
 * taken against the working directory without collapsing `..`.
 *
 * Fails closed with UnresolvablePathError, rather than guessing, when a component is a dangling symlink (present,
 * but with no target to judge), when the absent tail holds a `..` or `.` (it names no location the OS reaches as
 * spelled), when no ancestor exists, or on any error other than ENOENT (ELOOP, EACCES, ENOTDIR).
 */
export function osResolvedPath(path: string): string {
  let current = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw new UnresolvablePathError(path, "error", error);
      let dangling = false;
      try {
        dangling = lstatSync(current).isSymbolicLink();
      } catch (statError) {
        if (errnoCode(statError) !== "ENOENT") throw new UnresolvablePathError(path, "error", statError);
      }
      if (dangling) throw new UnresolvablePathError(path, "dangling-symlink", error);
      const parent = dirname(current);
      if (parent === current) throw new UnresolvablePathError(path, "no-existing-ancestor", error);
      const step = basename(current);
      // join would collapse a `..` or `.` here onto an existing folder, which the OS cannot reach through the missing one.
      if (step === ".." || step === ".") {
        throw new UnresolvablePathError(path, "dotdot-in-absent-tail", new Error(`a missing part contains "${step}"; read lexically it is ${resolve(path)}`));
      }
      missing.unshift(step);
      current = parent;
    }
  }
}

/** The two locations a configured path can be read as. */
export interface PathLocations {
  /** `..` collapsed first (path.resolve), then resolved as the OS would: what a lexical reading of the path names. */
  readonly lexical: string;
  /** Resolved as the OS walks the path as given: what an effect on the path touches. */
  readonly osResolved: string;
  /** The two differ: the path is ambiguous, and a guard refuses it with both named rather than choosing one. */
  readonly divergent: boolean;
}

/** Both readings of `path`. Throws UnresolvablePathError when either cannot be resolved. */
export function pathLocations(path: string): PathLocations {
  const lexical = osResolvedPath(resolve(path));
  const osResolved = osResolvedPath(path);
  return { lexical, osResolved, divergent: lexical !== osResolved };
}
