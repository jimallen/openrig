// workspaces-9oyay: the watch that finds a running Claude seat launched without the accept setting before any message is sent to it. The rules, over
// in-memory ports; the daemon wiring is in accept-setting-watch-daemon.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCEPT_SETTING_PASS_MS, AcceptSettingWatch, type LacksSettingNote, type SeatClaude } from "../src/domain/seat-messaging/accept-setting-watch.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import type { ObservedProcess } from "../src/domain/process-start-clock.js";
import { processStartStampOrNull } from "../src/domain/process-start-stamp.js";
import { rigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

const RIG = rigId("rig-1");
const HUMAN = "human@kernel";
const COS = "exec-cos@r";
const DEV = "dev@r";
const process = (pid: number, started = "Tue Mar  4 09:00:00 2031", startIsPsFallback = false): ObservedProcess => ({ pid, startedAt: must(processStartStampOrNull(started)), startIsPsFallback });

let panes: SeatClaude[];
let args: Map<number, string>;
let asked: number[][];
let enabled: boolean;
let chief: string | null;
let told: LacksSettingNote[];
let refusing: Set<string>;
let logged: string[];
let unreadable: boolean;
let panesUnreadable: boolean;
let looks: number;

const seat = (name: string, at: ObservedProcess | null): SeatClaude => ({ seat: name, rigId: RIG, process: at });
function watch(): AcceptSettingWatch {
  return new AcceptSettingWatch({
    claudes: {
      inPanes: () => { looks++; return panesUnreadable ? Promise.reject(new Error("no inventory")) : Promise.resolve(panes); },
      argumentsOf: (pids) => { asked.push([...pids]); return unreadable ? Promise.reject(new Error("ps failed")) : Promise.resolve(args); },
    },
    timers: nodeTimerPort, enabled: () => enabled, accepts: (text) => text.includes("ACCEPT"), human: HUMAN, chiefOfStaff: () => chief,
    teller: { tellLacksSetting: (note) => { if (refusing.has(note.destination)) return Promise.reject(new Error("queue closed")); told.push(note); return Promise.resolve(); } },
    log: (line) => { logged.push(line); },
  });
}

beforeEach(() => {
  panes = [seat(DEV, process(10))]; args = new Map([[10, "claude"], [11, "claude ACCEPT"], [12, "claude"]]);
  asked = []; enabled = true; chief = COS; told = []; refusing = new Set(); logged = []; unreadable = false; panesUnreadable = false; looks = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe("a Claude launched without the accept setting", () => {
  it("is reported on the second pass that sees it, once, to the rig's Chief of Staff and the human", async () => {
    const w = watch();
    await w.pass();
    expect([w.lacksSetting(DEV), told]).toEqual([false, []]);
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    await w.pass();
    expect(told).toEqual([
      { seat: DEV, process: process(10), destination: COS, toHuman: false },
      { seat: DEV, process: process(10), destination: HUMAN, toHuman: true },
    ]);
  });

  it.each([["the seat is the Chief of Staff itself", COS, COS], ["the rig has no Chief of Staff", DEV, null]])("only the human is told when %s", async (_why, name, chiefSeat) => {
    chief = chiefSeat; panes = [seat(name, process(10))];
    const w = watch();
    await w.pass(); await w.pass();
    expect(told.map((note) => note.destination)).toEqual([HUMAN]);
  });

  it("a notice that could not be carried is tried again, and does not stop the other one", async () => {
    refusing.add(COS);
    const w = watch();
    await w.pass(); await w.pass();
    expect(told.map((note) => note.destination)).toEqual([HUMAN]);
    expect(logged).toEqual(["seat dev@r: telling exec-cos@r that its Claude lacks the accept setting failed: queue closed"]);
    refusing.clear();
    await w.pass();
    expect(told.map((note) => note.destination)).toEqual([HUMAN, COS]);
  });

  it("a relaunch with the setting clears it at the next pass", async () => {
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, process(11))];
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
  });

  it("another process without it is judged for itself, and told again", async () => {
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, process(12))];
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
    await w.pass();
    expect(told.map((note) => note.process.pid)).toEqual([10, 10, 12, 12]);
  });
});

describe("what is never reported", () => {
  it("a Claude that carries the setting", async () => {
    panes = [seat(DEV, process(11))];
    const w = watch();
    await w.pass(); await w.pass(); await w.pass();
    expect([w.lacksSetting(DEV), told]).toEqual([false, []]);
  });

  it("short claude commands that differ from pass to pass", async () => {
    const w = watch();
    for (const pid of [10, 12, 10, 12]) { panes = [seat(DEV, process(pid))]; await w.pass(); }
    expect([w.lacksSetting(DEV), told]).toEqual([false, []]);
    expect(asked).toEqual([[10], [12], [10], [12]]); // one that left the panes is forgotten
  });

  it("a pane whose Claude could not be told, and a process whose arguments were not there", async () => {
    panes = [seat(DEV, null), seat(COS, process(99))];
    const w = watch();
    await w.pass(); await w.pass(); await w.pass();
    expect([w.lacksSetting(DEV), w.lacksSetting(COS), told]).toEqual([false, false, []]);
    expect(asked).toEqual([[99], [99], [99]]); // no verdict was kept, so it is asked again
  });

  it("anything while the arguments cannot be read; the pass says so and does not throw, and a later one judges", async () => {
    unreadable = true;
    const w = watch();
    await expect(w.pass()).resolves.toBeUndefined();
    await w.pass();
    expect([w.lacksSetting(DEV), told]).toEqual([false, []]);
    expect(logged[0]).toBe("accept setting: the arguments of 1 process(es) could not be read: ps failed");
    unreadable = false;
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
  });

  it("anything while native delivery is off: nothing is even looked at", async () => {
    enabled = false;
    const w = watch();
    await w.pass(); await w.pass();
    expect([looks, w.lacksSetting(DEV), told]).toEqual([0, false, []]);
  });

  it("a known seat from the moment native delivery is turned off; turned on again, it is judged afresh", async () => {
    const w = watch();
    await w.pass(); await w.pass();
    enabled = false;
    expect(w.lacksSetting(DEV)).toBe(false);
    await w.pass();
    enabled = true;
    expect(w.lacksSetting(DEV)).toBe(false);
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    expect(told).toHaveLength(2); // the same process: not told twice
  });
});

describe("a verdict is only of the process it was made for (review-365 F1)", () => {
  it("a confirmed process replaced by one whose arguments cannot be read is no longer reported; the new one is judged once they can", async () => {
    const w = watch();
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    panes = [seat(DEV, process(12))];
    unreadable = true;
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
    expect(logged).toEqual(["accept setting: the arguments of 1 process(es) could not be read: ps failed", "accept setting: the arguments of 1 process(es) could not be read: ps failed"]);
    unreadable = false;
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    expect(told.map((note) => note.process.pid)).toEqual([10, 10, 12, 12]);
  });

  it("a seat whose own process is known stays reported while another seat's new process cannot be read", async () => {
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, process(10)), seat(COS, process(12))];
    unreadable = true;
    await w.pass();
    expect([w.lacksSetting(DEV), w.lacksSetting(COS)]).toEqual([true, false]);
  });

  it("nothing stays reported when the panes could not be looked at, or show no single Claude", async () => {
    const w = watch();
    await w.pass(); await w.pass();
    panesUnreadable = true;
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
    expect(logged).toEqual(["accept setting: the pass failed: no inventory"]);
    panesUnreadable = false;
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    panes = [seat(DEV, null)];
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
  });
});

// On Linux a start comes from the kernel's clock; when that read fails it is the second ps names, up to 2 s earlier.
describe("a start time the clock could not give for once", () => {
  const clock = (second: string) => process(10, "Tue Mar  4 09:00:" + second + " 2031");
  const ps = (second: string) => process(10, "Tue Mar  4 09:00:" + second + " 2031", true);

  it.each([
    ["the clock first, then ps one second earlier", clock("05"), ps("04")],
    ["the clock first, then ps two seconds earlier", clock("05"), ps("03")],
    ["the clock first, then ps in the same second", clock("05"), ps("05")],
    ["ps first, then the clock two seconds later", ps("05"), clock("07")],
  ])("%s, for one look or for two in a row: still reported and not told again", async (_how, first, second) => {
    panes = [seat(DEV, first)];
    const w = watch();
    await w.pass(); await w.pass();
    for (const now of [second, first, second, second, first]) {
      panes = [seat(DEV, now)];
      await w.pass();
      expect(w.lacksSetting(DEV)).toBe(true);
    }
    expect(told.map((note) => note.destination)).toEqual([COS, HUMAN]);
  });

  it("is no proof on its own: the arguments are read again before the verdict stands", async () => {
    panes = [seat(DEV, clock("05"))];
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, ps("04"))];
    await w.pass();
    expect(asked).toEqual([[10], [10]]);
    args.set(10, "claude ACCEPT"); // another Claude took the pid, and the clock failed at the same look
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
  });

  it("with the arguments unreadable at the same look, nothing is reported; it comes back and is not told again", async () => {
    panes = [seat(DEV, clock("05"))];
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, ps("04"))];
    unreadable = true;
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
    panes = [seat(DEV, clock("05"))];
    unreadable = false;
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    expect(told).toHaveLength(2);
  });

  it("also across a look that saw no Claude: judged again, but not told again", async () => {
    panes = [seat(DEV, clock("05"))];
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, null)];
    await w.pass();
    panes = [seat(DEV, ps("04"))];
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    expect(told).toHaveLength(2);
  });
});

describe("another process on the same pid (review-365b F2)", () => {
  const at = (second: string) => process(10, "Tue Mar  4 09:00:" + second + " 2031");

  it.each(["06", "07", "08"])("one that lacks the setting is reported and told, though the one before it at :05 carried it (:%s)", async (second) => {
    args.set(10, "claude ACCEPT");
    panes = [seat(DEV, at("05"))];
    const w = watch();
    await w.pass(); await w.pass();
    args.set(10, "claude");
    panes = [seat(DEV, at(second))];
    await w.pass(); await w.pass();
    expect(w.lacksSetting(DEV)).toBe(true);
    expect(asked).toEqual([[10], [10]]);
    expect(told.map((note) => note.process)).toEqual([at(second), at(second)]);
  });

  it.each(["06", "07", "08"])("one that carries it is not reported, though the one before it at :05 lacked it (:%s)", async (second) => {
    panes = [seat(DEV, at("05"))];
    const w = watch();
    await w.pass(); await w.pass();
    args.set(10, "claude ACCEPT");
    panes = [seat(DEV, at(second))];
    await w.pass();
    expect(w.lacksSetting(DEV)).toBe(false);
  });

  it("one that lacks it too gets a notice of its own, also when the first was first seen by ps", async () => {
    panes = [seat(DEV, process(10, "Tue Mar  4 09:00:04 2031", true))];
    const w = watch();
    await w.pass(); await w.pass();
    panes = [seat(DEV, at("05"))]; // the same process, now dated by the clock
    await w.pass();
    expect(told).toHaveLength(2);
    panes = [seat(DEV, at("06"))];
    await w.pass(); await w.pass();
    expect(told).toHaveLength(4);
  });
});

describe("the cost", () => {
  it("the arguments are read once per process, all new ones together, and not at all when nothing is new", async () => {
    panes = [seat(DEV, process(10)), seat(COS, process(11))];
    const w = watch();
    await w.pass(); await w.pass(); await w.pass();
    expect(asked).toEqual([[10, 11]]);
    panes = [seat(DEV, process(10, "Wed Mar  5 09:00:00 2031")), seat(COS, process(11))]; // a reused pid is another process
    await w.pass();
    expect(asked).toEqual([[10, 11], [10]]);
  });

  it("one pass runs at a time", async () => {
    const w = watch();
    await Promise.all([w.pass(), w.pass()]);
    expect(looks).toBe(1);
  });

  it("start looks once a minute until stop, and a second start adds nothing", async () => {
    vi.useFakeTimers();
    const w = watch();
    w.start(); w.start();
    await vi.advanceTimersByTimeAsync(ACCEPT_SETTING_PASS_MS * 2);
    expect([ACCEPT_SETTING_PASS_MS, looks]).toEqual([60_000, 2]);
    w.stop();
    await vi.advanceTimersByTimeAsync(ACCEPT_SETTING_PASS_MS * 2);
    expect(looks).toBe(2);
  });
});
