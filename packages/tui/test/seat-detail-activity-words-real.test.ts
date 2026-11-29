// workspaces-dcz8, through the real `rig tui` (startTuiHarness, privateDaemonHeaders, a private instance): a seat the activity oracle arbitrates
// idle reads "activity: idle" in its detail, not "unknown". The fixture's stub seat is idle on its runner's Stop hook; this
// row posts the seat a fresh Stop of its own once the detail is open (the hook route, with the private daemon's hook token and
// the seat's generation), so the oracle answers idle-at-prompt from lifecycle-hooks while the line is read, whatever the hook
// window does around it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readActivityEndpointFallback } from "../../daemon/src/adapters/activity-endpoint-file.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, startTuiHarness, privateDaemonHeaders, type TuiHarness } from "./helpers/tui-harness.js";

const FIXTURE = "topo-stub-baton"; // one stub seat, dev.worker, in the harness's private hc core
const START_MS = 60_000;
const WAIT_MS = 30_000;
const ROW_MS = (START_MS + 3 * WAIT_MS) * MAX_LOAD_SCALE;

interface ServedNode {
  nodeId?: string;
  logicalId?: string;
  canonicalSessionName?: string;
  activityState?: { activity?: string; decidedBy?: string | null } | null;
  agentActivity?: { generation?: string | null } | null;
}

describe.skipIf(!canRunTuiHarness())("the seat detail reads an idle seat as idle (workspaces-dcz8)", () => {
  let h: TuiHarness;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 160, rows: 50, topology: FIXTURE });
    await h.waitForScreen(/scn-baton/, WAIT_MS, "the fixture rig in the Explorer");
  }, ROW_MS);
  afterAll(async () => { await h?.stop(); }, ROW_MS);

  async function servedWorker(): Promise<ServedNode | undefined> {
    const rigs = (await (await fetch(`${h.daemon.baseUrl}/api/rigs`, { headers: privateDaemonHeaders(h) })).json()) as { id: string; name: string }[];
    const rig = rigs.find((r) => r.name === "scn-baton");
    if (!rig) return undefined;
    const nodes = (await (await fetch(`${h.daemon.baseUrl}/api/rigs/${encodeURIComponent(rig.id)}/nodes`, { headers: privateDaemonHeaders(h) })).json()) as ServedNode[];
    return nodes.find((n) => n.logicalId === "dev.worker");
  }

  it("with the oracle answering idle-at-prompt from the seat's hook, the detail reads 'activity: idle'", async () => {
    // The seat as served, once its runner's hook has given it a generation.
    const bound = waitBound(WAIT_MS);
    let node: ServedNode | undefined;
    for (;;) {
      node = await servedWorker();
      if (node?.nodeId && node.canonicalSessionName && node.agentActivity?.generation) break;
      if (bound.expired()) throw waitTimedOut("the stub seat served with its hook generation", bound, JSON.stringify(node ?? null));
      await new Promise((r) => setTimeout(r, 500));
    }
    const home = h.daemon.readEnv.OPENRIG_HOME;
    const { token } = readActivityEndpointFallback(home ?? "");
    expect(token, `the private daemon's hook token under ${home}`).toBeTruthy();

    for (const key of ["down", "down", "enter", "down", "enter", "down", "enter"]) {
      h.keys(key);
      await new Promise((r) => setTimeout(r, 1_000)); // one key per frame: the Explorer redraws between moves
    }
    await h.waitForScreen(/agent dev\.worker/, WAIT_MS, "the seat detail");

    // A fresh Stop from the seat: the oracle answers idle-at-prompt from lifecycle-hooks for the next 15 s.
    const post = await fetch(`${h.daemon.baseUrl}/api/activity/hooks`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ runtime: "stub", sessionName: node.canonicalSessionName, nodeId: node.nodeId,
        generation: node.agentActivity.generation, hookEvent: "Stop", subtype: null, occurredAt: new Date().toISOString() }),
    });
    expect(post.status, await post.clone().text()).toBeLessThan(300);
    const served = await servedWorker();
    expect(`${served?.activityState?.activity}/${served?.activityState?.decidedBy}`).toBe("idle-at-prompt/lifecycle-hooks");

    // The TUI re-reads on the hook's change signal; the line is read until it says idle, and a timeout reports what it said.
    const lineBound = waitBound(10_000);
    let line: string;
    for (;;) {
      line = (h.screen().split("\n").find((l) => /\bactivity:/.test(l)) ?? "(no activity line)").trim();
      if (/activity:\s+idle$/.test(line)) break;
      if (lineBound.expired()) throw waitTimedOut("the detail's activity line reading idle", lineBound, line);
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(line).not.toMatch(/unknown|runtime hook/);
  }, ROW_MS);
});
