// launch-failure-report.ts — what a failed launch's pane showed, in a form fit to surface (workspaces-o9o.3).
//
// A launch that never becomes ready used to report only "Readiness timeout after 30s"; the cause (a shell prompt that
// swallowed the launch command, a runner's own refusal) was visible only by reading the dead pane. These pure functions
// turn captured pane text into the short quote a failure carries. Pure: no tmux, no I/O; callers read the pane through
// their TmuxAdapter (with soft-wrapped lines joined) and pass the text in.
//
// Two rules, from the security review of this unit:
// - Deny by default for text this unit added. The pane tail is never put in a durable store: a failure's durable text
//   (StartupResult.errors, persisted in node.startup_failed and folded into restore and bootstrap records) carries only
//   the runner's own ERROR line, else the fixed PANE_TAIL_NOT_STORED marker. The tail itself rides a transient field
//   (paneTail) that responses carry and persisting code strips or never reads.
// - Redact what is stored anyway. Pane evidence that was durable before this unit (restore attention evidence, the
//   resume-failure quote) and the runner ERROR line go through redactPaneText, which is the one transcript redaction
//   policy (transcript-redaction.ts, twinned with the CLI's restore-packet list). A pattern list is never complete;
//   that is why the first rule exists.

import { redactTranscriptContent } from "./transcript-redaction.js";

/** workspaces-sgoa: what a launch whose staged script was still there at the failure may be waiting on. Only "not yet" is known:
 *  a slow startup can still run the pending line later, so the text never says it will not run and never says only "launch
 *  again", which could start the seat twice (CoS ruling after verify-qa's review). */
export const LAUNCH_LINE_PENDING: string = "the shell had not run the launch line when readiness timed out; its startup may be slow or "
  + "waiting on the terminal (an update or [y/n] prompt). Look at the pane before launching again: a pending line can still run";

/** The durable suffix when the pane showed something but no runner ERROR line: the tail is withheld from every store. */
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

function cleanLines(content: string): string[] {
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
  return fit(cleanLines(content).slice(-PANE_TAIL_LINES).join(" | "));
}

/** The last runner ERROR line in the pane, redacted and capped; null when there is none. */
export function runnerErrorQuote(content: string | null | undefined): string | null {
  if (!content) return null;
  const line = cleanLines(content).filter((l) => RUNNER_ERROR_LINE.test(l)).at(-1);
  return line ? fit(line) : null;
}

/** The suffix a failure's DURABLE text appends: the runner's own ERROR line when it printed one (OpenRig-authored, and
 *  redacted), else PANE_TAIL_NOT_STORED when the pane showed anything, else nothing. Never the tail itself. */
export function durableLaunchFailureSuffix(content: string | null | undefined): string {
  const said = runnerErrorQuote(content);
  if (said) return ` — runner said: ${said}`;
  return paneTailQuote(content) ? PANE_TAIL_NOT_STORED : "";
}

/** The suffix a RESPONSE-ONLY failure message appends (the handover successor's, never persisted): the runner's own ERROR
 *  line when it printed one, else the pane's last lines. */
export function launchFailureSuffix(content: string | null | undefined): string {
  const said = runnerErrorQuote(content);
  if (said) return ` — runner said: ${said}`;
  const tail = paneTailQuote(content);
  return tail ? ` — pane: ${tail}` : "";
}
