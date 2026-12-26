// workspaces-bh7w0: on stu, 2026-12-24, the daemon stopped answering for about a minute while Swift builds ran. A compiler names every source file of its
// module on its command line, and each seat check read every character of every command line on the host, all seats in one turn of the event loop. Here
// /healthz is asked over HTTP, without a pause, while each reader of the process table works on such a host.
// The budget is held against the processor time of the longest turn of the event loop, not the round trip of /healthz (workspaces-tcihf): on a host with other work the round
// trip also counts the time the scheduler gave to others. Beside four busy processes on two cores it read 560 ms, while no turn used more than 171 ms.
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { serve, type ServerType } from "@hono/node-server";
import type Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseForegroundGroup } from "../src/adapters/node-process-table.js";
import { parsePsLstart } from "../src/adapters/ps-lstart.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HEALTHZ_RESPONSIVENESS_BUDGET_MS } from "../src/domain/event-loop-monitor.js";
import {
  findExactNativeResumeProcess, listNativeProcesses, nativePaneOccupancy, observeClaudePaneRuntime, verifyClaudePaneProcess, type NativeProcessRow,
} from "../src/domain/native-process-lineage.js";
import { paneClaudeSessionIdArgument } from "../src/domain/model-divergence/current-generation-record.js";
import { COMMAND_HEAD_CHARS, commandHead, runsProgram } from "../src/domain/command-head.js";
import { nodeId } from "../src/domain/node-id.js";
import type { ProcessTable } from "../src/domain/process-table.js";
import { DEFAULT_RELAUNCH_CHECK_SETTINGS, judgeChildren } from "../src/domain/relaunch-checks.js";
import { findCodexDescendantPids } from "../src/domain/resume-metadata-refresher.js";
import { SeatIdentityReconciler, type RunningSeat, type SeatIdentityReconcilerDeps } from "../src/domain/seat-identity-reconciler.js";
import { sessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";
import { processStart } from "./helpers/process-start-stamp.js";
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
let idleWorstMs = 0;
beforeAll(async () => {
  db = createFullTestDb();
  const { app } = createTestApp(db);
  url = await new Promise((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (address: AddressInfo) => { resolve(`http://127.0.0.1:${String(address.port)}/healthz`); });
  });
  for (let i = 0; i < 5; i += 1) idleWorstMs = Math.max(idleWorstMs, await healthzMs());
});
afterAll(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  db.close();
});

/** Asks /healthz once; the round trip, in ms. */
async function healthzMs(): Promise<number> {
  const asked = performance.now();
  const answer = await fetch(url);
  await answer.text();
  expect(answer.status).toBe(200);
  return performance.now() - asked;
}

/** Follows the event loop of this thread; `stop` tells the most processor time, in ms, that one turn of it used. */
function followTurns(): { stop: () => number } {
  let last = process.threadCpuUsage();
  let longestMs = 0;
  const turn = () => {
    const { user, system } = process.threadCpuUsage(last);
    last = process.threadCpuUsage();
    longestMs = Math.max(longestMs, (user + system) / 1000);
  };
  const timer = setInterval(turn, 1);
  return { stop: () => { clearInterval(timer); turn(); return longestMs; } };
}

/** Runs `work` while /healthz is asked again and again; the processor time of the longest turn, in ms, and what the work returned. */
async function longestTurn<T>(work: () => Promise<T> | T): Promise<{ turnCpuMs: number; answers: number; result: T }> {
  const probe = { done: false, slowestMs: 0, answers: 0 };
  const asking = (async () => {
    while (!probe.done) {
      probe.slowestMs = Math.max(probe.slowestMs, await healthzMs());
      probe.answers += 1;
    }
  })();
  await delay(20);
  const turns = followTurns();
  let turnCpuMs: number;
  let result: T;
  try {
    result = await work();
    await delay(0);
  } finally {
    turnCpuMs = turns.stop();
    probe.done = true;
    await asking;
  }
  // A turn that waits (a synchronous child, a lock) uses no processor time. Only the round trip shows it, and only well past what a busy host adds: the bound of ps-summary-stall-red.
  expect(probe.slowestMs).toBeLessThan(Math.max(2_000, 10 * idleWorstMs));
  return { turnCpuMs, answers: probe.answers, result };
}

/** Keeps this thread at work for `ms` of processor time. */
function workFor(ms: number): void {
  const before = process.threadCpuUsage();
  for (;;) {
    const { user, system } = process.threadCpuUsage(before);
    if ((user + system) / 1000 >= ms) return;
  }
}

describe("the longest turn of the event loop", () => {
  it("is over the budget when one turn works past it, and not when turns add up to it", async () => {
    const one = await longestTurn(() => { workFor(HEALTHZ_RESPONSIVENESS_BUDGET_MS); });
    expect(one.turnCpuMs).toBeGreaterThanOrEqual(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
    const several = await longestTurn(async () => {
      for (let i = 0; i < 4; i += 1) { workFor(HEALTHZ_RESPONSIVENESS_BUDGET_MS / 4); await delay(5); }
    });
    expect(several.turnCpuMs).toBeGreaterThanOrEqual(HEALTHZ_RESPONSIVENESS_BUDGET_MS / 4);
    expect(several.turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });
});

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
    const { turnCpuMs, answers } = await longestTurn(() => reconciler.reconcileAll());
    expect(recorded).toHaveBeenCalledTimes(SEATS);
    expect(recorded.mock.calls.map(([, verdict]) => verdict.verdict)).toEqual(Array.from({ length: SEATS }, () => "verified"));
    expect(answers).toBeGreaterThan(0);
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("while one seat's Claude is looked for, as the accept-setting watch does for each seat", async () => {
    const { turnCpuMs, result } = await longestTurn(() => observeClaudePaneRuntime({ target: "%4", tmux: { getPanePid: paneOf }, listProcesses: () => busyHost() }));
    expect(result?.process.pid).toBe(shellPid(4) + 1);
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("while the table is listed", async () => {
    const table = stubOf<ProcessTable>({
      listLineage: () => Promise.resolve(busyHost().map((row) => ({ ...row, pgid: row.pgid ?? 0, tpgid: row.tpgid ?? 0, executableName: row.executableName ?? "", startedAt: must(parsePsLstart(STARTED)) }))),
      executablePathsOf: () => Promise.resolve(new Map()),
    });
    const { turnCpuMs, result } = await longestTurn(() => listNativeProcesses(table));
    expect(result).toHaveLength(SEATS * 2 + COMPILERS);
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  // A seat that runs the build itself has the compilers beneath its own pane.
  it.each(["claude-code", "codex"] as const)("while a pane that runs the build is searched for %s", async (runtime) => {
    const rows = [...compilers(shellPid(0)), ...busyHost().slice(0, 1)];
    const { turnCpuMs, result } = await longestTurn(() => nativePaneOccupancy(runtime, { target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => rows }));
    expect(result).toBe("absent");
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("while a pane that runs the build is searched for a resumed conversation", async () => {
    const { turnCpuMs, result } = await longestTurn(() => findExactNativeResumeProcess(busyHost(shellPid(0)), shellPid(0), "claude-code", "a-token-no-process-names"));
    expect(result).toBeNull();
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });
});

// review-368 and 368b: a build run by the seat itself. Every compiler is beneath the agent, in its foreground group, as many and as long as the reviewer had them (a table
// may be 256 MB). The name of a runtime, or the conversation looked for, in the path of every source file must cost no more than a neutral path does.
// 368c: nor may an early word of a compiler that is the name of a runtime: a module, a define.
describe.each([
  ["in app", "app", ""], ["in claude-project", "claude-project", ""], ["in codex-project", "codex-project", ""], ["in a folder of the conversation", `sessions/${token(0)}`, ""],
  ["a module named app", "app", "-module-name app "], ["a module named claude", "app", "-module-name claude "], ["with a define named claude", "app", "-D claude "],
  ["a module named codex", "app", "-module-name codex "],
])("the daemon answers /healthz while it reads what runs beneath a seat that builds %s", (_name, folder, early) => {
  const names = (runtime: string) => early.includes(runtime);
  const SOURCE = `/Users/me/Code/${folder}/Sources/Feature/SomeLongViewModelName.swift `;
  const lineOf = (length: number) => SOURCE.repeat(Math.ceil(length / SOURCE.length)).slice(0, length);
  const shell: NativeProcessRow = { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, executableName: "zsh", command: "-zsh", startedAt: STARTED };
  const agent = (command: string, executableName: string): NativeProcessRow => ({ pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, executableName, command, startedAt: STARTED });
  const build = (program: string, count: number, length: number): NativeProcessRow[] => {
    // One string for all of them: 300 of their own are 120 MB, and collecting those would count as time of the reader.
    const command = `${program} ${program === "node" ? "/opt/tools/compile.js " : ""}${early}${lineOf(length)}`;
    return Array.from({ length: count }, (_, i) => (
      { pid: 50_000 + i, ppid: 1001, pgid: 1001, tpgid: 1001, executableName: program, command, startedAt: STARTED }));
  };
  const old = "an-older-conversation";
  const rotation = { token: old, process: { pid: 1001, startedAt: processStart(STARTED) } };
  const claudeLine = `claude --resume ${old}`;

  it.each([["swift-frontend", 403_260], ["node", 501_552]] as const)("a resume check of a Claude that moved to another conversation, over 300 %s children", async (program, length) => {
    const rows = [shell, agent(claudeLine, "claude"), ...build(program, 300, length)];
    const { turnCpuMs, result } = await longestTurn(() => findExactNativeResumeProcess(rows, 1000, "claude-code", token(0), rotation));
    // Any argument of a Node child that is claude has always refused this proof.
    expect(result?.pid ?? null).toBe(program === "node" && names("claude") ? null : 1001);
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("a resume check that finds no process of the conversation", async () => {
    const rows = [shell, agent(claudeLine, "claude"), ...build("swift-frontend", 300, 403_260)];
    const { turnCpuMs, result } = await longestTurn(() => findExactNativeResumeProcess(rows, 1000, "claude-code", token(0)));
    expect(result).toBeNull();
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("the search for the Codex processes of a pane, over 500 children", async () => {
    const rows = [shell, agent("node '/opt/bin/codex' resume", "node"), ...build("swift-frontend", 500, 403_260)];
    const { turnCpuMs, result } = await longestTurn(() => findCodexDescendantPids(rows, 1000));
    // Any word that is codex has always made a process one of these.
    expect(result).toHaveLength(names("codex") ? 501 : 1);
    expect(result).toContain(1001);
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("the search for the conversation a pane's Claude was launched with", async () => {
    const rows = [shell, agent(`/opt/bin/claude --session-id ${token(1)}`, "claude"), ...build("swift-frontend", 300, 403_260)];
    const { turnCpuMs, result } = await longestTurn(() => paneClaudeSessionIdArgument("s0", { getPanePid: () => Promise.resolve(1000), listProcesses: () => Promise.resolve(rows.map(({ pid, ppid, command }) => ({ pid, ppid, command }))) }));
    expect(result).toEqual({ ok: true, id: token(1) });
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it.each(["swift-frontend", "node"])("the relaunch check of the agent's children, over 300 %s children", async (program) => {
    const { turnCpuMs, result } = await longestTurn(() => judgeChildren([shell, agent(claudeLine, "claude"), ...build(program, 300, 403_260)], 1000, [], "claude-code"));
    expect(result.verdict).toBe("held");
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it.each(["claude-code", "codex"] as const)("whether the pane holds a %s", async (runtime) => {
    const rows = [shell, ...build("swift-frontend", 300, 403_260).map((row) => ({ ...row, ppid: 1000 }))];
    const { turnCpuMs, result } = await longestTurn(() => nativePaneOccupancy(runtime, { target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => rows }));
    // This loose test has always taken a second or third word that holds the name for the runtime.
    const name = runtime === "codex" ? "codex" : "claude";
    expect(result).toBe(names(name) || folder.includes(name) ? "present" : "absent");
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("the programs of the pane's foreground group", async () => {
    const listing = build("swift-frontend", 300, 403_260).map((row) => `1001 1001 ${row.executableName ?? ""} ${row.command}`).join("\n");
    const { turnCpuMs, result } = await longestTurn(() => parseForegroundGroup(listing, 1001));
    expect(result).toHaveLength(300);
    expect(result[0]).toEqual({ name: "swift-frontend", argv0: "swift-frontend" });
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });
});

describe("a command line read only as far as it is needed is still split the same way", () => {
  // A seat with inline settings has a line of 15,000 characters and more; its conversation stands after them.
  it("an agent whose own line is far longer than a head is still read whole", async () => {
    const long = "x".repeat(20_000);
    const claude = pane(`claude --settings {"note":"${long}"} --resume ${token(0)}`);
    expect(findExactNativeResumeProcess(claude, 1000, "claude-code", token(0))?.pid).toBe(1001);
    expect((await verifyClaudePaneProcess({ target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => claude, expectedToken: token(0) }))?.process.pid).toBe(1001);
    const codex = pane(`codex -c note=${long} resume ${token(0)}`).map((row) => row.pid === 1001 ? { ...row, executableName: "codex" } : row);
    expect(findExactNativeResumeProcess(codex, 1000, "codex", token(0))?.pid).toBe(1001);
  });

  it.each([
    ["/bin/sh /shim/claude", "sh"], ["node --no-warnings /opt/bin/claude", "node"], ["node --import ./a.mjs /opt/bin/claude", "node"], ["bash -c claude", "bash"],
  ])("a Claude started as %s with a line far longer than a head is still read whole", (start, executableName) => {
    const line = `${start} --settings {"note":"${"x".repeat(20_000)}"} --resume ${token(0)}`;
    const rows = pane(line).map((row) => row.pid === 1001 ? { ...row, executableName } : row);
    expect(findExactNativeResumeProcess(rows, 1000, "claude-code", token(0))?.pid).toBe(1001);
  });

  it.each([
    ["claude --resume x", true], ["/opt/bin/claude", true], ["\"claude\" -p", true], ["", false],
    ["node /opt/bin/claude", true], ["node --no-warnings /opt/bin/claude", true], ["node -r ./a.cjs /opt/bin/claude", true], ["node --max-old-space-size=8 /opt/bin/claude", true],
    ["bun run claude", true], ["node run claude", false], ["python3 run claude", false], ["python3 -c claude", false], ["python3.12 -u /opt/bin/claude", true], ["/bin/sh /shim/claude", true], ["bash -lc claude", true],
    // Not the program, whatever else the line holds.
    ["swift-frontend -module-name claude a.swift", false], ["cc -D claude a.c", false], ["cc claude", false], ["env claude", false],
    ["node build.js claude", false], ["node build.js -D claude", false], ["bash build.sh claude", false], ["node -r /opt/bin/claude relay.js", false],
    // The word may be the value of an option not known here, so the line is searched to its head only.
    ["node --title claude relay.js", false], ["node --max-old-space-size 8192 /opt/bin/claude", false],
  ])("%s runs claude: %s", (command, runs) => {
    expect(runsProgram(command, (word) => word.split("/").pop() === "claude")).toBe(runs);
  });

  // What bash 5.2, dash and zsh did with each form, asked of them with a stand-in named claude on the path (2026-12-24); command-head-shells.test.ts asks them again.
  it.each([
    ["-c claude", true], ["-c -- claude", true], ["-c - claude", true], ["-c -x claude", true], ["-c +x claude", true], ["-c -o pipefail claude", true], ["-c claude x", true],
    ["-xc claude", true], ["-lc claude", true], ["-ec claude", true], ["-cx claude", true], ["-e -c claude", true], ["+x -c claude", true], ["-o pipefail -c claude", true],
    ["-euo pipefail -c claude", true], ["-s -c claude", true], ["-c -s claude", true], ["-sc claude", true],
    // After another option bash reads a long one as letters.
    ["-c -help claude", true],
    ["/shim/claude", true], ["-- /shim/claude", true], ["- claude", true], ["-x /shim/claude", true], ["-o pipefail /shim/claude", true],
    // Another program, whatever comes after it; and a shell that reads its commands from its input.
    ["-c run claude", false], ["run /shim/claude", false], ["-c echo claude", false], ["-- -x claude", false], ["-o claude build.sh", false], ["-s claude", false], ["-c", false], ["", false],
    // This one does come to claude in the end. Only the first program of a command string counts (the threat line of the unit), so its line is read to the head only.
    ["-c cd /x && claude", false],
  ])("a shell given %s runs claude: %s", (given, runs) => {
    for (const shell of ["bash", "/bin/sh", "dash", "zsh"]) expect(runsProgram(`${shell} ${given}`, (word) => word.split("/").pop() === "claude"), shell).toBe(runs);
  });

  it.each(["-O extglob -c claude", "+O extglob -c claude", "--norc -c claude", "--rcfile /dev/null -c claude", "-O extglob /shim/claude"])("bash, also as sh, given %s runs claude", (given) => {
    for (const shell of ["bash", "/bin/sh"]) expect(runsProgram(shell + " " + given, (word) => word.split("/").pop() === "claude"), shell).toBe(true);
  });

  it.each(["app", "claude"])("300 shells that run another program, with the word %s after it, are read to their head only", async (word) => {
    const rows = [...pane("claude --resume old"), ...Array.from({ length: 300 }, (_, i): NativeProcessRow => (
      { pid: 50_000 + i, ppid: 1001, pgid: 1001, tpgid: 1001, executableName: "bash", command: `bash -c run ${word} ${COMPILE}`, startedAt: STARTED }))];
    const { turnCpuMs, result } = await longestTurn(() => findExactNativeResumeProcess(rows, 1000, "claude-code", token(0)));
    expect(result).toBeNull();
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it("the head of a line is its first whole words, and half of a path names nothing", () => {
    const fits = "a".repeat(COMMAND_HEAD_CHARS - 2) + " b";
    expect(commandHead(fits)).toBe(fits);
    const opt = "-" + "o".repeat(COMMAND_HEAD_CHARS - 13);
    const cut = `node ${opt} /claude-project/build.js`;
    expect(cut.slice(0, COMMAND_HEAD_CHARS)).toBe(`node ${opt} /claude`.slice(0, COMMAND_HEAD_CHARS));
    expect(commandHead(cut).trim()).toBe(`node ${opt}`);
    expect(commandHead("z".repeat(COMMAND_HEAD_CHARS + 1))).toBe("");
  });

  it("a program named only after the head of a line is not seen: the price of a bound", () => {
    const options = "--require=./a.cjs ".repeat(Math.ceil(COMMAND_HEAD_CHARS / 18));
    const beneath = (command: string): NativeProcessRow[] => [...pane("claude --resume old"), { pid: 1002, ppid: 1001, pgid: 1001, tpgid: 1001, executableName: "node", command, startedAt: STARTED }];
    const rotation = { token: "old", process: { pid: 1001, startedAt: processStart(STARTED) } };
    const resumed = (command: string) => findExactNativeResumeProcess(beneath(command), 1000, "claude-code", token(0), rotation)?.pid ?? null;
    expect(resumed("node --no-warnings /opt/bin/claude")).toBeNull();
    expect(resumed(`node ${options}/opt/bin/claude`)).toBe(1001);
  });

  it("a word that opens like a settings object does not make a reader of the first words read on", async () => {
    const line = "cc \"{" + COMPILE;
    const rows = [{ pid: 1000, ppid: 1, command: "-zsh" }, ...Array.from({ length: 300 }, (_, i) => ({ pid: 50_000 + i, ppid: 1000, command: line }))];
    const { turnCpuMs, result } = await longestTurn(() => nativePaneOccupancy("codex", { target: "%0", tmux: { getPanePid: paneOf }, listProcesses: () => rows }));
    expect(result).toBe("absent");
    expect(turnCpuMs).toBeLessThan(HEALTHZ_RESPONSIVENESS_BUDGET_MS);
  });

  it.each([
    ["node --import tsx ./tools/relay.mjs", "clear"],
    ["node -r ./preload.cjs --no-warnings /opt/tools/relay.mjs a.js", "clear"],
    ["uv run relay.mjs", "clear"],
    ["node ./other.mjs relay.mjs", "held"],
    ["cc relay.mjs", "held"],
  ])("the relaunch check finds the program of %s after its options, and calls the agent's children %s", (command, verdict) => {
    const rows = pane("claude").concat({ pid: 1002, ppid: 1001, pgid: 1001, tpgid: 1001, command, startedAt: STARTED });
    expect(judgeChildren(rows, 1000, [], "claude-code", { ...DEFAULT_RELAUNCH_CHECK_SETTINGS, ignoreChildren: ["relay.mjs"] }).verdict).toBe(verdict);
  });

  it.each([
    ["node /opt/bin/CLAUDE --resume other", null],
    ["node /opt/node_modules/@anthropic-ai/claude-code/cli.js", null],
    ["node /srv/claude-notes/build.js", 1000],
    ["node /srv/build.js", 1000],
  ])("a Claude that moved to another conversation, with %s beneath it, resolves to %s", (command, expected) => {
    const rotated: NativeProcessRow = { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1000, executableName: "claude", command: "claude --resume old", startedAt: STARTED };
    const beneath: NativeProcessRow = { pid: 1001, ppid: 1000, pgid: 1000, tpgid: 1000, executableName: "node", command, startedAt: STARTED };
    const rotation = { token: "old", process: { pid: 1000, startedAt: processStart(STARTED) } };
    expect(findExactNativeResumeProcess([rotated, beneath], 1000, "claude-code", token(0), rotation)?.pid ?? null).toBe(expected);
  });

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
