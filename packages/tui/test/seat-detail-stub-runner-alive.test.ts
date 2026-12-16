// workspaces-knd (replaces workspaces-0tn's seat-detail-hook-fallback pin): a stub seat in an hc terminal keeps the state of
// its last hook while its runner is alive. Its runner stamps a self-dated alive tick every 5 s in its own alive record and the
// daemon believes it for 20 s, so the activity oracle holds the hook's idle past the 15 s hook window, and the seat detail
// shows that arbitrated state as it is, with no runtime-hook fallback (workspaces-2dr's line, still used where the oracle
// has no evidence: pda, Codex). This drives the real `rig tui` through the harness on a private instance; it holds only if
// the tick reaches the daemon end to end (the runner's write, the daemon's reader, the sweep, the served projection).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, startTuiHarness, type TuiHarness } from "./helpers/tui-harness.js";

const FIXTURE = "topo-stub-baton"; // one stub seat, dev.worker, in the harness's private hc core
const START_MS = 60_000;
const WAIT_MS = 30_000;
/** Past the 15 s hook window and the 20 s liveness window (four alive ticks) after the seat first answers idle. */
const HOLD_MS = 25_000;
/** One served read every 2.5 s across the hold: ten reads. */
const SAMPLE_MS = 2_500;
const ROW_MS = (START_MS + 3 * WAIT_MS) * MAX_LOAD_SCALE + HOLD_MS;

interface ServedNode {
  logicalId?: string;
  activityState?: { activity?: string; decidedBy?: string | null } | null;
  agentActivity?: { state?: string } | null;
}

describe.skipIf(!canRunTuiHarness())("a live stub seat keeps its last hook state past the hook window (workspaces-knd)", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 160, rows: 50, topology: FIXTURE });
    stopHarness = () => h.stop();
    await h.waitForScreen(/scn-baton/, WAIT_MS, "the fixture rig in the Explorer");
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);

  /** The fixture seat as the daemon serves it to the TUI. */
  async function servedWorker(): Promise<ServedNode | undefined> {
    const rigs = (await (await fetch(`${h.daemon.baseUrl}/api/rigs`)).json()) as { id: string; name: string }[];
    const rig = rigs.find((r) => r.name === "scn-baton");
    if (!rig) return undefined;
    const nodes = (await (await fetch(`${h.daemon.baseUrl}/api/rigs/${encodeURIComponent(rig.id)}/nodes`)).json()) as ServedNode[];
    return nodes.find((n) => n.logicalId === "dev.worker");
  }

  it("the stub seat on hc, 25 s after its Stop: arbitrated idle from its hook, and the detail shows it without the hook fallback", async () => {
    // The seat first answers idle from its runner's Stop hook.
    const bound = waitBound(WAIT_MS);
    let node: ServedNode | undefined;
    for (;;) {
      node = await servedWorker();
      if (node?.activityState?.activity === "idle-at-prompt") break;
      if (bound.expired()) throw waitTimedOut("the stub seat's first arbitrated idle", bound, JSON.stringify(node ?? null));
      await new Promise((r) => setTimeout(r, 500));
    }
    // Every read across both windows stays idle, decided by the hook rung: the alive tick keeps the hold.
    const seen: string[] = [];
    for (let sample = 0; sample < HOLD_MS / SAMPLE_MS; sample++) {
      await new Promise((r) => setTimeout(r, SAMPLE_MS));
      node = await servedWorker();
      seen.push(`${String(node?.activityState?.activity)}/${String(node?.activityState?.decidedBy)}`);
    }
    expect(seen.length).toBe(HOLD_MS / SAMPLE_MS);
    expect(new Set(seen), JSON.stringify(seen)).toEqual(new Set(["idle-at-prompt/lifecycle-hooks"]));

    // Open the seat detail: the rig, the pod (expand), the seat.
    for (const key of ["down", "down", "enter", "down", "enter", "down", "enter"]) {
      h.keys(key);
      await new Promise((r) => setTimeout(r, 1_000)); // one key per frame: the Explorer redraws between moves
    }
    const screen = await h.waitForScreen(/agent dev\.worker/, WAIT_MS, "the seat detail");
    const line = screen.split("\n").find((l) => /\bactivity:/.test(l)) ?? "";
    expect(line).toMatch(/activity:\s+idle\s*$/); // the oracle's idle-at-prompt in words (workspaces-dcz8)
    expect(line).not.toMatch(/runtime hook/);
  }, ROW_MS);
});
