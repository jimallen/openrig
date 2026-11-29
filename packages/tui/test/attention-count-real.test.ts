// workspaces-egy6.6 (HEX-003 F008) live row, through the real `rig tui` (startTuiHarness, privateDaemonHeaders, a private instance): the host view's "N need attention"
// is the daemon's own count (`attentionCount` on /api/ps, from its seatNeedsAttention predicate), read from the same private daemon the TUI reads,
// never a number the TUI rebuilt from its status words. The rig is the blocked fixture of q6h1: its seats' launches are scripted to exit or hold, so
// the daemon has something to count; the row asserts that number is above zero first, so equal zeros cannot pass it.
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, RIG_UP_MS, startTuiHarness, privateDaemonHeaders, STOP_MS, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (RIG_UP_MS + 30_000 + 3 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

describe.skipIf(!canRunTuiHarness())("the host view's attention count is the daemon's, in a real terminal (workspaces-egy6.6)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);

  it("120x40: the summary line says the number /api/ps serves for the rig", async () => {
    const h = await startTuiHarness({
      cols: 120, rows: 40, topology: "topo-tui-blocked",
      stubScripts: { "dev.refused": "launch-exit", "dev.held": "launch-hold", "dev.fine": "launch-exit" },
    });
    started.push(h);
    const ps = (await (await fetch(`${h.daemon.baseUrl}/api/ps`, { headers: privateDaemonHeaders(h) })).json()) as Array<{ rigId: string; name: string; attentionCount?: number }>;
    const rig = ps.find((r) => r.name === "tui-blocked");
    expect(rig, `the daemon lists the fixture rig\n${JSON.stringify(ps)}`).toBeDefined();
    const daemonCount = rig!.attentionCount;
    expect(typeof daemonCount, "the daemon serves a count for the rig").toBe("number");
    expect(daemonCount, "positive control: the daemon counts seats here, so the row cannot pass on equal zeros").toBeGreaterThan(0);

    const home = await h.waitForScreen(/▦ tu\S* \(/, SCREEN_MS, "the rig in the Explorer");
    const host = /⊕ (host-[0-9a-f]+)/.exec(home)?.[1];
    expect(host, "the private host's name in the Explorer").toBeDefined();
    command(h, `host ${host}`);
    const table = await h.waitForScreen(/✕ refused\b/, SCREEN_MS, "the host view's seat table");
    const word = daemonCount === 1 ? "needs attention" : "need attention";
    expect(table, `the host summary says the daemon's ${daemonCount}\n${table}`).toContain(`${daemonCount} ${word}`);
    expect(table, "an unread count would say so, and this one was read").not.toContain("attention unread");
  }, ROW_MS);

  it("120x40: a filter that hides seats says the count is for all rigs, still the daemon's number (verify-screen F1)", async () => {
    const h = await startTuiHarness({
      cols: 120, rows: 40, topology: "topo-tui-blocked",
      stubScripts: { "dev.refused": "launch-exit", "dev.held": "launch-hold", "dev.fine": "launch-exit" },
    });
    started.push(h);
    const ps = (await (await fetch(`${h.daemon.baseUrl}/api/ps`, { headers: privateDaemonHeaders(h) })).json()) as Array<{ name: string; attentionCount?: number }>;
    const daemonCount = ps.find((r) => r.name === "tui-blocked")?.attentionCount;
    expect(daemonCount, "positive control: the daemon counts seats here").toBeGreaterThan(0);

    const home = await h.waitForScreen(/▦ tu\S* \(/, SCREEN_MS, "the rig in the Explorer");
    const host = /⊕ (host-[0-9a-f]+)/.exec(home)?.[1];
    expect(host, "the private host's name in the Explorer").toBeDefined();
    command(h, `host ${host}`);
    const whole = await h.waitForScreen(/✕ refused\b/, SCREEN_MS, "the host view's seat table");
    expect(whole, "control: unfiltered, the count is unlabelled").not.toContain("all rigs:");
    command(h, "/refused");
    const word = daemonCount === 1 ? "needs attention" : "need attention";
    const filtered = await h.waitForScreen(/all rigs: \d+ needs? attention/, SCREEN_MS, "the filtered host summary");
    expect(filtered, `the filtered summary says the daemon's ${daemonCount}, labelled\n${filtered}`).toContain(`all rigs: ${daemonCount} ${word}`);
  }, ROW_MS);
});
