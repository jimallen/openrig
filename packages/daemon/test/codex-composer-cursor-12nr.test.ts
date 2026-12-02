// workspaces-12nr unit B: with the cursor hc reports in the same read as the text (herdr-core oxvt: {line, col, visible}, line an index
// into the read's lines, col the characters before it), the composer read can tell an empty composer from a draft that reads exactly
// like the placeholder (the 09uy residual). On a core that reports no cursor the text rules decide as before.
import { describe, expect, it } from "vitest";
import {
  decideStagedAttempt, readCodexComposer, readComposer, type ComposerSnapshot, type TextCursor,
} from "../src/domain/seat-messaging/codex-composer.js";

const FOOTER = "  gpt-6.1-terra medium · ~/Work/openrig";
const MARKER = "[openrig-msg m-1:0123456789abcdef0123]";
const BODY = `one\n${MARKER}`;
const PLACEHOLDER = "Ask Codex to do anything";
const EMPTY = ["old output", "", `› ${PLACEHOLDER}`, "", FOOTER];
const PROMPT = 2;
const at = (line: number, col: number, visible = true): TextCursor => ({ line, col, visible });
const snap = (lines: readonly string[], cursor: ComposerSnapshot["cursor"]): ComposerSnapshot => ({ lines, cursor });
const decide = (lines: readonly string[], cursor: ComposerSnapshot["cursor"], body = BODY) => decideStagedAttempt(readComposer(snap(lines, cursor)), body);

describe("readComposer with the cursor from the same read", () => {
  it("the placeholder with the cursor at its start is empty: pasted", () => {
    expect(decide(EMPTY, at(PROMPT, 2))).toBe("paste");
  });

  it("a draft that is exactly the placeholder, cursor after it, is a draft: nothing pasted", () => {
    expect(decide(EMPTY, at(PROMPT, 2 + PLACEHOLDER.length))).toBe("draft");
    expect(decide(EMPTY, at(PROMPT, 5))).toBe("draft");
    // A newline typed after the placeholder-like text: the cursor is at the text's column, but on the line below the prompt.
    expect(decide(EMPTY, at(PROMPT + 1, 2))).toBe("draft");
  });

  it("a bare prompt with the cursor at its start is empty; with it further on, something is there", () => {
    const bare = ["›", "", FOOTER];
    expect(decide(bare, at(0, 2))).toBe("paste");
    expect(decide(bare, at(0, 1))).toBe("unreadable");
  });

  it("a staged body with blank lines, cursor on its marker below the first blank line: enter_only", () => {
    const lines = ["› one", "", `  ${MARKER}`, "", FOOTER];
    expect(decide(lines, at(2, 2 + MARKER.length), `one\n\n${MARKER}`)).toBe("enter_only");
  });

  it("a staged body with a ` · ` line of its own, cursor on its marker: enter_only (the footer is the last such line)", () => {
    const lines = ["› one", "  a · b", `  ${MARKER}`, "", FOOTER];
    expect(decide(lines, at(2, 2 + MARKER.length), `one\na · b\n${MARKER}`)).toBe("enter_only");
  });

  it("a text reading stands whole when the cursor is in the composer: the cursor adds nothing to it", () => {
    const lines = ["› one", `  ${MARKER}`, "", FOOTER];
    const read = readCodexComposer(lines.join("\n"));
    expect(read).toMatchObject({ kind: "text", lines: ["one", MARKER] });
    expect(readComposer(snap(lines, at(1, 2 + MARKER.length)))).toEqual(read);
  });

  it("someone else's draft with the cursor inside it holds", () => {
    expect(decide(["› half a thought", "", FOOTER], at(0, 8))).toBe("draft");
  });

  it.each([
    ["above the prompt line", at(PROMPT - 1, 0)],
    ["on the footer", at(4, 3)],
    ["below the lines read", at(9, 0)],
    ["hidden", at(PROMPT, 2, false)],
    ["before the text's start", at(PROMPT, 0)],
  ])("a cursor %s says nothing it can be trusted for: unreadable", (_name, cursor) => {
    expect(decide(EMPTY, cursor)).toBe("unreadable");
  });

  it("what the text rules cannot read, the cursor does not rescue", () => {
    const continuation = [`› ${PLACEHOLDER}`, "more words", FOOTER];
    expect(decide(continuation, at(0, 2))).toBe("unreadable");
    expect(decide(["Welcome to Codex"], at(0, 0))).toBe("unreadable");
  });

  it("with no cursor the text rules decide exactly as before", () => {
    for (const lines of [EMPTY, ["› half a thought", "", FOOTER], ["› one", `  ${MARKER}`, "", FOOTER]]) {
      expect(readComposer(snap(lines, "unavailable"))).toEqual(readCodexComposer(lines.join("\n")));
    }
  });
});
