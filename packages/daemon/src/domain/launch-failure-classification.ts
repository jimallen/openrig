// launch-failure-classification.ts — per-runtime static classification of measured launch-failure lines (workspaces-iefen).
//
// After workspaces-w4gxn, durable launch errors never store raw pane text. To keep failed launches actionable without
// weakening that boundary, these pure per-runtime pattern tables map anchored, verified runner/shell failure lines to a
// closed set of fixed cause codes and fixed operator guidance strings. Zero raw pane bytes, zero regex capture groups,
// and zero unverified runtime error shapes cross into durable storage; unrecognized failures return null and keep their
// generic check token (runner_exited / process_at_shell / returned_to_shell). Pure domain module: no I/O, no adapters.

import { cleanPaneLines } from "./launch-failure-report.js";
import { isRuntime, programOf, type Runtime } from "./runtime.js";
import { SEND_SCRIPT_PREFIX, SEND_SCRIPT_SUFFIX } from "./staged-send-script.js";

export type LaunchFailureCauseCode =
  | "login_missing"
  | "operator_login_invalid"
  | "seat_credential_refused"
  | "binary_not_found"
  | "runtime_version_incompatible"
  | "extension_missing"
  | "seat_config_invalid";

export type LaunchFailureRuntime = Exclude<Runtime, "terminal">;

export interface LaunchFailureDiagnosis {
  readonly code: LaunchFailureCauseCode;
  readonly guidance: string;
}

interface LaunchFailurePatternRule {
  readonly pattern: RegExp;
  readonly diagnosis: LaunchFailureDiagnosis;
}

const PI_LOGIN_MISSING: LaunchFailureDiagnosis = Object.freeze({
  code: "login_missing",
  guidance: "No login or API credential is configured for this seat's provider. Configure pi.operator_login_dir, env_passthrough, or sign in for this seat, then launch fresh.",
});

const STUB_LOGIN_MISSING: LaunchFailureDiagnosis = Object.freeze({
  code: "login_missing",
  guidance: "No seat login is configured. Sign the seat in, then launch fresh.",
});

const OPERATOR_LOGIN_INVALID: LaunchFailureDiagnosis = Object.freeze({
  code: "operator_login_invalid",
  guidance: "The configured Pi operator login directory or file is missing, unreadable, or refused by credential policy. Sign in to Pi as the operator or fix pi.operator_login_dir, then launch fresh.",
});

const SEAT_CREDENTIAL_REFUSED: LaunchFailureDiagnosis = Object.freeze({
  code: "seat_credential_refused",
  guidance: "The seat's Pi credential file failed OpenRig's ownership/permission safety check. Fix the seat's auth.json/models.json permissions or symlink, then launch fresh.",
});

const BINARY_NOT_FOUND: LaunchFailureDiagnosis = Object.freeze({
  code: "binary_not_found",
  guidance: "The runtime CLI executable was not found on the seat's PATH. Install it or fix the seat PATH, then launch fresh.",
});

const RUNTIME_VERSION_INCOMPATIBLE: LaunchFailureDiagnosis = Object.freeze({
  code: "runtime_version_incompatible",
  guidance: "The installed Pi CLI does not support OpenRig's managed flags (--name/--approve). Upgrade @earendil-works/pi-coding-agent and check PATH, then launch fresh.",
});

const EXTENSION_MISSING: LaunchFailureDiagnosis = Object.freeze({
  code: "extension_missing",
  guidance: "A required OpenRig Pi extension asset is missing from the installation. Repair or reinstall OpenRig, then launch fresh.",
});

const SEAT_CONFIG_INVALID: LaunchFailureDiagnosis = Object.freeze({
  code: "seat_config_invalid",
  guidance: "The seat's Pi launch configuration (model overrides, skills, env_passthrough, or runner flags) was refused. Fix the rig or member configuration, then launch fresh.",
});

const STAGED_SCRIPT_PREFIX = `\\/[\\w./-]+\\/${SEND_SCRIPT_PREFIX}\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}${SEND_SCRIPT_SUFFIX.replace(".", "\\.")}`;
const SHELL_OR_SCRIPT_PREFIX = `(?:(?:\\/[\\w./-]+\\/)?-?(?:sh|bash|zsh|dash|ash|ksh|mksh|fish)|${STAGED_SCRIPT_PREFIX}|\\/[\\w./-]+\\.sh)`;

function shellCommandNotFoundRules(runtime: LaunchFailureRuntime): readonly LaunchFailurePatternRule[] {
  const binary = programOf(runtime);
  if (!binary) return [];
  return [
    {
      pattern: new RegExp(`^(?:${SHELL_OR_SCRIPT_PREFIX}:\\s*(?:(?:line\\s+)?\\d+:\\s*)?)?${binary}:\\s*(?:command )?not found(?:$|[\\s;,.])`),
      diagnosis: BINARY_NOT_FOUND,
    },
    {
      pattern: new RegExp(`^${SHELL_OR_SCRIPT_PREFIX}:\\s*(?:(?:line\\s+)?\\d+:\\s*)?command not found:\\s*${binary}(?:$|[\\s;,.])`),
      diagnosis: BINARY_NOT_FOUND,
    },
  ];
}

const PI_LAUNCH_FAILURE_PATTERNS: readonly LaunchFailurePatternRule[] = [
  { pattern: /^\[pi-runner\] ERROR launch: No Pi credential for provider\b/, diagnosis: PI_LOGIN_MISSING },
  { pattern: /^\[pi-runner\] ERROR (?:rpc: )?No API key found for\b/, diagnosis: PI_LOGIN_MISSING },
  { pattern: /^\[pi-runner\] ERROR launch: operator login:/, diagnosis: OPERATOR_LOGIN_INVALID },
  { pattern: /^\[pi-runner\] ERROR launch: (?:pi\.operator_login_dir\b|the operator's (?:auth|models)\.json\b|cannot resolve the operator's (?:auth|models)\.json\b|not linking this seat to the operator's (?:auth|models)\.json\b)/, diagnosis: OPERATOR_LOGIN_INVALID },
  { pattern: /^\[pi-runner\] ERROR launch: cannot inspect .+; not linking the operator (?:auth|models)\.json\.$/, diagnosis: OPERATOR_LOGIN_INVALID },
  { pattern: /^\[pi-runner\] ERROR launch: seat credential file:/, diagnosis: SEAT_CREDENTIAL_REFUSED },
  { pattern: /^\[pi-runner\] ERROR failed to spawn pi:\s+spawn\s+.+\s+ENOENT$/, diagnosis: BINARY_NOT_FOUND },
  ...shellCommandNotFoundRules("pi"),
  { pattern: /^\[pi-runner\] Pi invoked as .+ rejects the managed --name\/--(?:approve|no-approve) flags\b/, diagnosis: RUNTIME_VERSION_INCOMPATIBLE },
  { pattern: /^\[pi:err\] (?:Error:\s*)?Unknown options?:.*--(?:name|approve|no-approve)(?=[\s,.:]|$)/i, diagnosis: RUNTIME_VERSION_INCOMPATIBLE },
  { pattern: /^\[pi-runner\] ERROR launch: (?:the rig-body guard extension is missing|the killed-command note extension is missing|not starting interactive Pi TUI without openrig-tui-bridge\.mjs)\b/, diagnosis: EXTENSION_MISSING },
  { pattern: /^\[pi-runner\] ERROR launch: (?:model_overrides:|model_overrides is not valid\b|pi\.skills:|link_operator_models and model_overrides cannot be combined\b|env_passthrough\s+"|not writing model_overrides\b)/, diagnosis: SEAT_CONFIG_INVALID },
  { pattern: /^\[pi-runner\] ERROR launch: .+(?:not writing model_overrides|not merging model_overrides into it\.|the model_overrides this seat declares cannot be applied\.)/, diagnosis: SEAT_CONFIG_INVALID },
  { pattern: /^\[pi-runner\] ERROR (?:unknown flag:|unknown argument:|unsupported runtime\b|--(?:model-overrides|skills|env-pass|operator-login-dir|link-operator-models|session-name|state-root|cwd|launch-id|approve|session)\b|an explicit trust flag is required\b)/, diagnosis: SEAT_CONFIG_INVALID },
];

const CLAUDE_LAUNCH_FAILURE_PATTERNS: readonly LaunchFailurePatternRule[] = [
  ...shellCommandNotFoundRules("claude-code"),
];

const CODEX_LAUNCH_FAILURE_PATTERNS: readonly LaunchFailurePatternRule[] = [
  ...shellCommandNotFoundRules("codex"),
];

const AGY_LAUNCH_FAILURE_PATTERNS: readonly LaunchFailurePatternRule[] = [
  ...shellCommandNotFoundRules("agy"),
];

const STUB_LAUNCH_FAILURE_PATTERNS: readonly LaunchFailurePatternRule[] = [
  { pattern: /^\[stub-runner\] ERROR\b.*\bno seat login\b/i, diagnosis: STUB_LOGIN_MISSING },
];

const LAUNCH_FAILURE_PATTERNS_BY_RUNTIME: Readonly<Record<LaunchFailureRuntime, readonly LaunchFailurePatternRule[]>> = {
  pi: PI_LAUNCH_FAILURE_PATTERNS,
  "claude-code": CLAUDE_LAUNCH_FAILURE_PATTERNS,
  codex: CODEX_LAUNCH_FAILURE_PATTERNS,
  agy: AGY_LAUNCH_FAILURE_PATTERNS,
  stub: STUB_LAUNCH_FAILURE_PATTERNS,
};

const RUNNER_ERROR_LINE_BY_RUNTIME: Readonly<Partial<Record<LaunchFailureRuntime, RegExp>>> = {
  pi: /^\[pi-runner\] ERROR\b/,
  stub: /^\[stub-runner\] ERROR\b/,
};

function rulesForRuntime(runtime: string): readonly LaunchFailurePatternRule[] | null {
  if (!isRuntime(runtime) || runtime === "terminal") return null;
  return LAUNCH_FAILURE_PATTERNS_BY_RUNTIME[runtime];
}

function runnerErrorLineForRuntime(runtime: string): RegExp | null {
  switch (runtime) {
    case "pi":
    case "stub":
      return RUNNER_ERROR_LINE_BY_RUNTIME[runtime] ?? null;
    default:
      return null;
  }
}

/** Classify a failed launch's captured pane text into a fixed cause code and fixed operator guidance for the runtime.
 *  Scans cleaned lines from most recent to oldest so the latest recognised failure line wins, without scanning backwards
 *  past a newer unrecognised runner ERROR line into an older recognised one. Returns null when no anchored rule matches.
 *  Never returns raw pane bytes or interpolated capture groups. */
export function classifyLaunchFailurePane(
  runtime: string,
  paneContent: string | null | undefined,
): LaunchFailureDiagnosis | null {
  if (!paneContent) return null;
  const rules = rulesForRuntime(runtime);
  if (!rules) return null;
  const runnerErrorLine = runnerErrorLineForRuntime(runtime);
  const lines = cleanPaneLines(paneContent);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined) throw new Error(`classifyLaunchFailurePane: missing line at index ${String(i)}`);
    for (const rule of rules) {
      if (rule.pattern.test(line)) return rule.diagnosis;
    }
    if (runnerErrorLine?.test(line)) return null;
  }
  return null;
}

/** Format a fixed diagnosis suffix for durable launch errors; empty string when unclassified. */
export function formatLaunchFailureDiagnosis(diagnosis: LaunchFailureDiagnosis | null): string {
  if (!diagnosis) return "";
  return ` [cause=${diagnosis.code}] ${diagnosis.guidance}`;
}
