// workspaces-x0hp3: pure domain model for operator-configured Antigravity (`agy`)
// PreToolUse run_command guard injection (e.g. bash-guard). Zero node:fs,
// node:child_process, process, or adapter imports.

import { shellQuote } from "../../shell-quote.js";

/** Named hook entry added to `<seatDir>/workspace/.agents/hooks.json` when configured. */
export const AGY_PRE_TOOL_USE_GUARD_HOOK_NAME: string = "openrig-pre-tool-use-guard";

/** Exact agy tool name for shell command execution (empirically verified on agy 1.5.31). */
export const AGY_PRE_TOOL_USE_GUARD_MATCHER: string = "run_command";

/** Inner timeout (ms) enforced by the OpenRig PreToolUse bridge before emitting fail-closed deny. */
export const AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS: number = 5_000;

/** Outer agy hooks.json timeout (seconds), strictly exceeding inner timeout so the bridge
 *  always catches a hung guard and denies before agy's fail-open hook timeout fires. */
export const AGY_PRE_TOOL_USE_GUARD_HOOK_TIMEOUT_SEC: number = 10;

/** Parsed operator value for `runtime.agy.pre_tool_use_guard`. "" (default) is off. */
export type AgyPreToolUseGuardSetting =
  | { readonly kind: "off" }
  | { readonly kind: "argv"; readonly argv: readonly [string, ...string[]] }
  | { readonly kind: "invalid"; readonly error: string };

/** Outbound port for checking that the guard binary and bridge script exist on disk. */
export interface AgyPreToolUseGuardBinaryProbe {
  /** Follow symlinks and verify `binaryPath` is a regular file executable by the current process. */
  readonly checkExecutable: (binaryPath: string) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** Follow symlinks and verify `filePath` is a regular file readable by the current process. */
  readonly checkReadableFile: (filePath: string) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

/** Validated PreToolUse guard launch specification handed to `buildAgyHooksJson`. */
export interface AgyPreToolUseGuardLaunchSpec {
  readonly bridgeScriptPath: string;
  readonly guardArgv: readonly [string, ...string[]];
  readonly innerTimeoutMs: number;
  readonly hookTimeoutSec: number;
  /** When per-seat HOME is active, restore child HOME from `seatHome` to `daemonHome` for the guard. */
  readonly seatHome?: string | undefined;
  readonly daemonHome?: string | undefined;
}

export interface AgyPreToolUseHookHandler {
  readonly type: "command";
  readonly command: string;
  readonly timeout: number;
}

export interface AgyPreToolUseHookMatcherGroup {
  readonly matcher: string;
  readonly hooks: readonly AgyPreToolUseHookHandler[];
}

export interface AgyPreToolUseHookConfig {
  readonly PreToolUse: readonly AgyPreToolUseHookMatcherGroup[];
}

export type AgyPreToolUseGuardResolution =
  | { readonly ok: true; readonly guard: AgyPreToolUseGuardLaunchSpec | null }
  | { readonly ok: false; readonly error: string };

/** Parse `runtime.agy.pre_tool_use_guard` as a JSON argv array of strings.
 *  Empty/unset means off; any non-empty value must be a non-empty JSON string array whose
 *  first element is an absolute path (no PATH lookup, no shell string, no NUL characters). */
export function parseAgyPreToolUseGuardCommand(raw: unknown): AgyPreToolUseGuardSetting {
  if (raw === undefined || raw === null || raw === "") return { kind: "off" };
  if (typeof raw !== "string") {
    return { kind: "invalid", error: "runtime.agy.pre_tool_use_guard must be a JSON array of strings" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      kind: "invalid",
      error: 'runtime.agy.pre_tool_use_guard must be a JSON array of strings, e.g. ["/home/user/.local/bin/bash-guard","--rules=kill-narrow,pipe-hint-narrow,hc-server-narrow,rm-shared"]',
    };
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((a): a is string => typeof a === "string")) {
    return { kind: "invalid", error: "runtime.agy.pre_tool_use_guard must be a non-empty JSON array of strings" };
  }
  const [executable, ...rest] = parsed as [string, ...string[]];
  if (parsed.some((a) => a.includes("\0"))) {
    return { kind: "invalid", error: "runtime.agy.pre_tool_use_guard must not contain a NUL character" };
  }
  if (!executable.startsWith("/")) {
    return {
      kind: "invalid",
      error: `runtime.agy.pre_tool_use_guard's first element must be an absolute path, got ${JSON.stringify(executable)}`,
    };
  }
  return { kind: "argv", argv: [executable, ...rest] };
}

/** Fail-closed validation run at agy preflight, launch, and resume.
 *  Off -> null (no hook injected). Invalid setting, missing bridge script, or missing/non-executable
 *  guard binary -> refusal so agy never launches unguarded when a guard is configured. */
export function resolveAgyPreToolUseGuardForLaunch(opts: {
  readonly setting: AgyPreToolUseGuardSetting;
  readonly bridgeScriptPath: string | undefined;
  readonly probe: AgyPreToolUseGuardBinaryProbe;
  readonly seatHome?: string | undefined;
  readonly daemonHome?: string | undefined;
}): AgyPreToolUseGuardResolution {
  if (opts.setting.kind === "off") {
    return { ok: true, guard: null };
  }
  if (opts.setting.kind === "invalid") {
    return { ok: false, error: `agy PreToolUse guard misconfigured: ${opts.setting.error}` };
  }
  if (!opts.bridgeScriptPath || !opts.bridgeScriptPath.startsWith("/")) {
    return { ok: false, error: "agy PreToolUse guard bridge script path is missing or not absolute" };
  }
  const bridgeCheck = opts.probe.checkReadableFile(opts.bridgeScriptPath);
  if (!bridgeCheck.ok) {
    return {
      ok: false,
      error: `agy PreToolUse guard bridge "${opts.bridgeScriptPath}" is unavailable: ${bridgeCheck.reason}`,
    };
  }
  const guardBinary = opts.setting.argv[0];
  const binaryCheck = opts.probe.checkExecutable(guardBinary);
  if (!binaryCheck.ok) {
    return {
      ok: false,
      error: `agy PreToolUse guard binary "${guardBinary}" is unavailable: ${binaryCheck.reason}`,
    };
  }
  return {
    ok: true,
    guard: {
      bridgeScriptPath: opts.bridgeScriptPath,
      guardArgv: opts.setting.argv,
      innerTimeoutMs: AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS,
      hookTimeoutSec: AGY_PRE_TOOL_USE_GUARD_HOOK_TIMEOUT_SEC,
      ...(opts.seatHome && opts.daemonHome ? { seatHome: opts.seatHome, daemonHome: opts.daemonHome } : {}),
    },
  };
}

/** Render the shell-quoted hook command executed by agy's `sh -c` hook runner. */
export function buildAgyPreToolUseGuardHookCommand(spec: AgyPreToolUseGuardLaunchSpec, nodeBin: string): string {
  const parts: string[] = [
    shellQuote(nodeBin),
    shellQuote(spec.bridgeScriptPath),
    "--timeout-ms",
    String(spec.innerTimeoutMs),
  ];
  if (spec.seatHome && spec.daemonHome) {
    parts.push("--seat-home", shellQuote(spec.seatHome), "--daemon-home", shellQuote(spec.daemonHome));
  }
  parts.push("--", ...spec.guardArgv.map((arg) => shellQuote(arg)));
  return parts.join(" ");
}

/** Build the `openrig-pre-tool-use-guard` entry for `.agents/hooks.json`. */
export function buildAgyPreToolUseGuardHookConfig(
  spec: AgyPreToolUseGuardLaunchSpec,
  nodeBin: string,
): AgyPreToolUseHookConfig {
  return {
    PreToolUse: [
      {
        matcher: AGY_PRE_TOOL_USE_GUARD_MATCHER,
        hooks: [
          {
            type: "command",
            command: buildAgyPreToolUseGuardHookCommand(spec, nodeBin),
            timeout: spec.hookTimeoutSec,
          },
        ],
      },
    ],
  };
}
