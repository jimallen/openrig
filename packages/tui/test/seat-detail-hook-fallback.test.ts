// workspaces-0tn: the seat detail's activity line falls back to the runtime hook's state when the arbitrated activity is unknown
// (workspaces-2dr). It is still needed: measured on a private instance, a stub seat in an hc terminal arbitrates `unknown` once its
// hook's 15 s authority (HOOK_AUTHORITY_WINDOW_MS) passes, because hc has no sampling and the stub has no self-report, while its hook
// still says idle. This pin drives the real `rig tui` through the harness so the fallback is not removed while that gap is open. When
// the daemon closes the gap (a stub/pda self-report or bounded hook authority, an hc activity clock), the precondition row fails and
// says so: then re-measure whether the fallback is redundant (workspaces-0tn).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, startTuiHarness, type TuiHarness } from "./helpers/tui-harness.js";

const FIXTURE = "topo-stub-baton"; // one stub seat, dev.worker, in the harness's private hc core
const START_MS = 60_000;
const WAIT_MS = 30_000;
const ROW_MS = (START_MS + 3 * WAIT_MS) * MAX_LOAD_SCALE;

interface ServedNode {
  logicalId?: string;
  activityState?: { activity?: string } | null;
  agentActivity?: { state?: string } | null;
}

describe.skipIf(!canRunTuiHarness())("the seat detail names the runtime hook's state when the arbitrated activity is unknown (workspaces-0tn)", () => {
  let h: TuiHarness;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 160, rows: 50, topology: FIXTURE });
    await h.waitForScreen(/scn-baton/, WAIT_MS, "the fixture rig in the Explorer");
  }, ROW_MS);
  afterAll(async () => { await h?.stop(); }, ROW_MS);

  /** The fixture seat as the daemon serves it to the TUI. */
  async function servedWorker(): Promise<ServedNode | undefined> {
    const rigs = (await (await fetch(`${h.daemon.baseUrl}/api/rigs`)).json()) as { id: string; name: string }[];
    const rig = rigs.find((r) => r.name === "scn-baton");
    if (!rig) return undefined;
    const nodes = (await (await fetch(`${h.daemon.baseUrl}/api/rigs/${encodeURIComponent(rig.id)}/nodes`)).json()) as ServedNode[];
    return nodes.find((n) => n.logicalId === "dev.worker");
  }

  it("a stub seat on hc, its hook past 15 s: arbitrated unknown, hook idle, and the detail's activity line says idle from the hook", async () => {
    // Precondition (the gap this fallback covers): wait, bounded, for the arbitrated answer to fall to unknown with the hook still idle.
    const bound = waitBound(WAIT_MS);
    let node: ServedNode | undefined;
    for (;;) {
      node = await servedWorker();
      if (node?.activityState?.activity === "unknown") break;
      if (bound.expired()) {
        throw waitTimedOut("the daemon no longer arbitrates the stub seat unknown past its hook window: re-measure whether the"
          + " fallback is redundant (workspaces-0tn)", bound, JSON.stringify(node ?? null));
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(node?.agentActivity?.state, "positive control: the runtime hook still says idle").toBe("idle");

    // Open the seat detail: the rig, the pod (expand), the seat.
    for (const key of ["down", "down", "enter", "down", "enter", "down", "enter"]) {
      h.keys(key);
      await new Promise((r) => setTimeout(r, 1_000)); // one key per frame: the Explorer redraws between moves
    }
    const screen = await h.waitForScreen(/agent dev\.worker/, WAIT_MS, "the seat detail");
    const line = screen.split("\n").find((l) => /\bactivity:/.test(l)) ?? "";
    expect(line).toMatch(/activity:\s+idle \(runtime hook; the activity oracle has no evidence\)/);
  }, ROW_MS);
});
