import type { NodeBinding } from "../domain/runtime-adapter.js";
import { nonInterruptiveArgs } from "../domain/non-interruptive.js";
import { postureFor, type PermissionPosture } from "../domain/permission-policy/ports.js";
import { shellQuote } from "./shell-quote.js";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { withRigBodyGuard } from "./claude-rig-body-guard.js";
import { withAskInModalGuard } from "./claude-ask-in-modal-guard.js";

type LaunchChoice = Pick<NodeBinding, "kernelAuthority" | "teamPermissionDefault" | "nonInterruptive" | "launchPosture" | "permissionMode" | "askInModal">
  & { /** Native comms step 3: the daemon's `transport.native_claude` at launch time. */ nativeInbox?: boolean;
      /** OF-250: the hook script the rig-body guard points at (tests); default is the shipped asset. */ rigBodyGuardScript?: string | undefined;
      /** The hook script the ask-in-modal guard points at (tests); default is the shipped asset. */ askInModalGuardScript?: string;
      /** workspaces-pszz: marketplace plugin IDs shadowed by OpenRig's per-seat LSP wrapper (Claude only). */ disabledPlugins?: readonly string[] };

/** The setting a Claude seat needs so its inbox delivers a daemon or agent message instead of holding it behind a picker
 *  (measured: a bypass seat holds it otherwise; only launch-flag scope is honoured, a local settings file is ignored). */
export const NATIVE_INBOX_SETTINGS = { crossSessionInbound: "accept" } as const;

/** Native comms step 3: the inbox setting merged into the ONE `--settings` JSON a Claude launch already carries, or a
 *  `--settings` with only that key. Nothing else in the JSON changes. Two `--settings` flags were never measured, so
 *  this never adds a second one. */
export function withNativeInboxSettings(args: string[]): string[] {
  const at = args.indexOf("--settings");
  if (at === -1) return [...args, "--settings", JSON.stringify(NATIVE_INBOX_SETTINGS)];
  const rawSettings = args[at + 1];
  if (rawSettings === undefined) throw new Error("--settings flag is missing its JSON argument");
  const merged = { ...(JSON.parse(rawSettings) as Record<string, unknown>), ...NATIVE_INBOX_SETTINGS };
  return [...args.slice(0, at + 1), JSON.stringify(merged), ...args.slice(at + 2)];
}

/** workspaces-pszz: disable ONLY the wrapped marketplace plugin IDs inside the launch's ONE `--settings` JSON
 *  so OpenRig's `--plugin-dir` LSP wrapper wins without mutating `~/.claude` or emitting a second `--settings`. */
export function withDisabledPluginsSettings(args: string[], pluginIds: readonly string[]): string[] {
  if (pluginIds.length === 0) return args;
  const disabled: Record<string, boolean> = {};
  for (const id of pluginIds) disabled[id] = false;
  const at = args.indexOf("--settings");
  if (at === -1) return [...args, "--settings", JSON.stringify({ enabledPlugins: disabled })];
  const rawSettings = args[at + 1];
  if (rawSettings === undefined) throw new Error("--settings flag is missing its JSON argument");
  const parsed = JSON.parse(rawSettings) as Record<string, unknown>;
  const existing = parsed["enabledPlugins"];
  const existingMap = typeof existing === "object" && existing !== null && !Array.isArray(existing)
    ? existing as Record<string, unknown>
    : {};
  const merged = { ...parsed, enabledPlugins: { ...existingMap, ...disabled } };
  return [...args.slice(0, at + 1), JSON.stringify(merged), ...args.slice(at + 2)];
}

function claudeCommandSettings(allow: readonly string[], ask: readonly string[] = []): string[] {
  const permissions = { allow, ...(ask.length ? { ask } : {}) };
  const hook = fileURLToPath(new URL("../../assets/claude-team-permissions.cjs", import.meta.url));
  if (!existsSync(hook)) return ["--settings", JSON.stringify({ permissions })];
  const policy = Buffer.from(JSON.stringify({ allow, ask })).toString("base64");
  const command = [process.execPath, hook, policy].map(shellQuote).join(" ");
  return ["--settings", JSON.stringify({
    permissions: { allow },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, timeout: 5 }] }] },
  })];
}

/** Session flags only; never writes a personal/project permission file. Renders the domain PermissionPosture. */
export function operationalLaunchArgs(runtime: string, choice: LaunchChoice): string[] {
  const posture = postureFor({
    runtime,
    kernelAuthority: choice.kernelAuthority,
    teamPermissionDefault: choice.teamPermissionDefault,
    nonInterruptive: choice.nonInterruptive,
    launchPosture: choice.launchPosture,
    permissionMode: choice.permissionMode,
    askInModal: choice.askInModal,
  });
  const base = renderOperationalLaunchArgs(runtime, posture, choice);
  if (runtime !== "claude-code") return base;
  const args = choice.disabledPlugins && choice.disabledPlugins.length > 0
    ? withDisabledPluginsSettings(base, choice.disabledPlugins)
    : base;
  // OF-250: the order is fixed, native inbox first, then the rig-body guard, into the ONE --settings JSON. Every Claude launch path (fresh, resume,
  // fork, successor, restore, remote-control) builds its flags here, so none can start without the guard.
  const guarded = withRigBodyGuard(choice.nativeInbox ? withNativeInboxSettings(args) : args, choice.rigBodyGuardScript);
  // Domain posture decides whether ask-in-modal is permitted (never on a kernel-authority launch).
  return posture.askInModal ? withAskInModalGuard(guarded, choice.askInModalGuardScript) : guarded;
}

function renderOperationalLaunchArgs(runtime: string, posture: PermissionPosture, choice: LaunchChoice): string[] {
  if (runtime === "codex") {
    // Managed seats leave Codex upgrades to the operator. This is launch-local;
    // it does not write config or accept a rate-limit model switch.
    // The seat PATH head (Jim, 2026-11-16, "Non-login shells"): Codex runs tool commands in a login shell by default, and a login profile
    // (macOS path_helper, brew shellenv) reorders PATH and buries the seat PATH head. A non-login shell inherits Codex's own PATH.
    return ["-c", "check_for_update_on_startup=false", "-c", "allow_login_shell=false", ...nonInterruptiveArgs(runtime, {
      launchPosture: posture.effectiveLaunchPosture,
      nonInterruptive: posture.effectiveNonInterruptive,
    })];
  }
  if (posture.claudeCommands.kind !== "none") {
    return claudeCommandSettings(posture.claudeCommands.allow, posture.claudeCommands.ask);
  }
  return nonInterruptiveArgs(runtime, {
    launchPosture: posture.effectiveLaunchPosture,
    nonInterruptive: posture.effectiveNonInterruptive,
    permissionMode: choice.permissionMode,
  });
}

export function operationalLaunchArg(runtime: string, choice: LaunchChoice): string {
  return operationalLaunchArgs(runtime, choice).map(arg => ` ${shellQuote(arg)}`).join("");
}
