// workspaces-vf4pb.1: Canonical default-on Code Mode resolution policy (CoS / Jim modal ruling #44539).
// Pure domain policy — zero I/O, zero node:* imports.
//
// Precedence:
//   1. Unsupported runtime (terminal, stub, omp, unknown, null) -> false.
//   2. Explicit opt-out (`declared === false`, e.g. `code_mode: false` or `rig seat set-code-mode <seat> off`) -> false.
//   3. Native Claude Code (`claude-code`):
//      - `remoteControl === true` -> false (Claude Code turns Code Mode off under Remote Control; stays OFF by default).
//      - `rigName === "kernel"` -> false (kernel Claude seats refuse Code Mode).
//      - `declared === true` -> true (explicit declaration; ingress/set-code-mode/apply-spec enforce own claude_config_dir).
//      - undeclared (`undefined | null`) -> true iff the seat has its own non-empty `claudeConfigDir`
//        (never writes `.claude.json` outside a seat's own Claude home).
//   4. All other supported runtimes (`codex`, `pi`, `agy`) -> true by default unless explicitly opted out (`declared === false`).

import { supportsCodeMode } from "./code-mode.js";

export interface EffectiveCodeModeInput {
  readonly runtime: string | null | undefined;
  /** Explicit declaration (`nodes.code_mode` / member `code_mode`): `true` = on, `false` = explicit opt-out, `undefined | null` = undeclared (default-on). */
  readonly declared?: boolean | null | undefined;
  /** Claude Code Remote Control (`nodes.remote_control`). */
  readonly remoteControl?: boolean | null | undefined;
  /** Per-seat Claude config home (`nodes.claude_config_dir`). */
  readonly claudeConfigDir?: string | null | undefined;
  /** Rig name (kernel Claude seats never run Code Mode). */
  readonly rigName?: string | null | undefined;
}

export function resolveEffectiveCodeMode(input: EffectiveCodeModeInput): boolean {
  if (!supportsCodeMode(input.runtime)) return false;
  if (input.declared === false) return false;
  if (input.runtime === "claude-code") {
    if (input.remoteControl === true) return false;
    if (input.rigName === "kernel") return false;
    if (input.declared === true) return true;
    return typeof input.claudeConfigDir === "string" && input.claudeConfigDir.trim().length > 0;
  }
  return true;
}

/**
 * Canonical tri-state `nodes.code_mode` transition when syncing a seat from its rig spec
 * (`recordSpecLaunchConfig` and `rig seat apply-spec`):
 * - Explicit `code_mode: true` or `code_mode: false` in the spec writes `true` (1) or `false` (0).
 * - Omitting `code_mode` while declaring `remote_control: true` clears any stale `1` to `null`
 *   so `remote_control = 1` and `code_mode = 1` can never coexist.
 * - Omitting `code_mode` otherwise preserves an explicit operator opt-out (`0` / `false`),
 *   while withdrawing a prior spec `true` (`1`) back to undeclared (`null` / default-on).
 */
export function resolveSpecCodeModeDeclaration(input: {
  readonly memberCodeMode?: boolean | undefined;
  readonly memberRemoteControl?: boolean | undefined;
  readonly existingCodeMode: boolean | null;
}): boolean | null {
  if (input.memberCodeMode !== undefined) return input.memberCodeMode;
  if (input.memberRemoteControl === true) return null;
  return input.existingCodeMode === false ? false : null;
}
