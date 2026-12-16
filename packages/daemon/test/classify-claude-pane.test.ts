// workspaces-l6g3 (b): classifyClaudePane tells "no Claude in this pane" from "could not tell". The background-held sweep treats only "gone" as corroboration, so
// every failure to read must come out "unknown", never "gone". Rows use the shape of claude-versioned-identity.test.ts (a login shell as the pane's process,
// the foreground group's Claude as its descendant).
import { describe, expect, it } from "vitest";
import { classifyClaudePane, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { must } from "./helpers/must.js";

const startedAt = "Sun Oct  4 15:21:03 2026";
const claudePath = "/fixture/.local/share/claude/versions/2.1.289";
function table(): NativeProcessRow[] {
  return [
    { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "zsh", command: "-zsh", startedAt },
    { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "zsh", command: "-zsh", startedAt },
    { pid: 12, ppid: 11, pgid: 11, tpgid: 11, executableName: "2.1.289", executablePath: claudePath, command: "claude --name worker@rig", startedAt },
  ];
}
const classify = (rows: NativeProcessRow[] | (() => NativeProcessRow[]), pid: number | null | "throws" = 10) => classifyClaudePane({
  target: "worker@rig",
  tmux: { readPanePid: () => (pid === "throws" ? Promise.reject(new Error("tmux down")) : Promise.resolve(pid === null ? { state: "gone" as const } : { state: "pid" as const, pid })) },
  listProcesses: typeof rows === "function" ? rows : () => rows,
});

describe("classifyClaudePane", () => {
  it("present: the pane's one foreground Claude", async () => { expect(await classify(table())).toBe("present"); });

  it("gone: the pane has no pid", async () => { expect(await classify(table(), null)).toBe("gone"); });
  it("gone: the pane's pid is not in the process table", async () => { expect(await classify(table(), 99)).toBe("gone"); });
  it("gone: the pane's shell is alive with no Claude in its foreground group", async () => {
    expect(await classify(table().filter((r) => r.pid !== 12))).toBe("gone");
    expect(await classify(table().map((r) => (r.pid === 12 ? { ...r, command: "vim notes.md", executableName: "vim", executablePath: "/usr/bin/vim" } : r)))).toBe("gone");
  });

  it("unknown: the tmux read throws", async () => { expect(await classify(table(), "throws")).toBe("unknown"); });
  it("unknown: the process table cannot be read (the lister throws)", async () => {
    expect(await classify(() => { throw new Error("ps failed"); })).toBe("unknown");
  });
  it("unknown: the pane's own row lacks a start time or a terminal group, so the match cannot be made", async () => {
    expect(await classify(table().map((r) => (r.pid === 10 ? { ...r, startedAt: undefined } : r)))).toBe("unknown");
    expect(await classify(table().map((r) => (r.pid === 10 ? { ...r, tpgid: undefined } : r)))).toBe("unknown");
  });
  it("unknown: two Claudes answer in the same foreground group, or a pid repeats in the table", async () => {
    expect(await classify([...table(), { ...must(table()[2]), pid: 13 }])).toBe("unknown");
    expect(await classify([...table(), { ...must(table()[2]) }])).toBe("unknown");
  });
});
