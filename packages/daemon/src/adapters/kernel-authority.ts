import type { NodeBinding } from "../domain/runtime-adapter.js";
import { nonInterruptiveArgs } from "../domain/non-interruptive.js";
import { shellQuote } from "./shell-quote.js";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { withRigBodyGuard } from "./claude-rig-body-guard.js";
import { withAskInModalGuard } from "./claude-ask-in-modal-guard.js";

// Command families used for rig lifecycle, substrate inspection, remote operations and upgrades.
// These are tool allowances, not containment: node/npm/python/ssh can themselves run arbitrary code.
export const KERNEL_CLAUDE_ALLOW: string[] = [
  "Skill", "Read", "Edit", "Write", "Glob", "Grep", "WebFetch",
  ...["rig", "tmux", "node", "npm", "git", "ssh", "scp", "rsync", "curl",
    "uname", "ps", "pgrep", "lsof", "df", "du", "ls", "cat", "head", "tail", "rg", "grep",
    "find", "stat", "date", "sleep", "mkdir", "cp", "mv", "chmod", "tar", "shasum",
    "cd", "pwd", "echo", "printf", "wc", "sort", "python", "python3"]
    .map(command => `Bash(${command}:*)`),
  "Bash(command -v:*)",
  // Read-only provider login checks, so the operator can check a chosen team's provider without a prompt.
  "Bash(claude auth status:*)", "Bash(codex login status:*)",
  "Read(~/**)",
];

// Team defaults are command allowances, not containment. A project's test runner can run code.
// Native deny/ask rules remain in force. The session hook owns generated lifecycle
// asks so that a help invocation is not caught by an unconditional ask prefix.
export const TEAM_CLAUDE_ALLOW: string[] = [
  "Skill", "Read(./**)", "Glob", "Grep", "Bash(rig:*)",
  ...["pwd", "ls", "cat", "head", "tail", "rg", "grep", "find"].map(command => `Bash(${command}:*)`),
  ...["npm test", "npm run test", "pnpm test", "pnpm run test", "yarn test", "yarn run test",
    "bun test", "bun run test", "node --test", "npx vitest", "npx jest", "pytest", "python -m pytest",
    "python3 -m pytest", "go test", "cargo test", "make test"].map(command => `Bash(${command}:*)`),
];
export const TEAM_CLAUDE_ASK: string[] = [
  "up", "down", "start", "launch", "restore", "fork", "bootstrap", "create", "add", "remove",
  "grow", "shrink", "expand", "archive", "unarchive", "destroy", "compact", "setup", "import",
  "handover", "release", "reconcile-session", "env down",
  "policy apply", "config set", "config reset",
  "daemon start", "daemon stop", "bundle install", "seat launch", "seat continue", "seat stop",
  "seat clean", "seat handover", "seat switch-client", "seat set-permissions", "seat set-model", "seat set-effort", "seat set-claude-home", "seat set-env-passthrough", "seat set-mcp",
].map(command => `Bash(rig ${command}:*)`);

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
  const merged = { ...(JSON.parse(args[at + 1]!) as Record<string, unknown>), ...NATIVE_INBOX_SETTINGS };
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
  const parsed = JSON.parse(args[at + 1]!) as Record<string, unknown>;
  const existing = parsed["enabledPlugins"];
  const existingMap = typeof existing === "object" && existing !== null && !Array.isArray(existing)
    ? existing as Record<string, unknown>
    : {};
  const merged = { ...parsed, enabledPlugins: { ...existingMap, ...disabled } };
  return [...args.slice(0, at + 1), JSON.stringify(merged), ...args.slice(at + 2)];
}

function claudeCommandSettings(allow: string[], ask: string[] = []): string[] {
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

/** Session flags only; never writes a personal/project permission file. */
export function operationalLaunchArgs(runtime: string, choice: LaunchChoice): string[] {
  const base = baseOperationalLaunchArgs(runtime, choice);
  if (runtime !== "claude-code") return base;
  const args = choice.disabledPlugins && choice.disabledPlugins.length > 0
    ? withDisabledPluginsSettings(base, choice.disabledPlugins)
    : base;
  // OF-250: the order is fixed, native inbox first, then the rig-body guard, into the ONE --settings JSON. Every Claude launch path (fresh, resume,
  // fork, successor, restore, remote-control) builds its flags here, so none can start without the guard.
  const guarded = withRigBodyGuard(choice.nativeInbox ? withNativeInboxSettings(args) : args, choice.rigBodyGuardScript);
  // A seat that declared `ask_in_modal: true` also gets the ask-in-modal Stop hook, last, into the same --settings. Never on a
  // kernel-authority launch: kernel seats never ask the human in a modal (the spec validator refuses the field in the kernel rig too).
  return choice.askInModal === true && !choice.kernelAuthority ? withAskInModalGuard(guarded, choice.askInModalGuardScript) : guarded;
}

function baseOperationalLaunchArgs(runtime: string, choice: LaunchChoice): string[] {
  if (runtime === "codex") {
    // Managed seats leave Codex upgrades to the operator. This is launch-local;
    // it does not write config or accept a rate-limit model switch.
    // The seat PATH head (Jim, 2026-11-16, "Non-login shells"): Codex runs tool commands in a login shell by default, and a login profile
    // (macOS path_helper, brew shellenv) reorders PATH and buries the seat PATH head. A non-login shell inherits Codex's own PATH.
    return ["-c", "check_for_update_on_startup=false", "-c", "allow_login_shell=false", ...nonInterruptiveArgs(runtime,
      choice.kernelAuthority ? { launchPosture: "full_bypass", nonInterruptive: true } : choice)];
  }
  if (!choice.kernelAuthority) {
    if (runtime === "claude-code" && choice.teamPermissionDefault && !choice.permissionMode
      && (!choice.launchPosture || choice.launchPosture === "floor")) {
      return claudeCommandSettings(TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK);
    }
    return nonInterruptiveArgs(runtime, choice);
  }
  if (runtime === "claude-code") {
    return claudeCommandSettings(KERNEL_CLAUDE_ALLOW);
  }
  return [];
}

export function operationalLaunchArg(runtime: string, choice: LaunchChoice): string {
  return operationalLaunchArgs(runtime, choice).map(arg => ` ${shellQuote(arg)}`).join("");
}
