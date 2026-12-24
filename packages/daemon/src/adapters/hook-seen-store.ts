// Seat Messaging, stage S2: the seen store of a seat whose gate is a provider hook (census-delivery-guarantees-20261101.md, part 2).
// The relay (activity-relay.cjs) writes it before the agent sees a prompt: one file per message at
// `<home>/state/seat-gates/<seat>/seen/<sha256 of id:nonce>`, created atomically, so a repeat is refused with no daemon. This module is
// the daemon's side, and it knows no runtime: Claude's transcript and Codex's rollout are both a file the marker lands in.
//
// A hook's record and a durable prompt are two facts, and either can exist alone (M5, and a hook that crashes fails open):
//   - record, no prompt: the hook ran and the agent died before persisting. Reconcile clears it, so a resend passes.
//   - prompt, no record: the hook crashed or timed out and the prompt ran. Reconcile records it, so a resend is refused. Not for a long message's
//     short paste: its body comes from the hook, so a crashed hook let only the note run, and the row stays open (`SeatMarker.spooled`).
// Reconcile acts only on a record whose agent process is proven dead: a live agent's transcript lags its hook, always (M5).

import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import { decideUnconfirmedBody } from "../domain/seat-messaging/unconfirmed-body-policy.js";
import { mayHaveLandedUnread, type SettledConversation } from "../domain/seat-messaging/restart-settlement.js";
import {
  isSeenRecordPrunable,
  SEEN_RETENTION_MS,
  type SeenRetentionPolicy,
} from "../domain/seat-messaging/seen-retention.js";
import { searchPromptFile, searchPromptFilesInPieces, type PromptFileAnswer, type PromptFileFormat } from "./prompt-file-search.js";
import { promptMarkers as markersOfPrompt, seatMarkerKey, type SeatMarker } from "./seat-gate-marker.js";
import type { NativeSeatGate } from "../domain/claude-native-inbox.js";
import type { Clock } from "../domain/time-values.js";

export { SEEN_RETENTION_MS, type SeenRetentionPolicy };

export const SEEN_RECORD_NAME: RegExp = /^[a-f0-9]{64}$/;

export interface SeenRecord {
  id: string;
  nonce: string;
  recordedAt: string;
  /** `hook`: the gate recorded it. `transcript`: the hook never did, and reconcile found the prompt. */
  via: "hook" | "transcript";
  agentPid: number | null;
  transcriptPath: string | null;
  /** The prompt was found persisted, so no later reconcile has to look for it. */
  durable: boolean;
  /** A long message's record only (OF-229): the sha256 (hex) of the text the relay put on its stdout. The record is written before the relay has exited, and an agent
   *  takes a hook's output only from a hook that exited, so the record alone does not say the agent has the text. Absent from a record of an older relay. */
  bodySha256?: string;
  /** The conversation the record was left unsettled in, by a restart that could not learn its file (another process held the agent's state file). The agent that
   *  made the record is gone and whether the prompt landed is unknown, so the gate looks again before it says seen (hook-seat-gate.ts). */
  unsettledIn?: string;
}

export function seatGateRoot(openrigHome: string): string {
  return nodePath.join(openrigHome, "state", "seat-gates");
}

/** A seat name as one safe folder name: the same rule as the relay's. */
export function seatGateFolder(seat: string): string {
  return encodeURIComponent(seat).replace(/\./g, "%2E");
}

function isSeenRecord(value: unknown): value is SeenRecord {
  const r = value as Partial<SeenRecord> | null;
  return typeof r === "object" && r !== null && typeof r.id === "string" && typeof r.nonce === "string" && typeof r.recordedAt === "string";
}

export type SeenRead = { kind: "seen"; record: SeenRecord } | { kind: "not_seen" } | { kind: "unavailable"; cause: string };
export type DeclaredTranscriptRead =
  | { readonly kind: "declared"; readonly transcriptPath: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

export class HookSeenStore {
  private readonly root: string;
  private readonly clock: Clock;
  constructor(root: string, clock: Clock) {
    this.root = root;
    this.clock = clock;
  }

  private seatDir(seat: string): string { return nodePath.join(this.root, seatGateFolder(seat)); }
  private seenDir(seat: string): string { return nodePath.join(this.seatDir(seat), "seen"); }
  private spoolDir(seat: string): string { return nodePath.join(this.seatDir(seat), "spool"); }
  private recordPath(seat: string, marker: SeatMarker): string {
    return nodePath.join(this.seenDir(seat), createHash("sha256").update(seatMarkerKey(marker)).digest("hex"));
  }

  /** The gate version the seat's relay declared at SessionStart, or null: a seat on an older relay has no gate. */
  declaredVersion(seat: string): number | null {
    try {
      const value = JSON.parse(fs.readFileSync(nodePath.join(this.seatDir(seat), "gate.json"), "utf8")) as { version?: unknown };
      return typeof value.version === "number" ? value.version : null;
    } catch { return null; }
  }

  /** Distinguishes a missing `gate.json` (ENOENT or no `transcriptPath`) from a corrupt or unreadable one, matching `transcriptMarkers()`. */
  readDeclaredTranscript(seat: string): DeclaredTranscriptRead {
    let raw: string;
    try {
      raw = fs.readFileSync(nodePath.join(this.seatDir(seat), "gate.json"), "utf8");
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kind: "unreadable" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "unreadable" };
    const { transcriptPath } = parsed as { transcriptPath?: unknown };
    if (transcriptPath === undefined || transcriptPath === null) return { kind: "absent" };
    if (typeof transcriptPath !== "string") return { kind: "unreadable" };
    return transcriptPath.length > 0 ? { kind: "declared", transcriptPath } : { kind: "absent" };
  }

  /** Where the relay said this seat's prompts land: the daemon's way to a Codex rollout whose thread it never learned. */
  declaredTranscript(seat: string): string | null {
    const read = this.readDeclaredTranscript(seat);
    return read.kind === "declared" ? read.transcriptPath : null;
  }

  /** Holds a long message's text for the seat's gate hook, under its (id, nonce). Whole and on disk before this returns, so it is there before a
   *  byte of the paste. A seat has one message in flight, so anything older goes: the spool never grows. */
  spool(seat: string, marker: SeatMarker, text: string): void {
    const dir = this.spoolDir(seat);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = createHash("sha256").update(seatMarkerKey(marker)).digest("hex");
    const tmp = nodePath.join(dir, `.${name}.${String(process.pid)}.tmp`);
    const fd = fs.openSync(tmp, "w", 0o600);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, nodePath.join(dir, name));
    for (const other of fs.readdirSync(dir)) if (other !== name) fs.rmSync(nodePath.join(dir, other), { force: true });
  }

  /** The message left the seat: its text does not stay on disk, and nor does the count of its resends. */
  discardSpool(seat: string): void {
    fs.rmSync(this.spoolDir(seat), { recursive: true, force: true });
    fs.rmSync(this.resentDir(seat), { recursive: true, force: true });
  }

  private resentDir(seat: string): string { return nodePath.join(this.seatDir(seat), "resent"); }
  private gaveUpDir(seat: string): string { return nodePath.join(this.seatDir(seat), "gave-up"); }
  private markerName(marker: SeatMarker): string { return createHash("sha256").update(seatMarkerKey(marker)).digest("hex"); }

  /** OF-243: how many times the gate cleared this part's record because its text was not on the agent's file. 0 when never, or when it cannot be read. */
  resentOf(seat: string, marker: SeatMarker): number {
    try {
      const value = JSON.parse(fs.readFileSync(nodePath.join(this.resentDir(seat), this.markerName(marker)), "utf8")) as { count?: unknown };
      return typeof value.count === "number" && Number.isInteger(value.count) && value.count > 0 ? value.count : 0;
    } catch { return 0; }
  }

  /** One more clear, counted before the record goes: a count lost with a crash would only allow one resend more. Returns the new count. */
  noteResent(seat: string, marker: SeatMarker): number {
    const count = this.resentOf(seat, marker) + 1;
    fs.mkdirSync(this.resentDir(seat), { recursive: true, mode: 0o700 });
    fs.writeFileSync(nodePath.join(this.resentDir(seat), this.markerName(marker)), JSON.stringify({ id: marker.id, count }), { mode: 0o600 });
    return count;
  }

  /** The gate stopped resending this part: its text could not be found on the agent's file after every resend allowed (hook-seat-gate.ts). Kept for health,
   *  apart from the resend count, which goes with the message. */
  giveUp(seat: string, marker: SeatMarker): void {
    const file = nodePath.join(this.gaveUpDir(seat), this.markerName(marker));
    if (fs.existsSync(file)) return;
    fs.mkdirSync(this.gaveUpDir(seat), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ id: marker.id, at: this.clock.now() }), { mode: 0o600 });
  }

  /** The parts the gate gave up on in the last `sinceMs`, by seat. Older ones are deleted as they are found. */
  gaveUp(sinceMs: number): { seat: string; id: string; at: string }[] {
    const found: { seat: string; id: string; at: string }[] = [];
    let folders: string[];
    try { folders = fs.readdirSync(this.root); } catch { return found; }
    for (const folder of folders) {
      const dir = nodePath.join(this.root, folder, "gave-up");
      let names: string[];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        try {
          const entry = JSON.parse(fs.readFileSync(nodePath.join(dir, name), "utf8")) as { id?: unknown; at?: unknown };
          if (typeof entry.id !== "string" || typeof entry.at !== "string") continue;
          if (Date.parse(this.clock.now()) - Date.parse(entry.at) > sinceMs) { fs.rmSync(nodePath.join(dir, name), { force: true }); continue; }
          found.push({ seat: decodeURIComponent(folder), id: entry.id, at: entry.at });
        } catch { /* unreadable: not a finding */ }
      }
    }
    return found;
  }

  /** The record of this exact (id, nonce). The file's contents are compared too: a name only says what was asked for. */
  read(seat: string, marker: SeatMarker): SeenRead {
    let text: string;
    try {
      text = fs.readFileSync(this.recordPath(seat, marker), "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? { kind: "not_seen" } : { kind: "unavailable", cause: code ?? "unreadable" };
    }
    try {
      const record = JSON.parse(text) as unknown;
      if (isSeenRecord(record)) return record.id === marker.id && record.nonce === marker.nonce ? { kind: "seen", record } : { kind: "not_seen" };
    } catch { /* below */ }
    return { kind: "unavailable", cause: "malformed_record" };
  }

  list(seat: string): SeenRecord[] {
    let names: string[];
    try { names = fs.readdirSync(this.seenDir(seat)); } catch { return []; }
    return names.filter((name) => SEEN_RECORD_NAME.test(name)).flatMap((name) => {
      try {
        const record = JSON.parse(fs.readFileSync(nodePath.join(this.seenDir(seat), name), "utf8")) as unknown;
        return isSeenRecord(record) ? [record] : [];
      } catch { return []; }
    });
  }

  private replace(seat: string, record: SeenRecord): void {
    const path = this.recordPath(seat, record);
    const tmp = `${path}.${String(process.pid)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, path);
  }

  /** The prompt was found persisted: a repeat is refused from now on, whatever the hook did. */
  markReceived(seat: string, marker: SeatMarker): void {
    const prior = this.read(seat, marker);
    fs.mkdirSync(this.seenDir(seat), { recursive: true, mode: 0o700 });
    this.replace(seat, prior.kind === "seen" ? { ...prior.record, durable: true }
      : { id: marker.id, nonce: marker.nonce, recordedAt: this.clock.now(), via: "transcript", agentPid: null, transcriptPath: null, durable: true });
  }

  /** Whether the prompt landed is unknown until the file of this conversation is known. */
  leaveUnsettled(seat: string, marker: SeatMarker, conversation: string): void {
    const read = this.read(seat, marker);
    if (read.kind === "seen" && !read.record.durable) this.replace(seat, { ...read.record, unsettledIn: conversation });
  }

  /** The agent never took it: a resend may pass. */
  clear(seat: string, marker: SeatMarker): void {
    fs.rmSync(this.recordPath(seat, marker), { force: true });
  }

  /** Prunes durable seen/ records that satisfy the fail-closed retention policy (`domain/seat-messaging/seen-retention.ts`). */
  prune(seat: string, input: {
    activeTranscripts: ReadonlySet<string>;
    presentKeys: ReadonlySet<string>;
    isMessageOpen: (messageId: string) => boolean;
    retentionMs?: number | undefined;
    records?: readonly SeenRecord[];
  }): SeatMarker[] {
    const records = input.records ?? this.list(seat);
    const nowMs = Date.parse(this.clock.now());
    const pruned: SeatMarker[] = [];
    for (const record of records) {
      if (!isSeenRecordPrunable(record, {
        nowMs,
        retentionMs: input.retentionMs,
        activeTranscripts: input.activeTranscripts,
        presentKeys: input.presentKeys,
        isMessageOpen: input.isMessageOpen,
      })) continue;
      const marker: SeatMarker = { id: record.id, nonce: record.nonce };
      this.clear(seat, marker);
      pruned.push(marker);
    }
    return pruned;
  }
}

/** Claude stamps a message from another session `origin.kind: "peer"` and adds one paragraph of its own after the prompt's text, past the
 *  wrapper when there is one (362 of 362 real records, Mac and Sparky, Claude 2.1.310 to 2.1.316; the hook's `prompt` has no such paragraph).
 *  So a peer record is read again without its last paragraph, whatever that paragraph says. A person's prompt has no such leeway: text after
 *  a marker means the marker was quoted. */
function promptMarkers(text: string, peer: boolean): SeatMarker[] {
  const markers = markersOfPrompt(text);
  if (markers.length > 0 || !peer) return markers;
  const cut = text.lastIndexOf("\n\n");
  return cut < 0 ? [] : markersOfPrompt(text.slice(0, cut));
}

/** The markers of the prompts Claude took. Only two records mean that (key census of real transcripts, Claude 2.1.310 to 2.1.316): a `user`
 *  record, and an `attachment` of type `queued_command`, which is how a message taken mid-turn lands. `queue-operation`, `api-request-blob`
 *  and the rest hold the same text and prove nothing: an enqueue line is written when a message is queued, before the hook, while it is
 *  only in Claude's memory. A tool result quoting a marker is not a prompt either. */
function claudeRecordMarkers(line: string): SeatMarker[] {
  let record: { type?: unknown; isSidechain?: unknown; origin?: { kind?: unknown } | null; message?: { role?: unknown; content?: unknown }; attachment?: { type?: unknown; prompt?: unknown } };
  try { record = JSON.parse(line) as typeof record; } catch { return []; }
  if (record.isSidechain === true) return [];
  if (record.type === "attachment") return record.attachment?.type === "queued_command" && typeof record.attachment.prompt === "string" ? markersOfPrompt(record.attachment.prompt) : [];
  if (record.type !== "user" || record.message?.role !== "user") return [];
  const { content } = record.message;
  const peer = record.origin?.kind === "peer";
  if (typeof content === "string") return promptMarkers(content, peer);
  if (!Array.isArray(content)) return [];
  return (content as ({ type?: unknown; text?: unknown } | null)[]).flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? promptMarkers(part.text, peer) : []));
}

const CLAUDE_PROMPTS: PromptFileFormat<Map<string, SeatMarker>> = {
  encoding: "latin1",
  needle: "[openrig-msg ",
  takesUnfinishedLine: false,
  nothing: () => new Map<string, SeatMarker>(),
  collect: (line, found) => { for (const marker of claudeRecordMarkers(line)) found.set(seatMarkerKey(marker), marker); },
};

/** The marker of every prompt in a Claude transcript, whole lines only: a torn last line is a prompt not yet durable. An empty set
 *  when the file does not exist (the agent writes it with the first prompt, M5), null when it cannot be read, which proves nothing. */
export function transcriptMarkers(path: string, pieceBytes?: number): Map<string, SeatMarker> | null {
  return searchPromptFile(path, CLAUDE_PROMPTS, pieceBytes);
}

/** Is this exact marker in a prompt the agent took? Null when the file could not be read. A long message counts only by its text (`SeatMarker.spooled`). */
export function holdsPrompt(found: ReadonlyMap<string, SeatMarker> | null, needle: string): boolean | null {
  if (found === null) return null;
  const key = /^\[openrig-msg (.+)\]$/.exec(needle)?.[1];
  const marker = key === undefined ? undefined : found.get(key);
  return marker !== undefined && marker.spooled !== true;
}

export function transcriptHasPrompt(path: string, needle: string): boolean | null {
  return holdsPrompt(transcriptMarkers(path), needle);
}

/** The same answer for a caller that can wait: the daemon answers others while a long transcript is read. */
export async function transcriptHasPromptInPieces(path: string, needle: string): Promise<PromptFileAnswer> {
  const found = await searchPromptFilesInPieces([path], CLAUDE_PROMPTS);
  return found === "changing" ? found : holdsPrompt(found[0] ?? null, needle);
}

export interface SeenReconcile { received: SeatMarker[]; cleared: SeatMarker[]; unsettled: SeatMarker[]; pruned?: SeatMarker[] }

/** Settles a seat's store against the files its prompts land in. `transcripts` are the files every prompt of this seat may be in; a
 *  non-durable record's own file is searched too, whereas historical transcripts referenced only by already-durable records are skipped
 *  (workspaces-vgjv.1). Safe to run repeatedly. A record stays when its process may be alive, when no process is named, or when a file
 *  could not be read: clearing on doubt could double a message. */
export function reconcileSeen(input: {
  store: HookSeenStore; seat: string; transcripts: readonly (string | null | undefined)[];
  processAlive: (pid: number) => boolean; markers?: (path: string) => Map<string, SeatMarker> | null;
  /** The caller has proved the seat's agent gone, as a seat restart has. A runtime whose hook names no pid (Codex) relies on this. */
  agentGone?: boolean;
  /** The sha256 of every text the agent was given as context, in a file: null when it cannot be read. Given, a record that names its text (`bodySha256`) and whose
   *  file holds the note but not the text is cleared, not settled: the relay was killed after its record, and the agent never had the text. */
  bodies?: (path: string) => Set<string> | null;
  /** The seat's conversation, and whether its file is among `transcripts`. While it is not, a record that names no file of its own may be in it: such a record is left
   *  unsettled in it, whatever the other files say, and nothing is pruned. A record left unsettled in another conversation is not judged by this one. */
  conversation?: SettledConversation | undefined;
  /** Optional fail-closed retention policy; when omitted, 0 durable records are pruned. */
  retention?: SeenRetentionPolicy;
}): SeenReconcile {
  const read = input.markers ?? transcriptMarkers;
  const records = input.store.list(input.seat);
  const paths: Set<string> = new Set();
  for (const path of input.transcripts) if (path) paths.add(path);
  for (const record of records) if (!record.durable && record.transcriptPath) paths.add(record.transcriptPath);
  const present: Map<string, SeatMarker> = new Map();
  let complete = true;
  const bodies: Set<string> = new Set();
  let bodiesKnown = input.bodies !== undefined;
  for (const path of paths) {
    const found = read(path);
    if (found === null) { complete = false; bodiesKnown = false; continue; }
    for (const [key, marker] of found) present.set(key, marker);
    const given = input.bodies?.(path);
    if (given === null) bodiesKnown = false;
    else for (const sha of given ?? []) bodies.add(sha);
  }
  const held = new Map(records.map((record) => [seatMarkerKey(record), record]));
  const result: SeenReconcile = { received: [], cleared: [], unsettled: [] };
  for (const [key, marker] of present) {
    const record = held.get(key);
    if (record?.durable) continue;
    if (!record && marker.spooled) continue;  // the hook never ran, so its body never reached the agent
    if (record?.bodySha256 !== undefined && marker.spooled && input.bodies !== undefined) {
      // The record and the note are here; is the text? Unknown (a file unreadable) settles nothing. Known and missing: the relay was killed after its record.
      if (!bodiesKnown || !bodies.has(record.bodySha256)) {
        const decision = decideUnconfirmedBody({
          evidence: bodiesKnown ? "missing" : "unreadable",
          delivery: { kind: "ended" },
          resends: input.store.resentOf(input.seat, record),
        });
        if (decision === "wait") result.unsettled.push({ id: record.id, nonce: record.nonce });
        if (decision === "give_up") input.store.giveUp(input.seat, record);
        if (decision === "resend") {
          input.store.noteResent(input.seat, record);
          input.store.clear(input.seat, record);
          result.cleared.push({ id: record.id, nonce: record.nonce });
        }
        continue;
      }
    }
    input.store.markReceived(input.seat, marker);
    if (!record) result.received.push(marker);
  }
  for (const record of records) {
    const marker = { id: record.id, nonce: record.nonce };
    if (record.durable || present.has(seatMarkerKey(marker))) continue;
    if (input.agentGone !== true && (record.agentPid === null || input.processAlive(record.agentPid))) continue;
    const unread = mayHaveLandedUnread({ namesItsFile: Boolean(record.transcriptPath), unsettledIn: record.unsettledIn }, input.conversation);
    if (unread && record.unsettledIn === undefined && input.conversation) input.store.leaveUnsettled(input.seat, marker, input.conversation.id);
    if (unread || !complete || paths.size === 0) { result.unsettled.push(marker); continue; }
    input.store.clear(input.seat, marker);
    result.cleared.push(marker);
  }
  if (input.retention !== undefined) {
    const declared = input.store.readDeclaredTranscript(input.seat);
    if (!complete || input.conversation?.fileKnown === false || declared.kind === "unreadable") {
      result.pruned = [];
    } else {
      const activeTranscripts: Set<string> = new Set();
      for (const path of input.transcripts) if (path) activeTranscripts.add(path);
      if (declared.kind === "declared") activeTranscripts.add(declared.transcriptPath);
      result.pruned = input.store.prune(input.seat, {
        activeTranscripts,
        presentKeys: new Set(present.keys()),
        isMessageOpen: input.retention.isMessageOpen,
        retentionMs: input.retention.retentionMs,
        records,
      });
    }
  }
  return result;
}

/** The native seat gate this store builds: the port, with reconcile also reporting what stayed unsettled and what was pruned. */
export interface HookSeenSeatGate extends NativeSeatGate {
  reconcile(sessionName: string, transcripts: (string | null)[]): SeenReconcile;
}

/** The inbox's view of a seat's gate. `processAlive` answers for a pid; a recycled pid only delays a clear, which is the safe way round. */
export function nativeSeatGate(store: HookSeenStore, processAlive: (pid: number) => boolean, retention?: SeenRetentionPolicy): HookSeenSeatGate {
  return {
    reconcile: (seat: string, transcripts: (string | null)[]): SeenReconcile =>
      reconcileSeen({ store, seat, transcripts, processAlive, ...(retention ? { retention } : {}) }),
    seenBy: (seat: string, marker: SeatMarker) => {
      const read = store.read(seat, marker);
      return read.kind === "seen" ? { agentPid: read.record.agentPid, durable: read.record.durable } : null;
    },
    markReceived: (seat: string, marker: SeatMarker): void => { store.markReceived(seat, marker); },
  };
}
