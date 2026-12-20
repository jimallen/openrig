import type { NativeProcessLister, NativeProcessRow } from "../native-process-lineage.js";
import type { PanePidReads, SessionLifecycle } from "../seat-terminal.js";
import type { PaneCutoverTiming } from "./pane-cutover.js";

/**
 * workspaces-y6h49: what stopping a pane foreground job found. "stopped": the process group that has the pane terminal holds nothing but
 * the pane shell (review-258 F3: the shell having the terminal proves nothing on its own, since a shell without job control runs its child
 * in its own group); "still_running": members of the group remain after TERM and then KILL; "unknown":
 * the group could not be read (the pane pid or the process table could not be read, or the table cannot say which group has the
 * terminal). A pane on another machine is the caller to refuse as "unknown": a pid read there belongs to that machine.
 */
export type ForegroundJobStop = "stopped" | "still_running" | "unknown";

/** What stopping a foreground job asks of the terminal: the pane root pid, and signalling one process by pid. */
export type ForegroundJobTerminal = PanePidReads & Pick<SessionLifecycle, "signalPid">;

/** The group that has the pane terminal, and the pane shell, which is never one of its members to signal: the caller ends the shell. */
type ForegroundGroup = { kind: "group"; pgid: number; shell: number } | { kind: "unknown" };

/** The process table, or null when it could not be read or names one pid twice (then no row can be trusted to be the pane). */
async function processRows(list: NativeProcessLister): Promise<NativeProcessRow[] | null> {
  try {
    const rows = await list();
    return new Set(rows.map((row) => row.pid)).size === rows.length ? rows : null;
  } catch {
    return null;
  }
}

/** The process group that has the pane terminal, read from the pane root row (its tpgid). That may be the shell's own group: a shell
 *  without job control runs its child there (review-258 F3), so the group's other members are what is in the foreground. */
async function foregroundGroupOf(terminal: ForegroundJobTerminal, list: NativeProcessLister, paneId: string): Promise<ForegroundGroup> {
  let pid: number;
  try {
    const read = await terminal.readPanePid(paneId);
    if (read.state !== "pid") return { kind: "unknown" };
    pid = read.pid;
  } catch {
    return { kind: "unknown" };
  }
  const rows = await processRows(list);
  const root = rows?.find((row) => row.pid === pid);
  if (!root?.pgid || !root.tpgid || root.pgid <= 0 || root.tpgid <= 0) return { kind: "unknown" };
  return { kind: "group", pgid: root.tpgid, shell: pid };
}

/** The pids in process group `pgid` other than the pane shell, or null when the table could not be read. */
async function membersOf(list: NativeProcessLister, group: { pgid: number; shell: number }): Promise<number[] | null> {
  const rows = await processRows(list);
  return rows ? rows.filter((row) => row.pgid === group.pgid && row.pid !== group.shell).map((row) => row.pid) : null;
}

/** Poll `emptied` up to the bounded timeout (count-bounded, as waitPaneDead is, so injected no-op sleeps stay fast). */
async function waitFor(emptied: () => Promise<boolean>, timing: PaneCutoverTiming): Promise<boolean> {
  const maxPolls = Math.max(1, Math.ceil(timing.timeoutMs / timing.pollMs));
  for (let i = 0; i < maxPolls; i++) {
    if (await emptied()) return true;
    await timing.sleep(timing.pollMs);
  }
  return emptied();
}

/**
 * workspaces-y6h49: stop the job in the foreground of a pane terminal. Every process of the group that has the terminal gets TERM, then
 * KILL once the bounded wait runs out, and the answer is what the process table shows afterwards. Signalling only the pane root
 * (terminatePaneInPlace) does not reach it: an interactive shell ignores TERM, and its foreground job is a group of its own that the
 * death of the shell reaches only as a hangup, which a program with a SIGHUP handler survives (measured on sparky: y6h49-sigprobe.sh).
 * It leaves the pane shell alone; the caller ends it.
 */
export async function stopForegroundJob(
  terminal: ForegroundJobTerminal,
  list: NativeProcessLister,
  paneId: string,
  timing: PaneCutoverTiming,
): Promise<ForegroundJobStop> {
  const group = await foregroundGroupOf(terminal, list, paneId);
  if (group.kind === "unknown") return "unknown";
  const emptied = async (): Promise<boolean> => (await membersOf(list, group))?.length === 0;
  for (const signal of ["TERM", "KILL"] as const) {
    const members = await membersOf(list, group);
    if (members === null) return "unknown";
    if (members.length === 0) return "stopped";
    for (const member of members) {
      try {
        await terminal.signalPid(member, signal);
      } catch {
        // The table read after the wait decides, never the signal result.
      }
    }
    if (await waitFor(emptied, timing)) return "stopped";
  }
  const left = await membersOf(list, group);
  if (left === null) return "unknown";
  return left.length === 0 ? "stopped" : "still_running";
}
