/**
 * workspaces-o9o.163: the owner-death guard of a test's private hc core (test/hc-private-core.ts and
 * test/helpers/hc-private-core.ts). Those helpers stopped their core only through stop(), in an afterAll; a worker that died
 * first (SIGKILL, a stopped run, a timeout) left the core and its terminal programs running with nothing to reap them. The
 * guard is the one hc-scratch uses (o9o.90): `reapWhenOwnerDies`, armed before the core starts and disarmed only after the
 * core is seen stopped. workspaces-wzl: every test that starts a core of its own arms one too (hc-input.real left a core, its hold
 * and its terminal programs behind a stopped run); private-core-guard-census.test.ts keeps it so.
 *
 * Selection: the core's own runtime dir, `XDG_RUNTIME_DIR=<root>/r`, as an exact environment entry. The root is a fresh
 * mkdtemp, so no other process carries it, while the core, its holders and every terminal program inherit it. HC_SESSION is
 * not used: both helpers name the session after the worker's pid, so two cores of one worker share it.
 *
 * workspaces-1lk: when its owner dies, the watchdog first stops the core through its own control channel, `hc server stop` with
 * only this core's XDG_RUNTIME_DIR and HC_SESSION (hc resolved on the core's own PATH), and then sweeps. A core with many terminals
 * (a delivery-review core: 113 processes) carries more processes than the sweep's cap, and a sweep over the cap signals none: the
 * core outlived its watchdog. Without an HC_SESSION, or with no hc on the core's PATH, it arms the sweep alone, as before. While the
 * owner lives it sends no hc command, so a stand-in hc that logs its calls (hc-private-core-start-budget.test.ts) sees only the
 * helper's own. Where the environment cannot be swept (neither /proc nor `ps -E`), it arms nothing.
 */
import { spawnSync } from "node:child_process";
import { isAbsolute, relative } from "node:path";
import { canSweepEnviron, pidsWithEnv, reapWhenOwnerDies } from "./orphan-reaper.js";

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export class PrivateCoreGuard {
  private readonly entry: string;
  private readonly hcCore: { hc: string; runtimeDir: string; session: string } | null;
  private reaper: { disarm: () => void } | null = null;

  /** `root` is the core's own fresh temp root: the runtime dir must be inside it, or the entry could name processes that are not this core's. */
  constructor(env: NodeJS.ProcessEnv, root: string, private readonly label: string) {
    const runtime = env.XDG_RUNTIME_DIR;
    if (!runtime) throw new Error("private core guard: the core's env has no XDG_RUNTIME_DIR to select it by");
    const rel = relative(root, runtime);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`private core guard: XDG_RUNTIME_DIR ${runtime} is not inside the core's own root ${root}, so it cannot select only this core's processes`);
    }
    this.entry = `XDG_RUNTIME_DIR=${runtime}`;
    const session = env.HC_SESSION;
    const hc = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8", env: { PATH: env.PATH ?? "" } }).stdout?.trim() ?? "";
    this.hcCore = session && /^[A-Za-z0-9._-]+$/.test(session) && isAbsolute(hc) ? { hc, runtimeDir: runtime, session } : null;
  }

  /**
   * Arms the watchdog once, before the core starts; later calls keep the one already armed. Arm it before this process's own env
   * carries any core's XDG_RUNTIME_DIR (a test that copies the core's env into process.env): the watchdog inherits process.env,
   * and one that held a core's runtime dir would be selected, and killed, by that core's guard (workspaces-djh).
   */
  arm(): void {
    if (this.reaper || !canSweepEnviron()) return;
    this.reaper = reapWhenOwnerDies({ environ: [this.entry], hcCores: this.hcCore ? [this.hcCore] : [], label: this.label });
  }

  /** After `hc server stop`: disarms once no process carries the core's entry (within `withinMs`). Otherwise it stays armed. */
  releaseWhenStopped(withinMs = 8_000): boolean {
    if (!this.reaper) return true;
    const until = Date.now() + withinMs;
    while (pidsWithEnv(this.entry).length > 0) {
      if (Date.now() > until) return false;
      sleepSync(50);
    }
    this.reaper.disarm();
    this.reaper = null;
    return true;
  }
}
