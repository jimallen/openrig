// workspaces-ah4: every reader of a rig's recorded spec source reads it through the guarded reader with SPEC_FILE_KIND (one rule at
// every reader). This file pins the two launch-time readers: readTrustedSeatSpec (seat-mcp-servers.ts; `rig seat apply-spec` and the
// seat MCP-server read) and the instantiator's fresh re-read (`rig seat launch --fresh --startup-from spec`, through the
// SpecSourceFiles port it holds; its rows are in seat-fresh-reread.test.ts). A spec over SPEC_FILE_MAX_BYTES is refused, and a FIFO
// swapped in after the judge's check is refused, not read.
//
// The FIFO rows: the judge refuses a FIFO itself (its regular-file rule), so the read is reached only when the file changes between
// the judge's check and the read. The row stands that in with a judge io that reports the FIFO as the regular file it replaced. A
// child writes one good spec into the FIFO and exits, so a plain read (the code before ah4) returns that text instead of blocking
// this worker forever; the guarded read opens the FIFO non-blocking only to fstat it, refuses it and never reads it, and the
// writer is killed after the row.
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTrustedSeatSpec } from "../src/domain/seat-mcp-servers.js";
import { SPEC_FILE_MAX_BYTES } from "../src/domain/culture-file-guard.js";
import type { PathJudgeIo } from "../src/domain/codex-mcp-servers.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";
import { fifoWithWriter, judgeSeesRegularFile } from "./helpers/spec-fifo-swap.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";

const SPEC = `version: "0.2"
name: team
pods:
  - id: dev
    label: dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`;

describe("workspaces-ah4: readTrustedSeatSpec reads the recorded spec through the guarded reader", () => {
  let root: string;
  let writer: ChildProcess | null;
  beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ah4-seat-"))); writer = null; });
  afterEach(() => {
    if (writer && writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  });

  const read = (specSource: string, io: PathJudgeIo = PERMISSIVE_JUDGE_IO) => readTrustedSeatSpec({
    specSource, rigName: "team", node: { logicalId: mintLogicalId("dev.impl"), cwd: null }, purpose: "MCP servers", trustedSpecRoots: [root], io,
  });
  const writeSpec = (rel: string, text: string) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };

  it("control: a good recorded spec is read", () => {
    expect(read(writeSpec("good/rig.yaml", SPEC))).toMatchObject({ ok: true });
  });

  it("a recorded spec over the size limit is refused as unavailable, naming the limit", () => {
    const big = writeSpec("big/rig.yaml", SPEC + "# " + "x".repeat(SPEC_FILE_MAX_BYTES) + "\n");
    expect(fs.statSync(big).size, "premise: over the limit").toBeGreaterThan(SPEC_FILE_MAX_BYTES);
    const out = read(big);
    expect(out).toMatchObject({ ok: false, kind: "unavailable" });
    expect((out as { message: string }).message).toContain(`over the ${SPEC_FILE_MAX_BYTES}-byte limit`);
  });

  it("a FIFO swapped in after the judge's check is refused as not a regular file, never read", () => {
    const stand = writeSpec("stand/rig.yaml", SPEC);
    const fifo = path.join(root, "swap", "rig.yaml");
    fs.mkdirSync(path.dirname(fifo));
    writer = fifoWithWriter(fifo, SPEC);
    const out = read(fifo, judgeSeesRegularFile(fifo, stand));
    expect(out).toMatchObject({ ok: false, kind: "unavailable" });
    expect((out as { message: string }).message).toContain("is not a regular file");
  }, 15_000);
});
