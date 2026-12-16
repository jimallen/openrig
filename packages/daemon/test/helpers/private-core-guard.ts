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
 * only this core's XDG_RUNTIME_DIR and HC_SESSION, run by the hc binary the fixture was given (never one found on PATH), and then
 * sweeps. A core with many terminals (a delivery-review core: 113 processes) carries more processes than the sweep's cap, and a
 * sweep over the cap signals none: the core outlived its watchdog. arm() refuses (throws) unless the target is provably this test's
 * own private core (assertPrivateHcTarget, private-hc-target.ts): an unset or empty HC_SESSION, `default` or a live session, no
 * binary, or a runtime dir that does not resolve inside a temp root this process made (mkPrivateHcRoot) arms nothing and fails the
 * test. While the owner lives it sends no hc command, so a stand-in hc that logs its calls (hc-private-core-start-budget-census.test.ts)
 * sees only the helper's own. Where the environment cannot be swept (neither /proc nor `ps -E`), it arms nothing.
 */
import { isAbsolute, relative } from "node:path";
import { canSweepEnviron, pidsWithEnv, reapWhenOwnerDies } from "./orphan-reaper.js";
import type { HcCoreTarget } from "./private-hc-target.js";

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export class PrivateCoreGuard {
  private readonly label: string;
  private readonly entry: string;
  private readonly hcCore: HcCoreTarget;
  private reaper: { disarm: () => void } | null = null;

  /**
   * `root` is the core's own fresh temp root (made with mkPrivateHcRoot): the runtime dir must be inside it, or the entry could name
   * processes that are not this core's. `hc` is the binary the fixture runs the core with; the watchdog runs that one and no other.
   */
  constructor(env: NodeJS.ProcessEnv, root: string, label: string, hc: string) {
    this.label = label;
    const runtime = env["XDG_RUNTIME_DIR"];
    if (!runtime) throw new Error("private core guard: the core's env has no XDG_RUNTIME_DIR to select it by");
    const rel = relative(root, runtime);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`private core guard: XDG_RUNTIME_DIR ${runtime} is not inside the core's own root ${root}, so it cannot select only this core's processes`);
    }
    this.entry = `XDG_RUNTIME_DIR=${runtime}`;
    // Checked when armed, not here: a suite that skips (no hc on this host) still builds its guard while vitest collects it.
    this.hcCore = { hc, runtimeDir: runtime, session: env["HC_SESSION"] ?? "" };
  }

  /**
   * Arms the watchdog once, before the core starts; later calls keep the one already armed. Arm it before this process's own env
   * carries any core's XDG_RUNTIME_DIR (a test that copies the core's env into process.env): the watchdog inherits process.env,
   * and one that held a core's runtime dir would be selected, and killed, by that core's guard (workspaces-djh).
   */
  arm(): void {
    if (this.reaper || !canSweepEnviron()) return;
    this.reaper = reapWhenOwnerDies({ environ: [this.entry], hcCores: [this.hcCore], label: this.label });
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
