// Permission-policy domain decision (workspaces-pocg.36: F612 + F618).
//
// ONE authoritative domain decision for every runtime (claude-code, codex, agy, pi) and rig kind
// (kernel, team, unattached). Adapters render the returned PermissionPosture into harness flags
// and settings JSON without owning command sets, kernel overrides, or ask-in-modal refusal policy.

import type { HostEnvVars } from "../host-environment.js";
import {
  agyPosture,
  claudePostureFlag,
  codexPostureDecision,
  piTrust,
  type AgyPermissionPosture,
  type CodexPostureDecision,
  type ResolvedLaunchPosture,
} from "../yolo-mode.js";

// Command families used for rig lifecycle, substrate inspection, remote operations and upgrades.
// These are tool allowances, not containment: node/npm/python/ssh can themselves run arbitrary code.
export const KERNEL_CLAUDE_ALLOW: readonly string[] = [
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
export const TEAM_CLAUDE_ALLOW: readonly string[] = [
  "Skill", "Read(./**)", "Glob", "Grep", "Bash(rig:*)",
  ...["pwd", "ls", "cat", "head", "tail", "rg", "grep", "find"].map(command => `Bash(${command}:*)`),
  ...["npm test", "npm run test", "pnpm test", "pnpm run test", "yarn test", "yarn run test",
    "bun test", "bun run test", "node --test", "npx vitest", "npx jest", "pytest", "python -m pytest",
    "python3 -m pytest", "go test", "cargo test", "make test"].map(command => `Bash(${command}:*)`),
];

export const TEAM_CLAUDE_ASK: readonly string[] = [
  "up", "down", "start", "launch", "restore", "fork", "bootstrap", "create", "add", "remove",
  "grow", "shrink", "expand", "archive", "unarchive", "destroy", "compact", "setup", "import",
  "handover", "release", "reconcile-session", "env down",
  "policy apply", "config set", "config reset",
  "daemon start", "daemon stop", "bundle install", "seat launch", "seat continue", "seat stop",
  "seat clean", "seat handover", "seat switch-client", "seat set-permissions", "seat set-model", "seat set-effort", "seat set-claude-home", "seat set-env-passthrough", "seat set-mcp",
].map(command => `Bash(rig ${command}:*)`);

export type ClaudeCommandRules =
  | { readonly kind: "none" }
  | { readonly kind: "kernel"; readonly allow: readonly string[]; readonly ask: readonly string[] }
  | { readonly kind: "team"; readonly allow: readonly string[]; readonly ask: readonly string[] };

export interface PermissionPostureInput {
  readonly runtime: string;
  /** Explicit environment map for legacy OPENRIG_YOLO evaluation; never reads ambient globals. */
  readonly env?: HostEnvVars | undefined;
  readonly launchPosture?: ResolvedLaunchPosture | undefined;
  readonly permissionMode?: string | undefined;
  readonly kernelAuthority?: boolean | undefined;
  readonly teamPermissionDefault?: boolean | undefined;
  readonly nonInterruptive?: boolean | undefined;
  readonly askInModal?: boolean | undefined;
  readonly codexProfile?: string | null | undefined;
  readonly piTrustConfigured?: "approve" | "no-approve" | undefined;
}

export type HarnessPosture =
  | { readonly runtime: "claude-code"; readonly flag: string }
  | { readonly runtime: "codex"; readonly decision: CodexPostureDecision }
  | { readonly runtime: "agy"; readonly posture: AgyPermissionPosture }
  | { readonly runtime: "pi"; readonly trust: "approve" | "no-approve" }
  | { readonly runtime: "other" };

export interface PermissionPosture {
  readonly runtime: string;
  /** Effective launch posture after authority rules (kernel Codex is forced to full_bypass). */
  readonly effectiveLaunchPosture: ResolvedLaunchPosture | undefined;
  /** Effective non-interruptive choice after authority rules (kernel Codex forces true; kernel Claude stays false). */
  readonly effectiveNonInterruptive: boolean;
  /** Whether the ask-in-modal Stop hook is permitted (Claude only; ALWAYS refused on kernelAuthority). */
  readonly askInModal: boolean;
  /** Claude command allowance/ask set selected for this launch (kernel, team, or none). */
  readonly claudeCommands: ClaudeCommandRules;
  /** Whether a team Codex seat receives OpenRig's workspace-roots grant (team default at workspace-write floor with no named profile; never under kernelAuthority, YOLO, full_bypass, or non-Codex runtimes). */
  readonly codexWorkspaceRootsGrant: boolean;
  /** Harness-specific permission/trust decision derived through domain/yolo-mode. */
  readonly harness: HarnessPosture;
}

function claudeCommandRulesFor(input: PermissionPostureInput, kernelAuthority: boolean): ClaudeCommandRules {
  if (input.runtime !== "claude-code") {
    return { kind: "none" };
  }
  if (kernelAuthority) {
    return { kind: "kernel", allow: KERNEL_CLAUDE_ALLOW, ask: [] };
  }
  if (
    input.teamPermissionDefault === true
    && !input.permissionMode
    && (!input.launchPosture || input.launchPosture === "floor")
  ) {
    return { kind: "team", allow: TEAM_CLAUDE_ALLOW, ask: TEAM_CLAUDE_ASK };
  }
  return { kind: "none" };
}

function harnessPostureFor(
  input: PermissionPostureInput,
  env: HostEnvVars,
  effectiveLaunchPosture: ResolvedLaunchPosture | undefined,
): HarnessPosture {
  switch (input.runtime) {
    case "claude-code":
      return { runtime: "claude-code", flag: claudePostureFlag(env, effectiveLaunchPosture, input.permissionMode) };
    case "codex": {
      const normalizedProfile = input.codexProfile && input.codexProfile.trim().length > 0 ? input.codexProfile.trim() : null;
      return { runtime: "codex", decision: codexPostureDecision(normalizedProfile, env, effectiveLaunchPosture) };
    }
    case "agy":
      // Unset, teamPermissionDefault, and kernelAuthority all keep agy's accept_edits floor
      // (parity with Claude acceptEdits and Codex workspace-write); never silently widens.
      return { runtime: "agy", posture: agyPosture(env, effectiveLaunchPosture) };
    case "pi":
      // Pi's --approve/--no-approve governs resource trust, not a permission policy.
      return { runtime: "pi", trust: piTrust(input.piTrustConfigured, env, effectiveLaunchPosture) };
    default:
      return { runtime: "other" };
  }
}

/**
 * The ONE domain permission-posture decision for every runtime and rig kind:
 * - Kernel Codex seats run `full_bypass` + `nonInterruptive: true`.
 * - Kernel Claude seats receive `KERNEL_CLAUDE_ALLOW` (no reset of native ask/deny) and never `askInModal`.
 * - Team Claude seats at floor with no explicit native `permissionMode` receive `TEAM_CLAUDE_ALLOW` + `TEAM_CLAUDE_ASK`.
 * - `askInModal` is allowed only on non-kernel Claude seats.
 * - Agy and Pi keep their exact per-harness posture/trust rules without widening under kernel/team defaults.
 */
export function postureFor(input: PermissionPostureInput): PermissionPosture {
  const env = input.env ?? {};
  const kernelAuthority = input.kernelAuthority === true;
  const effectiveLaunchPosture: ResolvedLaunchPosture | undefined =
    input.runtime === "codex" && kernelAuthority ? "full_bypass" : input.launchPosture;
  const effectiveNonInterruptive =
    input.runtime === "codex" && kernelAuthority
      ? true
      : kernelAuthority
        ? false
        : input.nonInterruptive === true;
  const askInModal = input.runtime === "claude-code" && input.askInModal === true && !kernelAuthority;
  const claudeCommands = claudeCommandRulesFor(input, kernelAuthority);
  const harness = harnessPostureFor(input, env, effectiveLaunchPosture);
  const codexWorkspaceRootsGrant =
    input.runtime === "codex"
    && !kernelAuthority
    && input.teamPermissionDefault === true
    && harness.runtime === "codex"
    && harness.decision.profile === null
    && harness.decision.sandbox === "workspace-write";
  return {
    runtime: input.runtime,
    effectiveLaunchPosture,
    effectiveNonInterruptive,
    askInModal,
    claudeCommands,
    codexWorkspaceRootsGrant,
    harness,
  };
}
