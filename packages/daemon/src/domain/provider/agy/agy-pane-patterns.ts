// Pure domain classifiers for Antigravity CLI (`agy`) TUI panes: readiness, attention gates,
// missing-conversation errors, framed composer parsing, and stale-hook activity fallback. Shared by
// both the domain's `classifyPaneActivity` (session-transport.ts) and the adapter's `agy-protocol.ts`
// re-exports so there is a single source of truth with zero twin regexes and inward-only hexagonal edges.
import type { PaneComposerFrame } from "../../runtime-adapter.js";
import { classifyLaunchFailurePane, type LaunchFailureDiagnosis } from "../../launch-failure-classification.js";

export interface AgyPaneAttention {
  code: "login_required" | "trust_gate";
  reason: string;
}

const LOGIN_PATTERNS = [
  /select your login method/i,
  /select login method/i,
  /google oauth/i,
  /authentication required/i,
  /paste.*authorization code/i,
  /sign in with google/i,
  /not signed in/i,
];

const TRUST_PATTERNS = [
  /do you trust/i,
  /trust this (workspace|folder|directory)/i,
];

export function classifyAgyPaneAttention(paneContent: string): AgyPaneAttention | null {
  // During silent keyring sign-in, agy briefly displays "You are currently not signed in."
  // alongside a "Signing in..." spinner before entering the prompt; never abort early.
  if (/signing in\.{2,3}/i.test(paneContent)) {
    return null;
  }
  for (const re of LOGIN_PATTERNS) {
    if (re.test(paneContent)) {
      return { code: "login_required", reason: "Antigravity CLI requires interactive Google sign-in (run `agy` interactively to sign in)." };
    }
  }
  for (const re of TRUST_PATTERNS) {
    if (re.test(paneContent)) {
      return { code: "trust_gate", reason: "Antigravity CLI is waiting for workspace trust confirmation." };
    }
  }
  return null;
}

const MISSING_CONVERSATION_PATTERNS = [
  /conversation\s+.*\s+not found/i,
  /no conversation found/i,
  /invalid conversation id/i,
  /unable to load conversation/i,
];

export function isAgyMissingConversationPane(paneContent: string): boolean {
  return MISSING_CONVERSATION_PATTERNS.some((re) => re.test(paneContent));
}

/** True when the agy TUI has finished backend/model init and is showing its live prompt + model status bar.
 *  During early boot agy paints `? for shortcuts` with an empty right-hand footer before `loadCodeAssist`
 *  finishes; waiting for the loaded model footer avoids pasting before the input loop accepts Enter.
 *  agy 1.5.25 omits the leading mode token when in `default` mode (e.g. Linux hosts where AppArmor blocks
 *  the terminal sandbox and `auto` falls back to `default`), rendering `<Model> · <effort>` such as
 *  `Gemini 4 Neon · high` instead of `auto · Gemini 4 Neon · high`.
 *  Shared between readiness (`isAgyPaneReady`), stale-hook fallback (`classifyAgyPaneActivity`), and
 *  framed composer parsing (`parseAgyPaneComposer`) so `agy 1.5.25` model/effort/orchestrator footers
 *  cannot drift across surfaces. */
const AGY_FOOTER_TAIL_LINES = 3;
const AGY_ORCHESTRATOR_LABEL_SRC = String.raw`Orchestrator\s+\([^)\n]+\)`;
const AGY_TASK_FOOTER_SUFFIX_SRC = String.raw`(?:\s+·\s+\d+\s+task\(s\)(?:\s+·\s+\/tasks)?)?`;
const AGY_CREDITS_FOOTER_SUFFIX_SRC = String.raw`(?:\s+·\s+AI Credits:\s+\d+)?`;
const AGY_MODEL_FOOTER_RE = new RegExp(
  String.raw`(?:^|\s)(?:auto|accept-edits|plan|default)\s+·\s+\S|·\s+(?:Gemini|Claude|GPT|Orchestrator)\b|(?:^|\s)(?:Gemini|Claude|GPT|Orchestrator)\b[^\n·]{0,40}\s+·\s+\S+${AGY_TASK_FOOTER_SUFFIX_SRC}${AGY_CREDITS_FOOTER_SUFFIX_SRC}$`,
  "im",
);
/** Readiness scans the last 3 non-empty lines (`agyFooterWindow`), which on a short early-boot screen still
 *  include the top banner (`▀▀▀▀▀▀▀▀  Orchestrator (Neon)`). Anchoring on `? for shortcuts` or `esc to cancel`
 *  plus 2+ spaces on the same line prevents matching the banner before boot finishes. */
const AGY_READY_ORCHESTRATOR_FOOTER_RE = new RegExp(
  String.raw`(?:\?\s+for shortcuts|esc\s+to\s+cancel)[^\n]*\s{2,}${AGY_ORCHESTRATOR_LABEL_SRC}${AGY_TASK_FOOTER_SUFFIX_SRC}${AGY_CREDITS_FOOTER_SUFFIX_SRC}$`,
  "im",
);
/** Framed composer parsing inspects only the single footer line directly below the lower `─{3,}` rule
 *  (never the top banner). While a draft is typed, agy 1.5.25 hides `? for shortcuts`, leaving only the
 *  right-aligned `[<mode> · ]Orchestrator (<model>)[ · N task(s) · /tasks]` label on that footer line. */
const AGY_COMPOSER_ORCHESTRATOR_FOOTER_RE = new RegExp(
  String.raw`^(?:(?:auto|accept-edits|plan|default)\s+·\s+)?${AGY_ORCHESTRATOR_LABEL_SRC}${AGY_TASK_FOOTER_SUFFIX_SRC}${AGY_CREDITS_FOOTER_SUFFIX_SRC}$`,
  "i",
);
const AGY_PROMPT_OR_SHORTCUT_RE = /\?\s+for shortcuts|esc\s+to\s+cancel|^>\s*/im;
const AGY_SHORTCUTS_FOOTER_RE = /^\?\s+for shortcuts(?:\s+.*)?$/;
const AGY_CANCEL_FOOTER_RE = /^esc\s+to\s+cancel(?:\s+.*)?$/i;
const AGY_TASKS_FOOTER_RE = new RegExp(String.raw`^\d+\s+task\(s\)(?:\s+·\s+\/tasks)?${AGY_CREDITS_FOOTER_SUFFIX_SRC}$`, "i");
const AGY_ACTIVE_FOOTER_RE = /\besc\s+to\s+cancel\b/i;
const AGY_HORIZONTAL_RULE_RE = /^([ \t]*)─{3,}$/;
const AGY_PROMPT_LINE_RE = /^>(?:\s|$)/;
const AGY_EMPTY_PROMPT_RE = /^>[\s\u00a0]*$/;
const AGY_NUMBERED_SELECTOR_RE = /^>\s*\d+\.\s/;
const AGY_TASK_TRAY_ROW_RE = /^\s*[●○✓✗⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\[\d{2}:\d{2}:\d{2}\]\s+\S/;
const AGY_TASK_TRAY_OVERFLOW_RE = /^\s*…\s+\d+\s+more\b/i;

function isMatchingAgyRule(line: string, indent: string, ruleLen: number): boolean {
  return line.startsWith(indent)
    && /^─{3,}$/.test(line.slice(indent.length))
    && line.slice(indent.length).length === ruleLen;
}

/** True when the lines framed between the composer's bottom rule and the footer's top rule form an
 *  `agy 1.5.25` background-task tray (`  ● [HH:MM:SS] <cmd> running`, plus optional wrapped rows or
 *  `… N more`). Never matches a block whose lines start with a `>` prompt. */
function isAgyBackgroundTaskTray(trayLines: readonly string[]): boolean {
  const first = trayLines[0];
  if (first === undefined) return false;
  if (!AGY_TASK_TRAY_ROW_RE.test(first)) return false;
  return trayLines.every((line) => {
    const trimmed = line.trim();
    if (AGY_PROMPT_LINE_RE.test(trimmed)) return false;
    return AGY_TASK_TRAY_ROW_RE.test(line)
      || AGY_TASK_TRAY_OVERFLOW_RE.test(line)
      || /^\s{2,}\S/.test(line);
  });
}

export function isAgyComposerFooterLine(trimmedLine: string): boolean {
  return AGY_SHORTCUTS_FOOTER_RE.test(trimmedLine)
    || AGY_CANCEL_FOOTER_RE.test(trimmedLine)
    || AGY_TASKS_FOOTER_RE.test(trimmedLine)
    || AGY_MODEL_FOOTER_RE.test(trimmedLine)
    || AGY_READY_ORCHESTRATOR_FOOTER_RE.test(trimmedLine)
    || AGY_COMPOSER_ORCHESTRATOR_FOOTER_RE.test(trimmedLine);
}

function agyFooterWindow(paneContent: string): string {
  const nonEmpty = paneContent
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return nonEmpty.slice(-AGY_FOOTER_TAIL_LINES).join("\n");
}

function extractAgyFramedPromptLines(paneContent: string): [string, ...string[]] | null {
  const captured = paneContent.split("\n").slice(-50);
  const lines = captured.map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  const lastIdx = lines.length - 1;
  if (lastIdx < 2) return null;

  let lowerAt: number;
  let indent: string;
  const lastLine = lines[lastIdx];
  if (lastLine === undefined) return null;
  const lastRule = AGY_HORIZONTAL_RULE_RE.exec(lastLine);
  if (lastRule?.[1] !== undefined) {
    lowerAt = lastIdx;
    indent = lastRule[1];
  } else {
    const prevLine = lines[lastIdx - 1];
    if (prevLine === undefined) return null;
    const prevRule = AGY_HORIZONTAL_RULE_RE.exec(prevLine);
    const lastTrimmed = lastLine.trim();
    if (prevRule?.[1] === undefined || !isAgyComposerFooterLine(lastTrimmed)) {
      return null;
    }
    lowerAt = lastIdx - 1;
    indent = prevRule[1];
  }

  const lowerLine = lines[lowerAt];
  if (lowerLine === undefined) return null;
  const lowerRuleLen = lowerLine.slice(indent.length).length;

  // workspaces-x3cp: when agy renders a framed background-task tray directly beneath the composer's
  // lower rule (3 rules total: composer top, shared middle, tray bottom), step `lowerAt` up to the
  // composer's own bottom rule so the tray rows are never read as composer draft lines.
  for (let mid = lowerAt - 2; mid >= 2; mid--) {
    const midLine = lines[mid];
    if (midLine === undefined || !isMatchingAgyRule(midLine, indent, lowerRuleLen)) continue;
    if (isAgyBackgroundTaskTray(lines.slice(mid + 1, lowerAt))) {
      lowerAt = mid;
    }
    break;
  }

  let upperAt = -1;
  for (let idx = lowerAt - 2; idx >= 0; idx--) {
    const line = lines[idx];
    if (line === undefined || !isMatchingAgyRule(line, indent, lowerRuleLen)) continue;
    const input = lines[idx + 1] ?? "";
    // Never span a composer box across an intermediate matching rule.
    if (input.startsWith(`${indent}>`) && AGY_PROMPT_LINE_RE.test(input.slice(indent.length))) {
      upperAt = idx;
    }
    break;
  }
  if (upperAt < 0) return null;

  const extracted = lines
    .slice(upperAt + 1, lowerAt)
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()));
  const [first, ...rest] = extracted;
  if (first === undefined) return null;
  return [first, ...rest];
}

function isAgyNumberedSelectorLines(promptLines: readonly [string, ...string[]]): boolean {
  if (!AGY_NUMBERED_SELECTOR_RE.test(promptLines[0])) return false;
  return promptLines.slice(1).every((line) => /^\s*\d+\.\s/.test(line) || /^\s*$/.test(line));
}

function findAgyNumberedSelector(paneContent: string): string | null {
  const promptLines = extractAgyFramedPromptLines(paneContent);
  if (!promptLines || !isAgyNumberedSelectorLines(promptLines)) return null;
  return promptLines[0];
}

/** Locate a complete `agy` framed `>` composer at the bottom of a pane capture, or null.
 *  `agy 1.5.25` renders its input box as two matching horizontal rules (`─{3,}`) framing a `>` prompt
 *  line (plus any wrapped continuation lines) above an optional framed background-task tray
 *  (`  ● [HH:MM:SS] ... running` sharing the composer's lower rule) and an optional footer:
 *  - empty prompt: `? for shortcuts` (narrow <= ~35 cols) or `? for shortcuts   <model/orchestrator>[ · N task(s) · /tasks]` (wide)
 *  - typed draft: right-aligned `<model> · <effort>` / `Orchestrator (<model>)` / `Orchestrator · <token>`
 *    (with optional `· N task(s) · /tasks` and `? for shortcuts` hidden), or no footer at all when narrow. */
export function parseAgyPaneComposer(paneContent: string): PaneComposerFrame | null {
  const promptLines = extractAgyFramedPromptLines(paneContent);
  if (!promptLines || isAgyNumberedSelectorLines(promptLines)) return null;

  const hasDraft = promptLines.length > 1 || !AGY_EMPTY_PROMPT_RE.test(promptLines[0]);
  return { text: promptLines.join("\n"), hasDraft };
}

function hasAgyModelFooter(paneContent: string): boolean {
  const footer = agyFooterWindow(paneContent);
  // A typed Orchestrator draft hides the shortcut text used by the readiness regex. Require a real framed draft here
  // so the identical Orchestrator label in an early-boot banner cannot make the pane ready.
  const draftFooter = footer.split("\n").at(-1)?.trim() ?? "";
  return AGY_MODEL_FOOTER_RE.test(footer) || AGY_READY_ORCHESTRATOR_FOOTER_RE.test(footer)
    || (AGY_COMPOSER_ORCHESTRATOR_FOOTER_RE.test(draftFooter) && parseAgyPaneComposer(paneContent)?.hasDraft === true);
}

export function isAgyPaneReady(paneContent: string): boolean {
  if (!paneContent || classifyAgyPaneAttention(paneContent)) return false;
  return hasAgyModelFooter(paneContent) && AGY_PROMPT_OR_SHORTCUT_RE.test(paneContent);
}

/** Fixed vocabulary only: durable timeout evidence must never contain pane text. */
export function classifyAgyReadinessTimeout(paneContent: string, atShell: boolean | null): string {
  const version = /\bAntigravity CLI (\d{1,3}\.\d{1,3}\.\d{1,3})(?![\d.])/i.exec(paneContent)?.[1];
  const attention = classifyAgyPaneAttention(paneContent);
  const screen = attention?.code ?? (!paneContent.trim() ? "empty" : version ? "agy_header" : "unrecognised");
  const composer = parseAgyPaneComposer(paneContent);
  const composerState = !composer ? "unrecognised" : composer.hasDraft ? "draft" : "empty";
  const check = atShell === null ? "process_unobserved" : atShell ? "last_process_at_shell"
    : attention ? "attention_required"
    : !hasAgyModelFooter(paneContent) ? "footer_unrecognised"
    : AGY_PROMPT_OR_SHORTCUT_RE.test(paneContent) ? "readiness_now_satisfied" : "prompt_unrecognised";
  return `check=${check} screen=${screen} composer=${composerState} agy_version=${version ?? "unknown"}`;
}

export interface AgyPaneActivityMatch {
  state: "agent_active" | "agent_idle" | "attention";
  reason: string;
  evidence: string;
}

/** Classify an Antigravity (`agy`) TUI pane when hooks are absent or aged past AGENT_ACTIVITY_FRESHNESS_MS.
 *  Reuses `classifyAgyPaneAttention`, `isAgyPaneReady`, and `parseAgyPaneComposer` (zero twin regexes).
 *  Returns null when the pane does not display an agy attention gate or ready model footer. */
export function classifyAgyPaneActivity(paneContent: string): AgyPaneActivityMatch | null {
  if (!paneContent) return null;
  const attention = classifyAgyPaneAttention(paneContent);
  if (attention) {
    return { state: "attention", reason: attention.code, evidence: attention.reason };
  }
  // workspaces-au7ty: a framed agy numbered selector (`> 1. Allow once` / `> 1. Approve`) is an
  // interactive prompt waiting on a person, never an idle status bar.
  const selector = findAgyNumberedSelector(paneContent);
  if (selector) {
    return { state: "attention", reason: "selection_prompt", evidence: selector };
  }
  if (!isAgyPaneReady(paneContent)) return null;
  const footer = agyFooterWindow(paneContent);
  const footerLine = footer.split("\n").at(-1)?.trim() ?? footer.trim();
  if (AGY_ACTIVE_FOOTER_RE.test(footer)) {
    return { state: "agent_active", reason: "mid_work_pattern", evidence: footerLine };
  }
  const composer = parseAgyPaneComposer(paneContent);
  if (composer?.hasDraft) {
    return { state: "attention", reason: "prompt_draft", evidence: composer.text };
  }
  return { state: "agent_idle", reason: "idle_status_bar", evidence: footerLine };
}

/** Fallback shell-exit error keywords when `agy` drops back to a shell without a stronger launch-failure diagnosis. */
export const AGY_SHELL_EXIT_ERROR_PATTERN: RegExp = /error|fatal|unknown flag|invalid model/i;

export interface AgyShellExitClassification {
  readonly matched: boolean;
  readonly diagnosis: LaunchFailureDiagnosis | null;
}

/**
 * Pure domain decision for an `agy` launch or resume whose pane is back at a shell (F611).
 * Consults `classifyLaunchFailurePane("agy", paneContent)` first, then falls back to `AGY_SHELL_EXIT_ERROR_PATTERN`.
 */
export function classifyAgyShellExit(paneContent: string): AgyShellExitClassification {
  if (paneContent.trim().length === 0) return { matched: false, diagnosis: null };
  const diagnosis = classifyLaunchFailurePane("agy", paneContent);
  return {
    matched: diagnosis !== null || AGY_SHELL_EXIT_ERROR_PATTERN.test(paneContent),
    diagnosis,
  };
}
