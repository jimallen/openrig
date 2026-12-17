// Seat Messaging: the last hops the pump drives on real seats. Every copy a seat gets carries the gate's marker, `[openrig-msg <id>:<nonce>]`,
// on its own last line, one per id, so the gate can drop a repeat. Paste included: an unmarked paste would pass every gate.
//
// A hop never works out what happened to an earlier attempt, and its result says only whether bytes left. Everything typed goes through
// the delivery guard, so a held seat pauses; the socket types nothing, so it does not ask.

import { HcError, HcOutcomeUnknownError, HcUnavailableError, type HcClient, type HcTerminal } from "./hc-client.js";
import { hcTerminalName } from "./hc-host.js";
import { RESEND_LABEL_GATE_VERSION, SPOOL_GATE_VERSION } from "./hook-gate-version.js";
import { spooledNote, type SeatMarker } from "./seat-gate-marker.js";
import { CodexPasteHop, type CodexPasteInput, type HcDeliveryTarget } from "./codex-paste-hop.js";
import { HcComposerScreen } from "./hc-composer-screen.js";
import type { HcInput } from "./hc-input.js";
import type { PiRunnerState } from "./pi-runner-protocol.js";
import { nativeMarker, type NativeEndpointRow, type NativeEligibility } from "../domain/claude-native-inbox.js";
import type { InputPoint } from "../domain/seat-messaging/input-point.js";
import { decideClaudeRetry, styledReadIsSuggestionFor, type ClaudeComposerStyle } from "../domain/seat-messaging/claude-last-hop.js";
import { decideCodexSocketAttempt, type CodexSeatServer } from "../domain/seat-messaging/codex-seat-server.js";
import { LONG_INLINE_AFTER_MS, inlinePartNote, inlineParts, partId, pastesWhole, splitLongMessage } from "../domain/seat-messaging/long-message.js";
import { PREVIOUS_OCCUPANT_LABEL } from "../domain/seat-messaging/message-label.js";
import type { LastHop, LastHopResult, MessageId, SeatMessage } from "../domain/seat-messaging/ports.js";
import type { GuardTarget } from "../domain/seat-delivery-guard.js";
import type { NodeId } from "../domain/node-id.js";
import { programOfNative, type NativeRuntime, type SkillRuntime } from "../domain/runtime.js";
import type { Clock } from "../domain/time-values.js";

export interface HopRows {
  nonceOf(id: MessageId): string | null;
  senderOf(id: MessageId): string | null;
  lastSocketWriteMs(id: MessageId): number | null;
  recordSocketWrite(id: MessageId, atMs: number): void;
  startNoSocketWait(id: MessageId, atMs: number): number;
  clearNoSocketWait(id: MessageId): void;
  partsOf(id: MessageId): number | null;
  markParts(id: MessageId, parts: number): void;
  markInlineParts(id: MessageId, parts: number): void;
}

/** Where a long message's text waits for the seat's gate hook. */
export interface SeatSpool {
  declaredVersion(seat: string): number | null;
  spool(seat: string, marker: SeatMarker, text: string): void;
  discardSpool(seat: string): void;
  /** How many times the gate cleared this part's record because its text was not on the agent's file (OF-243): above 0, the copy is a resend. */
  resentOf?(seat: string, marker: SeatMarker): number;
}

/** Past this a paste may collapse on screen, hiding its marker. Measured on Codex (a paste of 1000 characters or fewer shows whole). Bytes,
 *  because a non-ASCII paste's count is unmeasured and bytes are never under characters. Claude's paste path takes the same limit, unmeasured. */
export const PASTE_LIMIT = 1000;

/** The longest nonce NATIVE_MARKER_RE reads (64 hex), for measuring a text before its first attempt mints the real one. */
const LONGEST_NONCE = "f".repeat(64);

/** Decision 35: the spool route is off for Claude, because a record with the body lost is the failure Jim's rule forbids and `additionalContext` is
 *  unmeasured on real Claude. Set this to true after the macOS Claude test: nothing else changes. While false, a Claude message over the paste
 *  limit goes by socket, and with no socket it pauses (`long_no_socket`); after `LONG_INLINE_AFTER_MS` with no socket it goes in parts, each pasted
 *  whole with its share of the body in the prompt (workspaces-7w59 a), so a record of each part is that part's arrival and nothing is spooled. */
export const CLAUDE_SPOOL_ROUTE = false;

export { LONG_INLINE_AFTER_MS };

/** A long message's head row cut into inline parts. */
interface InlineCut { readonly row: SeatMessage; readonly parts: readonly string[]; readonly nonce: string }

/** The row a long group is cut for: the group's first row, alone. Null when the rows are not known apart. */
function headRowOf(message: SeatMessage): SeatMessage | null {
  if (message.ids.length === 1) return message;
  if (message.bodies === undefined) return null;
  const first = message.bodies[0];
  if (first === undefined) return null;
  return { ...message, ids: [message.ids[0]], body: first, bodies: [first] };
}

/** workspaces-7w59 (a): the row's body cut into parts that each paste whole within the limit. The cut never sees the previous-occupant label, and
 *  always leaves room for it, so a label that appears after the first part moves no cut. Null with no nonce, or when no cut holds. */
function cutInline(row: SeatMessage, rows: Pick<HopRows, "nonceOf">): { readonly parts: readonly string[]; readonly nonce: string } | null {
  const id = row.ids[0];
  const nonce = rows.nonceOf(id);
  if (nonce === null) return null;
  const reserve = (total: number) => Buffer.byteLength(`${PREVIOUS_OCCUPANT_LABEL}\n${inlinePartNote(total, total)}\n\n${nativeMarker(partId(id, total, total), nonce)}`);
  const parts = inlineParts(withoutPreviousOccupantLabel(row.body), PASTE_LIMIT, reserve);
  return parts !== null && parts.length >= 2 ? { parts, nonce } : null;
}

/** One inline part as it is typed: the label if the row carries one, the part note, the part's text, and the part's own marker. The body is in
 *  the prompt, so a gate record of the part means the part arrived (the decision-39 argument), and the spool is never used. */
function inlinePartText(cut: InlineCut, index: number): string {
  const id = cut.row.ids[0];
  const total = cut.parts.length;
  const part = cut.parts[index - 1];
  if (part === undefined) throw new RangeError(`inline part ${String(index)} out of range (1..${String(total)})`);
  const label = cut.row.body.startsWith(`${PREVIOUS_OCCUPANT_LABEL} `) ? `${PREVIOUS_OCCUPANT_LABEL}\n` : "";
  return `${label}${inlinePartNote(index, total)}\n${part}\n${nativeMarker(partId(id, index, total), cut.nonce)}`;
}

/** The short paste that stands for a long message, when one is due: the text this attempt types. The spool is written and the row marked first,
 *  so both are committed before a byte. A short message, or a seat whose relay cannot add the text, goes as it is: whole, its marker perhaps hidden,
 *  and a collapsed paste is then held as a draft, which loses nothing. The note, never the body, is what a staged attempt finds again. */
function prepareLongPaste(message: SeatMessage, text: string, rows: Pick<HopRows, "nonceOf" | "partsOf" | "markParts">, spool: SeatSpool | undefined): string {
  if (Buffer.byteLength(text) <= PASTE_LIMIT || spool === undefined || (spool.declaredVersion(message.seat) ?? 0) < SPOOL_GATE_VERSION) return text;
  const id = message.ids[0];
  const nonce = rows.nonceOf(id);
  if (nonce === null) return text;
  // Cut without the label: a label added between two parts (the seat changed hands after the first went) would shift every later cut and
  // repeat or drop text. Every part's note carries the label (shortPaste), so the text the agent reads still says who it was sent to.
  const parts = splitLongMessage(withoutPreviousOccupantLabel(message.body));
  const total = parts.length;
  if (rows.partsOf(id) !== total) rows.markParts(id, total);
  const index = Math.min(message.part ?? 1, total);
  const part = parts[index - 1];
  if (part === undefined) return text;
  const marker = { id: total === 1 ? id : partId(id, index, total), nonce };
  spool.spool(message.seat, marker, part);
  // The label only for a relay that reads it: a seat that declared an older gate is sent the same resend without it.
  const labelled = (spool.declaredVersion(message.seat) ?? 0) >= RESEND_LABEL_GATE_VERSION && (spool.resentOf?.(message.seat, marker) ?? 0) > 0;
  return shortPaste(message, marker, index, total, labelled);
}

/** A wake group is one text with one marker per row, but the spool holds one message's text under one marker, so a long group goes a row at a
 *  time: this attempt carries the first row alone, and the rows after it are the next attempts' head, in order. Decided from the attempt's own
 *  text, so the attempt, the blocked-repeat check and the clearing of it all see the same row. A group the seat cannot take as a short paste goes
 *  whole, as before, and a message with no per-row bodies is left as it is. */
function longGroupHead(message: SeatMessage, rows: Pick<HopRows, "nonceOf">, spool: SeatSpool | undefined): SeatMessage {
  if (spool === undefined || (spool.declaredVersion(message.seat) ?? 0) < SPOOL_GATE_VERSION) return message;
  return pasteHead(message, rows);
}

function pasteHead(message: SeatMessage, rows: Pick<HopRows, "nonceOf">): SeatMessage {
  if (message.ids.length === 1 || message.bodies === undefined) return message;
  const whole = markedText(message, rows);
  if (whole === null || Buffer.byteLength(whole) <= PASTE_LIMIT) return message;
  const first = message.bodies[0];
  if (first === undefined) return message;
  return { ...message, ids: [message.ids[0]], body: first, bodies: [first] };
}

/** The body as the sender wrote it: the pump's label for the previous occupant, when it leads the text, is not part of what is cut into parts. */
function withoutPreviousOccupantLabel(body: string): string {
  return body.startsWith(`${PREVIOUS_OCCUPANT_LABEL} `) ? body.slice(PREVIOUS_OCCUPANT_LABEL.length + 1) : body;
}

/** The note and the marker, under the label a message for the previous occupant carries on every attempt. */
function shortPaste(message: SeatMessage, marker: SeatMarker, index: number, total: number, resent = false): string {
  const label = message.body.startsWith(PREVIOUS_OCCUPANT_LABEL) ? `${PREVIOUS_OCCUPANT_LABEL}\n` : "";
  return `${label}${spooledNote(total === 1 ? null : { index, total }, marker, resent)}\n${nativeMarker(marker.id, marker.nonce)}`;
}

export interface HopGuard {
  /** Required (workspaces-qat8 N2): the replacement check compares this node with the one the pump checked, and a guard without it would
   *  read every guarded attempt as replaced. */
  target(name: string): GuardTarget;
  targetOfNode?(id: NodeId): GuardTarget;
  terminalAddressIsUnique?(id: NodeId, address: string): boolean;
  operation<T>(name: string, fn: () => Promise<T>, held?: (target: GuardTarget) => Promise<T>, expectedNodeId?: NodeId): Promise<T>;
  heldByAnotherLifecycle?(name: string): boolean;
  heldByAnotherLifecycleNode?(id: NodeId): boolean;
  /** A socket write made atomically with respect to lifecycle leases: see SeatDeliveryGuard.outsideLifecycle. */
  outsideLifecycle?<T>(name: string, fn: (clear: () => boolean) => Promise<T>, held: () => Promise<T>, expectedNodeId?: NodeId): Promise<T>;
}

export type HcHopInput = CodexPasteInput;

/** The hops' input through hc. A hop's `ifStatus` goes to hc as hc's own condition on the send (workspaces-mn5k), so a status that changed
 *  after the hop read it is refused by hc, never typed into. */
export function hcHopInput(hc: Pick<HcInput, "submitText" | "sendKeys">): HcHopInput {
  return {
    submitText: async (seat, text, options) => {
      const sent = await hc.submitText(seat, text, { ...(options?.ifStatus ? { ifStatus: options.ifStatus } : {}), ...options?.target });
      return sent.ok ? { ok: true } : { ok: false, code: sent.code, message: sent.message };
    },
    sendKeys: async (seat, keys, target) => {
      const sent = await hc.sendKeys(seat, keys, undefined, target);
      return sent.ok ? { ok: true } : { ok: false, code: sent.code, message: sent.message };
    },
  };
}
type HopClient = Pick<HcClient, "call">;

/** Prove the node's address against HC before reading or writing it. */
async function deliveryTarget(guard: HopGuard, client: HopClient, seat: string, id?: NodeId): Promise<HcDeliveryTarget | LastHopResult | undefined> {
  if (id === undefined) return undefined;
  try {
    const target = guard.targetOfNode?.(id);
    if (target?.session !== seat || target.pane === null || !guard.terminalAddressIsUnique?.(id, target.pane)) return { kind: "paused", reason: "target_ambiguous" };
    const found = await client.call<HcTerminal>("terminal.get", { terminal: hcTerminalName(seat) });
    if (!found.address) return { kind: "paused", reason: "target_ambiguous" };
    // HC can expose the restarted terminal before its node binding is updated. A mismatch proves no safe write,
    // not that the recorded node was replaced; leave the row pending until the two observations agree.
    if (found.address !== target.pane) return { kind: "paused", reason: "target_ambiguous" };
    if (found.state !== "live") return { kind: "paused", reason: "seat_stopped" };
    return { terminalAddress: target.pane, guardIdentity: id };
  } catch {
    return { kind: "paused", reason: "target_ambiguous" };
  }
}

/** The text an attempt carries: the body, then the markers on the next lines, with no blank line: Codex's composer reads down to a blank
 *  line, so a blank one would hide the marker from the Enter-only check. Null when a row has no nonce, which must never reach a seat. */
export function markedText(message: SeatMessage, rows: Pick<HopRows, "nonceOf">): string | null {
  const markers: string[] = [];
  for (const id of message.ids) {
    const nonce = rows.nonceOf(id);
    if (nonce === null) return null;
    markers.push(nativeMarker(id, nonce));
  }
  return `${message.body}\n${markers.join("\n")}`;
}

const unmarked: LastHopResult = { kind: "refused", reason: "no_nonce" };

/** A typed attempt under the delivery guard. A held seat pauses; a changed target is a reason to come back, never a failure. So does a seat under
 *  someone else's lifecycle lease: a pass that queued for that lease would hold the seat's pass, and the startup or handover inside the lease
 *  could never get its own text to the seat. */
export function guarded(guard: HopGuard, seat: string, fn: () => Promise<LastHopResult>, expectedNodeId?: NodeId, nodeAddressed = false): Promise<LastHopResult> {
  if (nodeAddressed && expectedNodeId === undefined) return Promise.resolve({ kind: "paused", reason: "target_ambiguous" });
  const recorded = nodeAddressed ? expectedNodeId : undefined;
  if (recorded === undefined ? guard.heldByAnotherLifecycle?.(seat) : guard.heldByAnotherLifecycleNode?.(recorded)) return Promise.resolve({ kind: "paused", reason: "busy" });
  return guard.operation<LastHopResult>(seat, () => {
    if (!nodeAddressed && expectedNodeId !== undefined && guard.target(seat).nodeId !== expectedNodeId) return Promise.resolve({ kind: "target_replaced", reason: "the recorded target node was replaced" });
    return fn();
  }, () => Promise.resolve({ kind: "paused", reason: "guard_held" }), recorded)
    .catch((error: unknown) => {
      if ((error as { code?: string }).code === "typing_guard_enabled") return { kind: "paused", reason: "guard_held" } as const;
      if (expectedNodeId !== undefined && (error as { code?: string }).code === "guard_target_unknown") {
        if (nodeAddressed) {
          try {
            if (guard.target(seat).nodeId !== expectedNodeId) return { kind: "target_replaced", reason: "the recorded target node was replaced" } as const;
          } catch { /* An ambiguous name cannot prove a replacement. */ }
        }
        return { kind: "paused", reason: "target_ambiguous" } as const;
      }
      if ((error as { code?: string }).code?.startsWith("guard_")) return { kind: "paused", reason: "busy" } as const;
      throw error;
    });
}

/** The seat's terminal and screen, or the pause that reading them came to. */
/** The processes in a terminal's foreground group, led by `pgid`. Empty when it is not the foreground group now, or it cannot be read. */
export type ForegroundGroupOf = (pgid: number) => Promise<readonly ForegroundProgram[]>;

async function readSeat(client: HopClient, seat: string, runtime: SkillRuntime, groupOf?: ForegroundGroupOf, target?: HcDeliveryTarget): Promise<{ status: string | null; screen: string; argv: readonly string[] } | LastHopResult> {
  const terminal = target?.terminalAddress ?? hcTerminalName(seat);
  try {
    const found = await client.call<HcTerminal>("terminal.get", { terminal });
    if (found.state !== "live") return { kind: "paused", reason: target ? "target_ambiguous" : "seat_stopped" };
    if (!isSeatAgent(found, runtime, seat)) {
      const leader = found.foreground?.pid;
      const inGroup = runtime !== "pi" && runtime !== "agy" && groupOf !== undefined && leader !== undefined && foregroundHoldsAgent(await groupOf(leader), runtime);
      if (!inGroup) return { kind: "paused", reason: "agent_absent" };
    }
    const { text } = await client.call<{ text: string }>("terminal.read", { terminal, lines: 200 });
    return { status: found.status?.state ?? null, screen: text, argv: found.foreground?.argv ?? [] };
  } catch (error) {
    if (target) return { kind: "paused", reason: "target_ambiguous" };
    if (error instanceof HcError && error.kind === "not_found") return { kind: "paused", reason: "seat_stopped" };
    if (error instanceof HcUnavailableError || error instanceof HcOutcomeUnknownError) return { kind: "paused", reason: "seat_stopped" };
    throw error;
  }
}

/** A `sent` that says which rows the text held, when a group went a row at a time. */
function carrying(result: LastHopResult, sent: SeatMessage, given: SeatMessage): LastHopResult {
  return result.kind === "sent" && sent !== given ? { ...result, carried: sent.ids } : result;
}

function sentOrRefused(sent: { ok: true } | { ok: false; code: string; message: string }, nodeAddressed = false): LastHopResult {
  if (sent.ok) return { kind: "sent" };
  if (nodeAddressed && ["session_not_found", "transport_unavailable", "guard_target_unknown", "guard_target_changed"].includes(sent.code)) return { kind: "paused", reason: "target_ambiguous" };
  return sent.code === "seat_blocked" ? { kind: "paused", reason: "blocked" } : { kind: "refused", reason: sent.code };
}

/** A process in the terminal's foreground group: its OS name and its argv[0]. */
export interface ForegroundProgram { readonly name: string; readonly argv0: string }

function isAgentProgram(program: ForegroundProgram, runtime: NativeRuntime): boolean {
  const names = [program.name, program.argv0].map((name) => name.replace(/^-/, "").split("/").pop() ?? "");
  // Claude's binary can show as a bare version (`2.1.303`, measured on Sparky).
  if (names.includes(programOfNative(runtime))) return true;
  return runtime === "claude-code" && names.some((name) => /^\d+\.\d+\.\d+$/.test(name));
}

/** The two Pi runner entries a seat's pane runs: `pi-runner.js` (rpc mode) and `pi-tui-runner.js` (tui mode, pi-tui-launch.ts), whole file names only
 *  (workspaces-hi25). Both are launched by the same `buildPiRunnerCommand` line, so both carry `--session-name` and `--launch-id`. */
const PI_RUNNER_ENTRY = /(^|\/)pi-(tui-)?runner\.[cm]?[jt]s$/;

/** Is the terminal's foreground this seat's agent, by what hc reports? Answered from real seats (hc 0.1.15 and 0.1.16, Sparky and Mac):
 *   - Pi and OMP: `node <...>/pi-runner.js --session-name <seat> ...` (or `pi-tui-runner.js` in tui mode), so the seat itself is proved.
 *   - Codex, and Claude launched the same way: `/bin/sh <...>/openrig-tmux-send-<...>`, our launch script, with the agent its child.
 *   - Claude and Codex otherwise: the program itself, by name or argv[0] alone. An argument is not a program: `vi codex.txt` is `vi`.
 *  False here is not the end: see `foregroundHoldsAgent`. */
export function isSeatAgent(terminal: Pick<HcTerminal, "foreground">, runtime: SkillRuntime, seat: string): boolean {
  const foreground = terminal.foreground;
  if (!foreground) return false;
  const argv = foreground.argv;
  if (runtime === "pi") {
    const session = argv.indexOf("--session-name");
    return session > 0 && argv[session + 1] === seat && argv.some((arg) => PI_RUNNER_ENTRY.test(arg));
  }
  if (runtime === "agy") {
    const names = [foreground.name, argv[0] ?? ""].map((name) => name.replace(/^-/, "").split("/").pop() ?? "");
    return names.includes("agy") || /(^|\/)openrig-tmux-send-[^/]*$/.test(argv[1] ?? "");
  }
  if (/(^|\/)openrig-tmux-send-[^/]*$/.test(argv[1] ?? "")) return true;
  return isAgentProgram({ name: foreground.name, argv0: argv[0] ?? "" }, runtime);
}

/** hc names the foreground group's leader. A sourced launch runs the agent inside a forked subshell, so the leader carries the login shell's own
 *  name and argv while the agent is its child (Sparky: claude pgid 2149701, tpgid 2149701, under a zsh of that pid). So the group is read: is the
 *  agent in it? At a bare prompt the group is the shell alone, and an agent left running in the background is in a group of its own. */
export function foregroundHoldsAgent(group: readonly ForegroundProgram[], runtime: NativeRuntime): boolean {
  return group.some((program) => isAgentProgram(program, runtime));
}

const AT_REST = new Set(["idle", "done"]);
const RULE_LINE = /^[─═-]{10,}$/;

/** Claude's composer: the screen's last `❯` line, down to the rule under it. Null when no composer shows, which proves nothing. */
export function readClaudeComposer(screen: string): string | null {
  const lines = screen.replace(/\n+$/, "").split("\n");
  let start = lines.length - 1;
  while (start >= 0) {
    const line = lines[start];
    if (line?.trimStart().startsWith("❯")) break;
    start -= 1;
  }
  if (start < 0) return null;
  const startLine = lines[start];
  if (startLine === undefined) return null;
  // Down to the screen's last rule: a body may hold a rule-like line of its own.
  let end = lines.length;
  while (end > start + 1) {
    const candidate = lines[end - 1];
    if (candidate !== undefined && RULE_LINE.test(candidate.trim())) break;
    end -= 1;
  }
  const below = end > start + 1 ? lines.slice(start + 1, end - 1) : lines.slice(start + 1);
  return [startLine.trimStart().slice(1).trim(), ...below.map((line) => line.trim())].join("\n").trim();
}

export interface ClaudeHopDeps {
  rows: HopRows;
  guard: HopGuard;
  client: HopClient;
  input: HcHopInput;
  eligibility(seat: string): Promise<NativeEligibility>;
  writeToSeat(endpoint: NativeEndpointRow, sender: string, text: string): Promise<"none" | "all" | "partial">;
  spool?: SeatSpool;
  foregroundGroup?: ForegroundGroupOf | undefined;
  clock: Clock;
  /** Tests of the on state. Everything else takes `CLAUDE_SPOOL_ROUTE`. */
  spoolRoute?: boolean;
  /** How long a long message waits for a socket before it goes in inline parts. Default `LONG_INLINE_AFTER_MS`. */
  inlineAfterMs?: number;
  /** The composer read with its styling (workspaces-6lw1), asked only when the plain read says "draft". Absent: the draft stands. */
  composerStyle?: ClaudeComposerStyle | undefined;
  /** OF-285: has the seat passed a point where Claude takes queued socket lines since `sinceMs`? Absent: every repeat goes, as before. */
  inputPoint?(nodeId: NodeId, sinceMs: number): InputPoint;
}

/** What a long message's last paste looked like, so a blocked repeat of it can be recognised. Writes nothing. */
function stagedLongPaste(message: SeatMessage, rows: Pick<HopRows, "nonceOf" | "partsOf">): string | null {
  const id = message.ids[0];
  const nonce = rows.nonceOf(id);
  if (nonce === null) return null;
  const total = rows.partsOf(id) ?? 1;
  const index = Math.min(message.part ?? total, total);
  return shortPaste(message, { id: total === 1 ? id : partId(id, index, total), nonce }, index, total);
}

/** The socket where a seat is eligible (a person's draft stays untouched, M3), the paste where it is not. `decideClaudeRetry` decides. */
export class ClaudeSeatHop implements LastHop {
  private readonly deps: ClaudeHopDeps;
  private readonly clock: Clock;
  private readonly spoolRoute: boolean;
  private readonly inlineAfterMs: number;
  constructor(deps: ClaudeHopDeps) {
    this.deps = deps;
    this.clock = deps.clock;
    this.spoolRoute = deps.spoolRoute ?? CLAUDE_SPOOL_ROUTE;
    this.inlineAfterMs = deps.inlineAfterMs ?? LONG_INLINE_AFTER_MS;
  }

  /** workspaces-7w59 (a), seam 1: a row once cut into inline parts goes as parts on every later attempt, by socket or paste, so a socket that comes back
   *  never sends the whole text under the message's id while part records exist. "none": the row is not cut. "stuck": it is cut, and the cut cannot be
   *  made again the same way; nothing is sent, since a different cut would repeat or drop text. */
  private committedInline(message: SeatMessage): InlineCut | "none" | "stuck" {
    if (this.spoolRoute || pastesWhole(message.ids[0])) return "none";
    const total = this.deps.rows.partsOf(message.ids[0]);
    if (total === null || total < 2) return "none";
    const row = headRowOf(message);
    const cut = row === null ? null : cutInline(row, this.deps.rows);
    return row !== null && cut !== null && cut.parts.length === total ? { row, parts: cut.parts, nonce: cut.nonce } : "stuck";
  }

  /** The cut, once the row has waited `inlineAfterMs` with no socket; null until then, or when it cannot be cut. */
  private inlineDue(message: SeatMessage): InlineCut | null {
    // Reached only when `pasteable` found nothing to paste, so never with the spool route on or for text that pastes whole (startup).
    const id = message.ids[0];
    const since = this.deps.rows.startNoSocketWait(id, Date.parse(this.clock.now()));
    if (Date.parse(this.clock.now()) - since < this.inlineAfterMs) return null;
    const row = headRowOf(message);
    const cut = row === null ? null : cutInline(row, this.deps.rows);
    return row !== null && cut !== null ? { row, parts: cut.parts, nonce: cut.nonce } : null;
  }

  /** The socket under the lifecycle exclusion (workspaces-o9o.7): a result, or why the socket did not take it. */
  private trySocket(message: SeatMessage, text: string): Promise<LastHopResult | string> {
    const busy = (): Promise<LastHopResult> => Promise.resolve({ kind: "paused", reason: "busy" });
    const guard = this.deps.guard;
    if (message.nodeAddressed && (message.expectedNodeId === undefined || !guard.outsideLifecycle)) return Promise.resolve({ kind: "paused", reason: "target_ambiguous" });
    const attempt = guard.outsideLifecycle
      ? guard.outsideLifecycle(message.seat, (clear) => this.socketAttempt(message, text, clear), busy, message.nodeAddressed ? message.expectedNodeId : undefined)
      : guard.heldByAnotherLifecycle?.(message.seat) ? busy() : this.socketAttempt(message, text, () => true);
    return attempt.catch((error: unknown) => {
      if (message.expectedNodeId !== undefined && (error as { code?: string }).code === "guard_target_unknown") return { kind: "paused", reason: "target_ambiguous" } as const;
      throw error;
    });
  }

  /** One inline part: the one the pump asks for (from 1), by socket when the seat has one, else pasted whole. */
  private async attemptPart(message: SeatMessage, cut: InlineCut): Promise<LastHopResult> {
    const text = inlinePartText(cut, Math.min(message.part ?? 1, cut.parts.length));
    const socket = await this.trySocket(cut.row, text);
    if (typeof socket !== "string") return carrying(socket, cut.row, message);
    return carrying(await this.paste(cut.row, text), cut.row, message);
  }

  /** The text of a paste this attempt may make, or null when it may make none. Off, the spool is never used, so a paste always carries its body
   *  in the prompt: a group goes a row at a time, and a row over the limit does not go. Startup and handover text alone may paste long: see `pastesWhole`. */
  private pasteable(message: SeatMessage, wholeText: string): { row: SeatMessage; text: string } | null {
    if (this.spoolRoute || pastesWhole(message.ids[0])) return { row: message, text: wholeText };
    const head = pasteHead(message, this.deps.rows);
    const headText = head === message ? wholeText : markedText(head, this.deps.rows);
    return headText !== null && Buffer.byteLength(headText) <= PASTE_LIMIT ? { row: head, text: headText } : null;
  }

  async attempt(message: SeatMessage): Promise<LastHopResult> {
    const text = markedText(message, this.deps.rows);
    if (text === null) return unmarked;
    const committed = this.committedInline(message);
    if (committed === "stuck") return { kind: "refused", reason: "inline_parts_changed" };
    if (committed !== "none") return this.attemptPart(message, committed);
    // workspaces-o9o.7: the socket types nothing, so it never queues on the guard, but it must not write into an occupant that a lifecycle operation
    // (a `rig seat launch --fresh --stop`, a handover, a restore) is replacing: that session is about to die with the text. The decision and the
    // write are made under the guard's lifecycle exclusion, so a lease taken while eligibility is read stops the write. It pauses as a paste does.
    const socket = await this.trySocket(message, text);
    if (typeof socket !== "string") return socket;
    // The paste stays outside the exclusion: it queues on the guard's serial lease, which a lifecycle holds while it waits for socket writes to end.
    const pasted = this.pasteable(message, text);
    if (pasted === null) {
      // workspaces-7w59 (a): past the wait, the row goes in parts pasted whole, body in the prompt. The cut is recorded before the first byte.
      const cut = this.inlineDue(message);
      if (cut === null) return { kind: "paused", reason: "long_no_socket", socketRefusal: socket };
      this.deps.rows.markInlineParts(cut.row.ids[0], cut.parts.length);
      return carrying(await this.paste(cut.row, inlinePartText(cut, 1)), cut.row, message);
    }
    return carrying(await this.paste(pasted.row, pasted.text), pasted.row, message);
  }

  /** The socket attempt: a result, or, when the socket wrote nothing and the paste should be tried, why it did not (workspaces-7w59: a row that
   *  cannot be pasted keeps it). `clear` is read with no await before the write, so a lifecycle lease taken while this was deciding stops it. */
  private async socketAttempt(message: SeatMessage, text: string, clear: () => boolean): Promise<LastHopResult | string> {
    const id = message.ids[0];
    const eligible = await this.deps.eligibility(message.seat);
    if (!eligible.ok) return eligible.reason;
    const lastSocketWriteMs = this.deps.rows.lastSocketWriteMs(id);
    const step = decideClaudeRetry({ text, socketEligible: true, nowMs: Date.parse(this.clock.now()), lastSocketAttemptMs: lastSocketWriteMs, gateSeen: false, atRest: true, composer: null });
    // An identical line inside the window would vanish with no trace (M1): this attempt was not made, so it costs no backoff.
    if (step.kind === "wait") return { kind: "paused", reason: "busy" };
    // OF-285: Claude queues a socket line while a dialog is open or a tool call runs, and takes it at the next input point. Until the seat
    // has passed one since this message's last write, that write is most likely still queued, and a repeat would queue a copy for the gate to
    // block. The first write always goes. The wait spends no attempt and no write.
    let nodeAddress: string | undefined;
    if (message.nodeAddressed && message.expectedNodeId !== undefined) {
      const current = this.deps.guard.targetOfNode?.(message.expectedNodeId);
      if (current?.nodeId !== message.expectedNodeId || current.session !== message.seat || current.pane === null
        || !this.deps.guard.terminalAddressIsUnique?.(message.expectedNodeId, current.pane)) return { kind: "paused", reason: "target_ambiguous" };
      if (eligible.nodeId !== message.expectedNodeId) return { kind: "paused", reason: "busy" };
      nodeAddress = current.pane;
    }
    if (lastSocketWriteMs !== null) {
      const queued = await this.writeStillQueued(message.seat, eligible.nodeId, lastSocketWriteMs, nodeAddress);
      if (queued === null) return { kind: "paused", reason: "target_ambiguous" };
      if (queued) return { kind: "paused", reason: "busy" };
    }
    if (!clear()) return { kind: "paused", reason: "busy" };
    if (message.expectedNodeId !== undefined) {
      const current = message.nodeAddressed ? this.deps.guard.targetOfNode?.(message.expectedNodeId) : this.deps.guard.target(message.seat);
      if (!current || (message.nodeAddressed && current.session !== message.seat)) return { kind: "paused", reason: "target_ambiguous" };
      if (current.nodeId !== message.expectedNodeId) return { kind: "target_replaced", reason: "the recorded target node was replaced" };
      if (message.nodeAddressed && current.pane !== nodeAddress) return { kind: "paused", reason: "target_ambiguous" };
      if (message.nodeAddressed && (current.pane === null || !this.deps.guard.terminalAddressIsUnique?.(message.expectedNodeId, current.pane))) return { kind: "paused", reason: "target_ambiguous" };
      if (eligible.nodeId !== message.expectedNodeId) return { kind: "paused", reason: "busy" };
    }
    this.deps.rows.recordSocketWrite(id, Date.parse(this.clock.now()));
    const written = await this.deps.writeToSeat(eligible.endpoint, this.deps.rows.senderOf(id) ?? "unknown", text);
    if (written === "none") return "socket_wrote_nothing";
    this.deps.rows.clearNoSocketWait(id);
    return { kind: "sent" };
  }

  /** True only when the daemon's hook record shows the seat has not passed an input point since `sinceMs` AND its terminal does not read at rest.
   *  Fails open: no record, a record that cannot be read, or a terminal that cannot be read all send the repeat, since a held repeat is only ever
   *  a delay, and a lost line held for good is a lost message. The terminal read is the second opinion for a seat whose last hook is stale
   *  (an interrupted turn fires no Stop): it happens only when the hook record would hold, so a seat that is not held costs no hc call. */
  private async writeStillQueued(seat: string, nodeId: NodeId, sinceMs: number, address?: string): Promise<boolean | null> {
    if (this.deps.inputPoint?.(nodeId, sinceMs) !== "pending") return false;
    try {
      const found = await this.deps.client.call<HcTerminal>("terminal.get", { terminal: address ?? hcTerminalName(seat) });
      if (found.state !== "live" || (address !== undefined && found.address !== address)) return address === undefined ? false : null;
      const state: string | null | undefined = found.status?.state;
      if (address !== undefined && state == null) return null;
      return state != null && !AT_REST.has(state);
    } catch {
      return address === undefined ? false : null;
    }
  }

  private paste(message: SeatMessage, whole: string): Promise<LastHopResult> {
    return guarded(this.deps.guard, message.seat, async () => {
      const target = await deliveryTarget(this.deps.guard, this.deps.client, message.seat, message.nodeAddressed ? message.expectedNodeId : undefined);
      if (target && "kind" in target) return target;
      const seat = await readSeat(this.deps.client, message.seat, "claude-code", this.deps.foregroundGroup, target);
      if ("kind" in seat) return seat;
      if (seat.status === "blocked") return { kind: "paused", reason: "blocked" };
      const spool = this.spoolRoute && !pastesWhole(message.ids[0]) ? this.deps.spool : undefined;
      const one = longGroupHead(message, this.deps.rows, spool);
      const oneText = one === message ? whole : markedText(one, this.deps.rows);
      if (oneText === null) return unmarked;
      const text = prepareLongPaste(one, oneText, this.deps.rows, spool);
      const input = {
        text, socketEligible: false, nowMs: Date.parse(this.clock.now()), lastSocketAttemptMs: null, gateSeen: false,
        atRest: seat.status !== null && AT_REST.has(seat.status), composer: readClaudeComposer(seat.screen),
      };
      let step = decideClaudeRetry(input);
      // workspaces-6lw1: a "draft" may be Claude's own faint suggestion. Only a styled read of the same text, all of it faint, says so.
      if (step.kind === "paused" && step.reason === "draft" && input.composer !== null && this.deps.composerStyle) {
        const styled = await this.deps.composerStyle.read(message.seat, target?.terminalAddress);
        if (styledReadIsSuggestionFor(input.composer, styled)) step = decideClaudeRetry({ ...input, composerIsSuggestion: true });
      }
      switch (step.kind) {
        case "paste": return carrying(sentOrRefused(await this.deps.input.submitText(message.seat, text, target ? { target } : undefined), !!target), one, message);
        case "enter_only": return carrying(sentOrRefused(await this.deps.input.sendKeys(message.seat, ["Enter"], target), !!target), one, message);
        case "paused": return { kind: "paused", reason: step.reason };
        default: return { kind: "paused", reason: "busy" };
      }
    }, message.expectedNodeId, message.nodeAddressed);
  }

  /** M3: a blocked repeat comes back to the composer. Cleared only at rest, only when it holds exactly this text, only with `ctrl+c`. */
  async afterReceived(sentMessage: SeatMessage): Promise<void> {
    const committed = this.committedInline(sentMessage);
    if (committed === "stuck") return;
    if (committed !== "none") {
      // The part that arrived: the one named, or, for the whole message, its last.
      const index = Math.min(sentMessage.part ?? committed.parts.length, committed.parts.length);
      return this.clearRepeat(committed.row, inlinePartText(committed, index));
    }
    const message = this.spoolRoute ? longGroupHead(sentMessage, this.deps.rows, this.deps.spool) : pasteHead(sentMessage, this.deps.rows);
    const whole = markedText(message, this.deps.rows);
    if (whole === null) return;
    const text = this.deps.rows.partsOf(message.ids[0]) === null ? whole : stagedLongPaste(message, this.deps.rows);
    if (text === null) return;
    return this.clearRepeat(message, text);
  }

  private async clearRepeat(message: SeatMessage, text: string): Promise<void> {
    await guarded(this.deps.guard, message.seat, async () => {
      const target = await deliveryTarget(this.deps.guard, this.deps.client, message.seat, message.nodeAddressed ? message.expectedNodeId : undefined);
      if (target && "kind" in target) return target;
      const seat = await readSeat(this.deps.client, message.seat, "claude-code", this.deps.foregroundGroup, target);
      if ("kind" in seat) return seat;
      const step = decideClaudeRetry({
        text, socketEligible: false, nowMs: Date.parse(this.clock.now()), lastSocketAttemptMs: null, gateSeen: true,
        atRest: seat.status !== null && AT_REST.has(seat.status), composer: readClaudeComposer(seat.screen),
      });
      if (step.kind === "clear_composer") await this.deps.input.sendKeys(message.seat, ["C-c"], target);
      return { kind: "sent" };
    }, message.expectedNodeId, message.nodeAddressed);
  }

  forget(seat: string): void { this.deps.spool?.discardSpool(seat); }
}

export interface CodexHopDeps {
  rows: Pick<HopRows, "nonceOf" | "partsOf" | "markParts">;
  guard: HopGuard;
  client: HopClient;
  input: HcHopInput;
  spool?: SeatSpool;
  foregroundGroup?: ForegroundGroupOf | undefined;
  socket?: CodexSeatServer | undefined;
  inRollout?: (seat: string, marker: SeatMarker) => boolean | null;
  inGate?: (seat: string, marker: SeatMarker) => boolean;
}

interface SocketHold { kind: "steer" | "enqueue_written" | "enqueue_unknown"; identity: Pick<GuardTarget, "nodeId" | "occupant"> | null }

/** A missing generation is not proof of replacement. */
function changedOccupant(previous: SocketHold["identity"], current: SocketHold["identity"]): boolean {
  if (previous === null || current === null) return false;
  return previous.nodeId !== current.nodeId || (previous.occupant !== null && current.occupant !== null && previous.occupant !== current.occupant);
}

export class CodexSeatHop implements LastHop {
  private readonly deps: CodexHopDeps;
  private readonly hop: CodexPasteHop;
  private readonly pendingSocket: Map<string, Map<string, SocketHold>> = new Map();
  constructor(deps: CodexHopDeps) {
    this.deps = deps;
    this.hop = new CodexPasteHop(deps.client, deps.input, undefined, new HcComposerScreen(deps.client));
  }

  async attempt(whole: SeatMessage): Promise<LastHopResult> {
    const text = markedText(whole, this.deps.rows);
    if (text === null) return unmarked;
    let socketFallback: string | null = null;
    let socketTargetsNode = !whole.nodeAddressed;
    if (whole.nodeAddressed && whole.expectedNodeId !== undefined && this.deps.guard.outsideLifecycle) {
      try { socketTargetsNode = this.deps.guard.target(whole.seat).nodeId === whole.expectedNodeId; }
      catch (error) { if ((error as { code?: string }).code !== "guard_target_unknown") throw error; }
    }
    const { socket, inRollout } = this.deps;
    if (socketTargetsNode && socket && inRollout && whole.part === undefined && this.deps.rows.partsOf(whole.ids[0]) === null) {
      const busy = (): Promise<LastHopResult> => Promise.resolve({ kind: "paused", reason: "busy" });
      const run = (clear: () => boolean) => this.socketAttempt(whole, text, clear, socket, inRollout);
      let result: LastHopResult | { kind: "fallback"; reason: string };
      try {
        result = this.deps.guard.outsideLifecycle
          ? await this.deps.guard.outsideLifecycle(whole.seat, run, busy, whole.nodeAddressed ? whole.expectedNodeId : undefined)
          : this.deps.guard.heldByAnotherLifecycle?.(whole.seat) ? await busy() : await run(() => true);
      } catch (error) {
        if (whole.expectedNodeId !== undefined && (error as { code?: string }).code === "guard_target_unknown") return { kind: "paused", reason: "target_ambiguous" };
        throw error;
      }
      if (result.kind !== "fallback") return result;
      socketFallback = result.reason;
    }
    const message = longGroupHead(whole, this.deps.rows, this.deps.spool);
    const pasteText = markedText(message, this.deps.rows);
    if (pasteText === null) return unmarked;
    return guarded(this.deps.guard, message.seat, async () => {
      const target = await deliveryTarget(this.deps.guard, this.deps.client, message.seat, message.nodeAddressed ? message.expectedNodeId : undefined);
      if (target && "kind" in target) return target;
      const seat = await readSeat(this.deps.client, message.seat, "codex", this.deps.foregroundGroup, target);
      if ("kind" in seat) return seat;
      // A marker can arrive after the pump's gate check, including while the socket attempt is failing.
      if (socketFallback && inRollout) {
        const recorded = whole.ids.map((id) => {
          const nonce = this.deps.rows.nonceOf(id);
          if (nonce === null) return false;
          const marker = { id, nonce };
          return this.deps.inGate?.(whole.seat, marker) === true || inRollout(whole.seat, marker) === true;
        });
        if (recorded.every(Boolean)) return { kind: "sent" };
        if (recorded.some(Boolean)) return { kind: "paused", reason: "busy" };
      }
      const hopState = { pasted: false };
      const result = await this.hop.attempt({ ...message, body: prepareLongPaste(message, pasteText, this.deps.rows, this.deps.spool) }, target, () => { hopState.pasted = true; });
      const labelled: LastHopResult = result.kind === "sent" && hopState.pasted
        ? { ...result, delivery: { path: "hc", ...(socketFallback ? { fallback: socketFallback } : {}) } } : result;
      return carrying(labelled, message, whole);
    }, message.expectedNodeId, message.nodeAddressed);

  }

  private async socketAttempt(
    message: SeatMessage,
    text: string,
    clear: () => boolean,
    server: CodexSeatServer,
    inRollout: (seat: string, marker: SeatMarker) => boolean | null,
  ): Promise<LastHopResult | { kind: "fallback"; reason: string }> {
    const holds = this.pendingSocket.get(message.seat);
    const identity = (): SocketHold["identity"] => {
      try { const target = this.deps.guard.target(message.seat); return { nodeId: target.nodeId, occupant: target.occupant }; }
      catch (error) { if ((error as { code?: string }).code === "guard_target_unknown") return null; throw error; }
    };
    const markers: { marker: SeatMarker; key: string }[] = [];
    for (const id of message.ids) {
      const nonce = this.deps.rows.nonceOf(id);
      if (nonce === null) return unmarked;
      markers.push({ marker: { id, nonce }, key: nativeMarker(id, nonce) });
    }
    const current = identity();
    if (message.nodeAddressed && (current === null || current.nodeId !== message.expectedNodeId)) return { kind: "paused", reason: "target_ambiguous" };
    // A hold must be bound to a known generation or a same-node relaunch could never prove replacement.
    if (current?.occupant == null || current.occupant.trim() === "") {
      return markers.some(({ key }) => holds?.has(key)) ? { kind: "paused", reason: "busy" } : { kind: "fallback", reason: "occupant_unknown" };
    }
    const records = () => markers.map(({ marker, key }) => {
      const onFile = this.deps.inGate?.(message.seat, marker) === true ? true : inRollout(message.seat, marker);
      if (onFile === true) holds?.delete(key);
      return { marker, key, onFile };
    });
    if (holds !== undefined) {
      const before = records();
      if (holds.size === 0) this.pendingSocket.delete(message.seat);
      if (before.every((r) => r.onFile === true)) return { kind: "sent" };
      if (before.some((r) => {
        const hold = holds.get(r.key);
        return decideCodexSocketAttempt({
          conversation: null, marker: r.key, inRollout: r.onFile,
          urgency: message.urgency ?? "routine",
          steerPending: hold?.kind === "steer" && !changedOccupant(hold.identity, current),
        }).kind === "wait";
      })) return { kind: "paused", reason: "busy" };
    }
    const found = await server.look(message.seat);
    if (found.kind !== "open") return markers.some(({ key }) => holds?.has(key)) ? { kind: "paused", reason: "busy" } : { kind: "fallback", reason: "socket_unreachable" };
    if (holds) {
      // Only a reachable seat, outside a lifecycle lease, can prove the replacement is seated.
      if (!clear()) return { kind: "paused", reason: "busy" };
      const again = identity();
      if (again?.nodeId !== current.nodeId || again.occupant !== current.occupant) return { kind: "paused", reason: "busy" };
      for (const [key, hold] of holds) if (changedOccupant(hold.identity, current)) holds.delete(key);
      if (holds.size === 0) this.pendingSocket.delete(message.seat);
    }
    // Read the rollout after the queue: a queued prompt can leave the queue and reach the rollout while look is running.
    const recorded = records();
    if (recorded.every((r) => r.onFile === true)) return { kind: "sent" };
    if (recorded.some((r) => r.onFile === true)) return { kind: "paused", reason: "busy" };
    const decisions = recorded.map(({ key, onFile }) => decideCodexSocketAttempt({ conversation: found.conversation, marker: key,
      inRollout: onFile, urgency: message.urgency ?? "routine", steerPending: holds?.get(key)?.kind === "enqueue_written",
      enqueuePending: holds?.get(key)?.kind === "enqueue_unknown" }));
    if (decisions.every((d) => d.kind === "already_there")) {
      return decisions.some((d) => d.queuedBehindTurn === true) ? { kind: "paused", reason: "native_queued" } : { kind: "sent" };
    }
    if (decisions.some((d) => d.kind === "already_there")) return { kind: "paused", reason: "busy" };
    if (decisions.some((d) => d.kind === "wait")) return { kind: "paused", reason: "busy" };
    if (decisions.some((d) => d.kind === "fallback")) return { kind: "fallback", reason: "rollout_unavailable" };
    for (const { key } of recorded) if (holds?.get(key)?.kind === "enqueue_unknown") holds.delete(key);
    if (holds?.size === 0) this.pendingSocket.delete(message.seat);
    if (!clear()) return { kind: "paused", reason: "busy" };
    if (message.expectedNodeId !== undefined && this.deps.guard.target(message.seat).nodeId !== message.expectedNodeId) return message.nodeAddressed ? { kind: "paused", reason: "target_ambiguous" } : { kind: "target_replaced", reason: "the recorded target node was replaced" };
    const step = decisions[0];
    if (!step) return { kind: "paused", reason: "busy" };
    const beforeWrite = message.nodeAddressed ? () => {
      try {
        const target = identity();
        return clear() && target !== null && target.nodeId === message.expectedNodeId && target.nodeId === current.nodeId && target.occupant === current.occupant;
      } catch { return false; }
    } : undefined;
    let writeKind: "steer" | "enqueue" = step.kind === "steer" ? "steer" : "enqueue";
    let written = step.kind === "steer" ? await server.steer(message.seat, found.conversation.id, step.turn, text, beforeWrite)
      : await server.enqueue(message.seat, found.conversation.id, text, beforeWrite);
    if (step.kind === "steer" && written === "nothing_written") {
      if (!clear()) return { kind: "paused", reason: "busy" };
      if (message.expectedNodeId !== undefined && this.deps.guard.target(message.seat).nodeId !== message.expectedNodeId) return message.nodeAddressed ? { kind: "paused", reason: "target_ambiguous" } : { kind: "target_replaced", reason: "the recorded target node was replaced" };
      writeKind = "enqueue";
      written = await server.enqueue(message.seat, found.conversation.id, text, beforeWrite);
    }
    if (written === "target_changed") return { kind: "paused", reason: "target_ambiguous" };
    if (written !== "nothing_written") {
      const held = this.pendingSocket.get(message.seat) ?? new Map<string, SocketHold>();
      for (const { key } of markers) held.set(key, { kind: writeKind === "steer" ? "steer" : written === "written" ? "enqueue_written" : "enqueue_unknown", identity: current });
      this.pendingSocket.set(message.seat, held);
    }
    if (written === "written") {
      return step.kind === "enqueue" && found.conversation.runningTurn !== null
        ? { kind: "sent", delivery: { path: "native" }, pauseReason: "native_queued" }
        : { kind: "sent", delivery: { path: "native" } };
    }
    return written === "outcome_unknown" ? { kind: "paused", reason: "busy", writeUncertain: true } : { kind: "fallback", reason: "socket_wrote_nothing" };
  }

  // `forget` can refer to an older head while an urgent steer remains in flight, so it must not clear steer holds.
  forget(seat: string): void { this.deps.spool?.discardSpool(seat); }

  /** workspaces-xzle: the text prepareLongPaste would leave as it is (short, or a seat whose relay takes no spool) puts nothing in the spool.
   *  Asked before the row's first attempt, when it has no nonce yet: it is measured with the longest nonce a marker carries, so a text that
   *  fits here fits with the nonce the claim mints. */
  goesWithoutSpool(whole: SeatMessage): boolean {
    const rows = { nonceOf: (id: MessageId) => this.deps.rows.nonceOf(id) ?? LONGEST_NONCE };
    const message = longGroupHead(whole, rows, this.deps.spool);
    const text = markedText(message, rows);
    if (text === null || message.ids.length !== whole.ids.length) return false;
    const spool = this.deps.spool;
    return Buffer.byteLength(text) <= PASTE_LIMIT || spool === undefined || (spool.declaredVersion(message.seat) ?? 0) < SPOOL_GATE_VERSION;
  }
}

export interface PiHopDeps {
  rows: Pick<HopRows, "nonceOf">;
  guard: HopGuard;
  client: HopClient;
  input: HcHopInput;
  /** The runner has this marker in flight (OF-214): its gate holds it, so a copy typed now is dropped and only noise. False when the log cannot be read. */
  inFlight(seat: string, marker: SeatMarker): boolean;
  /** The runner's sidecar, null when it cannot be read. */
  runnerState(seat: string): PiRunnerState | null;
}

/**
 * workspaces-d7l: does the runner in the terminal's foreground read its input now? Its own sidecar must say so: the sidecar's launchId is the
 * `--launch-id` in the foreground argv (a sidecar left by an earlier runner, or the pending one the launch writes before this runner starts,
 * does not count), and `ready` is true, which the runner writes only after its pane editor is in raw, bracketed-paste mode (the editor is
 * wired in the same synchronous run of main, before Pi's get_state answer can set ready).
 */
export function runnerReadsInput(state: Pick<PiRunnerState, "ready" | "launchId">, foregroundArgv: readonly string[]): boolean {
  const at = foregroundArgv.indexOf("--launch-id");
  const launchId = at >= 0 ? foregroundArgv[at + 1] : undefined;
  return state.ready && launchId !== undefined && state.launchId === launchId;
}

/** Pi and OMP: a paste the runner's gate reads. Pi refusing a prompt (M6: during compaction) clears the runner's intent, so the next
 *  attempt passes: the pump's retry is the answer, and nothing here needs to know about compaction. */
export class PiSeatHop implements LastHop {
  private readonly deps: PiHopDeps;
  constructor(deps: PiHopDeps) {
    this.deps = deps;
  }

  attempt(message: SeatMessage): Promise<LastHopResult> {
    const text = markedText(message, this.deps.rows);
    if (text === null) return Promise.resolve(unmarked);
    return guarded(this.deps.guard, message.seat, async () => {
      const target = await deliveryTarget(this.deps.guard, this.deps.client, message.seat, message.nodeAddressed ? message.expectedNodeId : undefined);
      if (target && "kind" in target) return target;
      const seat = await readSeat(this.deps.client, message.seat, "pi", undefined, target);
      if ("kind" in seat) return seat;
      if (seat.status === "blocked") return { kind: "paused", reason: "blocked" };
      const state = this.deps.runnerState(message.seat);
      if (state === null) return { kind: "paused", reason: "seat_stopped" };
      // workspaces-d7l: type only into the runner in the foreground once it reads its own input. Before that the text arrives split (the body as
      // a line of its own, without its marker), so the gate cannot stop a copy, and every attempt typed meanwhile reaches the agent.
      if (!runnerReadsInput(state, seat.argv)) return { kind: "paused", reason: "runner_starting" };
      // OF-214: the runner already holds every id of this text (Pi took it mid-turn and shows it when the turn's tool calls end, which can be
      // a long while). A copy would print in the pane and be dropped: wait without typing. A text with one id the runner has not met still goes.
      if (message.ids.every((id) => {
        const nonce = this.deps.rows.nonceOf(id);
        return nonce !== null && this.deps.inFlight(message.seat, { id, nonce });
      })) return { kind: "paused", reason: "runner_held" };
      if (state.pasteOpen) return { kind: "paused", reason: "busy" };
      if (state.pasteLeftover) {
        // Staged text with its Enter lost (M8): this message's marker on the line means Enter alone. Anything else is not ours to send.
        const lastMarker = text.split("\n").pop() ?? "";
        if (!seat.screen.replace(/\s+/g, "").includes(lastMarker.replace(/\s+/g, ""))) return { kind: "paused", reason: "draft" };
        return sentOrRefused(await this.deps.input.sendKeys(message.seat, ["Enter"], target), !!target);
      }
      return sentOrRefused(await this.deps.input.submitText(message.seat, text, target ? { target } : undefined), !!target);
    }, message.expectedNodeId, message.nodeAddressed);
  }
}
