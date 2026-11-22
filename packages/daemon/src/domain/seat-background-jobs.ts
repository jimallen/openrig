// workspaces-ja6y (CoS, 15:22Z): an idle hook does not mean nothing is running. A Claude Code seat's Stop fires when its turn ends, but the
// seat may still be waiting on a shell it started in the background ("1 shell still running"): four builders read idle while each waited on
// its own heavy-run suite or battery.
//
// What a background job looks like in the process table was MEASURED on this host (2026-11-22, a live Claude Code seat, ps -eo
// pid,ppid,pgid,tpgid,stat,args):
//   - Claude's permanent helpers (an MCP server, the language server and its tsserver children) are in Claude's own process group and share
//     its terminal: pgid == tpgid == the pane's foreground group, stat "Sl+".
//   - A shell the Bash tool starts (`zsh -c source .../shell-snapshots/... && eval ...`) is its own session with no controlling terminal:
//     its own pgid, tpgid -1, stat "Ss"; the real command is that shell's child. Started with run_in_background and left running after the turn
//     ends, that shell is the background job.
// So a job is a DIRECT child of the agent process with no controlling terminal (tpgid <= 0). Only direct children count: a helper's own
// terminal-less descendants are the helper's business, and a job's descendants are the same job.
//
// Measured for Claude Code only. Another runtime's tool processes may be shaped differently (a Pi runner's `pi` child shares the pane's group;
// how its tool commands are spawned was not observed), so a caller says "not observed" for those rather than claiming none.

import { observeClaudePaneRuntime, type NativeProcessRow } from "./native-process-lineage.js";

/**
 * How many background jobs the agent process `agentPid` has, from one snapshot of the process table; null when that cannot be told: the agent
 * is not in the snapshot, or a direct child's terminal group is not reported (so it cannot be classified). Null is never zero.
 */
export function countBackgroundJobs(rows: readonly NativeProcessRow[], agentPid: number): number | null {
  if (!rows.some((row) => row.pid === agentPid)) return null;
  let jobs = 0;
  for (const row of rows) {
    if (row.ppid !== agentPid) continue;
    if (row.tpgid === undefined) return null;
    if (row.tpgid <= 0) jobs += 1;
  }
  return jobs;
}

/**
 * A Claude Code seat's background jobs: the agent process is found from the seat's pane as the daemon finds it everywhere else
 * (observeClaudePaneRuntime: the pane's one foreground Claude, on one chain), then its jobs are counted in the SAME snapshot of the table. Null
 * when the pane has no pid, the table does not show exactly one Claude there, or the jobs cannot be counted.
 */
export async function claudeSeatBackgroundJobs(input: {
  /** The seat's pane target (its canonical session name, as claudeProcessStartedAt passes it). */
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  rows: readonly NativeProcessRow[];
}): Promise<number | null> {
  const observation = await observeClaudePaneRuntime({ target: input.target, tmux: input.tmux, listProcesses: () => [...input.rows] });
  return observation ? countBackgroundJobs(input.rows, observation.process.pid) : null;
}
