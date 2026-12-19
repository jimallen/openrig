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

describe("typed process table adapter", () => {
  it("returns structured lineage without a ps header", async () => {
    ps(["PID PPID PGID TPGID UCOMM STARTED COMMAND", "12 1 12 12 Slack Helper Sun Oct  4 15:21:03 2026 claude --resume token"]);
    expect(await createNodeProcessTable().listLineage()).toEqual([{
      pid: 12, ppid: 1, pgid: 12, tpgid: 12, executableName: "Slack Helper",
      startedAt: "Sun Oct  4 15:21:03 2026", command: "claude --resume token",
    }]);
  });
  it("returns structured start times without a ps header", async () => {
    ps(["PID PPID STARTED COMMAND", "12 1 Sun Oct  4 15:21:03 2026 claude --resume token"]);
    expect(await createNodeProcessTable().listStartTimes()).toEqual([{
      pid: 12, ppid: 1, startedAt: "Sun Oct  4 15:21:03 2026", command: "claude --resume token",
    }]);
  });
  it("keeps memory watch argv-free and reports skipped malformed rows", async () => {
    ps(["PID PPID UID RSS UCOMM STARTED", "12 1 501 1024 node Sun Oct  4 15:21:03 2026", "broken"]);
    expect(await createNodeProcessTable().listMemoryWatch()).toEqual({
      ok: true,
      rows: [{ pid: 12, ppid: 1, uid: 501, rssBytes: 1048576, ucomm: "node", startedAt: "Sun Oct  4 15:21:03 2026" }],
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
