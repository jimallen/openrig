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
import type { BlockReport, BlockRule, CaughtBlock, LoopBlockWitness, NotRecorded, OUTSIDE } from "../domain/event-loop-block.js";

const WATCH_EVERY_MS = 100;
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

  // A function in the code of the daemon, or the fixed marker: no other name or path leaves this thread.
  function callOf(name, url, line) {
    const isUrl = url.startsWith("file:");
    if (!isUrl && !path.isAbsolute(url)) return workerData.outside;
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
    session.on("Debugger.scriptParsed", ({ params }) => { urls.set(params.scriptId, params.url); });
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
    try {
      await ask("Debugger.enable");
      for (let i = 0; i < rule.looks; i += 1) {
        const during = new Promise((resolve, reject) => { look = { resolve, reject }; });
        await ask("Debugger.pause");
        if (!await during) break;
        await sleep(rule.lookEveryMs);
      }
      await ask("Debugger.disable");
      parentPort.postMessage({ moved, stuckMs, waitedMs, looks });
    } finally {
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

/** Enough for the list of the scripts of the daemon; a worker past it ends, and the main thread goes on. */
const WORKER_MEMORY_MB = 64;

export class NodeLoopBlockWitness implements LoopBlockWitness {
  private readonly codeRoot: string;
  /** The program of the worker. */
  readonly program: string;
  private readonly moved = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT));
  private worker: Worker | null = null;
  private stopped = false;

  constructor(options: NodeLoopBlockWitnessOptions = {}) {
    this.codeRoot = options.codeRoot ?? path.resolve(import.meta.dirname, "..");
    this.program = options.workerSource ?? WORKER_SOURCE;
  }

  watch(rule: BlockRule, report: BlockReport): void {
    if (this.worker !== null || this.stopped) return;
    this.beat();
    const failed = (reason: NotRecorded): void => {
      if (this.stopped) return;
      void this.stop();
      report.failed(reason);
    };
    try {
      const worker = new Worker(this.program, {
        eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
        workerData: { beat: this.moved.buffer, rule, codeRoot: this.codeRoot, outside, watchEveryMs: WATCH_EVERY_MS },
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
        });
      });
      // After the listeners: one for messages makes the worker hold the process again.
      worker.unref();
    } catch { failed("worker-not-started"); }
  }

  beat(): void {
    Atomics.store(this.moved, 0, process.hrtime.bigint());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.worker?.terminate();
  }
}
