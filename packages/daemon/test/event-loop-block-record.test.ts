// workspaces-bh7w0: the daemon records what held its main thread. The first block of rows runs the real witness against real blocks of this process; the others are the
// rules over what a witness reports, and the daemon composition with the setting on and off.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeLoopBlockWitness } from "../src/adapters/node-loop-block-witness.js";
import { systemClock } from "../src/adapters/system-clock.js";
import {
  BLOCK_RULE, CALLS_MAX_CHARS, commonCalls, EventLoopBlockRecorder, holderOf, type BlockReport, type CaughtBlock, type CodePosition, type LoopBlockWitness,
} from "../src/domain/event-loop-block.js";
import { runSyncSite } from "../src/domain/sync-site-wrap.js";
import { createDaemon } from "../src/startup.js";
import { must } from "./helpers/must.js";

const HERE = import.meta.dirname;
const SECRET = "sk-secret-value-of-a-seat";

/** Work that keeps the thread in JavaScript until the time is up. The argument stands for what a seat typed. */
function readsEveryQueueRow(untilMs: number, typed: string): number {
  const end = performance.now() + untilMs;
  let seen = 0;
  while (performance.now() < end) seen += JSON.stringify({ typed, seen }).length;
  return seen;
}

interface Watched { readonly records: Record<string, unknown>[]; readonly lines: string[]; readonly recorder: EventLoopBlockRecorder; readonly free: () => Promise<void> }
const open: Watched[] = [];
const beats: NodeJS.Timeout[] = [];

/** The recorder over the real witness, beating as the monitor tick does. */
async function watched(options: ConstructorParameters<typeof NodeLoopBlockWitness>[0] = { codeRoot: HERE }): Promise<Watched> {
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const recorder = new EventLoopBlockRecorder({
    witness: new NodeLoopBlockWitness(options), clock: systemClock, log: (line) => { lines.push(line); },
    sink: { recordDiagnostic: (record) => { records.push(record); return true; } },
  });
  recorder.start();
  const beat = setInterval(() => { recorder.beat(); }, 50);
  beats.push(beat);
  const made: Watched = { records, lines, recorder, free: () => delay(700) };
  open.push(made);
  await delay(600);
  return made;
}
afterEach(async () => {
  for (const beat of beats.splice(0)) clearInterval(beat);
  for (const { recorder } of open.splice(0)) await recorder.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("a real block of the main thread", () => {
  it("in JavaScript is recorded with the function that held it, and with nothing that was passed to it", async () => {
    const { records, lines, free } = await watched();
    const before = Date.now();
    readsEveryQueueRow(3_500, SECRET);
    await free();
    expect(records).toHaveLength(1);
    const record = must(records[0]);
    expect(record).toMatchObject({ phase: "event_loop_block", heldBy: "javascript" });
    expect((record["calls"] as string[]).join("\n")).toMatch(/readsEveryQueueRow event-loop-block-record\.test\.ts:\d+ 5\/5/);
    expect(Math.abs(Date.parse(String(record["began"])) - before)).toBeLessThan(500);
    const text = JSON.stringify(record);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(HERE);
    expect(Object.keys(record).sort()).toEqual(["began", "calls", "heldBy", "looks", "phase", "schema", "stuckMs", "waitedMs"]);
    expect(lines).toEqual([]);
  }, 15_000);

  it("in a synchronous child is recorded as not JavaScript, and blames no function", async () => {
    const { records, free } = await watched();
    spawnSync(process.execPath, ["-e", "setTimeout(() => undefined, 3000)"]);
    await free();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ heldBy: "not-javascript", calls: [] });
  }, 15_000);

  it("under a second is not recorded", async () => {
    const { records, free } = await watched();
    readsEveryQueueRow(500, SECRET);
    await free();
    expect(records).toEqual([]);
  }, 15_000);

  it("a second short one within the minute is not recorded, a long one is, and each names the function although it has run often", async () => {
    const { records, free } = await watched();
    readsEveryQueueRow(2_000, SECRET);
    await free();
    readsEveryQueueRow(2_000, SECRET);
    await free();
    expect(records).toHaveLength(1);
    readsEveryQueueRow(4_200, SECRET);
    await free();
    expect(records).toHaveLength(2);
    for (const record of records) expect((record["calls"] as string[]).join("\n")).toContain("readsEveryQueueRow");
  }, 25_000);

  it("after the recorder has stopped is not recorded, and stopping is not a failure", async () => {
    const { records, lines, recorder, free } = await watched();
    await recorder.stop();
    readsEveryQueueRow(1_500, SECRET);
    await free();
    expect([records, lines]).toEqual([[], []]);
  }, 15_000);
});

describe("a witness that fails", () => {
  it.each([
    ["throws", "throw new Error(\"no inspector here\");", "no inspector here"],
    ["ends by itself", "process.exit(0);", "its thread ended (0)"],
    ["cannot be parsed", "this is not a program", "Unexpected identifier"],
    ["reports that it failed", "require(\"node:worker_threads\").parentPort.postMessage({ failed: \"refused\" }); setInterval(() => undefined, 1000);", "refused"],
  ])("because its program %s is said once in the log, and the daemon goes on", async (_name, workerSource, reason) => {
    const { records, lines, recorder, free } = await watched({ workerSource });
    recorder.beat();
    await free();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(reason);
    expect(records).toEqual([]);
  });

  const BLOCK = "const end = Date.now() + 2500; while (Date.now() < end) JSON.stringify({ end });";
  it.each([
    ["has nothing left to do", "setTimeout(() => console.log(\"done\"), 500);"],
    ["exits by itself", "setTimeout(() => { console.log(\"done\"); process.exit(0); }, 500);"],
    ["exits at the end of a block that is being sampled", "setTimeout(() => { " + BLOCK + " console.log(\"done\"); process.exit(0); }, 300);"],
    ["has nothing left to do after a block that is being sampled", "setTimeout(() => { " + BLOCK + " console.log(\"done\"); }, 300);"],
  ])("a watched process that %s ends, with the watching still on", (_name, does) => {
    // The adapter imports nothing of its own at run time, so a process of its own can load it as one piece.
    const adapter = ts.transpileModule(readFileSync(path.resolve(HERE, "../src/adapters/node-loop-block-witness.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true },
    }).outputText;
    const module = "data:text/javascript," + encodeURIComponent(adapter);
    const program = "const { NodeLoopBlockWitness } = await import(" + JSON.stringify(module) + ");"
      + "new NodeLoopBlockWitness({ codeRoot: \"/\" }).watch({ noticeMs: 1000, alwaysMs: 3000, spacingMs: 60000, perHour: 60, looks: 5, lookEveryMs: 40 }, { caught() {}, failed(r) { console.log(r); } });" + does;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", timeout: 10_000, cwd: path.resolve(HERE, "..") });
    expect([run.status, run.signal, run.stdout.trim()]).toEqual([0, null, "done"]);
    // What Node says at exit when a session is still open.
    expect(run.stderr).not.toContain("Waiting for the debugger");
  }, 20_000);
});

const at = (name: string, file: string | null = "domain/x.js", line: number | null = 7): CodePosition => ({ name, file, line });
const looks = (...lines: string[]): CodePosition[][] => lines.map((line) => line.split(" ").map((name) => at(name)));
const block = (over: Partial<CaughtBlock>): CaughtBlock => ({ stuckMs: 1_050, waitedMs: 80, beganMsAgo: 2_000, looks: looks("a", "a"), ...over });

describe("what the looks say", () => {
  it.each([
    ["two during the block", block({}), "javascript"],
    ["one, which may be the first step after it", block({ looks: looks("a") }), "ended-first"],
    ["none", block({ looks: [] }), "ended-first"],
    ["none, after a wait of a second", block({ looks: [], waitedMs: 1_000 }), "not-javascript"],
    ["some, but only after a wait of a second", block({ waitedMs: 1_000 }), "not-javascript"],
  ] as const)("%s", (_name, caught, holder) => {
    expect(holderOf(caught)).toBe(holder);
  });

  it("names the calls that half of the looks agree on, and ends where fewer do", () => {
    expect(commonCalls(looks("job each b c", "job each b d", "job each a", "job rows", "tick"))).toEqual(["job domain/x.js:7 4/5", "each domain/x.js:7 3/5"]);
  });

  it("keeps the first and the last calls of a line too long for a record", () => {
    const long = Array.from({ length: 60 }, (_, i) => "f" + String(i)).join(" ") + " last";
    const named = commonCalls(looks(long, long));
    expect(JSON.stringify(named).length).toBeLessThanOrEqual(CALLS_MAX_CHARS);
    expect([named[0], named.at(-1)]).toEqual(["f0 domain/x.js:7 2/2", "last domain/x.js:7 2/2"]);
    expect(named.filter((text) => text === "...")).toHaveLength(1);
  });

  it("shows no name or file that is not plain code", () => {
    const line = [at("a name: " + SECRET + " \"quoted\""), at("ok", "someone/ñ.js"), at("elsewhere", null, null)];
    expect(commonCalls([line, line])).toEqual(["(anonymous) domain/x.js:7 2/2", "ok 2/2", "elsewhere 2/2"]);
  });
});

/** The witness alone, quick to notice, with everything its worker sends. */
async function quick(rule: Partial<typeof BLOCK_RULE>, options: ConstructorParameters<typeof NodeLoopBlockWitness>[0]) {
  const emitted = vi.spyOn(Worker.prototype, "emit");
  const sent = (): unknown[] => emitted.mock.calls.filter(([event]) => event === "message").map(([, message]) => message as unknown);
  const caught: CaughtBlock[] = [];
  const failed: string[] = [];
  const witness = new NodeLoopBlockWitness(options);
  witness.watch({ ...BLOCK_RULE, noticeMs: 300, alwaysMs: 300, ...rule }, { caught: (one) => { caught.push(one); }, failed: (reason) => { failed.push(reason); } });
  const beat = setInterval(() => { witness.beat(); }, 20);
  beats.push(beat);
  await delay(500);
  return { sent, caught, failed, witness };
}

describe("what leaves the worker", () => {
  it.each([["the folder of these tests", HERE], ["the whole repository", path.resolve(HERE, "../../..")]])("is names and places in the code of the daemon only, when that is %s", async (_name, codeRoot) => {
    const { sent, witness } = await quick({}, { codeRoot });
    // Called through the test runner (a dependency) and through a file beside the folder of these tests.
    vi.fn((typed: string) => runSyncSite("test", () => readsEveryQueueRow(1_200, typed)))(SECRET);
    await delay(300);
    await witness.stop();
    expect(sent()).toHaveLength(1);
    const message = sent()[0] as { looks: Record<string, unknown>[][] };
    expect(Object.keys(message).sort()).toEqual(["looks", "moved", "stuckMs", "waitedMs"]);
    expect(message.looks).toHaveLength(BLOCK_RULE.looks);
    const frames = message.looks.flat();
    for (const frame of frames) {
      expect(Object.keys(frame).sort()).toEqual(["file", "line", "name"]);
      expect(typeof frame["name"]).toBe("string");
      if (frame["file"] === null) expect(frame["line"]).toBeNull();
      else expect(frame["file"]).toMatch(/^(packages\/daemon\/(test|src)\/)?[\w/-]+(\.test)?\.ts$/);
    }
    const beside = frames.find((frame) => frame["name"] === "runSyncSite");
    expect(beside?.["file"]).toBe(codeRoot === HERE ? null : "packages/daemon/src/domain/sync-site-wrap.ts");
    expect(frames.some((frame) => frame["file"] === null)).toBe(true);
    expect(frames.some((frame) => frame["name"] === "readsEveryQueueRow" && frame["file"] !== null)).toBe(true);
    expect(JSON.stringify(message.looks)).not.toContain(SECRET);
  }, 15_000);
});

describe("how often the main thread is looked at", () => {
  it("is never more than the cap for an hour, however many blocks there are", async () => {
    const { caught, witness } = await quick({ perHour: 2, looks: 2, spacingMs: 0 }, { codeRoot: HERE });
    for (let i = 0; i < 4; i += 1) { readsEveryQueueRow(700, SECRET); await delay(200); }
    await witness.stop();
    expect(caught.map((one) => one.looks.length)).toEqual([2, 2]);
  }, 15_000);

  it("ends with the block: what runs after it is not taken for it", async () => {
    const { caught, witness } = await quick({ spacingMs: 0 }, { codeRoot: HERE });
    for (const lasts of [380, 420, 460, 500, 540, 580]) { readsEveryQueueRow(lasts, SECRET); await delay(400); }
    await witness.stop();
    expect(caught.length).toBeGreaterThan(0);
    // One look may come between the end of the block and the next beat; holderOf does not rest on one.
    for (const { looks } of caught) expect(looks.filter((calls) => !calls.some(({ name }) => name === "readsEveryQueueRow")).length).toBeLessThanOrEqual(1);
  }, 15_000);

  it("is five times in a block that lasts at least a second, sixty blocks an hour", () => {
    expect(BLOCK_RULE).toEqual({ noticeMs: 1_000, alwaysMs: 3_000, spacingMs: 60_000, perHour: 60, looks: 5, lookEveryMs: 40 });
  });
});

describe("the main thread is never left standing", () => {
  const LET_GO = "session.post(\"Debugger.resume\");";
  const program = new NodeLoopBlockWitness().program;

  it("because letting it go on is the first statement of the handler of a look", () => {
    expect(program.split("Debugger.paused")).toHaveLength(2);
    expect(program.split(LET_GO)).toHaveLength(2);
    expect(program.replace(/^\s*\/\/.*$/gm, "")).toMatch(/session\.on\("Debugger\.paused", \(\{ params \}\) => \{\s*session\.post\("Debugger\.resume"\);/);
  });

  // Each worker dies while the thread stands still: what it does replaces letting the thread go on.
  it.each([
    ["throws", "setImmediate(() => { throw new Error(\"died in a look\"); }); return;", "died in a look"],
    ["exits", "process.exit(3);", "its thread ended (3)"],
    ["runs out of memory", "const kept = []; for (;;) kept.push(new Array(100_000).fill(1.5));", "memory"],
    ["loses its session", "session.disconnect(); return;", null],
  ])("when the worker %s with the thread standing still", async (_name, dies, reason) => {
    const { caught, failed, witness } = await quick({}, { codeRoot: HERE, workerSource: program.replace(LET_GO, dies) });
    const started = performance.now();
    readsEveryQueueRow(1_000, SECRET);
    // The thread stood still at some point in that second, and went on.
    expect(performance.now() - started).toBeLessThan(2_500);
    await delay(300);
    expect(caught).toEqual([]);
    if (reason !== null) { expect(failed).toHaveLength(1); expect(failed[0]).toContain(reason); }
    await witness.stop();
  }, 15_000);

  it("and an error while a look is read is a failure of the witness, told of once", async () => {
    const { caught, failed } = await quick({}, { codeRoot: HERE, workerSource: program.replace("look.resolve(during);", "throw new Error(\"unreadable look\");") });
    readsEveryQueueRow(1_000, SECRET);
    await delay(300);
    readsEveryQueueRow(1_000, SECRET);
    await delay(300);
    expect([caught, failed]).toEqual([[], ["unreadable look"]]);
  }, 15_000);
});

describe("the recorder", () => {
  it("tells of a failure once, also when the record itself fails, and never throws into the witness", () => {
    const lines: string[] = [];
    const reports: BlockReport[] = [];
    const witness: LoopBlockWitness = { watch: (rule, given) => { expect(rule).toBe(BLOCK_RULE); reports.push(given); }, beat: () => undefined, stop: () => Promise.resolve() };
    new EventLoopBlockRecorder({ witness, clock: systemClock, log: (line) => { lines.push(line); }, sink: { recordDiagnostic: () => { throw new Error("disk full"); } } }).start();
    const given = must(reports[0]);
    given.caught(block({}));
    given.caught(block({}));
    given.failed("later");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("disk full");
  });
});

describe("the daemon", () => {
  async function daemonWith(setting: string | undefined) {
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    if (setting !== undefined) vi.stubEnv("OPENRIG_DAEMON_RECORD_BLOCKS", setting);
    const watch = vi.spyOn(NodeLoopBlockWitness.prototype, "watch");
    const beat = vi.spyOn(NodeLoopBlockWitness.prototype, "beat");
    const records: Record<string, unknown>[] = [];
    const daemon = await createDaemon({
      dbPath: ":memory:", tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null,
      slowOpRecorder: { recordDiagnostic: (record) => { records.push(record); return true; } },
    });
    return { daemon, watch, beat, records };
  }

  it.each([undefined, "false"])("with daemon.record_blocks %s starts no witness", async (setting) => {
    const { daemon, watch, beat } = await daemonWith(setting);
    await delay(600);
    expect(daemon.deps.eventLoopBlockRecorder).toBeUndefined();
    expect([watch.mock.calls.length, beat.mock.calls.length]).toEqual([0, 0]);
    daemon.eventLoopMonitor.stop();
    daemon.db.close();
  }, 60_000);

  it("with daemon.record_blocks true records a block through its own monitor and recorder", async () => {
    const { daemon, records } = await daemonWith("true");
    await delay(1_500);
    records.length = 0;
    await delay(2_000);
    expect(records.filter((record) => record["phase"] === "event_loop_block")).toEqual([]);
    const began = Date.now();
    readsEveryQueueRow(4_000, SECRET);
    await delay(900);
    const blocks = records.filter((record) => record["phase"] === "event_loop_block");
    expect(blocks).toHaveLength(1);
    // The tick of the monitor is every 250 ms, so the thread was seen moving no longer ago than that.
    expect(Math.abs(Date.parse(String(must(blocks[0])["began"])) - began)).toBeLessThan(600);
    expect((must(blocks[0])["calls"] as string[]).join("\n")).toContain("readsEveryQueueRow");
    expect(JSON.stringify(blocks)).not.toContain(SECRET);
    await daemon.deps.eventLoopBlockRecorder?.stop();
    daemon.eventLoopMonitor.stop();
    daemon.db.close();
  }, 60_000);
});
