import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import type { TranscriptFiles, TranscriptReader } from "../src/domain/transcript-files.js";
import type { LoopYield } from "../src/domain/loop-yield.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const memoryLoopYield: LoopYield = {
  yieldToLoop: () => Promise.resolve(),
};

// workspaces-o9o.69: transcript storage is a domain decision (what to read and write, which modes, replace through a temp
// file and a rename) carried out through the TranscriptFiles port. These drive the store and the rotation through an
// in-memory fake of the port, so no file is touched; the node adapter is covered by the existing transcript suites.

interface Op { op: string; path: string; to?: string; mode?: number }

function memoryFiles(): TranscriptFiles & { ops: Op[]; files: Map<string, { body: Buffer; mode: number }>; folders: Map<string, number> } {
  const files: Map<string, { body: Buffer; mode: number }> = new Map();
  const folders: Map<string, number> = new Map();
  const ops: Op[] = [];
  const at = (path: string) => {
    const file = files.get(path);
    if (!file) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return file;
  };
  return {
    ops, files, folders,
    exists: (path) => files.has(path) || folders.has(path),
    stat: (path) => ({ size: at(path).body.length, mtimeMs: 1_000 }),
    makeFolder(dir, mode) { ops.push({ op: "makeFolder", path: dir, mode }); if (!folders.has(dir)) folders.set(dir, mode); },
    append(path, text, mode) {
      ops.push({ op: "append", path, mode });
      const prior = files.get(path);
      files.set(path, { body: Buffer.concat([prior?.body ?? Buffer.alloc(0), Buffer.from(text, "utf-8")]), mode: prior?.mode ?? mode });
    },
    readText: (path) => at(path).body.toString("utf-8"),
    write(path, text, mode) { ops.push({ op: "write", path, mode }); files.set(path, { body: Buffer.from(text, "utf-8"), mode: files.get(path)?.mode ?? mode }); },
    rename(from, to) { ops.push({ op: "rename", path: from, to }); files.set(to, at(from)); files.delete(from); },
    openRead(path): TranscriptReader {
      const body = at(path).body;
      ops.push({ op: "openRead", path });
      return {
        size: () => body.length,
        read: (buffer, offset, length, position) => body.copy(buffer, offset, position, Math.min(body.length, position + length)),
        close: () => { ops.push({ op: "close", path }); },
      };
    },
  };
}

const rotator = new TranscriptRotator({ timers: nodeTimerPort });

afterEach(() => { rotator.stopAll(); });

describe("o9o.69: TranscriptStore through the TranscriptFiles port", () => {
  it("a boundary marker creates the rig folder 0700 and appends to a 0600 file, and nothing else", () => {
    const files = memoryFiles();
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator });
    expect(store.writeBoundaryMarker("rig", mintSessionName("seat@rig"), "restore")).toBe(true);
    expect(files.ops).toEqual([
      { op: "makeFolder", path: "/transcripts/rig", mode: 0o700 },
      { op: "append", path: "/transcripts/rig/seat@rig.log", mode: 0o600 },
    ]);
    expect(files.readText("/transcripts/rig/seat@rig.log")).toMatch(/^--- SESSION BOUNDARY: restore at \S+ ---\n$/);
  });

  it("ensureTranscriptDir creates the rig folder 0700", () => {
    const files = memoryFiles();
    expect(new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator }).ensureTranscriptDir("rig")).toBe(true);
    expect(files.ops).toEqual([{ op: "makeFolder", path: "/transcripts/rig", mode: 0o700 }]);
  });

  it("readTail, readFull and grep read through the port and close every reader they open", () => {
    const files = memoryFiles();
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator });
    files.files.set("/transcripts/rig/seat@rig.log", { body: Buffer.from("alpha\nbeta\ngamma\n", "utf-8"), mode: 0o600 });
    expect(store.readTail("rig", "seat@rig", 2)).toBe("beta\ngamma\n");
    expect(store.readFull("rig", "seat@rig")).toBe("alpha\nbeta\ngamma\n");
    expect(store.grep("rig", "seat@rig", "^b")).toEqual(["beta"]);
    const opened = files.ops.filter((o) => o.op === "openRead").length;
    expect(opened).toBeGreaterThan(0);
    expect(files.ops.filter((o) => o.op === "close").length).toBe(opened);
  });

  it("a missing transcript is null on every read and capture_missing in health, through the port", () => {
    const files = memoryFiles();
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator });
    expect(store.readTail("rig", "seat@rig", 5)).toBeNull();
    expect(store.readFull("rig", "seat@rig")).toBeNull();
    expect(store.grep("rig", "seat@rig", "x")).toBeNull();
    expect(store.getIngestHealth("rig", "seat@rig")).toEqual({ state: "unavailable", reason: "capture_missing", lastCapturedAt: null });
    expect(files.ops).toEqual([]);
  });

  it("an empty transcript reads as an empty tail and capture_empty", () => {
    const files = memoryFiles();
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator });
    files.files.set("/transcripts/rig/seat@rig.log", { body: Buffer.alloc(0), mode: 0o600 });
    expect(store.readTail("rig", "seat@rig", 5)).toBe("");
    expect(store.getIngestHealth("rig", "seat@rig").reason).toBe("capture_empty");
  });

  it("a reader that comes up short is an I/O failure (null), never NUL padding, and is still closed", () => {
    const files = memoryFiles();
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator });
    files.files.set("/transcripts/rig/seat@rig.log", { body: Buffer.from("one\ntwo\n", "utf-8"), mode: 0o600 });
    const open = files.openRead.bind(files);
    files.openRead = (path) => ({ ...open(path), read: () => 0 });
    expect(store.readTail("rig", "seat@rig", 1)).toBeNull();
    expect(files.ops.filter((o) => o.op === "close")).toHaveLength(1);
  });
});

describe("o9o.69: transcript rotation through the TranscriptFiles port", () => {
  it("a capture is written to a 0600 temp in a 0700 folder and renamed over the transcript", async () => {
    const files = memoryFiles();
    const host = { capturePaneContent: vi.fn(() => Promise.resolve("pane line\n")) };
    rotator.startTranscriptRotation(files, host, "seat@rig", "/transcripts/rig/seat@rig.log", { lines: 10, pollIntervalMs: 60_000 }, memoryLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    await vi.waitFor(() => { expect(files.files.has("/transcripts/rig/seat@rig.log")).toBe(true); });
    rotator.stop("seat@rig");
    const tmp = `/transcripts/rig/seat@rig.log.tmp.${String(process.pid)}`;
    expect(files.ops).toEqual([
      { op: "makeFolder", path: "/transcripts/rig", mode: 0o700 },
      { op: "write", path: tmp, mode: 0o600 },
      { op: "rename", path: tmp, to: "/transcripts/rig/seat@rig.log" },
    ]);
    expect(files.readText("/transcripts/rig/seat@rig.log")).toBe("pane line\n");
  });

  it("keeps the transcript's boundary markers above the capture, and does not rewrite identical bytes", async () => {
    const files = memoryFiles();
    const path = "/transcripts/rig/seat@rig.log";
    files.files.set(path, { body: Buffer.from("--- SESSION BOUNDARY: restore at t ---\nold\n", "utf-8"), mode: 0o600 });
    const host = { capturePaneContent: vi.fn(() => Promise.resolve("new\n")) };
    rotator.startTranscriptRotation(files, host, "seat@rig", path, { lines: 10, pollIntervalMs: 60_000 }, memoryLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    await vi.waitFor(() => { expect(files.ops.some((o) => o.op === "rename")).toBe(true); });
    rotator.stop("seat@rig");
    expect(files.readText(path)).toBe("--- SESSION BOUNDARY: restore at t ---\nnew\n");

    files.ops.length = 0;
    rotator.startTranscriptRotation(files, host, "seat@rig", path, { lines: 10, pollIntervalMs: 60_000 }, memoryLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    await vi.waitFor(() => { expect(host.capturePaneContent).toHaveBeenCalledTimes(2); });
    await new Promise((r) => setImmediate(r));
    rotator.stop("seat@rig");
    expect(files.ops).toEqual([]);
  });
});

// Review of 774828445 (verify-qa): a store built without the port only stored `undefined`, and its methods catch, so every
// call silently answered false or null (sessions-routes.test.ts built one from a bare path). Without the port nothing can
// work, so construction refuses, and so does starting a rotation. Built through Reflect so the call can omit the port.
describe("o9o.69: no TranscriptFiles port is refused at the start, never a silent no-op", () => {
  it.each([
    ["options without files", { transcriptsRoot: "/transcripts", enabled: true }],
    ["a bare root path", "/transcripts"],
    ["no options", undefined],
  ])("a TranscriptStore from %s throws, naming the port", (_label, arg) => {
    expect(() => { Reflect.construct(TranscriptStore, arg === undefined ? [] : [arg]); }).toThrow(/TranscriptFiles port/);
  });

  it("an object that is not a port is refused", () => {
    expect(() => { Reflect.construct(TranscriptStore, [{ files: {}, transcriptsRoot: "/transcripts" }]); }).toThrow(/TranscriptFiles port/);
  });

  // Written out here, not imported from the module under test.
  it.each(["exists", "stat", "makeFolder", "append", "readText", "write", "rename", "openRead"])("a port without %s is refused", (op) => {
    const partial = Object.fromEntries(Object.entries(memoryFiles()).filter(([name]) => name !== op));
    expect(() => { Reflect.construct(TranscriptStore, [{ files: partial, loopYield: memoryLoopYield, transcriptsRoot: "/transcripts" }]); }).toThrow(/TranscriptFiles port/);
    expect(() => new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files: memoryFiles(), loopYield: memoryLoopYield, transcriptsRoot: "/transcripts", rotator })).not.toThrow();
  });

  const invokeStartRotation = (args: unknown[]): void => {
    const fn: unknown = Reflect.get(rotator, "startTranscriptRotation");
    if (typeof fn !== "function") throw new Error("missing startTranscriptRotation");
    Reflect.apply(fn, rotator, args);
  };

  it("starting a rotation without a port throws and leaves no rotation running", () => {
    const host = { capturePaneContent: vi.fn(() => Promise.resolve("x\n")) };
    expect(() => { invokeStartRotation([undefined, host, "seat@rig", "/transcripts/rig/seat@rig.log", { lines: 1, pollIntervalMs: 60_000 }, memoryLoopYield]); })
      .toThrow(/TranscriptFiles port/);
    expect(rotator.getActiveCount()).toBe(0);
    expect(host.capturePaneContent).not.toHaveBeenCalled();
  });

  it("a refused start leaves the session's running rotation alone", () => {
    const host = { capturePaneContent: vi.fn(() => Promise.resolve("x\n")) };
    rotator.startTranscriptRotation(memoryFiles(), host, "seat@rig", "/transcripts/rig/seat@rig.log", { lines: 1, pollIntervalMs: 60_000 }, memoryLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    expect(rotator.getActiveCount()).toBe(1);
    expect(() => { invokeStartRotation([undefined, host, "seat@rig", "/transcripts/rig/seat@rig.log", { lines: 1, pollIntervalMs: 60_000 }, memoryLoopYield]); })
      .toThrow(/TranscriptFiles port/);
    expect(rotator.getActiveCount()).toBe(1);
    rotator.stop("seat@rig");
  });
});

describe("workspaces-4irw9: no LoopYield port is refused at the start, never a silent no-op", () => {
  const invokeStartRotation = (args: unknown[]): void => {
    const fn: unknown = Reflect.get(rotator, "startTranscriptRotation");
    if (typeof fn !== "function") throw new Error("missing startTranscriptRotation");
    Reflect.apply(fn, rotator, args);
  };

  it.each([
    ["options without loopYield", { files: memoryFiles(), transcriptsRoot: "/transcripts", enabled: true }],
    ["a non-object loopYield", { files: memoryFiles(), loopYield: null, transcriptsRoot: "/transcripts" }],
    ["an object without yieldToLoop", { files: memoryFiles(), loopYield: {}, transcriptsRoot: "/transcripts" }],
    ["a non-function yieldToLoop", { files: memoryFiles(), loopYield: { yieldToLoop: "nope" }, transcriptsRoot: "/transcripts" }],
  ])("a TranscriptStore from %s throws, naming the LoopYield port", (_label, arg) => {
    expect(() => { Reflect.construct(TranscriptStore, [arg]); }).toThrow(/TranscriptStore needs a LoopYield port/);
  });

  it.each([
    ["missing loopYield", undefined],
    ["null loopYield", null],
    ["object without yieldToLoop", {}],
    ["non-function yieldToLoop", { yieldToLoop: 42 }],
  ])("starting a rotation with %s throws and leaves no rotation running", (_label, badLoopYield) => {
    const host = { capturePaneContent: vi.fn(() => Promise.resolve("x\n")) };
    expect(() => {
      invokeStartRotation([
        memoryFiles(),
        host,
        "seat@rig",
        "/transcripts/rig/seat@rig.log",
        { lines: 1, pollIntervalMs: 60_000 },
        badLoopYield,
      ]);
    }).toThrow(/startTranscriptRotation needs a LoopYield port/);
    expect(rotator.getActiveCount()).toBe(0);
    expect(host.capturePaneContent).not.toHaveBeenCalled();
  });

  it("a start refused for a missing LoopYield leaves the session's running rotation alone", () => {
    const host = { capturePaneContent: vi.fn(() => Promise.resolve("x\n")) };
    rotator.startTranscriptRotation(memoryFiles(), host, "seat@rig", "/transcripts/rig/seat@rig.log", { lines: 1, pollIntervalMs: 60_000 }, memoryLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    expect(rotator.getActiveCount()).toBe(1);
    expect(() => {
      invokeStartRotation([
        memoryFiles(),
        host,
        "seat@rig",
        "/transcripts/rig/seat@rig.log",
        { lines: 1, pollIntervalMs: 60_000 },
        undefined,
      ]);
    }).toThrow(/startTranscriptRotation needs a LoopYield port/);
    expect(rotator.getActiveCount()).toBe(1);
    rotator.stop("seat@rig");
  });
});
