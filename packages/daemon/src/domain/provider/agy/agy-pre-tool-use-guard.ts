// workspaces-x0hp3: pure domain model for operator-configured Antigravity (`agy`)
// PreToolUse shell/task-input guard injection (e.g. bash-guard). Zero node:fs,
// node:child_process, process, or adapter imports.

import nodePath from "node:path";
import { isInside } from "../../confined-ref.js";
import { shellQuote } from "../../shell-quote.js";

/** Named hook entry added to `<seatDir>/workspace/.agents/hooks.json` when configured. */
export const AGY_PRE_TOOL_USE_GUARD_HOOK_NAME: string = "openrig-pre-tool-use-guard";

/** Exact agy tool matcher covering shell command launch (`run_command`), interactive background-task
 *  input (`manage_task`, where `Action: "send_input"` carries `Input` to a running command's stdin —
 *  empirically verified on agy 1.5.31), and `send_command_input` defensively. */
export const AGY_PRE_TOOL_USE_GUARD_MATCHER: string = "run_command|manage_task|send_command_input";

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

/** A seat-writable root directory under which a configured PreToolUse guard binary must never live. */
export interface AgyPreToolUseGuardForbiddenRoot {
  readonly label: string;
  readonly path: string;
}

/** Outbound port for checking that the guard binary and bridge script exist safely on disk. */
export interface AgyPreToolUseGuardBinaryProbe {
  /** Follow symlinks, resolve realPath, and verify `binaryPath` is an executable regular file
   *  that is not group- or world-writable. */
  readonly checkExecutable: (binaryPath: string) =>
    | { readonly ok: true; readonly realPath?: string }
    | { readonly ok: false; readonly reason: string };
  /** Follow symlinks and verify `filePath` is a regular file readable by the current runtime. */
  readonly checkReadableFile: (filePath: string) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** Best-effort realpath of a forbidden root directory (null if absent or unresolvable). */
  readonly resolveRealPath?: (dirPath: string) => string | null;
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
export function parseAgyPreToolUseGuardCommand(raw: unknown, key = "runtime.agy.pre_tool_use_guard"): AgyPreToolUseGuardSetting {
  if (raw === undefined || raw === null || raw === "") return { kind: "off" };
  if (typeof raw !== "string") {
    return { kind: "invalid", error: `${key} must be a JSON array of strings` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      kind: "invalid",
      error: `${key} must be a JSON array of strings, e.g. ["/home/user/.local/bin/bash-guard","--rules=kill-narrow,pipe-hint-narrow,hc-server-narrow,rm-shared"]`,
    };
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((a): a is string => typeof a === "string")) {
    return { kind: "invalid", error: `${key} must be a non-empty JSON array of strings` };
  }
  const [executable, ...rest] = parsed as [string, ...string[]];
  if (parsed.some((a) => a.includes("\0"))) {
    return { kind: "invalid", error: `${key} must not contain a NUL character` };
  }
  if (!executable.startsWith("/")) {
    return {
      kind: "invalid",
      error: `${key}'s first element must be an absolute path, got ${JSON.stringify(executable)}`,
    };
  }
  return { kind: "argv", argv: [executable, ...rest] };
}

function findForbiddenRootViolation(
  guardBinary: string,
  guardRealPath: string,
  forbiddenRoots: readonly AgyPreToolUseGuardForbiddenRoot[],
  resolveRealPath?: (dirPath: string) => string | null,
): { readonly label: string; readonly rootPath: string } | null {
  const lexicalCandidate = nodePath.resolve(guardBinary);
  const realCandidate = nodePath.resolve(guardRealPath);
  for (const root of forbiddenRoots) {
    if (!root.path || root.path.trim().length === 0) continue;
    const lexicalRoot = nodePath.resolve(root.path);
    if (isInside(lexicalRoot, lexicalCandidate) || isInside(lexicalRoot, realCandidate)) {
      return { label: root.label, rootPath: lexicalRoot };
    }
    const resolvedRoot = resolveRealPath?.(lexicalRoot);
    if (resolvedRoot) {
      const realRoot = nodePath.resolve(resolvedRoot);
      if (isInside(realRoot, lexicalCandidate) || isInside(realRoot, realCandidate)) {
        return { label: root.label, rootPath: realRoot };
      }
    }
  }
  return null;
}

/** Fail-closed validation run at agy preflight, launch, and resume.
 *  Off -> null (no hook injected). Invalid setting, missing bridge script, missing/non-executable
 *  guard binary, or a guard binary located inside any seat-writable root (lexically or after realpath)
 *  -> refusal so agy never launches unguarded or with a seat-tamperable guard. */
export function resolveAgyPreToolUseGuardForLaunch(opts: {
  readonly setting: AgyPreToolUseGuardSetting;
  readonly bridgeScriptPath: string | undefined;
  readonly probe: AgyPreToolUseGuardBinaryProbe;
  readonly seatHome?: string | undefined;
  readonly daemonHome?: string | undefined;
  readonly forbiddenRoots?: readonly AgyPreToolUseGuardForbiddenRoot[] | undefined;
  /** How refusals name the guard (workspaces-vqugr: the EDG seat guard reuses this check under its own name). */
  readonly label?: string | undefined;
  /** The bridge's inner timeout; agy's own by default (workspaces-vqugr: the EDG seat guard sets its own). */
  readonly innerTimeoutMs?: number | undefined;
}): AgyPreToolUseGuardResolution {
  const label = opts.label ?? "agy PreToolUse guard";
  if (opts.setting.kind === "off") {
    return { ok: true, guard: null };
  }
  if (opts.setting.kind === "invalid") {
    return { ok: false, error: `${label} misconfigured: ${opts.setting.error}` };
  }
  if (!opts.bridgeScriptPath || !opts.bridgeScriptPath.startsWith("/")) {
    return { ok: false, error: `${label} bridge script path is missing or not absolute` };
  }
  const bridgeCheck = opts.probe.checkReadableFile(opts.bridgeScriptPath);
  if (!bridgeCheck.ok) {
    return {
      ok: false,
      error: `${label} bridge "${opts.bridgeScriptPath}" is unavailable: ${bridgeCheck.reason}`,
    };
  }
  const guardBinary = opts.setting.argv[0];
  const binaryCheck = opts.probe.checkExecutable(guardBinary);
  if (!binaryCheck.ok) {
    return {
      ok: false,
      error: `${label} binary "${guardBinary}" is unavailable: ${binaryCheck.reason}`,
    };
  }
  const guardRealPath = binaryCheck.realPath ?? guardBinary;
  const allForbiddenRoots: AgyPreToolUseGuardForbiddenRoot[] = [
    ...(opts.forbiddenRoots ?? []),
    ...(opts.seatHome ? [{ label: "per-seat home", path: opts.seatHome }] : []),
  ];
  const violation = findForbiddenRootViolation(
    guardBinary,
    guardRealPath,
    allForbiddenRoots,
    opts.probe.resolveRealPath,
  );
  if (violation) {
    return {
      ok: false,
      error: `${label} binary "${guardBinary}" (resolved "${nodePath.resolve(guardRealPath)}") is inside seat-writable ${violation.label} "${violation.rootPath}" — refused`,
    };
  }
  return {
    ok: true,
    guard: {
      bridgeScriptPath: opts.bridgeScriptPath,
      guardArgv: opts.setting.argv,
      innerTimeoutMs: opts.innerTimeoutMs ?? AGY_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS,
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
