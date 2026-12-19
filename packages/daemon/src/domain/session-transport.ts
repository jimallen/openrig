import type { MonotonicClock } from "./monotonic-clock.js";
import { TRANSPORT_BROADCAST_CONCURRENCY } from "../transport-budget.js";
import { TargetNodeAdmissionError, targetNode, targetNodeAtAdmission, mintMessageId, type MessageHandOff, type MessageId, type ReplaceKey, type Supersession, markableIdPart, messageId, type PumpCustody, type SeatMessageUrgency, describeHeld, type HeldMessages, type SeatHistory, formatNonSeatSender, nonSeatEnvelopeLines, isSameMessage, storedIdentityOf, envelopeLabelFromEnveloped, frameSendArrival, admitReplaceKeySender, type HostDirectory, type RawArrivalOrigin } from "./seat-messaging/ports.js";
import { describeNativeQueuedHead, describeQueuedForSend, queuedListCommand, type NativeQueuedHead } from "./queued-for-send.js";
import { instantOf, storedInstantOf, type Clock, type Instant } from "./time-values.js";
import type { SeatOpenCallsSource } from "./codex-open-calls.js";
import { isCodexMidTurn } from "./provider/ports.js";
import { classifyAgyPaneActivity } from "./provider/ports.js";
import { isClaudeChromeIntroduction } from "./provider/ports.js";
import type { ClaudeNativeInbox } from "./claude-native-inbox.js";
import { randomUUID } from "node:crypto";
import { inspectStartupStagedText, startupSubmissionEvidence, type StartupSubmissionEvidence } from "./startup-submission-evidence.js";
import {
  composerNumberedChoicePattern,
  composerPromptClassForRuntime,
  composerPromptIsAmbiguous,
  composerSelectionPrefixPattern,
  COMPOSER_DRAFT_PATTERN,
  COMPOSER_EMPTY_CODEX_PLACEHOLDER_PATTERN as CODEX_EMPTY_COMPOSER_PATTERN,
  COMPOSER_EMPTY_PATTERN,
  COMPOSER_PROMPT_CLASS,
  COMPOSER_SELECTION_PATTERN,
  COMPOSER_SELECTION_SCAN_PATTERN,
  findComposerInputLineIndex,
  stripComposerPromptGlyph,
} from "./composer-prompts.js";
export { inspectStartupStagedText } from "./startup-submission-evidence.js";
import { DAEMON_OUTBOX_ID_PREFIXES, OutboxHandlerError, WAKE_INTENT_PREFIX, admitCallerOutboxId, daemonOutboxIdAuthority, isDaemonOutboxIdAuthorized, type DaemonOutboxIdAuthority, type DeliveryCustody, type OutboxCustody, type OutboxEntry, type SeatMessageClass, type SeatMessageLane } from "./outbox-handler.js";
import type { OutboxPorts } from "./outbox-ports.js";
import { splitMarkedBlock } from "./seat-gate-marker.js";
import type { RigRepository } from "./rig-repository.js";
import { seatRefRigs } from "./rig-ref.js";
import { renderSessionNameAmbiguity, sessionNameNodeIds, type SessionNameLookup, type SessionAbsenceTarget } from "./session-name-lookup.js";
import type { SessionRecords } from "./session-records.js";
import type { PaneObservation, SeatDelivery, SessionControl, SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import { startsLikeCommand, type HcDeliveryOutcome, type HcPendingSend, frameHcDelivery } from "./terminal/ports.js";
import { probePresence } from "./session-liveness.js";
import { decisionView, latestHookWaitsOnPerson, type AgentActivityStore } from "./agent-activity-store.js";
import { deriveSeatPosture, refineSeatPosture, type SeatPosture, type SeatTerminalStatusReader } from "./seat-posture.js";
import type { EventBus } from "./event-bus.js";
import type { BindingAttachmentType } from "./types.js";
import type { AgentActivity } from "./agent-activity.js";
import { RUNNER_PASTE_OPEN_REASON, RUNNER_PASTE_LEFTOVER_REASON, RUNNER_STARTING_REASON, type RunnerSendReadinessSource, type RuntimePaneComposerParsers } from "./runtime-adapter.js";
import { DeliveryGuardError, type GuardTarget, type SeatDeliveryGuard } from "./seat-delivery-guard.js";
import { UnreadableRowError } from "./unreadable-row.js";
import { wrapPaneEnvelope, appendDeliveredSegment, renderShortStamp, renderToLine, type EnvelopeScope } from "../lib/pane-envelope.js";
import { getSelfHostId } from "./hosts/ports.js";
import { identityOfVerdict, seatId } from "./seat/ports.js";
import type { SeatWriter } from "./seat/ports.js";
import type { SeatInventoryFacts } from "./seat/ports.js";
import { isShellForeground } from "./shell-classifier.js";
import { containsPasteTerminator } from "./packet-text.js";
import { observeClaudeDelivery, verifyCodexPaneProcess, type ClaudeDeliveryObservation, type ClaudeResumeRotation, type NativeProcessLister } from "./native-process-lineage.js";
import type { SlowOperationInstrumentation } from "./slow-op-recorder.js";
import { hashSentText, type CaptureObserverSink, type CaptureSlot, type ObservationInput, type ObservedBinding } from "./capture-observer.js";
import { setOff, shellWord } from "./active-occupant.js";
import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import { sessionName as mintSessionName, type SessionName } from "./session-name.js";
import { redactSeatCredential } from "./transcript-redaction.js";

// OPR.0.4.1.10 — send-readiness freshness. The runtime-hook store keeps a 5min freshness for activity
// DISPLAY, but "safe to send NOW" needs a tight window: a stale "idle" read must not authorize a send
// into what may since have become a prompt. Beyond this window the hook is ignored for send-readiness
// and we fall through to the real-time capture-pane probe. Founder-tunable later.
// Value (15s) is research-shaped, not a prior: terminal-state currency in comparable agent tooling is
// SECONDS-scale — agtx caches pane status with a ~2s TTL, and the SWE-agent/OpenDevin-derived heuristics
// (daintree #3938) cite Claude 1-3s / Codex 3-5s inter-tool-call gaps with a 6s idle debounce. A 15s
// window comfortably spans one inter-tool gap (so a mid-turn reading stays trusted) while refusing to
// authorize a send from a reading tens of seconds old. (EXA: agtx#14, daintree#3938.)
const SEND_READINESS_FRESHNESS_MS = 15_000;

/** Only explicitly never-started states can be driven again. A native claim records its write time before the socket
 * write; only the proven-nothing-written release clears it. The nonce alone is also used by the message pump. */
export function sameIdRetryIsUnsafe(row: OutboxEntry | null | undefined): boolean {
  if (!row) return false; // No existing row: this is a new message.
  const neverStartedState = row.deliveryState === "pending" || row.deliveryState === "sending"
    || row.deliveryState === "failed" || row.deliveryState === "retained";
  // An unlabelled row or a known tmux/hc refusal carries no native outcome. Unknown or contradictory labels do not prove that.
  const neverStartedOutcome = (row.deliveryPath === null && row.ackEvidence === null && row.ackDetail === null)
    || ((row.deliveryPath === "tmux" || row.deliveryPath === "hc") && row.ackEvidence === "send_failed")
    || (row.deliveryPath === "tmux" && row.ackEvidence === "retained");
  return !(neverStartedState && neverStartedOutcome && (row.nativeNonce === null || typeof row.nativeNonce === "string")
    && row.nativeWrittenAt === null && row.nativeWrittenAtText === null);
}

// Mid-work detection patterns (cheap heuristics)
const MID_WORK_PATTERNS = [
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/, // spinner chars
  /Working/,
  /^[✶✢✳✻✽·]\s+\S.*(?:…|\.{3})\s+\([^)]*\bthinking\)$/m,
  /^[•·]\s+Waiting for background terminal(?:…|\.{3})/m,
  /esc to interrupt/,
  COMPOSER_SELECTION_SCAN_PATTERN,   // trust/consent prompt choices (e.g. '› 1. Yes, continue')
];

// Idle-prompt patterns: empty prompt line (no typed text after the char).
// Lines like '❯ Working on a task.' have text after the prompt char and
// are NOT idle — the prompt is active with input that may look mid-work.
// Codex 0.157 renders a fixed placeholder in the empty composer (codex-rs/tui/src/chatwidget.rs
// `PLACEHOLDER`) and its footer no longer carries the `· Context [` status bar. The placeholder
// is visible both idle and mid-turn; mid-turn the status row (`Working … esc to interrupt`)
// normally sits above it, but Codex hides that row while it streams assistant output. So the
// placeholder counts as idle only through MID_WORK_PATTERNS here, and classifySendReadiness
// never lets a placeholder-only verdict override a display-fresh running/needs_input hook.

const IDLE_PROMPT_PATTERNS = [
  COMPOSER_EMPTY_PATTERN,  // prompt char + optional whitespace + end-of-line only
  CODEX_EMPTY_COMPOSER_PATTERN,
];

const PROMPT_DRAFT_PATTERNS = [
  COMPOSER_DRAFT_PATTERN,
];

// Claude's permission-mode footers: default, accept edits, bypass, auto and plan, optionally after a
// vim-mode marker such as "-- INSERT --" (#808). A suffix such as "· 1 shell" can follow the mode.
const CLAUDE_MODE_FOOTER = /^(?:-- [A-Z]+ -- )?(?:⏵⏵ (?:accept edits|bypass permissions|auto mode) on\b|⏸ plan mode on\b|\? for shortcuts\b)/;

// Sibling pattern identical to CLAUDE_MODE_FOOTER except that it ends in \? for shortcuts$,
// keeping unframed-composer and selectionLines checks anchored on the default footer (#808).
const CLAUDE_ANCHORED_MODE_FOOTER = /^(?:-- [A-Z]+ -- )?(?:⏵⏵ (?:accept edits|bypass permissions|auto mode) on\b|⏸ plan mode on\b|\? for shortcuts$)/;

// Permission mode status footers specifically (excluding shortcuts hint that appears in Codex footers).
const CLAUDE_PERMISSION_MODE_FOOTER = /(?:-- [A-Z]+ -- )?(?:⏵⏵ (?:accept edits|bypass permissions|auto mode) on\b|⏸ plan mode on\b)/;

// Footer hints, not proof of inactivity: Claude also renders its mode bar
// during a turn. Current live-status evidence must take precedence below.
const IDLE_STATUS_BAR_PATTERNS = [
  /gpt-\d[\d.]* .+ · Context \[/,  // Codex model/context footer
  CLAUDE_PERMISSION_MODE_FOOTER,   // Claude Code mode footers (#808)
];

const IDLE_TERMINAL_COMMANDS = new Set(["zsh", "bash", "sh", "fish", "nu", "tmux"]);

// OPR.0.4.1.10 — permission / confirmation question signatures. The numbered-selector pattern
// (`❯/› N.`) already catches the highlighted AskUserQuestion / trust-prompt choice; these catch the
// permission QUESTION line itself so a permission block whose selector has scrolled above an idle-
// looking footer is still classified as needing input (not idle). Specific phrasings keep the
// false-positive rate near zero (an agent rarely prints "Do you want to proceed?" as plain output).
const PERMISSION_PROMPT_PATTERNS = [
  /\bDo you want to (?:proceed|continue|trust|allow|make|apply|create|run|delete|overwrite|edit)\b/i,
  /\bDo you trust the\b/i,
  // Codex v0.139.0 command-approval render (qa-codex-approval-render-research-20260627): the selector
  // (`› N.`) is already caught above; these question lines make the fallback robust if it scrolls out.
  /\bWould you like to run the following command\b/i,
  /\bAllow Codex to run\b/i,
];

// OPR.0.4.1.10 — how many trailing non-blank lines to scan for an interactive-prompt SIGNATURE (the
// numbered selector / permission question). Wider than the generic activity window (8) because a real
// prompt's selector can be pushed UP past the bottom few lines by a tall persistent footer — Claude
// Code renders status bar + permission-mode hint + separator + input-box border + thinking-budget BELOW
// the actual "❯ " prompt, and in a narrow tiled pane that footer pushes the prompt out of an 8-line
// window, causing a false-idle read (the exact footgun). 12 mirrors the window the ntm project adopted
// after hitting this. Erring toward "prompt detected" is the SAFE direction for this guard: a false
// refusal is overridable; a false-idle lets a message land on a prompt. (EXA: ntm e28763e; AgentDeck.)
const PROMPT_SCAN_LINES = 12;
const CLAUDE_QUESTION_FOOTER = "Enter to select · ↑/↓ to navigate · Esc to cancel";

export interface PaneActivityClassification {
  state: "agent_active" | "agent_idle" | "attention" | "unknown";
  reason: string;
  evidence: string | null;
}

/** Probe reasons for which no pane content was read at all (the probe stopped before, or failed during, the
 *  capture). Every other unknown reason (empty_capture, no_activity_signal) means the pane WAS read. */
const PANE_NOT_READ_REASONS = new Set([
  "no_session", "unsupported_attachment", "unsupported_runtime", "session_missing", "tmux_unavailable", "capture_failed",
]);

export function paneReadClause(reason: string): string {
  return PANE_NOT_READ_REASONS.has(reason) ? `pane not read (${reason})` : `pane read as unknown (${reason})`;
}

function trimPaneLines(paneContent: string): string[] {
  return paneContent
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function truncateEvidence(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}

function findPatternEvidence(lines: string[], patterns: RegExp[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && patterns.some((pattern) => pattern.test(line))) return truncateEvidence(line);
  }
  return null;
}

function findCurrentClaudeQuestion(paneContent: string): string | null {
  // Claude 2.1.289 can wrap a current choice beyond the general prompt window.
  // Anchor at its terminal footer, then follow only the adjoining choice block.
  // Preserve columns so indented draft/quoted text does not gain new authority.
  const lines = paneContent.split("\n").map(line => line.trimEnd()).filter(line => line.length > 0);
  if (lines.at(-1) !== CLAUDE_QUESTION_FOOTER) return null;
  for (let i = lines.length - 2; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) break;
    if (/^❯ \d+\.\s+\S/.test(line)) return truncateEvidence(line);
    if (!/^(?: {2}\d+\.\s+\S| {5}\S|─{3,}$)/.test(line)) break;
  }
  return null;
}

// Claude can leave these noninteractive warnings BELOW the input box and mode bar.
// Recognize the complete input block, never a warning or historical prompt alone.
const CLAUDE_STATUS_WARNINGS = [
  /^✘ Auto-update failed: no write permission to npm prefix · Run claude doctor$/,
  /^tmux focus-events off · add 'set -g focus-events on' to ~\/\.tmux\.conf and re…$/,
  /^You've used (?:\d|[1-9]\d)% of your weekly limit · resets \d{1,2}(?::\d{2})?(?:am|pm) \(UTC\)$/,
];
// Current Claude status rows need not end in "thinking)" or show "esc to interrupt".
// Completed summaries such as "✻ Crunched for 2s" lack the live ellipsis/timer shape.
// While a hook runs, the timer follows its label: "(running PostToolUse hook · 3m 12s · …)".
const CLAUDE_LIVE_STATUS_PATTERN = /^[✶✢✳✻✽·*]\s+\S[^(]*(?:…|\.{3})\s+\((?:running [^()·]+ hook · )?(?:\d+h\s+)?(?:\d+m\s+)?\d+s\b/;
// The same live row before Claude shows its timer: glyph, text, a trailing ellipsis and nothing
// after it, as in "✻ Compacting conversation…" during a compaction's first seconds. Completed rows
// ("✻ Crunched for 2s") have no trailing ellipsis. Only callers that must not send into a busy
// pane opt in (ClassifyPaneOptions.timerlessStatusIsLive); ordinary send readiness is unchanged.
const CLAUDE_TIMERLESS_STATUS_PATTERN = /^[✶✢✳✻✽·*]\s+\S.*(?:…|\.{3})$/;

export interface ClassifyPaneOptions {
  /** Treat a timer-less live status row above the composer as work in progress. */
  timerlessStatusIsLive?: boolean;
  /** Seat runtime when known by the caller. */
  runtime?: string | null | undefined;
  /** Runtime-dispatched framed composer parser port wired by composition root. */
  paneComposerParsers?: RuntimePaneComposerParsers;
}

function findClaudeComposer(paneContent: string, options: ClassifyPaneOptions = {}) {
  // Preserve columns: a multiline draft may contain indented border/prompt text.
  // A captured composer may wrap across many lines. If its upper frame is not
  // visible, the footer alone cannot establish that its input is empty.
  const captured = paneContent.split("\n").slice(-50);
  const lines = captured
    .map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  let bar = lines.length - 1;
  while (bar >= 0 && CLAUDE_STATUS_WARNINGS.some((pattern) => pattern.test((lines[bar] ?? "").trim()))) bar--;
  const barTrimmed = lines[bar]?.trim() ?? "";
  const supportedWarningFooter = barTrimmed === "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents";
  const modeFooter = CLAUDE_MODE_FOOTER.test(barTrimmed);
  let indent = /^([ \t]*)─{3,}$/.exec(lines[bar - 1] ?? "")?.[1];
  const framed = indent !== undefined;
  let prompt: string;
  let statusStart: number;
  if (indent === undefined) {
    // The unframed Claude prompt has the same current status/task block.
    // Keep Codex footers and a bare prompt with no visible block on their old path.
    if (bar < 2 || !CLAUDE_ANCHORED_MODE_FOOTER.test(barTrimmed)) return null;
    prompt = lines[bar - 1] ?? "";
    indent = /^([ \t]*)❯\s*$/.exec(prompt)?.[1];
    if (indent === undefined) return null;
    statusStart = bar - 2;
  } else {
    let upperAt = bar - 3;
    for (; upperAt >= 0; upperAt--) {
      const upper = lines[upperAt];
      if (upper === undefined) continue;
      const input = lines[upperAt + 1] ?? "";
      if (upper.startsWith(indent) && /^─{3,}(?: .+ ─+)?$/.test(upper.slice(indent.length)) &&
          input.startsWith(`${indent}❯`) && /^❯(?:\s|$)/.test(input.slice(indent.length))) break;
    }
    if (upperAt < 0) {
      // A visible empty prompt establishes an empty composer in a clipped pane;
      // otherwise the missing upper border can conceal a tall draft.
      const visibleInput = lines.slice(0, bar - 1);
      if (!CLAUDE_ANCHORED_MODE_FOOTER.test(barTrimmed)) return null;
      const emptyPrompt = visibleInput.at(-1);
      if (emptyPrompt !== undefined && emptyPrompt.startsWith(indent) && /^❯\s*$/.test(emptyPrompt.slice(indent.length))) {
        return { text: emptyPrompt.slice(indent.length), bar: barTrimmed, framed, hasWarnings: bar < lines.length - 1,
          supportedWarningFooter, modeFooter, headSeen: true, liveStatus: null, clippedDraft: false };
      }
      return { text: visibleInput.join("\n") || (lines[bar - 1] ?? ""), bar: barTrimmed, framed, hasWarnings: bar < lines.length - 1,
        supportedWarningFooter, modeFooter, headSeen: false, liveStatus: null, clippedDraft: true };
    }
    prompt = lines.slice(upperAt + 1, bar - 1).join("\n");
    statusStart = upperAt - 1;
  }

  let liveStatus: string | null = null;
  let headSeen = false;
  for (let i = statusStart; i >= Math.max(0, lines.length - 20); i--) {
    const rawLine = lines[i];
    if (!rawLine?.startsWith(indent)) break;
    const line = rawLine.slice(indent.length);
    const livePatterns = options.timerlessStatusIsLive
      ? [CLAUDE_LIVE_STATUS_PATTERN, CLAUDE_TIMERLESS_STATUS_PATTERN, ...MID_WORK_PATTERNS]
      : [CLAUDE_LIVE_STATUS_PATTERN, ...MID_WORK_PATTERNS];
    if (livePatterns.some((pattern) => pattern.test(line))) {
      liveStatus = truncateEvidence(line);
      headSeen = true;
      break;
    }
    // Indented task rows can follow the live status. A newer unindented output
    // or completed status ends this block; do not revive an older work row.
    if (!/^\s/.test(line)) { headSeen = true; break; }
  }
  return { text: prompt.slice(indent.length), bar: barTrimmed, framed, hasWarnings: bar < lines.length - 1, supportedWarningFooter, modeFooter, headSeen, liveStatus, clippedDraft: false };
}

function findPromptDraftBeforeFooter(paneContent: string): string | null {
  const rawLines = paneContent.split("\n").map((line) => line.trimEnd());
  let lastLineIndex = rawLines.length - 1;
  while (lastLineIndex >= 0 && (rawLines[lastLineIndex] ?? "").trim().length === 0) {
    lastLineIndex--;
  }
  if (lastLineIndex <= 0) return null;

  const lastRawLine = rawLines[lastLineIndex];
  if (lastRawLine === undefined) return null;
  const footerLine = lastRawLine.trim();
  const footerIsIdle = IDLE_STATUS_BAR_PATTERNS.some((pattern) => pattern.test(footerLine));
  if (!footerIsIdle) return null;

  const priorLine = rawLines[lastLineIndex - 1];
  if (priorLine === undefined || priorLine.trim().length === 0) return null;

  const priorTrimmed = priorLine.trim();
  const looksLikeDraft = PROMPT_DRAFT_PATTERNS.some((pattern) => pattern.test(priorTrimmed));
  const looksLikeSelection = COMPOSER_SELECTION_PATTERN.test(priorTrimmed);
  if (!looksLikeDraft || looksLikeSelection) return null;

  return truncateEvidence(priorTrimmed);
}

interface StyledCell { ch: string; faint: boolean }

/** A capture taken with escape sequences, as lines of cells that know whether they're faint (SGR 2).
 *  Color parameters (38/48/58 with 5;n or 2;r;g;b) are skipped, so a color value of 2 isn't faint.
 *  Other escape sequences carry no text. */
const ESC_CHAR = String.fromCharCode(0x1b);
const BEL_CHAR = String.fromCharCode(0x07);
const STYLED_ANSI_RE = new RegExp(
  `${ESC_CHAR}\\[([0-9;:?>=]*)([ -/]*)([@-~])|${ESC_CHAR}\\][^${BEL_CHAR}${ESC_CHAR}]*(?:${BEL_CHAR}|${ESC_CHAR}\\\\)|${ESC_CHAR}[ -/][0-~]|${ESC_CHAR}.`,
  "g",
);
const PROMPT_ANSWER_FORBIDDEN_RE = new RegExp(`[\\r\\n${ESC_CHAR}]`);

function styledLines(styledPane: string): StyledCell[][] {
  let faint = false;
  return styledPane.replace(/\r\n/g, "\n").split("\n").map((raw) => {
    const cells: StyledCell[] = [];
    let offset = 0;
    for (const match of raw.matchAll(STYLED_ANSI_RE)) {
      for (const ch of raw.slice(offset, match.index)) cells.push({ ch, faint });
      offset = match.index + match[0].length;
      const params = match[1];
      if (match[3] !== "m" || match[2] !== "" || params === undefined || !/^[0-9;:]*$/.test(params)) continue;
      const codes = params.split(";");
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        if (code === undefined) continue;
        if (code === "38" || code === "48" || code === "58") { i += codes[i + 1] === "5" ? 2 : codes[i + 1] === "2" ? 4 : 0; continue; }
        if (code === "2") faint = true;
        else if (code === "" || code === "0" || code === "22") faint = false;
      }
    }
    for (const ch of raw.slice(offset)) cells.push({ ch, faint });
    return cells;
  });
}

/** A styled capture's text with its styling gone, line for line, from the same cells `promptContentIsAllFaint` reads (workspaces-6lw1). */
export function styledPaneText(styledPane: string): string {
  return styledLines(styledPane).map((cells) => cells.map((cell) => cell.ch).join("")).join("\n");
}

/** The last line that starts with a prompt glyph (`❯` or `›`), or -1. */
function lastPromptLine(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && /^\s*[❯›]/.test(line)) return i;
  }
  return -1;
}

/** The prompt separators measured after the glyph: a plain space (private Claude 2.1.351, N1) and a no-break space (a live seat).
 *  Any other cell there, a TAB included, is composer content (R61b). */
const MEASURED_PROMPT_SEPARATORS: ReadonlySet<string> = new Set([" ", "\u00a0"]);

/** True only when every cell of the last prompt line's composer content is faint, whitespace included (workspaces-6lw1, R61 F1).
 *  The one cell right after the glyph is the prompt separator (only a plain space or a no-break space, MEASURED_PROMPT_SEPARATORS,
 *  measured on a private Claude 2.1.351 and on a live seat) and is not content; any other cell, a space between words or after
 *  them included, must be faint. A plain cell anywhere in the content means the text cannot be told from a person's draft, so it
 *  is not a suggestion. */
export function promptContentIsAllFaint(styledPane: string): boolean {
  const lines = styledLines(styledPane);
  const last = lastPromptLine(lines.map((cells) => cells.map((cell) => cell.ch).join("")));
  const lastLine = last >= 0 ? lines[last] : undefined;
  if (!lastLine) return false;
  const glyph = lastLine.findIndex((cell) => cell.ch === "❯" || cell.ch === "›");
  const afterGlyph = lastLine.slice(glyph + 1);
  const separator = afterGlyph[0];
  const content = separator !== undefined && MEASURED_PROMPT_SEPARATORS.has(separator.ch) ? afterGlyph.slice(1) : afterGlyph;
  return content.some((cell) => !/\s/.test(cell.ch)) && content.every((cell) => cell.faint);
}

/** Classifies one Claude capture taken with escape sequences, as a single frame. `suggestion` is set
 *  only when that frame's own draft is its last prompt line and every cell of it, spaces included, is faint (only the
 *  separator after the glyph is exempt; workspaces-i7zx4): it's then
 *  the frame classified as an empty composer. */
export function classifyStyledFrame(styledPane: string, options: ClassifyPaneOptions = {}): { frame: string; asIs: PaneActivityClassification; composer: string | null; suggestion: PaneActivityClassification | null } {
  const lines = styledLines(styledPane).map((cells) => cells.map((cell) => cell.ch).join(""));
  const frame = lines.join("\n");
  const asIs = classifyPaneActivity(frame, options);
  const composer = draftComposerLine(lines, asIs);
  // The same rule as the paste route's styled read (workspaces-i7zx4): a plain cell anywhere in the composer, a space included, keeps the draft.
  if (composer === null || !promptContentIsAllFaint(styledPane)) return { frame, asIs, composer, suggestion: null };
  const last = lastPromptLine(lines);
  const lastLine = last >= 0 ? lines[last] : undefined;
  const prefixMatch = lastLine !== undefined ? /^\s*[❯›]/.exec(lastLine) : null;
  if (!prefixMatch) return { frame, asIs, composer, suggestion: null };
  lines[last] = prefixMatch[0];
  return { frame, asIs, composer, suggestion: classifyPaneActivity(lines.join("\n"), options) };
}

/** The full text of the line a `prompt_draft` verdict read as the draft, when that's the last prompt
 *  line; otherwise null. Evidence is compacted and truncated, so callers compare this instead. */
function draftComposerLine(lines: string[], verdict: PaneActivityClassification): string | null {
  const last = lastPromptLine(lines);
  const lastLine = last >= 0 ? lines[last] : undefined;
  if (verdict.reason !== "prompt_draft" || lastLine === undefined || verdict.evidence !== truncateEvidence(lastLine)) return null;
  return lastLine.trim();
}

/** Recheck a Claude draft against its own styled frame, preserving the original on doubt. */
export async function recheckClaudeDraft(
  plain: string, initial: PaneActivityClassification, options: ClassifyPaneOptions,
  captureStyled: () => Promise<string | null>,
): Promise<{ classification: PaneActivityClassification; frame: string | null }> {
  if (options.runtime !== "claude-code" || initial.reason !== "prompt_draft") return { classification: initial, frame: null };
  let styled: string | null;
  try { styled = await captureStyled(); }
  catch { return { classification: initial, frame: null }; }
  const later = styled ? classifyStyledFrame(styled, options) : null;
  const newer = !later ? null
    : later.asIs.state === "agent_active" || (later.asIs.state === "attention" && later.asIs.reason !== "prompt_draft") ? later.asIs
    : later.suggestion && later.composer === draftComposerLine(plain.split("\n"), initial) ? later.suggestion
    : null;
  return later && newer ? { classification: newer, frame: later.frame } : { classification: initial, frame: null };
}

// A Claude seat launched with --remote-control renders `/rc` right-aligned on the mode footer's line. When
// another right-aligned notice ("✔ Update installed · Restart to apply") fills the width, the terminal
// wraps `/rc` onto a line of its OWN below the footer (the 2026-10-20 exec.cos capture, OF-35). It is
// chrome, not output: the composer is still anchored on the mode footer above it.
const CLAUDE_WRAPPED_REMOTE_CONTROL_TRAILER = /^\s*\/rc\s*$/;

/** The capture without a wrapped `/rc` indicator, when that is the last non-blank line (ignoring the
 *  known Claude warning rows that render below the footer, CLAUDE_STATUS_WARNINGS) and the line above it
 *  is a Claude mode footer. Anything else (a `/rc` elsewhere, under other text, or under an unknown row)
 *  is content and is returned as given. Only the `/rc` line is removed; the warning rows stay. */
function withoutWrappedRemoteControlTrailer(paneContent: string): string {
  const lines = paneContent.split("\n");
  let last = lines.length - 1;
  while (last >= 0) {
    const trimmed = (lines[last] ?? "").trim();
    if (trimmed.length !== 0 && !CLAUDE_STATUS_WARNINGS.some((pattern) => pattern.test(trimmed))) break;
    last--;
  }
  const lastLine = last >= 1 ? lines[last] : undefined;
  if (lastLine === undefined || !CLAUDE_WRAPPED_REMOTE_CONTROL_TRAILER.test(lastLine)) return paneContent;
  let footer = last - 1;
  while (footer >= 0 && (lines[footer] ?? "").trim().length === 0) footer--;
  const footerLine = footer >= 0 ? lines[footer] : undefined;
  if (footerLine === undefined || !CLAUDE_MODE_FOOTER.test(footerLine.trim())) return paneContent;
  return [...lines.slice(0, last), ...lines.slice(last + 1)].join("\n");
}

export function classifyPaneActivity(rawPaneContent: string, options: ClassifyPaneOptions = {}): PaneActivityClassification {
  const paneContent = withoutWrappedRemoteControlTrailer(rawPaneContent);
  if (options.runtime === "claude-code" && isClaudeChromeIntroduction(paneContent)) {
    return { state: "attention", reason: "claude_chrome_intro", evidence: "Claude in Chrome introduction" };
  }
  const lastNonBlank = trimPaneLines(paneContent);
  if (lastNonBlank.length === 0) {
    return { state: "unknown", reason: "empty_capture", evidence: null };
  }

  const recentLines = lastNonBlank.slice(-8);
  // Wider window for prompt SIGNATURES so a tall footer can't push a real prompt out of view (see
  // PROMPT_SCAN_LINES). The generic activity checks below keep the tighter 8-line window.
  const promptScanLines = lastNonBlank.slice(-PROMPT_SCAN_LINES);
  const trailingNonBlank = lastNonBlank.slice(-3);
  const lastLine = lastNonBlank.at(-1) ?? "";
  const idlePromptLine = trailingNonBlank.find((line) =>
    IDLE_PROMPT_PATTERNS.some((pattern) => pattern.test(line))
  );
  const idleStatusBarLine = IDLE_STATUS_BAR_PATTERNS.some((pattern) => pattern.test(lastLine))
    ? lastLine
    : null;
  const runtimeComposer = options.paneComposerParsers?.parse(options.runtime, paneContent) ?? null;
  const claudeComposer = runtimeComposer ? null : findClaudeComposer(paneContent, options);
  const oldQuestionEnd = promptScanLines.lastIndexOf(CLAUDE_QUESTION_FOOTER);
  // A complete later empty composer with a recognized Claude bar makes the preceding question history.
  // Keep draft handling and selectors without this dialog boundary unchanged.
  const selectionLines = claudeComposer?.framed &&
      CLAUDE_ANCHORED_MODE_FOOTER.test(claudeComposer.bar) &&
      IDLE_PROMPT_PATTERNS.some(pattern => pattern.test(claudeComposer.text)) &&
      oldQuestionEnd >= 0 && oldQuestionEnd < promptScanLines.length - 1
    ? promptScanLines.slice(oldQuestionEnd + 1) : promptScanLines;
  const selectionPromptEvidence = findCurrentClaudeQuestion(paneContent) ??
    findPatternEvidence(selectionLines, [COMPOSER_SELECTION_SCAN_PATTERN]);
  if (selectionPromptEvidence) {
    return {
      state: "attention",
      reason: "selection_prompt",
      evidence: selectionPromptEvidence,
    };
  }

  // OPR.0.4.1.10 (FR-1c): a permission/confirmation question is attention even when its selector is
  // not in view — checked before the idle short-circuits so a permission block above an idle-looking
  // footer never reads as idle (which would let a default send land on it).
  const permissionPromptEvidence = findPatternEvidence(promptScanLines, PERMISSION_PROMPT_PATTERNS);
  if (permissionPromptEvidence) {
    return {
      state: "attention",
      reason: "permission_prompt",
      evidence: permissionPromptEvidence,
    };
  }

  if (runtimeComposer?.hasDraft) {
    return { state: "attention", reason: "prompt_draft", evidence: truncateEvidence(runtimeComposer.text) };
  }
  if (claudeComposer && (claudeComposer.clippedDraft || PROMPT_DRAFT_PATTERNS.some((pattern) => pattern.test(claudeComposer.text)))) {
    return { state: "attention", reason: "prompt_draft", evidence: truncateEvidence(claudeComposer.text) };
  }
  if (claudeComposer?.liveStatus) {
    return { state: "agent_active", reason: "mid_work_pattern", evidence: claudeComposer.liveStatus };
  }
  // Unframed status evidence can veto idle, but warnings require a complete input frame to prove it.
  if (claudeComposer && (!claudeComposer.headSeen || (claudeComposer.hasWarnings && !claudeComposer.framed))) {
    return { state: "unknown", reason: "no_activity_signal", evidence: truncateEvidence(lastLine) };
  }
  // Below warning rows, any Claude mode footer completes the frame for an EMPTY composer (#808).
  // Drafts keep the narrower check above: attention is needs_input, a send refusal for other modes.
  if (claudeComposer && (!claudeComposer.hasWarnings || claudeComposer.modeFooter) &&
      IDLE_PROMPT_PATTERNS.some((pattern) => pattern.test(claudeComposer.text))) {
    return { state: "agent_idle", reason: idleStatusBarLine ? "idle_status_bar" : "idle_prompt",
      evidence: truncateEvidence(idleStatusBarLine ?? claudeComposer.text) };
  }

  const promptDraftEvidence = findPromptDraftBeforeFooter(paneContent);
  if (promptDraftEvidence) {
    return {
      state: "attention",
      reason: "prompt_draft",
      evidence: promptDraftEvidence,
    };
  }

  const midWorkEvidence = findPatternEvidence(recentLines, [
    ...MID_WORK_PATTERNS,
    CLAUDE_LIVE_STATUS_PATTERN,
    ...(options.timerlessStatusIsLive ? [CLAUDE_TIMERLESS_STATUS_PATTERN] : []),
  ]);
  const isClaudeStatusBar = CLAUDE_PERMISSION_MODE_FOOTER.test(idleStatusBarLine ?? "");
  const adjacentEmptyPrompt = IDLE_PROMPT_PATTERNS.some((pattern) => pattern.test(lastNonBlank.at(-2) ?? ""));
  if (idleStatusBarLine && isClaudeStatusBar && !claudeComposer && !adjacentEmptyPrompt) {
    return { state: "unknown", reason: "no_activity_signal", evidence: truncateEvidence(idleStatusBarLine) };
  }
  if (idleStatusBarLine && (!isClaudeStatusBar || !midWorkEvidence)) {
    return {
      state: "agent_idle",
      reason: "idle_status_bar",
      evidence: truncateEvidence(idleStatusBarLine),
    };
  }
  // Codex keeps its empty-composer placeholder on screen during a turn, and its turn-status row
  // (`• Working (… esc to interrupt)`) can sit well above the composer when queued or incoming
  // message blocks come in between. So under the placeholder, that row anywhere in the capture is
  // the turn still running. Only the status-row signature counts at that range: completed prose
  // ("Working tree is clean.") further up is history, and the 8-line generic check below still applies.
  const placeholderMidWorkLine = idlePromptLine && CODEX_EMPTY_COMPOSER_PATTERN.test(idlePromptLine)
    ? [...lastNonBlank].reverse().find(isCodexMidTurn)
    : undefined;
  const placeholderMidWork = placeholderMidWorkLine ? truncateEvidence(placeholderMidWorkLine) : null;
  if (placeholderMidWork) {
    return {
      state: "agent_active",
      reason: "mid_work_pattern",
      evidence: placeholderMidWork,
    };
  }
  if (idlePromptLine && !midWorkEvidence) {
    return {
      state: "agent_idle",
      reason: "idle_prompt",
      evidence: truncateEvidence(idlePromptLine),
    };
  }

  // workspaces-lhmu: stale-hook (> 5 min) fallback for Antigravity (`agy`) panes ONLY, reusing the
  // canonical agy attention + model-footer classifiers in domain/provider/agy/agy-pane-patterns.ts.
  // Strictly gated on `options.runtime === "agy"` (verify-sec F1) so codex, claude-code, terminal,
  // and unspecified-runtime panes are never reclassified by agy login/trust/footer patterns.
  const agyActivity = options.runtime === "agy" ? classifyAgyPaneActivity(paneContent) : null;
  if (agyActivity) {
    return {
      state: agyActivity.state,
      reason: agyActivity.reason,
      evidence: truncateEvidence(agyActivity.evidence),
    };
  }

  if (midWorkEvidence) {
    return {
      state: "agent_active",
      reason: "mid_work_pattern",
      evidence: midWorkEvidence,
    };
  }

  if (idlePromptLine) {
    return {
      state: "agent_idle",
      reason: "idle_prompt",
      evidence: truncateEvidence(idlePromptLine),
    };
  }

  return {
    state: "unknown",
    reason: "no_activity_signal",
    evidence: truncateEvidence(lastLine),
  };
}

/** A background job a seat's pane shows still running after its turn ended. */
export interface BackgroundJobs {
  /** Total jobs the pane's own counter shows (shells + monitors, or Codex background terminals). */
  count: number;
  /** The counter text as the pane renders it, e.g. "2 shells" or "1 shell, 1 monitor". */
  evidence: string;
}

// Claude's footer counts its background work as a chip after the permission-mode label:
// "⏵⏵ bypass permissions on · 1 shell · ← for agents", "? for shortcuts · 2 shells". A chip is
// `<n> shell(s)` / `<n> monitor(s)`, comma-joined when both kinds run. The chip noun is the product's
// counter vocabulary (not a status verb); the monitor wording follows the shell chip and has no native
// capture in this repository.
const CLAUDE_JOB_CHIP = /^\d+ (?:shells?|monitors?)(?:, \d+ (?:shells?|monitors?))*$/;
// Codex renders its own counter on a row of its own above the composer while idle:
// "2 background terminals running · /ps to view · /stop to close". It must START the line: the same
// words as a suffix of a `Working (… esc to interrupt)` row are turn status (already agent_active),
// and scrollback copies of that row are history. The `/ps to view … /stop to close` tail is required
// (the way transcript-store.ts isStatusOverlayLine anchors the same row) so prose that merely says
// "2 background terminals running" does not count.
const CODEX_JOB_ROW = /^(\d+) background terminals? running\b.*\/ps to view\b.*\/stop to close\b/;

/**
 * Background work the pane shows still running: Claude footer chips (shells, monitors) or the Codex
 * background-terminal row, read from the live bottom of the capture only (the last PROMPT_SCAN_LINES
 * non-blank lines; the LAST footer wins so an older repaint in scrollback cannot count). Purely
 * structural: it classifies nothing about the turn, so classifyPaneActivity (and every send guard that
 * reads it) is unchanged — a seat with a shell running still accepts a prompt. The prose status line
 * ("✻ Churned for 9s · done 4:22 PM · 1 shell still running") is deliberately not read: it persists in
 * scrollback after the shell exits, whereas the footer chip is repainted away with the job.
 */
export function detectBackgroundJobs(paneContent: string): BackgroundJobs | null {
  const lines = trimPaneLines(paneContent).slice(-PROMPT_SCAN_LINES);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    const codex = CODEX_JOB_ROW.exec(line);
    if (codex) {
      const count = Number(codex[1]);
      const head = line.split(" · ")[0] ?? line;
      return count > 0 ? { count, evidence: truncateEvidence(head.replace(/ running$/, "")) } : null;
    }
    if (!CLAUDE_MODE_FOOTER.test(line)) continue;
    // A right-aligned trailing status (`/rc`, `⚠ 2 warnings`, both) follows the chip after a run of 2+
    // spaces inside the same " · " segment; only the part before that run is the chip. The chip must
    // still be the WHOLE of that part, and a single space does not count as the alignment run.
    const chip = line.split(" · ").slice(1).map((segment) => segment.replace(/ {2,}.*$/, "")).find((segment) => CLAUDE_JOB_CHIP.test(segment));
    if (!chip) return null;
    const count = [...chip.matchAll(/(\d+) (?:shell|monitor)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    return count > 0 ? { count, evidence: chip } : null;
  }
  return null;
}

/** What sending to a seat and reading it back asks of the terminal: the delivery guard and hand-off, the panes and what they print, whether the session lives, and its environment. */
export type SessionTransportTerminal = SeatDelivery & PaneObservation & Pick<SessionLifecycle, "probeSession"> & Pick<SessionControl, "hasSessionEnv">;

export async function probeSessionActivity(input: {
  sessionName: string | null;
  runtime: string | null;
  attachmentType: BindingAttachmentType | null | undefined;
  tmuxAdapter: SessionTransportTerminal;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind"> & Partial<Pick<HostEnvironment, "environment">>;
  clock: Clock;
  now?: Date;
  /** S01/S02 P2: optional read-only observer of the capture this probe already takes. */
  captureObserver?: CaptureObserverSink | undefined;
  binding?: Omit<ObservedBinding, "sessionName"> | undefined;
  /** See ClassifyPaneOptions.timerlessStatusIsLive. */
  timerlessStatusIsLive?: boolean;
  /** A nudge must observe the pane even for runtimes without a supported draft classifier. */
  forcePaneRead?: boolean;
  /** Runtime-dispatched framed composer parser port wired by composition root. */
  paneComposerParsers?: RuntimePaneComposerParsers | undefined;
}): Promise<AgentActivity> {
  // Capture routing and observation labels must share the entry context. The
  // caller may reuse/mutate its input while hasSession is pending.
  const { sessionName, runtime, attachmentType, tmuxAdapter, host, now, captureObserver, binding } = input;
  const sampledAt = now ? instantOf(now) : input.clock.now();
  // P2: attempt identity frozen at entry, before any await. Early returns below
  // take no capture and are not observed.
  const observed = captureObserver ? {
    attemptId: randomUUID(),
    binding: Object.freeze({
      sessionName: sessionName ?? "",
      nodeId: binding?.nodeId ?? null,
      occupant: binding?.occupant ?? null,
      pane: binding?.pane ?? null,
    }),
    runtime,
    sink: captureObserver,
  } : undefined;

  if (!sessionName) {
    return {
      state: "unknown",
      reason: "no_session",
      evidenceSource: "session_registry",
      sampledAt,
      evidence: null,
    };
  }
  if (attachmentType === "external_cli") {
    return {
      state: "unknown",
      reason: "unsupported_attachment",
      evidenceSource: "external_cli",
      sampledAt,
      evidence: sessionName,
    };
  }
  if (runtime === "terminal" && !input.forcePaneRead) {
    try {
      const paneCommand = await tmuxAdapter.getPaneCommand(sessionName);
      if (paneCommand && !IDLE_TERMINAL_COMMANDS.has(paneCommand)) {
        return {
          state: "running",
          reason: "foreground_command",
          evidenceSource: "pane_heuristic",
          sampledAt,
          evidence: paneCommand,
          fallback: true,
        };
      }
    } catch {
      return {
        state: "unknown",
        reason: "capture_failed",
        evidenceSource: "pane_heuristic",
        sampledAt,
        evidence: null,
        fallback: true,
      };
    }

    return {
      state: "unknown",
      reason: "unsupported_runtime",
      evidenceSource: "pane_heuristic",
      sampledAt,
      evidence: null,
      fallback: true,
    };
  }

  try {
    // The classified probe: an unreachable host is `tmux_unavailable` below, never a session that is missing (OF-177).
    const presence = await probePresence(tmuxAdapter, host, sessionName);
    if (presence === "unknown") throw new Error("the seat host did not answer");
    if (presence === "absent") {
      return {
        state: "unknown",
        reason: "session_missing",
        evidenceSource: "tmux_session",
        sampledAt,
        evidence: sessionName,
      };
    }
  } catch {
    return {
      state: "unknown",
      reason: "tmux_unavailable",
      evidenceSource: "tmux_session",
      sampledAt,
      evidence: null,
    };
  }

  const observeProbe = (slot: CaptureSlot, activity: AgentActivity): AgentActivity => {
    if (observed) {
      safeRecord(observed.sink, {
        seam: "probe_activity",
        attemptId: observed.attemptId,
        binding: observed.binding,
        runtime: observed.runtime,
        sentHash: null,
        pre: slot,
        post: { state: "not_requested" },
        regexResult: { state: activity.state, reason: activity.reason },
        completedAt: input.clock.now(),
      });
    }
    return activity;
  };
  const captureSeq = observed ? nextCaptureSeq++ : 0;
  try {
    const paneContent = await tmuxAdapter.capturePaneContent(sessionName, 20);
    const capturedAt = input.clock.now();
    const classifyOptions: ClassifyPaneOptions = {
      timerlessStatusIsLive: input.timerlessStatusIsLive === true,
      runtime,
      ...(input.paneComposerParsers ? { paneComposerParsers: input.paneComposerParsers } : {}),
    };
    let classification = classifyPaneActivity(paneContent ?? "", classifyOptions);
    // Claude renders its prompt suggestion faint, which the plain capture loses. When a Claude pane reads
    // as a draft, one capture with styling is classified on its own. Newer attention or work there is
    // kept. A faint suggestion counts only when it's the same composer text this capture read as a draft;
    // the verdict is then the styled frame's, as an empty composer. Anything else leaves the draft standing.
    let slot = captureSlot(paneContent, capturedAt, captureSeq);
    if (paneContent) {
      const later = await recheckClaudeDraft(paneContent, classification, classifyOptions,
        () => tmuxAdapter.capturePaneContent(sessionName, 20, { escapeSequences: true }));
      classification = later.classification;
      if (later.frame !== null) slot = captureSlot(later.frame, input.clock.now(), captureSeq);
    }
    return observeProbe(slot, {
      state: mapPaneState(classification.state),
      reason: classification.reason,
      evidence: classification.evidence,
      evidenceSource: "pane_heuristic",
      sampledAt,
      fallback: true,
    });
  } catch {
    return observeProbe({ state: "unavailable", cause: "capture_error", capturedAt: input.clock.now(), captureSeq }, {
      state: "unknown",
      reason: "capture_failed",
      evidenceSource: "pane_heuristic",
      sampledAt,
      evidence: null,
      fallback: true,
    });
  }
}

// Process-local invocation order of observed capture attempts, NOT completion
// order or a durable/global sequence. attemptId remains the cross-process join.
let nextCaptureSeq = 1;

/** capturedAt is when the capture returned/threw, not the enclosing send's completion. */
function captureSlot(content: string | null | undefined, capturedAt: string, captureSeq: number): CaptureSlot {
  return typeof content === "string"
    ? { state: "captured", content, capturedAt, captureSeq }
    : { state: "unavailable", cause: "empty_or_failed", capturedAt, captureSeq };
}

/** Copy only the verdict fields the caller actually produced; absent stays absent. */
function pickDefined(result: object, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = (result as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Observation must never alter a transport result: any sink failure is swallowed here. */
function safeRecord(sink: CaptureObserverSink, input: ObservationInput): void {
  try { sink.record(input); } catch { /* observer failure never reaches the caller */ }
}

export function mapPaneState(state: PaneActivityClassification["state"]): AgentActivity["state"] {
  if (state === "agent_active") return "running";
  if (state === "attention") return "needs_input";
  if (state === "agent_idle") return "idle";
  return "unknown";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let start = 0;
  for (;;) {
    const index = haystack.indexOf(needle, start);
    if (index === -1) break;
    count++;
    start = index + needle.length;
  }
  return count;
}

/**
 * Claude indents continuation lines in submitted prompts. Compare the same
 * line content in the sent text and both captures, retaining line breaks and
 * within-line spacing rather than allowing unrelated words to match.
 */
function normalizeVerificationText(text: string): string {
  return text.replace(/\r?\n[ \t]*/g, "\n");
}

/** Match the full envelope with whitespace collapsed, including body and recipient.
 * Raw sends retain their normalized 40-character prefix and spacing. */
function verificationSnippet(text: string): { snippet: string; envelope: boolean } {
  const normalized = normalizeVerificationText(text);
  const header = /^From: [^\n]+\nTo: [^\n]+\n(?:Sent: [^\n]+\n)?---\n/.exec(normalized);
  return { snippet: header ? normalized.replace(/\s+/g, " ").trim() : normalized.slice(0, 40), envelope: !!header };
}

/** Count whole visible envelope blocks, not prefixes of longer messages.
 * A new envelope, prompt or same-column output ends an indented user block.
 * Whitespace is compared only after retaining boundaries and quote indentation. */
function countEnvelopeOccurrences(transcript: string, expected: string, promptClass: string): number {
  const promptPrefix = new RegExp(`^[${promptClass}]\\s+`);
  const promptBoundary = new RegExp(`^[${promptClass}](?:\\s|$)`);
  const lines = transcript.split("\n");
  let count = 0;
  let block: string[] | null = null;
  let blockIndent = 0;
  let blockPrompted = false;
  let inAgentOutput = false;
  const finish = () => {
    if (block?.join("\n").replace(/\s+/g, " ").trim() === expected) count++;
    block = null;
  };
  const leadingWhitespace = (text: string): string => /^[ \t]*/.exec(text)?.[0] ?? "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const indent = leadingWhitespace(line).length;
    const prompted = promptPrefix.test(line.slice(indent));
    const header = line.slice(indent).replace(promptPrefix, "");
    const atBoundary = (!block && !inAgentOutput) || indent <= blockIndent;
    const candidate = normalizeVerificationText([header, ...lines.slice(i + 1, i + 5)].join("\n"));
    const envelopeHeader = /^From: [^\n]+\nTo: [^\n]+\n(?:Sent: [^\n]+\n)?---\n/.test(candidate);
    if (atBoundary && envelopeHeader && (!inAgentOutput || prompted)) {
      finish();
      block = [header];
      blockIndent = indent;
      // Flat historical captures have no role columns; retain whole-block
      // equality there instead of treating their own header/body as output.
      blockPrompted = prompted && leadingWhitespace(lines[i + 1] ?? "").length > indent;
      inAgentOutput = false;
    } else if (atBoundary && blockPrompted && line.trim().length > 0) {
      // Any nonblank boundary line is outside an indented user block. Deeper
      // quotes stay in the body, and blank separators do not change its text.
      finish();
      inAgentOutput = true;
    } else if (atBoundary && promptBoundary.test(line.slice(indent))) {
      finish();
    } else if (block) {
      block.push(line);
    }
  }
  finish();
  return count;
}

/** The last prompt marker owns the current input region. Never count it or its
 * continuation lines as submitted transcript, in either capture. If a capture
 * ends at a historical prompt with no later input marker, leave it unconfirmed. */
function verificationTranscript(content: string | null, promptClass: string): string {
  const leadingWhitespace = (text: string): string => /^[ \t]*/.exec(text)?.[0] ?? "";
  const indentedPrompt = new RegExp(`^([ \\t]*)[${promptClass}]`);
  const lines = (content ?? "").replace(/\r\n/g, "\n").split("\n");
  let inputAt = findComposerInputLineIndex(lines, promptClass);
  if (inputAt >= 0) {
    let indent = leadingWhitespace(lines[inputAt] ?? "").length;
    // Claude indents draft continuation lines. A quoted prompt on one of them
    // belongs to the enclosing input, not a new transcript/composer boundary.
    for (let i = inputAt - 1; i >= 0; i--) {
      const line = lines[i];
      if (line === undefined) continue;
      const prompt = indentedPrompt.exec(line);
      const promptIndent = prompt?.[1];
      if (promptIndent !== undefined && promptIndent.length < indent) {
        inputAt = i;
        indent = promptIndent.length;
      }
    }
  }
  // A visible framed composer starts at its upper rule, not its prompt.
  // Keep quoted/indented rules in the message; require a matching lower frame.
  if (inputAt > 0) {
    const indent = leadingWhitespace(lines[inputAt] ?? "");
    const frame = (line: string) => line.startsWith(indent) &&
      /^─{3,}(?: .+ ─+)?$/.test(line.slice(indent.length).trimEnd());
    const upperLine = lines[inputAt - 1];
    if (upperLine !== undefined && frame(upperLine) && lines.slice(inputAt + 1).some(frame)) inputAt--;
  }
  return (inputAt < 0 ? lines : lines.slice(0, inputAt)).join("\n");
}

/** Map a resolved fan-out target + its recipient list → the EnvelopeScope (ruling 03c35295). The
 *  transport knows the target shape + resolved seats, so it builds the honest scale daemon-side:
 *  DM / multi (full list) / rig- or pod-scoped broadcast (with seat count) / topology. */
export function scopeForTarget(target: TargetSpec, recipients: string[]): EnvelopeScope {
  if ("session" in target) return { kind: "dm" };
  if ("sessions" in target) return { kind: "multi", recipients };
  if ("rig" in target && !("pod" in target)) return { kind: "rig-broadcast", rig: target.rig, seats: recipients.length };
  if ("pod" in target) return { kind: "rig-broadcast", rig: target.rig ? `${target.rig}/${target.pod}` : target.pod, seats: recipients.length };
  return { kind: "topology" }; // { global: true }
}

export type TargetSpec =
  | { session: string }
  // OPR.0.4.3.30 — explicit multi-recipient list (`rig send --to a,b`). Resolved via
  // resolveByList (each name through the single-name resolver, so ambiguity/not-found are
  // reported honestly against the exact seat).
  | { sessions: string[] }
  | { rig: string }
  | { pod: string; rig?: string | undefined }
  | { global: true };

export type ResolveResult =
  | { ok: true; sessions: { sessionName: string; rigName: string; nodeLogicalId: LogicalId }[] }
  | { ok: false; code: "not_found" | "ambiguous" | "unavailable"; error: string };

/** The existing submit-only identity check, also used to inspect startup's own paste.
 * A false result is no matching staged evidence, not proof of model consumption. */
export function hasExpectedStagedText(pane: string | null, expected: string, runtime: string | null = null): boolean {
  const norm = (s: string) => s.replace(/\s+/g, "");
  // The composer glyph set is scoped to the runtime when known: a Claude draft's
  // continuation line can start with a Codex glyph, and taking that line as the
  // input marker would misread the staged text. Unknown runtimes keep the union.
  const promptClass = composerPromptClassForRuntime(runtime);
  // Round-2 (r2 HIGH-1): the evidence must be the CURRENT ACTIVE INPUT and must identify
  // THIS piece — stale scrollback can carry an old placeholder while a LATER interactive
  // prompt owns the input, and an Enter there approves the prompt. So:
  //   1. Only the pane's LAST input-marker line counts (the current input; everything above
  //      is history).
  //   2. A numbered-option line (`❯ 1. …`, `› 1.Yes`) is a PROMPT SELECTION, never staged
  //      input: refuse.
  //   3. A pasted-text placeholder is identity-qualified: "[Pasted text #N +X lines]" counts
  //      only when X matches the expected piece's own line count (±1 for a trailing newline).
  //      More than one placeholder is COALESCED staging (several pieces, one Enter): refuse.
  //   4. Otherwise the line must carry the content's own head (24 normalized chars — a short
  //      paste renders inline, possibly truncated).
  const paneLines = (pane ?? "").split("\n");
  const currentInputAt = findComposerInputLineIndex(paneLines, promptClass);
  let stagedEvidence = false;
  if (currentInputAt >= 0) {
    // Unknown runtime: a composer block that mixes glyph kinds has no runtime to
    // say which line is live, so fail closed exactly as the pre-union check did.
    if (composerPromptIsAmbiguous(paneLines, currentInputAt, promptClass)) return false;
    const rawInputLine = paneLines[currentInputAt];
    if (rawInputLine === undefined) return false;
    const inputLine = rawInputLine.trimStart();
    // The region is the last composer-marker line through the input box's closing separator
    // (a box-drawing line) or pane end — wrapped input continues below the marker; everything
    // ABOVE the marker is history and everything below the separator is hint-bar chrome.
    let regionEnd = paneLines.length;
    for (let i = currentInputAt + 1; i < paneLines.length; i++) {
      const t = (paneLines[i] ?? "").trim();
      if (t.length >= 10 && /^[─═-]+$/.test(t)) { regionEnd = i; break; }
    }
    const region = paneLines.slice(currentInputAt, regionEnd).join("\n");
    if (!composerSelectionPrefixPattern(promptClass).test(inputLine)) {
      // Round-3 (r2 R2 HIGH-1, specimen-pinned): Claude renders ONE staged piece as MANY
      // placeholders whose displayed counts are SEGMENT sizes (sum ≤ source lines), followed
      // by the piece's own literal tail wrapped across pane lines — and the placeholder
      // tokens themselves wrap. So: collapse wrapping, then
      //   IDENTITY  — the literal residual (region minus tokens minus hint chrome) must be a
      //               CONTIGUOUS substring of the piece: the visible words are the piece's
      //               words. Foreign residual (another piece, stale content) refuses.
      //   SANITY    — the segment-count sum must not exceed the piece's own line count
      //               (small slack), and with NO residual anchor must reach at least 60% of
      //               it — a bare unrelated placeholder cannot masquerade as this piece.
      const placeholderRe = /\[Pasted text #\d+ \+(\d+) lines\]/g;
      const regionFlat = region.replace(/\s+/g, " ");
      const counts = [...regionFlat.matchAll(placeholderRe)].map((m) => Number(m[1]));
      if (counts.length === 0) {
        const head = norm(expected).slice(0, 24);
        stagedEvidence = head.length > 0 && norm(region).includes(head);
      } else {
        // Round-4 (r2 R3 HIGH-1): identity is the rendering's own structure, specimen-proven —
        // the placeholders are the piece's HEAD chunks and the literal residual is the piece's
        // normalized SUFFIX (524 chars in the preserved capture). Size similarity and short
        // shared phrases are NOT identity: with no residual, or one under 48 normalized chars,
        // or one that is not the piece's own suffix, FAIL CLOSED — the TUI did not expose
        // enough content to identify the staged state, and a bare Enter is never guessed.
        const chrome = /paste again to expand|ctrl\+g to edit( in Vim)?/gi;
        const residual = stripComposerPromptGlyph(norm(regionFlat.replace(placeholderRe, "").replace(chrome, "")), promptClass);
        const pieceNorm = norm(expected);
        const sum = counts.reduce((a, b) => a + b, 0);
        // Round-5 (r2 R4 HIGH-1): the suffix anchor is JOINED to the opaque prefix. The
        // placeholder sum identifies the hidden SOURCE BOUNDARY immediately before the
        // visible suffix (specimen: sum 130 = the residual begins after exactly 130 of the
        // piece's 142 source newlines). Compute the boundary from the piece bytes — the
        // number of leading source lines whose normalized text the residual does NOT cover —
        // and require the sum to EQUAL it exactly (round-6, r2 R5: both separately staged
        // preserved pieces are exact — 130=130 and 82=82; a tolerance was unsupported by the
        // renderer evidence). A matched suffix with a non-matching sum is a truncated or
        // wrong prefix: refuse.
        let boundary = -1;
        if (residual.length >= 48 && pieceNorm.endsWith(residual)) {
          const srcLines = expected.split("\n");
          let acc = 0;
          boundary = 0;
          for (let i = srcLines.length - 1; i >= 0; i--) {
            acc += norm(srcLines[i] ?? "").length;
            if (acc >= residual.length) { boundary = i; break; }
          }
        }
        stagedEvidence = boundary >= 0 && sum === boundary;
      }
    }
  }
  return stagedEvidence;
}

/** An interaction may consume its answer immediately. Only add Enter when the
 * complete answer is still visible in a bounded current text input, never a
 * numbered choice or a partial prefix. Unknown rendering is not consumption. */
function promptAnswerStaged(pane: string | null, answer: string, runtime: string | null): boolean {
  if (!pane || !answer.trim() || PROMPT_ANSWER_FORBIDDEN_RE.test(answer)) return false;
  // Fail closed for an unknown runtime: with no scoped glyph set there is no way to
  // say which prompt line is the live input (the pre-shared-matcher check did the same).
  if (runtime !== "codex" && runtime !== "claude-code") return false;
  const promptClass = composerPromptClassForRuntime(runtime);
  const lines = pane.split("\n");
  // Only the LAST prompt line of this runtime's glyph set can be the current input;
  // everything above it is transcript history, and another harness's glyph is not ours.
  const inputIndex = findComposerInputLineIndex(lines, promptClass);
  const rawInput = inputIndex >= 0 ? lines[inputIndex] : undefined;
  if (rawInput === undefined) return false;
  const input = rawInput.trimStart();
  // A numbered choice (`.` or `)`), e.g. `» 1)` or `❯ 1.`, is a menu selection, never the answer.
  if (composerNumberedChoicePattern(promptClass).test(input)) return false;
  // Where the input ends: Codex closes the composer on a blank line, Claude Code on a rule line.
  const end = lines.findIndex((line, index) => index > inputIndex && (runtime === "codex"
    ? line.trim() === "" : /^[─═-]{10,}$/.test(line.trim())));
  return end > inputIndex && lines.slice(inputIndex, end).join("\n").trimStart().slice(1).trim() === answer.trim();
}

export const HANDED_TO_PUMP = "handed_to_pump";
/** One limit, the held-message quota's: a row is stored, and a pumped one is retried until it arrives. */
export const MESSAGE_MAX_BYTES: number = 1024 * 1024;

/** `!cmd` runs in a Codex composer with no hook (s0 M7), so no gate records it and each resend would run it again. It stays a single send. */
function startsLikeShellEscape(text: string): boolean {
  return /^\s*!/.test(text);
}

/** Ids a gate marker can carry (`NATIVE_MARKER_RE`). */
const MARKABLE_ID = /^[A-Za-z0-9._:-]+$/;

/** What the pump carries. Not: an Enter with no text, a person's answer to a prompt, a Command, a row the caller settles itself, an id no
 *  marker can carry, and a send with a closure on it (`/compact`'s lease check, startup's submit check), since a closure cannot sit on a
 *  durable row. Slash text is a Command by its text, whatever class it came with: it fires no hook, so no gate can ever record it, and it
 *  is confirmed by its effect (M10). */
function isPumpMessage(text: string, opts?: SendOpts): boolean {
  return !opts?.submitOnly && !opts?.dangerouslyInteract && !opts?.ownsOutboxRow && opts?.messageClass !== "command" && !opts?.beforeWrite && !opts?.onStartupMismatch
    && !startsLikeCommand(text) && !startsLikeShellEscape(text) && (opts?.deliveryId === undefined || MARKABLE_ID.test(opts.deliveryId));
}

/** Text a retry can repeat at all, for a route that must answer before it commits. */
export function isPumpableText(text: string): boolean {
  return isPumpMessage(text) && !containsPasteTerminator(text) && splitMarkedBlock(text).text.trim() !== "";
}

export interface SendOpts {
  /** workspaces-eb1z.1: supersede this sender's earlier messages to the seat with the same key that have not departed. Honoured only where the
   *  message pump takes the message; any other path refuses the send (`replace_key_unsupported`) rather than ignore the key. */
  replaceKey?: ReplaceKey;
  /** Internal: a bound far accept persists this node even if the seat changes while committing. */
  admissionNodeId?: NodeId;
  /** Internal: a replay may type only into the node whose identity it checked. */
  expectedNodeId?: NodeId | undefined;
  /** Internal managed lifecycle prerequisite; never accepted from HTTP send options. */
  beforeWrite?: () => void;
  /** Stable caller request ID, reused for readback after transport uncertainty. */
  deliveryId?: string | undefined;
  /** Internal daemon-only authority token for reserved deliveryId prefixes (F226); never client-supplied. */
  daemonIdAuthority?: DaemonOutboxIdAuthority | undefined;
  /** workspaces-43k2.77 (F232): optional cross-host origin claim framed inside SessionTransport.send. */
  origin?: RawArrivalOrigin | null | undefined;
  /** workspaces-43k2.77 (F232): optional host directory override for cross-host arrival framing. */
  hosts?: HostDirectory | undefined;
  /** workspaces-43k2.77 (F232): optional local host display name override when selfHostId is unset. */
  localHost?: string | undefined;
  /** workspaces-43k2.77 (F232): optional OS username override for non-seat display attribution. */
  osUser?: string | null | undefined;
  /** workspaces-43k2.77 (F232): configured operator label used when restamping non-seat envelopes. */
  operatorLabel?: string | null | undefined;
  /** workspaces-43k2.77 (F226): optional callback notified with the assigned message id (caller-supplied or daemon-minted). */
  onAssignedId?: ((id: string) => void) | undefined;
  auditPointer?: string | undefined;
  /** Internal queue seam: already committed original members, never client-supplied. */
  committedOutboxIds?: string[] | undefined;
  /** Internal: this send IS the pump's attempt, so it is not handed to the pump. Never client-supplied. */
  pumpAttempt?: boolean;
  pumpCustody?: PumpCustody;
  /** Internal: the caller writes this send's outbox row itself (the /send and /broadcast routes, the deadline sweeper's fallback),
   *  so the transport does not record an unconfirmed hc send for it. Every other send that ends unconfirmed on an hc seat is recorded
   *  here, `indeterminate` with its pending record, so a sweep can settle it and `rig health` can name it. Never client-supplied. */
  ownsOutboxRow?: boolean;
  /** Internal: this caller rebuilds its text per attempt (a stamp, a clock), so a row already under `deliveryId` wins over `text`:
   *  every attempt carries the first body. Without it, a different body under an id is `delivery_identity_conflict`. Never client-supplied. */
  freezeBody?: boolean;
  /** Internal: this caller retries a refused attempt itself and reads the open row as "not settled yet", so a refusal leaves the row
   *  open rather than `failed`. Never client-supplied. */
  keepRowOpenOnRefusal?: boolean;
  /** Internal: how this message is carried (default content). Never client-supplied. */
  messageClass?: SeatMessageClass;
  /** Internal: the delivery lane, when the class's default is not it. Never client-supplied. */
  lane?: SeatMessageLane;
  /** Internal: the occupant a lifecycle message is bound to. Never client-supplied. */
  occupantGeneration?: string | null;
  /** The sender's priority for a seat the pump serves: `urgent` may go ahead of unattempted routine messages. Absent: routine.
   *  A seat the pump does not serve has no pump to read it, and its send is unchanged. */
  urgency?: SeatMessageUrgency;
  verify?: boolean | undefined;
  force?: boolean | undefined;
  waitForIdleMs?: number | undefined;
  /** Internal, hc seats only: a string the delivered text carries and nothing else does. Found on the screen it proves a
   *  landing (see HcDelivery), so a send whose reply was lost can be settled without a resend. Never client-supplied. */
  deliveryToken?: string;
  /** Internal #1084 seam: a lease-free idle wait already completed in send()
   *  before the serial lease; sendUnguarded consumes this evidence instead of
   *  waiting again, then re-checks readiness just before typing. Never
   *  client-supplied. */
  preWaitedIdle?: { activity: AgentActivity; waitedMs: number; attempts: number; deadlineAt: number };
  /** Internal #1084 seam: the delivery-guard target bound before the
   *  lease-free wait; the leased send refuses with guard_target_changed when
   *  the seat changed hands meanwhile. Never client-supplied. */
  preWaitBound?: GuardTarget;
  /** Internal, with `waitForIdleMs`: decide idle from a live pane read only. A runtime hook can't
   *  authorize the send (a hook saying the seat waits on a person still refuses). For a caller whose
   *  latest hook may predate the state that matters, such as a post-compact drain whose newest hook
   *  can be the Stop from before /compact. */
  readinessFromPaneOnly?: boolean;
  // OPR.0.4.1.10 — interactive-prompt / permission guard.
  // `dangerouslyInteract` is the ONLY override of the prompt/permission guard (force does NOT bypass
  // it). It requires `reason` and writes an auditable `transport.prompt_override` record before the
  // send. `actorSession` is the caller identity recorded in that audit. (`--raw` is purely a CLI-side
  // envelope concern — the daemon guard behaves identically for raw and wrapped text.)
  dangerouslyInteract?: boolean | undefined;
  /** Internal (native comms step 3): the deadline sweeper's fallback, which must take the tmux path. Never client-supplied. */
  forceTmux?: boolean;
  /** Internal ownership of this attempt's rows; never accepted from an API request. */
  deliveryCustody?: DeliveryCustody | undefined;
  reason?: string | undefined;
  actorSession?: string | null | undefined;
  /** workspaces-utzs: non-seat sender display attribution (e.g. `shell:openrig-23:on:stu`). Recorded on
   *  outbox_entries/seat_messages and rendered in Claude native `from-name` when `actorSession` is null,
   *  while `actorSession` stays null so audit, provenance, and routing remain strictly honest. */
  senderDisplay?: string | null;
  // GHOST-STAGE (h): the envelope's compose stamp (ISO), threaded to send() so the WRITE-moment
  // delivered-latency calc can measure how long the message waited. Absent ⇒ no delivered segment.
  stampISO?: string;
  // Mechanics-gate fix (desk ruling d9b3989a): press Enter WITHOUT typing — the single submit
  // retry for text that was pasted but never accepted by the target TUI. Safe by construction:
  // requires `expectedStagedText`, and the pane must actually contain it before the Enter lands —
  // a bare Enter at anything else (e.g. a permission prompt) is refused as staged_mismatch. The
  // caller's `text` argument must be empty in this mode.
  submitOnly?: boolean | undefined;
  expectedStagedText?: string | undefined;
  /** Internal startup caller needs a bounded view of an expanded multiline composer. */
  submitOnlyCaptureLines?: 50 | 200;
  /** Internal startup only: require complete visible composer identity before Enter. */
  requireFullStagedText?: boolean;
  /** Internal, synchronous diagnostics sink. Exceptions never affect transport. */
  onStartupMismatch?: (evidence: StartupSubmissionEvidence) => void;
  /** Round-2 (r2 HIGH-1): the walked piece's own line count — placeholder identity. A large paste
   *  renders as "[Pasted text #N +X lines]"; X must match this count for the placeholder to count
   *  as evidence of THIS piece. */
  expectedStagedLineCount?: number | undefined;
}

/** workspaces-43k2.77 (F226): Admit a deliveryId at the SessionTransport boundary.
 *  IDs accompanied by a branded DaemonOutboxIdAuthority minted for that exact ID, or backed by
 *  branded DeliveryCustody/PumpCustody, pass; plain caller strings under daemon-reserved prefixes are refused. */
function admitTransportDeliveryId(
  opts?: Pick<SendOpts, "deliveryId" | "daemonIdAuthority" | "deliveryCustody" | "pumpCustody">,
): { ok: true } | { ok: false; error: string } {
  const id = opts?.deliveryId;
  if (id === undefined) return { ok: true };
  if (isDaemonOutboxIdAuthorized(id, opts?.daemonIdAuthority)) return { ok: true };
  if (admitCallerOutboxId(id) === "reserved") {
    const heldByCustody = opts?.deliveryCustody?.ids.includes(id) === true
      || opts?.pumpCustody?.ids.includes(messageId(id)) === true;
    if (!heldByCustody) {
      return {
        ok: false,
        error: `deliveryId may not start with a daemon-reserved prefix (${DAEMON_OUTBOX_ID_PREFIXES.join(", ")}). No text was sent.`,
      };
    }
  }
  return { ok: true };
}

/** Prompt interaction cannot simultaneously wait for an idle prompt. */
export function interactionWaitRefusal(opts?: Pick<SendOpts, "dangerouslyInteract" | "waitForIdleMs">): { ok: false; reason: "invalid_dangerously_interact"; error: string } | null {
  return opts?.dangerouslyInteract && opts.waitForIdleMs !== undefined
    ? { ok: false, reason: "invalid_dangerously_interact", error: "--dangerously-interact cannot be combined with --wait-for-idle. No text was sent." }
    : null;
}

/** The reason this attempt may reach a transport. The fallback's authority
 * is the native sweeper's failed/native_unconfirmed transition. */
type AttemptAuthority =
  | { kind: "claimed"; custody: DeliveryCustody }
  | { kind: "pump"; custody: PumpCustody }
  | { kind: "native-fallback" | "interaction" | "legacy-no-table" };

// OPR.0.4.3.30 — options for the fan-out path (`broadcast()`). Superset of SendOpts.
// `envelopeSender`, when set, makes the fan-out wrap EACH recipient's text in its own
// From/To pane envelope (byte-identical to single-send CLI wrapping via wrapPaneEnvelope),
// so a multi/pod/rig `rig send` gives each seat its own `To:` header. Absent for
// `rig broadcast` (raw-to-all, unchanged) and for the CLI --raw / --dangerously-interact paths.
export interface BroadcastOpts extends SendOpts {
  envelopeSender?: string | undefined;
  /** workspaces-43k2.77 (F232): true when the caller requests per-recipient enveloping; for an unauthenticated
   *  sender (`!actorSession`), `broadcast()` builds the sanitized non-seat envelope lines in the domain. */
  enveloped?: boolean | undefined;
  /** workspaces-utzs: non-seat From and closing reply lines for an enveloped fan-out with no seat actor. */
  nonSeatEnvelope?: { fromLine: string; replyLine: string } | undefined;
  // stampISO (ruling 03c35295: the transport ISO stamp, computed ONCE at send-time, injectable for
  // deterministic tests) now lives on the base SendOpts — (h) send() reads it for delivered-latency.
}

export interface SendResult {
  /** workspaces-eb1z.1: what the send's replace key superseded, and what it left alone and why. Absent when it carried none. */
  supersession?: Supersession;
  ok: boolean;
  /** Native comms step 3: `native` when the text went to the seat's inbox socket (absent: the tmux path). `hc`: the
   *  seat is on herdr-core. */
  path?: "native" | "hc";
  /** hc seats: set with `delivery_outcome_unknown` and `waiting_on_person`, which mean the text may still arrive (or
   *  already has): never resend, verify with this record. Stored on the outbox row by the label. */
  hcPending?: HcPendingSend;
  sessionName: string;
  verified?: boolean;
  /** Audited prompt answer: consumers must never automatically retry Enter.
   * Neither value establishes model consumption. Absent for ordinary sends. */
  promptInteraction?: "enter-sent" | "unverified";
  /**
   * OPR.99.0.6.3 — honest delivery-outcome vocabulary (additive; `verified`
   * keeps its exact semantics for existing parsers). Three distinguishable
   * states, mirroring the restore honest-outcome style:
   * - `delivered`: text + Enter landed AND the post-send capture re-confirmed
   *   the snippet (the strong positive; was `Verified: yes`).
   * - `rendered-unconfirmed`: text + Enter BOTH succeeded (the message landed)
   *   but the post-send capture raced a TUI redraw and could not re-confirm
   *   the snippet. Landed-but-unconfirmable, NOT a failure — confirm with
   *   `rig capture` if it matters. (Was collapsed into `Verified: no`.)
   *   For a prompt answer, `promptInteraction: "unverified"` means input was
   *   sent without added Enter; the prompt may already have consumed it.
   * - `failed`: the transport itself failed (paste or Enter did not land) —
   *   set on the send_failed / submit_failed returns for vocabulary symmetry;
   *   their `ok:false` + HTTP mapping is unchanged.
   */
  outcome?: "delivered" | "rendered-unconfirmed" | "failed" | "retained";
  outboxIds?: string[];
  warning?: string;
  error?: string;
  reason?: string;
  /** Set on the submit-only (bare Enter) mode's success — no text was typed. */
  submitOnly?: boolean;
  activity?: AgentActivity;
  /** OF-267 — on a pump hand-off ("Accepted, not yet received"): what the seat's newest runtime hook supports saying about busy or idle. */
  seatPosture?: SeatPosture;
  /** OF-278: on a pump hand-off, the messages already waiting for the seat (this one included), when that is a wait worth saying. */
  heldMessages?: HeldMessages;
  /** workspaces-e3915: on a pump hand-off, when the seat's head message is held in its native queue (`native_queued`) with its age. */
  nativeQueued?: NativeQueuedHead;
  waitedMs?: number;
  attempts?: number;
  sent?: boolean;
}

export interface CaptureResult {
  ok: boolean;
  sessionName: string;
  content?: string;
  lines?: number;
  error?: string;
  reason?: string;
}

export interface BroadcastResult {
  total: number;
  sent: number;
  retained?: number;
  failed: number;
  results: SendResult[];
}

interface SessionTransportDeps {
  /** Optional during the transport port migration; absent history refuses the archived-seat lookup. */
  seatHistory: SeatHistory;
  seatInventoryFacts: SeatInventoryFacts;
  /** Where the transport records that tmux positively reported a seat's session absent (workspaces-pocg.10.5.4). The record runs after the probe's await, never inside a transaction. */
  seatWriter: SeatWriter;
  /** The outbox row's two lifecycles (workspaces-pocg.9 U11a-3): injected, never built here from `db`; both must write on `db` (checked at construction). */
  outboxPorts: OutboxPorts;
  rigRepo: RigRepository;
  sessionRecords: SessionRecords;
  tmuxAdapter: SessionTransportTerminal;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind"> & Partial<Pick<HostEnvironment, "environment">>;
  agentActivityStore?: AgentActivityStore;
  /** Native comms step 3: when present, eligible daemon/agent messages to Claude seats go to the seat's inbox socket. */
  nativeInbox?: ClaudeNativeInbox;
  // OPR.0.4.1.10 — required only for the --dangerously-interact audit path. When absent, a dangerous
  // override fails closed (refuses) rather than sending unaudited. Non-danger sends never need it.
  eventBus?: EventBus;
  clock: Clock;
  wallClock: Clock;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic clock for waitForIdle deadlines. */
  waitClock: MonotonicClock;
  /** Deadline timer for racing one readiness observation (default: setTimeout/clearTimeout). Test seam (workspaces-94097). */
  scheduleDeadline?: ((ms: number, onExpire: () => void) => () => void) | undefined;
  waitForIdlePollMs?: number;
  // OPR.0.4.1.10 — send-readiness freshness override (default SEND_READINESS_FRESHNESS_MS). Test seam.
  sendReadinessFreshnessMs?: number;
  slowOpRecorder?: SlowOperationInstrumentation | undefined;
  activityEndpointFile?: () => { baseUrl: string } | null;
  /** S01/S02 P2: optional read-only capture observer. Absent by default (no activation). */
  captureObserver?: CaptureObserverSink | undefined;
  listProcesses?: NativeProcessLister | undefined;
  /** A runner-hosted seat's own send readiness. Startup wires
   *  it in startup.ts as `runnerSendReadinessFromAdapters(adapterMap)`. Absent = no runtime answers (today).
   *  The transport asks only a runtime the source declares, and believes an answer only while the pane's
   *  foreground is observed and is not a shell. */
  runnerSendReadiness?: RunnerSendReadinessSource;
  /** workspaces-ca02.9: the store's own code for a failure it raised (SQLITE_BUSY ...), named by the store's adapter; null for
   *  anything else. A send refused by a throw before delivery shows it as the reason, and nothing in the domain compares it.
   *  The SQLite composition (composeSessionTransport) wires it. Absent: a store failure is guard_unavailable. */
  storeFailureCode?: ((error: unknown) => string | null) | undefined;
  /** Runtime-dispatched framed composer parser port wired in startup.ts via `paneComposerParsersFromAdapters(runtimeAdapterMap)`. */
  paneComposerParsers?: RuntimePaneComposerParsers;
  /** hc cutover: delivery to seats whose binding is `hc`. Absent = the tmux-shaped calls, as before the switch; tmux
   *  seats never use it. */
  hcDelivery?: HcSeatDelivery;
  /** OF-267 (B): a Pi seat's herdr-core terminal status, to tell a silent tool call from a lost turn in the "not yet received" answer. */
  seatTerminalStatus?: SeatTerminalStatusReader;
  /** workspaces-o9o.31: a Codex seat's open tool calls, from its rollout (Codex relays no tool hook). Absent = no tool shown for Codex. */
  codexOpenCalls?: SeatOpenCallsSource;
}

/** What the transport needs to write to an hc seat: HcDelivery. One call is paste and submit as one `terminal.send`,
 *  and its outcome says whether a retry could double the text. */
export interface HcSeatDelivery {
  deliver(seat: string, text: string, options?: { token?: string; beforeInput?: () => void }): Promise<HcDeliveryOutcome>;
}

/** Runner-sourced unknowns that mean the seam could not confirm its authority (the runner's answer threw,
 *  or the pane's foreground is a shell or cannot be read). Unreadable authority is an outage, never open:
 *  these refuse on the default path too, where any other unknown proceeds with an advisory. */
const RUNNER_SEAM_FAILURES: ReadonlySet<string> = new Set([
  "runner_not_foreground", "runner_foreground_unobserved", "runner_readiness_unavailable", RUNNER_STARTING_REASON,
]);

/** OF-148: the refusal while a runner's pane editor holds a bracketed paste whose closing marker never arrived. In that
 *  state the editor keeps Ctrl-C and Enter as pasted text, so text sent now would be swallowed into the paste or torn.
 *  Like every runner-sourced needs_input, no override applies (--dangerously-interact sends unbracketed input, which
 *  the open paste would swallow as well). The remedy is the one the runner prints on its own pane. */
function pasteOpenRefusal(sessionName: string): string {
  const ctrlC = "clears the line and aborts the current turn";
  return `Refused: '${sessionName}' has a paste still open in its runner (the paste's end marker never arrived, so Ctrl-C and Enter are pasted text and a message sent now would be swallowed or torn). Close it in the seat's pane: type Esc then [201~ (or paste anything), then Ctrl-C ${ctrlC}. No override applies. No text was sent.`;
}

/** OF-153: the refusal while a runner's editor line holds text from a lost paste that was recovered but not cleared. A
 *  message sent now would be pasted after it and submitted with it. Like every runner-sourced needs_input, no override
 *  applies. The remedy is Ctrl-C in the seat's pane, worded per runtime as for an open paste. */
function pasteLeftoverRefusal(sessionName: string): string {
  const ctrlC = "clears the line and aborts the current turn";
  return `Refused: '${sessionName}' has text left on its runner's input line from a paste that had been stuck open (a message sent now would be appended to it and submitted with it). In the seat's pane, Ctrl-C ${ctrlC} (so does editing it empty). No override applies. No text was sent.`;
}

/** OF-148: the refusal for text that carries a bracketed-paste end sequence (`ESC[201~`, or its 8-bit CSI form). tmux frames
 *  every ordinary send as a bracketed paste and does not touch what is inside, so such text would close the paste early
 *  and the rest would arrive as typed keys (a shell runs it on the next Enter). A refusal, not a strip: the sender
 *  learns the text was not what they meant to send, and nothing is changed behind their back. */
const PASTE_TERMINATOR_REFUSAL_REASON = "paste_terminator_in_text";
function pasteTerminatorRefusal(sessionName: string): SendResult {
  return {
    ok: false,
    sessionName,
    sent: false,
    reason: PASTE_TERMINATOR_REFUSAL_REASON,
    error: `Refused: the text contains a terminal paste-end sequence (ESC[201~, or its 8-bit form), which would close the paste early and let the rest of the message arrive as typed keys. Remove the sequence from the text and send again (a message is prose; to share raw terminal output, save it to a file and send the path). No text was sent.`,
  };
}

/** The refusal for positive needs-input evidence. A runner-sourced one never offers the prompt override: a
 *  runner-hosted seat takes only bracketed input, and what holds it is the runner's, not a picker's. */
function needsInputRefusal(sessionName: string, readiness: AgentActivity): string {
  if (readiness.evidenceSource === "runner_sidecar" && readiness.reason === RUNNER_PASTE_OPEN_REASON) {
    return pasteOpenRefusal(sessionName);
  }
  if (readiness.evidenceSource === "runner_sidecar" && readiness.reason === RUNNER_PASTE_LEFTOVER_REASON) {
    return pasteLeftoverRefusal(sessionName);
  }
  if (readiness.evidenceSource === "runner_sidecar") {
    return `Refused: '${sessionName}' reports ${readiness.reason} from its runner. A runner-hosted seat never takes unbracketed input, so no override applies; resolve what the runner is holding. No text was sent.`;
  }
  return `Refused: '${sessionName}' is at an interactive prompt (${readiness.reason}). A message must not select or approve it. To deliberately drive the prompt: ${setOff(`rig send ${shellWord(sessionName)} '<text>' --dangerously-interact --reason '<why>'`)}. No text was sent.`;
}

/** The result for an hc delivery that did not land, or null when it did. A send the core may still deliver is not a
 *  failure: it is `waiting_on_person` or `delivery_outcome_unknown`, both `ok: false` only because nothing is confirmed,
 *  both carrying the pending record, and both worded so that no reader resends. Reasons reuse the tmux vocabulary where
 *  the meaning is the same, so the route's status map and the callers' branches keep working. */
function hcRefusal(sessionName: string, outcome: HcDeliveryOutcome, evidence: Pick<SendResult, "activity" | "waitedMs" | "attempts">): SendResult | null {
  if (outcome.state === "delivered") return null;
  const base = { ok: false, sessionName, path: "hc" as const, ...evidence };
  if (outcome.state === "waiting") {
    return { ...base, reason: "waiting_on_person", error: `Not failed: ${outcome.message}`, hcPending: outcome.pending };
  }
  if (outcome.state === "unknown") {
    return { ...base, reason: "delivery_outcome_unknown", error: `Delivery to '${sessionName}' is not confirmed: ${outcome.message}`, hcPending: outcome.pending };
  }
  const reason = ((): string => {
    switch (outcome.reason) {
      case "not_found": case "finished": return "session_missing";
      case "blocked": return "target_needs_input";
      case "core_unreachable": return "tmux_unavailable";
      case "guard_refused": return outcome.code;
      default: return "send_failed";
    }
  })();
  return { ...base, sent: false, reason, outcome: "failed", error: outcome.message };
}

interface ResolvedTarget { sessionName: string; rigName: string; nodeLogicalId: LogicalId; }

/** How a wait for an idle seat ended: idle, or not, with the last activity read, the time waited and the attempts made. */
export type IdleWaitOutcome =
  | { ok: true; activity: AgentActivity; waitedMs: number; attempts: number }
  | { ok: false; reason: string; error: string; activity: AgentActivity; waitedMs: number; attempts: number };

export class SessionTransport {
  private readonly seatInventoryFacts: SeatInventoryFacts;
  private readonly outboxPorts: OutboxPorts;
  private readonly sessionNames: SessionNameLookup;
  private readonly seatWriter: SeatWriter;
  private rigRepo: RigRepository;
  private sessionRecords: SessionRecords;
  private tmuxAdapter: SessionTransportTerminal;
  private host: Pick<HostEnvironment, "hostKind"> & Partial<Pick<HostEnvironment, "environment">>;
  private agentActivityStore: AgentActivityStore | undefined;
  private nativeInbox: ClaudeNativeInbox | undefined;
  private eventBus: EventBus | undefined;
  private readonly clock: Clock;
  private readonly wallClock: Clock;
  private now(): Date { return new Date(this.clock.now()); }
  private sleep: (ms: number) => Promise<void>;
  private readonly waitClock: MonotonicClock;
  private readonly scheduleDeadline: (ms: number, onExpire: () => void) => () => void;
  private waitForIdlePollMs: number;
  private sendReadinessFreshnessMs: number;
  private slowOpRecorder: SlowOperationInstrumentation | undefined;
  private activityEndpointFile: () => { baseUrl: string } | null;
  private captureObserver: CaptureObserverSink | undefined;
  private listProcesses: NativeProcessLister | undefined;
  private readonly seatHistory: SeatHistory | undefined;
  private runnerSendReadiness?: SessionTransportDeps["runnerSendReadiness"];
  private readonly storeFailureCode: SessionTransportDeps["storeFailureCode"];
  private paneComposerParsers: RuntimePaneComposerParsers | undefined;
  private hcDelivery: HcSeatDelivery | undefined;
  private seatTerminalStatus: SeatTerminalStatusReader | undefined;
  private codexOpenCalls: SeatOpenCallsSource | undefined;

  /** The outbox custody port this transport writes through, exposed for adapter-edge composition (workspaces-pocg.30 P2b). */
  get outbox(): OutboxCustody {
    return this.outboxPorts.outbox;
  }

  constructor(deps: SessionTransportDeps) {
    const sessionNames = deps.sessionRecords.sessionNameLookup;
    this.sessionNames = sessionNames;
    this.outboxPorts = deps.outboxPorts;
    this.seatInventoryFacts = deps.seatInventoryFacts;
    this.seatHistory = deps.seatHistory;
    this.seatWriter = deps.seatWriter;
    this.rigRepo = deps.rigRepo;
    this.sessionRecords = deps.sessionRecords;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.host = deps.host;
    this.agentActivityStore = deps.agentActivityStore;
    this.nativeInbox = deps.nativeInbox;
    this.eventBus = deps.eventBus;
    this.clock = deps.clock;
    this.wallClock = deps.wallClock;
    this.sleep = deps.sleep ?? delay;
    this.waitClock = deps.waitClock;
    this.scheduleDeadline = deps.scheduleDeadline ?? ((ms, onExpire) => {
      const timer = setTimeout(onExpire, ms);
      return () => { clearTimeout(timer); };
    });
    this.waitForIdlePollMs = deps.waitForIdlePollMs ?? 500;
    this.sendReadinessFreshnessMs = deps.sendReadinessFreshnessMs ?? SEND_READINESS_FRESHNESS_MS;
    this.slowOpRecorder = deps.slowOpRecorder;
    this.activityEndpointFile = deps.activityEndpointFile ?? (() => null);
    this.captureObserver = deps.captureObserver;
    this.listProcesses = deps.listProcesses;
    this.runnerSendReadiness = deps.runnerSendReadiness;
    this.storeFailureCode = deps.storeFailureCode;
    this.paneComposerParsers = deps.paneComposerParsers;
    this.hcDelivery = deps.hcDelivery;
    this.seatTerminalStatus = deps.seatTerminalStatus;
    this.codexOpenCalls = deps.codexOpenCalls;
  }

  /** Attach runtime-dispatched pane composer parsers after adapter-map assembly. */
  attachPaneComposerParsers(parsers: RuntimePaneComposerParsers): void {
    this.paneComposerParsers = parsers;
  }

  /** Freeze the registration and binding before asking tmux about this name. */
  private absenceProbeTarget(sessionName: string): SessionAbsenceTarget | undefined {
    // Only the seat that answers the name (live rig before archived) may be probed.
    const answering = this.sessionNames.latest(sessionName);
    if (!answering) return undefined;
    return this.sessionNames.absenceTarget(sessionName, answering.nodeId);
  }

  /** Positive tmux absence only; a delayed reply cannot describe a replacement. */
  private recordSessionMissingVerdict(target: SessionAbsenceTarget | undefined, observedAt: Instant): void {
    if (target?.pane == null) return;
    const current = this.absenceProbeTarget(target.sessionName);
    if (current?.sessionId !== target.sessionId || current.nodeId !== target.nodeId
      || current.pane !== target.pane) return;
    this.seatWriter.recordIdentityVerdict(seatId(target.rigId, target.logicalId), identityOfVerdict({
      nodeId: target.nodeId,
      verdict: "pane_missing",
      evidenceSource: "tmux_session",
      reason: "session_missing",
      evidence: { registeredPane: target.pane, observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: target.sessionName,
      observedAt,
    }));
  }

  private getSessionMeta(sessionName: string): {
    runtime: string | null; attachmentType: string | null; nodeId: NodeId | null; pane: string | null; occupant: string | null; resumeToken: string | null;
    rotation: ClaudeResumeRotation | null;
  } {
    // P2 reads the binding columns it already joins plus the same current-occupant subselect the
    // delivery guard uses; the shared session-name lookup chooses the live-first row.
    const latest = this.sessionNames.latest(sessionName);
    const row = latest ? this.sessionNames.deliveryMeta(latest.id) : undefined;

    return {
      runtime: row?.runtime ?? null,
      attachmentType: row?.attachmentType ?? null,
      nodeId: row?.nodeId ?? null,
      // The row may be a historical session of a node now bound elsewhere: only a
      // binding whose session IS this name labels pane/occupant; otherwise unknown.
      pane: row?.bindingSession === sessionName ? row.pane ?? null : null,
      occupant: row?.bindingSession === sessionName ? row.occupant ?? null : null,
      resumeToken: row?.resumeToken ?? null,
      rotation: row?.rotation ?? null,
    };
  }

  resolveSessions(target: TargetSpec): Promise<ResolveResult> {
    if ("session" in target) {
      return Promise.resolve(this.resolveBySessionName(target.session));
    }
    if ("sessions" in target) {
      return Promise.resolve(this.resolveByList(target.sessions));
    }
    if ("pod" in target) {
      return Promise.resolve(this.resolveByPod(target.pod, target.rig));
    }
    if ("global" in target) {
      return Promise.resolve(this.resolveGlobal());
    }
    return Promise.resolve(this.resolveByRig(target.rig));
  }

  private resolveGlobal(): ResolveResult {
    const allRigs = this.rigRepo.listRigs();
    if (allRigs.length === 0) {
      return { ok: false, code: "not_found", error: "No rigs found. Check status with: rig ps" };
    }
    const sessions: ResolvedTarget[] = [];
    const seenRigIds: Set<string> = new Set();
    for (const rig of allRigs) {
      if (seenRigIds.has(rig.id)) continue;
      seenRigIds.add(rig.id);
      sessions.push(...this.collectTransportTargetsForRig(rig.id, rig.name));
    }
    if (sessions.length === 0) {
      return { ok: false, code: "not_found", error: "No running sessions found. Check status with: rig ps" };
    }
    return { ok: true, sessions };
  }

  private resolveBySessionName(sessionName: string): ResolveResult {
    // Live rigs answer before archived ones (session-name lookup).
    const sessionRows = this.sessionNames.matches(sessionName);

    // The rows are newest first: the newest node holding the name answers, as in whoami.
    const answer = sessionRows[0];
    if (!answer) {
      return {
        ok: false,
        code: "not_found",
        error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      };
    }

    // OF-209 + workspaces-k5id (Jim, 2026-12-07 "Return at once"): the name is only an ARCHIVED rig's seat while a live rig
    // carries that rig name. Whether the live rig never had the seat or removed it (`rig remove` / `rig shrink`), no seat
    // answers there now: refuse, queue nothing, with the true reason.
    if (this.sessionNames.isNodeArchived(answer.nodeId)) {
      const history = this.seatHistory;
      if (!history) return { ok: false, code: "unavailable", error: "SessionTransport: seatHistory unavailable. Nothing was queued." };
      const liveRigs = history.liveRigsNamedBy(sessionName);
      const firstLiveRig = liveRigs[0];
      if (firstLiveRig) {
        const removedRig = liveRigs.find((rig) => history.rigHadSeat(rig.id, sessionName));
        return {
          ok: false,
          code: "not_found",
          error: removedRig
            ? `seat ${sessionName} was removed from rig ${removedRig.name}. Nothing was queued. Check seat names with: rig ps --nodes`
            : `no seat ${sessionName} in rig ${firstLiveRig.name} (only an archived rig of that name had it). Nothing was queued. Check seat names with: rig ps --nodes`,
        };
      }
    }

    // Distinct nodes are ambiguous even when they belong to the same rig.
    if (sessionNameNodeIds(sessionRows).length > 1) {
      return {
        ok: false,
        code: "ambiguous",
        error: renderSessionNameAmbiguity(sessionName, sessionRows, this.sessionNames.rigFacts(sessionRows)),
      };
    }

    const nodeRow = this.seatInventoryFacts.seatOfNode(answer.nodeId);
    const rig = nodeRow ? this.rigRepo.getRig(nodeRow.rig) : null;
    if (!nodeRow || !rig) {
      return {
        ok: false,
        code: "not_found",
        error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      };
    }
    return {
      ok: true,
      sessions: [{ sessionName, rigName: rig.rig.name, nodeLogicalId: nodeRow.logicalId }],
    };
  }

  // OPR.0.4.3.30 — resolve an explicit list of named seats for a multi-recipient `rig send`.
  // Each name goes through the single-name resolver so a not-found / ambiguous seat is reported
  // honestly against that exact name (matching single-send semantics), and the whole command is
  // rejected rather than silently dropping a mistyped seat. Duplicate names are de-duplicated so
  // `--to a,a` delivers once. (Per-recipient GUARD independence is a send()-time concern, not a
  // resolution one — a guard refusal is one ok:false in the fan-out results, never an abort.)
  private resolveByList(sessionNames: string[]): ResolveResult {
    const sessions: ResolvedTarget[] = [];
    const seen: Set<string> = new Set();
    for (const name of sessionNames) {
      if (seen.has(name)) continue;
      seen.add(name);
      const resolved = this.resolveBySessionName(name);
      if (!resolved.ok) return resolved;
      sessions.push(...resolved.sessions);
    }
    if (sessions.length === 0) {
      return { ok: false, code: "not_found", error: "No target sessions provided." };
    }
    return { ok: true, sessions };
  }

  /** OF-156: id first, otherwise every live rig with the given name. */
  private rigsForRef(ref: string): { id: RigId; name: string }[] {
    return seatRefRigs(this.rigRepo, ref);
  }

  /** OF-156: the broadcast header names a rig given by id by its name (the recipients read names, not ids). */
  private rigLabel(ref: string): string {
    return this.rigRepo.findRigByIdText(ref)?.rig.name ?? ref;
  }

  private resolveByRig(rigName: string): ResolveResult {
    const rigs = this.rigsForRef(rigName);
    if (rigs.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `No rig named '${rigName}' found. Check available rigs with: rig ps`,
      };
    }

    const sessions: ResolvedTarget[] = [];
    for (const rig of rigs) {
      sessions.push(...this.collectTransportTargetsForRig(rig.id, rig.name));
    }

    if (sessions.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `No running sessions found for rig '${rigName}'. Check rig status with: rig ps`,
      };
    }

    return { ok: true, sessions };
  }

  private resolveByPod(podName: string, rigName?: string): ResolveResult {
    // Get rigs to search
    const rigs = rigName
      ? this.rigsForRef(rigName)
      : this.rigRepo.listRigs();

    if (rigs.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: rigName
          ? `No rig named '${rigName}' found. Check available rigs with: rig ps`
          : `No rigs found. Check status with: rig ps`,
      };
    }

    // Collect running sessions across all matching rigs, deduplicated by rig ID
    const sessions: ResolvedTarget[] = [];
    const seenRigIds: Set<string> = new Set();
    for (const rig of rigs) {
      if (seenRigIds.has(rig.id)) continue;
      seenRigIds.add(rig.id);

      for (const target of this.collectTransportTargetsForRig(rig.id, rig.name)) {
        const podPart = target.nodeLogicalId.split(".")[0];
        if (podPart === podName) {
          sessions.push(target);
        }
      }
    }

    if (sessions.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `No running sessions found for pod '${podName}'${rigName ? ` in rig '${rigName}'` : ""}. Check available pods with: rig ps --nodes`,
      };
    }

    return { ok: true, sessions };
  }

  private collectTransportTargetsForRig(rigId: RigId, rigName: string): ResolvedTarget[] {
    const rigSessions = this.sessionRecords.sessionsOfRig(rigId);
    const latestByNode: Map<string, typeof rigSessions[0]> = new Map();
    for (const session of rigSessions) {
      const existing = latestByNode.get(session.nodeId);
      if (!existing || session.id > existing.id) {
        latestByNode.set(session.nodeId, session);
      }
    }

    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return [];

    const targets: ResolvedTarget[] = [];
    for (const node of rig.nodes) {
      const binding = this.sessionRecords.bindingOf(node.id);
      const latestSession = latestByNode.get(node.id);

      if (binding?.attachmentType === "external_cli" && binding.externalSessionName) {
        targets.push({
          sessionName: binding.externalSessionName,
          rigName,
          nodeLogicalId: node.logicalId,
        });
        continue;
      }

      if (latestSession?.status === "running" && binding?.tmuxSession) {
        targets.push({
          sessionName: binding.tmuxSession,
          rigName,
          nodeLogicalId: node.logicalId,
        });
      }
    }

    return targets;
  }

  deliveryTarget(sessionName: SessionName): GuardTarget | null { return this.tmuxAdapter.deliveryGuard?.maybeTarget(sessionName) ?? null; }

  /** A compaction command must remain bound to the node it was prepared for. */
  compactionTargetNode(sessionName: string): NodeId | null {
    try {
      const target = targetNodeAtAdmission(this.outboxPorts.seatDirectory, sessionName);
      return target.kind === "node" ? target.nodeId : null;
    } catch (error) {
      if (error instanceof TargetNodeAdmissionError) return null;
      throw error;
    }
  }

  get deliveryGuard(): SeatDeliveryGuard | undefined { return this.tmuxAdapter.deliveryGuard; }

  /** Absent: the pump is off. A consumer that must follow a message past `send` (S4) reads it here, as it reads the guard. */
  get messageHandOff(): MessageHandOff | undefined { return this.tmuxAdapter.messageHandOff; }

  /** A message's cancel that settles its replacement return, pump or no pump (workspaces-pocg.34 Q605). */
  get messageCancel(): ((id: MessageId, reason: string, actor: string | null) => boolean) | undefined { return this.tmuxAdapter.messageCancel; }

  retentionTarget(sessionName: SessionName): GuardTarget | null {
    const guard = this.tmuxAdapter.deliveryGuard;
    const target = guard?.maybeTarget(sessionName);
    if (!guard || !target) return null;
    const pref = guard.preference(target.nodeId);
    return pref.desired || pref.effective ? target : null;
  }

  /** Deliver text and Enter to the resolved recipient under the send guards.
   * With verification requested, compare rendered message counts, excluding
   * agent input; a confirmed render does not prove agent consumption. */
  /**
   * Seat Messaging invariant 1: the message's row commits before anything is written to the seat, so a crash at any later point leaves
   * it. Every attempt carries the same id (invariant 2). What delivery does is unchanged: the row only records it.
   *
   * No row of its own: a submit-only Enter (no text, so no message), and a send whose rows already exist (the queue's committed wake
   * rows; `ownsOutboxRow`, the native fallback, whose rows the sweeper settles). A refused attempt settles `failed`; the sender
   * was told, and the next attempt under the id opens the row again. An hc send the core may still deliver settles `indeterminate`
   * with its pending record, which the sweep settles and `rig health` lists. A row that cannot be committed refuses the send.
   */
  async send(sessionName: string, rawText: string, rawOpts?: SendOpts): Promise<SendResult> {
    const idCheck = admitTransportDeliveryId(rawOpts);
    if (!idCheck.ok) {
      return { ok: false, sessionName, sent: false, reason: "invalid_delivery_id", error: idCheck.error };
    }
    const baseOpts = rawOpts;
    const optionRefusal = interactionWaitRefusal(baseOpts);
    if (optionRefusal) return { ...optionRefusal, sessionName, sent: false };
    // workspaces-43k2.77 (F232): Enforce anti-spoofing local envelope restamping and cross-host arrival framing
    // inside SessionTransport.send so in-process callers cannot bypass spoof protection or origin framing.
    const skipFraming = baseOpts?.submitOnly === true
      || baseOpts?.pumpAttempt === true
      || baseOpts?.ownsOutboxRow === true
      || (baseOpts?.committedOutboxIds !== undefined && baseOpts.committedOutboxIds.length > 0);
    const callerSuppliedId = baseOpts?.deliveryId !== undefined;
    const assignedId = baseOpts?.deliveryId ?? (!skipFraming && !baseOpts?.dangerouslyInteract ? mintMessageId() : undefined);
    if (assignedId !== undefined && !baseOpts?.submitOnly) {
      baseOpts?.onAssignedId?.(assignedId);
    }
    let text = rawText;
    let opts: SendOpts | undefined = baseOpts;
    if (!skipFraming) {
      const hosts = baseOpts?.hosts;
      const selfId = getSelfHostId();
      const localHost = baseOpts?.localHost ?? (selfId ? (hosts?.nameFor(selfId) ?? selfId) : "local");
      const osUser = baseOpts?.osUser !== undefined ? baseOpts.osUser : this.hostOsUser();
      let priorForArrival: OutboxEntry | null = null;
      if (baseOpts?.origin && baseOpts.deliveryId) {
        try { priorForArrival = this.outboxPorts.outbox.getById(baseOpts.deliveryId); } catch { priorForArrival = null; }
      }
      const framed = frameSendArrival({
        text: rawText,
        dangerouslyInteract: baseOpts?.dangerouslyInteract,
        derivedActor: baseOpts?.actorSession ?? null,
        origin: baseOpts?.origin,
        hosts,
        deliveryId: assignedId,
        priorBody: priorForArrival?.body,
        priorSender: priorForArrival?.senderSession,
        localHost,
        osUser,
        operatorLabel: baseOpts?.operatorLabel,
        isKnownSeat: (name) => this.isKnownSeat(name),
      });
      text = framed.text;
      if (baseOpts?.senderDisplay === undefined && framed.senderDisplay !== null) {
        opts = { ...baseOpts, senderDisplay: framed.senderDisplay };
      }
    }
    // OF-148: before any wait, hold or retention. `--dangerously-interact` is exempt here only because it may turn out to
    // send unbracketed key input; sendUnguarded refuses again at the bracketed delivery if it did not.
    if (!opts?.dangerouslyInteract && containsPasteTerminator(text)) return pasteTerminatorRefusal(sessionName);
    if (Buffer.byteLength(text) > MESSAGE_MAX_BYTES) {
      return { ok: false, sessionName, sent: false, reason: "message_too_large", error: `A message is limited to ${String(MESSAGE_MAX_BYTES)} bytes, the most a held message may be: it is stored and retried until it arrives. Nothing was sent.` };
    }
    if (opts?.replaceKey !== undefined) {
      const refused = this.replaceKeyRefusal(sessionName, text, opts);
      if (refused) return refused;
    }
    // A caller lacking custody must still receive the established unknown-outcome
    // response for a prior possible write, before any admission or attempt.
    if (!opts?.ownsOutboxRow && (opts?.pumpAttempt || opts?.committedOutboxIds?.length) && !opts.pumpCustody && !opts.deliveryCustody) {
      const retryIds = opts.committedOutboxIds?.length ? opts.committedOutboxIds : opts.deliveryId ? [opts.deliveryId] : [];
      for (const id of retryIds) {
        let prior: OutboxEntry | null | undefined;
        try { prior = this.outboxPorts.outbox.messageLedger().recorded(id); }
        catch { return { ok: false, sessionName, sent: false, reason: "delivery_outcome_unknown", error: "The existing delivery could not be checked; no retry is assumed safe." }; }
        if (sameIdRetryIsUnsafe(prior)) return { ok: false, sessionName, sent: false, reason: "delivery_outcome_unknown", error: "A prior delivery may have landed; no retry is assumed safe." };
      }
    }
    if (opts?.pumpAttempt) {
      if (!opts.deliveryId || !opts.pumpCustody?.ids.includes(messageId(opts.deliveryId))) {
        return { ok: false, sessionName, sent: false, reason: "delivery_in_flight", error: "The pump attempt does not hold delivery custody; no input was sent." };
      }
      return this.attempt(sessionName, text, opts, { kind: "pump", custody: opts.pumpCustody });
    }
    // A committed wake can be handed to the pump as well as sent directly.
    // Both paths must first establish that this caller owns every row.
    const wakeIds = opts?.ownsOutboxRow ? null : opts?.committedOutboxIds?.length ? opts.committedOutboxIds : opts?.deliveryId?.startsWith(WAKE_INTENT_PREFIX) ? [opts.deliveryId] : null;
    const wakeCustody = opts?.deliveryCustody;
    if (wakeIds && (!wakeCustody || wakeIds.some(id => !wakeCustody.ids.includes(id)))) {
      return { ok: false, sessionName, sent: false, reason: "delivery_in_flight", error: "The wake does not hold delivery custody; no input was sent." };
    }
    const handOff = this.tmuxAdapter.messageHandOff?.takes(sessionName) ? this.tmuxAdapter.messageHandOff : null;
    if (handOff && isPumpMessage(text, opts)) return this.handToPump(handOff, sessionName, text, assignedId ? { ...opts, deliveryId: assignedId } : opts);
    // A person's answer to a prompt writes no row: it can be a credential, and it is audited, not delivered.
    if (opts?.submitOnly || opts?.dangerouslyInteract || opts?.ownsOutboxRow) return this.attempt(sessionName, text, opts, { kind: opts.ownsOutboxRow ? "native-fallback" : "interaction" });
    if (opts?.deliveryId?.startsWith(WAKE_INTENT_PREFIX)) {
      if (!opts.deliveryCustody?.ids.includes(opts.deliveryId)) return { ok: false, sessionName, sent: false, reason: "delivery_in_flight", error: "The wake does not hold delivery custody; no input was sent." };
      return this.attempt(sessionName, text, opts, { kind: "claimed", custody: opts.deliveryCustody });
    }
    if (opts?.committedOutboxIds && opts.committedOutboxIds.length > 0) {
      const owner = opts.deliveryCustody;
      if (!owner || opts.committedOutboxIds.some(id => !owner.ids.includes(id))) {
        return { ok: false, sessionName, sent: false, reason: "delivery_in_flight", error: "The wake group does not hold delivery custody; no input was sent." };
      }
      for (const id of opts.committedOutboxIds) this.outboxPorts.outbox.countAttempt(id);
      return this.attempt(sessionName, text, opts, { kind: "claimed", custody: owner });
    }
    const ledger = this.outboxPorts.outbox.messageLedger();
    const sender = this.resolveAttributedSender(text, opts);
    let prior: OutboxEntry | null | undefined;
    try { prior = opts?.deliveryId ? ledger.recorded(opts.deliveryId) : undefined; }
    catch { return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The existing delivery could not be checked; no retry is assumed safe." }; }
    let accepted;
    try {
      // A retry is still for the node recorded at its first admission, even if the name is now ambiguous.
      accepted = ledger.accept({
        id: assignedId ?? mintMessageId(), seat: sessionName, body: text, sender,
        identityProvenance: opts?.actorSession ? "transport:v1" : "origin-unknown:v1", auditPointer: opts?.auditPointer,
        messageClass: opts?.messageClass ?? "content", lane: opts?.lane, occupantGeneration: opts?.occupantGeneration ?? null, freezeBody: opts?.freezeBody,
      }, prior?.targetNode ?? targetNodeAtAdmission(this.outboxPorts.seatDirectory, sessionName));
    } catch (error) {
      if (error instanceof TargetNodeAdmissionError) return { ok: false, sessionName, sent: false, reason: error.code, error: error.message };
      if (prior || callerSuppliedId) return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The existing delivery could not be checked; no retry is assumed safe." };
      return { ok: false, sessionName, sent: false, reason: "message_not_recorded", error: `The message's row could not be written, so nothing was sent: ${(error as Error).message}` };
    }
    if (accepted.kind === "conflict") {
      return { ok: false, sessionName, sent: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." };
    }
    let priorNative: OutboxEntry | null | undefined;
    try { priorNative = ledger.recorded(accepted.id); }
    catch { return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The existing delivery could not be checked; no retry is assumed safe." }; }
    if (sameIdRetryIsUnsafe(priorNative)) {
      return { ok: false, sessionName, sent: false, reason: "delivery_outcome_unknown", error: "A prior delivery may have landed; no retry is assumed safe." };
    }

    // A held row is not a new attempt: preserve the guard's existing answer
    // before the claim changes its physical state to `sending`.
    if (this.deliveryGuard && accepted.kind !== "no_table") {
      const prior = this.outboxPorts.outbox.getById(accepted.id);
      if (prior?.guardBinding && (prior.deliveryState === "retained" || prior.deliveryState === "retired")) {
        if (!this.sameHeldMessage(prior, text, sessionName, sender, opts)) {
          return { ok: false, sessionName, sent: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." };
        }
        return { ok: true, sessionName, outcome: "retained", sent: false, verified: false, outboxIds: [accepted.id],
          reason: "typing_guard_enabled", warning: `Retained, not delivered. Inspect with ${setOff(`rig seat held-messages ${shellWord(sessionName)}`)}. Disabling does not replay held messages.` };
      }
    }
    const custody = accepted.kind === "no_table" ? null : ledger.claim(accepted.id);
    if (accepted.kind !== "no_table" && custody === null) {
      if (this.nativeInbox && !opts?.forceTmux && !startsLikeCommand(accepted.body) && this.outboxPorts.outbox.isNativePending(accepted.id)) {
        return { ok: true, sessionName, sent: false, path: "native", outboxIds: [accepted.id], verified: false, outcome: "rendered-unconfirmed",
          warning: "Already written to the seat's inbox under this delivery id and awaiting its confirmation; not sent again." };
      }
      return { ok: false, sessionName, sent: false, reason: "delivery_in_flight", error: "A delivery of this id is already in flight; no input was sent." };
    }
    // Direct on a seat the pump serves: this send is the row's one driver, so a crash must not leave it open to the pump.
    if (handOff) this.outboxPorts.outbox.closeMessageState(accepted.id);
    let result: SendResult;
    try {
      result = await this.attempt(sessionName, accepted.body, { ...opts, deliveryId: accepted.id, ...(custody ? { deliveryCustody: custody } : {}) }, custody ? { kind: "claimed", custody } : { kind: "legacy-no-table" });
    } catch {
      // 43k2.54: every write path inside attempt answers a throw by its side of the write, so a throw that still reaches here
      // carries no side and may follow a write. It is answered as the row is settled: the outcome is unknown, never a throw.
      if (custody) ledger.settleClaimed(custody, { ok: false, reason: "delivery_outcome_unknown" });
      else ledger.settleThrown(accepted.id, this.hcDelivery ? "hc" : "tmux");
      return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The delivery failed after the attempt began; input may have landed." };
    }
    if (custody && result.reason === "guard_target_unknown" && result.sent === false
      && this.outboxPorts.seatDirectory.fate(sessionName).kind === "ambiguous") {
      const row = ledger.recorded(accepted.id);
      if (row?.targetNode.kind === "node" && !row.ackEvidence) {
        ledger.settleClaimed(custody, result, { keepOpenOnRefusal: true });
        return { ok: true, sessionName, sent: false, verified: false, outcome: "retained", outboxIds: [accepted.id],
          reason: "target_ambiguous", warning: "Accepted for the recorded node; target ambiguity prevented delivery, so the message remains pending." };
      }
    }
    try {
      if (custody) ledger.settleClaimed(custody, result, { keepOpenOnRefusal: opts?.keepRowOpenOnRefusal });
      else ledger.settle(accepted.id, result, { keepOpenOnRefusal: opts?.keepRowOpenOnRefusal });
    } catch {
      if (result.path === "native") return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The native delivery may have landed; no retry is assumed safe." };
      // 43k2.54: the attempt has already answered which side of the write it ended on. Nothing written is still that answer;
      // anything else may have landed, and a record that could not be written does not change that.
      if (result.sent === false) return result;
      return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The delivery's record could not be written after the attempt; input may have landed." };
    }
    return result;
  }

  /** Rule 5 of the Supersession (workspaces-eb1z.1) & workspaces-d8uw2 (F502): a key requires a signed seat sender and is honoured only where
   *  the pump accepts a new row (handToPump). Every other path refuses the send rather than ignore the key. Null: the key can be honoured. */
  private replaceKeyRefusal(sessionName: string, text: string, opts: SendOpts): SendResult | null {
    if (admitReplaceKeySender({ hasKey: true, sender: opts.actorSession ?? null })) {
      return {
        ok: false,
        sessionName,
        sent: false,
        reason: "replace_key_needs_sender",
        error: "A replace key needs the sender's seat identity (the X-OpenRig-Session header a seat shell stamps): an unsigned send has no sender of its own, so its key could replace another unsigned sender's message. Send from a seat shell. No text was sent.",
      };
    }
    const pumped = this.tmuxAdapter.messageHandOff?.takes(sessionName) === true;
    if (pumped && !opts.pumpAttempt && isPumpMessage(text, opts) && !opts.committedOutboxIds?.length && !opts.deliveryId?.startsWith(WAKE_INTENT_PREFIX)) return null;
    return { ok: false, sessionName, sent: false, reason: "replace_key_unsupported",
      error: pumped ? "A replace key applies only to an ordinary message the message pump carries; this send is not one. Nothing was sent."
        : `A replace key needs the message pump, and ${sessionName} is not served by it, so the key could not be honoured. Nothing was sent.` };
  }

  /**
   * One driver per row (Seat Messaging): on a seat the pump serves, a message is committed and left to the pump, so nothing here writes
   * to the seat and nothing races it. `outcome: "retained"` is the existing word for "a durable row holds this, nothing was delivered",
   * which every consumer already reads correctly; `reason` says whose hands it is in.
   */
  private async handToPump(handOff: MessageHandOff, sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    const priorIds = opts?.committedOutboxIds?.length ? opts.committedOutboxIds : (opts?.deliveryId ? [opts.deliveryId] : []);
    for (const id of priorIds) {
      let prior: OutboxEntry | null | undefined;
      try { prior = this.outboxPorts.outbox.messageLedger().recorded(id); }
      catch { return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The existing delivery could not be checked; no retry is assumed safe." }; }
      if (sameIdRetryIsUnsafe(prior)) {
        return { ok: false, sessionName, sent: false, reason: "delivery_outcome_unknown", error: "A prior delivery may have landed; no retry is assumed safe." };
      }
    }
    // Read after the row is committed: the seat's posture is best effort and must never delay or fail the commit.
    const handed = async (ids: string[]): Promise<SendResult> => {
      const seatPosture = await this.seatPostureFor(sessionName);
      // Wall clock, not this.now(): the rows' ts_dispatched is stamped by the wall clock, so the age must be read against it.
      let heldMessages: HeldMessages | null = null;
      let nativeQueued: NativeQueuedHead | null = null;
      const nowMs = Date.parse(this.wallClock.now());
      try { heldMessages = describeHeld(this.outboxPorts.seatMessages.openFor(sessionName), nowMs); } catch { /* best effort, like the posture */ }
      try {
        nativeQueued = describeNativeQueuedHead(this.outboxPorts.seatMessages.headOf(sessionName), nowMs);
      } catch { /* best effort, like the posture */ }
      // These rows wait for the pump, not for a typing-guard release: they are "queued", never "held" (`rig seat held-messages` lists only
      // guard-retained rows, so "3 held" beside its empty list read as a stuck seat). `rig seat queued` lists them by row (workspaces-o9o.9).
      const busy = seatPosture?.kind === "busy"; // an unknown-open-turn only may be busy: its posture line says so itself
      const nativePrefix = nativeQueued ? `head native_queued for ${nativeQueued.age} (held in seat's native queue behind an open turn)` : null;
      const queuedDetails = [
        ...(nativePrefix ? [nativePrefix] : []),
        ...(heldMessages ? [describeQueuedForSend(heldMessages, nowMs, busy, opts?.urgency ?? "routine")] : []),
      ];
      const queued = queuedDetails.length > 0 ? ` (${queuedDetails.join("; ")}; list them: ${setOff(queuedListCommand(sessionName, shellWord))})` : "";
      return { ok: true, sessionName, sent: false, verified: false, outcome: "retained", reason: HANDED_TO_PUMP, outboxIds: ids,
        warning: `Accepted, not yet received: OpenRig carries it until the seat's gate records it.${seatPosture ? ` (seat ${seatPosture.line})` : ""}${queued}`,
        ...(seatPosture ? { seatPosture } : {}), ...(heldMessages ? { heldMessages } : {}), ...(nativeQueued ? { nativeQueued } : {}) };
    };
    const claimed = opts?.committedOutboxIds?.length ? opts.committedOutboxIds : opts?.deliveryId?.startsWith(WAKE_INTENT_PREFIX) ? [opts.deliveryId] : null;
    if (claimed) { handOff.adoptClaimed(claimed); return handed(claimed); }
    if (splitMarkedBlock(text).text.trim() === "") {
      return { ok: false, sessionName, sent: false, reason: "empty_message", error: "The message has no text once marker lines are set aside, so a gate could never pass it to the agent. Nothing was sent." };
    }
    let accepted;
    try {
      accepted = handOff.accept({
        id: messageId(opts?.deliveryId ?? mintMessageId()), seat: sessionName, body: text, sender: this.resolveAttributedSender(text, opts),
        identityProvenance: opts?.actorSession ? "transport:v1" : "origin-unknown:v1", auditPointer: opts?.auditPointer,
        messageClass: opts?.messageClass ?? "content", lane: opts?.lane, occupantGeneration: opts?.occupantGeneration ?? null, freezeBody: opts?.freezeBody,
        ...(opts?.urgency ? { urgency: opts.urgency } : {}),
        ...(opts?.admissionNodeId ? { requireTargetNode: true } : {}),
        ...(opts?.replaceKey !== undefined ? { replaceKey: opts.replaceKey } : {}),
      }, opts?.admissionNodeId ? targetNode.node(opts.admissionNodeId) : undefined);
    } catch (error) {
      return { ok: false, sessionName, sent: false, reason: "message_not_recorded", error: `The message's row could not be written, so nothing was sent: ${(error as Error).message}` };
    }
    if (accepted.kind === "conflict") return { ok: false, sessionName, sent: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." };
    if (accepted.kind === "ambiguous") return { ok: false, sessionName, sent: false, reason: "seat_identity_ambiguous", error: accepted.reason };
    if (accepted.kind === "ended") return { ok: accepted.received, sessionName, sent: false, verified: accepted.received,
      reason: accepted.unverifiable ? "delivery_outcome_unknown" : "message_already_ended",
      ...(accepted.unverifiable ? { error: "The prior message may have arrived; delivery cannot be verified and will not be retried." } : {}) };
    const result = await handed([accepted.id]);
    return accepted.supersession ? { ...result, supersession: accepted.supersession } : result;
  }

  /** workspaces-utzs: whether `name` matches any registered local seat — exact, case-insensitive,
   *  `@rig`-less member name, or logical id — so a non-seat label cannot impersonate a seat. */
  isKnownSeat(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    try {
      if (this.sessionRecords.fallbackSession(trimmed) !== null) return true;
    } catch { /* fall through to fleet scan */ }
    const lower = trimmed.toLowerCase();
    try {
      if (typeof this.seatInventoryFacts.seatRows === "function") {
        for (const row of this.seatInventoryFacts.seatRows("all")) {
          if (row.sessionName) {
            const seatLower = row.sessionName.toLowerCase();
            if (seatLower === lower) return true;
            const atIdx = seatLower.indexOf("@");
            if (atIdx > 0 && seatLower.slice(0, atIdx) === lower) return true;
          }
          if (row.logicalId) {
            const logicalLower = row.logicalId.toLowerCase();
            if (logicalLower === lower || logicalLower.replace(/\./g, "-") === lower) return true;
          }
        }
      }
    } catch { /* fail safe to false when inventory is stubbed */ }
    return false;
  }

  /** workspaces-utzs: OS user from the injected HostEnvironment, if set. */
  hostOsUser(): string | null {
    try {
      const env = this.host.environment?.();
      const raw = env?.["USER"] ?? env?.["LOGNAME"];
      return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
    } catch {
      return null;
    }
  }

  /** workspaces-865n: a re-send of a held (guard-retained) row's id is the same message by the Message aggregate's one rule. */
  private sameHeldMessage(prior: OutboxEntry, text: string, sessionName: string, sender: string, opts?: Pick<SendOpts, "messageClass" | "freezeBody">): boolean {
    const stored = storedIdentityOf(prior);
    return stored !== null && isSameMessage(stored, {
      sender, destination: { kind: "seat", seat: sessionName }, body: text, messageClass: opts?.messageClass ?? "content", frozen: opts?.freezeBody === true,
    });
  }

  private resolveAttributedSender(text: string, opts?: Pick<SendOpts, "actorSession" | "senderDisplay">): string {
    const actor = opts?.actorSession?.trim();
    if (actor && actor.toLowerCase() !== "unknown") return actor;
    const display = opts?.senderDisplay?.trim();
    if (display && display.toLowerCase() !== "unknown") return display;
    return formatNonSeatSender({
      label: envelopeLabelFromEnveloped(text),
      host: getSelfHostId(),
      osUser: this.hostOsUser(),
      isKnownSeat: (name) => this.isKnownSeat(name),
    });
  }

  /** OF-267: why a sender may see "not yet received" for a seat that is only busy. Best effort: any failure leaves the answer as it was. */
  /** Public so a startup-level test can ask the daemon's own transport what it would say (seat-posture-startup.real.test.ts). */
  async seatPostureFor(sessionName: string): Promise<SeatPosture | undefined> {
    const store = this.agentActivityStore;
    if (!store) return undefined;
    try {
      const now = this.now();
      const resolved = store.resolveSession({ sessionName });
      // A seat that is not running left its hook behind; that says nothing about busy.
      const status = resolved ? this.sessionRecords.statusOfSession(resolved.sessionId) : undefined;
      if (status !== "running") return undefined;
      const runtime = resolved?.runtime ?? null;
      const openCalls = runtime === "codex" ? this.codexOpenCalls?.openToolCalls({ sessionName }) ?? [] : store.openToolCalls({ sessionName });
      const fromHooks = deriveSeatPosture(store.getLatestForNode({ sessionName, now }), runtime, now, openCalls);
      return await refineSeatPosture(fromHooks, runtime, sessionName, this.seatTerminalStatus, now);
    } catch {
      return undefined;
    }
  }

  /** One attempt: the guards, the native inbox or the typing guard, then the write. */
  private async attempt(sessionName: string, text: string, opts: SendOpts | undefined, authority: AttemptAuthority): Promise<SendResult> {
    const attemptState = { nativeWritePossible: false, deliveryStarted: false };
        // Native comms step 3: a message to an eligible Claude seat, from anyone, goes to its inbox socket. It types nothing
    // into the pane, so the typing guard and the prompt refusal do not apply (a queued message cannot approve a prompt and
    // waits for it, measured). Any doubt, or nothing written, falls through to the tmux path below.
    // A slash command on the socket is plain text (M10): it reaches the model as a prompt and runs nothing, so it goes by paste.
    if (this.nativeInbox && authority.kind === "claimed" && !opts?.forceTmux && !opts?.dangerouslyInteract && !opts?.submitOnly && !startsLikeCommand(text)) {
      // workspaces-o9o.7: never into an occupant a lifecycle operation is replacing. A lease held, or taken while eligibility is read, sends this
      // to the guarded tmux path below, which waits for the lease and refuses if the occupant changed.
      const lifecycleGuard = this.tmuxAdapter.deliveryGuard;
      if (!lifecycleGuard && opts?.expectedNodeId) return { ok: false, sessionName, sent: false, reason: "guard_unavailable", error: "Cannot verify the replay's destination node; nothing was sent." };
      try {
        const native = lifecycleGuard
          ? await lifecycleGuard.outsideLifecycle(sessionName, (clear) => this.sendNative(sessionName, text, authority.custody, opts, clear, (possible) => { attemptState.nativeWritePossible = possible; }), () => Promise.resolve(null), opts?.expectedNodeId)
          : await this.sendNative(sessionName, text, authority.custody, opts, () => true, (possible) => { attemptState.nativeWritePossible = possible; });
        if (native) return native;
        if (attemptState.nativeWritePossible) return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The native delivery may have landed; no retry is assumed safe." };
      } catch (error) {
        if (opts?.expectedNodeId && (error as { code?: string }).code === "guard_target_unknown") return { ok: false, sessionName, sent: false, reason: "guard_target_unknown", error: "Cannot verify the replay's destination node; nothing was sent." };
        // 43k2.54: a throw is answered in the transport's typed vocabulary, by the side of the write it fell on, as the
        // guarded path below does: after a native write was possible it may have landed; before it, nothing was sent.
        if (attemptState.nativeWritePossible) return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The native delivery may have landed; no retry is assumed safe." };
        return { ok: false, sessionName, sent: false, reason: this.refusalReasonOf(error), error: error instanceof Error ? error.message : String(error) };
      }
    }
    const guard = this.tmuxAdapter.deliveryGuard;
    if (!guard) {
      if (opts?.expectedNodeId) return { ok: false, sessionName, sent: false, reason: "guard_unavailable", error: "Cannot verify the replay's destination node; nothing was sent." };
      // 43k2.54: as on the guarded path below, a throw once delivery began may follow a write, so its outcome is unknown.
      try {
        return await this.sendUnguarded(sessionName, text, opts, authority);
      } catch {
        return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The delivery failed after the attempt began; input may have landed." };
      }
    }
    const outbox = this.outboxPorts.outbox;
    const ids = opts?.committedOutboxIds ?? [opts?.deliveryId ?? mintMessageId()];
    const retainedResult = (): SendResult => ({ ok: true, sessionName, outcome: "retained", sent: false, verified: false,
      outboxIds: ids, reason: "typing_guard_enabled", warning: `Retained, not delivered. Inspect with ${setOff(`rig seat held-messages ${shellWord(sessionName)}`)}. Disabling does not replay held messages.` });
    try {
      if (opts?.committedOutboxIds) {
        const target = guard.target(sessionName);
        for (const id of opts.committedOutboxIds) {
          const entry = outbox.getById(id);
          if (entry?.destinationSession !== sessionName) throw new Error("Committed wake target/ID mismatch");
          if (entry.guardBinding && JSON.stringify(entry.guardBinding) !== JSON.stringify(target)) {
            return { ok: false, sessionName, sent: false, reason: "guard_target_changed", error: "Committed wake recipient identity changed; no input written." };
          }
        }
      }
      // Idempotent readback also after disabling: an old retained ID never becomes a new send.
      // (P2: this readback is NOT a new retention and is outside the retained_no_write seam.)
      if (!opts?.committedOutboxIds && opts?.deliveryId) {
        const prior = outbox.getById(opts.deliveryId);
        if (prior?.guardBinding) {
          if (!this.sameHeldMessage(prior, text, sessionName, this.resolveAttributedSender(text, opts), opts)) {
            return { ok: false, sessionName, sent: false, reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." };
          }
          if (prior.deliveryState === "retained" || prior.deliveryState === "retired") return retainedResult();
        }
      }
      // #1084 — the idle wait must not occupy the seat's serial lease: a long
      // --wait-for-idle inside guard.operation holds up other sends and queue
      // creates to this seat for the whole wait. The lease-free wait, main's
      // quick refusals ahead of it, and the occupant binding all live in
      // preWaitForIdle; the lease is entered only for the idle re-check +
      // write. A null return means go through guard.operation exactly as on
      // main (guard held, target unresolvable, or a quick refusal).
      let sendOpts = opts;
      if (opts?.waitForIdleMs !== undefined && !opts.submitOnly && !opts.preWaitedIdle) {
        const pre = await this.preWaitForIdle(sessionName, opts, guard);
        if (pre === null) {
          // Fall through with today's path (in-lease wait / retain / throw).
        } else if (!pre.ok) {
          return pre.failure;
        } else {
          // Occupant check (review round 3): the lease starts only after the
          // pre-wait, so refuse here when the seat changed hands meanwhile —
          // exactly as main refuses with guard_target_changed. Retention must
          // not adopt the new occupant either, so this runs before operation.
          const current = guard.target(sessionName);
          if (JSON.stringify(pre.bound) !== JSON.stringify(current)) {
            return {
              ok: false,
              sessionName,
              sent: false,
              reason: "guard_target_changed",
              error: "Input target/occupant changed; no input written.",
              activity: pre.evidence.activity,
              waitedMs: pre.evidence.waitedMs,
              attempts: pre.evidence.attempts,
            };
          }
          sendOpts = { ...opts, preWaitedIdle: pre.evidence, preWaitBound: pre.bound };
        }
      }
      let targetUnknown = false;
      const targetChanged = () => {
        const nodeId = guard.target(sessionName).nodeId;
        if (opts?.expectedNodeId !== undefined && nodeId !== opts.expectedNodeId) return true;
        const replayIds = opts?.committedOutboxIds ?? (opts?.deliveryId ? [opts.deliveryId] : []);
        return replayIds.some((id) => {
          const entry = outbox.getById(id);
          if (!entry) return opts?.committedOutboxIds !== undefined;
          const fate = this.outboxPorts.seatDirectory.fate(sessionName, { generation: entry.occupantGeneration ?? null,
            acceptedAt: storedInstantOf(entry.tsDispatched), admitted: entry.targetNode, previousOccupant: entry.previousOccupant,
            guardNodeId: entry.guardBinding?.nodeId ?? null });
          if (fate.kind === "ambiguous") { targetUnknown = true; return true; }
          return fate.kind === "removed" || fate.kind === "gone" || (fate.kind === "live" && fate.nodeId !== undefined && fate.nodeId !== nodeId);
        });
      };
      const targetRefusal = (retained: boolean): SendResult => ({ ok: false, sessionName, sent: false,
        reason: targetUnknown ? "guard_target_unknown" : "guard_target_changed",
        error: `The replay's destination node could not be verified; nothing was ${retained ? "retained" : "sent"}.` });
      if (opts?.expectedNodeId !== undefined) {
        const byName = guard.maybeTarget(sessionName);
        if (byName && byName.nodeId !== opts.expectedNodeId) {
          return { ok: false, sessionName, sent: false, reason: "guard_target_changed", error: "The replay's destination node changed; nothing was sent." };
        }
      }
      return await guard.operation(sessionName, () => {
        if (targetChanged()) return Promise.resolve(targetRefusal(false));
        attemptState.deliveryStarted = true;
        return this.sendUnguarded(sessionName, text, sendOpts, authority);
      }, target => {
        try {
          if (targetChanged()) return Promise.resolve(targetRefusal(true));
          if (opts?.submitOnly) return Promise.resolve({ ok: false, sessionName, sent: false, reason: "typing_guard_enabled", error: "Typing guard prevents submit-only; no Enter was sent." });
          if (authority.kind === "claimed") {
            const previous = authority.custody.previous.find(row => ids.includes(row.id));
            if (previous?.state === "retained" || previous?.state === "retired") return Promise.resolve(retainedResult());
            if (previous?.state === "delivered" || previous?.state === "indeterminate") {
              return Promise.resolve({ ok: false, sessionName, sent: false, reason: "delivery_already_attempted", error: "This delivery already has a terminal outcome; it cannot be retained or retried." });
            }
          }
          outbox.atomically(() => {
            for (const id of ids) {
              const prior = opts?.committedOutboxIds ? outbox.getById(id) : null;
              if (opts?.committedOutboxIds && (prior?.destinationSession !== sessionName)) throw new Error("Committed wake target/ID mismatch");
              outbox.retain(prior ? { ...prior, outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), tags: prior.tags ?? undefined, auditPointer: prior.auditPointer ?? undefined, messageClass: prior.messageClass ?? opts?.messageClass ?? "content", messageState: prior.messageState ?? undefined } : {
                outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: this.resolveAttributedSender(text, opts), destinationSession: sessionName, body: text, auditPointer: opts?.auditPointer,
                messageClass: opts?.messageClass ?? "content",
              }, target, !!opts?.committedOutboxIds);
            }
          });
          // P2: observed only after the retention above committed; a submit-only
          // refusal or a failed retention never reaches here. Never delivery evidence.
          if (this.captureObserver) {
            safeRecord(this.captureObserver, {
              seam: "retained_no_write",
              attemptId: randomUUID(),
              binding: { sessionName, nodeId: target.nodeId, occupant: target.occupant, pane: target.pane },
              runtime: null,
              sentHash: hashSentText(text),
              pre: { state: "not_requested" },
              post: { state: "not_requested" },
              regexResult: { outcome: "retained", reason: "typing_guard_enabled" },
              completedAt: this.now().toISOString(),
            });
          }
          return Promise.resolve(retainedResult());
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }, opts?.expectedNodeId);
    } catch (error) {
      if (attemptState.deliveryStarted || attemptState.nativeWritePossible) {
        return { ok: false, sessionName, reason: "delivery_outcome_unknown", error: "The delivery target became unavailable after the attempt began; input may have landed." };
      }
      return { ok: false, sessionName, sent: false, reason: this.refusalReasonOf(error), error: (error as Error).message };
    }
  }

  /** workspaces-ca02.9: the reason a send refuses with when something threw before delivery began. The domain's own refusals
   *  keep their code (the guard's, the outbox's, a damaged saved row's); a failure the store raised shows the code its adapter
   *  names; anything else is guard_unavailable, the refusal this path already gave an error with no code. */
  private refusalReasonOf(error: unknown): string {
    if (error instanceof DeliveryGuardError) return error.code;
    if (error instanceof OutboxHandlerError) return error.code;
    if (error instanceof UnreadableRowError) return error.code;
    return this.storeFailureCode?.(error) ?? "guard_unavailable";
  }

  /**
   * #1084/#1103: lease-free idle wait before the serial lease, so a long
   * --wait-for-idle holds up no other send or queue create to this seat.
   * Returns the wait evidence plus the occupant bound before the wait (both
   * threaded into the leased send), a failure result using main's exact
   * reasons, or null when the send must go through guard.operation exactly
   * as on main. Order matters: typing-guard decision first, then main's
   * quick refusals (runtime identity, wait validations, session probe),
   * then the wait. Only the lookups sit inside try: a late throw surfaces
   * instead of silently running a second full wait inside the lease.
   */
  private async preWaitForIdle(
    sessionName: string,
    opts: SendOpts,
    guard: SeatDeliveryGuard,
  ): Promise<
    | { ok: true; evidence: NonNullable<SendOpts["preWaitedIdle"]>; bound: GuardTarget }
    | { ok: false; failure: SendResult }
    | null
  > {
    const timeoutMs = opts.waitForIdleMs;
    if (timeoutMs === undefined) return null;
    let meta: {
      runtime: string | null; attachmentType: string | null; nodeId: NodeId | null;
      pane: string | null; occupant: string | null; resumeToken: string | null;
    };
    let bound: GuardTarget;
    try {
      const preTarget = guard.maybeTarget(sessionName);
      if (!preTarget) return null;
      const prePref = guard.preference(preTarget.nodeId);
      if (prePref.effective || prePref.desired) return null;
      meta = this.getSessionMeta(sessionName);
      bound = guard.target(sessionName);
    } catch {
      return null;
    }
    // External CLI seats never wait: main refuses them before anything else,
    // and a probe or wait would only delay that refusal (or mistake it for
    // an absent session).
    if (meta.attachmentType === "external_cli") {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "transport_unavailable",
        error: `Session '${sessionName}' is attached as an external CLI node. Inbound tmux transport is unavailable for this target.`,
      } };
    }
    const runtime = meta.runtime;
    if (runtime && runtime !== "terminal" && runtime !== "claude-code") {
      const unverified = await this.unverifiedShellForeground(sessionName, runtime, meta.pane, meta.resumeToken);
      if (unverified) {
        return { ok: false, failure: {
          ok: false,
          sessionName,
          sent: false,
          reason: "target_runtime_unverified",
          error: `Refused: '${sessionName}' reports ${unverified} as the foreground command, but OpenRig could not verify its expected ${runtime} agent in the bound pane. The agent may still be running behind a wrapper. No text was sent.`,
        } };
      }
    }
    if (opts.force) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "invalid_wait_for_idle",
        error: "--wait-for-idle cannot be combined with force. No text was sent.",
        sent: false,
      } };
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "invalid_wait_for_idle",
        error: "waitForIdleMs must be a positive number. No text was sent.",
        sent: false,
      } };
    }
    try {
      const target = this.absenceProbeTarget(sessionName);
      const observedAt = instantOf(this.now());
      const probe = await this.tmuxAdapter.probeSession(sessionName);
      if (probe.state === "absent") {
        this.recordSessionMissingVerdict(target, observedAt);
        return { ok: false, failure: {
          ok: false,
          sessionName,
          reason: "session_missing",
          error: `Session '${sessionName}' not found: tmux reports no session with this name. No text was sent. Check available sessions with: rig ps --nodes`,
        } };
      }
      if (probe.state === "transport_unavailable") {
        return { ok: false, failure: {
          ok: false,
          sessionName,
          reason: "tmux_unavailable",
          error: `The terminal host (the hc core) could not be reached (${probe.cause}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
        } };
      }
    } catch (err) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "tmux_unavailable",
        error: `The tmux session probe failed unexpectedly (${err instanceof Error ? err.message : String(err)}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
      } };
    }
    const deadlineAt = this.waitClock.nowMs() + timeoutMs;
    const preWait = await this.waitForIdle({
      sessionName,
      runtime: meta.runtime,
      attachmentType: meta.attachmentType,
      timeoutMs,
      binding: { sessionName, nodeId: meta.nodeId, occupant: meta.occupant, pane: meta.pane },
      readinessFromPaneOnly: opts.readinessFromPaneOnly === true,
    });
    if (!preWait.ok) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: preWait.reason,
        error: preWait.error,
        sent: false,
        activity: preWait.activity,
        waitedMs: preWait.waitedMs,
        attempts: preWait.attempts,
      } };
    }
    return { ok: true, evidence: { activity: preWait.activity, waitedMs: preWait.waitedMs, attempts: preWait.attempts, deadlineAt }, bound };
  }

  /** Native comms step 3: the native attempt, or null to use tmux. */
  /** `clear` is read with no await before the write: false means a lifecycle lease arrived while this was deciding, so nothing is written. */
  private async sendNative(sessionName: string, text: string, custody: DeliveryCustody, opts: SendOpts | undefined, clear: () => boolean, writePossible: (possible: boolean) => void): Promise<SendResult | null> {
    const inbox = this.nativeInbox;
    if (!inbox) return null;
    const eligible = await inbox.eligibility(sessionName, opts?.expectedNodeId).catch(() => ({ ok: false as const, reason: "eligibility_error" }));
    if (!eligible.ok || !clear()) return null;
    const replayIds = opts?.committedOutboxIds ?? (opts?.deliveryId ? [opts.deliveryId] : []);
    for (const id of replayIds) {
      const entry = this.outboxPorts.outbox.getById(id);
      if (!entry) {
        if (opts?.committedOutboxIds) return { ok: false, sessionName, sent: false, reason: "guard_target_changed", error: "The replay row is missing; nothing was sent." };
        continue;
      }
      const fate = this.outboxPorts.seatDirectory.fate(sessionName, { generation: entry.occupantGeneration ?? null,
        acceptedAt: storedInstantOf(entry.tsDispatched), admitted: entry.targetNode, previousOccupant: entry.previousOccupant,
        guardNodeId: entry.guardBinding?.nodeId ?? null });
      if (fate.kind === "removed" || fate.kind === "ambiguous" || (fate.kind === "live" && fate.nodeId !== undefined && fate.nodeId !== eligible.nodeId)) {
        return { ok: false, sessionName, sent: false, reason: "guard_target_changed", error: "The replay's destination node changed; nothing was sent." };
      }
    }
    if (!clear()) return null;
    let delivered;
    try {
      delivered = await inbox.deliver({ sessionName, senderSession: this.resolveAttributedSender(text, opts), text, endpoint: eligible.endpoint,
        committedOutboxIds: opts?.committedOutboxIds, deliveryId: opts?.deliveryId, auditPointer: opts?.auditPointer ?? null,
        identityProvenance: opts?.actorSession ? "transport:v1" : "origin-unknown:v1", deliveryCustody: custody, beforeWrite: () => { writePossible(true); },
        messageClass: opts?.messageClass ?? "content" });
    } catch {
      return null; // a row that cannot be claimed (held, retired, already settled) keeps today's path
    }
    if (delivered.kind === "fallback") {
      writePossible(false);
      if (opts?.deliveryCustody) opts.deliveryCustody.nativeFallback = true;
      return null;
    }
    if (delivered.kind === "pending") {
      // Review F2: the same id is already a native write awaiting its ack; this repeat is coalesced onto it.
      return { ok: true, sessionName, sent: false, path: "native", outboxIds: delivered.outboxIds, verified: false, outcome: "rendered-unconfirmed",
        warning: "Already written to the seat's inbox under this delivery id and awaiting its confirmation; not sent again." };
    }
    return {
      ok: true, sessionName, sent: true, path: "native", outboxIds: delivered.outboxIds,
      verified: delivered.acked, outcome: delivered.acked ? "delivered" : "rendered-unconfirmed",
      ...(delivered.acked ? {} : { warning: delivered.unconfirmed
        ? "Native delivery was written, but acknowledgement could not be checked; no tmux retry was made."
        : delivered.write === "partial"
        ? "Native delivery may not have reached the seat (the socket write did not complete); it will not be re-sent."
        : "Native delivery written to the seat's inbox; awaiting the seat's confirmation." }),
    };
  }

  private async sendUnguarded(sessionName: string, text: string, opts: SendOpts | undefined, authority: AttemptAuthority): Promise<SendResult> {
    if (authority.kind === "claimed") {
      const ids = opts?.committedOutboxIds ?? (opts?.deliveryId ? [opts.deliveryId] : []);
      if (ids.some(id => !authority.custody.ids.includes(id))) return { ok: false, sessionName, sent: false, reason: "delivery_in_flight", error: "The attempt does not hold delivery custody; no input was sent." };
    }
    let preVerifyContent: string | null = null;
    const sessionMeta = this.getSessionMeta(sessionName);
    const runtime = sessionMeta.runtime;
    let runtimeAdvisory: string | undefined;
    const bindingChanged = () => JSON.stringify(this.getSessionMeta(sessionName)) !== JSON.stringify(sessionMeta);
    const changedRecipient = (sent = false): SendResult => ({ ok: false, sessionName, sent, reason: "target_runtime_conflict",
      error: sent ? "Recipient binding changed after paste; Enter was not sent." : "Recipient binding changed; no text was sent." });
    const checkClaudeTarget = async (): Promise<SendResult | null> => {
      if (runtime !== "claude-code") return null;
      if (bindingChanged()) return changedRecipient();
      const observation = await this.claudeDeliveryObservation(sessionName, sessionMeta.pane, sessionMeta.resumeToken, sessionMeta.rotation);
      if (bindingChanged()) return changedRecipient();
      if (observation.state === "idle_shell" || observation.state === "conflict") {
        return { ok: false, sessionName, sent: false, reason: observation.state === "idle_shell" ? "target_runtime_not_running" : "target_runtime_conflict",
          error: `Refused: ${observation.detail}. No text was sent.` };
      }
      if (observation.state === "unknown") runtimeAdvisory = `runtime: ${observation.detail}; delivery proceeds without verified native identity.`;
      return null;
    };
    // S01/S02 P2 observation context, frozen at attempt entry before any await.
    const observed = this.captureObserver ? {
      attemptId: randomUUID(),
      binding: Object.freeze({ sessionName, nodeId: sessionMeta.nodeId, occupant: sessionMeta.occupant, pane: sessionMeta.pane }),
      pre: (opts?.verify ? { state: "not_reached" } : { state: "not_requested" }) as CaptureSlot,
      post: (opts?.verify ? { state: "not_reached" } : { state: "not_requested" }) as CaptureSlot,
      sentHash: null as string | null,
    } : null;
    const observe = (result: SendResult): SendResult => {
      if (result.ok && runtimeAdvisory) result = { ...result, warning: [runtimeAdvisory, result.warning].filter(Boolean).join(" ") };
      if (observed && this.captureObserver) {
        safeRecord(this.captureObserver, {
          seam: "send_verify",
          attemptId: observed.attemptId,
          binding: observed.binding,
          runtime,
          sentHash: observed.sentHash,
          pre: observed.pre,
          post: observed.post,
          regexResult: pickDefined(result, ["ok", "outcome", "verified", "reason"]),
          completedAt: this.now().toISOString(),
        });
      }
      return result;
    };
    const waitForIdleMs = opts?.waitForIdleMs;
    const waitMode = waitForIdleMs !== undefined;
    let waitEvidence: Pick<SendResult, "activity" | "waitedMs" | "attempts"> = {};

    if (sessionMeta.attachmentType === "external_cli") {
      return {
        ok: false,
        sessionName,
        reason: "transport_unavailable",
        error: `Session '${sessionName}' is attached as an external CLI node. Inbound tmux transport is unavailable for this target.`,
      };
    }

    // #142 — a shell label may be an idle shell or a managed launch wrapper.
    // Non-Claude runtimes retain their existing proof requirement. Claude ordinary
    // delivery applies its distinct uncertainty policy at the input boundary below.
    const unverifiedShell = runtime && runtime !== "terminal" && runtime !== "claude-code"
      ? await this.unverifiedShellForeground(sessionName, runtime, sessionMeta.pane, sessionMeta.resumeToken) : null;
    if (runtime && unverifiedShell) {
      return observe({
        ok: false,
        sessionName,
        sent: false,
        reason: "target_runtime_unverified",
        error: `Refused: '${sessionName}' reports ${unverifiedShell} as the foreground command, but OpenRig could not verify its expected ${runtime} agent in the bound pane. The agent may still be running behind a wrapper. No text was sent.`,
      });
    }

    if (waitForIdleMs !== undefined) {
      if (opts?.force) {
        return {
          ok: false,
          sessionName,
          reason: "invalid_wait_for_idle",
          error: "--wait-for-idle cannot be combined with force. No text was sent.",
          sent: false,
        };
      }
      if (!Number.isFinite(waitForIdleMs) || waitForIdleMs <= 0) {
        return {
          ok: false,
          sessionName,
          reason: "invalid_wait_for_idle",
          error: "waitForIdleMs must be a positive number. No text was sent.",
          sent: false,
        };
      }
    }

    // 1. Resolve the session through the classified probe (OPR.0.5.4.2): a
    // transport blip must never read as a dead seat, and absence is only ever
    // asserted on positive tmux evidence.
    try {
      const target = this.absenceProbeTarget(sessionName);
      const observedAt = instantOf(this.now());
      const probe = await this.tmuxAdapter.probeSession(sessionName);
      if (probe.state === "absent") {
        this.recordSessionMissingVerdict(target, observedAt);
        return {
          ok: false,
          sessionName,
          reason: "session_missing",
          error: `Session '${sessionName}' not found: tmux reports no session with this name. No text was sent. Check available sessions with: rig ps --nodes`,
        };
      }
      if (probe.state === "transport_unavailable") {
        return {
          ok: false,
          sessionName,
          reason: "tmux_unavailable",
          error: `The terminal host (the hc core) could not be reached (${probe.cause}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        sessionName,
        reason: "tmux_unavailable",
        error: `The tmux session probe failed unexpectedly (${err instanceof Error ? err.message : String(err)}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
      };
    }

    // SUBMIT-ONLY (mechanics-gate fix, desk ruling d9b3989a): the single Enter retry for staged
    // text. Types NOTHING; verifies the pane actually holds the expected staged text FIRST, so a
    // bare Enter can never land on anything else (a permission prompt, someone else's input).
    if (opts?.submitOnly) {
      if (text.length > 0) {
        return { ok: false, sessionName, reason: "invalid_submit_only", error: "submitOnly sends no text — the text argument must be empty." };
      }
      const expected = opts.expectedStagedText ?? "";
      if (expected.trim().length === 0) {
        return { ok: false, sessionName, reason: "invalid_submit_only", error: "submitOnly requires expectedStagedText — the Enter is only pressed onto the exact staged content." };
      }
      const recordMismatch = (pane: string | null): void => {
        if (!opts.requireFullStagedText || !opts.onStartupMismatch) return;
        try {
          const evidence = startupSubmissionEvidence(pane, expected, opts.submitOnlyCaptureLines ?? 50, runtime);
          if (evidence) opts.onStartupMismatch(evidence);
        } catch { /* Observation has no delivery authority. */ }
      };
      let pane: string | null;
      try {
        pane = await this.runStage(
          "session_transport.submit_only_precheck",
          () => this.tmuxAdapter.capturePaneContent(sessionName, opts.submitOnlyCaptureLines ?? 50),
        );
      } catch (error) {
        recordMismatch(null);
        throw error; // Preserve the existing guarded/unguarded error handling.
      }
      const staged = opts.requireFullStagedText
        ? inspectStartupStagedText(pane, expected, runtime) === "staged"
        : hasExpectedStagedText(pane, expected, runtime);
      if (!staged) {
        recordMismatch(pane);
        return {
          ok: false,
          sessionName,
          reason: "staged_mismatch",
          error: `submitOnly refused: the pane of '${sessionName}' does not show the expected staged text — pressing Enter here could drive something else entirely. Nothing was submitted.`,
        };
      }
      const targetFailure = await checkClaudeTarget();
      if (targetFailure) return targetFailure;
      const submitResult = await this.runStage(
        "session_transport.submit",
        () => this.tmuxAdapter.submitInput(sessionName),
        (result) => result.ok ? "ok" : "failed",
      );
      if (!submitResult.ok) {
        return { ok: false, sessionName, reason: "submit_failed", outcome: "failed", error: `submitOnly: Enter did not land on '${sessionName}': ${submitResult.message}` };
      }
      return observe({ ok: true, sessionName, outcome: "rendered-unconfirmed", submitOnly: true });
    }

    // #1084: when send() already waited lease-free (preWaitedIdle), the wait
    // below is skipped; otherwise wait here, exactly as before
    // (typing-guard flip and unresolvable-target races keep today's behavior).
    if (waitForIdleMs !== undefined && !opts?.preWaitedIdle) {
      const waitResult = await this.waitForIdle({
        sessionName,
        runtime,
        attachmentType: sessionMeta.attachmentType,
        timeoutMs: waitForIdleMs,
        binding: observed?.binding,
        readinessFromPaneOnly: opts?.readinessFromPaneOnly === true,
      });
      waitEvidence = {
        activity: waitResult.activity,
        waitedMs: waitResult.waitedMs,
        attempts: waitResult.attempts,
      };
      if (!waitResult.ok) {
        return {
          ok: false,
          sessionName,
          reason: waitResult.reason,
          error: waitResult.error,
          sent: false,
          ...waitEvidence,
        };
      }
    } else if (opts?.preWaitedIdle && waitForIdleMs !== undefined) {
      // Occupant check (review round 3): the lease started only after the
      // pre-wait, so refuse when the seat changed hands meanwhile, exactly
      // as main refuses with guard_target_changed. No new refusal.
      const preGuard = this.tmuxAdapter.deliveryGuard;
      if (preGuard && opts.preWaitBound) {
        const current = preGuard.target(sessionName);
        if (JSON.stringify(opts.preWaitBound) !== JSON.stringify(current)) {
          return {
            ok: false,
            sessionName,
            sent: false,
            reason: "guard_target_changed",
            error: "Input target/occupant changed; no input written.",
            activity: opts.preWaitedIdle.activity,
            waitedMs: opts.preWaitedIdle.waitedMs,
            attempts: opts.preWaitedIdle.attempts,
          };
        }
      }
      // Idle re-check (review round 1 + bot round 2): the wait-mode contract
      // holds at type time too — only idle types. The budget is measured
      // from the ORIGINAL deadline (lease-queue time counts too), so the
      // total wait never exceeds what the caller asked for. Below one poll
      // interval, waiting buys nothing: one unraced observation decides, so
      // an idle seat at a dead budget still sends instead of losing a race
      // against a zero timer.
      const preEvidence = opts.preWaitedIdle;
      const deadlineRemainingMs = preEvidence.deadlineAt - this.waitClock.nowMs();
      if (deadlineRemainingMs > this.waitForIdlePollMs) {
        const rewait = await this.waitForIdle({
          sessionName,
          runtime,
          attachmentType: sessionMeta.attachmentType,
          timeoutMs: deadlineRemainingMs,
          // Message-only: the re-wait runs on the leftover budget, but the
          // timeout names the configured --wait-for-idle value.
          timeoutLabelMs: waitForIdleMs,
          binding: observed?.binding,
          readinessFromPaneOnly: opts.readinessFromPaneOnly === true,
        });
        waitEvidence = {
          activity: rewait.activity,
          waitedMs: preEvidence.waitedMs + rewait.waitedMs,
          attempts: preEvidence.attempts + rewait.attempts,
        };
        if (!rewait.ok) {
          return {
            ok: false,
            sessionName,
            reason: rewait.reason,
            error: rewait.error,
            sent: false,
            ...waitEvidence,
          };
        }
      } else {
        const recheck = await this.classifySendReadiness({
          sessionName,
          runtime,
          attachmentType: sessionMeta.attachmentType,
          binding: observed?.binding,
          readinessFromPaneOnly: opts.readinessFromPaneOnly === true,
        });
        if (recheck.state !== "idle") {
          const late: { reason: string; error: string } =
            recheck.state === "needs_input"
              ? {
                  reason: "target_needs_input",
                  error: needsInputRefusal(sessionName, recheck),
                }
              : recheck.state === "unknown"
                ? {
                    reason: "target_activity_unknown",
                    error: `Target activity could not be determined (${recheck.reason}) when the ${String(waitForIdleMs)}ms wait ended. No text was sent.`,
                  }
                : {
                    reason: "wait_for_idle_timeout",
                    error: `Target was still busy (${recheck.reason}) when the ${String(waitForIdleMs)}ms wait ended. No text was sent.`,
                  };
          return {
            ok: false,
            sessionName,
            sent: false,
            reason: late.reason,
            error: late.error,
            activity: recheck,
            waitedMs: preEvidence.waitedMs,
            attempts: preEvidence.attempts + 1,
          };
        }
        waitEvidence = {
          activity: recheck,
          waitedMs: preEvidence.waitedMs,
          attempts: preEvidence.attempts + 1,
        };
      }
    }

    // 2. OPR.0.4.1.10 — robust prompt/permission + mid-work guard on the DEFAULT path.
    // Runs the same detector previously reachable only via --wait-for-idle: fresh runtime-hook primary
    // (within the send-readiness window) + hardened capture-pane fallback. This closes the rig-send
    // prompt-injection footgun — a message can never select/submit/approve another agent's prompt by
    // default. OPR.0.4.3.28 correction + fast-follow: only POSITIVE picker/approval evidence
    // (needs_input) FAILS CLOSED (refuse, or an audited --dangerously-interact override). Every other
    // state now PROCEEDS with a non-blocking advisory: UNKNOWN (absent/stale/failed telemetry) and
    // RUNNING (mid-work, busy) both send-and-advise — busy/uncertain is not authority to block
    // communication. --force is a no-op on this path now (kept for back-compat) and never bypasses
    // the positive-picker guard (FR-4 — the footgun separation). The advisory is carried on the
    // success result via `warning` so the honest telemetry is surfaced.
    let sendAdvisory: string | undefined;
    let promptOverride = false;
    if (waitForIdleMs === undefined) {
      const readiness = await this.classifySendReadiness({
        sessionName,
        runtime,
        attachmentType: sessionMeta.attachmentType,
        binding: observed?.binding,
      });

      // Single state dispatch (B1 code-review fix): flattened so `unknown` ALWAYS attaches the advisory
      // regardless of whether --dangerously-interact was passed — the deliberate-override branch no
      // longer bypasses unknown handling.
      if (readiness.state === "needs_input") {
        // The POSITIVE picker/approval footgun. --dangerously-interact is the deliberate audited
        // override (reason required + an auditable record persisted BEFORE the send; fail closed if it
        // cannot be audited so an unauditable override never sends). Otherwise refuse with the
        // proceed-path. This is the ONLY state --dangerously-interact bypasses.
        if (opts?.dangerouslyInteract && readiness.evidenceSource === "runner_sidecar") {
          // The override sends UNBRACKETED input, which a runner splits per line. A
          // runner's needs-input is never a prompt to drive, so the override is refused before any audit.
          return {
            ok: false,
            sessionName,
            sent: false,
            reason: "runner_input_no_override",
            activity: readiness,
            error: needsInputRefusal(sessionName, readiness),
          };
        }
        if (opts?.dangerouslyInteract) {
          if (!opts.reason || opts.reason.trim().length === 0) {
            return {
              ok: false,
              sessionName,
              reason: "dangerously_interact_requires_reason",
              error: "--dangerously-interact requires --reason explaining why the prompt is being driven. No text was sent.",
            };
          }
          const audit = this.recordPromptOverride({
            sessionName,
            readiness,
            actorSession: opts.actorSession ?? null,
            overrideReason: opts.reason,
          });
          if (!audit.ok) {
            return {
              ok: false,
              sessionName,
              reason: "prompt_override_audit_unavailable",
              activity: readiness,
              error: `Refused: --dangerously-interact requires an auditable override record, which could not be persisted (${audit.reason}). No text was sent.`,
            };
          }
          // Audited answers use unbracketed input; a choice may submit itself.
          promptOverride = true;
        } else {
          return {
            ok: false,
            sessionName,
            ...(opts?.messageClass === "nudge" ? { sent: false } : {}),
            reason: "target_needs_input",
            activity: readiness,
            error: needsInputRefusal(sessionName, readiness),
          };
        }
      } else if (readiness.state === "unknown" && readiness.evidenceSource === "runner_sidecar" && RUNNER_SEAM_FAILURES.has(readiness.reason)) {
        return {
          ok: false,
          sessionName,
          sent: false,
          reason: "target_runner_unverified",
          activity: readiness,
          error: `Refused: '${sessionName}' is a runner-hosted seat, and OpenRig could not confirm that its runner holds the pane (${readiness.reason}). No text was sent.`,
        };
      } else if (readiness.state === "unknown") {
        // OPR.0.4.3.28 correction — INVERT the fail-closed-on-unknown default. Absent/stale/failed
        // telemetry is NOT positive picker evidence, so the send PROCEEDS. Diagnose the producer link
        // and carry it as a NON-blocking advisory (`warning` on the success result) — ALWAYS, whether
        // or not --dangerously-interact was passed (B1 code-review fix) — so the honest telemetry is
        // surfaced without ever blocking communication. Hooks are advisory telemetry, not authority
        // over whether agents can talk.
        const linkDiagnosis = await this.diagnoseProducerLink(sessionName);
        sendAdvisory = `producer-link: ${linkDiagnosis} — activity could not be determined (${readiness.reason}); sent anyway (telemetry is advisory).`;
        // fall through to the send below.
      } else if (readiness.state === "running") {
        // OPR.0.4.3.28 fast-follow (advisor audit-catch, pm-ruled a founder-principle residual):
        // busy is NOT a block. Downgrade the old mid_work HARD REFUSE to a non-blocking advisory —
        // attach it on the success result + PROCEED (mirrors the unknown inversion). --force is now a
        // no-op here (the option is kept for back-compat). needs_input (positive picker) remains the
        // ONLY hard refuse; unknown/stale/missing already proceed-with-advisory above.
        sendAdvisory = `target pane appears mid-task; sent anyway (busy is advisory, not a block).`;
        // fall through to the send below.
      }
      // idle (or running/unknown — now advisory-and-proceed) → proceed to send.
      // OF-120: a Pi/OMP runner that answered idle or running may still have an attention the sender should hear about.
      if ((readiness.state === "idle" || readiness.state === "running") && readiness.evidenceSource === "runner_sidecar") {
        const attention = this.runnerAttentionAdvisory(sessionName, runtime);
        if (attention) sendAdvisory = sendAdvisory ? `${sendAdvisory} ${attention}` : attention;
      }
    }

    if (opts?.verify) {
      const captureSeq = observed ? nextCaptureSeq++ : 0;
      try {
        preVerifyContent = await this.runStage(
          "session_transport.pre_capture",
          () => runtime === "terminal" || !verificationSnippet(text).envelope ? this.tmuxAdapter.capturePaneContent(sessionName, 30)
            : this.tmuxAdapter.capturePaneContent(sessionName, 30, { joinWrappedLines: true }),
        );
        if (observed) observed.pre = captureSlot(preVerifyContent, this.now().toISOString(), captureSeq);
      } catch {
        preVerifyContent = null;
        if (observed) observed.pre = { state: "unavailable", cause: "capture_error", capturedAt: this.now().toISOString(), captureSeq };
      }
    }

    // GHOST-STAGE (h): delivered-at latency. At the WRITE moment (after any idle-wait), stamp how long
    // the message waited since it was composed (opts.stampISO). appendDeliveredSegment flags ONLY a
    // genuinely delayed delivery (≥ 10s) — a delayed-lifecycle-message forensic — and is a no-op for
    // sub-threshold gaps or unenveloped sends. sent-ISO + the rendered delta = absolute delivered time.
    if (opts?.stampISO) {
      text = appendDeliveredSegment(text, this.now().getTime() - Date.parse(opts.stampISO));
    }

    // Recheck the selected recipient after readiness/capture awaits, at the input boundary.
    const targetFailure = await checkClaudeTarget();
    if (targetFailure) return observe(targetFailure);

    // A lone CR is an explicit key, never a message or an implicit submit retry.
    if (opts?.dangerouslyInteract && text === "\r") {
      if (!promptOverride) return observe({ ok: false, sessionName, sent: false, reason: "target_needs_input_unconfirmed", error: "A bare Enter requires a detected, auditable prompt. Nothing was sent." });
      const result = await this.tmuxAdapter.submitInput(sessionName, opts.beforeWrite, { blocked: "allow" });
      if (!result.ok) return observe({ ok: false, sessionName, sent: false, reason: "submit_failed", error: `Enter failed for '${sessionName}': ${result.message}` });
      return observe({ ok: true, sessionName, sent: true, verified: false, outcome: "rendered-unconfirmed", promptInteraction: "enter-sent" });
    }

    // A nudge never adds text to a visible draft, even when a fresh hook says idle.
    // When the pane is blind, the latest settled typed outcome is the only retained
    // evidence that this node may still hold our own unsubmitted text.
    if (opts?.messageClass === "nudge") {
      const pane = await probeSessionActivity({ sessionName, runtime, attachmentType: sessionMeta.attachmentType as BindingAttachmentType | null,
        tmuxAdapter: this.tmuxAdapter, host: this.host, now: this.now(), clock: { now: () => instantOf(this.now()) }, forcePaneRead: true,
        captureObserver: this.captureObserver, binding: observed?.binding, paneComposerParsers: this.paneComposerParsers });
      const stagedWhenBlind = pane.state === "unknown" && sessionMeta.nodeId !== null &&
        this.outboxPorts.outbox.lastTypedOutcome(sessionMeta.nodeId)?.detail === "submit_failed";
      if (pane.state === "needs_input" || stagedWhenBlind) {
        const activity: AgentActivity = stagedWhenBlind ? { ...pane, state: "needs_input", reason: "staged_text_unconfirmed" } : pane;
        return observe({ ok: false, sessionName, sent: false, reason: "target_needs_input", activity,
          error: stagedWhenBlind
            ? `Refused: the pane of '${sessionName}' could not be read after its latest typed delivery failed Enter. Inspect the seat before retrying; no text was sent.`
            : needsInputRefusal(sessionName, activity) });
      }
    }

    // OF-148: every delivery except an audited prompt answer (unbracketed key input) is a bracketed paste. The same rule as
    // the entry of send(), at the one place that decides bracketed or not.
    if (!promptOverride && containsPasteTerminator(text)) return observe(pasteTerminatorRefusal(sessionName));

    // hc cutover: an ordinary message to an hc seat is ONE `terminal.send` (paste, the core's own pause, Enter), so there
    // is no 200 ms sleep and no separate Enter, and no half-sent state to repair. Its silence is `delivery_outcome_unknown`:
    // never retried from here (see HcDelivery). An audited prompt answer is the exception: it must reach a dialog that
    // `terminal.send` refuses, so it keeps the staged text, the check and the Enter, each with `blocked: "allow"`.
    // Until a daemon wires HcDelivery the adapter in hand is tmux's, so an hc-labelled row keeps the tmux-shaped calls.
    const hcDelivery = this.hcDelivery;
    const hcSeat = sessionMeta.attachmentType === "hc" && this.hcDelivery !== undefined;
    const viaHc = hcSeat && !promptOverride;
    const hcPath = hcSeat ? { path: "hc" as const } : {};
    let hcVerified = false;
    if (viaHc && hcDelivery) {
      // Exactly once: an agent seat's message carries a short token derived from its delivery identity, so a send whose reply
      // was lost is settled by finding it on the screen and a retry of the same message finds its first landing (see
      // hc-delivery-token). Other seats (a plain terminal) take the text as it is. workspaces-aykx: so does a command-led text (a
      // slash command, e.g. `rig send --raw '/model x'`): the runtime reads every line after the command as its arguments, and a
      // slash command is turn-less, so a token could never settle it anyway (hc-delivery.ts). A caller's own token is its own.
      const { text: hcText, token: hcToken, pasteEchoes } = frameHcDelivery(runtime, text, opts);
      if (observed) observed.sentHash = hashSentText(hcText);
      const hcOutcome = await this.runStage(
        "session_transport.hc_submit",
        () => { opts?.beforeWrite?.(); return hcDelivery.deliver(sessionName, hcText, { ...(hcToken ? { token: hcToken } : {}), ...(pasteEchoes ? { pasteEchoes: true } : {}), ...(opts?.beforeWrite ? { beforeInput: opts.beforeWrite } : {}) }); },
        (result) => result.state === "delivered" ? "ok" : "failed",
      );
      const refused = hcRefusal(sessionName, hcOutcome, waitMode ? waitEvidence : {});
      if (refused) return observe(refused);
      hcVerified = hcOutcome.state === "delivered" && hcOutcome.verified;
    }

    if (!viaHc) {
      // 3. Deliver ordinary messages as paste, audited prompt answers as key input.
      if (observed) observed.sentHash = hashSentText(text);
      const textResult = await this.runStage(
        "session_transport.send_text",
        () => {
          opts?.beforeWrite?.();
          if (promptOverride) return this.tmuxAdapter.sendMessage(sessionName, text, opts?.beforeWrite, { bracketed: false, blocked: "allow" });
          return opts?.beforeWrite ? this.tmuxAdapter.sendMessage(sessionName, text, opts.beforeWrite) : this.tmuxAdapter.sendMessage(sessionName, text);
        },
        (result) => result.ok ? "ok" : "failed",
      );
      if (!textResult.ok) {
        return observe({
          ok: false,
          sessionName,
          reason: "send_failed",
          outcome: "failed",
          error: `Failed to send text to '${sessionName}': ${textResult.message}`,
          ...(waitMode ? { sent: false, ...waitEvidence } : {}),
        });
      }

      // 4. Wait 200ms (spike-proven delay)
      await this.sleep(200);

      if (runtime === "claude-code" && bindingChanged()) return observe(changedRecipient(true));

      if (promptOverride) {
        const pane = await this.runStage("session_transport.prompt_override_pre_submit_capture",
          () => this.tmuxAdapter.capturePaneContent(sessionName, 50)).catch(() => null);
        if (runtime === "claude-code" && bindingChanged()) return observe(changedRecipient(true));
        if (!promptAnswerStaged(pane, text, runtime)) {
          return observe({ ok: true, sessionName, ...hcPath, sent: true, verified: false, outcome: "rendered-unconfirmed", promptInteraction: "unverified",
            warning: "prompt-override: answer sent as unbracketed input; submission unverified. No trailing Enter: the complete answer is not visibly staged (it may have been consumed, the prompt changed, or observation is unavailable)." });
        }
        sendAdvisory = "prompt-override: answer sent as unbracketed input; Enter submitted the complete still-staged answer.";
      }

      // 5. Submit (Enter)
      const submitResult = await this.runStage(
        "session_transport.submit",
        () => { opts?.beforeWrite?.(); return promptOverride ? this.tmuxAdapter.submitInput(sessionName, opts?.beforeWrite, { blocked: "allow" })
          : opts?.beforeWrite ? this.tmuxAdapter.submitInput(sessionName, opts.beforeWrite) : this.tmuxAdapter.submitInput(sessionName); },
        (result) => result.ok ? "ok" : "failed",
      );
      if (!submitResult.ok) {
        return observe({
          ok: false,
          sessionName,
          reason: "submit_failed",
          outcome: "failed",
          error: `Text is visible in '${sessionName}' but was not submitted (Enter failed). The agent may need manual attention.`,
          ...(waitMode ? { sent: true, ...waitEvidence } : {}),
        });
      }
    }

    const interaction = promptOverride ? { promptInteraction: "enter-sent" as const } : {};

    // The core's `started` is a positive acknowledgement (the program went working on the text); it needs no second look.
    if (hcVerified) return observe({ ok: true, sessionName, ...hcPath, verified: true, outcome: "delivered", ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });

    // 6. Verify if requested. At this point text + Enter BOTH succeeded, so the
    // message LANDED; the capture only re-confirms the render. Not re-confirming
    // (a TUI redraw race, or the capture throwing) is therefore the honest
    // middle outcome `rendered-unconfirmed` — never a failure (OPR.99.0.6.3).
    if (opts?.verify) {
      await this.sleep(500);
      const captureSeq = observed ? nextCaptureSeq++ : 0;
      try {
        const content = await this.runStage(
          "session_transport.post_capture",
          () => runtime === "terminal" || !verificationSnippet(text).envelope ? this.tmuxAdapter.capturePaneContent(sessionName, 30)
            : this.tmuxAdapter.capturePaneContent(sessionName, 30, { joinWrappedLines: true }),
        );
        if (observed) observed.post = captureSlot(content, this.now().toISOString(), captureSeq);
        // A terminal prompt is command history, not an agent composer. Preserve
        // its original prefix-count verification even while a command is running.
        const terminal = runtime === "terminal";
        const { snippet, envelope } = terminal ? { snippet: text.slice(0, 40), envelope: false } : verificationSnippet(text);
        // Only Codex gains »; all other runtimes keep the existing boundaries.
        const promptClass = runtime === "codex" ? COMPOSER_PROMPT_CLASS : "❯›";
        const transcript = terminal ? (pane: string | null) => pane ?? ""
          : (pane: string | null) => envelope ? verificationTranscript(pane, promptClass)
            : normalizeVerificationText(verificationTranscript(pane, promptClass));
        const count = envelope ? (pane: string, expected: string) => countEnvelopeOccurrences(pane, expected, promptClass) : countOccurrences;
        const preCount = count(transcript(preVerifyContent), snippet);
        const postCount = count(transcript(content), snippet);
        const verified = postCount > preCount;
        return observe({ ok: true, sessionName, ...hcPath, ...interaction, verified, outcome: verified ? "delivered" : "rendered-unconfirmed", ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });
      } catch {
        if (observed?.post.state === "not_reached") {
          observed.post = { state: "unavailable", cause: "capture_error", capturedAt: this.now().toISOString(), captureSeq };
        }
        return observe({ ok: true, sessionName, ...hcPath, ...interaction, verified: false, outcome: "rendered-unconfirmed", ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });
      }
    }

    return observe({ ok: true, sessionName, ...hcPath, ...interaction, ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });
  }

  private runStage<T>(
    site: string,
    fn: () => Promise<T>,
    classify?: (value: T) => "ok" | "failed",
  ): Promise<T> {
    return this.slowOpRecorder?.runStage
      ? this.slowOpRecorder.runStage(site, fn, classify)
      : fn();
  }

  /** Wait on the existing classifier without occupying the input/lifecycle lease. */
  async waitUntilIdle(sessionName: string, timeoutMs: number, signal?: AbortSignal): Promise<IdleWaitOutcome> {
    const meta = this.getSessionMeta(sessionName);
    return this.waitForIdle({ sessionName, runtime: meta.runtime, attachmentType: meta.attachmentType, timeoutMs, signal,
      binding: { sessionName, nodeId: meta.nodeId, occupant: meta.occupant, pane: meta.pane } });
  }

  private async waitForIdle(input: {
    sessionName: string;
    runtime: string | null;
    attachmentType: string | null;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    binding?: ObservedBinding | undefined;
    readinessFromPaneOnly?: boolean;
    // Optional display value for timeout messages. The deadline always comes
    // from timeoutMs; when set, expiry reports this value instead, so a
    // re-wait running on a leftover budget still names the configured wait.
    timeoutLabelMs?: number;
  }): Promise<
    | { ok: true; activity: AgentActivity; waitedMs: number; attempts: number }
    | { ok: false; reason: string; error: string; activity: AgentActivity; waitedMs: number; attempts: number }
  > {
    // ONE deadline. UNKNOWN is retried like busy and never authorizes the send. No observation
    // starts after the deadline (one starting exactly at it races a 0 ms timer), each one is raced
    // against the time left, and one that completes after the deadline is discarded, so a late idle
    // can never lead to input. At expiry the result names the last observation that completed in
    // time; waitedMs is the wait itself.
    const deadline = this.waitClock.nowMs() + input.timeoutMs;
    let attempts = 0;
    let last: AgentActivity | null = null;
    const labelMs = input.timeoutLabelMs ?? input.timeoutMs;
    const expire = () => {
      const count = `${String(attempts)} observation${attempts === 1 ? "" : "s"}`;
      const activity: AgentActivity = last ?? {
        state: "unknown", reason: "no_observation_in_time", evidenceSource: "pane_heuristic",
        sampledAt: instantOf(this.now()), evidence: null,
      };
      return activity.state === "unknown"
        ? {
          ok: false as const,
          reason: "target_activity_unknown",
          error: last
            ? `Target activity could not be determined (${activity.reason}) when the ${String(labelMs)}ms wait ended (${count}). No text was sent.`
            : `Target activity could not be determined: no observation completed within the ${String(labelMs)}ms wait. No text was sent.`,
          activity, waitedMs: input.timeoutMs, attempts,
        }
        : {
          ok: false as const,
          reason: "wait_for_idle_timeout",
          error: `Target was still busy (${activity.reason}) when the ${String(labelMs)}ms wait ended (${count}). No text was sent.`,
          activity, waitedMs: input.timeoutMs, attempts,
        };
    };

    const cancelled = () => ({
      ok: false as const,
      reason: "preparation_cancelled",
      error: "Managed preparation ended; no compact authorized.",
      activity: last ?? {
        state: "unknown" as const, reason: "preparation_cancelled", evidenceSource: "pane_heuristic" as const,
        sampledAt: instantOf(this.now()), evidence: null,
      },
      waitedMs: Math.max(0, Math.min(input.timeoutMs, input.timeoutMs - (deadline - this.waitClock.nowMs()))),
      attempts,
    });

    for (;;) {
      if (input.signal?.aborted) return cancelled();
      if (attempts > 0 && this.waitClock.nowMs() > deadline) return expire();
      attempts++;
      const activity = await this.observeReadinessWithin(input, deadline - this.waitClock.nowMs());
      if (input.signal?.aborted) return cancelled();
      if (activity === null || this.waitClock.nowMs() > deadline) return expire();
      last = activity;
      const waitedMs = input.timeoutMs - (deadline - this.waitClock.nowMs());

      if (activity.state === "idle") {
        return { ok: true, activity, waitedMs, attempts };
      }

      if (activity.state === "needs_input") {
        return {
          ok: false,
          reason: "target_needs_input",
          error: activity.evidenceSource === "runner_sidecar" && activity.reason === RUNNER_PASTE_OPEN_REASON
            ? pasteOpenRefusal(input.sessionName)
            : activity.evidenceSource === "runner_sidecar" && activity.reason === RUNNER_PASTE_LEFTOVER_REASON
            ? pasteLeftoverRefusal(input.sessionName)
            : `Target requires attention (${activity.reason}). No text was sent.`,
          activity,
          waitedMs,
          attempts,
        };
      }

      const remainingMs = deadline - this.waitClock.nowMs();
      if (remainingMs <= 0) return expire();
      await this.sleep(Math.min(this.waitForIdlePollMs, remainingMs));
    }
  }

  /** One readiness observation, raced against the time left before the wait's deadline. Null
   *  when the deadline wins; the abandoned observation is ignored, never delivered on. */
  private async observeReadinessWithin(
    input: { sessionName: string; runtime: string | null; attachmentType: string | null; binding?: ObservedBinding | undefined; readinessFromPaneOnly?: boolean },
    remainingMs: number,
  ): Promise<AgentActivity | null> {
    const observation = this.classifySendReadiness(input);
    observation.catch(() => undefined);
    let cancel: (() => void) | undefined;
    try {
      return await Promise.race([
        observation,
        new Promise<null>((resolve) => { cancel = this.scheduleDeadline(Math.max(0, remainingMs), () => { resolve(null); }); }),
      ]);
    } finally {
      cancel?.();
    }
  }

  private async claudeDeliveryObservation(sessionName: string, pane: string | null, resumeToken: string | null, rotation: ClaudeResumeRotation | null = null): Promise<ClaudeDeliveryObservation> {
    const unknown = { state: "unknown" as const, detail: "Claude runtime observation or older launch binding is unavailable" };
    try {
      const panes = await this.tmuxAdapter.listPanes(sessionName);
      if (panes.length > 1 || (pane && panes.length === 1 && panes[0]?.id !== pane)) {
        return { state: "conflict", detail: "The session does not have the single expected bound pane" };
      }
      if (!pane || panes.length === 0) return unknown;
      const [sessionPid, panePid] = await Promise.all([this.tmuxAdapter.getPanePid(sessionName), this.tmuxAdapter.getPanePid(pane)]);
      if (sessionPid && panePid && sessionPid !== panePid) return { state: "conflict", detail: "The session and bound pane name different processes" };
      const observation = await observeClaudeDelivery({ target: pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses, expectedToken: resumeToken, rotation });
      // Refusal already has positive evidence; a later failed read cannot erase it.
      if (observation.state === "conflict" || observation.state === "idle_shell") return observation;
      const after = await this.tmuxAdapter.listPanes(sessionName);
      if (after.length > 1 || (after.length === 1 && after[0]?.id !== pane)) return { state: "conflict", detail: "The bound pane changed during delivery verification" };
      const currentPid = await this.tmuxAdapter.getPanePid(pane);
      if (panePid && currentPid && panePid !== currentPid) return { state: "conflict", detail: "The bound pane process changed during delivery verification" };
      return after.length === 0 || !sessionPid || !panePid || !currentPid ? unknown : observation;
    } catch { return unknown; }
  }

  /** Shell label without positive native proof; not proof of an idle shell or stopped agent.
   * Null when no shell label is observed, or the expected native process is verified. */
  private async unverifiedShellForeground(sessionName: string, runtime: string, pane: string | null, resumeToken: string | null): Promise<string | null> {
    let paneCommand: string | null;
    try {
      paneCommand = await this.tmuxAdapter.getPaneCommand(sessionName);
    } catch {
      return null;
    }
    if (!paneCommand || !isShellForeground(paneCommand)) return null;
    if (runtime === "codex" && pane) {
      // Reuse stable, foreground, pane-descendant Codex proof. A resumed process
      // must name this session's token. Stale UI, a Node
      // launcher alone, missing observations or a native process elsewhere cannot clear it.
      const native = await verifyCodexPaneProcess({ target: sessionName, tmux: this.tmuxAdapter,
        listProcesses: this.listProcesses, expectedToken: resumeToken });
      if (native) { if (await this.tmuxAdapter.getPanePid(pane).catch(() => null) === native.panePid) return null; }
    }
    return paneCommand.replace(/^-/, "");
  }

  /** The runner's answer, or null for "ask today's logic". Review D1: a sidecar outlives a SIGKILLed runner
   *  for up to its alive window, and on --wait-for-idle the shell refusal runs once, BEFORE the wait. So an
   *  answer is believed only while the pane's foreground is observed and is not a shell. Reviews N1-N3:
   *  - only a runtime the source declares is asked (the seam guard), and never with no runtime;
   *  - an answer that throws, a pane-command read that throws or returns nothing, and a shell foreground
   *    all read unknown from the runner (never idle), and refuse on every path (RUNNER_SEAM_FAILURES).
   *  One rule, at the seam, for every runtime. */
  private async runnerReadiness(input: { sessionName: string; runtime: string | null; binding?: ObservedBinding | undefined }): Promise<AgentActivity | null> {
    const source = this.runnerSendReadiness;
    if (!source || !input.runtime) return null;
    if (!source.runtimes.has(input.runtime)) return null;
    const runtime = input.runtime;
    const failClosed = (reason: string, evidence: string | null = null): AgentActivity => ({
      state: "unknown", reason, evidenceSource: "runner_sidecar", sampledAt: instantOf(this.now()), evidence, runtime,
    });
    let answer: AgentActivity | null;
    try {
      answer = await source.ask({ sessionName: input.sessionName, nodeId: input.binding?.nodeId ?? null, runtime });
    } catch {
      return failClosed("runner_readiness_unavailable");
    }
    if (!answer) return null;
    let paneCommand: string | null;
    try {
      paneCommand = await this.tmuxAdapter.getPaneCommand(input.sessionName);
    } catch {
      paneCommand = null;
    }
    if (!paneCommand) return failClosed("runner_foreground_unobserved");
    if (isShellForeground(paneCommand)) return failClosed("runner_not_foreground", `pane foreground: ${paneCommand.replace(/^-/, "")}`);
    return { ...answer, evidenceSource: "runner_sidecar", runtime };
  }

  /** OF-120: what the sender should hear when a Pi/OMP runner answered a plain send but its seat last reported an
   *  attention (a model or provider error, or an approval request the runner cancelled). The runner's answer is the
   *  gate; the attention stays display evidence (the Notification hook), so this only words an advisory and never
   *  refuses. Null for any other runtime and when the
   *  latest hook is anything else, which is the case once the next turn has started. */
  private runnerAttentionAdvisory(sessionName: string, runtime: string | null): string | null {
    if (runtime !== "pi") return null;
    let latest: AgentActivity | null | undefined;
    try { latest = this.agentActivityStore?.getLatestForNode({ sessionName, now: this.now() }); } catch { return null; }
    if (latest?.evidenceSource !== "runtime_hook" || latest.rawEvent !== "Notification") return null;
    if (!latestHookWaitsOnPerson(latest, runtime)) return null;
    if (latest.rawSubtype === "runtime_error") {
      return `the seat's runner last reported a model or runtime error (runtime_error) that no new turn has cleared; sent anyway (the runner accepts input).`;
    }
    if (latest.rawSubtype === "permission_prompt") {
      return `the seat's runner cancelled an approval request (permission_prompt) that no new turn has cleared; sent anyway (the runner accepts input).`;
    }
    return null;
  }

  private async classifySendReadiness(input: {
    sessionName: string;
    runtime: string | null;
    attachmentType: string | null;
    binding?: ObservedBinding | undefined;
    readinessFromPaneOnly?: boolean;
  }): Promise<AgentActivity> {
    // A runner-hosted seat answers from its runner, before any hook or pane
    // heuristic, so a reply ending in a question can never read as a prompt. All three callers (the default
    // send, the wait loop, the recheck after a wait) come through here. Pane-only readiness asks the pane.
    if (!input.readinessFromPaneOnly) {
      const runner = await this.runnerReadiness(input);
      if (runner) return runner;
    }
    const now = this.now();
    // decisionView: a pda runner's held report is display evidence (OF-89), never send authority.
    const hookActivity = decisionView(this.agentActivityStore?.getLatestForNode({
      sessionName: input.sessionName,
      now,
    }));
    // Pane-only readiness never lets a hook authorise a send, but a fresh hook showing work or a
    // waiting person still refuses one, as it does for every other send.
    if (
      input.readinessFromPaneOnly &&
      hookActivity?.evidenceSource === "runtime_hook" &&
      hookActivity.stale !== true &&
      this.hookFreshForSend(hookActivity, now) &&
      (hookActivity.state === "running" || hookActivity.state === "needs_input")
    ) {
      return hookActivity;
    }
    // Use the fresh runtime-hook as the authoritative signal ONLY within the tight send-readiness
    // window. Beyond it (but still inside the looser display freshness) the hook is too old to prove
    // "safe to send now" — fall through to the real-time capture-pane probe (also Codex's sole guard).
    if (
      !input.readinessFromPaneOnly &&
      hookActivity?.evidenceSource === "runtime_hook" &&
      hookActivity.stale !== true
    ) {
      // Fresh hook (within the 15s send window): authoritative for any state.
      if (this.hookFreshForSend(hookActivity, now)) {
        return hookActivity;
      }
      // OPR.0.4.3.28 Part A — a stale-but-latest `idle` hook (older than the 15s
      // send window but still within the 5-min store window, so stale!==true) is
      // SENDABLE. getLatestForNode returns the single newest event by seq, so a
      // latest hook still `idle` proves no newer activity exists (had the seat
      // started work, the latest hook would be UserPromptSubmit/PermissionRequest).
      // A stale NON-idle hook (running/needs_input >15s) still falls through to
      // the pane probe below. No 15s widen; scoped to stale!==true so a
      // truly-abandoned seat (>5min) still degrades to the probe.
      if (hookActivity.state === "idle") {
        // Guard code-review 2026-07-02 (Blocker 1): a NARROW real-time veto
        // before trusting the stale-idle hook — never paste+Enter onto a VISIBLE
        // picker/permission prompt. Only a POSITIVE needs_input from the pane
        // vetoes (→ refuse); an unknown pane (the flaky-Codex case this trust
        // exists for) or a clean idle pane does NOT veto → trust the stale hook.
        const paneVeto = await probeSessionActivity({
          sessionName: input.sessionName,
          runtime: input.runtime,
          attachmentType: input.attachmentType as BindingAttachmentType | null | undefined,
          tmuxAdapter: this.tmuxAdapter,
          host: this.host,
          clock: { now: () => instantOf(this.now()) },
          now,
          captureObserver: this.captureObserver,
          binding: input.binding,
          paneComposerParsers: this.paneComposerParsers,
        });
        if (paneVeto.state === "needs_input") {
          return paneVeto;
        }
        return hookActivity;
      }
    }

    const probe = await probeSessionActivity({
      sessionName: input.sessionName,
      runtime: input.runtime,
      attachmentType: input.attachmentType as BindingAttachmentType | null | undefined,
      tmuxAdapter: this.tmuxAdapter,
      host: this.host,
      clock: { now: () => instantOf(this.now()) },
      now,
      captureObserver: this.captureObserver,
      binding: input.binding,
      paneComposerParsers: this.paneComposerParsers,
      // Pane-only readiness must not send into a status row whose timer hasn't appeared yet.
      timerlessStatusIsLive: input.readinessFromPaneOnly === true,
    });
    // A Codex empty-composer placeholder is also on screen while Codex streams with its status
    // row hidden, so a placeholder-only idle verdict must not override a display-fresh (<5min)
    // running/needs_input hook such as UserPromptSubmit: keep it until it ages out. An `unknown`
    // hook (e.g. SessionStart) carries no evidence of work and does not block.
    if (
      probe.state === "idle" &&
      probe.reason === "idle_prompt" &&
      CODEX_EMPTY_COMPOSER_PATTERN.test(probe.evidence ?? "") &&
      hookActivity?.evidenceSource === "runtime_hook" &&
      hookActivity.stale !== true &&
      (hookActivity.state === "running" || hookActivity.state === "needs_input")
    ) {
      return hookActivity;
    }
    // A latest hook saying the seat waits on a person (approval, picker or elicitation) stays positive
    // picker evidence past the send window, and past the store's freshness window: nothing newer was
    // recorded, so nothing answered it. The pane alone can miss a picker it has no signature for (a
    // Claude AskUserQuestion with option previews read unknown, and a watchdog wake's Enter chose its
    // first option). An UNKNOWN pane keeps the hook's verdict; a pane that reads work or a recognized
    // empty composer shows the seat has moved on.
    if (probe.state === "unknown" && hookActivity && latestHookWaitsOnPerson(hookActivity, input.runtime)) {
      return {
        ...hookActivity,
        state: "needs_input",
        reason: `${hookActivity.rawSubtype ?? hookActivity.rawEvent ?? "needs_input"}; latest hook, ${paneReadClause(probe.reason)}`,
      };
    }
    return probe;
  }

  // OPR.0.4.1.10 — a runtime-hook is authoritative for send-readiness only within the tight send
  // window. No usable hook timestamp → not send-fresh (fall through to real-time capture).
  private hookFreshForSend(activity: AgentActivity, now: Date): boolean {
    const eventMs = activity.eventAt ? Date.parse(activity.eventAt) : NaN;
    if (!Number.isFinite(eventMs)) return false;
    return now.getTime() - eventMs <= this.sendReadinessFreshnessMs;
  }

  // OPR.0.4.3.28 Part C — producer-link diagnostic. When a send fails closed on
  // `unknown` (no usable activity signal), name WHICH link in the hook→activity
  // producer chain is broken + the next step, instead of an opaque
  // `no_activity_signal`. NEVER surfaces a token value — env checks are
  // presence-only, and the store carries no token.
  private async diagnoseProducerLink(sessionName: string): Promise<string> {
    // Link 1 — the relay's prerequisites: the daemon URL and the runtime (no token since workspaces-06u5 D3)
    // (without OPENRIG_RUNTIME the relay builds no payload and posts nothing). Only the tmux SESSION
    // environment is inspected; the agent process's own environment is not read, and an env-prefixed
    // launch carries these without the session environment showing them. So a name absent from the
    // session environment is reported as UNPROVEN absent from the agent: UNKNOWN, never DOWN.
    let hasUrl: boolean | null = null;
    let hasRuntime: boolean | null = null;
    if (typeof this.tmuxAdapter.hasSessionEnv === "function") {
      const anyPresent = async (names: string[]): Promise<boolean | null> => {
        let unknown = false;
        for (const name of names) {
          try {
            const present = await this.tmuxAdapter.hasSessionEnv(mintSessionName(sessionName), name);
            if (present === true) return true;
            if (present === null) unknown = true;
          } catch {
            unknown = true;
          }
        }
        return unknown ? null : false;
      };
      hasUrl = await anyPresent(["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT", "RIGGED_PORT"]);
      hasRuntime = await anyPresent(["OPENRIG_RUNTIME", "RIGGED_RUNTIME"]);
    }
    let fileEndpoint: { baseUrl: string } | null = null;
    try {
      fileEndpoint = this.activityEndpointFile();
    } catch { /* unreadable fallback remains unavailable */ }
    // The endpoint file covers the URL, never the runtime. Presence-only: no value is read out.
    const prerequisites = [
      { label: "relay URL", present: fileEndpoint ? true : hasUrl },
      { label: "OPENRIG_RUNTIME", present: hasRuntime },
    ];
    const absent = prerequisites.filter((p) => p.present === false).map((p) => p.label);
    const unread = typeof this.tmuxAdapter.hasSessionEnv === "function"
      ? prerequisites.filter((p) => p.present === null).map((p) => p.label) : [];
    const envNote = absent.length > 0 || unread.length > 0
      ? `seat-env UNKNOWN — ${[
        absent.length > 0 ? `${absent.join(", ")} absent from the tmux session environment` : null,
        unread.length > 0 ? `session-environment lookup failed for ${unread.join(", ")}` : null,
      ].filter(Boolean).join("; ")}; the agent process environment was not inspected and an env-prefixed launch can still carry them, so absence from the agent is unproven`
      : null;
    const withEnv = (verdict: string) => envNote ? `${verdict}. ${envNote}` : verdict;

    // Link 2 — the DAEMON INGEST + store: did any hook land, and how old is it?
    const store = this.agentActivityStore;
    if (!store) {
      return withEnv(`daemon-ingest link DOWN — the activity store is not configured on this daemon (ingest returns 503)`);
    }
    const latest = store.getLatestForNode({ sessionName, now: this.now() });
    if (latest?.evidenceSource !== "runtime_hook") {
      return withEnv(`no activity hook is stored for this seat — which link failed is not identified: the relay may never have posted (it needs OPENRIG_RUNTIME and the relay URL in the agent process), Codex hook-trust may be uncleared, or ingest may have refused posts (a 4xx refusal, or 503 unconfigured)`);
    }
    const ageMs = latest.eventAt ? this.now().getTime() - Date.parse(latest.eventAt) : NaN;
    const ageText = Number.isFinite(ageMs) ? `${String(Math.round(ageMs / 1000))}s ago` : "at an unknown time";
    const recent = Number.isFinite(ageMs) && ageMs <= store.freshnessMs;
    // W2a-1 — a GENERATION verdict is stale:true even for a RECENT hook; collapsing a recent one to
    // "seat quiet" mislabels per-path missing carry / dead-tenure as a DARK seat. Age is checked FIRST
    // so an old hook is never called recent; its generation verdict is still reported, separately.
    if (latest.stale === true && typeof latest.reason === "string" && latest.reason.startsWith("generation_")) {
      if (!recent) {
        const verdict: Record<string, string> = {
          generation_unverifiable: "it carried NO occupant generation",
          generation_unresolvable: "the LIVE occupant generation could not be resolved",
          generation_mismatch: "it belongs to a PRIOR occupant generation (a dead tenure)",
          generation_resolver_error: "the occupant-generation resolver errored",
        };
        return withEnv(`producer link STALE — the last activity hook arrived ${ageText}, beyond the ${String(Math.round(store.freshnessMs / 1000))}s store window, and ${verdict[latest.reason] ?? `its generation verdict is ${latest.reason}`}; no recent hook from this live occupant`);
      }
      // A recent hook not verified as the LIVE occupant's says nothing about this occupant's own
      // producer prerequisites, so none of these is "producer link OK" and each keeps the env note.
      const age = ageText;
      switch (latest.reason) {
        case "generation_unverifiable":
          // Carried generation was null on THIS hook. Managed launch and fresh-handover producers carry
          // it; legacy/excluded launch paths or an occupant with no tenure at fire time may not. Sound,
          // not dark; not a quiet seat.
          return withEnv(`hook received, producer unverified — a recent hook exists (${age}) but carried NO occupant generation; the emitting launch path supplied NO occupant generation (legacy/excluded path), or the emitting occupant had no tenure at fire time. Generation UNVERIFIABLE, not a quiet seat`);
        case "generation_unresolvable":
          return withEnv(`hook received, producer unverified — a recent hook exists (${age}) but the LIVE occupant generation could not be resolved (no tenure row); generation UNRESOLVABLE, not a quiet seat`);
        case "generation_mismatch":
          return withEnv(`hook received from a prior occupant — a recent hook exists (${age}) but it belongs to a PRIOR occupant generation (a dead tenure), not this live occupant; it is no evidence for this occupant's producer`);
        case "generation_resolver_error":
          return withEnv(`hook received, producer unverified — a recent hook exists (${age}) but the occupant-generation resolver errored; generation verdict DEGRADED, not a quiet seat`);
      }
    }
    if (latest.stale === true) {
      return withEnv(`producer link STALE — the last activity hook arrived ${ageText} (beyond the store window); the seat has gone quiet or its hooks stopped firing`);
    }
    return `a recent activity hook exists but the live pane probe could not confirm idle (possible identity mismatch between the seat env, the DB, and the stored payload)`;
  }

  // OPR.0.4.1.10 — persist the audit record for a --dangerously-interact prompt override. Audit-all-
  // or-nothing: if there is no eventBus, the target rig/node can't be resolved, or the event cannot be
  // persisted, return !ok so the caller fails closed and does NOT send. Payload keeps the caller's
  // overrideReason distinct from the classifier's detectedReason/evidenceSource (not overloaded).
  private recordPromptOverride(input: {
    sessionName: string;
    readiness: AgentActivity;
    actorSession: string | null;
    overrideReason: string | null;
  }): { ok: true } | { ok: false; reason: string } {
    if (!this.eventBus) return { ok: false, reason: "audit_unconfigured" };
    const resolved = this.agentActivityStore?.resolveSession({ sessionName: input.sessionName });
    if (!resolved) return { ok: false, reason: "session_unresolved" };
    try {
      this.eventBus.emit({
        type: "transport.prompt_override",
        rigId: resolved.rigId,
        nodeId: resolved.nodeId,
        sessionName: resolved.sessionName,
        actorSession: input.actorSession,
        detectedState: input.readiness.state,
        detectedReason: input.readiness.reason,
        evidenceSource: input.readiness.evidenceSource,
        overrideReason: input.overrideReason,
      });
      return { ok: true };
    } catch {
      return { ok: false, reason: "audit_persist_failed" };
    }
  }

  async capture(sessionName: string, opts?: { lines?: number | undefined }): Promise<CaptureResult> {
    const sessionMeta = this.getSessionMeta(sessionName);
    if (sessionMeta.attachmentType === "external_cli") {
      return {
        ok: false,
        sessionName,
        reason: "transport_unavailable",
        error: `Session '${sessionName}' is attached as an external CLI node. Inbound tmux capture is unavailable for this target.`,
      };
    }

    // Classified probe (OPR.0.5.4.2) — same discipline as the send gate: a
    // transport blip is a transport answer, never a dead-seat answer.
    try {
      const target = this.absenceProbeTarget(sessionName);
      const observedAt = instantOf(this.now());
      const probe = await this.tmuxAdapter.probeSession(sessionName);
      if (probe.state === "absent") {
        this.recordSessionMissingVerdict(target, observedAt);
        return {
          ok: false,
          sessionName,
          reason: "session_missing",
          error: `Session '${sessionName}' not found: tmux reports no session with this name. Nothing was captured. Check available sessions with: rig ps --nodes`,
        };
      }
      if (probe.state === "transport_unavailable") {
        return {
          ok: false,
          sessionName,
          reason: "tmux_unavailable",
          error: `The terminal host (the hc core) could not be reached (${probe.cause}). Whether session '${sessionName}' exists was not determined. Nothing was captured.`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        sessionName,
        reason: "tmux_unavailable",
        error: `The tmux session probe failed unexpectedly (${err instanceof Error ? err.message : String(err)}). Whether session '${sessionName}' exists was not determined. Nothing was captured.`,
      };
    }

    const lines = opts?.lines ?? 20;
    // workspaces-7eyg (F2): join soft-wrapped terminal rows so an 80-col wrapped credential is whole before
    // masking ONLY seat-credential patterns (SEAT_CREDENTIAL_PATTERNS) at the POST /api/transport/capture
    // chokepoint — ordinary paths, sha512 integrity strings, and non-credential pane text stay byte-identical.
    const rawContent = await this.tmuxAdapter.capturePaneContent(sessionName, lines, { joinWrappedLines: true });
    if (rawContent === null) {
      return {
        ok: false,
        sessionName,
        reason: "capture_failed",
        error: `Could not capture pane content for '${sessionName}'.`,
      };
    }

    const content = redactSeatCredential(rawContent);
    return { ok: true, sessionName, content, lines };
  }

  async broadcast(target: TargetSpec, text: string, opts?: BroadcastOpts): Promise<BroadcastResult> {
    const idCheck = admitTransportDeliveryId(opts);
    if (!idCheck.ok) {
      return { total: 0, sent: 0, failed: 1, results: [{ ok: false, sessionName: "", sent: false, reason: "invalid_delivery_id", error: idCheck.error }] };
    }
    const baseDeliveryId = opts?.deliveryId;
    const optionRefusal = interactionWaitRefusal(opts);
    if (optionRefusal) return { total: 0, sent: 0, failed: 1, results: [{ ...optionRefusal, sessionName: "", sent: false }] };
    // Explicit lists remain all-or-nothing at resolution. Report every unavailable
    // name, including one after another resolution failure, before sending anything.
    if ("sessions" in target) {
      const unavailable: SendResult[] = [];
      for (const sessionName of new Set(target.sessions)) {
        const candidate = this.resolveBySessionName(sessionName);
        if (!candidate.ok && candidate.code === "unavailable") {
          unavailable.push({ ok: false, sessionName, reason: candidate.code, error: candidate.error });
        }
      }
      if (unavailable.length > 0) return { total: 0, sent: 0, failed: unavailable.length, results: unavailable };
    }
    const resolved = await this.resolveSessions(target);
    if (!resolved.ok) {
      return {
        total: 0,
        sent: 0,
        failed: resolved.code === "unavailable" ? 1 : 0,
        results: [{
          ok: false,
          sessionName: "",
          reason: resolved.code,
          error: resolved.error,
        }],
      };
    }

    // Send/broadcast header (ruling 03c35295): the scope (recipient-scale truth) + the timestamp are
    // computed ONCE per fan-out at send-time — every recipient's header carries the same envelope facts.
    const recipientNames = resolved.sessions.map((s) => s.sessionName);
    const scope = scopeForTarget("rig" in target && target.rig ? { ...target, rig: this.rigLabel(target.rig) } : target, recipientNames);
    const stampISO = opts?.stampISO ?? this.wallClock.now();
    const selfId = getSelfHostId();
    const localHost = opts?.localHost ?? (selfId ? (opts?.hosts?.nameFor(selfId) ?? selfId) : "local");
    const osUser = opts?.osUser !== undefined ? opts.osUser : this.hostOsUser();
    const derivedNonSeatEnvelope = opts?.nonSeatEnvelope ?? (
      opts?.enveloped && !opts.actorSession
        ? nonSeatEnvelopeLines({
            label: opts.operatorLabel,
            host: localHost,
            osUser,
            isKnownSeat: (name) => this.isKnownSeat(name),
          })
        : undefined
    );
    // GHOST-STAGE (g): resolve the SENDER's occupant generation ONCE per fan-out (same sender for
    // every recipient), at the same seam as stampISO. Local sender ⇒ its atom-B generation-uuid;
    // a cross-host --from relay (sender not a local session) resolves to null ⇒ UNKNOWN ⇒ the
    // render omits the gen suffix (never forges this host's generation onto a foreign sender).
    const genUuid = opts?.envelopeSender
      ? (this.sessionRecords.currentGenerationOfSessionName(opts.envelopeSender) ?? undefined)
      : undefined;

    // hc-w46 (QA F2): the recipients are independent seats, and herdr-core holds a send to a seat that starts no run for ~5 s, so
    // delivering them one after another made the wait scale with the rig. They are delivered TRANSPORT_BROADCAST_CONCURRENCY at a time.
    // Kept: one result per recipient in the RECIPIENT order; sends to ONE seat in order (the recipients are grouped by seat and a group
    // runs in sequence); a send that throws stops new work and is the broadcast's error once everything in flight has settled (nothing
    // is left running behind the caller).
    const perRecipientText = (sessionName: string): string => {
      if (derivedNonSeatEnvelope) {
        const header = [`From: ${derivedNonSeatEnvelope.fromLine}`, renderToLine(sessionName, scope)];
        if (!baseDeliveryId) header.push(`Sent: ${renderShortStamp(stampISO)}`);
        return [...header, "---", text, "---", derivedNonSeatEnvelope.replyLine].join("\n");
      }
      return opts?.envelopeSender
        // OPR.0.4.3.30 — per-recipient From/To envelope for `rig send` fan-out, rendered daemon-side (the CLI can't wrap per recipient
        // because it doesn't know each resolved seat). Ruling 03c35295: the To line projects the SCALE + a Sent stamp, so a recipient
        // tells DM from broadcast header-alone (anti-storm). Raw paths (--raw / --dangerously-interact) still deliver unwrapped.
        // A fan-out under a caller's id carries no Sent stamp: a repeat under the id must be the same bytes (invariant 2).
        ? wrapPaneEnvelope(opts.envelopeSender, sessionName, text, { scope, stampISO: baseDeliveryId ? undefined : stampISO, genUuid })
        : text;
    };
    const results: SendResult[] = new Array<SendResult>(resolved.sessions.length);
    const groups: Map<string, number[]> = new Map();
    resolved.sessions.forEach((s, index) => { const at = groups.get(s.sessionName); if (at) at.push(index); else groups.set(s.sessionName, [index]); });
    const queue = [...groups.values()];
    const broadcastState: { failure: { error: unknown } | null } = { failure: null };
    let next = 0;
    const worker = async (): Promise<void> => {
      while (broadcastState.failure === null) {
        const indexes = queue[next++];
        if (indexes === undefined) return;
        for (const index of indexes) {
          const session = resolved.sessions[index];
          if (!session) continue;
          try {
            // (h) thread the resolved stampISO so send()'s delivered-latency calc measures from the SAME compose stamp the envelope carries.
            const perRecipientId = baseDeliveryId ? `${baseDeliveryId}:${markableIdPart(session.sessionName)}` : undefined;
            results[index] = await this.send(session.sessionName, perRecipientText(session.sessionName), { ...opts, stampISO, localHost, osUser,
              deliveryId: perRecipientId,
              ...(perRecipientId ? { daemonIdAuthority: daemonOutboxIdAuthority(perRecipientId) } : {}) });
          } catch (error) {
            broadcastState.failure ??= { error };
            return;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(TRANSPORT_BROADCAST_CONCURRENCY, queue.length) }, () => worker()));
    if (broadcastState.failure !== null) throw broadcastState.failure.error;

    return {
      total: results.length,
      sent: results.filter((r) => r.ok && r.outcome !== "retained").length,
      retained: results.filter(r => r.outcome === "retained").length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }
}
