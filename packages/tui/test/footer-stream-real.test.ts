// workspaces-fut, through the real `rig tui` (startTuiHarness, a private instance): the ≋ rig-stream footer is reachable. The
// TUI opens on a view whose page reads no stream; the live loop's own tail read gives the footer, so it first says the stream
// has no items yet; an item emitted to the private daemon then shows; F hides the footer and says "footer off".
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { readOrCreateTerminalToken } from "../../daemon/src/adapters/terminal-token-file.js";
import { canRunTuiHarness, startTuiHarness, type TuiHarness } from "./helpers/tui-harness.js";

const START_MS = 60_000;
const WAIT_MS = 45_000; // past one quiet refresh window (30 s), whatever wakes the re-read
const ROW_MS = (START_MS + 4 * WAIT_MS) * MAX_LOAD_SCALE;
const BODY = "fut footer row: suite green";

describe.skipIf(!canRunTuiHarness())("the ≋ footer is reachable in the real TUI (workspaces-fut)", () => {
  let h: TuiHarness;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 40 });
  }, ROW_MS);
  afterAll(async () => { await h?.stop(); }, ROW_MS);

  it("an empty stream says so, an emitted item shows, and F hides it with a notice", async () => {
    await h.waitForScreen(/^≋ rig stream: no items yet/m, WAIT_MS, "the empty footer");

    const post = await fetch(`${h.daemon.baseUrl}/api/stream/emit`, {
      method: "POST",
      // workspaces-lxf5: the private daemon made its terminal token in its OPENRIG_HOME at start, and a loopback write presents it.
      headers: { "content-type": "application/json", authorization: `Bearer ${readOrCreateTerminalToken(h.daemon.readEnv.OPENRIG_HOME!)}` },
      body: JSON.stringify({ sourceSession: "dev-qa@fut", body: BODY }),
    });
    expect(post.status, await post.clone().text()).toBe(201);
    await h.waitForScreen(new RegExp(`^≋ .* dev-qa@fut: ${BODY}`, "m"), WAIT_MS, "the emitted item in the footer");

    // hc key names are case-blind: "F" types a lowercase f into the command line (measured); shift+f is the capital F.
    h.keys("shift+f");
    const off = await h.waitForScreen(/▸ footer off/, WAIT_MS, "the footer-off notice");
    expect(off).not.toMatch(/^≋ /m);

    h.keys("shift+f");
    const on = await h.waitForScreen(/▸ footer on/, WAIT_MS, "the footer-on notice");
    expect(on).toMatch(new RegExp(`^≋ .* dev-qa@fut: ${BODY}`, "m"));
  }, ROW_MS);
});
