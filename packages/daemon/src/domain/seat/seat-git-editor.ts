// workspaces-0ik2: non-interactive Git editor defaults for managed agent seats.
// Bounded context: seat launch environment (beside seat-beads-actor.ts and seat-launch-environment.ts).
// PURE domain core: no I/O, no process.env reads, no framework imports.
//
// Choice: `true` for both GIT_EDITOR and GIT_SEQUENCE_EDITOR (over a fail-fast command).
// - `git rebase --continue` has no `--no-edit` flag (verified on git 2.55.0): with `true`, conflict
//   resolution completes cleanly preserving the pre-populated commit message instead of failing every
//   rebase continuation, while `git commit` / `git tag -a` without `-m` still abort fast
//   ("Aborting commit due to empty commit message.").
// - `GIT_SEQUENCE_EDITOR=true` keeps `git rebase -i --autosquash` working non-interactively and prevents
//   `git rebase -i` / `--edit-todo` from hanging an unattended seat.
// - `true` is a single POSIX token (builtin and `/usr/bin/true` or `/bin/true`), avoiding word-splitting
//   or shell-quoting hazards across tmux `-e`, hc `terminal.run.env`, POSIX `${VAR:-true}`, and `execvp`.
//
// Runtime scope: every non-interactive agent runtime (`claude-code`, `codex`, `pi`, `agy`, `stub`, or an
// unrecorded runtime on a managed agent node) gets these defaults when neither the user nor the seat
// already set them. Bare human `"terminal"` seats are interactive shells where a human can answer an
// editor, so they are NOT defaulted.

export const SEAT_GIT_EDITOR_KEYS = ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR"] as const;
export type SeatGitEditorKey = (typeof SEAT_GIT_EDITOR_KEYS)[number];

export const NON_INTERACTIVE_GIT_EDITOR = "true";

/** Whether a seat running `runtime` executes tool commands without an interactive TTY that can answer a Git editor.
 *  Only bare human `"terminal"` seats are interactive shells; every agent runtime (`claude-code`, `codex`, `pi`, `agy`, `stub`) needs non-interactive defaults. */
export function needsNonInteractiveGitEditor(runtime: string | null | undefined): boolean {
  return runtime !== "terminal";
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Compute `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` overlay entries for a seat's launch environment.
 *  - Bare `"terminal"` seats return `{}` (human interactive shells keep their normal Git editor behavior).
 *  - For every non-terminal runtime, each key resolves in precedence order:
 *    1. `runtimeEnv[runtime][key]` (explicit per-runtime config)
 *    2. `sessionEnv[key]` (explicit daemon session config)
 *    3. `inheritedEnv[key]` (user/daemon ambient env) -> returns `undefined` so the overlay omits the key
 *       and never overrides the inherited user value
 *    4. `NON_INTERACTIVE_GIT_EDITOR` (`"true"`) when none of the above supplies a non-empty value. */
export function seatGitEditorEnv(
  runtime: string | null | undefined,
  sources: {
    sessionEnv?: Readonly<Record<string, string | undefined>>;
    runtimeEnv?: Readonly<Record<string, Readonly<Record<string, string | undefined>>>>;
    inheritedEnv?: Readonly<Record<string, string | undefined>> | undefined;
  } = {},
): Partial<Record<SeatGitEditorKey, string | undefined>> {
  if (!needsNonInteractiveGitEditor(runtime)) return {};
  const perRuntime = runtime ? sources.runtimeEnv?.[runtime] : undefined;
  const result: Partial<Record<SeatGitEditorKey, string | undefined>> = {};
  for (const key of SEAT_GIT_EDITOR_KEYS) {
    const explicit = nonEmpty(perRuntime?.[key]) ?? nonEmpty(sources.sessionEnv?.[key]);
    if (explicit !== undefined) {
      result[key] = explicit;
      continue;
    }
    if (nonEmpty(sources.inheritedEnv?.[key]) !== undefined) {
      result[key] = undefined;
      continue;
    }
    result[key] = NON_INTERACTIVE_GIT_EDITOR;
  }
  return result;
}
