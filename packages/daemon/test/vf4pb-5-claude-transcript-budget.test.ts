// workspaces-vf4pb.5, review-318 F2: transcripts reach hundreds of MiB and the CLI waits 5 s, so one request reads a bounded part of them,
// says truncated for the rest, and the next request goes on from there: nothing already read is read again, only what was appended.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeTranscriptReplReader, type ClaudeSeatTranscriptTarget } from "../src/adapters/claude-transcript-repl.js";
import type { NativeClaudeReplRead } from "../src/domain/code-mode-exec/ports.js";

/** The bytes the reader asked the file system for: it reads through promisify(fs.read), so this must be in place before it is imported. */
const io = await vi.hoisted(async () => {
  const { default: realFs } = await import("node:fs");
  const { promisify } = await import("node:util");
  const read = promisify(realFs.read);
  const counter = { bytes: 0, fails: false };
  const counted = (fd: number, buffer: Buffer<ArrayBuffer>, offset: number, length: number, position: number): ReturnType<typeof read> => {
    if (counter.fails) throw new Error("EIO");
    counter.bytes += length;
    return read(fd, buffer, offset, length, position);
  };
  Object.defineProperty(realFs.read, promisify.custom, { value: counted, configurable: true });
  return counter;
});

const SESSION = "0d5c1a52-own";
const SEAT = "build-impl@openrig";
const EVERYTHING = { rig: null, seat: null, sinceIso: null };
const START_MS = Date.parse("2026-12-20T10:00:00.000Z");

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb5-budget-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function cell(id: string, minute: number): string {
  const timestamp = new Date(START_MS + minute * 60_000).toISOString();
  return JSON.stringify({ type: "assistant", sessionId: SESSION, timestamp, message: { role: "assistant", content: [{ type: "tool_use", id, name: "REPL", input: {} }] } });
}
function names(count: number, prefix = "c"): string[] {
  return Array.from({ length: count }, (_, n) => prefix + String(n).padStart(3, "0"));
}
function lines(count: number, prefix = "c"): string {
  return names(count, prefix).map((id, n) => cell(id, n) + "\n").join("");
}
function transcript(content: string, folder = dir): string {
  const file = path.join(folder, SESSION + ".jsonl");
  fs.writeFileSync(file, content);
  return file;
}
function target(transcriptPath: string, ownerSession = SEAT): ClaudeSeatTranscriptTarget {
  return { rigId: "openrig", ownerSession, conversation: { transcriptPath, conversationId: SESSION }, allowedRoots: [dir] };
}
function reader(targets: readonly ClaudeSeatTranscriptTarget[], limits: { requestBytes?: number; requestMs?: number; chunkBytes?: number; nowMs?: () => number } = {}): ClaudeTranscriptReplReader {
  return new ClaudeTranscriptReplReader({ targets: () => targets, ...limits });
}
/** One request's cells, status and the bytes it read. */
async function ask(subject: ClaudeTranscriptReplReader): Promise<{ readonly read: NativeClaudeReplRead; readonly cells: string[]; readonly status: string | undefined; readonly bytes: number }> {
  const before = io.bytes;
  const read = await subject.readNativeRepl(EVERYTHING);
  return { read, cells: read.facts.map((fact) => fact.blockId).sort(), status: read.coverage[0]?.status, bytes: io.bytes - before };
}

describe("review-318 F2: a request reads a bounded part of the transcripts and the next one goes on from there", () => {
  it("never reads past its byte budget, says truncated, and later requests finish the transcript without reading it twice", async () => {
    const file = transcript(lines(40));
    const subject = reader([target(file)], { chunkBytes: 1000, requestBytes: 3000 });
    const statuses: (string | undefined)[] = [];
    let total = 0;
    let found: string[] = [];
    while (statuses.length < 40 && statuses.at(-1) !== "complete") {
      const answer = await ask(subject);
      expect(answer.bytes).toBeGreaterThan(0);
      expect(answer.bytes).toBeLessThanOrEqual(3000);
      expect(answer.cells).toEqual(expect.arrayContaining(found));
      found = answer.cells;
      total += answer.bytes;
      statuses.push(answer.status);
    }
    expect(statuses.slice(0, -1).every((status) => status === "truncated")).toBe(true);
    expect(statuses.length).toBeGreaterThan(2);
    expect([statuses.at(-1), found]).toEqual(["complete", names(40)]);
    // Only the part of a line cut by a chunk's start is read again.
    expect(total).toBeLessThan(fs.statSync(file).size * 1.4);
    expect((await ask(subject)).bytes).toBe(0);
  });

  it("reads only what was appended, and a last line still being written counts once it is whole", async () => {
    const file = transcript(lines(40));
    const subject = reader([target(file)]);
    await ask(subject);
    const late = cell("late", 50);
    fs.appendFileSync(file, late.slice(0, 40));
    const half = await ask(subject);
    expect([half.cells, half.status]).toEqual([names(40), "complete"]);
    fs.appendFileSync(file, late.slice(40) + "\n");
    const whole = await ask(subject);
    expect([whole.cells, whole.status]).toEqual([[...names(40), "late"], "complete"]);
    expect(whole.bytes).toBeLessThan(late.length + 100);
  });

  it("finds appended lines at every chunk size", async () => {
    const appended = lines(3, "a");
    for (let chunkBytes = 1; chunkBytes <= appended.length + 1; chunkBytes += 7) {
      const file = transcript(lines(2));
      const subject = reader([target(file)], { chunkBytes });
      await ask(subject);
      fs.appendFileSync(file, appended);
      const { cells, status } = await ask(subject);
      expect([chunkBytes, cells, status]).toEqual([chunkBytes, [...names(3, "a"), ...names(2)], "complete"]);
    }
  });

  it("appended lines the budget did not reach leave the window uncovered", async () => {
    const file = transcript(lines(2));
    const subject = reader([target(file)], { chunkBytes: 1000, requestBytes: 1000 });
    expect((await ask(subject)).status).toBe("complete");
    fs.appendFileSync(file, lines(20, "n"));
    const behind = await ask(subject);
    expect(behind.read.coverage).toEqual([{ rigId: "openrig", ownerSession: SEAT, status: "truncated", coveredSince: null }]);
    expect(behind.cells.length).toBeLessThan(22);
  });

  it("reads a transcript afresh once it is shortened, rewritten or replaced", async () => {
    const file = transcript(lines(10));
    const subject = reader([target(file)]);
    expect((await ask(subject)).cells).toEqual(names(10));
    transcript(lines(3, "s"));
    expect((await ask(subject)).cells).toEqual(names(3, "s"));
    transcript(lines(9, "g"));
    expect((await ask(subject)).cells).toEqual(names(9, "g"));
    transcript(lines(9, "h"));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect((await ask(subject)).cells).toEqual(names(9, "h"));
    const kept = lines(9, "h");
    const replacement = path.join(dir, "replacement");
    fs.writeFileSync(replacement, kept.replace("h000", "r000") + lines(1, "z"));
    fs.renameSync(replacement, file);
    expect((await ask(subject)).cells).toEqual([...names(9, "h").slice(1), "r000", "z000"]);
  });

  it("seats take turns, so one long transcript leaves the others their newest records", async () => {
    const seats = [200, 40, 40].map((count, n) => {
      const folder = path.join(dir, String(n));
      fs.mkdirSync(folder);
      return target(transcript(lines(count), folder), "build-" + String(n) + "@openrig");
    });
    const { read, bytes } = await ask(reader(seats, { chunkBytes: 1000, requestBytes: 6000 }));
    expect(bytes).toBeLessThanOrEqual(6000);
    for (const seat of seats) expect(read.facts.some((fact) => fact.ownerSession === seat.ownerSession)).toBe(true);
    expect(read.coverage.map((entry) => entry.status)).toEqual(["truncated", "truncated", "truncated"]);
  });

  it("a read that fails makes that seat unreadable for the request, and the next request reads it afresh", async () => {
    const file = transcript(lines(5));
    const subject = reader([target(file)]);
    io.fails = true;
    const failed = await ask(subject);
    io.fails = false;
    expect(failed.read).toEqual({ facts: [], coverage: [{ rigId: "openrig", ownerSession: SEAT, status: "unreadable", coveredSince: null }], enumeration: "complete" });
    const next = await ask(subject);
    expect([next.cells, next.status]).toEqual([names(5), "complete"]);
  });

  it("forgets the transcript of a seat that is no longer live", async () => {
    const seat = target(transcript(lines(5)));
    let live = [seat];
    const subject = new ClaudeTranscriptReplReader({ targets: () => live });
    await ask(subject);
    live = [];
    await ask(subject);
    live = [seat];
    expect((await ask(subject)).bytes).toBeGreaterThan(0);
  });

  it("starts no read once its time is up, counting the time it waited for an earlier request", async () => {
    const file = transcript(lines(40));
    let now = 0;
    const subject = reader([target(file)], { chunkBytes: 1000, requestMs: 3, nowMs: () => now++ });
    const before = io.bytes;
    const [first, second] = await Promise.all([subject.readNativeRepl(EVERYTHING), subject.readNativeRepl(EVERYTHING)]);
    expect([first.coverage[0]?.status, second.coverage[0]?.status]).toEqual(["truncated", "truncated"]);
    expect(first.facts.length).toBeGreaterThan(0);
    expect(second.facts).toEqual(first.facts);
    expect(io.bytes - before).toBe(1000);
  });
});
