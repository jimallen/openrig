// workspaces-egy6.1.1 slice 2c: TranscriptStore has no default folder, so startup names it: the operator's OPENRIG_TRANSCRIPTS_PATH, else the host's state path for "transcripts".
// Pinned by text, because the wiring is the composition root's own and a behaviour test would start a daemon. Since workspaces-70be both
// folders are resolved to absolute paths at composition (review F001), and the store takes the resolved root.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const COMPATIBLE = /const compatibleTranscriptsRoot = nodePath\.resolve\(hostEnvironment\.statePath\(TRANSCRIPTS_FOLDER\)\);/;
const CHOSEN = /const transcriptsRoot = transcriptsPath === undefined \? compatibleTranscriptsRoot : nodePath\.resolve\(transcriptsPath\);/;
const RULE = /new TranscriptStore\(\{[^}]*\btranscriptsRoot,/;

describe("the transcript store's folder is named at the composition root (slice 2c)", () => {
  const startup = readFileSync(join(import.meta.dirname, "..", "src", "startup.ts"), "utf8");
  it("startup hands the operator's path, else the host's state path", () => {
    expect(startup.match(/new TranscriptStore\(/g), "TranscriptStore constructions in startup.ts").toHaveLength(1);
    expect(startup).toMatch(COMPATIBLE);
    expect(startup).toMatch(CHOSEN);
    expect(startup).toMatch(RULE);
  });
  it("positive control: the rules reject a constant folder, a missing fallback and an unresolved path", () => {
    expect('new TranscriptStore({ processId: process.pid, now: () => Date.now(), transcriptsRoot: "/tmp/x", })').not.toMatch(RULE);
    expect('new TranscriptStore({ processId: process.pid, now: () => Date.now(), transcriptsRoot: transcriptsPath, })').not.toMatch(RULE);
    expect("const transcriptsRoot = transcriptsPath ?? compatibleTranscriptsRoot;").not.toMatch(CHOSEN);
    expect("const transcriptsRoot = transcriptsPath === undefined ? compatibleTranscriptsRoot : transcriptsPath;").not.toMatch(CHOSEN);
    expect("const compatibleTranscriptsRoot = hostEnvironment.statePath(TRANSCRIPTS_FOLDER);").not.toMatch(COMPATIBLE);
  });
});
