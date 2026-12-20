import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";

let scratch: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "typed-process-table-"));
  vi.stubEnv("PATH", scratch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});
function ps(lines: readonly string[]): void {
  const body = lines.map((line) => `'${line.replaceAll("'", "'\\''")}'`).join(" ");
  fs.writeFileSync(path.join(scratch, "ps"), `#!/bin/sh\nprintf '%s\\n' ${body}\n`, { mode: 0o755 });
}

/** workspaces-43k2.99 (F201): the port carries the start as epoch ms, the instant ps names in local time; the adapter reads the ps text.
 *  Restated here, not imported: 5 July 2031 09:03:07 local time. */
const STARTED_MS = new Date(2031, 6, 5, 9, 3, 7).getTime();

describe("typed process table adapter", () => {
  it("hands the domain a start instant, never the ps text: a row ps dated in a month it cannot name is left out", async () => {
    ps(["PID PPID PGID TPGID UCOMM STARTED COMMAND", "12 1 12 12 node Sat Jul  5 09:03:07 2031 claude", "13 1 13 13 node Sat Xyz  5 09:03:07 2031 claude"]);
    const lineage = await createNodeProcessTable().listLineage();
    expect(lineage.map((row) => [row.pid, typeof row.startedAt, row.startedAt])).toEqual([[12, "number", STARTED_MS]]);
    ps(["PID PPID STARTED COMMAND", "12 1 Sat Jul  5 09:03:07 2031 claude", "13 1 Sat Xyz  5 09:03:07 2031 claude"]);
    const starts = await createNodeProcessTable().listStartTimes();
    expect(starts.map((row) => [row.pid, typeof row.startedAt, row.startedAt])).toEqual([[12, "number", STARTED_MS]]);
    ps(["PID PPID UID RSS UCOMM STARTED", "12 1 501 1024 node Sat Jul  5 09:03:07 2031", "13 1 501 1024 node Sat Xyz  5 09:03:07 2031"]);
    expect(await createNodeProcessTable().listMemoryWatch()).toEqual({
      ok: true,
      rows: [{ pid: 12, ppid: 1, uid: 501, rssBytes: 1048576, ucomm: "node", startedAt: STARTED_MS }],
      skippedRows: 1, skippedReasons: ["invalid_fields_at_line_3"],
    });
  });
  it("returns structured lineage without a ps header", async () => {
    ps(["PID PPID PGID TPGID UCOMM STARTED COMMAND", "12 1 12 12 Slack Helper Sat Jul  5 09:03:07 2031 claude --resume token"]);
    expect(await createNodeProcessTable().listLineage()).toEqual([{
      pid: 12, ppid: 1, pgid: 12, tpgid: 12, executableName: "Slack Helper",
      startedAt: STARTED_MS, command: "claude --resume token",
    }]);
  });
  it("returns structured start times without a ps header", async () => {
    ps(["PID PPID STARTED COMMAND", "12 1 Sat Jul  5 09:03:07 2031 claude --resume token"]);
    expect(await createNodeProcessTable().listStartTimes()).toEqual([{
      pid: 12, ppid: 1, startedAt: STARTED_MS, command: "claude --resume token",
    }]);
  });
  it("keeps memory watch argv-free and reports skipped malformed rows", async () => {
    ps(["PID PPID UID RSS UCOMM STARTED", "12 1 501 1024 node Sat Jul  5 09:03:07 2031", "broken"]);
    expect(await createNodeProcessTable().listMemoryWatch()).toEqual({
      ok: true,
      rows: [{ pid: 12, ppid: 1, uid: 501, rssBytes: 1048576, ucomm: "node", startedAt: STARTED_MS }],
      skippedRows: 1, skippedReasons: ["malformed_row_at_line_3"],
    });
  });
  it("returns typed argv records without dropping spaces", async () => {
    ps([" 12 1 claude --resume token with spaces"]);
    expect(await createNodeProcessTable().listArgv()).toEqual([{ pid: 12, ppid: 1, args: "claude --resume token with spaces" }]);
  });
  it("returns only foreground programs in the requested group", async () => {
    ps(["12 12 zsh -zsh", "13 13 codex codex", "12 0 sh sh"]);
    expect(await createNodeProcessTable().listForegroundGroups(12)).toEqual([{ name: "zsh", argv0: "-zsh" }]);
  });
});
