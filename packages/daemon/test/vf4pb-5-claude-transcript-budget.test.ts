// workspaces-vf4pb.5, review-318 F2: transcripts reach hundreds of MiB and the CLI waits 5 s, so one request reads a bounded part of them,
// says truncated for the rest, and the next request goes on from there: nothing already read is read again, only what was appended.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeTranscriptReplReader, type ClaudeSeatTranscriptTarget } from "../src/adapters/claude-transcript-repl.js";
import type { NativeClaudeReplRead } from "../src/domain/code-mode-exec/ports.js";
import { parseInstant } from "../src/domain/time-values.js";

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
function reader(targets: readonly ClaudeSeatTranscriptTarget[], limits: { requestBytes?: number; requestMs?: number; chunkBytes?: number; recordBytes?: number; nowMs?: () => number } = {}): ClaudeTranscriptReplReader {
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
    expect(total).toBe(fs.statSync(file).size);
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

/** A cell whose record is at least `bytes` long. */
function longCell(id: string, minute: number, bytes: number): string {
  return cell(id, minute).replace('{"type"', () => '{"padding":"' + "x".repeat(bytes) + '","type"');
}
/** Ask until the reader reads nothing more; every request must stay within its budget. */
async function askUntilDone(subject: ClaudeTranscriptReplReader, requestBytes: number): Promise<{ readonly statuses: (string | undefined)[]; readonly last: Awaited<ReturnType<typeof ask>>; readonly bytes: number }> {
  const statuses: (string | undefined)[] = [];
  let last = await ask(subject);
  let bytes = 0;
  while (last.bytes > 0) {
    expect(last.bytes).toBeLessThanOrEqual(requestBytes);
    statuses.push(last.status);
    bytes += last.bytes;
    if (statuses.length > 200) throw new Error("the reader never finished");
    last = await ask(subject);
  }
  return { statuses, last, bytes };
}

describe("review-318b F2: a record longer than one request may read never stops the reader", () => {
  it("counts the cell in a 65 MiB record behind a short one, within the reader's own limits", async () => {
    const file = transcript(longCell("older", 0, 65 * 1024 * 1024) + "\n" + cell("latest", 1) + "\n");
    const { statuses, last, bytes } = await askUntilDone(reader([target(file)]), 64 * 1024 * 1024);
    expect([statuses, last.cells, last.status]).toEqual([["truncated", "complete"], ["latest", "older"], "complete"]);
    expect(bytes).toBe(fs.statSync(file).size);
  });

  it("finds every cell once, reading no byte twice, wherever the long records are and at every chunk size", async () => {
    const long = longCell("long", 1, 300) + "\n";
    const other = longCell("other", 2, 300) + "\n";
    const contents = [long + lines(2), lines(2) + long, lines(1) + long + other + cell("end", 3) + "\n", long, long.trimEnd(), lines(1) + long.trimEnd()];
    for (const [n, content] of contents.entries()) {
      const expected = [...content.matchAll(/"id":"(\w+)"/g)].map((match) => match[1]).sort();
      for (const chunkBytes of [1, 2, 7, 64, 150, 299, 512, 4096]) {
        const file = transcript(content);
        const { last, bytes } = await askUntilDone(reader([target(file)], { chunkBytes, requestBytes: 100 }), 100);
        expect([n, chunkBytes, last.cells, last.status, bytes]).toEqual([n, chunkBytes, expected, "complete", fs.statSync(file).size]);
      }
    }
  });

  it("gets through a long record appended later, though the transcript grows between the requests", async () => {
    const file = transcript(lines(2));
    const subject = reader([target(file)], { chunkBytes: 50, requestBytes: 200 });
    await askUntilDone(subject, 200);
    fs.appendFileSync(file, longCell("long", 5, 600) + "\n");
    for (const [n, id] of names(3, "n").entries()) {
      expect((await ask(subject)).status).toBe("truncated");
      fs.appendFileSync(file, cell(id, 6 + n) + "\n");
    }
    const { last } = await askUntilDone(subject, 200 + 64);
    expect([last.cells, last.status]).toEqual([[...names(2), "long", ...names(3, "n")], "complete"]);
  });

  it("passes over a record above the ceiling, reads what is behind it, and says partial, never complete", async () => {
    for (const chunkBytes of [1, 50, 200]) {
      const file = transcript(cell("before", 0) + "\n" + longCell("lost", 200, 900) + "\n" + cell("after", 201) + "\n");
      const subject = reader([target(file)], { chunkBytes, requestBytes: 300, recordBytes: 500 });
      const { last, bytes } = await askUntilDone(subject, 300);
      expect([last.cells, bytes]).toEqual([["after", "before"], fs.statSync(file).size]);
      // The record passed over is no newer than the one after it: a window from an hour past that one is whole.
      const coveredSince = new Date(START_MS + (201 + 60) * 60_000).toISOString();
      expect(last.read.coverage).toEqual([{ rigId: "openrig", ownerSession: SEAT, status: "partial", coveredSince }]);
    }
  });

  it("with two records above the ceiling, what is covered starts after the newer one, and a window past it reads no further than it must", async () => {
    const content = [cell("first", 0), longCell("lost", 100, 900), cell("mid", 200), longCell("gone", 300, 900), cell("end", 400)].map((line) => line + "\n").join("");
    const subject = reader([target(transcript(content))], { chunkBytes: 50, requestBytes: 300, recordBytes: 500 });
    const { last } = await askUntilDone(subject, 300);
    expect(last.cells).toEqual(["end", "first", "mid"]);
    expect(last.read.coverage[0]).toMatchObject({ status: "partial", coveredSince: new Date(START_MS + 460 * 60_000).toISOString() });
    const recent = reader([target(transcript(content))], { chunkBytes: 50, recordBytes: 500 });
    const before = io.bytes;
    const windowed = await recent.readNativeRepl({ ...EVERYTHING, sinceIso: parseInstant(new Date(START_MS + 270 * 60_000).toISOString()) });
    expect(windowed.coverage[0]).toMatchObject({ status: "truncated", coveredSince: new Date(START_MS + 460 * 60_000).toISOString() });
    expect(io.bytes - before).toBeLessThan(content.length - 900);
  });

  it("an appended record above the ceiling leaves nothing covered until a later record dates it", async () => {
    const file = transcript(lines(2));
    // Each request may also check the 64 bytes it read last.
    const most = 300 + 64;
    const subject = reader([target(file)], { chunkBytes: 50, requestBytes: 300, recordBytes: 500 });
    expect((await askUntilDone(subject, 300)).last.status).toBe("complete");
    fs.appendFileSync(file, longCell("lost", 5, 900));
    const unfinished = (await askUntilDone(subject, most)).last;
    expect([unfinished.cells, unfinished.read.coverage[0]]).toEqual([names(2), { rigId: "openrig", ownerSession: SEAT, status: "partial", coveredSince: null }]);
    fs.appendFileSync(file, "\n");
    expect((await askUntilDone(subject, most)).last.read.coverage[0]).toEqual({ rigId: "openrig", ownerSession: SEAT, status: "partial", coveredSince: null });
    fs.appendFileSync(file, cell("next", 10) + "\n" + cell("last", 400) + "\n");
    const dated = (await askUntilDone(subject, most)).last;
    expect(dated.cells).toEqual([...names(2), "last", "next"]);
    expect(dated.read.coverage[0]?.status).toBe("partial");
    expect(dated.read.coverage[0]?.coveredSince).toBe(new Date(START_MS + 70 * 60_000).toISOString());
  });

  it("a transcript that is only a record above the ceiling is partial with nothing found, not a zero", async () => {
    const file = transcript(longCell("lost", 0, 900) + "\n");
    const { last } = await askUntilDone(reader([target(file)], { chunkBytes: 50, requestBytes: 300, recordBytes: 500 }), 300);
    expect(last.read).toEqual({ facts: [], coverage: [{ rigId: "openrig", ownerSession: SEAT, status: "partial", coveredSince: null }], enumeration: "complete" });
  });

  it("starts again from the new end when the transcript grows before the end of its last whole line was found", async () => {
    const file = transcript(lines(2) + cell("half", 3));
    const subject = reader([target(file)], { chunkBytes: 45, requestBytes: 45 });
    expect((await ask(subject)).status).toBe("truncated");
    fs.appendFileSync(file, "\n" + cell("next", 4) + "\n");
    const { last } = await askUntilDone(subject, 45);
    expect([last.cells, last.status]).toEqual([[...names(2), "half", "next"], "complete"]);
  });

  it("notices a rewrite that grew the transcript, though the last read took a single byte", async () => {
    const file = transcript(lines(4));
    const subject = reader([target(file)]);
    await ask(subject);
    fs.appendFileSync(file, "\n");
    await ask(subject);
    transcript(lines(4, "q") + "\n" + lines(1, "z"));
    expect((await ask(subject)).cells).toEqual([...names(4, "q"), "z000"]);
  });

  it("a chunk larger than the request may read is cut to it", async () => {
    const file = transcript(lines(10));
    const { last } = await askUntilDone(reader([target(file)], { chunkBytes: 1000, requestBytes: 90 }), 90);
    expect([last.cells, last.status]).toEqual([names(10), "complete"]);
  });
});
