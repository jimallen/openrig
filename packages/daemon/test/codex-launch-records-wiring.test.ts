// workspaces-hsx5w: without the recorder a Codex launch records nothing, and one running Codex seat then keeps every worktree. No other test would
// notice, so production's two launchers are held to it here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");

describe("production hands both Codex launchers the launch records of its own home", () => {
  it("builds them once, from OPENRIG_HOME", () => {
    expect(startup.match(/new NodeCodexLaunchRecords\([^)]*\)/g)).toEqual(["new NodeCodexLaunchRecords(OPENRIG_HOME)"]);
  });
  it.each(["CodexResumeAdapter(tmuxAdapter, ", "CodexRuntimeAdapter("])("new %s", (name) => {
    expect(startup.split("new " + name).slice(1).map((rest) => rest.startsWith("{ launchRecords: codexLaunchRecords, "))).toEqual([true]);
  });
});
