import { redactTranscriptContent } from "./transcript-redaction.js";
import { requireTranscriptFiles, type TranscriptFiles, type TranscriptReader } from "./transcript-files.js";
import { requireLoopYield, type LoopYield } from "./loop-yield.js";
import { join, dirname, relative, isAbsolute, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DEFAULT_TRANSCRIPT_STALE_AFTER_MS, type TranscriptRotator } from "./transcript-rotation.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import type { SessionName } from "./session-name.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { Clock, ProcessIdentity } from "./time-values.js";

export interface TranscriptStoreOpts {
  processIdentity: ProcessIdentity;
  /** The file effects (workspaces-o9o.69): src/adapters/node-transcript-files.ts in the daemon. */
  files: TranscriptFiles;
  /** The folder the transcripts live in. Required: the domain has no default (the composition root names it; workspaces-egy6.1.1 slice 2c). */
  transcriptsRoot: string;
  enabled?: boolean;
  staleAfterMs?: number;
  /** The daemon's settings (transcript lines and poll interval for rotation); DEFAULT_SETTINGS when absent (workspaces-6ul). */
  settings?: SettingsReader;
  /** Outbound event-loop yield port for batched transcript rotation (workspaces-4irw9). */
  loopYield: LoopYield;
  monotonicClock: MonotonicClock;
  /** Shared wall clock for pane capture timestamps. */
  clock: Clock;
  /** Instantiable transcript rotator wired at the composition root (workspaces-h0tmy, F221). */
  rotator: TranscriptRotator;
}

export type TranscriptIngestState = "live" | "degraded" | "unavailable";

export interface TranscriptIngestHealth {
  state: TranscriptIngestState;
  reason: "capture_fresh" | "capture_stale" | "capture_empty" | "capture_missing" | "capture_disabled" | "capture_unreadable";
  lastCapturedAt: string | null;
}

export { DEFAULT_TRANSCRIPT_STALE_AFTER_MS } from "./transcript-rotation.js";

function applyBackspaces(text: string): string {
  const chars: string[] = [];
  for (const ch of text) {
    if (ch === "\b") {
      chars.pop();
      continue;
    }
    chars.push(ch);
  }
  return chars.join("");
}

function stripShellPromptPrefix(line: string): string {
  return line.replace(/^\s*\S+@\S+ .*? %\s*/, "");
}

function isBareShellPrompt(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "%" || /^\S+@\S+ .*? %$/.test(trimmed);
}

function isPromptRedrawDuplicate(line: string, nextLine?: string): boolean {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith("%")) return false;
  const withoutPrompt = trimmed.slice(0, -1).trimEnd();
  return withoutPrompt.length > 0 && nextLine?.trim() === withoutPrompt;
}

function isUiChromeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed === "? for shortcuts" || trimmed === "esc to interrupt") return true;
  return /[─━]{8,}/.test(trimmed);
}

function isSpinnerOnlyLine(line: string): boolean {
  return /^[\s✢✳✶✻✽·⏺❯]+$/.test(line);
}

function normalizeTuiFragment(line: string): string {
  return line
    .replace(/[✢✳✶✻✽·⏺❯]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isLikelyTuiFragment(line: string): boolean {
  const normalized = normalizeTuiFragment(line);
  if (!normalized) return false;
  if (!(/[✢✳✶✻✽·⏺❯]/.test(line) || /\s{2,}/.test(line))) return false;
  if (/[0-9@:/[\]{}()'"`=.,!?_-]/.test(normalized)) return false;
  if (/[^A-Za-z… ]/.test(normalized)) return false;
  return normalized.length <= 12;
}

function stripOrphanCursorFragments(line: string): string {
  return line.replace(/\[\d{1,3}[A-Za-z](?=\S)/g, " ");
}

function isStartupSplashLine(line: string): boolean {
  const hasBoxChars = /[│╭╰╮╯]/.test(line);
  // Strip box-drawing wrappers from Codex-style banners before matching
  const stripped = line.replace(/[│╭╰╮╯─━]/g, "").trim();

  if (!stripped) {
    // Empty after stripping box chars — a box border or blank row inside a
    // startup banner. Only filter when the original had box-drawing chars
    // (genuine blank lines are already handled by the blank-line filter).
    return hasBoxChars;
  }

  // Claude Code version header: "Claude Code v2.1.101"
  if (/^Claude Code v[\d.]+/.test(stripped)) return true;
  // Claude model/plan line: "Opus 4.6 (Claude Max)", "Sonnet 4.6 (1M context)"
  if (/^(?:Opus|Sonnet|Haiku) \d[\d.]+ /.test(stripped)) return true;
  // Codex version header: "OpenAI Codex (v0.120.0)", ">_ OpenAI Codex (v0.120.0)"
  if (/^>?_?\s*(?:OpenAI )?Codex\b.*v[\d.]+/.test(stripped)) return true;

  // Box-wrapped startup banner inner content (model/directory lines inside
  // │...│). Only match when the original line has box-drawing wrappers so
  // standalone "model:" or "directory:" in normal output survives.
  if (hasBoxChars) {
    if (/^model:\s+/i.test(stripped)) return true;
    if (/^directory:\s+/i.test(stripped)) return true;
  }

  return false;
}

function isStatusOverlayLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed === "Checking for updates") return true;
  if (/^(?:[›⏵⏺❯]+\s*)?accept edits on\b.*\/clear to save\b.*tokens?$/i.test(trimmed)) return true;
  if (/^\d+\s+background terminal running\b.*\/ps to view\b.*\/stop to close\b/i.test(trimmed)) return true;
  if (/^gpt-[^\n]+ · Context \[[^\]]+\] · .+$/.test(trimmed)) return true;
  return false;
}

const TAIL_CHUNK_SIZE = 16 * 1024;

/**
 * Read the last N raw lines from a file by reading backwards in chunks.
 * Handles UTF-8 multibyte characters at chunk boundaries by adjusting
 * the read offset to avoid splitting characters.
 */
function readTailChunked(files: TranscriptFiles, filePath: string, rawLines: number): string | null {
  const reader = files.openRead(filePath);
  try {
    const size = reader.size();
    if (size === 0) return null;
    let text = "";
    let offset = size;

    while (offset > 0) {
      const readSize = Math.min(TAIL_CHUNK_SIZE, offset);
      offset -= readSize;
      const buf = readTranscriptChunk(reader, readSize, offset);

      // Adjust for split UTF-8 multibyte: if the first byte is a continuation
      // byte (10xxxxxx = 0x80-0xBF), we've split a character. Move the offset
      // forward past the continuation bytes so the leading char bytes will be
      // included in the next (earlier) chunk read.
      // A valid UTF-8 character has at most three continuation bytes.
      // Capping this also guarantees progress through malformed chunks.
      let skipBytes = 0;
      const maxSkip = Math.min(3, buf.length);
      while (skipBytes < maxSkip) {
        const byte = buf[skipBytes];
        if (byte === undefined || (byte & 0xC0) !== 0x80) break;
        skipBytes++;
      }
      if (skipBytes > 0 && offset > 0) {
        offset += skipBytes; // push those bytes back for the next iteration
      } else {
        // No earlier bytes exist at offset zero. Decode malformed prefixes as
        // replacement characters instead of rewinding to the same position.
        skipBytes = 0;
      }

      const chunk = buf.subarray(skipBytes).toString("utf-8");
      text = chunk + text;

      const newlineCount = countNewlines(text);
      // A trailing newline terminates the last line; it does not establish
      // the start of the first requested line when this chunk starts mid-line.
      if (newlineCount >= rawLines + (text.endsWith("\n") ? 1 : 0)) break;
    }

    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const tail = lines.slice(-rawLines);
    return tail.join("\n");
  } finally {
    reader.close();
  }
}

/** An opened descriptor retains the published capture across atomic replacement.
 * Do not turn a short read into fabricated NUL padding if an external writer
 * truncates that descriptor in place. Existing callers report the I/O failure. */
function readTranscriptChunk(reader: TranscriptReader, size: number, offset: number): Buffer {
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const count = reader.read(buffer, read, size - read, offset + read);
    if (count === 0) throw new Error("Transcript changed during read");
    read += count;
  }
  return buffer;
}

function countNewlines(s: string): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) count++;
  }
  return count;
}

export class TranscriptStore {
  private readonly root: string;
  private readonly _enabled: boolean;
  private readonly staleAfterMs: number;
  readonly rotationIdentity: ProcessIdentity;
  /** The port this store reads and writes through; transcript rotation writes through the same one. */
  readonly files: TranscriptFiles;
  readonly settings: SettingsReader;
  /** Required event-loop yield port forwarded to batched transcript rotation. */
  readonly loopYield: LoopYield;
  readonly monotonicClock: MonotonicClock;
  readonly clock: Clock;
  /** Transcript rotation instance owned/shared by this store (workspaces-h0tmy, F221). */
  readonly rotator: TranscriptRotator;

  constructor(opts: TranscriptStoreOpts) {
    const optionalOpts = <T>(value: T): T | undefined => value;
    const rawOpts = optionalOpts(opts);
    this.files = requireTranscriptFiles(rawOpts?.files, "TranscriptStore");
    this.loopYield = requireLoopYield(rawOpts?.loopYield, "TranscriptStore");
    this.monotonicClock = opts.monotonicClock;
    this.clock = opts.clock;
    this.rotator = opts.rotator;
    this.root = opts.transcriptsRoot;
    this._enabled = opts.enabled ?? true;
    this.staleAfterMs = opts.staleAfterMs ?? DEFAULT_TRANSCRIPT_STALE_AFTER_MS;
    this.rotationIdentity = opts.processIdentity;
    this.settings = opts.settings ?? DEFAULT_SETTINGS;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  /** A transcript holds the seat's conversation, so a directory the store creates is private to its owner whatever
   * the umask (workspaces-o9o.36). An existing root is made private at daemon start (index.ts, securePrivateRoot). */
  private ensurePrivateDir(dir: string): void {
    this.files.makeFolder(dir, 0o700);
  }

  getTranscriptPath(rigName: string, sessionName: string): string {
    const resolved = join(this.root, rigName, `${sessionName}.log`);
    // Guard against path traversal from rig/session names containing "..".
    // Separator-agnostic: `join()` yields backslashes on Windows, so a
    // `startsWith(root + "/")` check rejected every valid path there and
    // routed all transcripts to the _unsafe fallback (issue #1).
    const rel = relative(this.root, resolved);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      const safeSessionName = sessionName.replace(/[\\/]/g, "_");
      return join(this.root, "_unsafe", `${safeSessionName}.log`);
    }
    return resolved;
  }

  getIngestHealth(rigName: string, sessionName: string): TranscriptIngestHealth {
    if (!this._enabled) {
      return { state: "unavailable", reason: "capture_disabled", lastCapturedAt: null };
    }
    try {
      const filePath = this.getTranscriptPath(rigName, sessionName);
      if (!this.files.exists(filePath)) {
        return { state: "unavailable", reason: "capture_missing", lastCapturedAt: null };
      }
      const stat = this.files.stat(filePath);
      // Liveness is decoupled from the file mtime: the unchanged-content guard in
      // transcript rotation freezes mtime on an idle seat whose pane is static,
      // even though capture is still running every tick. Prefer the in-memory
      // last-capture timestamp; fall back to mtime when no rotation record exists
      // for this session (adopted sessions, or before this process's first tick).
      const lastCaptureMs = this.rotator.getLastCaptureAt(sessionName) ?? stat.mtimeMs;
      const lastCapturedAt = new Date(lastCaptureMs).toISOString();
      if (stat.size === 0) {
        return { state: "degraded", reason: "capture_empty", lastCapturedAt };
      }
      if (this.rotationIdentity.now() - lastCaptureMs > this.staleAfterMs) {
        return { state: "degraded", reason: "capture_stale", lastCapturedAt };
      }
      return { state: "live", reason: "capture_fresh", lastCapturedAt };
    } catch {
      return { state: "degraded", reason: "capture_unreadable", lastCapturedAt: null };
    }
  }

  ensureTranscriptDir(rigName: string): boolean {
    if (!this._enabled) return false;
    try {
      const dir = join(this.root, rigName);
      // Guard against path traversal. Separator-agnostic: `join()` yields
      // backslashes on Windows, so a `startsWith(root + "/")` check can never
      // pass there (it rejected every rig dir and transcripts never started).
      const rel = relative(this.root, dir);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        return false;
      }
      this.ensurePrivateDir(dir);
      return true;
    } catch {
      return false;
    }
  }

  writeBoundaryMarker(rigName: string, sessionName: SessionName, reason: string): boolean {
    if (!this._enabled) return false;
    try {
      const filePath = this.getTranscriptPath(rigName, sessionName);
      // Ensure the rig directory exists so the marker write succeeds
      // even when called before the launcher's ensureTranscriptDir.
      // Restore orchestration writes the marker before launch; the
      // launcher creates the dir later, which used to lose markers
      // for the first restore on a fresh rig.
      this.ensurePrivateDir(dirname(filePath));
      const marker = `--- SESSION BOUNDARY: ${reason} at ${this.clock.now()} ---\n`;
      this.files.append(filePath, marker, 0o600);
      return true;
    } catch {
      return false;
    }
  }

  stripAnsi(text: string): string {
    const esc = String.fromCharCode(0x1b);
    const bel = String.fromCharCode(0x07);
    const csiCursorForward = new RegExp(`${esc}\\[(\\d*)C`, "g");
    const csiCursorAbs = new RegExp(`${esc}\\[(\\d*)G`, "g");
    const oscSequence = new RegExp(`${esc}\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\)`, "g");
    const csiSequence = new RegExp(`${esc}\\[[0-?]*[ -/]*[@-~]`, "g");
    const singleEscSequence = new RegExp(`${esc}[@-_]`, "g");
    const controlChars = new RegExp(
      `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
      "g",
    );
    return text
      // Preserve horizontal spacing from cursor-forward/absolute motions.
      .replace(csiCursorForward, (_, n: string) => " ".repeat(Math.max(1, Number(n || "1"))))
      .replace(csiCursorAbs, (_, n: string) => " ".repeat(Math.max(1, Number(n || "1"))))
      // Strip OSC/title updates like ESC ] 0;title BEL.
      .replace(oscSequence, "")
      // Strip remaining CSI and single-char escape sequences.
      .replace(csiSequence, "")
      .replace(singleEscSequence, "")
      // Shell redraws often emit char + backspace before replaying the line.
      .replace(/\r/g, "\n")
      .replace(/\u00a0/g, " ")
      .split("\n")
      .map(applyBackspaces)
      .join("\n")
      // Treat carriage-return redraws as separate transcript lines.
      .replace(controlChars, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n");
  }

  readTail(rigName: string, sessionName: string, lines: number): string | null {
    try {
      const filePath = this.getTranscriptPath(rigName, sessionName);
      if (!this.files.exists(filePath)) return null;
      const fileSize = this.files.stat(filePath).size;
      if (fileSize === 0) return "";

      // Adaptive: start with a generous oversample, expand if cleanup filters too many
      let rawMultiplier = 8;
      const MAX_MULTIPLIER = 64;

      while (rawMultiplier <= MAX_MULTIPLIER) {
        const rawTail = readTailChunked(this.files, filePath, lines * rawMultiplier);
        if (rawTail === null) return "";

        const cleanedTail = this.cleanupTailLines(rawTail);
        if (cleanedTail.length >= lines || rawMultiplier >= MAX_MULTIPLIER) {
          // workspaces-o9o.47: transcript text leaves the store redacted (redactTranscriptContent), line by line.
          const finalTail = cleanedTail.slice(-lines).map(redactTranscriptContent);
          return finalTail.length > 0 ? finalTail.join("\n") + "\n" : "";
        }

        // Not enough lines after cleanup — read more raw lines
        rawMultiplier *= 2;
      }

      return "";
    } catch {
      return null;
    }
  }

  private cleanupTailLines(rawText: string): string[] {
    const normalizedLines = this.stripAnsi(rawText)
      .split("\n")
      .map((line) => stripShellPromptPrefix(line))
      .map((line) => stripOrphanCursorFragments(line))
      .map((line) => line.trimEnd());
    const filtered = normalizedLines
      .filter((line) => line.trim() !== "")
      .filter((line) => !isBareShellPrompt(line));
    return filtered
      .filter((line) => !isStartupSplashLine(line))
      .filter((line) => !isStatusOverlayLine(line))
      .filter((line) => !isUiChromeLine(line))
      .filter((line) => !isSpinnerOnlyLine(line))
      .filter((line) => !isLikelyTuiFragment(line))
      .filter((line, index, lines) => !isPromptRedrawDuplicate(line, lines[index + 1]));
  }

  /**
   * Read the entire transcript file as a single string, redacted with the
   * shared transcript policy (`redactTranscriptContent`) and otherwise as
   * stored: no ANSI or terminal cleanup, which the caller handles for its use.
   * Returns null if the file is missing OR any I/O error occurs. Returns ""
   * for an existing-but-empty file.
   *
   * Used by GET /api/transcripts/:session/full (M2c-Daemon). Unlike
   * `readTail`, this does not apply terminal-cleanup heuristics — the
   * route's caller (e.g., the restore-packet generator) needs the
   * unfiltered content the runtime emitted. workspaces-o9o.47: every read
   * here (readTail, readFull, grep) redacts, so no route can serve
   * transcript text unredacted by forgetting to; the store has no raw read.
   */
  readFull(rigName: string, sessionName: string): string | null {
    try {
      const filePath = this.getTranscriptPath(rigName, sessionName);
      if (!this.files.exists(filePath)) return null;
      return redactTranscriptContent(this.files.readText(filePath));
    } catch {
      return null;
    }
  }

  grep(rigName: string, sessionName: string, pattern: string): string[] | null {
    try {
      const filePath = this.getTranscriptPath(rigName, sessionName);
      if (!this.files.exists(filePath)) return null;
      return this.grepSync(filePath, pattern);
    } catch {
      return null;
    }
  }

  private grepSync(filePath: string, pattern: string): string[] {
    const regex = new RegExp(pattern);
    const matches: string[] = [];
    const reader = this.files.openRead(filePath);
    const decoder = new StringDecoder("utf-8");
    try {
      const size = reader.size();
      const CHUNK_SIZE = 64 * 1024;
      let remainder = "";

      for (let offset = 0; offset < size; offset += CHUNK_SIZE) {
        const readSize = Math.min(CHUNK_SIZE, size - offset);
        const buf = readTranscriptChunk(reader, readSize, offset);
        // StringDecoder handles incomplete multibyte sequences at chunk boundaries
        const chunk = remainder + decoder.write(buf);
        const lines = chunk.split("\n");
        remainder = lines.pop() ?? "";

        for (const rawLine of lines) {
          const stripped = this.stripAnsi(rawLine);
          for (const subLine of stripped.split("\n")) {
            const cleaned = redactTranscriptContent(stripShellPromptPrefix(subLine));
            if (cleaned && regex.test(cleaned)) {
              matches.push(cleaned);
            }
          }
        }
      }

      // Flush any remaining bytes from the decoder
      const finalChunk = remainder + decoder.end();
      if (finalChunk) {
        const stripped = this.stripAnsi(finalChunk);
        for (const subLine of stripped.split("\n")) {
          const cleaned = redactTranscriptContent(stripShellPromptPrefix(subLine));
          if (cleaned && regex.test(cleaned)) {
            matches.push(cleaned);
          }
        }
      }
    } finally {
      reader.close();
    }

    return matches;
  }
}
