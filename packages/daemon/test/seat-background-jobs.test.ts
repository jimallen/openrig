// workspaces-ja6y (CoS, 15:22Z): an idle hook does not mean nothing is running. Four builders read idle (Stop) while each waited on its own
// background job (heavy-run suites and batteries; Claude's "1 shell still running"). The seat's background jobs come from the process table.
//
// The fixtures are rows MEASURED on this host on 2026-11-22 from a live Claude Code seat (pid 162472), with `ps -eo pid,ppid,pgid,tpgid,stat,args`:
//   - Claude's permanent helpers (an MCP server, the language server and its tsserver children) share Claude's own process group and terminal:
//     pgid == tpgid == the pane's foreground group, stat "Sl+".
//   - A shell the Bash tool starts (`zsh -c source .../shell-snapshots/... && eval ...`) is its own session with no controlling terminal:
//     its own pgid, tpgid -1, stat "Ss", and the real command (sleep 90) is its child. That shell, left running after the turn ends, is the
//     background job.

import { describe, expect, it } from "vitest";
import { countBackgroundJobs } from "../src/domain/seat-background-jobs.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";

const CLAUDE = 162472;
const GROUP = 162470; // the pane's foreground process group

const claudeRow: NativeProcessRow = { pid: CLAUDE, ppid: 162469, command: "claude --dangerously-skip-permissions", pgid: GROUP, tpgid: GROUP };
const helpers: NativeProcessRow[] = [
  { pid: 162662, ppid: CLAUDE, command: "/home/jima/.local/bin/codebase-memory-mcp", pgid: GROUP, tpgid: GROUP },
  { pid: 1818142, ppid: CLAUDE, command: "node /home/jima/.local/bin/typescript-language-server --stdio", pgid: GROUP, tpgid: GROUP },
  { pid: 1818184, ppid: 1818142, command: "/usr/bin/node tsserver.js --serverMode partialSemantic", pgid: GROUP, tpgid: GROUP },
  { pid: 1818195, ppid: 1818142, command: "/usr/bin/node tsserver.js --useInferredProjectPerProjectRoot", pgid: GROUP, tpgid: GROUP },
  { pid: 1818236, ppid: 1818195, command: "/usr/bin/node typingsInstaller.js", pgid: GROUP, tpgid: GROUP },
];
const backgroundShell = (pid: number, command = "sleep 90"): NativeProcessRow[] => [
  { pid, ppid: CLAUDE, command: "/usr/bin/zsh -c source /home/jima/.claude/shell-snapshots/snapshot.sh 2>/dev/null || true && eval 'sleep 90'", pgid: pid, tpgid: -1 },
  { pid: pid + 11, ppid: pid, command, pgid: pid, tpgid: -1 },
];

describe("countBackgroundJobs", () => {
  it("a seat with only its permanent helpers has no background job", () => {
    expect(countBackgroundJobs([claudeRow, ...helpers], CLAUDE)).toBe(0);
  });

  it("a shell the agent started and left running is one job, however many processes it has under it", () => {
    expect(countBackgroundJobs([claudeRow, ...helpers, ...backgroundShell(2090762)], CLAUDE)).toBe(1);
  });

  it("each such shell is a job: four heavy-run suites are four", () => {
    const rows = [claudeRow, ...helpers, ...backgroundShell(2090762), ...backgroundShell(2090800), ...backgroundShell(2090900), ...backgroundShell(2091000)];
    expect(countBackgroundJobs(rows, CLAUDE)).toBe(4);
  });

  it("a job that has finished leaves no row, so the seat is idle again", () => {
    expect(countBackgroundJobs([claudeRow, ...helpers], CLAUDE)).toBe(0);
  });

  it("only the agent's own children are jobs: a helper's terminal-less descendant is not one", () => {
    const rows = [claudeRow, ...helpers, { pid: 1818900, ppid: 1818142, command: "node worker.js", pgid: 1818900, tpgid: -1 }];
    expect(countBackgroundJobs(rows, CLAUDE)).toBe(0);
  });

  it("another agent's job is not this agent's", () => {
    const other: NativeProcessRow[] = [{ pid: 555000, ppid: 555, command: "/usr/bin/zsh -c eval 'sleep 90'", pgid: 555000, tpgid: -1 }];
    expect(countBackgroundJobs([claudeRow, ...helpers, ...other], CLAUDE)).toBe(0);
  });

  it("an agent absent from the table cannot be observed: null, never zero", () => {
    expect(countBackgroundJobs([...helpers], CLAUDE)).toBeNull();
    expect(countBackgroundJobs([], CLAUDE)).toBeNull();
  });

  it("a child whose terminal group is not reported cannot be classified: null, never zero", () => {
    const rows = [claudeRow, { pid: 2090762, ppid: CLAUDE, command: "/usr/bin/zsh -c eval 'sleep 90'", pgid: 2090762 }];
    expect(countBackgroundJobs(rows, CLAUDE)).toBeNull();
  });
});
