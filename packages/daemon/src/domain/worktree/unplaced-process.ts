// workspaces-31yzx, workspaces-hsx5w: a process of our own uid whose working directory the kernel refuses to show, such as a live Codex (it
// clears PR_SET_DUMPABLE). Bounded context: seat worktree placement. Such a process may stand in any tree, so it keeps every one, unless there
// is evidence of where it stands. The one evidence accepted is a Codex whose direct parent is the shell OpenRig starts a Codex seat with: that
// shell runs only OpenRig's own launch script, which changes directory at its top level or not at all; its own directory is readable; and a
// child starts in the directory of its parent. Codex does not change its own directory (read in its source and traced, 2026-12-24).
import { namesCodexSeatWrapper } from "../provider/ports.js";
import { runsStagedLaunchScript } from "../staged-send-script.js";
import { escapeSweepField } from "./report-field.js";

export interface UnplacedProcess {
  pid: number;
  command: string;
  /** Where the seat launch shell that started it stands; absent when nothing shows where the process is. */
  launchCwd?: string;
}

/** The parent of an unplaced process: its exact arguments and its own working directory. */
export interface ParentProcess {
  argv: readonly string[];
  cwd: string;
}

/** The directory an unplaced process was launched in, when its parent is OpenRig's launch shell of a Codex seat; else null. */
export function codexSeatLaunchCwd(command: string, parent: ParentProcess): string | null {
  if (command !== "codex" || !parent.cwd.startsWith("/")) return null;
  const [shell, option] = parent.argv;
  const isWrapper = (shell === "sh" || shell === "/bin/sh") && option === "-c" && namesCodexSeatWrapper(parent.argv.slice(3, 4));
  return isWrapper || runsStagedLaunchScript(parent.argv) ? parent.cwd : null;
}

const UNPLACED_NAMED_MAX = 5;

/** The unplaced processes in words. Prose only: a pid never enters the fingerprint. */
export function unplacedText(unplaced: readonly UnplacedProcess[]): string {
  const named = unplaced.slice(0, UNPLACED_NAMED_MAX).map((p) => `pid ${String(p.pid)} ${escapeSweepField(p.command)}`).join(", ");
  const more = unplaced.length > UNPLACED_NAMED_MAX ? ` and ${String(unplaced.length - UNPLACED_NAMED_MAX)} more` : "";
  return `${String(unplaced.length)} process(es) of this user do not show their working directory (${named}${more})`;
}
