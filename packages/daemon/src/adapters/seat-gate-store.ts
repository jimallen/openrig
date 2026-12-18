import type { Clock } from "../domain/time-values.js";
// Seat Messaging, stage S2: file-backed persistence adapter (`seat-gate.log`) for the Pi and OMP seat-gate state machine.
// The states and legal transitions live in `domain/seat-messaging/seat-gate-state.ts`; this module handles JSONL encoding,
// fsync'd append-only file I/O, torn-tail truncation on open, session file reading, and SHA-256 hashing.
//
// A failed append may leave torn bytes at the end of the file, so the store refuses every later append until it is reopened,
// which cuts a torn tail. The log is never compacted: a repeat is refused for as long as the seat's state lives.
//
// Only node builtins and pure domain modules: the pane-hosted runner loads this.

import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import type { SeatMarker } from "./seat-gate-marker.js";
import {
  parseGateSessionTarget,
  parseSessionFileOffset,
  ZERO_SESSION_FILE_OFFSET,
  type SessionFileOffset,
} from "../domain/seat-messaging/seat-gate-custody.js";
import {
  emptySeatGateState,
  gateMarkerSeenAt,
  isGateEntryComplete,
  isGateMarkerInFlight,
  isSeatMarker,
  replayGateEntries,
  retiredGateMarkerSeenAt,
  SeatGate,
  type GateIntent,
  type GateJournalRecord,
  type GateLogEntry,
} from "../domain/seat-messaging/seat-gate-state.js";

export type { GateIntent };

export function seatGateLogPath(seatRoot: string): string {
  return nodePath.join(seatRoot, "seat-gate.log");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasErrorCode(err: unknown, code: string): boolean {
  return isPlainRecord(err) && err["code"] === code;
}

export function gateTextSha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function parseMarkers(raw: unknown): SeatMarker[] | null {
  if (!Array.isArray(raw)) return null;
  const markers: SeatMarker[] = [];
  for (const item of raw) {
    if (!isSeatMarker(item)) return null;
    markers.push({ id: item.id, nonce: item.nonce });
  }
  return markers;
}

function parseRecord(line: string): GateLogEntry | null {
  try {
    const value: unknown = JSON.parse(line);
    if (!isPlainRecord(value)) return null;
    const markers = parseMarkers(value["markers"]);
    if (markers === null) return null;
    const op = value["op"];
    if (op === "intent") {
      return {
        op: "intent",
        at: value["at"],
        markers,
        textSha: typeof value["textSha"] === "string" ? value["textSha"] : "",
        sessionTarget: parseGateSessionTarget(value["sessionFile"], value["sessionOffset"]),
      };
    }
    if (op === "seen" || op === "cleared") {
      return { op, markers, via: value["via"], at: value["at"] };
    }
    return null;
  } catch { return null; }
}

function parseEntries(text: string): GateLogEntry[] {
  const entries: GateLogEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    const entry = parseRecord(line);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/** When a log's text says this (id, nonce) reached the agent, or null. The daemon's reading of the store; nothing here writes. */
export function gateLogRecord(text: string, marker: SeatMarker): { at: string } | null {
  return gateMarkerSeenAt(replayGateEntries(parseEntries(text)), marker);
}

/** A retired target needs the final state, including a later clear, not just an earlier seen time. */
export function retiredGateLogRecord(text: string, marker: SeatMarker): { at: string } | null {
  return retiredGateMarkerSeenAt(replayGateEntries(parseEntries(text)), marker);
}

/** A torn or malformed log cannot prove absence for a retired target. */
export function retiredGateLogComplete(text: string): boolean {
  return text.split("\n").every((line) => {
    if (line.length === 0) return true;
    const entry = parseRecord(line);
    return entry !== null && isGateEntryComplete(entry);
  });
}

/** Whether a log's text says this (id, nonce) is in flight: the runner wrote its intent and no later line settled it, so Pi holds it, or the
 *  runner died with it open and a restart will settle it. A repeat sent now is dropped by the gate, and printed in the pane on its way (OF-214),
 *  so the daemon's pump asks before it pastes one. The daemon's reading of the store; nothing here writes. */
export function gateLogInFlight(text: string, marker: SeatMarker): boolean {
  return isGateMarkerInFlight(replayGateEntries(parseEntries(text)), marker);
}

/** The sha of every user message in a Pi session file past `offset`, oldest first: [] when the file does not exist (Pi writes it with
 *  the first message), null when it cannot be read or `offset` is malformed (the answer is then unknown, not "absent"). Only whole lines count. */
export function sessionUserTextShas(sessionFile: string, offset: number): string[] | null {
  const validOffset = parseSessionFileOffset(offset);
  if (validOffset === null) return null;
  let bytes: Buffer;
  try {
    const whole = fs.readFileSync(sessionFile);
    bytes = whole.subarray(Math.min(validOffset, whole.length));
  } catch (err) {
    return hasErrorCode(err, "ENOENT") ? [] : null;
  }
  const text = bytes.toString("utf8");
  const shas: string[] = [];
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    if (line.length === 0) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (!isPlainRecord(entry) || entry["type"] !== "message") continue;
      const message = entry["message"];
      if (!isPlainRecord(message) || message["role"] !== "user") continue;
      const body = userMessageText(message);
      if (body !== null) shas.push(gateTextSha(body));
    } catch { /* not an entry: a line the offset cut, or noise */ }
  }
  return shas;
}

/** The text of a Pi user message, whose content is a string or a list of blocks (docs/message-types.md); null when it holds none. */
export function userMessageText(message: { content?: unknown } | undefined): string | null {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (isPlainRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
      parts.push(part["text"]);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

export class SeatGateStore {
  private readonly path: string;
  private readonly gate: SeatGate;
  private poisoned = false;

  private constructor(path: string, clock: Clock, initialEntries?: readonly GateLogEntry[]) {
    this.path = path;
    const journal = {
      append: (record: GateJournalRecord): void => { this.append(record); },
    };
    this.gate = initialEntries
      ? SeatGate.fromEntries(journal, initialEntries, clock)
      : new SeatGate(journal, emptySeatGateState(), clock);
  }

  /** Load the log, cutting a torn last line so the next append starts clean. A log that cannot be read leaves a store that refuses
   *  every marked block: dropping out of the gate would hand the agent its markers and its repeats. */
  static open(path: string, clock: Clock): SeatGateStore {
    try {
      fs.mkdirSync(nodePath.dirname(path), { recursive: true });
      fs.closeSync(fs.openSync(path, "a", 0o600));  // the file exists from here, so a reader can tell "nothing yet" from "cannot read"
      const text = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
      const whole = Buffer.byteLength(text.slice(0, text.lastIndexOf("\n") + 1));
      if (whole !== Buffer.byteLength(text)) fs.truncateSync(path, whole);
      const entries = parseEntries(text.slice(0, text.lastIndexOf("\n") + 1));
      return new SeatGateStore(path, clock, entries);
    } catch {
      const store = new SeatGateStore(path, clock);
      store.poisoned = true;
      return store;
    }
  }

  /** The intents no record has settled yet, oldest first. */
  get open(): readonly GateIntent[] { return this.gate.open; }

  private append(record: GateJournalRecord): void {
    if (this.poisoned) throw new Error("seat gate: an earlier append failed; restart the runner to repair the log");
    try {
      const fd = fs.openSync(this.path, "a", 0o600);
      try {
        fs.writeSync(fd, `${JSON.stringify(record)}\n`);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } catch (err) {
      this.poisoned = true;
      throw err;
    }
  }

  /** The gate: durable intent for the markers not met before, or null when there are none, so the block is a repeat. A block with one
   *  new marker in a wake group passes, as a native wake does. Throws when the intent could not be made durable: nothing may be sent. */
  admit(markers: readonly SeatMarker[], text: string, sessionFile: string | null): GateIntent | null {
    if (!this.gate.hasUnseen(markers)) return null;
    let sessionOffset: SessionFileOffset = ZERO_SESSION_FILE_OFFSET;
    if (sessionFile !== null) {
      let measuredSize: number | null = null;
      try { measuredSize = fs.statSync(sessionFile).size; } catch { /* not written yet */ }
      if (measuredSize !== null) {
        const parsed = parseSessionFileOffset(measuredSize);
        if (parsed === null) throw new Error(`seat gate: invalid session file offset ${String(measuredSize)}`);
        sessionOffset = parsed;
      }
    }
    return this.gate.admit(markers, gateTextSha(text), sessionFile, sessionOffset);
  }

  /** The agent has it. The in-memory state moves even when the append fails: the restart's reconcile recovers the record from the
   *  session file, and until then this runner keeps refusing the repeat. */
  seen(intent: GateIntent, via: string): void {
    this.gate.seen(intent, via);
  }

  /** The oldest open intent with this text has reached the agent. */
  seenByText(text: string, via: string): void {
    this.gate.seenByTextSha(gateTextSha(text), via);
  }

  /** It did not reach the agent: a resend may pass. */
  clear(intent: GateIntent, via: string): void {
    this.gate.clear(intent, via);
  }

  /** Settle what a killed runner left open, against the session file each intent named: found past its offset, the agent has it; not
   *  found, a resend may pass. Identical texts are matched oldest first, one session line each. An unreadable file or malformed
   *  persisted offset settles nothing: the id stays in flight, neither read nor cleared. Returns how many stayed. */
  reconcile(read: (sessionFile: string, offset: number) => string[] | null = sessionUserTextShas): number {
    return this.gate.reconcile((sessionFile, offset) => read(sessionFile, offset));
  }
}
