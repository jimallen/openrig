#!/usr/bin/env node

// OpenRig Antigravity (`agy`) PreToolUse run_command guard bridge (workspaces-x0hp3).
// Translates agy 1.5.31's PreToolUse stdin (`toolCall.args.CommandLine`) to Claude/Codex
// hook JSON (`tool_input.command`), executes the operator-configured guard binary with
// `shell: false` and a bounded inner timeout, and translates the verdict into strict
// agy protojson (`{"decision":"deny","reason":"..."}` or `{}`).
// Always exits 0 with valid agy PreToolUse JSON so spawn failures, timeouts, non-zero
// exits, or malformed output FAIL CLOSED instead of hitting agy's fail-open hook path.
// `--refuse-input-rewrite` (the EDG SeatGuard, workspaces-vqugr): the caller runs the command it asked about and nothing else,
// so a guard answer carrying `updatedInput` (top level or in hookSpecificOutput) is answered as a deny, never as an allow of the
// original command.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const VALID_AGY_DECISIONS = new Set(["allow", "deny", "ask", "force_ask"]);
/** @type {ReadonlySet<string>} */
const NON_INPUT_MANAGE_TASK_ACTIONS = new Set(["list", "status", "kill"]);

/** @typedef {{ decision?: string, reason?: string, permissionOverrides?: string[], overwrite?: Record<string, unknown> }} AgyAnswer */
/** @typedef {{ status?: number | null | undefined, signal?: string | null | undefined, stdout?: unknown, error?: { message?: string, code?: unknown } | undefined }} GuardOutcome */
/** @typedef {{ ok: false, error: string }} Refused */
/** @typedef {{ ok: true, timeoutMs: number, seatHome: string | undefined, daemonHome: string | undefined, refuseInputRewrite: boolean, guardArgv: string[] }} BridgeArgs */
/** @typedef {{ ok: true, skip: true } | { ok: true, skip: false, payload: Record<string, unknown> }} ForwardedInput */
/** @typedef {(command: string, args: string[], options: import("node:child_process").SpawnSyncOptionsWithStringEncoding) => GuardOutcome} SpawnGuard */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * @param {string} reason
 * @returns {AgyAnswer}
 */
function denyResult(reason) {
  return { decision: "deny", reason };
}

/**
 * @param {string[]} argv
 * @returns {BridgeArgs | Refused}
 */
export function parseBridgeArgs(argv) {
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let seatHome = "";
  let daemonHome = "";
  let refuseInputRewrite = false;
  /** @type {string[]} */
  let guardArgv = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      guardArgv = argv.slice(i + 1);
      break;
    }
    if (arg === "--refuse-input-rewrite") {
      refuseInputRewrite = true;
    } else if (arg === "--timeout-ms" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isFinite(parsed)) {
        timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, parsed));
      }
      i += 1;
    } else if (arg === "--seat-home" && i + 1 < argv.length) {
      seatHome = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--daemon-home" && i + 1 < argv.length) {
      daemonHome = argv[i + 1] ?? "";
      i += 1;
    }
  }

  if (guardArgv.length === 0 || typeof guardArgv[0] !== "string" || !guardArgv[0].startsWith("/")) {
    return {
      ok: false,
      error: "missing or non-absolute guard executable in bridge argv",
    };
  }
  return {
    ok: true,
    timeoutMs,
    seatHome: seatHome || undefined,
    daemonHome: daemonHome || undefined,
    refuseInputRewrite,
    guardArgv,
  };
}

/**
 * @param {string} rawStdin
 * @returns {ForwardedInput | Refused}
 */
export function translateAgyPreToolUseStdin(rawStdin) {
  let event;
  try {
    event = JSON.parse(rawStdin);
  } catch {
    return { ok: false, error: "malformed JSON on PreToolUse stdin" };
  }
  if (!isPlainObject(event)) {
    return { ok: false, error: "PreToolUse stdin must be a JSON object" };
  }
  const toolCall = event["toolCall"];
  if (!isPlainObject(toolCall)) {
    return { ok: false, error: "PreToolUse stdin missing toolCall object" };
  }
  const args = toolCall["args"];
  if (!isPlainObject(args)) {
    return { ok: false, error: `PreToolUse ${String(toolCall["name"] ?? "")} payload missing toolCall.args object` };
  }

  let commandText;
  if (toolCall["name"] === "run_command") {
    if (typeof args["CommandLine"] !== "string") {
      return { ok: false, error: "PreToolUse run_command payload missing string toolCall.args.CommandLine" };
    }
    commandText = args["CommandLine"];
  } else if (toolCall["name"] === "manage_task") {
    const action = args["Action"];
    if (typeof action === "string" && NON_INPUT_MANAGE_TASK_ACTIONS.has(action)) {
      return { ok: true, skip: true };
    }
    if (action === "send_input") {
      if (typeof args["Input"] !== "string") {
        return { ok: false, error: "PreToolUse manage_task send_input payload missing string toolCall.args.Input" };
      }
      commandText = args["Input"];
    } else {
      return { ok: false, error: `unexpected PreToolUse manage_task Action "${String(action ?? "")}"` };
    }
  } else if (toolCall["name"] === "send_command_input") {
    const rawInput = typeof args["Input"] === "string" ? args["Input"] : args["input"];
    if (typeof rawInput !== "string") {
      return { ok: false, error: "PreToolUse send_command_input payload missing string Input" };
    }
    commandText = rawInput;
  } else {
    return { ok: false, error: `unexpected PreToolUse tool name "${String(toolCall["name"] ?? "")}"` };
  }

  // Forward canonical Claude/Codex fields (`tool_name`, `tool_input.command`, `cwd`) plus
  // original agy fields so both bash-guard and native agy guards work cleanly. Never fabricate
  // Claude's 4-segment `scratchpad_dir` from `artifactDirectoryPath`.
  /** @type {Record<string, unknown>} */
  const forwarded = {
    tool_name: "Bash",
    tool_input: { command: commandText },
    hookEventName: "PreToolUse",
    toolCall,
  };
  if (typeof event["cwd"] === "string" && event["cwd"].length > 0) {
    forwarded["cwd"] = event["cwd"];
  }
  if (typeof event["scratchpad_dir"] === "string" && event["scratchpad_dir"].length > 0) {
    forwarded["scratchpad_dir"] = event["scratchpad_dir"];
  }
  if (typeof event["artifactDirectoryPath"] === "string" && event["artifactDirectoryPath"].length > 0) {
    forwarded["artifactDirectoryPath"] = event["artifactDirectoryPath"];
  }
  return { ok: true, skip: false, payload: forwarded };
}

/**
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {{ seatHome?: string | undefined, daemonHome?: string | undefined }} [opts]
 */
export function buildGuardChildEnv(baseEnv, opts = {}) {
  const childEnv = { ...baseEnv };
  delete childEnv["BASH_ENV"];
  if (opts.seatHome && opts.daemonHome && childEnv["HOME"] === opts.seatHome) {
    childEnv["HOME"] = opts.daemonHome;
  }
  return childEnv;
}

/**
 * @param {GuardOutcome} outcome
 * @param {{ refuseInputRewrite?: boolean }} [opts]
 * @returns {AgyAnswer}
 */
export function translateGuardOutcome(outcome, opts = {}) {
  if (outcome.error) {
    const code = outcome.error.code ? `${outcome.error.code}: ` : "";
    const msg = outcome.error.message || String(outcome.error);
    return denyResult(`OpenRig PreToolUse guard failed to execute (${code}${msg}) — fail-closed`);
  }
  if (outcome.signal) {
    return denyResult(`OpenRig PreToolUse guard terminated by signal ${outcome.signal} — fail-closed`);
  }
  if (outcome.status !== 0) {
    return denyResult(`OpenRig PreToolUse guard exited with status ${String(outcome.status)} — fail-closed`);
  }
  const trimmed = typeof outcome.stdout === "string" ? outcome.stdout.trim() : "";
  if (trimmed.length === 0) {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return denyResult("OpenRig PreToolUse guard emitted invalid JSON — fail-closed");
  }
  if (!isPlainObject(parsed)) {
    return denyResult("OpenRig PreToolUse guard emitted non-object JSON — fail-closed");
  }

  if (opts.refuseInputRewrite === true
    && (parsed["updatedInput"] !== undefined
      || (isPlainObject(parsed["hookSpecificOutput"]) && parsed["hookSpecificOutput"]["updatedInput"] !== undefined))) {
    return denyResult("OpenRig PreToolUse guard answered with an input rewrite, which this caller never runs in place of the original command — fail-closed");
  }

  if (parsed["hookSpecificOutput"] !== undefined) {
    const hso = parsed["hookSpecificOutput"];
    if (!isPlainObject(hso)) {
      return denyResult("OpenRig PreToolUse guard emitted malformed hookSpecificOutput — fail-closed");
    }
    const decision = hso["permissionDecision"];
    if (decision === "deny") {
      return denyResult(
        nonEmptyString(hso["permissionDecisionReason"])
          ?? "Command blocked by OpenRig PreToolUse guard",
      );
    }
    if (decision === "ask") {
      const reason = nonEmptyString(hso["permissionDecisionReason"]);
      return reason ? { decision: "ask", reason } : { decision: "ask" };
    }
    if (decision === undefined || decision === "allow") {
      // Allows bash-guard hint-only responses (`additionalContext` without `permissionDecision`).
      return {};
    }
    return denyResult(`OpenRig PreToolUse guard emitted unrecognized permissionDecision "${String(decision)}" — fail-closed`);
  }

  if (parsed["decision"] !== undefined) {
    if (typeof parsed["decision"] !== "string" || !VALID_AGY_DECISIONS.has(parsed["decision"])) {
      return denyResult(`OpenRig PreToolUse guard emitted unrecognized decision "${String(parsed["decision"])}" — fail-closed`);
    }
    /** @type {AgyAnswer} */
    const out = { decision: parsed["decision"] };
    if (typeof parsed["reason"] === "string" && parsed["reason"].length > 0) {
      out.reason = parsed["reason"];
    }
    if (Array.isArray(parsed["permissionOverrides"]) && parsed["permissionOverrides"].every((x) => typeof x === "string")) {
      out.permissionOverrides = parsed["permissionOverrides"];
    }
    if (isPlainObject(parsed["overwrite"])) {
      out.overwrite = parsed["overwrite"];
    }
    return out;
  }

  if (Object.keys(parsed).length === 0) {
    return {};
  }

  return denyResult("OpenRig PreToolUse guard emitted unrecognized output fields — fail-closed");
}

/**
 * @param {{ argv: string[], rawStdin: string, env?: NodeJS.ProcessEnv, spawnSyncFn?: SpawnGuard }} opts
 * @returns {AgyAnswer}
 */
export function runPreToolUseGuardBridge(opts) {
  const parsedArgs = parseBridgeArgs(opts.argv);
  if (!parsedArgs.ok) {
    return denyResult(`OpenRig PreToolUse guard misconfigured (${parsedArgs.error}) — fail-closed`);
  }
  const translatedInput = translateAgyPreToolUseStdin(opts.rawStdin);
  if (!translatedInput.ok) {
    return denyResult(`OpenRig PreToolUse guard refused invalid hook payload (${translatedInput.error}) — fail-closed`);
  }
  if (translatedInput.skip) {
    return {};
  }

  const spawnImpl = opts.spawnSyncFn ?? spawnSync;
  const [guardBin = "", ...guardArgs] = parsedArgs.guardArgv;
  const childEnv = buildGuardChildEnv(opts.env ?? process.env, {
    seatHome: parsedArgs.seatHome,
    daemonHome: parsedArgs.daemonHome,
  });

  const result = spawnImpl(guardBin, guardArgs, {
    input: `${JSON.stringify(translatedInput.payload)}\n`,
    encoding: "utf8",
    timeout: parsedArgs.timeoutMs,
    shell: false,
    env: childEnv,
    maxBuffer: MAX_BUFFER_BYTES,
  });
  return translateGuardOutcome({
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    error: result.error,
  }, { refuseInputRewrite: parsedArgs.refuseInputRewrite });
}

function main() {
  let output;
  try {
    const rawStdin = fs.readFileSync(0, "utf8");
    output = runPreToolUseGuardBridge({
      argv: process.argv.slice(2),
      rawStdin,
      env: process.env,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    output = denyResult(`OpenRig PreToolUse guard bridge error (${msg}) — fail-closed`);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const isDirectMain = typeof process.argv[1] === "string"
  && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectMain) {
  main();
}
