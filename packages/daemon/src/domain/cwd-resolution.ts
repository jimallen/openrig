import nodePath from "node:path";
import type { HostEnvironment, HostEnvVars } from "./host-environment.js";

export interface CwdFs {
  exists: (path: string) => boolean;
  stat: (path: string) => { isDirectory(): boolean };
  lstat: (path: string) => { isSymbolicLink(): boolean };
}

const ENV_REF = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/** Expands a leading `~` and `$VAR` / `${VAR}` references. A reference to an unset variable is
 *  left as written so preflight reports the path instead of launching in a silently shortened one. */
export function expandCwd(
  authored: string,
  env: HostEnvVars,
  home: string,
): string {
  const tilded = authored === "~" || authored.startsWith("~/") ? home + authored.slice(1) : authored;
  return tilded.replace(ENV_REF, (ref, braced?: string, bare?: string) => env[braced ?? bare!] ?? ref);
}

/** Picks the directory an authored cwd means. The literal path wins when it exists, so a directory
 *  named with `~` or `$NAME` keeps its destination; otherwise the expanded path is used. A relative
 *  path resolves under `specRoot`; with no `specRoot` it stays relative, as the caller selected before. */
export function resolveAuthoredCwd(
  authored: string,
  specRoot: string | null,
  exists: (path: string) => boolean,
  env: HostEnvVars,
  home: string,
): string {
  const place = (p: string) => (specRoot === null || nodePath.isAbsolute(p) ? p : nodePath.resolve(specRoot, p));
  const literal = place(authored);
  return exists(literal) ? literal : place(expandCwd(authored, env, home));
}

export function resolveLaunchCwd(
  authoredCwd: string | null | undefined,
  specRoot: string,
  /** The host: its home is what a leading `~` means, its environment what a `$VAR` names. */
  host: Pick<HostEnvironment, "homeDir" | "environment">,
  cwdOverride?: string | null,
  exists: (path: string) => boolean = () => false,
): string {
  if (cwdOverride && cwdOverride.trim().length > 0) {
    return nodePath.resolve(cwdOverride);
  }
  if (!authoredCwd || authoredCwd.trim().length === 0) {
    return nodePath.resolve(specRoot);
  }
  return resolveAuthoredCwd(authoredCwd, specRoot, exists, host.environment(), host.homeDir());
}

export function getOpenRigInstallRoot(): string {
  return nodePath.resolve(import.meta.dirname, "../..");
}

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const relative = nodePath.relative(nodePath.resolve(rootPath), nodePath.resolve(candidatePath));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative));
}

export function isFilesystemRoot(cwd: string): boolean {
  const resolved = nodePath.resolve(cwd);
  return resolved === nodePath.parse(resolved).root;
}

export function getOpenRigInstallCwdError(
  resolvedCwd: string,
  cwdOverride?: string | null,
  installRoot: string = getOpenRigInstallRoot(),
): string | null {
  // The filesystem root is not refused (#226): an explicit --cwd / or `cwd: /` is the person's
  // choice, and `rig up` warns when it defaulted to '/' itself.
  if (cwdOverride && cwdOverride.trim().length > 0) {
    return null;
  }
  if (!isPathInsideRoot(resolvedCwd, installRoot)) {
    return null;
  }
  return `Resolved cwd '${resolvedCwd}' is inside the OpenRig installation '${installRoot}', which is not a valid project workspace. Pass --cwd <path> to launch into your project directory.`;
}

/** The reason a seat's resolved cwd cannot be a launch directory, or null when it is a directory. tmux does not
 *  refuse a missing `-c` directory: it starts the session in $HOME, so the seat would run in the wrong place
 *  with no error. Preflight refuses instead. Nothing here creates the directory. */
export function getSeatCwdPresenceError(
  resolvedCwd: string,
  stat: (path: string) => { isDirectory(): boolean },
  /** True for a first launch (`rig up`), where the spec's cwd decides the folder, so editing the spec's cwd is a fix.
   *  False for a launch that judges a seat's recorded folder, which no command changes (OF-81: a flag, not text surgery). */
  specDecidesCwd = true,
  lstat: (path: string) => { isSymbolicLink(): boolean } = () => ({ isSymbolicLink: () => false }),
): string | null {
  const fault = getSeatCwdFault(resolvedCwd, stat, lstat);
  if (!fault) return null;
  return fault.kind === "missing"
    ? `cwd '${resolvedCwd}' does not exist; a seat launched there would silently start in $HOME. Create the directory${specDecidesCwd ? CHANGE_SPEC_CWD_HINT : ""} (preflight does not create it)`
    : `cwd '${resolvedCwd}' ${fault.what}`;
}

/** The part of the missing-folder refusal that offers editing the spec's cwd; see getSeatCwdPresenceError `specDecidesCwd`. */
const CHANGE_SPEC_CWD_HINT = " or change the seat's cwd";

/** What is wrong with a seat's resolved cwd, as a kind a caller can branch on. `what` completes "cwd '<path>' ...".
 *  `missing` means nothing is at the path, so creating the folder fixes it. A path that cannot be created where it
 *  is (a parent that is a file, a symbolic link whose target is gone) is `not_directory`, with what is wrong. */
export type SeatCwdFault = { kind: "missing" } | { kind: "not_directory" | "not_accessible"; what: string };

export function getSeatCwdFault(
  resolvedCwd: string,
  stat: (path: string) => { isDirectory(): boolean },
  lstat: (path: string) => { isSymbolicLink(): boolean },
): SeatCwdFault | null {
  let found: { isDirectory(): boolean };
  try {
    found = stat(resolvedCwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A parent component is a file: mkdir of this path fails too, so "create it" would be wrong advice.
    if (code === "ENOTDIR") return { kind: "not_directory", what: "has a parent that is not a directory" };
    if (code === "ENOENT") {
      // stat follows links: a dangling symbolic link reads as ENOENT, and mkdir over it fails as well.
      let link = false;
      try { link = lstat(resolvedCwd).isSymbolicLink(); } catch { /* nothing at the path: missing */ }
      return link ? { kind: "not_directory", what: "is a symbolic link whose target does not exist" } : { kind: "missing" };
    }
    return { kind: "not_accessible", what: `is not accessible (${code ?? (err as Error).message})` };
  }
  return found.isDirectory() ? null : { kind: "not_directory", what: "is not a directory" };
}

/** What the person does about a fault in a seat's recorded folder: create it only when it is absent, otherwise fix what is wrong. */
export function seatCwdFixAdvice(path: string, fault: SeatCwdFault): string {
  return fault.kind === "missing" ? `Create the folder ${path}` : `Fix ${path}: it ${fault.what}`;
}

/** The refusal for a launch whose seat folder is unusable (OF-69), in one wording for the launcher, the fresh-launch
 *  check, the restore plan and restore-check. Says what is wrong and what fixes it; nothing is created. */
export function seatCwdUnusableMessage(label: string, cwd: string, fault: SeatCwdFault): string {
  return `${label} was not started: its cwd '${cwd}' ${seatCwdFaultReason(fault)}. ${seatCwdFixAdvice(cwd, fault)}, then launch it again.`;
}

/** The refusal for a handover whose seat folder is unusable (OF-124), in one wording for the successor launcher (the real
 *  handover) and the dry-run plan (OF-131), so the preview can never say something other than what the handover says. */
export function handoverCwdRefusalMessage(departingSession: string, cwd: string, fault: SeatCwdFault): string {
  return `${departingSession} was not handed over: its cwd '${cwd}' ${seatCwdFaultReason(fault)}. ${seatCwdFixAdvice(cwd, fault)}, then retry the handover. Nothing was stopped.`;
}

/** The caller guidance that goes with a handover's seat_cwd_unusable refusal (real or dry-run). */
export const HANDOVER_CWD_REFUSAL_GUIDANCE = "The seat's folder is unusable; the seat was not touched. Fix the folder named above and retry the handover.";

/** What is wrong with the folder, completing "cwd '<path>' ...", for every refusal that judges a seat folder. */
export function seatCwdFaultReason(fault: SeatCwdFault): string {
  return fault.kind === "missing" ? "does not exist, and a seat launched there would silently start in $HOME" : fault.what;
}
