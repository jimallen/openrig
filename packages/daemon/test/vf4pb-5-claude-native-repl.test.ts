// workspaces-vf4pb.5: the rules of the Claude transcript read. Which records are a REPL cell or a tool call made from one, whose they
// are, how much of the transcript was read, and what rig usage edg may claim from it: a transcript that was not read, or not far
// enough back, is unknown and never 0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeTranscriptReplReader, claudeTranscriptTargetsOf, type ClaudeSeatTranscriptTarget } from "../src/adapters/claude-transcript-repl.js";
import { openConfinedJsonl } from "../src/adapters/confined-jsonl-file.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteCodeModeExecStore } from "../src/adapters/sqlite-code-mode-exec-store.js";
import {
  claudeTranscriptCoversWindow,
  codeModeCallEvidence,
  type ClaudeNativeReplReader,
  type ClaudeTranscriptCoverage,
  type NativeClaudeReplFact,
  type NativeClaudeReplRead,
} from "../src/domain/code-mode-exec/ports.js";
import { validateGraph } from "../src/domain/edg/ports.js";
import { nodeId } from "../src/domain/node-id.js";
import { currentClaudeConversation, type ClaudeTranscriptSources } from "../src/domain/seat/ports.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { createFullTestDb } from "./helpers/test-app.js";

const SESSION = "0d5c1a52-own";
const SEAT = "build-impl@openrig";
const EVERYTHING = { rig: null, seat: null, sinceIso: null };

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb5-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(id: string, name: string, at: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", sessionId: SESSION, timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "é 日本" }, { type: "tool_use", id, name, input: {} }] }, ...extra });
}
const cell = (id: string, at: string, extra: Record<string, unknown> = {}): string => record(id, "REPL", at, extra);
const fromCell = (id: string, at: string): string => record(id, "Bash", at, { isVirtual: true });

function transcript(lines: readonly string[], ending = "\n"): string {
  const file = path.join(dir, `${SESSION}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + ending, "utf8");
  return file;
}
function target(transcriptPath: string | null, over: Partial<ClaudeSeatTranscriptTarget> = {}): ClaudeSeatTranscriptTarget {
  return { rigId: "openrig", ownerSession: SEAT, conversation: transcriptPath === null ? null : { transcriptPath, conversationId: SESSION }, allowedRoots: [dir], ...over };
}
function reader(targets: readonly ClaudeSeatTranscriptTarget[], limits: { requestBytes?: number; chunkBytes?: number } = {}): ClaudeTranscriptReplReader {
  return new ClaudeTranscriptReplReader({ targets: () => targets, ...limits });
}
const ids = (read: NativeClaudeReplRead, kind: NativeClaudeReplFact["kind"]): string[] => read.facts.filter((f) => f.kind === kind).map((f) => f.blockId).sort();

const T10 = "2026-12-20T10:00:00.000Z";

describe("vf4pb.5: which transcript records are Code Mode activity", () => {
  it("a REPL tool call by the model is a cell and a virtual repl_ call is a tool call made from one; nothing else counts", async () => {
    const file = transcript([
      cell("toolu_1", T10),
      fromCell("repl_1", T10),
      record("repl_2", "REPL", T10, { isVirtual: true }),
      record("repl-error-1", "REPL", T10, { isVirtual: true }),
      record("toolu_poll", "Poll", T10),
      record("toolu_bash", "Bash", T10),
      record("toolu_virtual", "Bash", T10, { isVirtual: true }),
      cell("toolu_subagent", T10, { isSidechain: true }),
      JSON.stringify({ type: "user", sessionId: SESSION, timestamp: T10, message: { content: "REPL" } }),
      "not json",
    ]);
    const read = await reader([target(file)]).readNativeRepl(EVERYTHING);
    expect(ids(read, "cell")).toEqual(["toolu_1"]);
    expect(ids(read, "tool_call")).toEqual(["repl_1", "repl_2"]);
    expect(read.facts[0]).toEqual({ kind: "cell", blockId: "toolu_1", rigId: "openrig", ownerSession: SEAT, createdAt: T10 });
    expect(read.coverage).toEqual([{ rigId: "openrig", ownerSession: SEAT, status: "complete", coveredSince: null }]);
  });

  it("a block repeated by a streamed record or an api-request-blob counts once, at its earliest time", async () => {
    const file = transcript([
      cell("toolu_1", "2026-12-20T10:00:05.000Z"),
      cell("toolu_1", T10),
      cell("toolu_1", "2026-12-20T10:00:09.000Z"),
      cell("toolu_1", T10, { type: "api-request-blob" }),
      cell("toolu_blob_only", T10, { type: "api-request-blob" }),
    ]);
    const read = await reader([target(file)]).readNativeRepl(EVERYTHING);
    expect(read.facts.map((f) => [f.blockId, f.createdAt])).toEqual([["toolu_1", T10]]);
  });

  it("records of another session are not this seat's work, a forked parent's copied history included", async () => {
    const file = transcript([
      cell("toolu_other", T10, { sessionId: "another-session" }),
      cell("toolu_parent", T10, { session_id: "parent-session" }),
      cell("toolu_own", T10, { session_id: SESSION }),
    ]);
    const read = await reader([target(file)]).readNativeRepl(EVERYTHING);
    expect(ids(read, "cell")).toEqual(["toolu_own"]);
  });
});

describe("vf4pb.5: how much of a transcript was read", () => {
  it("every chunk size finds the same records, with and without a final newline", async () => {
    const lines = [cell("toolu_1", T10), fromCell("repl_1", T10), "", cell("toolu_2", T10), fromCell("repl_2", T10)];
    for (const ending of ["\n", ""]) {
      const file = transcript(lines, ending);
      const size = fs.statSync(file).size;
      for (let chunkBytes = 1; chunkBytes <= size + 1; chunkBytes += 1) {
        const read = await reader([target(file)], { chunkBytes }).readNativeRepl(EVERYTHING);
        expect([chunkBytes, ids(read, "cell"), ids(read, "tool_call"), read.coverage[0]?.status]).toEqual([chunkBytes, ["toolu_1", "toolu_2"], ["repl_1", "repl_2"], "complete"]);
      }
    }
  });

  it("stops once the window is covered, an hour past its start, so a record written late is still counted", async () => {
    const file = transcript([
      cell("toolu_old", "2026-12-20T05:00:00.000Z"),
      cell("toolu_before_margin", "2026-12-20T07:59:00.000Z"),
      cell("toolu_late", "2026-12-20T09:05:00.000Z"),
      cell("toolu_disorder", "2026-12-20T08:30:00.000Z"),
      cell("toolu_new", T10),
    ]);
    const sinceIso = parseInstant("2026-12-20T09:00:00.000Z");
    const read = await reader([target(file)], { chunkBytes: 64 }).readNativeRepl({ ...EVERYTHING, sinceIso });
    expect(ids(read, "cell")).toEqual(["toolu_late", "toolu_new"]);
    expect(read.coverage).toEqual([{ rigId: "openrig", ownerSession: SEAT, status: "truncated", coveredSince: "2026-12-20T08:59:00.000Z" }]);
    expect(read.coverage.every((entry) => claudeTranscriptCoversWindow(entry, sinceIso))).toBe(true);
  });

  it("a transcript past a request's byte budget is truncated and covers no window older than an hour past the oldest record it read", async () => {
    const lines = [cell("toolu_old", "2026-12-20T05:00:00.000Z"), cell("toolu_new", T10)];
    const file = transcript(lines);
    const chunkBytes = Buffer.byteLength(lines[1] ?? "") + 10;
    const read = await reader([target(file)], { chunkBytes, requestBytes: chunkBytes }).readNativeRepl(EVERYTHING);
    expect(ids(read, "cell")).toEqual(["toolu_new"]);
    expect(read.coverage).toEqual([{ rigId: "openrig", ownerSession: SEAT, status: "truncated", coveredSince: "2026-12-20T11:00:00.000Z" }]);
    const cutInsideLastLine = await reader([target(file)], { chunkBytes: 20, requestBytes: 20 }).readNativeRepl(EVERYTHING);
    expect(cutInsideLastLine).toEqual({ facts: [], coverage: [{ rigId: "openrig", ownerSession: SEAT, status: "truncated", coveredSince: null }], enumeration: "complete" });
  });

  it("no path or no file is missing; a file outside the seat's home, a symlink, a non-transcript or one with no record of this session is unreadable; an empty one is complete", async () => {
    const statusOf = async (t: ClaudeSeatTranscriptTarget): Promise<string | undefined> => (await reader([t]).readNativeRepl(EVERYTHING)).coverage[0]?.status;
    expect(await statusOf(target(null))).toBe("missing");
    expect(await statusOf(target(path.join(dir, `${SESSION}.jsonl`)))).toBe("missing");
    const file = transcript([cell("toolu_1", T10)]);
    expect(await statusOf(target(file))).toBe("complete");
    const otherRoot = path.join(dir, "other-home");
    fs.mkdirSync(otherRoot);
    expect(await statusOf(target(file, { allowedRoots: [otherRoot] }))).toBe("unreadable");
    expect(await statusOf(target(file, { allowedRoots: [] }))).toBe("unreadable");
    const link = path.join(otherRoot, `${SESSION}.jsonl`);
    fs.symlinkSync(file, link);
    expect(await statusOf(target(link))).toBe("unreadable");
    fs.writeFileSync(file, "");
    expect(await statusOf(target(file))).toBe("complete");
    transcript([cell("toolu_1", T10, { sessionId: "another-session" })]);
    expect(await statusOf(target(file))).toBe("unreadable");
    // The extension is refused by the confined open itself, here for a conversation whose id would allow the name.
    const text = path.join(dir, "notes.txt");
    fs.writeFileSync(text, cell("toolu_1", T10));
    expect(openConfinedJsonl(text, [dir])).toEqual({ status: "unreadable" });
  });

  it("review-318 F1: a transcript of another session than the one recorded for the seat is unreadable, whatever its records say", async () => {
    const other = path.join(dir, "other-session.jsonl");
    for (const sessionId of ["other-session", SESSION]) {
      fs.writeFileSync(other, `${cell("toolu_other", T10, { sessionId })}\n`);
      const read = await reader([target(other)]).readNativeRepl(EVERYTHING);
      expect(read).toEqual({ facts: [], coverage: [{ rigId: "openrig", ownerSession: SEAT, status: "unreadable", coveredSince: null }], enumeration: "complete" });
    }
  });

  it("review-318 F1: a seat's conversation needs a session id recorded for its current session beside its endpoint's transcript", () => {
    const sources = (recorded: string | null, transcriptPath: string | null = "/t/x.jsonl"): ClaudeTranscriptSources => ({
      latest: () => ({ id: "row-1", nodeId: nodeId("node-1") }),
      endpoint: () => ({ generation: "g1", sessionName: SEAT, transcriptPath }),
      generation: () => "g1",
      resumeToken: (id) => (id === "row-1" ? recorded : null),
    });
    expect(currentClaudeConversation(SEAT, sources(SESSION))).toEqual({ transcriptPath: "/t/x.jsonl", conversationId: SESSION });
    expect(currentClaudeConversation(SEAT, sources(null))).toBeNull();
    expect(currentClaudeConversation(SEAT, sources(SESSION, null))).toBeNull();
    expect(currentClaudeConversation(SEAT, { ...sources(SESSION), latest: () => null })).toBeNull();
  });

  it("reads only the seats asked for, one bad seat does not hide another, and seats that cannot be listed are no evidence", async () => {
    const file = transcript([cell("toolu_1", T10)]);
    const seats = [target(null, { ownerSession: "gone@openrig" }), target(file), target(file, { rigId: "eztrack", ownerSession: "build-impl@eztrack" })];
    const owners = async (scope: { rig: string | null; seat: string | null }): Promise<string[]> =>
      (await reader(seats).readNativeRepl({ ...scope, sinceIso: null })).coverage.map((entry) => `${entry.ownerSession} ${entry.status}`);
    expect(await owners({ rig: null, seat: null })).toEqual(["gone@openrig missing", "build-impl@openrig complete", "build-impl@eztrack complete"]);
    expect(await owners({ rig: "eztrack", seat: null })).toEqual(["build-impl@eztrack complete"]);
    expect(await owners({ rig: null, seat: SEAT })).toEqual(["build-impl@openrig complete"]);
    const unlisted = new ClaudeTranscriptReplReader({ targets: () => { throw new Error("inventory down"); } });
    expect(await unlisted.readNativeRepl(EVERYTHING)).toEqual({ facts: [], coverage: [], enumeration: "unreadable" });
  });

  it("only live Claude Code seats are targets, stamped with the rig name of their session", () => {
    const rows = [
      { runtime: "claude-code", canonicalSessionName: SEAT, home: "/h1" },
      { runtime: "codex", canonicalSessionName: "verify-qa@openrig", home: "/h2" },
      { runtime: "claude-code", canonicalSessionName: null, home: "/h3" },
      { runtime: null, canonicalSessionName: "build-x@openrig", home: "/h4" },
    ];
    expect(claudeTranscriptTargetsOf(rows, { conversationOf: (seat) => ({ transcriptPath: `/t/${seat}.jsonl`, conversationId: SESSION }), allowedRootsOf: (row) => [row.home] }))
      .toEqual([{ rigId: "openrig", ownerSession: SEAT, conversation: { transcriptPath: "/t/build-impl@openrig.jsonl", conversationId: SESSION }, allowedRoots: ["/h1"] }]);
  });
});

function fact(kind: NativeClaudeReplFact["kind"], blockId: string, at: string, ownerSession = SEAT, rigId = "openrig"): NativeClaudeReplFact {
  return { kind, blockId, rigId, ownerSession, createdAt: timeTextOf(at) };
}
function covers(status: ClaudeTranscriptCoverage["status"], coveredSince: string | null = null, ownerSession = SEAT): ClaudeTranscriptCoverage {
  return { rigId: "openrig", ownerSession, status, coveredSince: coveredSince === null ? null : timeTextOf(coveredSince) };
}
function read(facts: readonly NativeClaudeReplFact[], coverage: readonly ClaudeTranscriptCoverage[], enumeration: NativeClaudeReplRead["enumeration"] = "complete"): NativeClaudeReplRead {
  return { facts, coverage, enumeration };
}

/** GET /summary over one Code Mode graph owned by the seat, at 10:00 with a clock of 11:00. */
async function summary(claude: NativeClaudeReplRead | null, query = "", owner = SEAT): Promise<Record<string, unknown>> {
  const db = createFullTestDb();
  try {
    const scopes: unknown[] = [];
    const claudeNativeReplReader: ClaudeNativeReplReader | undefined = claude === null ? undefined : { readNativeRepl: (scope) => { scopes.push(scope); return Promise.resolve(claude); } };
    const app = new Hono();
    app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), {
      clock: { now: () => parseInstant("2026-12-20T11:00:00.000Z") },
      codeExecStore: new SqliteCodeModeExecStore(db),
      claudeNativeReplReader,
      resolveSessionRuntime: (owner) => (owner.startsWith("build-") ? "claude-code" : "codex"),
    }));
    const raw = { version: 1, graph_id: "g", nodes: [{ id: "s1", kind: "exec", argv: ["true"] }] };
    const checked = validateGraph(raw);
    if (!checked.ok) throw new Error("fixture graph refused");
    const posted = await app.request("/api/graphs/record", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        graph: { graphId: "g", graphHash: checked.spec.graphHash, scope: "in_seat", rigId: null, ownerSession: owner, workflowInstanceId: null, rootQitemId: null,
          specJson: JSON.stringify(raw), status: "completed", codeMode: true, createdAt: T10, updatedAt: T10 },
        executions: [],
        certificates: [],
      }),
    });
    expect(posted.status).toBe(200);
    const response = await app.request(`/api/graphs/summary${query}`);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error("summary is not an object");
    return { ...body, scopes };
  } finally {
    db.close();
  }
}
function seatRow(body: Record<string, unknown>, owner = SEAT): Record<string, unknown> | undefined {
  const rows: unknown[] = Array.isArray(body["byRigSeat"]) ? body["byRigSeat"] : [];
  return rows.filter(isRecord).find((row) => row["ownerSession"] === owner);
}

describe("vf4pb.5: what rig usage edg claims from the transcript read", () => {
  const activity = [fact("cell", "c1", T10), fact("cell", "c2", T10), fact("tool_call", "r1", T10)];

  it("a covered transcript gives counts and verifies the seat's Code Mode graph; covered with no cell is a real zero", async () => {
    const body = await summary(read(activity, [covers("complete")]));
    expect(seatRow(body)).toMatchObject({ claudeNativeRepl: { cells: 2, toolCalls: 1 }, claudeTranscriptCoverage: { status: "complete", windowCovered: true } });
    expect([body["claudeNativeRepl"], body["claudeNativeReplAvailability"], body["claudeTranscriptUncoveredSeats"]]).toEqual([{ cells: 2, toolCalls: 1 }, "complete", 0]);
    expect([body["codeModeShare"], body["codeModeShareCoverage"]]).toEqual([1, { status: "complete", verifiedGraphs: 1, unverifiableGraphs: 0 }]);

    const idle = await summary(read([], [covers("complete")]));
    expect(seatRow(idle)).toMatchObject({ claudeNativeRepl: { cells: 0, toolCalls: 0 } });
    expect([idle["codeModeShare"], idle["codeModeShareCoverage"]]).toEqual([0, { status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 }]);
  });

  it.each(["missing", "unreadable", "truncated", "partial"] as const)("a %s transcript with nothing found is unknown, never 0, for the seat, the totals and the share", async (status) => {
    const body = await summary(read([], [covers(status)]));
    expect(seatRow(body)).toMatchObject({ claudeNativeRepl: null, claudeTranscriptCoverage: { status, windowCovered: false } });
    expect([body["claudeNativeRepl"], body["claudeTranscriptUncoveredSeats"]]).toEqual([null, 1]);
    expect([body["codeModeShare"], body["codeModeShareCoverage"]]).toEqual([null, { status: "partial", verifiedGraphs: 0, unverifiableGraphs: 1 }]);
  });

  it("no reader, seats that could not be listed and a Claude graph owner nobody read are unknown too", async () => {
    const none = await summary(null);
    expect([none["claudeNativeRepl"], none["claudeNativeReplAvailability"]]).toEqual([null, "unavailable"]);
    expect(seatRow(none)).toMatchObject({ claudeNativeRepl: null, claudeTranscriptCoverage: { status: "missing", windowCovered: false } });
    expect(none["codeModeShare"]).toBeNull();
    const unlisted = await summary(read([], [], "unreadable"));
    expect([unlisted["claudeNativeRepl"], unlisted["claudeNativeReplAvailability"], unlisted["codeModeShare"]]).toEqual([null, "unreadable", null]);
  });

  it("cells found in a partly read transcript are kept as a lower bound and verify the graph", async () => {
    const body = await summary(read(activity, [covers("truncated", "2026-12-20T10:30:00.000Z")]));
    expect(seatRow(body)).toMatchObject({ claudeNativeRepl: { cells: 2, toolCalls: 1 }, claudeTranscriptCoverage: { status: "truncated", windowCovered: false } });
    expect([body["claudeNativeRepl"], body["claudeTranscriptUncoveredSeats"], body["codeModeShare"]]).toEqual([{ cells: 2, toolCalls: 1 }, 1, 1]);
  });

  it("a transcript with a record passed over covers a window after that record", async () => {
    const body = await summary(read([], [covers("partial", "2026-12-20T08:30:00.000Z")]), "?window_hours=2");
    expect(seatRow(body)).toMatchObject({ claudeNativeRepl: { cells: 0, toolCalls: 0 }, claudeTranscriptCoverage: { status: "partial", windowCovered: true } });
  });

  it("only cells and calls inside the window, rig and seat asked for count, and the reader is asked for just that", async () => {
    const mixed = read([
      fact("cell", "early", "2026-12-20T08:00:00.000Z"),
      fact("cell", "in", T10),
      fact("tool_call", "call", T10),
      fact("cell", "peer", T10, "build-peer@openrig"),
      fact("cell", "other", T10, "build-impl@eztrack", "eztrack"),
    ], [covers("complete"), covers("missing", null, "build-peer@openrig")]);
    const windowed = await summary(mixed, "?window_hours=2&rig=openrig");
    expect(windowed["claudeNativeRepl"]).toEqual({ cells: 2, toolCalls: 1 });
    expect(windowed["scopes"]).toEqual([{ rig: "openrig", seat: null, sinceIso: "2026-12-20T09:00:00.000Z" }]);
    const one = await summary(mixed, `?seat=${SEAT}`);
    expect([one["claudeNativeRepl"], one["claudeTranscriptUncoveredSeats"]]).toEqual([{ cells: 2, toolCalls: 1 }, 0]);
    expect(seatRow(one, "build-peer@openrig")).toBeUndefined();
  });

  it("an unread Claude seat with no graph is still listed as unknown, and a Codex seat gets no Claude fields", async () => {
    const body = await summary(read(activity, [covers("complete"), covers("unreadable", null, "build-quiet@openrig")]));
    expect(seatRow(body, "build-quiet@openrig")).toMatchObject({ graphs: 0, claudeNativeRepl: null, claudeTranscriptCoverage: { status: "unreadable", windowCovered: false } });
    const codex = await summary(read([], []), "", "verify-qa@openrig");
    expect(seatRow(codex, "verify-qa@openrig")).toMatchObject({ graphs: 1, claudeNativeRepl: null, claudeTranscriptCoverage: null });
  });

  it("evidence about a Claude seat needs the store, a listed read and coverage of the window", () => {
    const store = { storeAvailable: true, sinceIso: "2026-12-20T09:00:00.000Z", nativeRead: null, runtime: "claude-code", ownerSession: SEAT };
    const evidence = (over: Partial<Parameters<typeof codeModeCallEvidence>[0]>): string => codeModeCallEvidence({ ...store, claudeRead: read([], [covers("complete")]), ...over });
    expect(evidence({})).toBe("complete");
    expect(evidence({ claudeRead: read([], [covers("truncated", "2026-12-20T08:00:00.000Z")]) })).toBe("complete");
    expect(evidence({ claudeRead: read([], [covers("truncated", T10)]) })).toBe("unknown");
    expect(evidence({ claudeRead: read([], [covers("partial", "2026-12-20T08:00:00.000Z")]) })).toBe("complete");
    expect(evidence({ claudeRead: read([], [covers("partial", T10)]) })).toBe("unknown");
    expect(evidence({ claudeRead: read([], [covers("complete", null, "build-peer@openrig")]) })).toBe("unknown");
    expect(evidence({ claudeRead: read([], [covers("complete")], "unreadable") })).toBe("unknown");
    expect(evidence({ claudeRead: undefined })).toBe("unknown");
    expect(evidence({ storeAvailable: false })).toBe("unknown");
    expect(evidence({ runtime: "codex" })).toBe("unknown");
  });
});
