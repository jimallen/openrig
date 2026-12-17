// The ClaudeComposerStyle port over hc (workspaces-6lw1): Claude's composer, read with its styling from ONE observer first paint, so the
// composer's text and whether all of it is faint come from the same instant. `terminal.read` is plain text (hc 0.1.22), and a faint
// suggestion and a person's draft read the same there. The paint keeps the cell styles: measured on a private 0.1.22 core and on a
// live Claude seat (evidence/6lw1), a suggestion paints as `ESC[2m` text, a typed draft paints with no styling.
//
// The paint, as measured: a preamble (soft reset, modes, `ESC[H ESC[2J`, tab stops), then `ESC[H`, the screen rows separated by `\r\n`
// with SGR and OSC inline, then a cursor move `ESC[row;colH` and a trailer (modes, title, OSC). The body is the text between the last
// `ESC[H` before the first cursor move and that move. A live Claude seat's body also carries `ESC[>4;2m` (xterm's modifyOtherKeys: a
// keyboard mode, not a style or text), measured 2026-12-04 on exec-cos@openrig; such private-marker `m` sequences and OSCs are dropped.
// Any other sequence in the body, or a bare CR or LF, means the paint is not of the shape measured, and the read is `unavailable`:
// the hop then keeps the draft, as it would without this read.

import type { ClaudeComposerStyle, ClaudeStyledComposer } from "../domain/seat-messaging/claude-last-hop.js";
import { promptContentIsAllFaint, styledPaneText } from "../domain/session-transport.js";
import { readClaudeComposer } from "./seat-hops.js";

/** What this adapter needs of the viewer: an observer's first paint, by seat or by an already resolved terminal address. */
export interface FirstPaintSource {
  snapshot(seat: string): Promise<{ paint: Buffer } | null>;
  snapshotAddress(address: string): Promise<{ paint: Buffer } | null>;
}

/** The escape character, named once, so each pattern below says which sequence it is. */
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CURSOR_MOVE = new RegExp(`${ESC}\\[\\d+;\\d+H`);
const HOME = `${ESC}[H`;
const SGR = new RegExp(`${ESC}\\[[0-9;:]*m`, "g");
/** A private-marker `m` sequence (`CSI > 4;2 m`, modifyOtherKeys): it sets a keyboard mode and draws nothing. */
const KEY_MODE = new RegExp(`${ESC}\\[[<=>][0-9;]*m`, "g");
const OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
/** What may not remain in a body once its styles and modes are gone: another sequence, or a bare CR or LF. */
const NOT_SCREEN_TEXT = new RegExp(`[${ESC}\\r\\n]`);

/** The paint's screen rows, `\n`-separated, styling kept; null when the paint is not of the measured shape. */
export function paintScreen(paint: string): string | null {
  const move = CURSOR_MOVE.exec(paint);
  if (!move) return null;
  const start = paint.lastIndexOf(HOME, move.index);
  if (start < 0) return null;
  const body = paint.slice(start + HOME.length, move.index).replace(KEY_MODE, "").replace(OSC, "");
  if (NOT_SCREEN_TEXT.test(body.replace(SGR, "").replace(/\r\n/g, ""))) return null;
  return body.replace(/\r\n/g, "\n");
}

/** Claude's composer and whether it is wholly Claude's faint suggestion, from one paint. */
export function styledComposerOfPaint(paint: string): ClaudeStyledComposer {
  const screen = paintScreen(paint);
  if (screen === null) return { kind: "unavailable" };
  const composer = readClaudeComposer(styledPaneText(screen));
  if (composer === null) return { kind: "unavailable" };
  // One line only: promptContentIsAllFaint reads the prompt line, and a body below it would go unread. Every content cell, whitespace
  // included, must be faint (R61 F1): only the separator after the glyph is exempt.
  const suggestion = composer !== "" && !composer.includes("\n") && promptContentIsAllFaint(screen);
  return { kind: "read", composer, suggestion };
}

export class HcClaudeComposerStyle implements ClaudeComposerStyle {
  private readonly paints: FirstPaintSource;

  constructor(paints: FirstPaintSource) {
    this.paints = paints;
  }

  async read(seat: string, terminalAddress?: string): Promise<ClaudeStyledComposer> {
    const snap = terminalAddress === undefined ? await this.paints.snapshot(seat) : await this.paints.snapshotAddress(terminalAddress);
    return snap ? styledComposerOfPaint(snap.paint.toString("utf8")) : { kind: "unavailable" };
  }
}
