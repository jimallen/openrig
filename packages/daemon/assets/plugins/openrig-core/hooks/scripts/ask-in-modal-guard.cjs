#!/usr/bin/env node
"use strict";

// OpenRig ask-in-modal guard. A Claude Code Stop hook that sends a turn back when it ends with a question for the human
// written in prose. Questions for the human belong in an AskUserQuestion modal: one question per modal, exactly one
// "(Recommended)" option. The rule lives in the chief-of-staff role and the house doctrine, and seats still broke it.
//
// It runs only on a seat whose rig-spec member declares `ask_in_modal: true`: the daemon puts it in that seat's launch
// `--settings` (adapters/claude-ask-in-modal-guard.ts), never in the plugin's hooks/claude.json, so no other seat runs it.
//
// Input (Claude Code Stop hook, https://code.claude.com/docs/en/hooks, "Stop input"): `stop_hook_active`,
// `last_assistant_message` (the text of the final response) and the common `transcript_path`. The docs say the transcript
// may lag at Stop time, so `last_assistant_message` is read first; the transcript is the fallback for a Claude Code that
// does not send it.
// Output: `{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":...}}` on stdout ("Stop decision control"), the
// non-error way to keep the turn going with the text as the model's next instruction (`decision: "block"` does the same but
// shows the human a hook-error notice). Anything else prints nothing and the turn ends.
//
// FAIL OPEN: unreadable or oversized (over 8 MB) input, a parse error, a missing or unreadable transcript, or any internal
// error prints nothing.
// NO LOOPS: when `stop_hook_active` is true (the turn is already continuing because a Stop hook blocked it) it never
// blocks, so a seat that still ends with a question after one correction is let through.

// TypeScript leaves module.require out of the type of module in JavaScript, so it is checked here once.
if (!("require" in module) || typeof module.require !== "function") throw new Error("module.require is not available");
/** @type {typeof import("node:fs")} */
const fs = module.require("node:fs");

/**
 * A content block of a transcript message; which fields it has depends on its type.
 * @typedef {{ type?: unknown, text?: unknown, name?: unknown }} ContentBlock
 */
/** @typedef {{ type?: unknown, message?: { content?: unknown } } | null | undefined} TranscriptEntry */

/** Lines read from the end of a transcript, at most. A turn's final message is near the end. */
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_QUOTED = 3;
const MAX_QUOTE_CHARS = 160;

// Phrasings that ask the human for something without ending in "?". Matched only at the start of a sentence (after list
// markers and emphasis), so "impl will let me know when it lands" is not a question.
// An address may come first: "Jim, want me to ...", "Jim, should I ...".
const STOCK_ASK = /^(?:[a-z][\w'’-]*,\s+)?(?:want me to|shall i|should i|let me know|tell me (?:if|whether|which)|say (?:when|if)|would you like|do you want)\b/i;
// Phrasings that hand the human a decision wherever they sit in a sentence ("... so it's your call.", "Still waiting on you:").
// "your call" counts only as "it's / that's / is / be your call" or at the start of a sentence ("Your call:"), not "your call on
// X is with build-ux" or "I've sent your call" (a decision already made). "waiting on you" counts only when the sentence does not
// say that nothing is ("Nothing is waiting on you.", "Waiting on you: nothing.").
const ANYWHERE_ASK = /\b(?:please confirm|i need your go)\b|(?:\b(?:it'?s|it’s|that'?s|that’s|is|be)\s+|^)your call\b(?!\s+on\b)/i;
const WAITING_ASK = /\b(?:waiting on you|waiting for your)\b/i;
const NOTHING_WAITING = /\b(?:nothing|no seat|no one|nobody|none)\b/i;
// workspaces-mtyb: "waiting on you" is an ask only when a seat reports that IT is waiting on the human for an input a modal
// can take (a decision, an answer, a key, a go). It is not an ask when it only describes:
//  - a relative clause ("a seat that's waiting on you", "items which are waiting on you"): WAITING_RELATIVE, matched on the text
//    just before the phrase;
//  - a definition of what a state means ("a question to the user means it's waiting on you"): WAITING_DEFINITION, same place;
//  - an action only the human can do ("is still waiting on you to run the deploy command"): a modal cannot take it. After
//    "to", only a verb that GIVES an input keeps it an ask ("waiting on you to decide / confirm / send the key").
const WAITING_RELATIVE = /\b(?:that|which|who)\s*(?:['’]s|\s+(?:is|are|was|were))\s+(?:still\s+)?$/i;
const WAITING_DEFINITION = /\b(?:means?|meaning|implies|indicates?|shows?)\s+(?:that\s+)?(?:it|they|this|that|the seat|a seat|the item|an item)\s*(?:['’]s|\s+(?:is|are))\s+(?:still\s+)?$/i;
const WAITING_INPUT_VERB = /^(?:decide|choose|pick|select|confirm|approve|answer|reply|respond|say|tell|authori[sz]e|okay|ok|accept|reject|decline|rule|give|grant|provide|send|supply|share|clarify|specify|name)$/i;
// Double-quoted spans, straight or curly: text that is mentioned, not said ('a rule that flags "waiting on you"').
// The emphasis, brackets and opening quotes a sentence may start with (unchanged from the original inline pattern).
const SENTENCE_LEAD = /^[\s*_~(["“]+/;
const QUOTED_SPAN = /"[^"]*"|“[^”]*”/g;
// The opening words of a sentence that asks: a "?" right before a closing quote counts only in such a sentence
// ('Should the target be "no worse than Odoscope?"'), not in one that names a quoted question ('the app asks "which is it?"').
const QUESTION_OPENER = /^(?:[a-z][\w'’-]*,\s+)?(?:should|shall|do|does|did|is|are|was|were|can|could|would|will|want|which|what|who|whom|whose|how|why)\b/i;
// "If you want, I'll ..." / "If you'd like X, say so": an offer waiting on a yes, the same ask as "Say if you want ...". Only
// when the sentence goes on to an offer or a request for an answer, so "If you want it to stick, the rule text needs changing"
// (a statement) is not counted.
const OFFER_ASK = /^if you(?:'d|’d| would)? (?:want|like|prefer)\b.*\b(?:i'll|i’ll|i will|i can|i'd|i’d|i would|say so|tell me)\b/i;

// After a "?", these may close emphasis or a parenthesis before the sentence ends: "**Merge it?**", "(right?)".
const CLOSERS = new Set(["*", "_", ")", "]", "~"]);
// A "?" right before one of these is inside quoted speech ('impl asked "is it flaky?"'): not a question to the human.
const QUOTE_CLOSERS = new Set(['"', "'", "”", "’", "»", "`"]);

/**
 * The prose of a reply with code, block quotes, headings and table rows removed (they are not asks). Lines are kept.
 * @param {unknown} text
 */
function proseLines(text) {
  /** @type {string[]} */
  const out = [];
  /** @type {string | null} */
  let fence = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const fenceMatch = /^\s*(```+|~~~+)/.exec(raw);
    const opener = fenceMatch?.[1];
    if (fence) {
      if (opener && opener[0] === fence[0] && opener.length >= fence.length) fence = null;
      continue;
    }
    if (opener) { fence = opener; continue; }
    if (/^\s*>/.test(raw)) continue;          // block quote
    if (/^\s{0,3}#{1,6}\s/.test(raw)) continue; // heading ("## What changed?" is a title, not an ask)
    if (/^\s*\|/.test(raw)) continue;          // table row
    // Inline code spans (one or more backticks, matched in pairs of the same length) become a neutral word.
    out.push(raw.replace(/(`+)[\s\S]*?\1/g, " code "));
  }
  return out;
}

/**
 * The sentence that ends at `end` (inclusive) in `line`, trimmed and shortened for the reason text.
 * @param {string} line
 * @param {number} end
 */
function sentenceEndingAt(line, end) {
  let start = 0;
  for (let i = end - 1; i >= 0; i--) {
    if (/[.!?]/.test(line.charAt(i)) && /\s/.test(line[i + 1] || "")) { start = i + 1; break; }
  }
  const sentence = line.slice(start, end + 1).replace(/^[\s*_\-+>]+|\s+$/g, "").replace(/^\d+[.)]\s+/, "");
  return sentence.length > MAX_QUOTE_CHARS ? `…${sentence.slice(sentence.length - MAX_QUOTE_CHARS + 1)}` : sentence;
}

/** True when position `k` of `line` ends a sentence: the end of the line, whitespace, a dash ("?— and"), or a full stop that
 *  is itself followed by whitespace or the end ("?." but not "a?.b").
 * @param {string} line
 * @param {number} k
 */
function endsSentenceAt(line, k) {
  const c = line[k];
  if (c === undefined || /\s/.test(c) || c === "—" || c === "–") return true;
  return c === "." && (line[k + 1] === undefined || /\s/.test(line.charAt(k + 1)));
}

/** Sentences of `line` that ask a question: a "?" that ends a sentence (followed by whitespace, a dash, a full stop or the end
 *  of the line, after closing emphasis or brackets), not inside a word or URL ("a?b", "?x=1"). A "?" right before a closing
 *  quote is quoted speech ('impl asked "is it flaky?" and ...') unless that quote ends the line or is followed by a full stop
 *  or a dash ('Should the target be "no worse than Odoscope?"').
 * @param {string} line
 */
function questionMarks(line) {
  /** @type {string[]} */
  const found = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== "?") continue;
    let j = i + 1;
    while (j < line.length && line[j] === "?") j++;
    const lastMark = j - 1;
    if (j < line.length && QUOTE_CLOSERS.has(line.charAt(j))) {
      let k = j;
      while (k < line.length && (QUOTE_CLOSERS.has(line.charAt(k)) || CLOSERS.has(line.charAt(k)))) k++;
      const c = line[k];
      const quoteEnds = c === undefined || c === "—" || c === "–" || (c === "." && (line[k + 1] === undefined || /\s/.test(line.charAt(k + 1))));
      const sentence = quoteEnds ? sentenceEndingAt(line, k - 1) : "";
      if (quoteEnds && QUESTION_OPENER.test(sentence)) found.push(sentence);
      i = k - 1;
      continue;
    }
    while (j < line.length && CLOSERS.has(line.charAt(j))) j++;
    if (!endsSentenceAt(line, j)) { i = j - 1; continue; }
    found.push(sentenceEndingAt(line, lastMark));
    i = j - 1;
  }
  return found;
}

/**
 * True when `sentence` says that a seat is waiting on the human for an input (see WAITING_RELATIVE and its neighbours).
 * @param {string} sentence
 */
function waitingAsk(sentence) {
  const m = WAITING_ASK.exec(sentence);
  if (!m || NOTHING_WAITING.test(sentence)) return false;
  const before = sentence.slice(0, m.index);
  if (WAITING_RELATIVE.test(before) || WAITING_DEFINITION.test(before)) return false;
  const action = /^\s*(?:still\s+)?to\s+(?:please\s+)?([a-z]+)/i.exec(sentence.slice(m.index + m[0].length));
  return !(action?.[1] && !WAITING_INPUT_VERB.test(action[1]));
}

/** Sentences of `line` that open with a stock asking phrase ("Want me to ...", "Let me know ...") or hold a decision handed to
 *  the human anywhere ("... so it's your call."). Text inside double quotes is mentioned, not said (workspaces-mtyb): the
 *  phrases are looked for in the sentence without its quoted spans, so a quoted "waiting on you" or "Want me to" is no ask.
 * @param {string} line
 */
function stockAsks(line) {
  /** @type {string[]} */
  const found = [];
  const body = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
  for (const sentence of body.split(/(?<=[.!?:;])\s+/)) {
    const bare = sentence.replace(SENTENCE_LEAD, "");
    const said = sentence.replace(QUOTED_SPAN, " ").replace(SENTENCE_LEAD, "");
    if (STOCK_ASK.test(said) || OFFER_ASK.test(said) || ANYWHERE_ASK.test(said) || waitingAsk(said)) found.push(bare.length > MAX_QUOTE_CHARS ? `${bare.slice(0, MAX_QUOTE_CHARS - 1)}…` : bare.trim());
  }
  return found;
}

/**
 * The questions for the human that `text` asks, in order and without repeats. Empty when it asks none.
 * @param {unknown} text
 * @returns {string[]}
 */
function findQuestions(text) {
  if (typeof text !== "string" || text.trim() === "") return [];
  const seen = new Set();
  const out = [];
  for (const line of proseLines(text)) {
    for (const q of [...questionMarks(line), ...stockAsks(line)]) {
      if (q && !seen.has(q)) { seen.add(q); out.push(q); }
    }
  }
  return out;
}

/**
 * @param {TranscriptEntry} entry
 * @returns {ContentBlock[]}
 */
function contentBlocks(entry) {
  const content = entry && entry.message && entry.message.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((b) => b && typeof b === "object") : [];
}

/** A transcript entry that starts a turn: any user entry that is not a tool result. That includes `isMeta` entries: on a CoS
 *  seat those are cross-session messages and heartbeats, each of which starts a turn (counted in the two CoS transcripts on stu,
 *  2026-11-15: 2,459 of 2,474 follow an assistant entry). Treating one that lands mid-turn as a start only shortens the turn read, which can only let a turn end.
 * @param {TranscriptEntry} entry
 */
function isPrompt(entry) {
  if (!entry || entry.type !== "user") return false;
  const content = entry.message && entry.message.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && !content.some((b) => b && b.type === "tool_result");
}

/** From a transcript's JSONL text: the final text of the last turn, and whether an AskUserQuestion tool_use came after it.
 *  Entries this does not know (system, attachment, queue-operation, ...) are skipped; an unparseable line is skipped.
 * @param {unknown} jsonl
 */
function lastTurnFromTranscript(jsonl) {
  const lines = String(jsonl).split("\n");
  /** @type {ContentBlock[]} */
  const blocks = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (isPrompt(entry)) break;
    if (entry && entry.type === "assistant") blocks.unshift(...contentBlocks(entry));
  }
  let lastText = -1;
  for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i]?.type === "text" && typeof blocks[i]?.text === "string") { lastText = i; break; }
  if (lastText === -1) return { text: "", askedAfter: false };
  let first = lastText;
  while (first > 0 && blocks[first - 1]?.type === "text") first--;
  const text = blocks.slice(first, lastText + 1).map((b) => b.text).join("\n");
  const askedAfter = blocks.slice(lastText + 1).some((b) => b.type === "tool_use" && b.name === "AskUserQuestion");
  return { text, askedAfter };
}

/**
 * @param {string} file
 * @param {number} [bytes]
 */
function readTail(file, bytes = TRANSCRIPT_TAIL_BYTES) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    const text = buf.toString("utf8");
    // A tail that starts mid-file starts mid-line: drop the partial first line.
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string[]} questions */
function blockReason(questions) {
  const quoted = questions.slice(0, MAX_QUOTED).map((q) => `"${q}"`).join("; ");
  const more = questions.length > MAX_QUOTED ? ` (and ${questions.length - MAX_QUOTED} more)` : "";
  return [
    `ask-in-modal guard: this turn ended with a question for the human in prose: ${quoted}${more}.`,
    "Questions for the human go in the AskUserQuestion tool, never in prose. Now:",
    "1. Call AskUserQuestion with one question per decision. Put the option you recommend first and mark it, and only it, \"(Recommended)\". Make each question self-contained: say what it is about and what each option means, because the human may not have read your report.",
    "2. Do not repeat the question in prose.",
    "If a sentence was not a question for the human (a rhetorical question, or one you have already put to another seat), rephrase it as a statement of what you will do or what you found, and end the turn without a question.",
  ].join("\n");
}

/**
 * The hook's decision for one Stop input: the object to print, or null to print nothing. Never throws.
 * @param {{ stop_hook_active?: unknown, last_assistant_message?: unknown, transcript_path?: unknown } | null | undefined} input
 * @param {(file: string) => string} [readTranscript]
 */
function decide(input, readTranscript = readTail) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    if (input.stop_hook_active === true) return null;
    let text;
    let askedAfter = false;
    if (typeof input.last_assistant_message === "string") {
      text = input.last_assistant_message;
    } else if (typeof input.transcript_path === "string" && input.transcript_path) {
      ({ text, askedAfter } = lastTurnFromTranscript(readTranscript(input.transcript_path)));
    } else {
      return null;
    }
    if (askedAfter) return null;
    const questions = findQuestions(text);
    return questions.length > 0 ? continueWith(blockReason(questions)) : null;
  } catch {
    return null;
  }
}

/** Keep the turn going with `context` as the model's next instruction: the Stop hook's non-error continuation
 *  (`hookSpecificOutput.additionalContext`), labelled "Stop hook feedback" in the transcript with no hook-error notice, under the
 *  same loop protections as `decision: "block"` (docs, "Stop decision control"; measured on 2.1.325: the turn continued and the
 *  next stop arrived with stop_hook_active true).
 * @param {string} context
 */
function continueWith(context) {
  return { hookSpecificOutput: { hookEventName: "Stop", additionalContext: context } };
}

/** Hook input larger than this is not read: the hook fails open. A Stop input is a few KB plus the final reply. */
const MAX_STDIN_BYTES = 8 * 1024 * 1024;

/**
 * The hook input, or null when it is over MAX_STDIN_BYTES or cannot be read.
 * @param {NodeJS.ReadableStream} [stream]
 * @param {number} [maxBytes]
 * @returns {Promise<string | null>}
 */
async function readStdin(stream = process.stdin, maxBytes = MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let done = false;
    /** @param {string | null} value */
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    stream.on("data", (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buf.length;
      if (size > maxBytes) { finish(null); stream.pause(); return; }
      chunks.push(buf);
    });
    stream.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", () => finish(null));
  });
}

async function main() {
  let input;
  const raw = await readStdin();
  if (raw === null) { process.exit(0); }
  try { input = JSON.parse(raw); } catch { return; }
  const decision = decide(input);
  if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`);
}

if (require.main === module) main().catch(() => {});

module.exports = { decide, findQuestions, lastTurnFromTranscript, proseLines, blockReason, readStdin, MAX_STDIN_BYTES, STOCK_ASK, OFFER_ASK };
