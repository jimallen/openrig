import { createHash } from "node:crypto";
import { redact } from "../restore-packet/redaction.js";

/** The field a daemon's generation-record view sets on the record whose RAW text is the walked piece (o9o.82). */
const PIECE_MATCH_FIELD = "openrigPieceMatch";

/** The digest rig walk sends as `pieceSha256`: sha256 of the piece's canonical text (CRLF to LF, trimmed). The daemon
 *  compares it with each user message's raw text and marks the match; it never serves a digest. */
export function pieceSha256(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n").trim(), "utf8").digest("hex");
}

/** Receipt evidence only: complete input and its closed native turn, never comprehension. */
export function analyzeWalkSuffix(suffix: string, content: string, opts: { serverMatched?: boolean } = {}): { consumed: boolean; turnClosed: boolean } {
  // CRLF and surrounding whitespace are the only permitted transport normalization.
  // Internal whitespace (including code indentation) remains content.
  const canonical = (text: string) => text.replace(/\r\n/g, "\n").trim();
  const expected = canonical(content);
  // workspaces-o9o.60: the daemon serves the record as a redacted view (the shared transcript policy, which `redact` is
  // the CLI twin of), so a piece holding a secret-shaped string appears there redacted. A record text that equals the
  // piece as sent, or the piece as redacted, is the piece; an older daemon serves it unredacted.
  const redactedExpected = canonical(redact(content));
  const isPiece = (text: string) => expected !== "" && (text === expected || text === redactedExpected);
  // workspaces-o9o.82: a daemon that matched the piece by its raw digest marks that record, and only a marked record is
  // the piece. Two messages that redact alike (each holding a different secret) then cannot certify each other. Without
  // the daemon's word (an older daemon), the text rule above stands.
  const isPieceRecord = (rec: { [PIECE_MATCH_FIELD]?: unknown }, text: string) =>
    opts.serverMatched === true ? expected !== "" && rec[PIECE_MATCH_FIELD] === true : isPiece(text);
  const textOf = (value: unknown): string => typeof value === "string" ? value
    : Array.isArray(value)
      ? (value as unknown[]).map((b) => {
          if (b && typeof b === "object") {
            const block = b as { type?: unknown; text?: unknown };
            if ((block.type === "text" || block.type === "input_text") && typeof block.text === "string") return block.text;
          }
          return "";
        }).join("")
      : "";
  let consumed = false;
  interface Record {
    type?: string; subtype?: string; uuid?: string; parentUuid?: string; isSidechain?: boolean; isMeta?: boolean;
    message?: { role?: string; content?: unknown };
    payload?: { type?: string; role?: string; content?: unknown; turn_id?: string };
    [PIECE_MATCH_FIELD]?: unknown;
  }
  const claudeRecords: Map<string, Record> = new Map();
  const matchedInputs: Set<string> = new Set();
  const isPrompt = (rec: Record) => rec.type === "user" && rec.message?.role === "user" && !rec.isMeta
    && !(Array.isArray(rec.message.content) && (rec.message.content as unknown[]).some((b) => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result")));
  let activeTurn: string | undefined;
  let matchedTurn: string | undefined;
  // workspaces-o9o.82 (verify-sec review): the piece is the FIRST record after the snapshot that is the piece, and only that record's own
  // turn can close it. Two user records of identical text (both marked by the daemon) are two messages; a later one closing its turn says
  // nothing about the piece's.
  let bound = false;
  for (const line of suffix.split("\n").slice(0, -1)) { // unfinished appends are not evidence
    let rec: Record | null;
    try { rec = JSON.parse(line) as Record | null; } catch { continue; }
    if (!rec || rec.isSidechain) continue;
    if (rec.type === "compacted") return { consumed, turnClosed: false };
    const p = rec.payload;
    if (rec.type === "event_msg" && p?.type === "task_started") {
      activeTurn = typeof p.turn_id === "string" ? p.turn_id : undefined;
    }
    if (rec.type === "turn_context" && activeTurn !== p?.turn_id) activeTurn = undefined;
    if (rec.type === "response_item" && p?.type === "message" && p.role === "user"
      && !bound && isPieceRecord(rec, canonical(textOf(p.content)))) {
      bound = true;
      consumed = true;
      matchedTurn = activeTurn;
    }
    if (rec.type === "event_msg" && p?.type === "task_complete") {
      if (matchedTurn && activeTurn === matchedTurn && p.turn_id === matchedTurn) return { consumed: true, turnClosed: true };
      if (p.turn_id === activeTurn) activeTurn = undefined;
    }
    if (typeof rec.uuid === "string") claudeRecords.set(rec.uuid, rec);
    if (isPrompt(rec) && !bound && isPieceRecord(rec, canonical(textOf(rec.message?.content)))) {
      bound = true;
      consumed = true;
      if (typeof rec.uuid === "string") matchedInputs.add(rec.uuid);
    }
  }
  // Native Claude can flush the assistant and closure before the user record.
  // Follow UUID ancestry after collecting the suffix; append order is not turn order.
  for (const closure of claudeRecords.values()) {
    if (closure.type !== "system" || closure.subtype !== "turn_duration") continue;
    const visited: Set<string> = new Set();
    let parent = closure.parentUuid;
    let sawAssistant = false;
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const rec = claudeRecords.get(parent);
      if (!rec) break;
      if (isPrompt(rec)) {
        if (sawAssistant && matchedInputs.has(parent)) return { consumed: true, turnClosed: true };
        break; // Another input's completion cannot certify this piece.
      }
      if (rec.type === "assistant" && rec.message?.role === "assistant") sawAssistant = true;
      parent = rec.parentUuid;
    }
  }
  return { consumed, turnClosed: false };
}
