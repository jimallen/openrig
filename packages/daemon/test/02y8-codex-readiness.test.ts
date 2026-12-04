import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";

// Captured on stu with Codex 0.172.0; the two 120-row screens and update menu
// retain their original bytes (sha256 recorded on workspaces-sj73).
const screen = (name: string) => readFileSync(new URL(`./fixtures/codex-0.172-${name}-sj73.txt`, import.meta.url), "utf8");
const assess = (name: string) => assessNativeResumeProbe({ runtime: "codex", paneCommand: "sh", paneContent: screen(name) });

describe("Codex 0.172 captured readiness", () => {
  it("keeps the loading screen inconclusive even when the composer is visible", () => {
    expect(assess("loading").status).toBe("inconclusive");
  });
  it("recognizes the captured loading status with CRLF line endings", () => {
    const paneContent = screen("loading").replaceAll("\n", "\r\n");
    expect(assessNativeResumeProbe({ runtime: "codex", paneCommand: "sh", paneContent }).status).toBe("inconclusive");
  });
  it("does not latch a loading status before a later ready header", () => {
    const paneContent = `${screen("loading")}\n${screen("ready")}`;
    expect(assessNativeResumeProbe({ runtime: "codex", paneCommand: "sh", paneContent }).status).toBe("resumed");
  });
  it("recognizes the ready composer", () => {
    expect(assess("ready").status).toBe("resumed");
  });
  it("does not mistake later conversation text about loading for the startup status", () => {
    const ready = screen("ready").replace("› Ask Codex to do anything", "The previous task was loading files.\n› Ask Codex to do anything");
    expect(assessNativeResumeProbe({ runtime: "codex", paneCommand: "sh", paneContent: ready }).status).toBe("resumed");
  });
  it("does not let a quoted loading word turn an unrecognized screen into readiness", () => {
    const paneContent = "Output says loading, but there is no native screen.";
    expect(assessNativeResumeProbe({ runtime: "codex", paneCommand: null, paneContent }).status).toBe("inconclusive");
  });
  it("keeps the update selection inconclusive", () => {
    expect(assess("update")).toMatchObject({ status: "inconclusive", code: "update_gate" });
  });
});
