/**
 * Pure domain parser for the Antigravity CLI (`agy`) framed `>` composer.
 *
 * `agy 1.5.25` renders its input box as two matching horizontal rules (`─{3,}`) framing a `>` prompt
 * line (plus any wrapped continuation lines) above an optional footer:
 * - empty prompt: `? for shortcuts` (narrow <= ~35 cols) or `? for shortcuts   <model> · <effort>` (wide)
 * - typed draft: right-aligned `<model> · <effort>` (with `? for shortcuts` hidden), or no footer at all
 *   when the model/mode footer overflows a narrow pane.
 */
export interface AgyComposerFrame {
  /** Prompt text inside the composer frame (from the `>` line through the last continuation line). */
  text: string;
  /** Footer line below the lower rule, or null when the footer overflowed a narrow pane. */
  footer: string | null;
  /** True when the composer holds non-whitespace user input after `>` or on a continuation line. */
  hasDraft: boolean;
}

const HORIZONTAL_RULE = /^([ \t]*)─{3,}$/;
const AGY_PROMPT_LINE = /^>(?:\s|$)/;
const AGY_EMPTY_PROMPT = /^>[\s\u00a0]*$/;
const AGY_NUMBERED_SELECTOR = /^>\s*\d+\.\s/;
const AGY_SHORTCUTS_FOOTER = /^\? for shortcuts(?:\s+.*)?$/;
const AGY_MODEL_FOOTER = /^(?:[a-z][a-z0-9-]*\s+·\s+)?[A-Z][^\n·]*\s+·\s+(?:low|medium|high|max|minimal|off|auto)$/;

/** Locate a complete `agy` framed `>` composer at the bottom of a pane capture, or null. */
export function findAgyComposer(paneContent: string): AgyComposerFrame | null {
  const captured = paneContent.split("\n").slice(-50);
  const lines = captured.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  const lastIdx = lines.length - 1;
  if (lastIdx < 2) return null;

  let lowerAt: number;
  let indent: string;
  let footer: string | null;
  const lastRule = HORIZONTAL_RULE.exec(lines[lastIdx]!);
  if (lastRule) {
    lowerAt = lastIdx;
    indent = lastRule[1]!;
    footer = null;
  } else {
    const prevRule = HORIZONTAL_RULE.exec(lines[lastIdx - 1]!);
    const lastTrimmed = lines[lastIdx]!.trim();
    if (!prevRule || (!AGY_SHORTCUTS_FOOTER.test(lastTrimmed) && !AGY_MODEL_FOOTER.test(lastTrimmed))) {
      return null;
    }
    lowerAt = lastIdx - 1;
    indent = prevRule[1]!;
    footer = lastTrimmed;
  }

  const lowerRuleLen = lines[lowerAt]!.slice(indent.length).length;
  let upperAt = lowerAt - 2;
  for (; upperAt >= 0; upperAt--) {
    const upper = lines[upperAt]!;
    const input = lines[upperAt + 1] ?? "";
    if (
      upper.startsWith(indent) &&
      /^─{3,}$/.test(upper.slice(indent.length)) &&
      upper.slice(indent.length).length === lowerRuleLen &&
      input.startsWith(`${indent}>`) &&
      AGY_PROMPT_LINE.test(input.slice(indent.length))
    ) {
      break;
    }
  }
  if (upperAt < 0) return null;

  const promptLines = lines
    .slice(upperAt + 1, lowerAt)
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()));
  if (promptLines.length === 1 && AGY_NUMBERED_SELECTOR.test(promptLines[0]!)) return null;

  const hasDraft = promptLines.length > 1 || !AGY_EMPTY_PROMPT.test(promptLines[0]!);
  return { text: promptLines.join("\n"), footer, hasDraft };
}
