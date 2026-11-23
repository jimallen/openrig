// workspaces-cid9: hold the pda runner's sidecar writer still while a test forges the file and the daemon reads it.
//
// The runner writes its sidecar with `nodeRunnerFs.writeAtomic`: a temp file `<sidecar>.tmp` in the same directory, then a rename
// (adapters/pda-runner.ts), inside a `try { } catch { /* best-effort */ }`. A tick or an event that lands between a test's forgery and the
// daemon's read erases the forgery, and load is what widens that window. Waiting for "just after a tick" only shortens the odds. This makes
// the order the test's own: while the hold is on, `<sidecar>.tmp` is a DIRECTORY, so the runner's temp-file write fails (EISDIR) into its own
// best-effort catch and the file the test wrote is the file the daemon reads. Nothing is paused or killed (a paused runner makes the daemon
// refuse for another reason), no product code is touched, and no timing is involved. `release()` removes the directory; the runner's next
// write lands as before.
import { mkdirSync, rmdirSync } from "node:fs";
import { waitBound, waitTimedOut } from "./wait-timeout.js";

export interface SidecarHold { readonly tmpPath: string; release(): void }

/** Takes the hold. If the runner is mid-write (its temp FILE exists) it waits, bounded, until that write has renamed it away: a hold is never
 *  taken over a write in flight, so no write is half done when the forgery goes in. */
export async function holdSidecarWrites(sidecarPath: string, baseMs = 4_000): Promise<SidecarHold> {
  const tmpPath = `${sidecarPath}.tmp`;
  const bound = waitBound(baseMs);
  for (;;) {
    try {
      mkdirSync(tmpPath);
      return { tmpPath, release: () => { try { rmdirSync(tmpPath); } catch { /* already released */ } } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (bound.expired()) throw waitTimedOut(`timed out after ${baseMs} ms waiting for: the runner's in-flight sidecar write to finish (${tmpPath} still exists)`, bound);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
}
