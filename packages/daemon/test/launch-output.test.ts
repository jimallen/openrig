import { describe, expect, it, vi } from "vitest";
import { captureLaunchOutput, captureLaunchScreen, launchOutputObserved, LAUNCH_ANCHOR_WINDOW, type LaunchOutputSource } from "../src/domain/terminal/launch-output.js";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";
import { CLAUDE_BYPASS_CONSENT } from "./fixtures/claude-bypass-consent.js";

function source(pane: string, anchor: string | null, screen = pane) {
  return {
    capturePaneContent: vi.fn<LaunchOutputSource["capturePaneContent"]>(() => Promise.resolve(pane)),
    capturePaneScreen: vi.fn(() => Promise.resolve(screen)),
    launchAnchor: vi.fn(() => anchor),
    launchMarker: vi.fn(() => null as string | null),
    launchScreenReset: vi.fn(() => false),
    launchLinePending: vi.fn(() => Promise.resolve(true)),
    launchScriptConsumed: vi.fn(() => Promise.resolve(false)),
    launchModeTransition: vi.fn(() => Promise.resolve(false)),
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
    const output = await captureLaunchOutput(host, "seat", 40);
    expect(output).toBe("");
    expect(launchOutputObserved(host, "seat", output ?? "")).toBe(false);
    expect(assessNativeResumeProbe({ runtime: "claude-code", paneCommand: "claude", paneContent: output,
      launchOutputObserved: launchOutputObserved(host, "seat", output ?? "") })).toMatchObject({ status: "inconclusive", code: "awaiting_runtime" });
    expect(await captureLaunchScreen(host, "seat")).toBe("");
  });

  it("uses the current screen after a reset launch consumed its script and its boundary is outside readable history", async () => {
    const host = source("old history is unavailable\nnew composer\n", "/tmp/new-launch", "new composer\n");
    host.launchScreenReset = vi.fn(() => true);
    host.launchScriptConsumed = vi.fn(() => Promise.resolve(true));
    host.launchModeTransition.mockResolvedValue(true);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("new composer\n");
    expect(await captureLaunchScreen(host, "seat")).toBe("new composer\n");
    host.launchScriptConsumed.mockResolvedValue(false);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("");
  });

  it("keeps an observed preserved-screen restart readable after its marker leaves history", async () => {
    const host = source("marker1234\nnew Codex composer\n", "/tmp/restart-launch.sh", "new Codex composer\n");
    host.launchMarker.mockReturnValue("marker1234");
    host.launchScriptConsumed.mockResolvedValue(true);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("new Codex composer");
    host.capturePaneContent.mockResolvedValue(`${"new output\n".repeat(2050)}new Codex composer\n`);
    expect(await captureLaunchScreen(host, "seat")).toBe("new Codex composer\n");
  });

  it("keeps a current Claude consent gate visible when alternate-screen capture hides the shell boundary", async () => {
    const host = source(CLAUDE_BYPASS_CONSENT, "/tmp/current-claude-launch.sh");
    host.launchScreenReset.mockReturnValue(true);
    host.launchScriptConsumed.mockResolvedValue(true);
    host.launchModeTransition.mockResolvedValue(true);
    const output = await captureLaunchOutput(host, "seat", 40);
    expect(assessNativeResumeProbe({ runtime: "claude-code", paneCommand: "claude", paneContent: output })).toMatchObject({
      status: "attention_required", code: "bypass_consent_gate",
    });
  });

  it("does not read the predecessor screen while the consumed script's clear is still unrendered", async () => {
    const host = source("OLD REFUSAL\n", "/tmp/current-launch.sh", "OLD REFUSAL\n");
    host.launchScreenReset.mockReturnValue(true);
    host.launchScriptConsumed.mockResolvedValue(true);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("");
    expect(launchOutputObserved(host, "seat", "")).toBe(false);
    // A terminal already in alternate mode before this launch cannot prove a new transition.
    host.launchModeTransition.mockResolvedValue(false);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("");
  });

  it("does not take a mode transition as proof of a clear when the launch did not reset the screen (39r49 L543 M4)", async () => {
    const host = source("OLD REFUSAL\n", "/tmp/current-launch.sh", "OLD REFUSAL\n");
    host.launchScriptConsumed.mockResolvedValue(true);
    host.launchModeTransition.mockResolvedValue(true);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("");
    host.launchScreenReset.mockReturnValue(true);
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("OLD REFUSAL\n");
  });

  it("uses the short marker when a narrow hc pane soft-wraps the staged path", async () => {
    const host = source("OLD REFUSAL\n/tmp/very\nlong/path\nXyZabc1234\nnew composer\n", "/tmp/verylong/path");
    host.launchMarker.mockReturnValue("XyZabc1234");
    expect(await captureLaunchOutput(host, "seat", 40)).toBe("new composer");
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
