// workspaces-31yzx, workspaces-hsx5w: a process of our own uid whose working directory the kernel refuses to show, such as a live Codex (it
// clears PR_SET_DUMPABLE). Bounded context: seat worktree placement. Such a process may stand in any tree, so it keeps every one, unless there
// is evidence of where it stands. The one evidence accepted is the record OpenRig's launch shell writes about itself just before it starts Codex:
// the direct parent must be the very process that wrote it (pid, start and boot), still that shell, and still in the recorded directory. A
// child starts in the directory of its parent, and Codex does not change its own (read in its source and traced, 2026-12-24). A shell that
// only looks like the launch shell proves nothing (review 374, F1).
import { namesCodexSeatWrapper } from "../provider/ports.js";
import { runsStagedLaunchScript } from "../staged-send-script.js";
import { escapeSweepField } from "./report-field.js";

export interface UnplacedProcess {
  pid: number;
  command: string;
  /** Where OpenRig's launch shell recorded that it started it; absent when nothing shows where the process is. */
  launchCwd?: string;
}

/** One process and the directory it stands in. Pid, start and boot together name one process, never a later one with the same pid. */
export interface SeatLaunchRecord {
  readonly pid: number;
  readonly startTicks: string;
  readonly bootId: string;
  readonly cwd: string;
}

/** The parent of an unplaced process as it is now, with its exact arguments. */
export interface ParentProcess extends SeatLaunchRecord {
  readonly argv: readonly string[];
}

/** The directory an unplaced process was launched in, when its parent is OpenRig's launch shell of a Codex seat and recorded that directory at
 *  the launch; else null. The arguments are still checked: a shell that replaced itself by another program keeps its pid and its start. */
export function codexSeatLaunchCwd(command: string, parent: ParentProcess, records: readonly SeatLaunchRecord[]): string | null {
  if (command !== "codex") return null;
  const [shell, option] = parent.argv;
  const isWrapper = (shell === "sh" || shell === "/bin/sh") && option === "-c" && namesCodexSeatWrapper(parent.argv.slice(3, 4));
  if (!isWrapper && !runsStagedLaunchScript(parent.argv)) return null;
  const recorded = records.some((r) => r.pid === parent.pid && r.startTicks === parent.startTicks && r.bootId === parent.bootId && r.cwd === parent.cwd);
  return recorded ? parent.cwd : null;
}

const UNPLACED_NAMED_MAX = 5;

/** The unplaced processes in words. Prose only: a pid never enters the fingerprint. */
export function unplacedText(unplaced: readonly UnplacedProcess[]): string {
  const named = unplaced.slice(0, UNPLACED_NAMED_MAX).map((p) => `pid ${String(p.pid)} ${escapeSweepField(p.command)}`).join(", ");
  const more = unplaced.length > UNPLACED_NAMED_MAX ? ` and ${String(unplaced.length - UNPLACED_NAMED_MAX)} more` : "";
  return `${String(unplaced.length)} process(es) of this user do not show their working directory (${named}${more})`;
}
