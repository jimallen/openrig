// OPR.0.4.8.2 — OpenRig YOLO mode (opt-in, DEFAULT OFF).
//
// A simple deterministic setting that rides the STABLE launch-flag surface only (per the founder's
// two-surface rule: launch flags may be deterministic code; config-file policy may NOT). When ON,
// every managed seat boots at its harness's maximally-permissive LAUNCH FLAG:
//   - Claude: --dangerously-skip-permissions  (permission bypass)
//   - Codex:  -s danger-full-access -a never  (full bypass; OFF floor = the
//             explicit -s workspace-write flag, NOT a harness default)
//   - Pi:     --approve                       (full RESOURCE TRUST — Pi's
//             --approve/--no-approve govern RESOURCE TRUST, not a permission policy)
// When OFF (the default), seats boot with the usability floor, unchanged. The YOLO path writes ZERO
// config files — it only selects a launch flag. Opt-in via the OPENRIG_YOLO env setting. (The
// zero-permission-config-write property concerns Claude/Codex permission policy; Pi is resource trust.)

import type { HostEnvVars } from "./host-environment.js";

/** OPR.0.4.8.3 Seam B: a seat's RESOLVED permission-policy posture. When present it is
 *  authoritative for that seat and overrides the OPENRIG_YOLO env read in BOTH directions
 *  (an attached builtin:locked keeps the floor even under global YOLO; an attached custom
 *  full_bypass flag policy lifts the seat without the env switch). Absent = no policy
 *  attached → the env decision stands (0.4.8.2 behavior, unchanged). */
export type ResolvedLaunchPosture = "floor" | "full_bypass" | "auto";

export function yoloEnabled(
  env: HostEnvVars,
  resolvedPosture?: ResolvedLaunchPosture,
): boolean {
  if (resolvedPosture) return resolvedPosture === "full_bypass";
  const v = env["OPENRIG_YOLO"];
  return v === "1" || v === "true";
}

// ── The single launch-posture decision per harness — used on EVERY managed launch path (fresh,
// resume, fork) so the floor (OFF) and the maximally-permissive posture (ON) are uniform, never
// path-dependent. NOTE the ON posture differs by harness: Claude/Codex = permission bypass; Pi =
// full RESOURCE TRUST (--approve), which is not a permission policy. ──

/** Claude launch posture flag: floor `--permission-mode acceptEdits`, or the full bypass
 *  (global YOLO, or a per-seat resolved full_bypass policy attachment). */
export function claudePostureFlag(
  env: HostEnvVars,
  resolvedPosture?: ResolvedLaunchPosture,
  permissionMode?: string,
): string {
  if (permissionMode !== undefined) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(permissionMode)) throw new Error("Invalid Claude permission mode");
    return `--permission-mode ${permissionMode}`;
  }
  if (resolvedPosture === "auto") {
    return "--permission-mode auto";
  }
  return yoloEnabled(env, resolvedPosture) ? "--dangerously-skip-permissions" : "--permission-mode acceptEdits";
}

/**
 * Codex launch posture segment (leading space included), applied on EVERY managed Codex path
 * (fresh / resume / native-fork). `profileArg` is the already-formatted ` -p <profile>` string or "".
 * - Legacy YOLO ON → the named profile (if any), followed by ` -s danger-full-access -a never`.
 * - OFF + named profile → the profile (it governs its own sandbox).
 * - OFF + no profile → OpenRig's explicit workspace-only floor ` -s workspace-write`.
 * Explicit resolved full_bypass retains its existing profile-override behavior; unselected defaults are unchanged.
 */
export function codexPostureArg(
  profileArg: string,
  env: HostEnvVars,
  resolvedPosture?: ResolvedLaunchPosture,
): string {
  const decision = codexPostureDecision(profileArg || null, env, resolvedPosture);
  return (decision.profile ?? "") + (decision.sandbox ? ` -s ${decision.sandbox}` : "") + (decision.approval ? ` -a ${decision.approval}` : "");
}

/** The Codex posture decision as keys (workspaces-hfdb.3): which profile, if any, is kept, and the sandbox mode and
 *  approval policy set over it. `codexPostureArg` renders it as flags; a socket seat writes the same keys into its seat
 *  profile file and onto its app-server (a remote Codex TUI refuses -s and -a on resume, measured on 0.166.0). */
export interface CodexPostureDecision<P = string> {
  profile: P | null;
  sandbox: "danger-full-access" | "workspace-write" | null;
  approval: "never" | null;
}

export function codexPostureDecision<P>(
  profile: P | null,
  env: HostEnvVars,
  resolvedPosture?: ResolvedLaunchPosture,
): CodexPostureDecision<P> {
  if (resolvedPosture === "full_bypass") return { profile: null, sandbox: "danger-full-access", approval: "never" };
  if (yoloEnabled(env, resolvedPosture)) return { profile, sandbox: "danger-full-access", approval: "never" };
  return profile !== null ? { profile, sandbox: null, approval: null } : { profile: null, sandbox: "workspace-write", approval: null };
}

/** Pi RESOURCE TRUST (Pi's --approve/--no-approve govern resource trust, NOT a permission policy):
 *  YOLO forces `approve`; otherwise the configured posture (default `no-approve`). */
export function piTrust(
  configured: "approve" | "no-approve" | undefined,
  env: HostEnvVars,
  resolvedPosture?: ResolvedLaunchPosture,
): "approve" | "no-approve" {
  // Pi wording discipline: this is RESOURCE TRUST, not a permission policy — a resolved
  // full_bypass policy forces full resource trust exactly as global YOLO does.
  return yoloEnabled(env, resolvedPosture) ? "approve" : configured ?? "no-approve";
}

/** Agy launch permission posture (`accept_edits` matches Claude's acceptEdits and Codex's workspace-write floor). */
export type AgyPermissionPosture = "floor" | "accept_edits" | "auto" | "full_bypass";

/** Agy launch posture: explicit resolved posture overrides global YOLO in both directions;
 *  otherwise global YOLO selects `full_bypass`, and unset/team/kernel default to `accept_edits`
 *  (never silently widening to `full_bypass` or `auto`). */
export function agyPosture(
  env: HostEnvVars,
  resolvedPosture?: ResolvedLaunchPosture,
): AgyPermissionPosture {
  if (resolvedPosture) return resolvedPosture;
  return yoloEnabled(env, resolvedPosture) ? "full_bypass" : "accept_edits";
}

/**
 * OPR.0.5.3.1 — Claude classic-renderer launch env prefix.
 *
 * Claude Code's fullscreen renderer draws to the terminal ALTERNATE screen, which
 * emits no scrollback — so tmux capture-pane stores nothing and `rig transcript`
 * goes thin. Launching with CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 forces the
 * classic renderer and restores native scrollback (and same-pane handover
 * scroll-preservation). Applied on EVERY managed Claude launch path (fresh /
 * resume / fork / restore) so behaviour is uniform, never path-dependent —
 * mirroring the claudePostureFlag pattern.
 *
 * Default ON. Config override: set OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 (or
 * "false") to opt back into the fullscreen renderer (knowingly forgoing scrollback).
 *
 * Returns a command PREFIX ("VAR=1 ", trailing space) to prepend to the `claude`
 * launch command, or "" when disabled (then the command is byte-identical to pre-OPR.0.5.3.1).
 */
export function claudeClassicRendererEnvPrefix(env: HostEnvVars): string {
  const v = env["OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN"];
  return v === "0" || v === "false" ? "" : "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 ";
}
