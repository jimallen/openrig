// workspaces-l3ukg. The gate of the pump looks a message up in the file its prompt lands in, and read that file in one piece on the one thread of the daemon:
// the longer the conversation, the longer nobody else was answered. It now reads in pieces and lets others run between them. Every lookup still reads the
// whole file: nothing short of that proves an old part unchanged (review-370 F1), and a marker missed sends a message twice, one kept from a text that is
// gone hides a loss.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexRolloutBodies, codexRolloutMarkers, codexSeatGate } from "../src/adapters/codex-seat-gate.js";
import { hookSeatGate } from "../src/adapters/hook-seat-gate.js";
import { HookSeenStore, seatGateFolder, seatGateRoot, transcriptHasPromptInPieces, transcriptMarkers } from "../src/adapters/hook-seen-store.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";

const SEAT = "dev.a@rig";
const NONCE = "a".repeat(32);
/** Restated here on purpose: a pin must not import the recipe it pins. */
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const promptOf = (id: string): string => `hello é😀\n[openrig-msg ${id}:${NONCE}]`;
const bodyOf = (id: string): string => `the long text of ${id}, é😀`;

const claudeLine = (text: string): string => JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: text } });
const codexLine = (role: string, text: string): string => JSON.stringify({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
/** One record that is no prompt. */
const filler = (bytes: number): string => JSON.stringify({ type: "assistant", text: "f".repeat(bytes) });

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(process.env["OPENRIG_TEST_SCRATCH_ROOT"] ?? os.tmpdir(), "prompt-file-")); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const storeOf = (): HookSeenStore => new HookSeenStore(seatGateRoot(home), systemClock);
function declareGate(transcriptPath: string): void {
  const dir = path.join(seatGateRoot(home), seatGateFolder(SEAT));
  fs.mkdirSync(path.join(dir, "seen"), { recursive: true });
  fs.writeFileSync(path.join(dir, "gate.json"), JSON.stringify({ version: 3, transcriptPath }));
}
/** What the relay records of a long message: it names the text the agent was given, and is not settled yet. */
function recordBody(id: string): void {
  const record = { id, nonce: NONCE, recordedAt: systemClock.now(), via: "hook", agentPid: null, transcriptPath: null, durable: false, bodySha256: sha(bodyOf(id)) };
  fs.writeFileSync(path.join(seatGateRoot(home), seatGateFolder(SEAT), "seen", sha(`${id}:${NONCE}`)), JSON.stringify(record));
}
const claudeGate = (file: string) => hookSeatGate({ store: storeOf(), nonceOf: () => NONCE, transcriptsOf: () => [file], fileIncludes: transcriptHasPromptInPieces, clock: systemClock });
const codexGate = (file: string) => codexSeatGate({ store: storeOf(), nonceOf: () => NONCE, rolloutPathOf: () => file, clock: systemClock });

/** The most `run` read from files, in bytes, before others got a turn: within one round of the event loop, blocking reads included. */
async function mostReadInOneRound(run: () => Promise<unknown>): Promise<number> {
  const probe = await fs.promises.open(home, "r");
  const handles = Object.getPrototypeOf(probe) as fs.promises.FileHandle;
  await probe.close();
  const inPieces = vi.spyOn(handles, "read");
  const blocking = vi.spyOn(fs, "readSync");
  const whole = vi.spyOn(fs, "readFileSync");
  const readSoFar = (): number => {
    let bytes = 0;
    for (const result of inPieces.mock.settledResults) if (result.type === "fulfilled") bytes += result.value.bytesRead;
    for (const result of blocking.mock.results) if (result.type === "return") bytes += result.value;
    for (const result of whole.mock.results) if (result.type === "return") bytes += Buffer.byteLength(result.value);
    return bytes;
  };
  const seen = { before: 0, most: 0, done: false };
  const turn = (): void => {
    const now = readSoFar();
    seen.most = Math.max(seen.most, now - seen.before);
    seen.before = now;
    if (!seen.done) setImmediate(turn);
  };
  setImmediate(turn);
  try {
    await run();
    seen.done = true;
    turn();
    return seen.most;
  } finally { inPieces.mockRestore(); blocking.mockRestore(); whole.mockRestore(); }
}

describe("a gate lookup in a long conversation lets the daemon answer others while it reads", () => {
  const MB = 1024 * 1024;
  const gates: readonly (readonly [string, (file: string) => Promise<unknown>])[] = [
    ["the Claude gate", (file) => claudeGate(file).lookup(SEAT, messageId("absent"))],
    ["the Codex gate, by marker", (file) => codexGate(file).lookup(SEAT, messageId("absent"))],
    ["the Codex gate, by the text of a long message", (file) => codexGate(file).lookup(SEAT, messageId("waiting"))],
  ];
  for (const [name, look] of gates) {
    it(name, async () => {
      const file = path.join(home, "long.jsonl");
      declareGate(file);
      recordBody("waiting");
      const most: number[] = [];
      for (const megabytes of [4, 16]) {
        fs.writeFileSync(file, `${Array.from({ length: megabytes * 16 }, () => filler(65536)).join("\n")}\n`);
        most.push(await mostReadInOneRound(() => look(file)));
      }
      const said = `most bytes read in one round, 4 and 16 MB files: ${most.join(", ")}`;
      expect(Math.min(...most), said).toBeGreaterThan(MB / 2);  // the instrument sees the reads
      expect(Math.max(...most), said).toBeLessThan(2 * MB);
    });
  }
});

/** Runs `act` after a piece was read and before the reader gets it, the first `times` times. */
async function betweenPieces<T>(act: () => void, times: number, run: () => Promise<T>): Promise<T> {
  const probe = await fs.promises.open(home, "r");
  const handles = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  const real = handles.read;
  let left = times;
  const spy = vi.spyOn(handles, "read").mockImplementation(async function read(this: unknown, ...args: unknown[]) {
    const piece = await Reflect.apply(real, this, args);
    if (left > 0) { left -= 1; act(); }
    return piece;
  });
  try {
    const result = await run();
    expect(left, "the file was read in fewer pieces than it changed").toBe(0);
    return result;
  } finally { spy.mockRestore(); }
}

interface Format {
  readonly name: string;
  readonly line: (id: string) => string;
  /** The ids a read of the file finds, or null when the file cannot be read. */
  readonly ids: (file: string, asked: readonly string[]) => string[] | null;
  /** What the gate says of a message. */
  readonly decide: (file: string, id: string) => Promise<string>;
  readonly found: string;
  readonly missing: string;
  /** The Codex reader takes a last line that parses before its newline is there; the Claude reader does not. */
  readonly takesUnfinished: boolean;
}
const byMarker = (read: (file: string) => ReadonlyMap<string, unknown> | null) => (file: string, asked: readonly string[]): string[] | null => {
  const found = read(file);
  return found === null ? null : asked.filter((id) => found.has(`${id}:${NONCE}`));
};
const FORMATS: readonly Format[] = [
  { name: "Claude prompts", line: (id) => claudeLine(promptOf(id)), ids: byMarker((file) => transcriptMarkers(file)),
    decide: async (file, id) => (await claudeGate(file).lookup(SEAT, messageId(id))).kind, found: "seen", missing: "not_seen", takesUnfinished: false },
  { name: "Codex prompts", line: (id) => codexLine("user", promptOf(id)), ids: byMarker(codexRolloutMarkers),
    decide: async (file, id) => (await codexGate(file).lookup(SEAT, messageId(id))).kind, found: "seen", missing: "not_seen", takesUnfinished: true },
  { name: "Codex long-message texts", line: (id) => codexLine("developer", bodyOf(id)),
    ids: (file, asked) => { const found = codexRolloutBodies(file); return found === null ? null : asked.filter((id) => found.has(sha(bodyOf(id)))); },
    decide: async (file, id) => { recordBody(id); return (await codexGate(file).lookup(SEAT, messageId(id))).kind; }, found: "seen", missing: "unavailable", takesUnfinished: true },
];

for (const format of FORMATS) {
  describe(`${format.name}: a lookup decides by what the file holds now`, () => {
    const ASKED = ["m-1", "m-2", "m-3", "m-4"];
    let file: string;
    beforeEach(() => { file = path.join(home, "p.jsonl"); declareGate(file); });
    const lines = (...ids: string[]): string => ids.map((id) => `${format.line(id)}\n`).join("");
    /** By the readers that run in one piece and by the gate, which reads in pieces. */
    const expectHolds = async (...ids: string[]): Promise<void> => {
      expect(format.ids(file, ASKED)).toEqual(ids);
      for (const id of ASKED) expect(await format.decide(file, id), id).toBe(ids.includes(id) ? format.found : format.missing);
    };

    it("records are added, one lookup after another", async () => {
      await expectHolds();
      fs.writeFileSync(file, lines("m-1"));
      await expectHolds("m-1");
      fs.appendFileSync(file, lines("m-2"));
      await expectHolds("m-1", "m-2");
      fs.appendFileSync(file, `${filler(9000)}\n${lines("m-3", "m-1")}`);
      await expectHolds("m-1", "m-2", "m-3");
    });

    it("the last line is cut anywhere", async () => {
      const second = Buffer.from(lines("m-2"));
      for (let cut = 0; cut <= second.length; cut += 1) {
        fs.writeFileSync(file, Buffer.concat([Buffer.from(lines("m-1")), second.subarray(0, cut)]));
        const whole = cut === second.length || (format.takesUnfinished && cut === second.length - 1);
        expect(format.ids(file, ASKED), `cut at ${String(cut)}`).toEqual(whole ? ["m-1", "m-2"] : ["m-1"]);
        expect(await format.decide(file, "m-2"), `cut at ${String(cut)}`).toBe(whole ? format.found : format.missing);
      }
    });

    it("a last line that read as a record goes on, and is none after all", async () => {
      fs.writeFileSync(file, `${lines("m-1")}${format.line("m-2")}`);
      await expectHolds(...(format.takesUnfinished ? ["m-1", "m-2"] : ["m-1"]));
      fs.appendFileSync(file, " and more\n");
      await expectHolds("m-1");
    });

    it("another file takes its place, alike in all but one early record", async () => {
      const rest = `${filler(20_000)}\n`;
      fs.writeFileSync(file, lines("m-1") + rest);
      await expectHolds("m-1");
      const next = path.join(home, "next.jsonl");
      fs.writeFileSync(next, lines("m-2") + rest + lines("m-3"));
      fs.renameSync(next, file);
      await expectHolds("m-2", "m-3");
    });

    // review-370 F1: the inode stays, the size grows, and the 20,000 bytes before the old end are the same.
    it("it is emptied and written again past its old length, alike in all but one early record", async () => {
      const rest = `${filler(20_000)}\n`;
      fs.writeFileSync(file, lines("m-1") + rest);
      await expectHolds("m-1");
      const before = fs.statSync(file).ino;
      fs.truncateSync(file, 0);
      fs.appendFileSync(file, lines("m-2") + rest + lines("m-3"));
      expect(fs.statSync(file).ino).toBe(before);
      await expectHolds("m-2", "m-3");
    });

    it("it is cut back, grown, deleted, and written again", async () => {
      fs.writeFileSync(file, lines("m-1", "m-2", "m-3"));
      await expectHolds("m-1", "m-2", "m-3");
      fs.truncateSync(file, Buffer.byteLength(lines("m-1")));
      await expectHolds("m-1");
      fs.appendFileSync(file, `${filler(500)}\n${lines("m-4")}`);
      await expectHolds("m-1", "m-4");
      fs.rmSync(file);
      await expectHolds();
      fs.writeFileSync(file, lines("m-2"));
      await expectHolds("m-2");
    });

    it("it cannot be read for a while: that says nothing", async () => {
      fs.writeFileSync(file, lines("m-1"));
      fs.chmodSync(file, 0o000);
      expect(format.ids(file, ASKED)).toBeNull();
      expect(await format.decide(file, "m-1")).toBe("unavailable");
      fs.chmodSync(file, 0o600);
      await expectHolds("m-1");
    });

    // review-370b F1: the file changes after its first piece was read, and the marker asked for is in that piece, before or after.
    const rest = `${filler(2 * 1024 * 1024)}\n`;
    const WHOLE_SECOND = 1_000_000_000;  // so that it can be set back exactly
    const changes: readonly (readonly [string, (text: string) => void])[] = [
      ["another file takes its place", (text) => { fs.writeFileSync(path.join(home, "next"), text); fs.renameSync(path.join(home, "next"), file); }],
      ["it is emptied and written again, no longer than it was", (text) => { fs.truncateSync(file, 0); fs.writeFileSync(file, text); }],
      ["it is emptied and written again, longer", (text) => { fs.truncateSync(file, 0); fs.writeFileSync(file, text + rest); }],
      ["it is written again and its time set back", (text) => { fs.writeFileSync(file, text); fs.utimesSync(file, WHOLE_SECOND, WHOLE_SECOND); }],
    ];
    for (const [name, change] of changes) {
      it(`between two pieces ${name}: the answer is of what it holds then`, async () => {
        for (const [asked, expected] of [["m-1", format.missing], ["m-2", format.found]] as const) {
          fs.writeFileSync(file, lines("m-1") + rest);
          fs.utimesSync(file, WHOLE_SECOND, WHOLE_SECOND);
          expect(await betweenPieces(() => { change(lines("m-2") + rest); }, 1, () => format.decide(file, asked)), asked).toBe(expected);
        }
      });
    }

    it("between two pieces it is deleted: it holds nothing", async () => {
      fs.writeFileSync(file, lines("m-1") + rest);
      expect(await betweenPieces(() => { fs.rmSync(file); }, 1, () => format.decide(file, "m-1"))).toBe(format.missing);
    });

    it("it is written during every read in pieces: it is read in one go, and answered", async () => {
      fs.writeFileSync(file, lines("m-1") + rest);
      const append = (): void => { fs.appendFileSync(file, lines("m-3")); };
      const inOneGo = vi.spyOn(fs, "openSync");
      try {
        // Three reads of three pieces each, written after every piece.
        expect(await betweenPieces(append, 9, () => format.decide(file, "m-1"))).toBe(format.found);
        expect(await betweenPieces(append, 9, () => format.decide(file, "m-2"))).toBe(format.missing);
        expect(inOneGo.mock.calls.filter(([target]) => target === file)).toHaveLength(2);
      } finally { inOneGo.mockRestore(); }
    });

    it("it is written during the first two reads in pieces: the third answers, and nothing is read in one go", async () => {
      fs.writeFileSync(file, lines("m-1") + rest);
      const inOneGo = vi.spyOn(fs, "openSync");
      try {
        expect(await betweenPieces(() => { fs.appendFileSync(file, lines("m-3")); }, 6, () => format.decide(file, "m-1"))).toBe(format.found);
        expect(inOneGo.mock.calls.filter(([target]) => target === file)).toHaveLength(0);
      } finally { inOneGo.mockRestore(); }
    });

    it("it changes even while it is read in one go: neither seen nor not seen", async () => {
      fs.writeFileSync(file, lines("m-1") + rest);
      const append = (): void => { fs.appendFileSync(file, lines("m-3")); };
      const realOpen = fs.openSync;
      const spy = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => { if (target === file && flags === "r") append(); return realOpen(target, flags, mode); });
      try {
        for (const id of ["m-1", "m-2"]) expect(await betweenPieces(append, 9, () => format.decide(file, id)), id).toBe("unavailable");
      } finally { spy.mockRestore(); }
    });

    it("a record lies across two pieces, wherever they meet", async () => {
      const piece = 1024 * 1024;
      const record = Buffer.byteLength(lines("m-1"));
      const around = Buffer.byteLength(`${filler(0)}\n`);
      for (const before of [1, 2, Math.floor(record / 2), record - 2, record - 1, record]) {
        fs.writeFileSync(file, `${filler(piece - before - around)}\n${lines("m-1")}${filler(10)}\n${lines("m-2")}`);
        await expectHolds("m-1", "m-2");
      }
      fs.writeFileSync(file, `${filler(3 * piece)}\n${lines("m-3")}`);
      await expectHolds("m-3");
    });
  });
}

describe("what changed while the file was read", () => {
  const OLD = "1999-01-01T00:00:00.000Z";
  const seenFile = (id: string): string => path.join(seatGateRoot(home), seatGateFolder(SEAT), "seen", sha(`${id}:${NONCE}`));
  const write = (extra: Record<string, unknown>): void => {
    fs.writeFileSync(seenFile("m-1"), JSON.stringify({ id: "m-1", nonce: NONCE, recordedAt: OLD, via: "hook", agentPid: null, transcriptPath: null, durable: false, bodySha256: sha(bodyOf("m-1")), ...extra }));
  };
  /** A gate whose agent file holds nothing, and `meanwhile` happens before it has said so. */
  const gateDuring = (meanwhile: () => void) => {
    const look = (): Promise<boolean> => { meanwhile(); return Promise.resolve(false); };
    return hookSeatGate({ store: storeOf(), nonceOf: () => NONCE, transcriptsOf: () => [path.join(home, "t.jsonl")], fileIncludes: look, bodyOnFile: look, clock: systemClock });
  };
  beforeEach(() => { declareGate(path.join(home, "t.jsonl")); });

  it("the hook recorded the message: it is seen, not sent again", async () => {
    const gate = gateDuring(() => { write({ durable: true }); });
    expect(await gate.lookup(SEAT, messageId("m-1"))).toMatchObject({ kind: "seen", record: { recordedAtText: OLD } });
  });

  it("the record was settled: it is seen, and it stays", async () => {
    write({});
    expect(await gateDuring(() => { write({ durable: true }); }).lookup(SEAT, messageId("m-1"))).toMatchObject({ kind: "seen" });
    expect([fs.existsSync(seenFile("m-1")), storeOf().resentOf(SEAT, { id: "m-1", nonce: NONCE })]).toEqual([true, 0]);
  });

  it("another record took its place: nothing is said of it yet, and it stays", async () => {
    write({});
    const gate = gateDuring(() => { write({ recordedAt: "1999-01-02T00:00:00.000Z" }); });
    expect(await gate.lookup(SEAT, messageId("m-1"))).toEqual({ kind: "unavailable", cause: "body_unconfirmed" });
    expect([fs.existsSync(seenFile("m-1")), storeOf().resentOf(SEAT, { id: "m-1", nonce: NONCE })]).toEqual([true, 0]);
  });

  it("the seat moved to another conversation, or the message to another nonce: neither seen nor not seen, and nothing is cleared", async () => {
    write({});
    for (const fresh of [false, true]) {
      if (fresh) fs.rmSync(seenFile("m-1"));
      for (const moved of ["conversation", "nonce"]) {
        for (const answer of [true, false]) {
          let now = "before";
          const look = (): Promise<boolean> => { now = "after"; return Promise.resolve(answer); };
          const gate = hookSeatGate({ store: storeOf(), clock: systemClock, fileIncludes: look, bodyOnFile: look,
            nonceOf: () => (moved === "nonce" && now === "after" ? "b".repeat(32) : NONCE),
            transcriptsOf: () => [path.join(home, moved === "conversation" ? now : "same")] });
          expect(await gate.lookup(SEAT, messageId("m-1")), `${moved}, ${String(answer)}`).toEqual({ kind: "unavailable", cause: "transcript_changed" });
          expect(fs.existsSync(seenFile("m-1"))).toBe(!fresh);
        }
      }
    }
  });

  it("the files changed as fast as they were read: neither seen nor not seen, however old the record, and nothing is cleared", async () => {
    for (const recorded of [true, false]) {
      if (recorded) write({});
      else fs.rmSync(seenFile("m-1"));
      const look = () => Promise.resolve("changing" as const);
      const gate = hookSeatGate({ store: storeOf(), nonceOf: () => NONCE, transcriptsOf: () => [path.join(home, "t.jsonl")], fileIncludes: look, bodyOnFile: look, clock: systemClock });
      expect(await gate.lookup(SEAT, messageId("m-1"))).toEqual({ kind: "unavailable", cause: "transcript_changed" });
      expect([fs.existsSync(seenFile("m-1")), storeOf().resentOf(SEAT, { id: "m-1", nonce: NONCE })]).toEqual([recorded, 0]);
    }
  });

  it("a long message is looked for in two files, and the first gets its text while the second is read: it is seen", async () => {
    const rollout = path.join(home, "rollout.jsonl");
    const other = path.join(home, "other.jsonl");
    for (const before of ["", undefined]) {
      write({ transcriptPath: other });
      if (fs.existsSync(rollout)) fs.rmSync(rollout);
      if (before !== undefined) fs.writeFileSync(rollout, before);
      fs.writeFileSync(other, `${filler(2 * 1024 * 1024)}\n`);
      const answer = await betweenPieces(() => { fs.appendFileSync(rollout, `${codexLine("developer", bodyOf("m-1"))}\n`); }, 1, () => codexGate(rollout).lookup(SEAT, messageId("m-1")));
      expect(answer.kind, before === undefined ? "it did not exist" : "it was empty").toBe("seen");
      expect(fs.existsSync(seenFile("m-1"))).toBe(true);
    }
  });

  it("two lookups at once send a lost text again once", async () => {
    write({});
    const gate = gateDuring(() => undefined);
    const both = await Promise.all([gate.lookup(SEAT, messageId("m-1")), gate.lookup(SEAT, messageId("m-1"))]);
    expect(both.map((l) => l.kind).sort()).toEqual(["not_seen", "unavailable"]);
    expect([fs.existsSync(seenFile("m-1")), storeOf().resentOf(SEAT, { id: "m-1", nonce: NONCE })]).toEqual([false, 1]);
  });
});
