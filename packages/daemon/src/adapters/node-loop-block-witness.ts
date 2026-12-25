// workspaces-bh7w0: the LoopBlockWitness over a worker thread. The main thread writes the time to shared memory; the worker reads it, and when it has not moved for
// long enough looks a few times at what the main thread is doing, through the inspector of Node, inside the process: no port is opened. A look stops the thread, reads
// the functions it is in, and lets it run on.
//
// Why not a CPU profile: V8 cannot name machine code compiled before a profile began, and leaves the frame out. Measured over four shapes of block, that lost the very
// function that held the thread in most of them. A look has the exact frames (20 of 20).
//
// The thread stands still for each look, so letting it go on is the first thing done with one. A worker that dies while the thread stands still ends its session, and V8
// lets the thread go on. V8 describes local values with each look; they are not read here. Only names and places in the code of the
// daemon leave the worker, and of an error only that there was one.
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { BlockCost, BlockReport, BlockRule, CaughtBlock, LoopBlockWitness, NotRecorded, OUTSIDE } from "../domain/event-loop-block.js";

const WATCH_EVERY_MS = 100;
/** While a look is open the worker wakes this often by itself. Node 26 can lose the wake-up that an answer of the main thread sends (measured, workspaces-snpsk): the worker then sleeps on
 *  with the answer waiting, and a thread that stands still for a look would stand until the next wake-up. */
const LOOK_WAKES_EVERY_MS = 20;
/** The marker of the domain; its type keeps the two the same. */
const outside: typeof OUTSIDE = "(outside the daemon)";

const WORKER_SOURCE = String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const { Session } = require("node:inspector");
  const path = require("node:path");
  const { fileURLToPath } = require("node:url");
  const beat = new BigInt64Array(workerData.beat);
  const rule = workerData.rule;
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const since = (then) => Number(process.hrtime.bigint() - then) / 1e6;
  let seen = null;
  let seenAt = null;
  let lastHour = [];

  const hasFile = (url) => url.startsWith("file:") || path.isAbsolute(url);

  // A function in the code of the daemon, or the fixed marker: no other name or path leaves this thread.
  function callOf(name, url, line) {
    const isUrl = url.startsWith("file:");
    if (!hasFile(url)) return workerData.outside;
    const file = path.relative(workerData.codeRoot, isUrl ? fileURLToPath(url) : url).split(path.sep);
    if (file[0] === "" || file[0] === ".." || file.includes("node_modules")) return workerData.outside;
    return { name, file: file.join("/"), line: line + 1 };
  }

  async function lookAt(moved, stuckMs) {
    const session = new Session();
    const ask = (method, params) => new Promise((resolve, reject) => {
      session.post(method, params, (error) => { if (error) reject(new Error(error.message)); else resolve(); });
    });
    const urls = new Map();
    const looks = [];
    let waitedMs = null;
    let look = null;
    let wentOn = null;
    // Only a script with a file can be named. The others have no end: the SQLite driver compiles one for each statement that reads rows.
    session.on("Debugger.scriptParsed", ({ params }) => { if (hasFile(params.url)) urls.set(params.scriptId, params.url); });
    session.on("Debugger.resumed", () => { wentOn?.(); });
    session.on("Debugger.paused", ({ params }) => {
      // FIRST, and with nothing awaited: the main thread stands still until this is sent.
      session.post("Debugger.resume");
      try {
        if (waitedMs === null) waitedMs = since(seenAt);
        const during = Atomics.load(beat, 0) === moved;
        if (during) {
          looks.push(params.callFrames.map((frame) => {
            const at = frame.functionLocation ?? frame.location;
            return callOf(frame.functionName, urls.get(at.scriptId) ?? "", at.lineNumber);
          }).reverse().filter((call, i, calls) => call !== workerData.outside || calls[i - 1] !== workerData.outside));
        }
        look.resolve(during);
      } catch (error) { look.reject(error); }
    });
    // Open only while a block is looked at: Node waits at exit for a session that is open, and the debugger is not left on.
    session.connectToMainThread();
    async function looksThrough() {
      await ask("Debugger.enable");
      for (let i = 0; i < rule.looks; i += 1) {
        const during = new Promise((resolve, reject) => { look = { resolve, reject }; });
        const resumed = new Promise((resolve) => { wentOn = resolve; });
        await ask("Debugger.pause");
        if (!await during) break;
        // V8 answers a pause asked for while the thread still stands, and no look comes of it.
        await resumed;
        await sleep(rule.lookEveryMs);
      }
      await ask("Debugger.disable");
    }
    let wakes = null;
    // Counted in wake-ups, not on the clock: what waits for a worker that was itself held up is read between two of them.
    const overdue = new Promise((_, reject) => {
      let left = Math.ceil(rule.lookEndsWithinMs / workerData.lookWakesEveryMs);
      wakes = setInterval(() => {
        if (Atomics.load(beat, 0) !== moved) left -= 1;
        if (left <= 0) reject(new Error("the look has not ended"));
      }, workerData.lookWakesEveryMs);
    });
    try {
      await Promise.race([looksThrough(), overdue]);
      parentPort.postMessage({ moved, stuckMs, waitedMs, looks });
    } finally {
      clearInterval(wakes);
      session.disconnect();
    }
  }

  async function run() {
    for (;;) {
      const moved = Atomics.load(beat, 0);
      const stuckMs = since(moved);
      const spaced = stuckMs >= rule.alwaysMs || seenAt === null || since(seenAt) >= rule.spacingMs;
      if (stuckMs >= rule.noticeMs && moved !== seen && spaced) {
        lastHour = lastHour.filter((then) => since(then) < 3_600_000);
        if (lastHour.length >= rule.perHour) { seen = moved; continue; }
        seen = moved;
        seenAt = process.hrtime.bigint();
        lastHour.push(seenAt);
        await lookAt(moved, stuckMs);
      }
      await sleep(workerData.watchEveryMs);
    }
  }
  // An open request to the main thread does not keep a worker alive; this does, until it is stopped.
  setInterval(() => undefined, 60_000);
  // What went wrong stays here: the text of an error may quote anything.
  run().catch(() => { parentPort.postMessage({ failed: true }); });
`;

type WitnessMessage =
  | { readonly failed: unknown }
  | { readonly moved: bigint; readonly stuckMs: number; readonly waitedMs: number; readonly looks: CaughtBlock["looks"] };

export interface NodeLoopBlockWitnessOptions {
  /** The folder of the daemon own code; a position outside it is not reported. Default: the folder this package runs from. */
  readonly codeRoot?: string;
  /** The program of the worker (tests). */
  readonly workerSource?: string;
}

/** Enough for the list of the files of the daemon. Not a safe end for a list without one: Node ends the worker when small objects reach the limit, and the whole process when one large
 *  allocation does (a Map that doubles at 2^20 entries, workspaces-snpsk). So nothing here may grow with what the daemon does. */
const WORKER_MEMORY_MB = 64;

/** The clock and the processor time used so far, read on the main thread. */
interface Reading { readonly at: bigint; readonly threadMicros: number | null; readonly processMicros: number }

/** The processor time of this thread; null on a Node without process.threadCpuUsage (before 22.19). */
function threadMicros(): number | null {
  try {
    const { user, system } = process.threadCpuUsage();
    return user + system;
  } catch { return null; }
}

function readNow(): Reading {
  const { user, system } = process.cpuUsage();
  return { at: process.hrtime.bigint(), threadMicros: threadMicros(), processMicros: user + system };
}

function costBetween(from: Reading, to: Reading): BlockCost {
  return {
    elapsedMs: Number(to.at - from.at) / 1e6,
    cpuMs: from.threadMicros === null || to.threadMicros === null ? null : (to.threadMicros - from.threadMicros) / 1_000,
    processCpuMs: (to.processMicros - from.processMicros) / 1_000,
  };
}

/** The word of the worker about a block may come after later blocks, so the cost of this many is kept. */
const COSTS_KEPT = 8;

export class NodeLoopBlockWitness implements LoopBlockWitness {
  private readonly codeRoot: string;
  /** The program of the worker. */
  readonly program: string;
  private readonly moved = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT));
  private last: Reading = readNow();
  private noticeMs = Infinity;
  private costs: { readonly moved: bigint; readonly cost: BlockCost }[] = [];
  private worker: Worker | null = null;
  private stopped = false;

  constructor(options: NodeLoopBlockWitnessOptions = {}) {
    this.codeRoot = options.codeRoot ?? path.resolve(import.meta.dirname, "..");
    this.program = options.workerSource ?? WORKER_SOURCE;
  }

  watch(rule: BlockRule, report: BlockReport): void {
    if (this.worker !== null || this.stopped) return;
    this.beat();
    this.noticeMs = rule.noticeMs;
    const failed = (reason: NotRecorded): void => {
      if (this.stopped) return;
      void this.stop();
      report.failed(reason);
    };
    try {
      const worker = new Worker(this.program, {
        eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
        workerData: { beat: this.moved.buffer, rule, codeRoot: this.codeRoot, outside, watchEveryMs: WATCH_EVERY_MS, lookWakesEveryMs: LOOK_WAKES_EVERY_MS },
      });
      this.worker = worker;
      worker.on("error", () => { failed("worker-error"); });
      worker.on("messageerror", () => { failed("message-unreadable"); });
      worker.on("exit", () => { failed("worker-ended"); });
      worker.on("message", (message: WitnessMessage) => {
        if (this.stopped) return;
        if ("failed" in message) { failed("look-failed"); return; }
        report.caught({
          stuckMs: message.stuckMs, waitedMs: message.waitedMs, beganMsAgo: Number(process.hrtime.bigint() - message.moved) / 1e6, looks: message.looks,
          cost: this.costOf(message.moved),
        });
      });
      // After the listeners: one for messages makes the worker hold the process again.
      worker.unref();
    } catch { failed("worker-not-started"); }
  }

  beat(): void {
    const now = readNow();
    const cost = costBetween(this.last, now);
    if (cost.elapsedMs >= this.noticeMs) this.costs = [...this.costs, { moved: this.last.at, cost }].slice(-COSTS_KEPT);
    this.last = now;
    Atomics.store(this.moved, 0, now.at);
  }

  /** The cost of the block that began at this beat. The thread may tell of a block before its next beat: then the block ends now. */
  private costOf(moved: bigint): BlockCost | null {
    if (moved === this.last.at) return costBetween(this.last, readNow());
    return this.costs.find((kept) => kept.moved === moved)?.cost ?? null;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.worker?.terminate();
  }
}
