// Seat Messaging, stage S2: what a Codex composer holds, read from one snapshot of the seat's screen, and what an attempt may do
// about it. A decision over what the adapter observed, with no I/O: CodexPasteHop (adapters/) takes the snapshot through the
// ComposerScreen port and acts on the decision. Measured on Codex 0.166.0 (s0 M4, M8; workspaces-r8w6, workspaces-09uy).
//
// workspaces-12nr: the plain text cannot tell an empty composer from a draft that reads exactly like its placeholder. Codex draws
// the two alike except for the placeholder's dim style and the cursor column (2 when empty, after the text when typed). A cursor
// taken in the same snapshot as the text settles it (unit B). A core that reports none (hc 0.1.22) gives cursor "unavailable", and
// the text rules decide alone, with the recorded residual: a draft that is exactly the placeholder text reads as empty.

/** Where the cursor is in a snapshot's lines: `line` indexes `lines`, `col` counts the characters before it in that line (not screen
 *  cells; it may pass the line's end, on blanks the core trims). `visible` is false when the program hid it. */
export interface TextCursor {
  readonly line: number;
  readonly col: number;
  readonly visible: boolean;
}

/** One read of a seat's screen. Every field comes from the same core response: a cursor from a second read could describe a
 *  different screen, a keystroke later. */
export interface ComposerSnapshot {
  /** The lines read, history above the screen first, as the core gave them. The history matters: a staged body taller than the
   *  pane puts its prompt line above the screen while its marker stays on it. */
  readonly lines: readonly string[];
  /** Where the cursor is, or "unavailable" when the core does not report it in the same response. */
  readonly cursor: TextCursor | "unavailable";
}

export type ComposerScreenRead =
  | { readonly kind: "read"; readonly snapshot: ComposerSnapshot }
  /** The seat or its core could not be reached: nothing can be said about the composer. */
  | { readonly kind: "unavailable" };

/** Outbound port: one snapshot of a Codex seat's screen. */
export interface ComposerScreen {
  read(seat: string, screenAddress?: string): Promise<ComposerScreenRead>;
}

const PROMPT_LINE = /^\s*› ?(.*)$/;
const PROMPT_GLYPH = /^\s*›/;
/** Codex's empty composer (0.166.0, s0 M4). */
const EMPTY_COMPOSER = "Ask Codex to do anything";
// The reader recognizes the whole placeholder after the prompt glyph and its separating space. If it cannot fit on one line,
// a bare prompt can conceal a wrapped draft on the next line; never treat that pane as empty. Codex 0.166.0 leaves the last
// column unused: measured at widths 26 and 27 in an isolated tmux session (workspaces-r8w6).
export const MIN_READABLE_COLUMNS: number = Array.from(`› ${EMPTY_COMPOSER}`).length + 1;

export type ComposerRead =
  | { kind: "empty" }
  /** `lines`: the composer's own block. `below`: everything under the prompt line, which is where a body's blank lines, its ` · ` lines
   *  and its unindented lines put its marker, so the marker check reads this. */
  | { kind: "text"; lines: string[]; below: string[] }
  /** No composer on the screen: nothing can be said about what is staged. */
  | { kind: "unreadable" };

/** The composer is the screen's last `›` block: that line and the indented lines under it, down to the footer's first line. */
export function readCodexComposer(screen: string): ComposerRead {
  const lines = screen.replace(/\n+$/, "").split("\n");
  const prompt = findPromptLine(lines);
  if (prompt === null) return { kind: "unreadable" };
  const start = prompt.index;
  const first = prompt.text;
  if (first === EMPTY_COMPOSER) {
    // An immediate continuation could be draft text, including text resembling a footer.
    const next = lines[start + 1];
    if (next !== undefined && next.trim() !== "") return { kind: "unreadable" };
    // Codex's empty layout is the placeholder, blank lines, then nothing or ONE block: the footer, whose first line holds ` · `. The
    // 200-line history read can omit that line and leave only the shortcut footer. Anything
    // else below is draft text under a first line that reads like the placeholder: a first line without ` · ` (workspaces-09uy F1), or a
    // second block after a blank line, which makes the first one draft text however footer-like it looks (F1b).
    const rest = lines.slice(start + 1);
    const top = rest.findIndex((line) => line.trim() !== "");
    if (top < 0) return { kind: "empty" };
    const block = rest.slice(top);
    const [blockFirst] = block;
    if (blockFirst === undefined) return { kind: "empty" };
    if (block.length === 1 && blockFirst.trim() === "? for shortcuts") return { kind: "empty" };
    return blockFirst.includes(" · ") && block.every((line) => line.trim() !== "") ? { kind: "empty" } : { kind: "unreadable" };
  }
  const block = [first];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.includes(" · ") || !line.startsWith("  ")) break;
    block.push(line.trim());
  }
  // An unindented line directly after a bare prompt could be wrapped or multiline draft text. Its boundary is unknown, so neither paste nor Enter is safe.
  const next = lines[start + 1];
  if (first === "" && block.length === 1 && next !== undefined && next.trim() !== "" && !next.startsWith("  ")) return { kind: "unreadable" };
  return first === "" && block.length === 1 ? { kind: "empty" } : { kind: "text", lines: block, below: [first, ...lines.slice(start + 1).map((line) => line.trim())] };
}

interface PromptMatch {
  readonly index: number;
  readonly line: string;
  readonly text: string;
}

/** The composer's prompt line (the last `›` line), or null. */
function findPromptLine(lines: readonly string[]): PromptMatch | null {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const match = PROMPT_LINE.exec(line);
    if (match?.[1] !== undefined) {
      return { index: i, line, text: match[1].trimEnd() };
    }
  }
  return null;
}

function lastMarkerLine(body: string): string | null {
  const line = body.trimEnd().split("\n").pop() ?? "";
  return line.startsWith("[openrig-msg ") ? line : null;
}

/** Is what is staged this message? Only its visible marker says so. A collapsed paste shows a length, which a person's paste can match,
 *  and Enter would send their words, so it is held. */
export function composerHoldsMessage(lines: readonly string[], body: string): boolean {
  const marker = lastMarkerLine(body);
  if (marker === null) return false;
  // Whole lines only: a draft quoting a marker mid-line is a person's. Lines join only to undo a narrow seat's wrap.
  const whole = marker.replace(/\s+/g, "");
  return lines.some((_, start) => {
    let joined = "";
    for (const line of lines.slice(start)) {
      joined += line.replace(/\s+/g, "");
      if (joined.length >= whole.length) return joined === whole;
    }
    return false;
  });
}

export type StagedDecision = "paste" | "enter_only" | "draft" | "unreadable";

export function decideStagedAttempt(composer: ComposerRead, body: string): StagedDecision {
  if (composer.kind === "empty") return "paste";
  if (composer.kind === "unreadable") return "unreadable";
  return composerHoldsMessage(composer.below, body) ? "enter_only" : "draft";
}

/** The composer, from one snapshot. With no cursor, the text rules alone. With one, the text rules first, then the cursor:
 *  - it must be visible and in the composer: on the prompt line or below it, above the footer's first line (the last ` · ` line
 *    below the prompt), and not before the text's start. Anywhere else it says nothing to trust: unreadable;
 *  - at the text's start on the prompt line, what the text rules read as empty is empty;
 *  - anywhere else in the composer, something is typed or staged: an "empty" reading becomes the prompt line's text (so it is held
 *    as a draft), and a "text" reading stands for the marker check.
 *  The footer, not the indented block, bounds it: a staged body's blank line ends the block while its marker, and the cursor after
 *  it, are below. What the text rules cannot read stays unreadable. */
export function readComposer(snapshot: ComposerSnapshot): ComposerRead {
  const lines = snapshot.lines;
  const read = readCodexComposer(lines.join("\n"));
  const cursor = snapshot.cursor;
  if (cursor === "unavailable" || read.kind === "unreadable") return read;
  const prompt = findPromptLine(lines);
  if (prompt === null) return { kind: "unreadable" };
  // Codex draws its footer last; a staged body can hold ` · ` lines of its own above it.
  let end = lines.length;
  for (let i = lines.length - 1; i > prompt.index; i -= 1) {
    const line = lines[i];
    if (line !== undefined && line.includes(" · ")) { end = i; break; }
  }
  // The glyph, then the one space Codex draws after it, which the core trims from a bare prompt.
  const glyphMatch = PROMPT_GLYPH.exec(prompt.line);
  if (glyphMatch === null) return { kind: "unreadable" };
  const textStart = glyphMatch[0].length + 1;
  if (!cursor.visible || cursor.line < prompt.index || cursor.line >= end) return { kind: "unreadable" };
  if (cursor.line === prompt.index && cursor.col < textStart) return { kind: "unreadable" };
  const atStart = cursor.line === prompt.index && cursor.col === textStart;
  if (read.kind === "text" || atStart) return read;
  const first = prompt.text;
  return { kind: "text", lines: [first], below: [first, ...lines.slice(prompt.index + 1).map((line) => line.trim())] };
}

