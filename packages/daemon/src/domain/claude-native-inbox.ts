import type { SessionNameLookup } from "./session-name-lookup.js";
// Native comms step 3 (design-native-comms-20261030 §8 and §8.1): deliver daemon and agent-to-agent messages into a
// Claude Code seat through the seat's own cross-session inbox socket, with tmux paste kept as the host and the fallback.
//
// What is measured (scratch sessions, claude 2.1.311/2.1.314, Linux and macOS; §8):
//  - the inbox takes `{"type":"user","message":{"role":"user","content":<text>}}` lines; it replies with nothing;
//  - a bypass-permissions seat HOLDS such a message behind a picker unless its launch-flag settings say
//    `"crossSessionInbound":"accept"` (a local settings file is ignored);
//  - the token restricts nothing (a wrong one is accepted) and the auth line is optional: the boundary is the uid, as
//    with tmux. No token is stored or sent here;
//  - a queued message is taken at the seat's next boundary (idle: at once; mid-tool: after the tool; at a permission
//    prompt: after the answer) and its text arrives as the UserPromptSubmit `prompt`;
//  - a UserPromptSubmit hook that answers `decision: block` suppresses a socket-injected copy cleanly.
//
// Delivery is confirmed ONLY by the receiver's UserPromptSubmit hook echoing the row's marker (`ack`), or, when that
// ack was lost, by the marker found in the seat's transcript file. A row falls back to tmux only after a proven
// non-take (a later boundary, no ack, no marker in the transcript). See `sweep`.
import { randomBytes } from "node:crypto";
import { targetNode } from "./seat-messaging/target-node.js";
import type { SeatDirectory } from "./seat-messaging/pump-ports.js";
import { storedInstantOf } from "./time-values.js";
import type Database from "better-sqlite3";
import { WAKE_INTENT_PREFIX, type OutboxEntry, type OutboxCustody, type DeliveryCustody } from "./outbox-handler.js";
import { nameEnvelope } from "./native-name-envelope.js";
import type { NodeId } from "./node-id.js";
import { trailingMarkers } from "./seat-gate-marker.js";
import type { SessionName } from "./session-name.js";
import type { RigEventLog } from "./rig-event-log.js";

/** The marker line appended to a native message. `<id>` is the outbox row, `<nonce>` a per-row secret the sender never sees. */
export const NATIVE_MARKER_RE = /\[openrig-msg ([A-Za-z0-9._:-]+):([a-f0-9]{16,64})\]/g;
export function nativeMarker(outboxId: string, nonce: string): string {
  return `[openrig-msg ${outboxId}:${nonce}]`;
}
/** Every marker a prompt carries, in order: its trailing lines only. A marker quoted in its text confirms nothing. */
export function parseNativeMarkers(prompt: string): Array<{ id: string; nonce: string }> {
  return trailingMarkers(prompt);
}

/** The literal the inject-format probe looks for in a claude binary: the user-message line its own help prints. */
export const INJECT_FORMAT_LITERAL = '{"type":"user","message":{"role":"user","content":';
/** The setting a seat's running claude must carry in its argv for native delivery (launch-flag scope, §8 P3/P10). */
export const ACCEPT_SETTING_ARGV_FRAGMENT = '"crossSessionInbound":"accept"';

export interface NativeEndpointRow {
  node_id: NodeId;
  session_name: SessionName | null;
  generation: string | null;
  socket_path: string | null;
  transcript_path: string | null;
  claude_pid: number | null;
  exec_path: string | null;
  claude_version: string | null;
  probe_result: string | null;
  /** ncomms-3d: 1 when the binary parses the sender-name envelope (the launch probe found its parser literal). */
  name_envelope?: number | null;
  registered_at: string;
}

export interface ProcessRow { pid: number; ppid: number; args: string }

/** S2: the seat's own gate, the seen store its relay writes before the agent sees a prompt (adapters/hook-seen-store.ts). Absent: the
 *  daemon runs as it did before S2, on the ack alone. */
export interface NativeSeatGate {
  /** Settles the seat's store against its transcripts: a record with no prompt is cleared, a prompt with no record is recorded. */
  reconcile(sessionName: string, transcripts: Array<string | null>): { received: Array<{ id: string; nonce: string }>; cleared: Array<{ id: string; nonce: string }> };
  /** The seat's record of this exact (id, nonce), or null. */
  seenBy(sessionName: string, marker: { id: string; nonce: string }): { agentPid: number | null; durable: boolean } | null;
  markReceived(sessionName: string, marker: { id: string; nonce: string }): void;
}

/** OS and tmux access, injected so tests never reach a live seat, socket or process. */
export interface NativeInboxDeps {
  db: Database.Database;
  /** The running-seat lookup reads on the inbox transaction connection. */
  sessionNames: SessionNameLookup;
  seatDirectory: SeatDirectory;
  /** The rig event log the inbox asks about recorded hook activity; it must write through `db` (checked at construction). */
  eventLog: RigEventLog;
  outbox: OutboxCustody;
  gate?: NativeSeatGate;
  /** Seat Messaging: reconcile cleared this record, so the message did not arrive and only the pump can resend it. */
  onGateCleared?: (sessionName: string, marker: { id: string; nonce: string }) => void;
  /** `transport.native_claude`; read at each decision, so the setting takes effect without a restart. */
  enabled: () => boolean;
  /** The pid of the seat's pane process (its shell or claude), or null. */
  panePid: (sessionName: string) => Promise<number | null>;
  listProcesses: () => Promise<ProcessRow[]>;
  socketExists: (path: string) => boolean;
  /** Writes the lines to the socket. `none`: no byte left; `all`: every byte flushed; `partial`: unknown. */
  write: (socketPath: string, lines: unknown[]) => Promise<"none" | "all" | "partial">;
  /** Whether the file contains `needle` (a plain substring search; false when unreadable). */
  fileIncludes: (path: string, needle: string) => boolean;
  /** Probe a claude binary: version and whether its inject-format literal is present, plus whether the file changed
   *  after the process started (then the running version is unknown). ncomms-3d: `nameEnvelope`, whether its
   *  sender-name envelope parser is present (absent: plain content). */
  probeBinary: (execPath: string, pid: number) => Promise<{ version: string | null; literal: boolean; replacedSinceStart: boolean; nameEnvelope?: boolean }>;
  /** ncomms-3c: the executable a running claude was started from, found from its pid (null when it cannot be found, or
   *  the file was replaced since: then the running version is unknown). A hook's environment carries CLAUDE_PID but
   *  not CLAUDE_CODE_EXECPATH (measured on claude 2.1.314, Linux and macOS), so the relay cannot report the binary. */
  resolveExecPath?: (pid: number) => Promise<string | null>;
  /** OF-191: when the process with this pid started (null when unknown). Lets a re-registration of the same process keep
   *  its earlier pass when the binary file can no longer be read; absent, nothing is kept. */
  processStartedAt?: (pid: number) => Promise<Date | null>;
  /** OF-212: a `claude` binary found by name (the daemon's PATH, symlinks resolved), for a process whose own path the OS cannot
   *  name (macOS lsof shows a bare `/claude` once the file was replaced). A candidate only: it passes the probe solely when
   *  `runningVersion` proves the process runs that file's version. */
  fallbackExecPath?: () => string | null;
  /** OF-212: the version the running process wrote into its own transcript on or after `since` (its start), or null. The one
   *  evidence of what a process runs that survives its binary being replaced on disk. */
  runningVersion?: (transcriptPath: string | null, since: Date) => string | null;
  /** OF-212: the least time between two re-probes of one seat's failed endpoint (default 30 s). */
  reprobeIntervalMs?: number;
  /** The node's live occupant generation, or null when unknown. */
  liveGeneration: (nodeId: NodeId) => string | null;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long a send waits for the ack before returning unconfirmed (default 1.5 s; an idle seat acked in 48 ms, measured). */
  ackWindowMs?: number;
  /** Past this age an unacked row is checked for a proven non-take. */
  deadlineMs?: number;
  /** Past this age a row with no boundary since its write is dead-lettered (indeterminate), never re-sent. */
  hardDeadlineMs?: number;
  /** Called after a native row settles (review F3 and the R3 sender notice): the queue records the outcome on the
   *  row's qitem, and the sender is told when the outcome is not a delivery. Errors are the callback's own. */
  onSettled?: (row: OutboxEntry, outcome: NativeSettlement) => void;
  /** OF-180 N2: called once per row, by the sweep, when a native row is past `deadlineMs` with no prompt boundary since its
   *  write. An idle seat takes a queued message at once (measured), so a long silence is either a busy seat or a message held
   *  behind a prompt the argv check cannot see (a managed or policy `crossSessionInbound` override: not measured). */
  onStalled?: (row: OutboxEntry, ageMs: number) => void;
}

/** How a native row settled: `delivered` (hook ack or transcript), `unconfirmed` (indeterminate: hard deadline or a
 *  partial write; never re-sent), or `failing_over` (no take proven; the tmux fallback follows). */
export interface NativeSettlement { kind: "delivered" | "unconfirmed" | "failing_over"; evidence: string; detail: string | null }

export type NativeEligibility =
  | { ok: true; nodeId: NodeId; endpoint: NativeEndpointRow }
  | { ok: false; reason: string };

export interface NativeDeliverResult {
  /** `fallback`: nothing was written, use tmux. `written`: the rows are native, acked or pending. `pending`: the id is
   *  already a native write awaiting its ack, so nothing was written again (review F2: a repeat coalesces). */
  kind: "fallback" | "written" | "pending";
  reason?: string;
  outboxIds: string[];
  acked: boolean;
  /** `partial`: the write may or may not have landed; the rows are indeterminate and are never re-sent. */
  write?: "all" | "partial";
  /** The write finished but the acknowledgement wait failed. */
  unconfirmed?: boolean;
}

/** One tmux resend after a proven non-take. `outboxIds` are the rows it settles: one, or (`wake`) every row of a wake
 *  group that was written as one text, in which case `body` is that text and `outboxId` the first row (OF-180 N7). */
export interface NativeFallback { outboxId: string; outboxIds: string[]; sessionName: string; senderSession: string; body: string; auditPointer: string | null; wake: boolean; expectedNodeId?: NodeId }

/** OF-191: the probe results that say only "the binary file could not be re-read or re-run now", which tells nothing about
 *  a process already proven. `fail:inject_format_absent` and `fail:no_claude_pid` are not among them and always stand. */
const REINSPECTION_FAILURES = new Set(["fail:exec_path_unresolved", "fail:version_unknown", "fail:binary_replaced_since_start", "fail:probe_error"]);

const AGENT_RUNTIMES = new Set(["claude-code", "codex", "pi", "omp", "stub"]);

function newNonce(): string { return randomBytes(12).toString("hex"); }

/** OF-180 N7: a wake group is written natively as ONE text (its rows' bodies joined by a newline, queue-repository
 *  deliverWakeIntent) with one marker per row, all rows sharing the write time. Its tmux fallback must be that one text,
 *  not one message per row. Wake rows of one destination, sender and write time are one group; the rows' order is their
 *  id order (the original order is not stored). Any other row is its own fallback. */
function groupFallbacks(rows: OutboxEntry[]): NativeFallback[] {
  const out: NativeFallback[] = [];
  const groups = new Map<string, NativeFallback>();
  for (const row of rows) {
    const wake = row.outboxId.startsWith(WAKE_INTENT_PREFIX);
    const key = wake ? JSON.stringify([row.destinationSession, row.senderSession, row.nativeWrittenAtText, row.targetNode]) : null;
    const group = key ? groups.get(key) : undefined;
    if (group) {
      group.outboxIds.push(row.outboxId);
      group.body = `${group.body}\n${row.body}`;
      continue;
    }
    const fallback: NativeFallback = { outboxId: row.outboxId, outboxIds: [row.outboxId], sessionName: row.destinationSession,
      senderSession: row.senderSession, body: row.body, auditPointer: row.auditPointer, wake };
    if (key) groups.set(key, fallback);
    out.push(fallback);
  }
  return out;
}

export class ClaudeNativeInbox {
  private readonly waiters = new Map<string, () => void>();
  private readonly stalledReported = new Set<string>();
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly ackWindowMs: number;
  readonly deadlineMs: number;
  readonly hardDeadlineMs: number;

  constructor(private readonly deps: NativeInboxDeps) {
    if (!deps.sessionNames.sharesConnectionWith(deps.db)) throw new Error("ClaudeNativeInbox: session names must read the same database connection as db");
    if (!deps.eventLog.sharesConnectionWith(deps.db)) throw new Error("ClaudeNativeInbox: the event log must write through the same database connection as the inbox's own (db)");
    // The native send's transaction runs OutboxCustody calls inside deps.db's transaction: a custody on another connection would commit outside it.
    // verify-sec2 F1.
    if (!deps.outbox.sharesConnectionWith(deps.db)) throw new Error("ClaudeNativeInbox requires an OutboxCustody bound to the SAME database connection as deps.db: a split DB breaks the atomic native send");
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // ncomms-3c: 1.5 s (an idle seat acked in about 50 ms, measured end to end), so a native send stays well inside the
    // CLI's 5 s request timeout together with the eligibility checks.
    this.ackWindowMs = deps.ackWindowMs ?? 1_500;
    this.deadlineMs = deps.deadlineMs ?? 120_000;
    this.hardDeadlineMs = deps.hardDeadlineMs ?? 30 * 60_000;
  }

  private hasTables(): boolean {
    return this.deps.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seat_native_endpoints'").get() !== undefined;
  }

  /** SessionStart: the relay reports the seat's socket, transcript and claude pid. The binary is found from the pid and
   *  probed here, at the launch of the process (criterion 2); the result is recorded with the version. A binary the
   *  relay reports is used only when the pid gives none (no current Claude Code puts it in a hook's environment). */
  async registerEndpoint(input: { nodeId: NodeId; sessionName: SessionName; generation: string | null; socketPath: string; transcriptPath: string | null; claudePid: number | null; execPath: string | null }): Promise<NativeEndpointRow | null> {
    if (!this.hasTables()) return null;
    const prior = this.endpointFor(input.nodeId);
    const { execPath: probedPath, version: probedVersion, probe: probed, envelope: probedEnvelope } = await this.probeProcess(input);
    let execPath = probedPath, version = probedVersion, probe = probed, envelope = probedEnvelope;
    const kept = REINSPECTION_FAILURES.has(probe) ? await this.provenSameProcess(input) : null;
    if (kept) { execPath = kept.exec_path; version = kept.claude_version; probe = "pass"; envelope = kept.name_envelope === 1; }
    const row: NativeEndpointRow = {
      node_id: input.nodeId, session_name: input.sessionName, generation: input.generation, socket_path: input.socketPath,
      transcript_path: input.transcriptPath, claude_pid: input.claudePid, exec_path: execPath, claude_version: version,
      probe_result: probe, name_envelope: envelope ? 1 : 0, registered_at: this.now().toISOString(),
    };
    this.deps.db.prepare(`INSERT INTO seat_native_endpoints (node_id, session_name, generation, socket_path, transcript_path, claude_pid, exec_path, claude_version, probe_result, name_envelope, registered_at)
      VALUES (@node_id, @session_name, @generation, @socket_path, @transcript_path, @claude_pid, @exec_path, @claude_version, @probe_result, @name_envelope, @registered_at)
      ON CONFLICT(node_id) DO UPDATE SET session_name=excluded.session_name, generation=excluded.generation, socket_path=excluded.socket_path,
        transcript_path=excluded.transcript_path, claude_pid=excluded.claude_pid, exec_path=excluded.exec_path, claude_version=excluded.claude_version,
        probe_result=excluded.probe_result, name_envelope=excluded.name_envelope, registered_at=excluded.registered_at`).run(row);
    if (input.claudePid !== null && prior?.claude_pid !== input.claudePid) this.reconcileGate(input.sessionName, [prior?.transcript_path ?? null, input.transcriptPath]);
    return row;
  }

  /** The launch probe of one claude process: find its binary, run the probe, and say what it found. OF-212: a binary the pid
   *  cannot name falls back to `claude` on the daemon's PATH, and a file replaced since the process started (or found only by
   *  that fallback) is accepted only when the process's own transcript shows it runs the file's version. The checks that
   *  gate writing into the socket are unchanged: a version, the inject-format literal, and a file that is the running one. */
  private async probeProcess(input: { claudePid: number | null; execPath: string | null; transcriptPath: string | null }): Promise<{ execPath: string | null; version: string | null; probe: string; envelope: boolean }> {
    let probe = input.claudePid ? "fail:exec_path_unresolved" : "fail:no_claude_pid";
    let version: string | null = null;
    let execPath: string | null = null;
    let envelope = false;
    let fromFallback = false;
    if (input.claudePid) {
      try { execPath = (await this.deps.resolveExecPath?.(input.claudePid)) ?? input.execPath; } catch { execPath = input.execPath; }
      if (!execPath) {
        try { execPath = this.deps.fallbackExecPath?.() ?? null; } catch { execPath = null; }
        fromFallback = execPath !== null;
      }
    }
    if (execPath && input.claudePid) {
      try {
        const p = await this.deps.probeBinary(execPath, input.claudePid);
        version = p.version;
        // A file the pid did not name is the running one only on the process's own word; a file replaced since the start is the
        // running version only on the same word.
        const doubtful = p.replacedSinceStart || fromFallback;
        const vouched = doubtful && await this.runsVersion(input, p.version);
        probe = !p.version ? "fail:version_unknown"
          : doubtful && !vouched ? (p.replacedSinceStart ? "fail:binary_replaced_since_start" : "fail:exec_path_unresolved")
          : !p.literal ? "fail:inject_format_absent" : "pass";
        envelope = probe === "pass" && p.nameEnvelope === true;
      } catch {
        probe = "fail:probe_error";
      }
    }
    return { execPath, version, probe, envelope };
  }

  /** Whether the process itself wrote `version` into its transcript since it started. */
  private async runsVersion(input: { claudePid: number | null; transcriptPath: string | null }, version: string | null): Promise<boolean> {
    if (!version || !input.claudePid || !this.deps.processStartedAt || !this.deps.runningVersion) return false;
    try {
      const started = await this.deps.processStartedAt(input.claudePid);
      return started !== null && this.deps.runningVersion(input.transcriptPath, started) === version;
    } catch { return false; }
  }

  private readonly lastReprobeMs = new Map<string, number>();
  private readonly reprobing = new Set<Promise<void>>();

  /** OF-212: an endpoint whose probe failed for a reason that is about reading the binary file (not about the binary) is
   *  probed again, in the background, at most once per interval, when a send asks about the seat. A launch can race the binary
   *  being rewritten (measured 2026-11-03: five seats registered `fail:exec_path_unresolved` and nothing ever looked again).
   *  The send that asked does not wait (`--version` and the file scans can outlast the CLI's 5 s request): it is refused as
   *  before, and the next one finds the row healed. Only a pass changes the row; `registered_at` stays, so OF-191's
   *  start-time rule still reads the first registration. */
  private reprobeSoon(endpoint: NativeEndpointRow): void {
    if (!endpoint.claude_pid || !REINSPECTION_FAILURES.has(endpoint.probe_result ?? "")) return;
    const nowMs = this.now().getTime();
    const last = this.lastReprobeMs.get(endpoint.node_id);
    if (last !== undefined && nowMs - last < (this.deps.reprobeIntervalMs ?? 30_000)) return;
    // An entry older than the interval no longer throttles anything, so it is dropped: the map holds only seats looked at lately.
    for (const [node, at] of this.lastReprobeMs) if (nowMs - at >= (this.deps.reprobeIntervalMs ?? 30_000)) this.lastReprobeMs.delete(node);
    this.lastReprobeMs.set(endpoint.node_id, nowMs);
    const run = this.reprobe(endpoint).catch((err) => console.warn(`[native-inbox] re-probe of ${endpoint.session_name} failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => this.reprobing.delete(run));
    this.reprobing.add(run);
  }

  /** How many seats are being throttled (tests). */
  get throttledSeats(): number { return this.lastReprobeMs.size; }

  /** Resolves when no re-probe is running (tests, and a clean shutdown). */
  async idle(): Promise<void> { while (this.reprobing.size > 0) await Promise.all([...this.reprobing]); }

  private async reprobe(endpoint: NativeEndpointRow): Promise<void> {
    const found = await this.probeProcess({ claudePid: endpoint.claude_pid, execPath: endpoint.exec_path, transcriptPath: endpoint.transcript_path });
    if (found.probe !== "pass") return;
    this.deps.db.prepare("UPDATE seat_native_endpoints SET exec_path=@exec_path, claude_version=@claude_version, probe_result='pass', name_envelope=@name_envelope WHERE node_id=@node_id AND claude_pid=@claude_pid AND probe_result=@was")
      .run({ exec_path: found.execPath, claude_version: found.version, name_envelope: found.envelope ? 1 : 0, node_id: endpoint.node_id, claude_pid: endpoint.claude_pid, was: endpoint.probe_result });
  }

  /** S2, a new agent process on the seat: the crash window (M5) and a hook that crashed both leave the seen store and the transcript
   *  disagreeing. A /clear or /compact fires SessionStart in the same process, whose transcript lags its hook, so it does not get here.
   *  A row found in the transcript settles at once. A row whose record was cleared stays with the sweep: still `sending`, it fails over.
   *  One the ack already called delivered is named in the log, and only the pump (S3) can resend it. */
  private reconcileGate(sessionName: string, transcripts: Array<string | null>): void {
    if (!this.deps.gate) return;
    try {
      const { received, cleared } = this.deps.gate.reconcile(sessionName, transcripts);
      for (const marker of received) {
        // By id and nonce: a marker under any other nonce is forged, and confirms nothing.
        if (this.deps.outbox.getById(marker.id)?.nativeNonce !== marker.nonce) continue;
        if (this.deps.outbox.settleNative(marker.id, "delivered", { path: "native", evidence: "native_transcript", detail: "no_seen_record" })) {
          this.notify(marker.id, { kind: "delivered", evidence: "native_transcript", detail: "no_seen_record" });
        }
      }
      for (const marker of cleared) {
        this.deps.onGateCleared?.(sessionName, marker);
        if (!this.deps.onGateCleared && this.deps.outbox.getById(marker.id)?.deliveryState === "delivered") console.warn(`[native-inbox] ${marker.id} to ${sessionName} was acked, but the seat died before persisting it.`);
      }
    } catch (err) {
      console.warn(`[native-inbox] gate reconcile for ${sessionName} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** At boot: a seat that restarted while the daemon was down lost its SessionStart post, so nothing else reconciles it. A record stays
   *  unless its process is proven dead, so this is safe for a seat that is still running. */
  reconcileAtBoot(): void {
    if (!this.deps.gate || !this.hasTables()) return;
    for (const row of this.deps.db.prepare("SELECT session_name AS seat, transcript_path AS transcript FROM seat_native_endpoints WHERE session_name IS NOT NULL").all() as Array<{ seat: string; transcript: string | null }>) {
      this.reconcileGate(row.seat, [row.transcript]);
    }
  }

  /** OF-191: the endpoint row of the very process that already passed its launch probe, or null. Every SessionStart
   *  (a start, /clear, /compact, /resume) posts the endpoint again, and the probe reads the binary FILE, not the running
   *  process: once the file is replaced (an update, a reinstall; lsof then names a bare `/claude`) or the host is too
   *  loaded for lsof or `--version` to answer in time, the re-probe fails for a process whose version was already proven.
   *  That live process cannot have changed its version, so its earlier pass stands. It stands only when the same process is
   *  proven: same node, session, generation, pid and socket, and the pid's start time is not after the earlier
   *  registration (a recycled pid starts later). With no start time known, nothing is kept: the failure stands. */
  private async provenSameProcess(input: { nodeId: NodeId; sessionName: SessionName; generation: string | null; socketPath: string; claudePid: number | null }): Promise<NativeEndpointRow | null> {
    if (!input.claudePid || !this.deps.processStartedAt) return null;
    const prior = this.endpointFor(input.nodeId);
    if (!prior || prior.probe_result !== "pass" || !prior.claude_version || !prior.exec_path) return null;
    if (prior.claude_pid !== input.claudePid || prior.socket_path !== input.socketPath
      || prior.session_name !== input.sessionName || prior.generation !== input.generation) return null;
    let started: Date | null = null;
    try { started = await this.deps.processStartedAt(input.claudePid); } catch { started = null; }
    const registered = Date.parse(prior.registered_at);
    return started && Number.isFinite(registered) && started.getTime() <= registered ? prior : null;
  }

  endpointFor(nodeId: NodeId): NativeEndpointRow | null {
    if (!this.hasTables()) return null;
    return (this.deps.db.prepare("SELECT * FROM seat_native_endpoints WHERE node_id = ?").get(nodeId) as NativeEndpointRow | undefined) ?? null;
  }

  /** The current node and runtime a running session name answers to, or null. */
  private seatOf(sessionName: string): { nodeId: NodeId; runtime: string | null } | null {
    return this.deps.sessionNames.newestRunningSeat(sessionName);
  }

  /** Whether a sender is the daemon or a managed agent seat, not a person: `<name>@system`, `daemon@kernel`, an agent runtime's seat. */
  isNativeSender(senderSession: string | null | undefined): boolean {
    if (!senderSession || senderSession === "unknown") return false;
    if (/^[a-z][a-z0-9-]*@system$/.test(senderSession) || senderSession === "daemon@kernel") return true;
    const seat = this.seatOf(senderSession);
    return !!seat && !!seat.runtime && AGENT_RUNTIMES.has(seat.runtime);
  }

  /** Criteria 1, 2, 4 and R5/R6: every condition must hold, or the message uses the paste path. Each refusal names its reason. The
   *  sender is no condition: a person's message takes the socket too (Jim's decision 5, 2026-11-01), which never touches their draft. */
  async eligibility(sessionName: string, expectedNodeId?: NodeId): Promise<NativeEligibility> {
    if (!this.deps.enabled()) return { ok: false, reason: "native_disabled" };
    if (!this.hasTables()) return { ok: false, reason: "native_schema_absent" };
    const seat = expectedNodeId === undefined ? this.seatOf(sessionName) : this.deps.sessionNames.runningSeatOnNode(sessionName, expectedNodeId);
    if (!seat) return { ok: false, reason: "seat_not_running" };
    // panePid is still name-addressed: it cannot prove this node's process if that name resolves to another node.
    if (expectedNodeId !== undefined && this.seatOf(sessionName)?.nodeId !== expectedNodeId) return { ok: false, reason: "guard_target_changed" };
    if (seat.runtime !== "claude-code") return { ok: false, reason: "runtime_not_claude" };
    const endpoint = this.endpointFor(seat.nodeId);
    if (!endpoint || !endpoint.socket_path || !endpoint.claude_pid) return { ok: false, reason: "no_endpoint" };
    if (endpoint.session_name !== sessionName) return { ok: false, reason: "endpoint_session_mismatch" };
    this.reprobeSoon(endpoint);
    if (endpoint.probe_result !== "pass") return { ok: false, reason: `probe_${endpoint.probe_result ?? "missing"}` };
    const live = this.deps.liveGeneration(seat.nodeId);
    if (live !== null && endpoint.generation !== null && live !== endpoint.generation) return { ok: false, reason: "endpoint_generation_stale" };
    if (!this.deps.socketExists(endpoint.socket_path)) return { ok: false, reason: "socket_missing" };
    // Review N5: Claude names its inbox `<pid>.sock` (measured: /tmp/cc-socks/<pid>.sock, /run/user/<uid>/cc-socks/<pid>.sock).
    const socketPid = /(?:^|\/)(\d+)\.sock$/.exec(endpoint.socket_path)?.[1];
    if (socketPid !== undefined && Number(socketPid) !== endpoint.claude_pid) return { ok: false, reason: "socket_pid_mismatch" };
    const panePid = await this.deps.panePid(sessionName);
    if (!panePid) return { ok: false, reason: "pane_pid_unknown" };
    const procs = await this.deps.listProcesses();
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const claude = byPid.get(endpoint.claude_pid);
    if (!claude) return { ok: false, reason: "claude_pid_dead" };
    let cursor: ProcessRow | undefined = claude;
    let descends = false;
    for (let hops = 0; cursor && hops < 32; hops++) {
      if (cursor.pid === panePid) { descends = true; break; }
      cursor = byPid.get(cursor.ppid);
    }
    if (!descends) return { ok: false, reason: "claude_not_in_seat_pane" };
    if (!claude.args.includes(ACCEPT_SETTING_ARGV_FRAGMENT)) return { ok: false, reason: "seat_lacks_accept_setting" };
    return { ok: true, nodeId: seat.nodeId, endpoint };
  }

  /** Writes one message natively. Its rows are created (plain send) or adopted (committed wake rows) and claimed
   *  BEFORE the write (R1). Nothing written: the claim is released and the caller uses tmux. */
  async deliver(input: {
    sessionName: string; senderSession: string; text: string; endpoint: NativeEndpointRow;
    committedOutboxIds?: string[]; deliveryId?: string; auditPointer?: string | null; identityProvenance?: string | null; deliveryCustody?: DeliveryCustody;
    beforeWrite?: () => void;
  }): Promise<NativeDeliverResult> {
    if (input.committedOutboxIds && (!input.deliveryCustody || input.committedOutboxIds.some(id => !input.deliveryCustody!.ids.includes(id)))) {
      throw new Error("native: committed wake group has no delivery custody");
    }
    const writtenAt = this.now().toISOString();
    const transcript = input.endpoint.transcript_path ?? null;
    // Review F2: a caller's fixed id (a queue nudge, a watchdog occurrence) repeated while its native write still awaits
    // its ack coalesces onto it: nothing is written again and nothing goes through tmux.
    if (!input.committedOutboxIds && input.deliveryId && this.deps.outbox.isNativePending(input.deliveryId)) {
      return { kind: "pending", outboxIds: [input.deliveryId], acked: false };
    }
    const claimed: Array<{ id: string; nonce: string; created: boolean }> = [];
    this.deps.db.transaction(() => {
      const ids = input.committedOutboxIds ?? [input.deliveryId ?? null];
      for (const given of ids) {
        const nonce = newNonce();
        if (given && this.deps.outbox.getById(given)) {
          const former = input.deliveryCustody?.previous.find(row => row.id === given)?.state;
          const custody = former && ["delivered", "indeterminate", "retained", "retired"].includes(former)
            ? null : input.deliveryCustody ?? this.deps.outbox.claimDelivery([given], "wake");
          if (custody && this.deps.outbox.claimNative(given, nonce, writtenAt, transcript, custody)) {
            claimed.push({ id: given, nonce, created: false });
            continue;
          }
          // A committed wake row must be claimable: the drain claimed it for this send. A held (retained) or retired id
          // keeps today's path, whose readback answers "retained" without sending.
          const prior = former ?? this.deps.outbox.getById(given)!.deliveryState;
          if (input.committedOutboxIds || !["delivered", "failed", "indeterminate"].includes(prior)) throw new Error(`native: row ${given} is not claimable`);
          // Review F2: a repeat of an id that already settled is a new attempt, with its own row.
          const attempt = this.deps.outbox.nextAttemptId(given);
          // The attempt has its own row until the marker is unified (S2), and the message keeps its id: `messageId` names it.
          const entry = this.deps.outbox.record({ outboxId: attempt, senderSession: input.senderSession, destinationSession: input.sessionName,
            body: input.text, auditPointer: input.auditPointer ?? undefined, identityProvenance: input.identityProvenance ?? null, messageId: given }, targetNode.node(input.endpoint.node_id));
          const newCustody = this.deps.outbox.claimDelivery([entry.outboxId], "wake");
          if (!newCustody || !this.deps.outbox.claimNative(entry.outboxId, nonce, writtenAt, transcript, newCustody)) throw new Error(`native: new row ${entry.outboxId} not claimable`);
          claimed.push({ id: entry.outboxId, nonce, created: true });
        } else {
          const entry = this.deps.outbox.record({ ...(given ? { outboxId: given } : {}), senderSession: input.senderSession,
            destinationSession: input.sessionName, body: input.text, auditPointer: input.auditPointer ?? undefined,
            identityProvenance: input.identityProvenance ?? null }, targetNode.node(input.endpoint.node_id));
          const custody = this.deps.outbox.claimDelivery([entry.outboxId], "wake");
          if (!custody || !this.deps.outbox.claimNative(entry.outboxId, nonce, writtenAt, transcript, custody)) throw new Error(`native: new row ${entry.outboxId} not claimable`);
          claimed.push({ id: entry.outboxId, nonce, created: true });
        }
      }
    })();
    const markers = claimed.map((c) => nativeMarker(c.id, c.nonce)).join("\n");
    const plain = `${input.text}\n\n${markers}`;
    // ncomms-3d: the sender's seat name, so Claude Code labels the message with it instead of "unknown".
    const content = (input.endpoint.name_envelope === 1 ? nameEnvelope(input.senderSession, plain) : null) ?? plain;
    const acks = claimed.map((c) => new Promise<void>((resolve) => this.waiters.set(c.id, resolve)));
    try {
      input.beforeWrite?.();
      let written: "none" | "all" | "partial";
      let partialDetail = "write_partial";
      try {
        written = await this.deps.write(input.endpoint.socket_path!, [{ type: "user", message: { role: "user", content } }]);
      } catch {
        written = "partial";
        partialDetail = "write_unknown";
      }
      if (written === "none") {
        this.deps.db.transaction(() => { for (const c of claimed) this.deps.outbox.releaseNativeClaim(c.id, c.created); })();
        return { kind: "fallback", reason: "socket_write_failed", outboxIds: [], acked: false };
      }
      if (written === "partial") {
        for (const c of claimed) {
          try {
            if (this.deps.outbox.settleNative(c.id, "indeterminate", { path: "native", evidence: "native_unconfirmed", detail: partialDetail })) {
              this.notify(c.id, { kind: "unconfirmed", evidence: "native_unconfirmed", detail: partialDetail });
            }
          } catch (error) {
            console.warn(`[native-inbox] cannot record unconfirmed delivery ${c.id}: ${String(error)}`);
            throw error;
          }
        }
        return { kind: "written", write: "partial", outboxIds: claimed.map((c) => c.id), acked: false };
      }
      const all = Promise.all(acks).then(() => true);
      let acked: boolean;
      try {
        acked = await Promise.race([all, this.sleep(this.ackWindowMs).then(() => false)]);
      } catch (error) {
        // The persisted write_in_flight marker remains indeterminate and ackable.
        throw error;
      }
      // Publish completion only after all fallible work, atomically for a group.
      this.deps.db.transaction(() => { for (const c of claimed) this.deps.outbox.completeNativeWrite(c.id); })();
      return { kind: "written", write: "all", outboxIds: claimed.map((c) => c.id), acked };
    } finally {
      for (const c of claimed) this.waiters.delete(c.id);
    }
  }

  /** The pump's write: one line, its marker already in the text. No row moves here: only the gate says it arrived, and a completed write
   *  proves nothing (M1). */
  async writeToSeat(endpoint: NativeEndpointRow, sender: string, text: string): Promise<"none" | "all" | "partial"> {
    const content = (endpoint.name_envelope === 1 ? nameEnvelope(sender, text) : null) ?? text;
    return this.deps.write(endpoint.socket_path!, [{ type: "user", message: { role: "user", content } }]);
  }

  /** The file a seat's prompts land in, when its endpoint is known. */
  transcriptOf(sessionName: string): string | null {
    const seat = this.seatOf(sessionName);
    return seat ? this.endpointFor(seat.nodeId)?.transcript_path ?? null : null;
  }

  /** UserPromptSubmit with markers (R2, R4): each marker whose id and nonce match a native row in `sending`, addressed
   *  to the hooking seat, settles it delivered. `block` is true only when the prompt carries markers and EVERY one names
   *  a row already settled delivered by other means: then the copy is a late duplicate. */
  ack(input: { nodeId: NodeId; sessionName: SessionName; markers: Array<{ id: string; nonce: string }>; promptId?: string | null }): { acked: string[]; block: boolean } {
    const acked: string[] = [];
    let duplicates = 0;
    for (const m of input.markers) {
      const wasPending = this.deps.outbox.getById(m.id)?.deliveryState;
      const r = this.deps.outbox.ackNative(m.id, m.nonce, input.sessionName, input.promptId ?? null);
      if (r === "acked") {
        acked.push(m.id);
        this.waiters.get(m.id)?.();
        if (wasPending !== "delivered") this.notify(m.id, { kind: "delivered", evidence: "native_hook_delivered", detail: null });
      } else if (r === "already_delivered") {
        duplicates++;
      }
    }
    return { acked, block: input.markers.length > 0 && duplicates === input.markers.length };
  }

  /** The deadline rule (R3). For each native row still `sending`: past the deadline, a boundary since the write (a Stop
   *  or a UserPromptSubmit; the row's own would have acked it) means the seat moved past it. Then the transcript is
   *  searched for the marker: found, the ack was lost and the row is delivered; absent, the row was not taken and is
   *  returned for the tmux path. No boundary by the hard deadline: indeterminate, never re-sent. */
  sweep(): { fallbacks: NativeFallback[]; settled: Array<{ outboxId: string; state: string; evidence: string }> } {
    const failedOver: OutboxEntry[] = [];
    const settled: Array<{ outboxId: string; state: string; evidence: string }> = [];
    if (!this.hasTables()) return { fallbacks: [], settled };
    const now = this.now().getTime();
    const pending = this.deps.outbox.listNativePending();
    const stillPending = new Set(pending.map((r) => r.outboxId));
    for (const id of this.stalledReported) if (!stillPending.has(id)) this.stalledReported.delete(id);
    for (const row of pending) {
      const writtenAt = Date.parse(row.nativeWrittenAt ?? "");
      if (!Number.isFinite(writtenAt) || now - writtenAt < this.deadlineMs) continue;
      // Older versions marked the claim as native_written before the socket call.
      // Without a completion marker that write may have been partial or interrupted.
      if (row.ackDetail !== "write_complete") {
        if (this.deps.outbox.settleNative(row.outboxId, "indeterminate", { path: "native", evidence: "native_unconfirmed", detail: "legacy_write_unknown" })) {
          this.notify(row.outboxId, { kind: "unconfirmed", evidence: "native_unconfirmed", detail: "legacy_write_unknown" });
          settled.push({ outboxId: row.outboxId, state: "indeterminate", evidence: "native_unconfirmed" });
        }
        continue;
      }
      const fate = this.deps.seatDirectory.fate(row.destinationSession, {
        generation: row.occupantGeneration ?? null, acceptedAt: storedInstantOf(row.tsDispatched), admitted: row.targetNode,
        previousOccupant: row.previousOccupant, guardNodeId: row.guardBinding?.nodeId ?? null,
      });
      if (fate.kind === "unknown" || fate.kind === "vacant") continue;
      if (fate.kind === "removed") {
        if (this.deps.outbox.settleNative(row.outboxId, "indeterminate", { path: "native", evidence: "target_replaced", detail: fate.reason })) {
          this.notify(row.outboxId, { kind: "unconfirmed", evidence: "target_replaced", detail: fate.reason });
          settled.push({ outboxId: row.outboxId, state: "indeterminate", evidence: "target_replaced" });
        }
        continue;
      }
      if (row.targetNode.kind === "node" && (fate.kind !== "live" || fate.nodeId !== row.targetNode.nodeId)) continue;
      const seat = fate.kind === "live" && fate.nodeId !== undefined ? { nodeId: fate.nodeId } : this.seatOf(row.destinationSession);
      const endpoint = seat ? this.endpointFor(seat.nodeId) : null;
      // S2: the seat's own record, which needs no daemon, so it outlives an ack and a boundary event the daemon was down for. A record
      // made by a process that has since died proves nothing until reconcile has looked for the prompt.
      const seen = row.nativeNonce ? this.deps.gate?.seenBy(row.destinationSession, { id: row.outboxId, nonce: row.nativeNonce }) : null;
      if (seen && (seen.durable || (seen.agentPid !== null && seen.agentPid === endpoint?.claude_pid))) {
        if (this.deps.outbox.settleNative(row.outboxId, "delivered", { path: "native", evidence: "native_hook_delivered", detail: "seen_record" })) {
          this.notify(row.outboxId, { kind: "delivered", evidence: "native_hook_delivered", detail: "seen_record" });
        }
        settled.push({ outboxId: row.outboxId, state: "delivered", evidence: "native_hook_delivered" });
        continue;
      }
      const boundary = seat ? this.boundarySince(seat.nodeId, row.nativeWrittenAt!) : false;
      if (boundary) {
        const marker = row.nativeNonce ? nativeMarker(row.outboxId, row.nativeNonce) : null;
        // Review N3: the transcript at write time, and the current one (a /clear moves the seat to a new file).
        const transcripts = [...new Set([row.nativeTranscriptPath, endpoint?.transcript_path].filter((p): p is string => !!p))];
        if (marker && transcripts.some((p) => this.deps.fileIncludes(p, marker))) {
          // A live seat whose hook crashed: the prompt ran with no record, so a repeat must be refused from now on.
          try { this.deps.gate?.markReceived(row.destinationSession, { id: row.outboxId, nonce: row.nativeNonce! }); } catch { /* the row still settles */ }
          if (this.deps.outbox.settleNative(row.outboxId, "delivered", { path: "native", evidence: "native_transcript" })) {
            this.notify(row.outboxId, { kind: "delivered", evidence: "native_transcript", detail: null });
          }
          settled.push({ outboxId: row.outboxId, state: "delivered", evidence: "native_transcript" });
          continue;
        }
        if (this.deps.outbox.settleNative(row.outboxId, "failed", { path: "native", evidence: "native_unconfirmed", detail: "boundary_without_ack" })) {
          this.notify(row.outboxId, { kind: "failing_over", evidence: "native_unconfirmed", detail: "boundary_without_ack" });
          settled.push({ outboxId: row.outboxId, state: "failed", evidence: "native_unconfirmed" });
          failedOver.push(row);
        }
        continue;
      }
      if (now - writtenAt >= this.hardDeadlineMs) {
        if (this.deps.outbox.settleNative(row.outboxId, "indeterminate", { path: "native", evidence: "native_unconfirmed", detail: "no_boundary_by_hard_deadline" })) {
          this.notify(row.outboxId, { kind: "unconfirmed", evidence: "native_unconfirmed", detail: "no_boundary_by_hard_deadline" });
        }
        settled.push({ outboxId: row.outboxId, state: "indeterminate", evidence: "native_unconfirmed" });
      } else if (!this.stalledReported.has(row.outboxId)) {
        this.stalledReported.add(row.outboxId);
        try { this.deps.onStalled?.(row, now - writtenAt); } catch { /* a log line that fails never stops the sweep */ }
      }
    }
    return { fallbacks: groupFallbacks(failedOver), settled };
  }

  private notify(outboxId: string, outcome: NativeSettlement): void {
    if (!this.deps.onSettled) return;
    const row = this.deps.outbox.getById(outboxId);
    if (!row) return;
    try { this.deps.onSettled(row, outcome); } catch { /* a notice that fails never undoes a settlement */ }
  }

  /** A Stop or a UserPromptSubmit recorded for the node with an eventAt after `since`. */
  private boundarySince(nodeId: NodeId, since: string): boolean {
    return this.deps.eventLog.hasAgentBoundarySince(nodeId, since);
  }
}
