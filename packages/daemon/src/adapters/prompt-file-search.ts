// workspaces-l3ukg: what a gate looks for in the file the prompts of a seat land in (a Claude transcript, a Codex rollout).
//
// Every search reads the whole file and nothing is remembered between two. An append changes the size and the times of a file as a rewrite does, so only
// its bytes prove that an old part still says what it said, and a gate that is wrong sends a message twice or hides a loss (review-370 F1). What is cheap
// is the reading: the bytes are searched for the text every such line holds, and only a line that holds it is decoded and parsed.
//
// A file of some hundred megabytes still takes tens of milliseconds, so a caller that can wait reads in pieces, and the daemon answers others in between.

import fs from "node:fs";

/** How the prompt file of one runtime is searched. */
export interface PromptFileFormat<Findings> {
  readonly encoding: "latin1" | "utf8";
  /** Plain ASCII that every line worth reading holds. */
  readonly needle: string;
  /** Whether a last line with no newline yet is looked at. */
  readonly takesUnfinishedLine: boolean;
  nothing(): Findings;
  /** Adds what one line holds. */
  collect(line: string, into: Findings): void;
}

const NEWLINE = 0x0a;
/** The most that is read, and searched, before others run. */
const PIECE_BYTES: number = 1024 * 1024;

/** One search: takes the file piece by piece, and puts together a line that lies across pieces. */
class PromptFileSearch<Findings> {
  private readonly format: PromptFileFormat<Findings>;
  private readonly needle: Buffer;
  private readonly found: Findings;
  private lineSoFar: Buffer[] = [];

  constructor(format: PromptFileFormat<Findings>) {
    this.format = format;
    this.needle = Buffer.from(format.needle, "latin1");
    this.found = format.nothing();
  }

  /** The piece may be written over once this returns. */
  take(piece: Buffer): void {
    const linesEnd = piece.lastIndexOf(NEWLINE) + 1;
    let from = 0;
    if (linesEnd > 0 && this.lineSoFar.length > 0) {
      from = piece.indexOf(NEWLINE) + 1;
      this.lineSoFar.push(piece.subarray(0, from - 1));
      this.collectLineSoFar();
    }
    let at = piece.indexOf(this.needle, from);
    while (at >= 0 && at < linesEnd) {
      const lineEnd = piece.indexOf(NEWLINE, at);
      this.format.collect(piece.toString(this.format.encoding, piece.lastIndexOf(NEWLINE, at) + 1, lineEnd), this.found);
      at = piece.indexOf(this.needle, lineEnd);
    }
    if (linesEnd < piece.length) this.lineSoFar.push(Buffer.from(piece.subarray(linesEnd)));
  }

  end(): Findings {
    if (this.format.takesUnfinishedLine) this.collectLineSoFar();
    return this.found;
  }

  private collectLineSoFar(): void {
    const line = Buffer.concat(this.lineSoFar);
    this.lineSoFar = [];
    if (line.includes(this.needle)) this.format.collect(line.toString(this.format.encoding), this.found);
  }
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

/** What the file holds, read without a pause. Nothing when it does not exist (the agent writes it with the first prompt), null when it cannot be read, which
 *  proves nothing. */
export function searchPromptFile<Findings>(path: string, format: PromptFileFormat<Findings>, pieceBytes: number = PIECE_BYTES): Findings | null {
  let fd: number;
  try { fd = fs.openSync(path, "r"); } catch (err) { return isMissing(err) ? format.nothing() : null; }
  try {
    const search = new PromptFileSearch(format);
    const buffer = Buffer.allocUnsafe(pieceBytes);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, pieceBytes, null);
      if (read === 0) return search.end();
      search.take(buffer.subarray(0, read));
    }
  } catch { return null; } finally { fs.closeSync(fd); }
}

/** Which file a path names and in what state: any write to it, and any other file in its place, gives another. */
function stateOf(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

const MISSING = "missing";

function stateAt(path: string): string {
  try { return stateOf(fs.statSync(path, { bigint: true })); } catch (err) { return isMissing(err) ? MISSING : "unreadable"; }
}

interface ReadInPieces<Findings> {
  readonly found: Findings | null;
  /** The state of the file before its first byte was read. */
  readonly state: string;
}

async function readInPieces<Findings>(path: string, format: PromptFileFormat<Findings>): Promise<ReadInPieces<Findings>> {
  let file: fs.promises.FileHandle;
  try { file = await fs.promises.open(path, "r"); } catch (err) { return isMissing(err) ? { found: format.nothing(), state: MISSING } : { found: null, state: "unreadable" }; }
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) return { found: null, state: "unreadable" };
    const search = new PromptFileSearch(format);
    const buffer = Buffer.allocUnsafe(PIECE_BYTES);
    // No further than the size it had: more than that is a change, and a file that grows as fast as it is read would have no end.
    let left = Number(stat.size);
    while (left > 0) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(PIECE_BYTES, left), null);
      if (bytesRead === 0) break;
      left -= bytesRead;
      search.take(buffer.subarray(0, bytesRead));
    }
    return { found: search.end(), state: stateOf(stat) };
  } catch { return { found: null, state: "unreadable" }; } finally { await file.close(); }
}

/** How often files that changed under the reading are read in pieces again, before they are read in one go. */
const READS_IN_PIECES = 3;

/** What each file holds, with the daemon free between two pieces. Others run in between, the agent that writes the file among them, so the answer counts
 *  only when every path still names the same file, unwritten since its first byte was read (review-370b F1). Otherwise the files are read again, the last
 *  time in one go, so that an agent that keeps writing does not keep the answer away. `changing`: they changed even then, and nothing can be said.
 *  The states are compared last and without a pause: what is returned held when it was returned. A caller that pauses after that has to ask again. */
export async function searchPromptFilesInPieces<Findings>(paths: readonly string[], format: PromptFileFormat<Findings>): Promise<(Findings | null)[] | "changing"> {
  for (let attempt = 0; attempt < READS_IN_PIECES; attempt += 1) {
    const reads: ReadInPieces<Findings>[] = [];
    for (const path of paths) reads.push(await readInPieces(path, format));
    // A file that could not be read says nothing, whatever became of it.
    if (paths.every((path, index) => reads[index]?.found === null || reads[index]?.state === stateAt(path))) return reads.map((read) => read.found);
  }
  const before = paths.map(stateAt);
  const found = paths.map((path) => searchPromptFile(path, format));
  return paths.every((path, index) => found[index] === null || before[index] === stateAt(path)) ? found : "changing";
}

/** Yes or no; null when a file could not be read, `changing` when it was written faster than it could be read. The last two prove nothing. */
export type PromptFileAnswer = boolean | null | "changing";
