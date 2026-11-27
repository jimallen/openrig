// workspaces-egy6.1.1 slice 2c: TranscriptStore has no default folder, so startup names it: the operator's OPENRIG_TRANSCRIPTS_PATH, else the host's state path for "transcripts".
// Pinned by text, because the wiring is the composition root's own and a behaviour test would start a daemon.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const RULE = /new TranscriptStore\(\{[^}]*transcriptsRoot: transcriptsPath \?\? hostEnvironment\.statePath\("transcripts"\),/;

describe("the transcript store's folder is named at the composition root (slice 2c)", () => {
  const startup = readFileSync(join(import.meta.dirname, "..", "src", "startup.ts"), "utf8");
  it("startup hands the operator's path, else the host's state path", () => {
    expect(startup.match(/new TranscriptStore\(/g), "TranscriptStore constructions in startup.ts").toHaveLength(1);
    expect(startup).toMatch(RULE);
  });
  it("positive control: the rule rejects a constant folder and a missing fallback", () => {
    expect('new TranscriptStore({ transcriptsRoot: "/tmp/x", })').not.toMatch(RULE);
    expect('new TranscriptStore({ transcriptsRoot: transcriptsPath, })').not.toMatch(RULE);
  });
});
