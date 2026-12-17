// workspaces-q0ygw.9: pure Myers line diff with git's xdl_change_compact + indent heuristic and default funcname rule.
// Pure: bytes in, hunks / counts out. Spawns nothing; imports only ./git-objects.js.
import { GitReadError } from "./git-objects.js";

export const BINARY_SNIFF_BYTES = 8000;
export const DEFAULT_MAX_DIFF_LINES = 100_000;

export interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly funcname: string;
  readonly lines: readonly string[];
}

export interface DiffHunksOptions {
  readonly context: number;
  readonly maxLines?: number;
}

export interface LineCounts {
  readonly added: number;
  readonly deleted: number;
}

/** Git's buffer_is_binary heuristic: a NUL byte anywhere in the first 8000 bytes. */
export function isBinaryContent(bytes: Buffer): boolean {
  const limit = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

interface RawLine {
  /** Raw UTF-8 line content including trailing "\n" when present (for exact git equality). */
  readonly raw: string;
  /** Content without trailing "\n" (preserves "\r" for CRLF fidelity). */
  readonly text: string;
  readonly hasNewline: boolean;
  /** Raw byte slice (without trailing "\n") for exact funcname byte-cap and indent measurement. */
  readonly bytes: Buffer;
}

function splitLines(buf: Buffer, maxLines: number): RawLine[] {
  if (buf.length === 0) return [];
  const lines: RawLine[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      if (lines.length >= maxLines) {
        throw new GitReadError("git_budget_exceeded", `diff input exceeds ${String(maxLines)} lines`);
      }
      const lineBytes = buf.subarray(start, i);
      const text = lineBytes.toString("utf8");
      lines.push({ raw: `${text}\n`, text, hasNewline: true, bytes: lineBytes });
      start = i + 1;
    }
  }
  if (start < buf.length) {
    if (lines.length >= maxLines) {
      throw new GitReadError("git_budget_exceeded", `diff input exceeds ${String(maxLines)} lines`);
    }
    const lineBytes = buf.subarray(start);
    const text = lineBytes.toString("utf8");
    lines.push({ raw: text, text, hasNewline: false, bytes: lineBytes });
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Myers linear-space divide-and-conquer (git xdiff/xdiffi.c xdl_split / xdl_recs_cmp)
// ---------------------------------------------------------------------------

interface SplitPoint {
  i1: number;
  i2: number;
  minLo: boolean;
  minHi: boolean;
}

const MAX_EDIT_BUDGET_FACTOR = 4;

function myersSplit(
  ha1: Int32Array,
  off1: number,
  lim1: number,
  ha2: Int32Array,
  off2: number,
  lim2: number,
  kvdf: Int32Array,
  kvdb: Int32Array,
  vOff: number,
  maxD: number,
): SplitPoint {
  const dmin = off1 - lim2;
  const dmax = lim1 - off2;
  const fmid = off1 - off2;
  const bmid = lim1 - lim2;
  const odd = ((fmid - bmid) & 1) !== 0;

  let fmin = fmid;
  let fmax = fmid;
  let bmin = bmid;
  let bmax = bmid;

  kvdf[vOff + fmid] = off1;
  kvdb[vOff + bmid] = lim1;

  for (let ec = 1; ; ec++) {
    let gotSnake = false;

    if (fmin > dmin) kvdf[vOff + --fmin - 1] = -1;
    else ++fmin;
    if (fmax < dmax) kvdf[vOff + ++fmax + 1] = -1;
    else --fmax;

    for (let d = fmax; d >= fmin; d -= 2) {
      let i1: number;
      if (requireDiffValue(kvdf[vOff + d - 1]) >= requireDiffValue(kvdf[vOff + d + 1])) {
        i1 = requireDiffValue(kvdf[vOff + d - 1]) + 1;
      } else {
        i1 = requireDiffValue(kvdf[vOff + d + 1]);
      }
      const prev1 = i1;
      let i2 = i1 - d;
      while (i1 < lim1 && i2 < lim2 && ha1[i1] === ha2[i2]) {
        i1++;
        i2++;
      }
      if (i1 - prev1 > 20) gotSnake = true;
      kvdf[vOff + d] = i1;
      if (odd && bmin <= d && d <= bmax && requireDiffValue(kvdb[vOff + d]) <= i1) {
        return { i1, i2, minLo: true, minHi: true };
      }
    }

    if (bmin > dmin) kvdb[vOff + --bmin - 1] = 0x7fffffff;
    else ++bmin;
    if (bmax < dmax) kvdb[vOff + ++bmax + 1] = 0x7fffffff;
    else --bmax;

    for (let d = bmax; d >= bmin; d -= 2) {
      let i1: number;
      if (requireDiffValue(kvdb[vOff + d - 1]) < requireDiffValue(kvdb[vOff + d + 1])) {
        i1 = requireDiffValue(kvdb[vOff + d - 1]);
      } else {
        i1 = requireDiffValue(kvdb[vOff + d + 1]) - 1;
      }
      const prev1 = i1;
      let i2 = i1 - d;
      while (i1 > off1 && i2 > off2 && ha1[i1 - 1] === ha2[i2 - 1]) {
        i1--;
        i2--;
      }
      if (prev1 - i1 > 20) gotSnake = true;
      kvdb[vOff + d] = i1;
      if (!odd && fmin <= d && d <= fmax && i1 <= requireDiffValue(kvdf[vOff + d])) {
        return { i1, i2, minLo: true, minHi: true };
      }
    }

    // Git's xdiff heuristic bailout (xdiffi.c): when ec >= maxD and a snake was found,
    // pick the best diagonal so adversarial inputs never go quadratic.
    if (ec >= maxD) {
      if (gotSnake) {
        let fbest = -1;
        let fbest1 = -1;
        for (let d = fmax; d >= fmin; d -= 2) {
          let i1 = Math.min(requireDiffValue(kvdf[vOff + d]), lim1);
          let i2 = i1 - d;
          if (lim2 < i2) {
            i1 = lim2 + d;
            i2 = lim2;
          }
          if (fbest < i1 + i2) {
            fbest = i1 + i2;
            fbest1 = i1;
          }
        }
        let bbest = 0x7fffffff;
        let bbest1 = 0x7fffffff;
        for (let d = bmax; d >= bmin; d -= 2) {
          let i1 = Math.max(off1, requireDiffValue(kvdb[vOff + d]));
          let i2 = i1 - d;
          if (i2 < off2) {
            i1 = off2 + d;
            i2 = off2;
          }
          if (i1 + i2 < bbest) {
            bbest = i1 + i2;
            bbest1 = i1;
          }
        }
        if ((lim1 + lim2) - bbest < fbest - (off1 + off2)) {
          return { i1: fbest1, i2: fbest - fbest1, minLo: true, minHi: false };
        }
        return { i1: bbest1, i2: bbest - bbest1, minLo: false, minHi: true };
      }
      // Midpoint fallback when maxD is reached without a long snake.
      const i1 = (off1 + lim1) >> 1;
      const i2 = (off2 + lim2) >> 1;
      return { i1, i2, minLo: false, minHi: false };
    }
  }
}

function myersCompare(
  ha1: Int32Array,
  off1: number,
  lim1: number,
  ha2: Int32Array,
  off2: number,
  lim2: number,
  rchg1: Uint8Array,
  rchg2: Uint8Array,
  idx1: Int32Array,
  idx2: Int32Array,
  kvdf: Int32Array,
  kvdb: Int32Array,
  vOff: number,
  maxD: number,
): void {
  let o1 = off1;
  let l1 = lim1;
  let o2 = off2;
  let l2 = lim2;

  while (o1 < l1 && o2 < l2 && ha1[o1] === ha2[o2]) {
    o1++;
    o2++;
  }
  while (o1 < l1 && o2 < l2 && ha1[l1 - 1] === ha2[l2 - 1]) {
    l1--;
    l2--;
  }
  if (o1 === l1) {
    for (let i = o2; i < l2; i++) rchg2[requireDiffValue(idx2[i])] = 1;
    return;
  }
  if (o2 === l2) {
    for (let i = o1; i < l1; i++) rchg1[requireDiffValue(idx1[i])] = 1;
    return;
  }

  const sp = myersSplit(ha1, o1, l1, ha2, o2, l2, kvdf, kvdb, vOff, maxD);
  myersCompare(ha1, o1, sp.i1, ha2, o2, sp.i2, rchg1, rchg2, idx1, idx2, kvdf, kvdb, vOff, maxD);
  myersCompare(ha1, sp.i1, l1, ha2, sp.i2, l2, rchg1, rchg2, idx1, idx2, kvdf, kvdb, vOff, maxD);
}

// ---------------------------------------------------------------------------
// Git's xdl_change_compact + indent heuristic (git xdiff/xdiffi.c)
// ---------------------------------------------------------------------------

const MAX_INDENT = 200;
const MAX_BLANKS = 20;
const START_OF_FILE_PENALTY = 1;
const END_OF_FILE_PENALTY = 21;
const TOTAL_BLANK_WEIGHT = -30;
const POST_BLANK_WEIGHT = 6;
const RELATIVE_INDENT_PENALTY = -4;
const RELATIVE_INDENT_WITH_BLANK_PENALTY = 10;
const RELATIVE_OUTDENT_PENALTY = 24;
const RELATIVE_OUTDENT_WITH_BLANK_PENALTY = 17;
const RELATIVE_DEDENT_PENALTY = 23;
const RELATIVE_DEDENT_WITH_BLANK_PENALTY = 17;
const INDENT_WEIGHT = 60;
const MAX_SHIFT_DISTANCE = 100;

function getIndent(bytes: Buffer): number {
  let ret = 0;
  for (const c of bytes) {
    if (c === 0x20) {
      ret += 1;
    } else if (c === 0x09) {
      ret += 8 - (ret % 8);
    } else if (c === 0x0d || c === 0x0b || c === 0x0c) {
      // Git's xdiff isspace(): ignore CR/VT/FF if line is otherwise blank.
      continue;
    } else {
      return ret;
    }
    if (ret >= MAX_INDENT) return MAX_INDENT;
  }
  return -1;
}

interface SplitMeasurement {
  readonly endOfFile: boolean;
  readonly indent: number;
  readonly preBlank: number;
  readonly preIndent: number;
  readonly postBlank: number;
  readonly postIndent: number;
}

function measureSplit(lines: readonly RawLine[], split: number): SplitMeasurement {
  const nrec = lines.length;
  const endOfFile = split >= nrec;
  const indent = endOfFile ? -1 : getIndent(requireDiffValue(lines[split]).bytes);

  let preBlank = 0;
  let preIndent = -1;
  for (let i = split - 1; i >= 0; i--) {
    preIndent = getIndent(requireDiffValue(lines[i]).bytes);
    if (preIndent !== -1) break;
    preBlank += 1;
    if (preBlank === MAX_BLANKS) {
      preIndent = 0;
      break;
    }
  }
  let postBlank = 0;
  let postIndent = -1;
  for (let i = split + 1; i < nrec; i++) {
    postIndent = getIndent(requireDiffValue(lines[i]).bytes);
    if (postIndent !== -1) break;
    postBlank += 1;
    if (postBlank === MAX_BLANKS) {
      postIndent = 0;
      break;
    }
  }
  return { endOfFile, indent, preBlank, preIndent, postBlank, postIndent };
}

interface SplitScore {
  effectiveIndent: number;
  penalty: number;
}

function scoreAddSplit(m: SplitMeasurement, s: SplitScore): void {
  if (m.preIndent === -1 && m.preBlank === 0) {
    s.penalty += START_OF_FILE_PENALTY;
  }
  if (m.endOfFile) {
    s.penalty += END_OF_FILE_PENALTY;
  }
  const postBlank = m.indent === -1 ? 1 + m.postBlank : 0;
  const totalBlank = m.preBlank + postBlank;

  s.penalty += TOTAL_BLANK_WEIGHT * totalBlank;
  s.penalty += POST_BLANK_WEIGHT * postBlank;

  let indent: number;
  if (m.indent !== -1) indent = m.indent;
  else indent = m.postIndent;

  const anyBlanks = totalBlank !== 0;

  if (indent === -1) {
    // No non-blank line at or after split.
  } else if (m.preIndent === -1) {
    // No non-blank line before split.
  } else if (indent > m.preIndent) {
    // Line is indented more than its predecessor.
    s.penalty += anyBlanks ? RELATIVE_INDENT_WITH_BLANK_PENALTY : RELATIVE_INDENT_PENALTY;
  } else if (indent === m.preIndent) {
    // Same indentation as predecessor.
  } else {
    // Line is indented less than its predecessor (dedent vs outdent).
    if (m.postIndent !== -1 && m.postIndent > indent) {
      s.penalty += anyBlanks ? RELATIVE_OUTDENT_WITH_BLANK_PENALTY : RELATIVE_OUTDENT_PENALTY;
    } else {
      s.penalty += anyBlanks ? RELATIVE_DEDENT_WITH_BLANK_PENALTY : RELATIVE_DEDENT_PENALTY;
    }
  }

  s.effectiveIndent += indent;
}

function scoreCmp(a: SplitScore, b: SplitScore): number {
  const cmpIndents = (a.effectiveIndent - b.effectiveIndent) * INDENT_WEIGHT;
  return cmpIndents + (a.penalty - b.penalty);
}

interface Group {
  start: number;
  end: number;
}

function groupInit(rchg: Uint8Array, nrec: number): Group {
  let end = 0;
  while (end < nrec && rchg[end] !== 0) end++;
  return { start: 0, end };
}

function groupNext(rchg: Uint8Array, nrec: number, g: Group): boolean {
  if (g.end === nrec) return false;
  g.start = g.end + 1;
  g.end = g.start;
  while (g.end < nrec && rchg[g.end] !== 0) g.end++;
  return true;
}

function groupPrevious(rchg: Uint8Array, g: Group): boolean {
  if (g.start === 0) return false;
  g.end = g.start - 1;
  g.start = g.end;
  while (g.start > 0 && rchg[g.start - 1] !== 0) g.start--;
  return true;
}

function groupSlideUp(ha: Int32Array, rchg: Uint8Array, g: Group): boolean {
  if (g.start > 0 && ha[g.start - 1] === ha[g.end - 1]) {
    rchg[--g.start] = 1;
    rchg[--g.end] = 0;
    while (g.start > 0 && rchg[g.start - 1] !== 0) g.start--;
    return true;
  }
  return false;
}

function groupSlideDown(ha: Int32Array, rchg: Uint8Array, nrec: number, g: Group): boolean {
  if (g.end < nrec && ha[g.start] === ha[g.end]) {
    rchg[g.start++] = 0;
    rchg[g.end++] = 1;
    while (g.end < nrec && rchg[g.end] !== 0) g.end++;
    return true;
  }
  return false;
}

function changeCompact(
  lines: readonly RawLine[],
  ha: Int32Array,
  rchg: Uint8Array,
  rchgOther: Uint8Array,
  nrecOther: number,
): void {
  const nrec = lines.length;
  const g = groupInit(rchg, nrec);
  const go = groupInit(rchgOther, nrecOther);

  for (;;) {
    if (g.end === g.start) {
      if (!groupNext(rchg, nrec, g)) break;
      groupNext(rchgOther, nrecOther, go);
      continue;
    }

    let groupsize: number;
    let earliestEnd: number;
    let endMatchingOther: number;

    do {
      groupsize = g.end - g.start;
      endMatchingOther = -1;

      // Slide group as far up as possible.
      while (groupSlideUp(ha, rchg, g)) {
        groupPrevious(rchgOther, go);
      }

      earliestEnd = g.end;

      if (go.end > go.start) {
        endMatchingOther = g.end;
      }

      // Slide group as far down as possible.
      while (groupSlideDown(ha, rchg, nrec, g)) {
        groupNext(rchgOther, nrecOther, go);
        if (go.end > go.start) {
          endMatchingOther = g.end;
        }
      }
    } while (groupsize !== g.end - g.start);

    if (g.end === earliestEnd) {
      // No ambiguity: only one position for this group.
    } else if (endMatchingOther !== -1) {
      // Align with a change in the other file (paired delete/insert).
      while (g.end > endMatchingOther) {
        groupSlideUp(ha, rchg, g);
        groupPrevious(rchgOther, go);
      }
    } else {
      // Ambiguous pure insert or pure delete: apply git's indent heuristic.
      let shift = earliestEnd;
      if (g.end - shift > MAX_SHIFT_DISTANCE) {
        shift = g.end - MAX_SHIFT_DISTANCE;
      }

      let bestShift = -1;
      let bestScore: SplitScore = { effectiveIndent: 0, penalty: 0 };
      const groupLen = g.end - g.start;

      for (let m = shift; m <= g.end; m++) {
        const top = measureSplit(lines, m - groupLen);
        const bottom = measureSplit(lines, m);
        const score: SplitScore = { effectiveIndent: 0, penalty: 0 };
        scoreAddSplit(top, score);
        scoreAddSplit(bottom, score);
        if (bestShift === -1 || scoreCmp(score, bestScore) <= 0) {
          bestScore = score;
          bestShift = m;
        }
      }

      if (bestShift !== -1) {
        while (g.end > bestShift) {
          groupSlideUp(ha, rchg, g);
          groupPrevious(rchgOther, go);
        }
      }
    }

    if (!groupNext(rchg, nrec, g)) break;
    groupNext(rchgOther, nrecOther, go);
  }
}

// ---------------------------------------------------------------------------
// Core diff driver (interning, cleanup of unique lines, Myers, compact)
// ---------------------------------------------------------------------------

interface DiffResult {
  readonly oldLines: readonly RawLine[];
  readonly newLines: readonly RawLine[];
  readonly rchg1: Uint8Array;
  readonly rchg2: Uint8Array;
}

function computeDiff(oldBytes: Buffer, newBytes: Buffer, maxLines: number): DiffResult {
  const oldLines = splitLines(oldBytes, maxLines);
  const newLines = splitLines(newBytes, maxLines);
  const n1 = oldLines.length;
  const n2 = newLines.length;
  const rchg1 = new Uint8Array(n1);
  const rchg2 = new Uint8Array(n2);

  if (n1 === 0) {
    rchg2.fill(1);
    return { oldLines, newLines, rchg1, rchg2 };
  }
  if (n2 === 0) {
    rchg1.fill(1);
    return { oldLines, newLines, rchg1, rchg2 };
  }

  // Intern lines to dense integer IDs and count occurrences on each side.
  const intern: Map<string, number> = new Map();
  const ha1 = new Int32Array(n1);
  const ha2 = new Int32Array(n2);
  let nextId = 0;

  for (let i = 0; i < n1; i++) {
    const key = requireDiffValue(oldLines[i]).raw;
    let id = intern.get(key);
    if (id === undefined) {
      id = nextId++;
      intern.set(key, id);
    }
    ha1[i] = id;
  }
  for (let i = 0; i < n2; i++) {
    const key = requireDiffValue(newLines[i]).raw;
    let id = intern.get(key);
    if (id === undefined) {
      id = nextId++;
      intern.set(key, id);
    }
    ha2[i] = id;
  }

  const count1 = new Int32Array(nextId);
  const count2 = new Int32Array(nextId);
  for (let i = 0; i < n1; i++) {
    const id = requireDiffValue(ha1[i]);
    count1[id] = requireDiffValue(count1[id]) + 1;
  }
  for (let i = 0; i < n2; i++) {
    const id = requireDiffValue(ha2[i]);
    count2[id] = requireDiffValue(count2[id]) + 1;
  }

  // Discard lines that never occur on the opposite side (git's xdl_cleanup_records):
  // mark them changed immediately so Myers runs only on shared-alphabet lines.
  const cHa1 = new Int32Array(n1);
  const idx1 = new Int32Array(n1);
  let m1 = 0;
  for (let i = 0; i < n1; i++) {
    const id = requireDiffValue(ha1[i]);
    if (count2[id] === 0) {
      rchg1[i] = 1;
    } else {
      cHa1[m1] = id;
      idx1[m1] = i;
      m1++;
    }
  }

  const cHa2 = new Int32Array(n2);
  const idx2 = new Int32Array(n2);
  let m2 = 0;
  for (let i = 0; i < n2; i++) {
    const id = requireDiffValue(ha2[i]);
    if (count1[id] === 0) {
      rchg2[i] = 1;
    } else {
      cHa2[m2] = id;
      idx2[m2] = i;
      m2++;
    }
  }

  if (m1 > 0 && m2 > 0) {
    const ndiags = m1 + m2 + 3;
    const kvdf = new Int32Array(ndiags * 2 + 4);
    const kvdb = new Int32Array(ndiags * 2 + 4);
    const vOff = m2 + 2;
    // Git's xdl_bogosqrt-derived maxD heuristic: floor(sqrt(ndiags)) bounded below by 256.
    const maxD = Math.max(256, Math.floor(Math.sqrt(ndiags)) * MAX_EDIT_BUDGET_FACTOR);
    myersCompare(cHa1, 0, m1, cHa2, 0, m2, rchg1, rchg2, idx1, idx2, kvdf, kvdb, vOff, maxD);
  } else {
    for (let i = 0; i < m1; i++) rchg1[requireDiffValue(idx1[i])] = 1;
    for (let i = 0; i < m2; i++) rchg2[requireDiffValue(idx2[i])] = 1;
  }

  // Two-pass compaction matching git's xdl_diff_minimal: side 1 against side 2, then side 2 against side 1.
  changeCompact(oldLines, ha1, rchg1, rchg2, n2);
  changeCompact(newLines, ha2, rchg2, rchg1, n1);

  return { oldLines, newLines, rchg1, rchg2 };
}

// ---------------------------------------------------------------------------
// Default funcname rule (git xdiff/xemit.c def_ff + xdl_emit_hunk_hdr)
// ---------------------------------------------------------------------------

const MAX_FUNCNAME_BYTES = 80;

function isDefaultFuncnameStart(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    byte === 0x5f || // _
    byte === 0x24    // $
  );
}

/** Read a value required by the diff algorithm's bounded index invariants. */
function requireDiffValue<T>(value: T | undefined): T {
  if (value === undefined) throw new RangeError("diff index is outside its input");
  return value;
}

function isAsciiSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a || byte === 0x0b || byte === 0x0c;
}

function findFuncname(oldLines: readonly RawLine[], startOldIdx: number): string {
  for (let i = startOldIdx - 1; i >= 0; i--) {
    const b = requireDiffValue(oldLines[i]).bytes;
    if (b.length === 0) continue;
    if (isDefaultFuncnameStart(requireDiffValue(b[0]))) {
      let end = Math.min(b.length, MAX_FUNCNAME_BYTES);
      while (end > 0 && isAsciiSpace(requireDiffValue(b[end - 1]))) end--;
      return b.subarray(0, end).toString("utf8");
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

interface ChangeSpan {
  readonly i1: number;
  readonly chg1: number;
  readonly i2: number;
  readonly chg2: number;
}

function buildChangeSpans(rchg1: Uint8Array, rchg2: Uint8Array): ChangeSpan[] {
  const n1 = rchg1.length;
  const n2 = rchg2.length;
  const spans: ChangeSpan[] = [];
  let i1 = 0;
  let i2 = 0;

  while (i1 < n1 || i2 < n2) {
    if (i1 < n1 && i2 < n2 && rchg1[i1] === 0 && rchg2[i2] === 0) {
      i1++;
      i2++;
      continue;
    }
    const start1 = i1;
    const start2 = i2;
    while (i1 < n1 && rchg1[i1] !== 0) i1++;
    while (i2 < n2 && rchg2[i2] !== 0) i2++;
    spans.push({ i1: start1, chg1: i1 - start1, i2: start2, chg2: i2 - start2 });
  }
  return spans;
}

export function diffHunks(oldBytes: Buffer, newBytes: Buffer, opts: DiffHunksOptions): Hunk[] {
  const context = Math.max(0, Math.floor(opts.context));
  const maxLines = opts.maxLines ?? DEFAULT_MAX_DIFF_LINES;

  if (oldBytes.equals(newBytes)) return [];

  const { oldLines, newLines, rchg1, rchg2 } = computeDiff(oldBytes, newBytes, maxLines);
  const spans = buildChangeSpans(rchg1, rchg2);
  if (spans.length === 0) return [];

  const n1 = oldLines.length;
  const n2 = newLines.length;
  const hunks: Hunk[] = [];

  let groupIdx = 0;
  while (groupIdx < spans.length) {
    const first = requireDiffValue(spans[groupIdx]);
    let last = first;
    let nextIdx = groupIdx + 1;
    while (nextIdx < spans.length) {
      const candidate = requireDiffValue(spans[nextIdx]);
      const gap1 = candidate.i1 - (last.i1 + last.chg1);
      const gap2 = candidate.i2 - (last.i2 + last.chg2);
      if (gap1 <= 2 * context && gap2 <= 2 * context) {
        last = candidate;
        nextIdx++;
      } else {
        break;
      }
    }

    const s1 = Math.max(0, first.i1 - context);
    const s2 = Math.max(0, first.i2 - context);
    const e1 = Math.min(n1, last.i1 + last.chg1 + context);
    const e2 = Math.min(n2, last.i2 + last.chg2 + context);

    const oldCount = e1 - s1;
    const newCount = e2 - s2;
    const oldStart = oldCount === 0 ? s1 : s1 + 1;
    const newStart = newCount === 0 ? s2 : s2 + 1;
    const funcname = findFuncname(oldLines, s1);

    const outLines: string[] = [];
    let c1 = s1;
    let c2 = s2;

    for (let k = groupIdx; k < nextIdx; k++) {
      const span = requireDiffValue(spans[k]);
      while (c1 < span.i1) {
        const line = requireDiffValue(oldLines[c1]);
        outLines.push(` ${line.text}`);
        if (!line.hasNewline) outLines.push("\\ No newline at end of file");
        c1++;
        c2++;
      }
      for (let d = 0; d < span.chg1; d++) {
        const line = requireDiffValue(oldLines[c1]);
        outLines.push(`-${line.text}`);
        if (!line.hasNewline) outLines.push("\\ No newline at end of file");
        c1++;
      }
      for (let a = 0; a < span.chg2; a++) {
        const line = requireDiffValue(newLines[c2]);
        outLines.push(`+${line.text}`);
        if (!line.hasNewline) outLines.push("\\ No newline at end of file");
        c2++;
      }
    }
    while (c1 < e1) {
      const line = requireDiffValue(oldLines[c1]);
      outLines.push(` ${line.text}`);
      if (!line.hasNewline) outLines.push("\\ No newline at end of file");
      c1++;
      c2++;
    }

    hunks.push({
      oldStart,
      oldLines: oldCount,
      newStart,
      newLines: newCount,
      funcname,
      lines: outLines,
    });

    groupIdx = nextIdx;
  }

  return hunks;
}

export function lineCounts(oldBytes: Buffer, newBytes: Buffer, maxLines: number = DEFAULT_MAX_DIFF_LINES): LineCounts {
  if (oldBytes.equals(newBytes)) return { added: 0, deleted: 0 };
  const { rchg1, rchg2 } = computeDiff(oldBytes, newBytes, maxLines);
  let deleted = 0;
  for (const chg of rchg1) {
    if (chg !== 0) deleted++;
  }
  let added = 0;
  for (const chg of rchg2) {
    if (chg !== 0) added++;
  }
  return { added, deleted };
}
