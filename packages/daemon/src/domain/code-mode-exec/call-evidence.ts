// workspaces-vf4pb.2, review-282b F2: whether "no real Code Mode call found" for a seat is a measured zero or an unknown.
// Pure domain rule, no I/O: callers supply the seat's runtime and what was read.
import { usesNativeClaudeCodeMode, usesNativeCodexCodeMode, usesOpenRigCodeExec } from "./invocations.js";
import { claudeTranscriptCoversWindow, type NativeClaudeReplRead } from "./native-claude-repl.js";
import type { NativeCodexExecRead } from "./native-codex-exec.js";

/** `complete`: every place this seat's real Code Mode calls are recorded was read for the window; `unknown`: some was not. */
export type CodeModeCallEvidence = "complete" | "unknown";

/**
 * A seat's zero real calls is a measured zero only when every source of its calls was read: the openrig_code_exec store for
 * `pi`/`agy`; the store and a rollout (`codex`) or transcript (`claude-code`) read that covers the window. A seat with no runtime on
 * record, a runtime whose Code Mode calls are not recorded here, a missing store, a missing reader, an unreadable target list or no
 * coverage row for the seat is `unknown`: absence of evidence is never a complete zero.
 */
export function codeModeCallEvidence(input: {
  readonly ownerSession: string | null;
  readonly runtime: string | null;
  readonly storeAvailable: boolean;
  readonly nativeRead: NativeCodexExecRead | null;
  readonly claudeRead?: NativeClaudeReplRead | null | undefined;
  readonly sinceIso: string | null;
}): CodeModeCallEvidence {
  if (input.ownerSession === null || !input.storeAvailable) return "unknown";
  if (usesOpenRigCodeExec(input.runtime)) return "complete";
  const read = usesNativeCodexCodeMode(input.runtime) ? input.nativeRead : usesNativeClaudeCodeMode(input.runtime) ? input.claudeRead : null;
  if (read?.enumeration !== "complete") return "unknown";
  const row = read.coverage.find((entry) => entry.ownerSession === input.ownerSession);
  return row !== undefined && claudeTranscriptCoversWindow(row, input.sinceIso) ? "complete" : "unknown";
}
