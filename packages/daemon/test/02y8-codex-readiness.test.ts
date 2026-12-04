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
  it("recognizes the ready composer", () => {
    expect(assess("ready").status).toBe("resumed");
  });
  it("keeps the update selection inconclusive", () => {
    expect(assess("update")).toMatchObject({ status: "inconclusive", code: "update_gate" });
  });
});
