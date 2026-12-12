// workspaces-ca02.5: the bundle's file answers, mapped once from node:fs failures. The domain (vendored-file-guard.ts,
// pod-bundle-assembler.ts) decides on missing / inaccessible / unresolvable and never reads an errno.
import type { VendoredFileUnavailableReason, VendoredRealPath } from "../domain/vendored-file-guard.js";
import type { VendoredFileMode } from "../domain/pod-bundle-assembler.js";
import { errnoCode } from "./node-errno.js";

/** ENOENT is missing; EACCES and EPERM are inaccessible; any other errno, an Error with no code, or a non-Error is unresolvable. */
export function vendoredUnavailableReasonOf(err: unknown): VendoredFileUnavailableReason {
  const code = errnoCode(err);
  if (code === "ENOENT") return "missing";
  if (code === "EACCES" || code === "EPERM") return "inaccessible";
  return "unresolvable";
}

/** Where a path really leads, or why it does not; `detail` is the platform's errno name (or "unreadable"), for the message only. */
export function vendoredRealPathOf(attempt: () => string): VendoredRealPath {
  try {
    return { kind: "real", path: attempt() };
  } catch (err) {
    return { kind: "unavailable", reason: vendoredUnavailableReasonOf(err), detail: errnoCode(err) ?? "unreadable" };
  }
}

/** A file's permission bits, or missing / inaccessible with the platform's message. Any other failure is rethrown as it came. */
export function vendoredFileModeOf(attempt: () => number): VendoredFileMode {
  try {
    return { kind: "mode", mode: attempt() };
  } catch (err) {
    const reason = vendoredUnavailableReasonOf(err);
    if (reason === "unresolvable" || !(err instanceof Error)) throw err;
    return { kind: "unavailable", reason, message: err.message };
  }
}
