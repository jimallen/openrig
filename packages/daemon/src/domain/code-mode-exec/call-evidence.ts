// workspaces-vf4pb.2, review-282b F2: whether "no real Code Mode call found" for a seat is a measured zero or an unknown.
// Pure domain rule, no I/O: callers supply the seat's runtime and what was read.
import { usesNativeCodexCodeMode, usesOpenRigCodeExec } from "./invocations.js";
import { rolloutCoversWindow, type NativeCodexExecRead } from "./native-codex-exec.js";

/** `complete`: every place this seat's real Code Mode calls are recorded was read for the window; `unknown`: some was not. */
export type CodeModeCallEvidence = "complete" | "unknown";

/**
 * A seat's zero real calls is a measured zero only when every source of its calls was read: the openrig_code_exec store for
 * `pi`/`agy`; the store and a rollout read that covers the window for `codex`. A seat with no runtime on record, a runtime
 * whose Code Mode calls are not recorded here (e.g. `claude-code`), a missing store, a missing reader, an unreadable target list
 * or no coverage row for the seat is `unknown`: absence of evidence is never a complete zero.
 */
export function codeModeCallEvidence(input: {
  readonly ownerSession: string | null;
  readonly runtime: string | null;
  readonly storeAvailable: boolean;
  readonly nativeRead: NativeCodexExecRead | null;
  readonly sinceIso: string | null;
}): CodeModeCallEvidence {
  if (input.ownerSession === null || !input.storeAvailable) return "unknown";
  if (usesOpenRigCodeExec(input.runtime)) return "complete";
  if (!usesNativeCodexCodeMode(input.runtime)) return "unknown";
  const read = input.nativeRead;
  if (read?.enumeration !== "complete") return "unknown";
  const row = read.coverage.find((entry) => entry.ownerSession === input.ownerSession);
  return row !== undefined && rolloutCoversWindow(row, input.sinceIso) ? "complete" : "unknown";
}
