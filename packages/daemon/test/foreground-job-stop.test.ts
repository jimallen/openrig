// workspaces-y6h49: stopForegroundJob (domain/terminal/foreground-job-stop.ts) over in-memory fakes of the pane pid read, the signal
// port and the process table. It answers stopped only when the pane foreground group is shown empty, still_running when members
// remain after TERM and KILL, and unknown whenever the pane or the table cannot be read.
import { describe, expect, it } from "vitest";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { stopForegroundJob, type ForegroundJobTerminal } from "../src/domain/terminal/foreground-job-stop.js";

const timing = { pollMs: 1, timeoutMs: 3, sleep: (): Promise<void> => Promise.resolve() };

interface World { signals: string[]; terminal: ForegroundJobTerminal; list: () => NativeProcessRow[] }

/** A shell (pid 100, group 100) whose foreground job is group 200 (pids 200, 201), each member dying on the signals listed. */
function world(opts: { diesOn?: ("TERM" | "KILL")[]; pane?: "pid" | "unknown"; tpgid?: number | "absent"; tableFails?: boolean } = {}): World {
  const diesOn = opts.diesOn ?? ["TERM"];
  let members = [200, 201];
  const signals: string[] = [];
  const rows = (): NativeProcessRow[] => [
    { pid: 100, ppid: 1, pgid: 100, tpgid: opts.tpgid === undefined ? (members.length ? 200 : 100) : opts.tpgid === "absent" ? undefined : opts.tpgid, command: "zsh" },
    ...members.map((pid) => ({ pid, ppid: 100, pgid: 200, tpgid: 200, command: "agent" })),
    { pid: 300, ppid: 1, pgid: 300, tpgid: -1, command: "unrelated" },
  ];
  const terminal: ForegroundJobTerminal = {
    readPanePid: () => Promise.resolve(opts.pane === "unknown" ? { state: "unknown" } : { state: "pid", pid: 100 }),
    signalPid: (pid, signal) => {
      signals.push(String(pid) + " " + signal);
      if (diesOn.includes(signal)) members = members.filter((m) => m !== pid);
      return Promise.resolve({ ok: true });
    },
  };
  const list = (): NativeProcessRow[] => {
    if (opts.tableFails) throw new Error("process table unavailable");
    return rows();
  };
  return { signals, terminal, list };
}

describe("stopForegroundJob", () => {
  it("TERM ends the group: stopped, every member signalled once, no KILL, the shell and other groups untouched", async () => {
    const w = world();
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("stopped");
    expect(w.signals).toEqual(["200 TERM", "201 TERM"]);
  });

  it("a group that ignores TERM gets KILL: stopped", async () => {
    const w = world({ diesOn: ["KILL"] });
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("stopped");
    expect(w.signals).toEqual(["200 TERM", "201 TERM", "200 KILL", "201 KILL"]);
  });

  it("members that survive TERM and KILL: still_running", async () => {
    const w = world({ diesOn: [] });
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("still_running");
    expect(w.signals).toEqual(["200 TERM", "201 TERM", "200 KILL", "201 KILL"]);
  });

  it("the shell in the foreground already: stopped, nothing signalled", async () => {
    const w = world({ tpgid: 100 });
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("stopped");
    expect(w.signals).toEqual([]);
  });

  // review-258 F3: a shell without job control runs its child in its own process group, so the group that has the terminal is the shell's.
  // The shell holding the terminal proves nothing then: only that group, less the shell itself, shown empty is stopped.
  function sameGroupWorld(diesOn: ("TERM" | "KILL")[]): World {
    let members = [101];
    const signals: string[] = [];
    const terminal: ForegroundJobTerminal = {
      readPanePid: () => Promise.resolve({ state: "pid", pid: 100 }),
      signalPid: (pid, signal) => {
        signals.push(String(pid) + " " + signal);
        if (diesOn.includes(signal)) members = members.filter((m) => m !== pid);
        return Promise.resolve({ ok: true });
      },
    };
    const list = (): NativeProcessRow[] => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, command: "sh" },
      ...members.map((pid) => ({ pid, ppid: 100, pgid: 100, tpgid: 100, command: "agent" })),
      { pid: 300, ppid: 1, pgid: 300, tpgid: -1, command: "unrelated" },
    ];
    return { signals, terminal, list };
  }

  it("review-258 F3: an agent in the shell's own foreground group gets TERM, never the shell: stopped only once it is gone", async () => {
    const w = sameGroupWorld(["TERM"]);
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("stopped");
    expect(w.signals).toEqual(["101 TERM"]);
  });

  it("review-258 F3: an agent in the shell's own group that survives TERM and KILL: still_running, never stopped", async () => {
    const w = sameGroupWorld([]);
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("still_running");
    expect(w.signals).toEqual(["101 TERM", "101 KILL"]);
  });

  it.each([
    ["the pane pid cannot be read", { pane: "unknown" as const }],
    ["the process table cannot be read", { tableFails: true }],
    ["the shell row has no foreground group", { tpgid: "absent" as const }],
    ["the shell row has no terminal (tpgid -1)", { tpgid: -1 }],
  ])("%s: unknown, nothing signalled", async (_why, opts) => {
    const w = world(opts);
    expect(await stopForegroundJob(w.terminal, w.list, "%1", timing)).toBe("unknown");
    expect(w.signals).toEqual([]);
  });

  it("a process table with a duplicate pid is unreadable: unknown", async () => {
    const w = world();
    const list = (): NativeProcessRow[] => [...w.list(), { pid: 200, ppid: 100, pgid: 200, tpgid: 200, command: "agent" }];
    expect(await stopForegroundJob(w.terminal, list, "%1", timing)).toBe("unknown");
    expect(w.signals).toEqual([]);
  });
});
