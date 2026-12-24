// workspaces-bh7w0: on stu, 2026-12-24, the daemon stopped answering for about a minute while Swift builds ran. A compiler names every source file of its
// module on its command line, and each seat check read every character of every command line on the host, all seats in one turn of the event loop. Here
// /healthz is asked over HTTP, without a pause, while each reader of the process table works on such a host.
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { serve, type ServerType } from "@hono/node-server";
import type Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parsePsLstart } from "../src/adapters/ps-lstart.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HEALTHZ_RESPONSIVENESS_BUDGET_MS } from "../src/domain/event-loop-monitor.js";
import {
  findExactNativeResumeProcess, listNativeProcesses, nativePaneOccupancy, observeClaudePaneRuntime, verifyClaudePaneProcess, type NativeProcessRow,
} from "../src/domain/native-process-lineage.js";
import { nodeId } from "../src/domain/node-id.js";
import type { ProcessTable } from "../src/domain/process-table.js";
import { SeatIdentityReconciler, type RunningSeat, type SeatIdentityReconcilerDeps } from "../src/domain/seat-identity-reconciler.js";
import { sessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";

const STARTED = "Wed Dec 24 04:00:00 2031";
const SEATS = 9;
const COMPILERS = 100;
const token = (seat: number) => `00000000-0000-4000-8000-00000000000${String(seat)}`;
const shellPid = (seat: number) => 1000 + seat * 10;
const COMPILE = "/Applications/Xcode.app/usr/bin/swift-frontend -frontend -c " + "/Users/me/Code/app/Sources/Feature/SomeLongViewModelName.swift ".repeat(6_400);

/** `COMPILERS` compiler processes started by `parent`, about 40 MB of command line between them. */
const compilers = (parent: number): NativeProcessRow[] => Array.from({ length: COMPILERS }, (_, i) => (
  { pid: 50_000 + i, ppid: parent, pgid: 50_000, tpgid: -1, executableName: "swift-frontend", command: COMPILE, startedAt: STARTED }));

/** Nine seats, each a shell with a Claude in its foreground, and the compilers. */
function busyHost(compilersUnder = 1): NativeProcessRow[] {
  const seats = Array.from({ length: SEATS }, (_, seat): NativeProcessRow[] => {
    const shell = shellPid(seat);
    return [
      { pid: shell, ppid: 1, pgid: shell, tpgid: shell + 1, executableName: "zsh", command: "-zsh", startedAt: STARTED },
      { pid: shell + 1, ppid: shell, pgid: shell + 1, tpgid: shell + 1, executableName: "claude", command: `claude --resume ${token(seat)}`, startedAt: STARTED },
    ];
  });
  return [...seats.flat(), ...compilers(compilersUnder)];
}

const paneOf = (target: string) => Promise.resolve(shellPid(Number(target.slice(1))));

let db: Database.Database;
let server: ServerType;
let url: string;
beforeAll(async () => {
  db = createFullTestDb();
  const { app } = createTestApp(db);
  url = await new Promise((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (address: AddressInfo) => { resolve(`http://127.0.0.1:${String(address.port)}/healthz`); });
  });
  for (let i = 0; i < 5; i += 1) await (await fetch(url)).text();
});
afterAll(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  db.close();
});

/** Runs `work` while /healthz is asked again and again; the slowest answer, in ms, and what the work returned. */
async function slowestHealthz<T>(work: () => Promise<T> | T): Promise<{ slowestMs: number; answers: number; result: T }> {
  const probe = { done: false, slowestMs: 0, answers: 0 };
  const asking = (async () => {
    while (!probe.done) {
      const asked = performance.now();
      const answer = await fetch(url);
      await answer.text();
      expect(answer.status).toBe(200);
      probe.slowestMs = Math.max(probe.slowestMs, performance.now() - asked);
      probe.answers += 1;
    }
  })();
  await delay(20);
  let result: T;
  try {
    result = await work();
    await delay(0);
  } finally {
    probe.done = true;
    await asking;
  }
  return { slowestMs: probe.slowestMs, answers: probe.answers, result };
}

describe("the daemon answers /healthz while it reads the process table of a host that is compiling", () => {
  it("while the identity pass checks nine wrapped Claude seats", async () => {
    const recorded = vi.fn<SeatIdentityReconcilerDeps["seatWriter"]["recordIdentityVerdict"]>();
    const seats = Array.from({ length: SEATS }, (_, seat): RunningSeat => ({
      nodeId: nodeId(`n${String(seat)}`), rigId: "rig-1", logicalId: `dev.s${String(seat)}`, runtime: "claude-code", sessionName: sessionName(`s${String(seat)}@rig`),
      tmuxPane: `%${String(seat)}`, resumeToken: token(seat),
    }));
    const reconciler = new SeatIdentityReconciler({
      runningSeats: { listRunningSeats: () => seats },
      seatWriter: stubOf<SeatIdentityReconcilerDeps["seatWriter"]>({ keepIdentityVerdictsOnly: () => undefined, recordIdentityVerdict: recorded }),
      tmux: {
        listSessions: () => Promise.resolve(seats.map((seat) => stubOf<Awaited<ReturnType<SeatIdentityReconcilerDeps["tmux"]["listSessions"]>>[number]>({ name: seat.sessionName }))),
        getPanePid: paneOf, getPaneCommand: () => Promise.resolve("zsh"),
      },
      host: fixedHostEnvironment(), clock: systemClock,
      listProcesses: async () => { await delay(5); return busyHost(); },
    });
    const { slowestMs, answers } = await slowestHealthz(() => reconciler.reconcileAll());
    expect(recorded).toHaveBeenCalledTimes(SEATS);
    expect(recorded.mock.calls.map(([, verdict]) => verdict.verdict)).toEqual(Array.from({ length: SEATS }, () => "verified"));
    expect(answers).toBeGreaterThan(0);
    expect(slowestMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("while one seat's Claude is looked for, as the accept-setting watch does for each seat", async () => {
    const { slowestMs, result } = await slowestHealthz(() => observeClaudePaneRuntime({ target: "%4", tmux: { getPanePid: paneOf }, listProcesses: () => busyHost() }));
    expect(result?.process.pid).toBe(shellPid(4) + 1);
    expect(slowestMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("while the table is listed", async () => {
    const table = stubOf<ProcessTable>({
      listLineage: () => Promise.resolve(busyHost().map((row) => ({ ...row, pgid: row.pgid ?? 0, tpgid: row.tpgid ?? 0, executableName: row.executableName ?? "", startedAt: must(parsePsLstart(STARTED)) }))),
      executablePathsOf: () => Promise.resolve(new Map()),
    });
    const { slowestMs, result } = await slowestHealthz(() => listNativeProcesses(table));
    expect(result).toHaveLength(SEATS * 2 + COMPILERS);
    expect(slowestMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  // A seat that runs the build itself has the compilers beneath its own pane.
  it.each(["claude-code", "codex"] as const)("while a pane that runs the build is searched for %s", async (runtime) => {
    const rows = [...compilers(shellPid(0)), ...busyHost().slice(0, 1)];
    const { slowestMs, result } = await slowestHealthz(() => nativePaneOccupancy(runtime, { target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => rows }));
    expect(result).toBe("absent");
    expect(slowestMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("while a pane that runs the build is searched for a resumed conversation", async () => {
    const { slowestMs, result } = await slowestHealthz(() => findExactNativeResumeProcess(busyHost(shellPid(0)), shellPid(0), "claude-code", "a-token-no-process-names"));
    expect(result).toBeNull();
    expect(slowestMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });
});

describe("a command line read only as far as it is needed is still split the same way", () => {
  const pane = (command: string): NativeProcessRow[] => [
    { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, executableName: "zsh", command: "-zsh", startedAt: STARTED },
    { pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, executableName: "claude", command, startedAt: STARTED },
  ];
  it.each([
    ["a quoted program name", `"claude" --resume ${token(0)}`],
    ["leading spaces", `  claude --resume ${token(0)}`],
    ["a tab after the program name", `claude\t--resume ${token(0)}`],
    ["a no-break space after the program name", `claude\u00a0--resume ${token(0)}`],
    ["settings with spaces before the token", `claude --settings {"a":"b c"} --resume ${token(0)}`],
  ])("proves a Claude launched with %s", async (_name, command) => {
    const found = await verifyClaudePaneProcess({ target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => pane(command), expectedToken: token(0) });
    expect(found?.process.pid).toBe(1001);
  });

  it.each([
    ["node --no-warnings /opt/claude-code/cli.js", "present"],
    ["node --no-warnings --inspect /opt/claude-code/cli.js", "absent"],
  ] as const)("reads the first three words of a pane's process: %s", async (command, expected) => {
    const rows = pane(command).map((row) => row.pid === 1001 ? { ...row, executableName: "node" } : row);
    expect(await nativePaneOccupancy("claude-code", { target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => rows })).toBe(expected);
  });
});
