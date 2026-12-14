// launch-failure-report.ts — what a failed launch's pane showed, in a form fit to surface (workspaces-o9o.3).
//
// A launch that never becomes ready used to report only "Readiness timeout after 30s"; the cause (a shell prompt that
// swallowed the launch command, a runner's own refusal) was visible only by reading the dead pane. These pure functions
// turn captured pane text into the short quote a failure carries. Pure: no tmux, no I/O; callers read the pane through
// their TmuxAdapter (with soft-wrapped lines joined) and pass the text in.
//
// Two rules, from the security review of this unit:
// - Deny by default for text this unit added. The pane tail is never put in a durable store: a failure's durable text
//   (StartupResult.errors, persisted in node.startup_failed and folded into restore and bootstrap records) carries fixed
//   text and bounded classifications, never runner text parsed from the pane. The tail itself rides a transient field
//   (paneTail) that responses carry and persisting code strips or never reads.
// - Redact the pre-existing restore attention evidence and the response-only runner quote using the shared transcript
//   policy (transcript-redaction.ts, twinned with the CLI's restore-packet list). A pattern list is never complete;
//   that is why durable launch errors cannot include pane text.

import { redactTranscriptContent } from "./transcript-redaction.js";

/** workspaces-sgoa: what a launch whose staged script was still there at the failure may be waiting on. Only "not yet" is known:
 *  a slow startup can still run the pending line later, so the text never says it will not run and never says only "launch
 *  again", which could start the seat twice (CoS ruling after verify-qa's review). */
export const LAUNCH_LINE_PENDING: string = "the shell had not run the launch line when readiness timed out; its startup may be slow or "
  + "waiting on the terminal (an update or [y/n] prompt). Look at the pane before launching again: a pending line can still run";

/** Fixed durable marker: pane content is withheld from the launch error. */
export const PANE_TAIL_NOT_STORED = " — pane tail not stored";

/** Pane text redacted by the shared transcript policy. There is one redaction list (workspaces-o9o.48): the pane-only
 *  token shapes this unit first added are in it, and its over-broad NAME=value rule gave way to the shared one. */
export function redactPaneText(text: string): string {
  return redactTranscriptContent(text);
}

/** Non-empty pane lines a tail quotes. */
export const PANE_TAIL_LINES = 4;
/** Longest quote a failure carries. */
export const PANE_QUOTE_MAX_CHARS = 400;

/** A runner's own failure line: every pane runner (pi, omp, stub) prints `[<runtime>-runner] ERROR <what>`. Matched by
 *  shape, not by a list of runtimes, so a new runner is covered without an edit here. */
const RUNNER_ERROR_LINE = /\[[a-z]+-runner\] ERROR\b/;

// CSI / OSC escape sequences, then any other C0 control or DEL (tabs become spaces first).
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ESCAPE_SEQUENCES = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  "g",
);
const CONTROL_CHARS = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);

/** Strip ANSI/control noise and split captured pane text into trimmed non-empty lines. Pure: no I/O. */
export function cleanPaneLines(content: string): string[] {
  return content
    .replace(ESCAPE_SEQUENCES, "")
    .replace(/\t/g, " ")
    .split(/\r?\n|\r/)
    .map((line) => line.replace(CONTROL_CHARS, "").trim())
    .filter(Boolean);
}

function fit(text: string): string {
  const redacted = redactPaneText(text);
  return redacted.length > PANE_QUOTE_MAX_CHARS ? `${redacted.slice(0, PANE_QUOTE_MAX_CHARS - 1)}…` : redacted;
}

/** The pane's last non-empty lines joined with " | ", redacted and capped; "" when the pane shows nothing. */
export function paneTailQuote(content: string | null | undefined): string {
  if (!content) return "";
  return fit(cleanPaneLines(content).slice(-PANE_TAIL_LINES).join(" | "));
}

/** The last runner ERROR line in the pane, redacted and capped; null when there is none. */
export function runnerErrorQuote(content: string | null | undefined): string | null {
  if (!content) return null;
  const line = cleanPaneLines(content).filter((l) => RUNNER_ERROR_LINE.test(l)).at(-1);
  return line ? fit(line) : null;
}

/** Only numeric process exit codes in the OS exit-status range are safe to record as a bounded value. */
export function boundedRunnerExitCode(code: number | null): string {
  return code !== null && Number.isInteger(code) && code >= 0 && code <= 255 ? String(code) : "unknown";
}

/** A readiness result's free-form reason and code are untrusted; only known codes cross into durable errors. */
export function boundedReadinessCode(code: string | undefined): string {
  switch (code) {
    case "awaiting_runtime": case "process_exited": case "runner_exited": case "runner_error":
    case "runner_stale": case "terminal_too_narrow": case "returned_to_shell": case "model_selection_gate":
      return code;
    default: return "unknown";
  }
}

/** Preserve the actionable narrow-terminal message while admitting only a bounded numeric width. */
export function boundedReadinessDetail(code: string | undefined, reason: string | undefined): string {
  if (code !== "terminal_too_narrow" || !reason) return "";
  const match = /^terminal too narrow \((\d{1,3}) columns\): close or resize the viewer and retry$/.exec(reason);
  return match ? `: terminal too narrow (${String(Number(match[1]))} columns): close or resize the viewer and retry` : "";
}

/** The suffix a RESPONSE-ONLY failure message appends (the handover successor's, never persisted): the runner's own ERROR
 *  line when it printed one, else the pane's last lines. */
export function launchFailureSuffix(content: string | null | undefined): string {
  const said = runnerErrorQuote(content);
  if (said) return ` — runner said: ${said}`;
  const tail = paneTailQuote(content);
  return tail ? ` — pane: ${tail}` : "";
}
