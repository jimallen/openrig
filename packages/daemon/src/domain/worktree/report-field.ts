// Text read from disk or the process table, made safe for one field of a report row (workspaces-o2ic U2; shared by the removal rule since workspaces-hsx5w).

/** The longest one field of a row may be before it is cut. */
export const SWEEP_FIELD_MAX = 240;

/** Control characters (C0, DEL, C1) and the bidirectional controls become visible escapes; `|` (the column separator) too. */
export function escapeSweepField(value: string, max: number = SWEEP_FIELD_MAX): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) throw new Error("unreachable: codePointAt(0) returned undefined for iterated character");
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0) || cp === 0x7c) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x200e || cp === 0x200f) out += `\\u{${cp.toString(16)}}`;
    else out += ch;
  }
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
