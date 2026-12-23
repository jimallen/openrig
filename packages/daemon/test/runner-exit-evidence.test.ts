import { describe, expect, it, vi } from "vitest";
import { isExitedRunnerPaneComplete } from "../src/domain/terminal/runner-exit-evidence.js";
import { waitForExitedRunnerTerminalEnd } from "../src/adapters/runner-exit-pane.js";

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

describe("waitForExitedRunnerTerminalEnd (workspaces-pe4d4)", () => {
  it("returns true immediately without sleeping when hc already reports absent", async () => {
    const probeSession = vi.fn(() => Promise.resolve({ state: "absent" }));
    const sleep = vi.fn(() => Promise.resolve());
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc", probeSession }, "dev@rig", sleep, 5, 250)).resolves.toBe(true);
    expect(probeSession).toHaveBeenCalledTimes(1);
    expect(probeSession).toHaveBeenCalledWith("dev@rig");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("polls hc until absent and sleeps pollMs between present polls", async () => {
    let calls = 0;
    const probeSession = vi.fn(() => Promise.resolve({ state: ++calls < 3 ? "present" : "absent" }));
    const sleep = vi.fn(() => Promise.resolve());
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc", probeSession }, "dev@rig", sleep, 5, 250)).resolves.toBe(true);
    expect(probeSession).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 250);
    expect(sleep).toHaveBeenNthCalledWith(2, 250);
  });

  it("returns false after the bounded attempt count when hc stays present", async () => {
    const probeSession = vi.fn(() => Promise.resolve({ state: "present" }));
    const sleep = vi.fn(() => Promise.resolve());
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc", probeSession }, "dev@rig", sleep, 4, 250)).resolves.toBe(false);
    expect(probeSession).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["transport_unavailable", () => Promise.resolve({ state: "transport_unavailable" })],
    ["unexpected state", () => Promise.resolve({ state: "spawn_pending" })],
    ["rejected probe", () => Promise.reject(new Error("socket closed"))],
  ])("stops immediately and returns false on %s", async (_label, impl) => {
    const probeSession = vi.fn(impl);
    const sleep = vi.fn(() => Promise.resolve());
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc", probeSession }, "dev@rig", sleep, 5, 250)).resolves.toBe(false);
    expect(probeSession).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("is a no-op on non-hc hosts, missing probeSession, blank session names, and zero attempts", async () => {
    const probeSession = vi.fn(() => Promise.resolve({ state: "present" }));
    const sleep = vi.fn(() => Promise.resolve());
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "tmux", probeSession }, "dev@rig", sleep, 5, 250)).resolves.toBe(false);
    await expect(waitForExitedRunnerTerminalEnd({ probeSession }, "dev@rig", sleep, 5, 250)).resolves.toBe(false);
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc" }, "dev@rig", sleep, 5, 250)).resolves.toBe(false);
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc", probeSession }, "   ", sleep, 5, 250)).resolves.toBe(false);
    await expect(waitForExitedRunnerTerminalEnd({ hostKind: "hc", probeSession }, "dev@rig", sleep, 0, 250)).resolves.toBe(false);
    expect(probeSession).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });
});
