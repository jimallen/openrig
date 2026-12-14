/**
 * workspaces-2l5 / workspaces-bwl: the after-row cleanup of fixture directories that each carry an owner-death guard
 * (fixture-dir-guard.ts). Moved out of runtime-probe-bound.test.ts unchanged, so the end-to-end row (failed-fixture-stop.test.ts)
 * drives the very code that file's afterEach runs. `stop` is the caller's own proven-identity stop (runtime-probe-bound's
 * stopFixtureProcesses); `keep` defaults to temp-roots' keepTemp.
 */
import type { FixtureDirGuard } from "./fixture-dir-guard.js";
import { keepTemp } from "./temp-roots.js";

/** workspaces-n4p: stops every directory's processes; one directory's failure no longer leaves the rest running. Throws after, naming each. */
export function stopEveryFixture(dirs: string[], stop: (dir: string) => unknown): void {
  const failures: unknown[] = [];
  for (const dir of dirs) { try { stop(dir); } catch (error) { failures.push(error); } }
  if (failures.length > 0) throw new AggregateError(failures, `the after-row cleanup failed for ${String(failures.length)} of ${String(dirs.length)} fixture directories`);
}
/**
 * workspaces-2l5: stops every directory's processes and then disarms the guard of each directory whose stop SUCCEEDED (verify-sec2 F2).
 * A directory whose stop threw (a failed ps listing) may still have processes, so its guard stays armed: when the worker exits it
 * sweeps them, the fallback that directory still needs. The failures are thrown after, as stopEveryFixture does.
 */
export function stopAndRelease(dirs: string[], guards: Map<string, FixtureDirGuard>, stop: (dir: string) => unknown,
  keep: (dir: string) => boolean = keepTemp): void {
  const failed: Set<string> = new Set();
  try {
    stopEveryFixture(dirs, (dir) => { try { return stop(dir); } catch (error) { failed.add(dir); throw error; } });
  } catch (error) {
    // verify-sec2 F3: the armed guard proves a recorded-only process by the directory's ids file, so a failed directory is not
    // removed at afterAll (temp-roots would delete it, and with it the only proof); the error names each one kept.
    const kept = [...failed].filter((dir) => keep(dir));
    if (error instanceof AggregateError && kept.length > 0) {
      throw new AggregateError(error.errors, `${error.message}; kept on disk for their armed owner-death guards: ${kept.join(", ")}`, { cause: error });
    }
    throw error;
  } finally {
    for (const dir of dirs) {
      if (failed.has(dir)) continue;
      guards.get(dir)?.disarm();
      guards.delete(dir);
    }
  }
}
