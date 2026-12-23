// OF-220: a process's stored start names the second it TRULY began in. `ps -o lstart=` on Linux can name a second up to two
// before (btime is whole seconds, ps cuts again), and every reader of a stored start assumes the true start lies in
// [L, L+1) s. These tests drive the REAL listers against a hermetic `ps` that reads early, with a fake boot clock that knows
// the truth, and carry the production consequence through the real Codex log gate: a row a retired occupant of a reused pid
// wrote inside the margin must not become the new process's thread.
// The dates are 2031, away from wall clock, so a clock-reading mutant cannot hide behind "now".

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listNativeProcesses } from "../src/domain/native-process-lineage.js";
import { defaultListProcessesStrict } from "../src/domain/resume-metadata-refresher.js";
import { CodexThreadIdResolver, minTsOfProcessStartStamp } from "../src/domain/codex-thread-id.js";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { isClaudeSidecarFromEarlierProcess } from "../src/domain/resume-token-capture.js";
import { readNativeEffort } from "../src/domain/seat-effort.js";
import { readNodeTranscriptTail } from "../src/adapters/node-seat-effort-reader.js";
import {
  clockStartForPsStart, installProcessStartClock,
  dateProcessStarts, matchObservedProcess, sameProcessIdentity, withTrueStartTimes, type ObservedProcess, type ProcessStartClock,
} from "../src/domain/process-start-clock.js";
import { processStart } from "../src/adapters/native-inbox-os.js";
import { LinuxProcStartClock, createProcessStartClock } from "../src/adapters/linux-proc-start-clock.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { must } from "./helpers/must.js";
import { instantOfProcessStartStamp, processStartInstantOrNull, processStartStampOf } from "../src/domain/process-start-stamp.js";
import { parsePsLstart } from "../src/adapters/ps-lstart.js";
import { processStartInstant, processStartInstantOfText } from "./helpers/process-start-instant.js";

// What `ps` printed: it reads one whole second (here: more) before the true start, as it does on Sparky after its reboot.
const PS_SAYS = "Tue Jul 15 09:30:10 2031";
const PS_SECOND_MS = new Date(2031, 6, 15, 9, 30, 10).getTime();
// What the kernel knows: the process began 1.4 s after the second ps named, in the next one.
const TRUE_START_MS = PS_SECOND_MS + 1_400;
const TRUE_SECOND = "Tue Jul 15 09:30:11 2031";

let scratch: string | undefined;
afterEach(() => {
  installProcessStartClock(null);
  vi.unstubAllEnvs();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function clockOf(starts: Record<number, number>): ProcessStartClock {
  return { startedAtMs: (pids) => Promise.resolve(new Map(pids.filter((p) => p in starts).map((p) => [p, must(starts[p])]))) };
}

function installEarlyPs(): void {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "of220-ps-"));
  fs.writeFileSync(path.join(scratch, "ps"), [
    "#!/bin/sh",
    'case "$2" in',
    `  lstart=) printf '%s\\n' "${PS_SAYS}" ;;`,
    `  *ucomm*) printf '%s\\n' "PID PPID PGID TPGID UCOMM STARTED COMMAND" "101 1 101 101 codex ${PS_SAYS} codex resume tok-1" "102 1 102 102 codex ${PS_SAYS} codex" "103 1 103 103 zsh ${PS_SAYS} -zsh" ;;`,
    `  *) printf '%s\\n' "PID PPID STARTED COMMAND" "101 1 ${PS_SAYS} codex resume tok-1" "102 1 ${PS_SAYS} codex" "103 1 ${PS_SAYS} -zsh" ;;`,
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  vi.stubEnv("PATH", scratch);
}

const LISTERS = [["listNativeProcesses", () => listNativeProcesses(createNodeProcessTable())], ["defaultListProcessesStrict", () => defaultListProcessesStrict(createNodeProcessTable())]] as const;

describe.each(LISTERS)("%s dates a process by the boot clock", (_name, list) => {
  it("names the second the process truly began in, not the earlier one ps read", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ 101: TRUE_START_MS }));
    const rows = await list();
    expect(must(rows.find((r) => r.pid === 101)).startedAt).toBe(TRUE_SECOND);
  });

  it("keeps ps's start for a pid the clock cannot date, and for every pid when there is no clock", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ 101: TRUE_START_MS }));
    const dated = await list();
    expect(dated.map((r) => [r.pid, r.startedAt])).toEqual([[101, TRUE_SECOND], [102, PS_SAYS], [103, PS_SAYS]]);
    installProcessStartClock(null);
    expect((await list()).map((r) => [r.pid, r.startedAt])).toEqual([[101, PS_SAYS], [102, PS_SAYS], [103, PS_SAYS]]);
  });

  it("keeps ps's start when the clock fails", async () => {
    installEarlyPs();
    installProcessStartClock({ startedAtMs: () => Promise.reject(new Error("proc unreadable")) });
    expect((await list()).map((r) => [r.pid, r.startedAt])).toEqual([[101, PS_SAYS], [102, PS_SAYS], [103, PS_SAYS]]);
  });

  it("does not date a pid the clock read as a newcomer (reused between the ps read and the clock read)", async () => {
    installEarlyPs();
    // 9 s after the second ps named: a different process now holds pid 102. Two and a half seconds before it: not this one either.
    installProcessStartClock(clockOf({ 102: PS_SECOND_MS + 9_000, 103: PS_SECOND_MS - 2_500 }));
    const rows = await list();
    expect(must(rows.find((r) => r.pid === 102)).startedAt).toBe(PS_SAYS);
    expect(must(rows.find((r) => r.pid === 103)).startedAt).toBe(PS_SAYS);
  });

  it("agrees between the two listers on the same process", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ 101: TRUE_START_MS }));
    expect(must((await listNativeProcesses(createNodeProcessTable())).find((r) => r.pid === 101)).startedAt)
      .toBe(must((await defaultListProcessesStrict(createNodeProcessTable())).find((r) => r.pid === 101)).startedAt);
  });
});

describe("the clock's reading is accepted only as the same process", () => {
  it("accepts [ps second, ps second + 2 s) and nothing outside it", () => {
    const L = processStartInstant(PS_SECOND_MS);
    expect(clockStartForPsStart(L, L + 1_999)).toBe(L + 1_999);
    expect(clockStartForPsStart(L, L)).toBe(L);
    expect(clockStartForPsStart(L, L + 2_049)).toBe(L + 2_049); // literals: a pin must not import the bound it pins
    expect(clockStartForPsStart(L, L + 2_050)).toBeNull();
    expect(clockStartForPsStart(L, L - 100)).toBeNull();
    expect(clockStartForPsStart(L, undefined)).toBeNull();
    expect(processStartInstantOrNull(Number.NaN)).toBeNull(); // a start the OS did not date never reaches the clock
  });

  it("writes and reads back a start stamp in the layout ps prints (day padded to two columns)", () => {
    expect(processStartStampOf(processStartInstant(new Date(2031, 6, 5, 9, 3, 7, 999).getTime()))).toBe("Sat Jul  5 09:03:07 2031");
    expect(processStartInstantOrNull(Number.NaN)).toBeNull();
    expect(processStartInstantOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(instantOfProcessStartStamp("Sat Jul  5 09:03:07 2031")).toBe(new Date(2031, 6, 5, 9, 3, 7).getTime());
    expect(parsePsLstart("Sat Jul  5 09:03:07 2031")).toBe(new Date(2031, 6, 5, 9, 3, 7).getTime());
    expect(instantOfProcessStartStamp("not a date")).toBeNull();
    expect(parsePsLstart("not a date")).toBeNull();
    expect(minTsOfProcessStartStamp("not a date")).toBeUndefined();
  });

  it("with no clock installed returns the rows untouched", async () => {
    const rows = [{ pid: 1, startedAt: processStartInstantOfText(PS_SAYS) }];
    expect(await withTrueStartTimes(rows)).toBe(rows);
  });
});

describe("where a start came from, and what two looks prove (workspaces-9oyay, review-365b F2)", () => {
  const PS_ROW = () => ({ pid: 101, startedAt: processStartInstantOfText(PS_SAYS) });
  const seen = (second: number, startIsPsFallback: boolean, pid = 10): ObservedProcess => ({ pid, startIsPsFallback, startedAt: processStartStampOf(processStartInstant(PS_SECOND_MS + second * 1_000)) });

  it("a start is a fallback only when an installed clock could not date that process", async () => {
    const source = async () => (await dateProcessStarts([PS_ROW()])).map(({ row, psFallback }) => [processStartStampOf(row.startedAt), psFallback]);
    expect(await source()).toEqual([[PS_SAYS, false]]); // no clock on this host: ps is right
    installProcessStartClock(clockOf({ 101: TRUE_START_MS }));
    expect(await source()).toEqual([[TRUE_SECOND, false]]);
    installProcessStartClock(clockOf({}));
    expect(await source()).toEqual([[PS_SAYS, true]]);
    installProcessStartClock({ startedAtMs: () => Promise.reject(new Error("no /proc")) });
    expect(await source()).toEqual([[PS_SAYS, true]]);
  });

  it("the lister marks those rows, and only those", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ 101: TRUE_START_MS }));
    const rows = await listNativeProcesses(createNodeProcessTable());
    expect(must(rows.find((r) => r.pid === 101))).not.toHaveProperty("startIsPsFallback");
    expect(must(rows.find((r) => r.pid === 102)).startIsPsFallback).toBe(true);
  });

  it.each<[string, ObservedProcess, ObservedProcess, ReturnType<typeof matchObservedProcess>]>([
    ["two clock starts in one second", seen(5, false), seen(5, false), "same"],
    ["two clock starts one second apart", seen(5, false), seen(6, false), "other"],
    ["two clock starts two seconds apart", seen(5, false), seen(7, false), "other"],
    ["the clock after ps by two seconds", seen(5, true), seen(7, false), "undetermined"],
    ["the clock after ps by three seconds", seen(5, true), seen(8, false), "other"],
    ["the clock before ps by one second, the read error", seen(6, false), seen(7, true), "undetermined"],
    ["the clock before ps by two seconds", seen(5, false), seen(7, true), "other"],
    ["one second, from both sources", seen(5, false), seen(5, true), "undetermined"],
    ["two ps starts in one second", seen(5, true), seen(5, true), "undetermined"],
    ["two ps starts one second apart", seen(5, true), seen(6, true), "other"],
    ["another pid", seen(5, false, 10), seen(5, false, 11), "other"],
  ])("%s: %#", (_what, known, now, verdict) => {
    expect(matchObservedProcess(known, now)).toBe(verdict);
  });
});

describe("what a start time 1 s early would have attributed to a reused pid", () => {
  // A pid is reused: the retired occupant logged a Codex row at 09:30:11.2, then the new process began at 09:30:11.4.
  // ps named 09:30:10, so the gate `ts > second(ps)` let the retired occupant's row through as the new process's thread.
  const PID = 101;
  const RETIRED_ROW_TS = Math.floor(PS_SECOND_MS / 1000) + 1; // 09:30:11, inside the true start's second, before the start
  const CURRENT_ROW_TS = Math.floor(PS_SECOND_MS / 1000) + 2;

  const homes: string[] = [];
  afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });

  /** A Codex home with the retired occupant's row, and the new process's own row when asked. */
  function codexHome(withCurrentRow: boolean): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "of220-codex-"));
    homes.push(home);
    const logs = new Database(path.join(home, "logs_2.sqlite"));
    logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
    const state = new Database(path.join(home, "state_5.sqlite"));
    state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
    for (const id of ["retired-thread", "current-thread"]) state.prepare("INSERT INTO threads VALUES (?,?,?)").run(id, "cli", `${home}/${id}.jsonl`);
    const insert = logs.prepare("INSERT INTO logs (ts,ts_nanos,process_uuid,thread_id) VALUES (?,0,?,?)");
    insert.run(RETIRED_ROW_TS, `pid:${String(PID)}:native-process`, "retired-thread");
    if (withCurrentRow) insert.run(CURRENT_ROW_TS, `pid:${String(PID)}:native-process`, "current-thread");
    logs.close(); state.close();
    return home;
  }

  it("does not hand the retired occupant's thread to the new process", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ [PID]: TRUE_START_MS }));
    const identity = must(must((await listNativeProcesses(createNodeProcessTable())).find((r) => r.pid === PID)).startedAt);
    expect(await new CodexThreadIdResolver({ host: fixedHostEnvironment(), codexHome: codexHome(false), logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock }).resolve(PID, identity)).toBeUndefined();
  });

  it("still resolves the new process's own thread, written after its true start", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ [PID]: TRUE_START_MS }));
    const identity = must(must((await listNativeProcesses(createNodeProcessTable())).find((r) => r.pid === PID)).startedAt);
    expect(minTsOfProcessStartStamp(identity)).toBe(Math.floor(TRUE_START_MS / 1000));
    expect(await new CodexThreadIdResolver({ host: fixedHostEnvironment(), codexHome: codexHome(true), logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock }).resolve(PID, identity)).toBe("current-thread");
  });

  it("gates a transcript turn and a status-line sample against the true start", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ [PID]: TRUE_START_MS }));
    const identity = must(must((await listNativeProcesses(createNodeProcessTable())).find((r) => r.pid === PID)).startedAt);
    // A sample taken at 09:30:10.5 predates the true start (09:30:11.4): an earlier process's.
    const sampledAt = new Date(PS_SECOND_MS + 500).toISOString();
    expect(await isClaudeSidecarFromEarlierProcess(sampledAt, mintSessionName("s"), () => Promise.resolve(identity))).toBe(true);

    scratch ??= fs.mkdtempSync(path.join(os.tmpdir(), "of220-effort-"));
    const transcript = path.join(scratch, "t.jsonl");
    const turn = (at: number) => JSON.stringify({ type: "assistant", effort: "high", timestamp: new Date(at).toISOString() });
    fs.writeFileSync(transcript, `${turn(PS_SECOND_MS + 500)}\n`);
    expect(readNativeEffort("claude-code", transcript, identity, readNodeTranscriptTail).state).toBe("not_verified");
    fs.writeFileSync(transcript, `${turn(TRUE_START_MS + 100)}\n`);
    expect(readNativeEffort("claude-code", transcript, identity, readNodeTranscriptTail).state).toBe("observed");
  });
});

describe("the deployed entrypoint", () => {
  it("installs the platform's clock before it builds the daemon (packages/daemon/src/index.ts constructs it; nothing else does)", () => {
    const text = fs.readFileSync(path.join(import.meta.dirname, "../src/index.ts"), "utf8");
    // OF-230: the clock is given the file that keeps its boot instant, in the daemon's state directory.
    const install = text.indexOf("installProcessStartClock(createProcessStartClock(process.platform, new FileBootInstantStore(path.join(OPENRIG_HOME, BOOT_INSTANT_FILE))));");
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(text.indexOf("await createDaemon({"));
  });
});

describe("processStart (the native inbox's Date) uses the boot clock too", () => {
  it("returns the kernel's start when it is the same process, ps's when it is not", async () => {
    installEarlyPs();
    installProcessStartClock(clockOf({ 101: TRUE_START_MS, 102: PS_SECOND_MS + 9_000 }));
    expect(must(await processStart(101)).getTime()).toBe(TRUE_START_MS);
    expect(must(await processStart(102)).getTime()).toBe(PS_SECOND_MS);
    installProcessStartClock(null);
    expect(must(await processStart(101)).getTime()).toBe(PS_SECOND_MS);
  });
});

/**
 * workspaces-62j: the seconds a real spawn may be named, given the wall-clock readings taken just before and just after spawn().
 * With the Linux boot clock installed, a start is bootInstant + starttime ticks of 10 ms, and both are truncated: /proc/uptime to 10 ms
 * (so the boot instant reads up to 10 ms late) and starttime to whole ticks (up to 10 ms early). The clock may therefore date a start a
 * few ms after it really was, plus half of any scheduling gap around its uptime read (linux-proc-start-clock.ts, whose header says the
 * measurement "varies by about 10 ms"). A child spawned at x.996 can be named second x+1: seen once under a full-suite load (named
 * 1795109942000 after a spawn that returned at 1795109941996). Both ends allow the same read slack.
 */
const START_CLOCK_SLACK_MS = 100;
function spawnSecondBounds(before: number, after: number): { low: number; high: number } {
  return { low: Math.floor((before - START_CLOCK_SLACK_MS) / 1000) * 1000, high: after + START_CLOCK_SLACK_MS };
}

describe("the seconds a real spawn may be named (workspaces-62j)", () => {
  it("accepts the observed shape: a spawn that returned at x.996 named second x+1 (the boot clock dates a start a few ms late)", () => {
    const after = 1795109941996;
    const named = 1795109942000;
    const { low, high } = spawnSecondBounds(after - 3, after);
    expect(named).toBeGreaterThanOrEqual(low);
    expect(named).toBeLessThanOrEqual(high);
  });

  it("the Linux boot clock itself names the next second for a process that began 4 ms before it (the two 10 ms truncations)", async () => {
    const E = 1795109942000; // a second boundary
    const trueStart = E - 4; // the process began at x.996
    const boot = trueStart - 30_002; // it began 30.002 s after boot: starttime truncates to 3000 ticks (2 ms early)
    const readAt = boot + 100_009; // /proc/uptime read 100.009 s after boot prints "100.00" (9 ms truncated: the boot instant reads 9 ms late)
    const stat = `4242 (sleep) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 3000 1000000 100 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`;
    const clock = new LinuxProcStartClock({
      now: () => readAt,
      readText: (p: string) => {
        if (p === "/proc/uptime") return Promise.resolve("100.00 0");
        if (p === "/proc/4242/stat") return Promise.resolve(stat);
        return Promise.reject(new Error(`ENOENT ${p}`));
      },
    });
    const dated = must((await clock.startedAtMs([4242])).get(4242));
    expect(dated - trueStart).toBe(7); // 9 ms late boot instant, 2 ms early ticks
    expect(Math.floor(dated / 1000) * 1000).toBe(E); // the next second
    const { low, high } = spawnSecondBounds(trueStart - 1, trueStart);
    expect(Math.floor(dated / 1000) * 1000).toBeGreaterThanOrEqual(low);
    expect(Math.floor(dated / 1000) * 1000).toBeLessThanOrEqual(high);
  });
});

describe("real processes, real ps, the platform's own clock", () => {
  it("never names a second before the one the process was spawned in", async () => {
    installProcessStartClock(createProcessStartClock());
    const children: ReturnType<typeof spawn>[] = [];
    try {
      for (let i = 0; i < 12; i += 1) {
        const before = Date.now();
        const child = spawn("sleep", ["30"], { stdio: "ignore" });
        const after = Date.now();
        children.push(child);
        const row = (await listNativeProcesses(createNodeProcessTable())).find((r) => r.pid === child.pid);
        expect(row, "the spawned process is listed").toBeDefined();
        const named = instantOfProcessStartStamp(must(must(row).startedAt));
        // The process began between `before` and `after`; the second named must be that second, within the start clock's own error
        // (spawnSecondBounds: the same read slack at both ends; workspaces-62j).
        const { low, high } = spawnSecondBounds(before, after);
        expect(named).toBeGreaterThanOrEqual(low);
        expect(named).toBeLessThanOrEqual(high);
      }
    } finally {
      for (const child of children) child.kill("SIGKILL");
    }
  }, 60_000);
});

// OF-230: the same process may be named one second apart (a value stored under the old ps clock, or a boot instant re-measured a
// few ms differently). Same pid only; one second at most; and only where a boot clock is installed.
describe("sameProcessIdentity", () => {
  const T = "Tue Jul 15 09:30:10 2031";
  const sec = (n: number) => `Tue Jul 15 09:30:${String(10 + n).padStart(2, "0")} 2031`;
  afterEach(() => { installProcessStartClock(null); });

  it("with a boot clock: the same pid within one second either way is one process", () => {
    installProcessStartClock(clockOf({}));
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 7, startedAt: T })).toBe(true);
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 7, startedAt: sec(1) })).toBe(true);
    expect(sameProcessIdentity({ pid: 7, startedAt: sec(1) }, { pid: 7, startedAt: T })).toBe(true);
  });
  it("with a boot clock: two seconds apart is a different process on a reused pid", () => {
    installProcessStartClock(clockOf({}));
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 7, startedAt: sec(2) })).toBe(false);
    expect(sameProcessIdentity({ pid: 7, startedAt: sec(2) }, { pid: 7, startedAt: T })).toBe(false);
  });
  it("another pid is never the same process, at any start", () => {
    installProcessStartClock(clockOf({}));
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 8, startedAt: T })).toBe(false);
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 8, startedAt: sec(1) })).toBe(false);
    expect(sameProcessIdentity({ pid: null, startedAt: T }, { pid: null, startedAt: T })).toBe(false);
  });
  it("an unknown or unparseable start never matches a known one", () => {
    installProcessStartClock(clockOf({}));
    expect(sameProcessIdentity({ pid: 7, startedAt: null }, { pid: 7, startedAt: null })).toBe(true);
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 7 })).toBe(false);
    expect(sameProcessIdentity({ pid: 7, startedAt: "garbage" }, { pid: 7, startedAt: T })).toBe(false);
    expect(sameProcessIdentity({ pid: 7, startedAt: "garbage" }, { pid: 7, startedAt: "garbage" })).toBe(true);
  });
  it("without a boot clock (macOS, where ps is deterministic) the comparison is exact", () => {
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 7, startedAt: T })).toBe(true);
    expect(sameProcessIdentity({ pid: 7, startedAt: T }, { pid: 7, startedAt: sec(1) })).toBe(false);
  });
});
