import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

describe("transcript capture persistence boundary", () => {
  it("keeps database access out of the capture domain", () => {
    const source = read("domain/transcript-capture.ts");
    expect(source).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
    expect(source).toContain("runningTranscriptCaptures");
  });
  it("wires restart capture to the instance session port", () => {
    const startup = read("startup.ts");
    expect(startup).toContain("resumeRunningTranscriptCaptures(sessionRecords, tmuxAdapter, transcriptStore)");
  });
  it("retains terminal capture and rotation behavior", () => {
    const source = read("domain/transcript-capture.ts");
    expect(source).toContain("startTranscriptRotation");
    expect(source).toContain("startTmuxTranscriptCapture");
  });
});
