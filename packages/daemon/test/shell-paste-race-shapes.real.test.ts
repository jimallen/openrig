// @gate-subprocess-targets: none
// OF-200 shell-paste-race split: codex and managed launch shapes on a private hc core.
import { describe } from "vitest";
import { HC } from "./hc-private-core.js";
import { createShellPasteRaceHarness } from "./helpers/shell-paste-race-harness.js";

describe.skipIf(!HC)("a message in flight when the agent dies (OF-200), codex and managed shapes, on a private hc core", () => {
  const h = createShellPasteRaceHarness("sp2");

  h.registerShapeSuite(["codex", "managed"]);
});
