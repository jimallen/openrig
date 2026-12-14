import { describe, expect, it } from "vitest";
import { isExitedRunnerPaneComplete } from "../src/domain/terminal/runner-exit-evidence.js";

describe("runner exit pane evidence", () => {
  it("accepts a known diagnosis or a complete runner marker", () => {
    expect(isExitedRunnerPaneComplete("stub", "[stub-runner] EXITED", "[stub-runner] ERROR no seat login\n")).toBe(true);
    expect(isExitedRunnerPaneComplete("pi", "[pi-runner] EXITED", "[pi-runner] EXITED pi exited (code 1)\n")).toBe(true);
  });

  it("keeps waiting for a partial or unrelated line", () => {
    expect(isExitedRunnerPaneComplete("stub", "[stub-runner] EXITED", "booting\n")).toBe(false);
    expect(isExitedRunnerPaneComplete("stub", "[stub-runner] EXITED", "prefix [stub-runner] EXITED\n")).toBe(false);
    expect(isExitedRunnerPaneComplete("pi", "[pi-runner] EXITED", "")).toBe(false);
  });
});
