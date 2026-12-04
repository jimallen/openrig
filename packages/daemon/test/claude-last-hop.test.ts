// S2: what a retry may do on a Claude seat. A staged paste must be recognised without the marker: Claude shows a multi-line paste as a
// placeholder (M3), and a person's draft must never be submitted, cleared or pasted onto.
import { describe, it, expect } from "vitest";
import { decideClaudeRetry, styledReadIsSuggestionFor, type ClaudeRetryInput } from "../src/domain/seat-messaging/claude-last-hop.js";

const MARKER = "[openrig-msg m-1:0123456789abcdef]";
const seven = `one\ntwo\nthree\nfour\nfive\n\n${MARKER}`;
const paste: ClaudeRetryInput = { text: seven, socketEligible: false, nowMs: 100_000, lastSocketAttemptMs: null, gateSeen: false, atRest: true, composer: "" };

describe("the socket hop", () => {
  it("is the default on an eligible seat, whatever the composer holds", () => {
    expect(decideClaudeRetry({ ...paste, socketEligible: true, composer: "my draft", atRest: false })).toEqual({ kind: "socket" });
  });
  it("waits out Claude's silent drop of an identical line (M1): the last 25 s measured dropped, 40 s delivered", () => {
    const at = (gap: number) => decideClaudeRetry({ ...paste, socketEligible: true, nowMs: 100_000, lastSocketAttemptMs: 100_000 - gap });
    expect(at(25_000)).toEqual({ kind: "wait", notBefore: 115_000 });
    expect(at(39_999).kind).toBe("wait");
    expect(at(40_000)).toEqual({ kind: "socket" });
  });
});

describe("the paste hop, where a seat is ineligible", () => {
  it("an empty composer takes a paste", () => {
    expect(decideClaudeRetry(paste)).toEqual({ kind: "paste" });
  });
  it("a staged multi-line paste shows only a line count, which a person's paste could match: it is a draft", () => {
    const composer = "[Pasted text #1 +7 lines]";
    expect(composer).not.toContain("openrig-msg");
    expect(decideClaudeRetry({ ...paste, composer })).toEqual({ kind: "paused", reason: "draft" });
  });
  it("Enter only for staged text shown in full", () => {
    expect(decideClaudeRetry({ ...paste, text: `hi\n\n${MARKER}`, composer: `hi\n\n${MARKER}` })).toEqual({ kind: "enter_only" });
  });
  it("a placeholder of another length, or with no length, may be a person's: nothing is typed", () => {
    expect(decideClaudeRetry({ ...paste, composer: "[Pasted text #1 +8 lines]" })).toEqual({ kind: "paused", reason: "draft" });
    expect(decideClaudeRetry({ ...paste, composer: "[Pasted text #1]" })).toEqual({ kind: "paused", reason: "draft" });
  });
  it("a person's draft is never pasted onto, submitted or cleared", () => {
    expect(decideClaudeRetry({ ...paste, composer: "my draft" })).toEqual({ kind: "paused", reason: "draft" });
    expect(decideClaudeRetry({ ...paste, composer: "my draft", gateSeen: true })).toEqual({ kind: "paused", reason: "draft" });
  });
  it("a blocked copy is cleared with ctrl+c, the only tested key (M3), and only at rest", () => {
    expect(decideClaudeRetry({ ...paste, composer: paste.text, gateSeen: true })).toEqual({ kind: "clear_composer", key: "ctrl+c" });
    expect(decideClaudeRetry({ ...paste, composer: paste.text, gateSeen: true, atRest: false })).toEqual({ kind: "paused", reason: "busy" });
    expect(decideClaudeRetry({ ...paste, composer: "[Pasted text #2 +7 lines]", gateSeen: true })).toEqual({ kind: "paused", reason: "draft" });
  });
  it("an unreadable composer proves nothing, so nothing is typed", () => {
    expect(decideClaudeRetry({ ...paste, composer: null })).toEqual({ kind: "paused", reason: "screen_unreadable" });
  });
});

describe("Claude's own suggestion in the composer (workspaces-6lw1)", () => {
  const SUGGESTION = 'Try "fix lint errors"';
  it("a composer proven to hold only Claude's faint suggestion is empty: the paste goes", () => {
    expect(decideClaudeRetry({ ...paste, composer: SUGGESTION, composerIsSuggestion: true })).toEqual({ kind: "paste" });
  });
  it("the same text not proven faint is a person's draft, as before", () => {
    expect(decideClaudeRetry({ ...paste, composer: SUGGESTION })).toEqual({ kind: "paused", reason: "draft" });
    expect(decideClaudeRetry({ ...paste, composer: SUGGESTION, composerIsSuggestion: false })).toEqual({ kind: "paused", reason: "draft" });
  });
  it("a suggestion does not make a busy seat or an unreadable screen pasteable, and never clears anything", () => {
    expect(decideClaudeRetry({ ...paste, composer: SUGGESTION, composerIsSuggestion: true, atRest: false })).toEqual({ kind: "paused", reason: "busy" });
    expect(decideClaudeRetry({ ...paste, composer: null, composerIsSuggestion: true })).toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(decideClaudeRetry({ ...paste, composer: SUGGESTION, composerIsSuggestion: true, gateSeen: true })).toEqual({ kind: "paste" });
  });
});

describe("the styled read speaks for the composer only when it is the same text, all faint (workspaces-6lw1)", () => {
  const read = (composer: string, suggestion: boolean) => ({ kind: "read" as const, composer, suggestion });
  it("the same text, all faint, is Claude's suggestion; a wrap that moves whitespace is still the same text", () => {
    expect(styledReadIsSuggestionFor('Try "fix lint errors"', read('Try "fix lint errors"', true))).toBe(true);
    expect(styledReadIsSuggestionFor('Try "fix lint\nerrors"', read('Try "fix lint errors"', true))).toBe(true);
  });
  it("other text, text not all faint, an empty read or no read is no suggestion", () => {
    expect(styledReadIsSuggestionFor("my draft", read('Try "fix lint errors"', true))).toBe(false);
    expect(styledReadIsSuggestionFor('Try "fix lint errors"', read('Try "fix lint errors"', false))).toBe(false);
    expect(styledReadIsSuggestionFor("", read("", true))).toBe(false);
    expect(styledReadIsSuggestionFor('Try "fix lint errors"', { kind: "unavailable" })).toBe(false);
  });
});
