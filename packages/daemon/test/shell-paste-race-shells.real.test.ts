// @gate-subprocess-targets: none
// OF-200 shell-paste-race split: classic launch shape, pane shell matrix, and repaint hold on a private hc core.
import { describe, expect, it } from "vitest";
import { HC } from "./hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { createShellPasteRaceHarness, SHELLS } from "./helpers/shell-paste-race-harness.js";
import { must } from "./helpers/must.js";

describe.skipIf(!HC)("a message in flight when the agent dies (OF-200), classic shape, shells and repaint, on a private hc core", () => {
  const h = createShellPasteRaceHarness("sp3");
  const { sweep } = h;

  h.registerShapeSuite(["classic"]);

  // Both shells the finding measured (zsh and bash 3.2 on this Mac) run a pasted line when asked; the fix must not depend on which.
  describe.each(SHELLS)("pane shell %s", (shell) => {
    it("the runner shape: no offset in the hold runs the message", async () => {
      const hits = await sweep([0, 100, 200, 300], "runner", shell);
      expect(hits, "kill offsets (ms) at which the login shell ran the message").toEqual([]);
    }, 120_000 * MAX_LOAD_SCALE);
  });

  // A real agent repaints, and then the core's hold is seconds, not 0.45 s (finding 1b: about 4.9 s on a stub that repaints 20 times a second).
  it("an agent that keeps repainting, so the core's hold is seconds: killed at 0.5 s and 2 s into it, no shell runs the message", async () => {
    const hits = await sweep([500, 2_000], "runner", must(SHELLS[0]), true);
    expect(hits, "kill offsets (ms) at which the login shell ran the message").toEqual([]);
  }, 120_000 * MAX_LOAD_SCALE);
});
