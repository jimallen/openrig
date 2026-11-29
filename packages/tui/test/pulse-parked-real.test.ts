// workspaces-egy6.7 (HEX-003 F009) live row, through the real `rig tui` (startTuiHarness, privateDaemonHeaders, a private instance): PULSE's PARKED section follows the
// daemon's own parked diagnosis. The row reads the diagnosis from the same private daemon the TUI reads and pins the SHAPE the TUI's reader
// assumes (a verdict per seat: true, false or "indeterminate", plus the open-obligation count), so a daemon whose shape differs fails here and
// not silently in the field. It then opens the pulse view and checks the section against the verdicts: no seat the daemon calls parked means no
// PARKED WITH BATON section; a seat it does call parked means the section is not omitted for a missing raw pane signal.
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, RIG_UP_MS, startTuiHarness, privateDaemonHeaders, STOP_MS, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (RIG_UP_MS + 30_000 + 2 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

interface ParkedRead { ok?: boolean; rig?: { seats?: Array<{ sessionName?: unknown; parked?: unknown; obligations?: { openCount?: unknown; unhealthyHeldCount?: unknown } }> } }

describe.skipIf(!canRunTuiHarness())("PULSE's PARKED section follows the daemon's parked diagnosis, in a real terminal (workspaces-egy6.7)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);

  it("120x40: the served verdicts have the shape the reader assumes, and the pulse view agrees with them", async () => {
    const h = await startTuiHarness({
      cols: 120, rows: 40, topology: "topo-tui-blocked",
      stubScripts: { "dev.refused": "launch-exit", "dev.held": "launch-hold", "dev.fine": "launch-exit" },
    });
    started.push(h);
    const body = (await (await fetch(`${h.daemon.baseUrl}/api/activity/parked?rig=tui-blocked`, { headers: privateDaemonHeaders(h) })).json()) as ParkedRead;
    const seats = body.rig?.seats ?? [];
    expect(seats.length, `positive control: the daemon diagnoses the fixture rig's seats\n${JSON.stringify(body)}`).toBeGreaterThan(0);
    for (const seat of seats) {
      expect(typeof seat.sessionName, "each verdict names its seat").toBe("string");
      expect([true, false, "indeterminate"], `a verdict is true, false or indeterminate: ${JSON.stringify(seat)}`).toContain(seat.parked);
      expect(typeof seat.obligations?.openCount, "each verdict carries the open-obligation count").toBe("number");
      expect(typeof seat.obligations?.unhealthyHeldCount, "each verdict carries the unhealthy-held count (a seat is parked on held rows too)").toBe("number");
    }
    const parkedCount = seats.filter((s) => s.parked === true).length;

    await h.waitForScreen(/▦ tu\S* \(/, SCREEN_MS, "the rig in the Explorer");
    command(h, "tab pulse");
    const pulse = await h.waitForScreen(/NOW/, SCREEN_MS, "the pulse view");
    if (parkedCount === 0) expect(pulse, "no seat is parked by the daemon's word, so the section is omitted").not.toContain("PARKED WITH BATON");
    else expect(pulse, `the daemon calls ${parkedCount} seat(s) parked\n${pulse}`).toContain("PARKED WITH BATON");
  }, ROW_MS);
});
