/**
 * workspaces-90r: the process table from `ps`, read whole or not at all.
 *
 * `spawnSync`'s default maxBuffer is 1 MiB. Past it, Node kills `ps` and returns the output read so far with `error: ENOBUFS`,
 * and a caller that reads only `.stdout` never sees the cut. Under a full suite the table is larger than that: every orphan-reaper
 * watchdog carries its whole shell program as an argument (about 6 KB each), and other seats' suites share the host. `ps` lists
 * by pid, so the processes lost are the newest, the highest pids at the end: a watchdog armed a moment earlier read as 0
 * ("expected +0 to be 1", private-core-owner-death and hc-scratch), and an assertion that a secret is NOT in any argument list
 * passed on the half of the table it never saw.
 */
import { spawnSync } from "node:child_process";

/** Far above any real table (1.9 MiB measured with 250 extra 7 KB argument lists); a read that would need more fails. */
export const PROCESS_TABLE_MAX_BYTES: number = 256 * 1024 * 1024;

/** `ps <args>`'s whole output; throws when ps did not run to a clean exit (a cut, a signal, a failure), never returns part of it. */
export function processTable(args: readonly string[], command = "ps"): string {
  const r = spawnSync(command, args, { encoding: "utf8", maxBuffer: PROCESS_TABLE_MAX_BYTES });
  // status is a number only when ps ran and exited: a spawn that failed (ENOENT), or a child killed by a signal, by the buffer
  // limit (ENOBUFS) or by a timeout, leaves it null. So this one test covers every way the table can be partial.
  if (r.status !== 0) {
    const why = r.error ? `${(r.error as NodeJS.ErrnoException).code ?? ""} ${r.error.message}` : r.signal ? `signal ${r.signal}` : `exit ${r.status === null ? "null" : String(r.status)}`;
    throw new Error(`${command} ${args.join(" ")} did not complete (${why.trim()}); a partial process table is never read`);
  }
  return r.stdout;
}
