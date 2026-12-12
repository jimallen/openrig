import { describe, expect, it, vi } from "vitest";
import { captureLaunchOutput, captureLaunchScreen, LAUNCH_ANCHOR_WINDOW, type LaunchOutputSource } from "../src/domain/terminal/launch-output.js";

function source(pane: string, anchor: string | null, screen = pane) {
  return {
    capturePaneContent: vi.fn<LaunchOutputSource["capturePaneContent"]>(() => Promise.resolve(pane)),
    capturePaneScreen: vi.fn(() => Promise.resolve(screen)),
    launchAnchor: vi.fn(() => anchor),
  };
}

describe("launch output from a reused pane", () => {
  it("keeps the plain capture when this process has no launch anchor", async () => {
    const host = source("old failure\nnew composer\n", null);
    expect(await captureLaunchOutput(host, "seat", 40, { joinWrappedLines: true })).toBe("old failure\nnew composer\n");
    expect(host.capturePaneContent).toHaveBeenCalledWith("seat", 40, { joinWrappedLines: true });
    expect(await captureLaunchScreen(host, "seat")).toBe("old failure\nnew composer\n");
  });

  it("takes only this launch after the last matching line, with the requested tail length", async () => {
    const host = source("old failure\n% /bin/sh /tmp/launch-1\nold failure again\n% /bin/sh /tmp/launch-1\nnew line\nnew composer\n", "/tmp/launch-1");
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("new line\nnew composer");
    expect(host.capturePaneContent).toHaveBeenCalledWith("seat", LAUNCH_ANCHOR_WINDOW, { joinWrappedLines: true });
  });

  it("returns empty when the launch line has not appeared, even in a full old pane", async () => {
    const host = source("old failure\n".repeat(LAUNCH_ANCHOR_WINDOW), "/tmp/new-launch");
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("");
    expect(await captureLaunchScreen(host, "seat")).toBe("");
  });

  it("looks up the launch by its session when the capture target is a pane id", async () => {
    const host = source("old failure\n% /bin/sh /tmp/new-launch\nnew composer\n", "/tmp/new-launch");
    expect(await captureLaunchOutput(host, "%12", 40, { launchedAs: "seat" })).toBe("new composer");
    expect(host.launchAnchor).toHaveBeenCalledWith("seat");
    expect(host.capturePaneContent).toHaveBeenCalledWith("%12", LAUNCH_ANCHOR_WINDOW, { joinWrappedLines: true });
  });

  it("limits the anchored output to the visible screen's row count", async () => {
    const host = source("old failure\n% /bin/sh /tmp/new-launch\nfirst\nsecond\nnew composer\n", "/tmp/new-launch", "second\nnew composer\n");
    expect(await captureLaunchScreen(host, "seat")).toBe("second\nnew composer");
  });

  it("preserves unreadable pane as null", async () => {
    const host = source("", "/tmp/new-launch");
    host.capturePaneContent.mockResolvedValueOnce(null);
    expect(await captureLaunchOutput(host, "seat", 40)).toBeNull();
  });
});
