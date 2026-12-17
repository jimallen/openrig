import { must } from "./must.js";
// Invisible characters that must never appear raw in a security-relevant source file: format controls
// (bidi embeddings, overrides, isolates, LRM/RLM/ALM, zero-width), line and paragraph separators, and C0/C1
// controls other than LF, CR and TAB. Returns "line:U+XXXX" for each one found.
const FORMAT_OR_SEPARATOR = /[\p{Cf}\p{Zl}\p{Zp}]/u;

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x08 || cp === 0x0b || cp === 0x0c || (cp >= 0x0e && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f);
}

export function unicodeInvisiblesIn(text: string): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const ch of line) {
      const cp = must(ch.codePointAt(0));
      if (isControlCodePoint(cp) || FORMAT_OR_SEPARATOR.test(ch)) {
        found.push(`${String(i + 1)}:U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
      }
    }
  });
  return found;
}
