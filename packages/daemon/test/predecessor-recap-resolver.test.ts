import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePredecessorRecapResolver } from "../src/domain/predecessor-recap-resolver.js";
import * as recapResolver from "../src/domain/predecessor-recap-resolver.js";
import { parseJsonlExchanges } from "../src/domain/session-jsonl.js";
import { nodeSessionJsonlFileReader } from "../src/adapters/node-session-jsonl-reader.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

// Production resolver for the seat-handover boot recap (the permanent claude-runtime leg of
// scrollback preservation): given the departing seat's
// node/runtime/session, resolve its provider record path (claude transcript_path / codex rollout_path)
// and parse the last N exchanges. Pure + injected deps → unit-testable without a live daemon.

describe("makePredecessorRecapResolver", () => {
  it("the handover route asks the session port for the predecessor token", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const seat = mintNodeId("recap-seat");
      const name = mintSessionName("dev@rig");
      const read = vi.spyOn(SqliteSessionRecords.prototype, "recapResumeTokenOf").mockReturnValue("port-token");
      let observed: string | null | undefined;
      vi.spyOn(recapResolver, "makePredecessorRecapResolver").mockImplementation((deps) => {
        observed = deps.lookupResumeToken(seat, name);
        return () => ({ unavailableReason: "test resolver" });
      });
      await setup.app.request("/api/seat/handover/dev%40rig", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      expect(observed).toBe("port-token");
      expect(read).toHaveBeenCalledWith(seat, name);
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  });

  it("reads native Codex input/output blocks through the real on-disk recap parser", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-recap-"));
    try {
      const path = join(dir, "rollout.jsonl");
      // Codex ContentItem and RolloutRecorder use these response_item block types.
      const lines = [
        { type: "session_meta", payload: { id: "departing-thread" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "finish the review" }, { type: "input_image", image_url: "not text" }] } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "first result" }, { type: "reasoning", text: "private reasoning" }, { type: "output_text", text: "second result" }] } },
      ];
      writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
      const resolve = makePredecessorRecapResolver({
        readClaudeRecord: () => { throw new Error("must not read Claude sidecar"); },
        readCodexTranscriptPath: ({ threadId }) => threadId === "departing-thread" ? path : null,
        lookupResumeToken: () => "departing-thread",
        parseExchanges: (transcriptPath, n) => parseJsonlExchanges(transcriptPath, n, nodeSessionJsonlFileReader),
        maxExchanges: 2,
      });
      expect(resolve({ nodeId: mintNodeId("n"), runtime: "codex", sessionName: mintSessionName("worker@rig") })).toEqual({
        recordPath: path,
        recap: [{ role: "user", content: "finish the review" }, { role: "assistant", content: "first result\nsecond result" }],
      });
      const bounded = makePredecessorRecapResolver({
        readClaudeRecord: () => ({ transcriptPath: null, sessionId: null }),
        readCodexTranscriptPath: () => path,
        lookupResumeToken: () => "departing-thread",
        parseExchanges: (transcriptPath, n) => parseJsonlExchanges(transcriptPath, n, nodeSessionJsonlFileReader),
        maxExchanges: 1,
        maxCharsPerExchange: 5,
      })({ nodeId: mintNodeId("n"), runtime: "codex", sessionName: mintSessionName("worker@rig") });
      expect("recap" in bounded && bounded.recap).toEqual([{ role: "assistant", content: "first… [truncated; full text in the predecessor record]" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("claude: reads the sidecar record and parses the last-N exchanges (no codex probe)", () => {
    const readClaudeRecord = vi.fn(() => ({ transcriptPath: "/home/.claude/projects/x/abc.jsonl", sessionId: "sid-1" }));
    const readCodexTranscriptPath = vi.fn(() => null);
    const lookupResumeToken = vi.fn(() => "sid-1"); // predecessor token matches the sidecar owner
    const parseExchanges = vi.fn(() => [
      { role: "user", content: "finish the atom" },
      { role: "assistant", content: "done" },
    ]);

    const resolve = makePredecessorRecapResolver({
      readClaudeRecord,
      readCodexTranscriptPath,
      lookupResumeToken,
      parseExchanges,
      maxExchanges: 6,
    });

    const out = resolve({ nodeId: mintNodeId("n1"), runtime: "claude-code", sessionName: mintSessionName("dev-impl@rig") });

    expect(readClaudeRecord).toHaveBeenCalledWith("dev-impl@rig");
    expect(readCodexTranscriptPath).not.toHaveBeenCalled();
    expect(parseExchanges).toHaveBeenCalledWith("/home/.claude/projects/x/abc.jsonl", 6);
    expect(out).toEqual({
      recap: [
        { role: "user", content: "finish the atom" },
        { role: "assistant", content: "done" },
      ],
      recordPath: "/home/.claude/projects/x/abc.jsonl",
    });
  });

  it("B16 ownership guard: a sidecar whose session_id is NOT the predecessor's returns a NAMED unavailable (never another tenure's recap)", () => {
    const parseExchanges = vi.fn(() => [{ role: "user", content: "successor boot noise" }]);
    const resolve = makePredecessorRecapResolver({
      readClaudeRecord: () => ({ transcriptPath: "/p/successor.jsonl", sessionId: "successor-id" }),
      readCodexTranscriptPath: () => null,
      lookupResumeToken: () => "predecessor-id",
      parseExchanges,
    });

    const out = resolve({ nodeId: mintNodeId("n"), runtime: "claude-code", sessionName: mintSessionName("s") });

    expect("unavailableReason" in out).toBe(true);
    if ("unavailableReason" in out) {
      expect(out.unavailableReason).toContain("successo"); // names the colliding session id prefix
      expect(out.unavailableReason).toContain("predeces");
    }
    expect(parseExchanges).not.toHaveBeenCalled(); // never parses the wrong tenure's record
  });

  it("B16 fail-open: missing session_id or missing predecessor token skips the guard and resolves by path", () => {
    const resolve = makePredecessorRecapResolver({
      readClaudeRecord: () => ({ transcriptPath: "/p/abc.jsonl", sessionId: null }),
      readCodexTranscriptPath: () => null,
      lookupResumeToken: () => null,
      parseExchanges: () => [{ role: "user", content: "hello" }],
    });
    const out = resolve({ nodeId: mintNodeId("n"), runtime: "claude-code", sessionName: mintSessionName("s") });
    expect("recap" in out).toBe(true);
  });

  it("codex: looks up the departing resume token, reads the codex rollout_path, parses", () => {
    const readClaudeRecord = vi.fn(() => ({ transcriptPath: null, sessionId: null }));
    const readCodexTranscriptPath = vi.fn(() => "/home/.codex/sessions/roll.jsonl");
    const lookupResumeToken = vi.fn(() => "codex-thread-xyz");
    const parseExchanges = vi.fn(() => [{ role: "assistant", content: "handing over" }]);

    const resolve = makePredecessorRecapResolver({
      readClaudeRecord,
      readCodexTranscriptPath,
      lookupResumeToken,
      parseExchanges,
    });

    const out = resolve({ nodeId: mintNodeId("n2"), runtime: "codex", sessionName: mintSessionName("dev-impl@rig") });

    expect(lookupResumeToken).toHaveBeenCalledWith("n2", "dev-impl@rig");
    expect(readCodexTranscriptPath).toHaveBeenCalledWith({ threadId: "codex-thread-xyz", sessionName: "dev-impl@rig" });
    expect(readClaudeRecord).not.toHaveBeenCalled();
    expect(out).toEqual({ recap: [{ role: "assistant", content: "handing over" }], recordPath: "/home/.codex/sessions/roll.jsonl" });
  });

  it("no record path resolves to a NAMED unavailable (parse not attempted)", () => {
    const parseExchanges = vi.fn(() => []);
    const resolve = makePredecessorRecapResolver({
      readClaudeRecord: () => ({ transcriptPath: null, sessionId: null }),
      readCodexTranscriptPath: () => null,
      lookupResumeToken: () => null,
      parseExchanges,
    });

    const out = resolve({ nodeId: mintNodeId("n"), runtime: "claude-code", sessionName: mintSessionName("s") });
    expect("unavailableReason" in out && out.unavailableReason).toContain("sidecar");
    expect(parseExchanges).not.toHaveBeenCalled();
  });

  it("bounds each exchange's content at maxCharsPerExchange with a visible truncation marker", () => {
    const long = "x".repeat(800);
    const resolve = makePredecessorRecapResolver({
      readClaudeRecord: () => ({ transcriptPath: "/p/abc.jsonl", sessionId: null }),
      readCodexTranscriptPath: () => null,
      lookupResumeToken: () => null,
      parseExchanges: () => [
        { role: "user", content: "short" },
        { role: "assistant", content: long },
      ],
      maxCharsPerExchange: 100,
    });

    const out = resolve({ nodeId: mintNodeId("n"), runtime: "claude-code", sessionName: mintSessionName("s") });
    if (!("recap" in out)) throw new Error("expected recap");
    expect(out.recap[0]).toEqual({ role: "user", content: "short" });
    expect(must(out.recap[1]).content).toHaveLength(100 + "… [truncated; full text in the predecessor record]".length);
    expect(must(out.recap[1]).content.startsWith("x".repeat(100))).toBe(true);
    expect(must(out.recap[1]).content).toContain("[truncated; full text in the predecessor record]");
  });

  it("caps per-exchange content at 500 chars by default (a pasted-file exchange must not flood the successor pane)", () => {
    const resolve = makePredecessorRecapResolver({
      readClaudeRecord: () => ({ transcriptPath: "/p/abc.jsonl", sessionId: null }),
      readCodexTranscriptPath: () => null,
      lookupResumeToken: () => null,
      parseExchanges: () => [{ role: "user", content: "y".repeat(10_000) }],
    });

    const out = resolve({ nodeId: mintNodeId("n"), runtime: "claude-code", sessionName: mintSessionName("s") });
    if (!("recap" in out)) throw new Error("expected recap");
    expect(must(out.recap[0]).content.startsWith("y".repeat(500))).toBe(true);
    expect(must(out.recap[0]).content).toContain("[truncated; full text in the predecessor record]");
    expect(must(out.recap[0]).content.length).toBeLessThan(600);
  });

  it("a record with zero exchanges resolves to a NAMED unavailable citing the path (no fabrication)", () => {
    const resolve = makePredecessorRecapResolver({
      readClaudeRecord: () => ({ transcriptPath: "/p/empty.jsonl", sessionId: null }),
      readCodexTranscriptPath: () => null,
      lookupResumeToken: () => null,
      parseExchanges: () => [],
    });

    const out = resolve({ nodeId: mintNodeId("n"), runtime: "claude-code", sessionName: mintSessionName("s") });
    expect("unavailableReason" in out && out.unavailableReason).toContain("/p/empty.jsonl");
  });
});
