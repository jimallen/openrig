import { readGuardedStartupFileBytes } from "./node-guarded-file-reader.js";

/** Deliver exactly the guarded role bytes; a failed evidence-only guard keeps delivery but reports no evidence. */
export function readPersonaStartupFile(file: { path: string; absolutePath: string; guardedRead?: boolean; orientation?: string }, fs: {
  readFile(path: string): string;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
}): { content: string; raw?: Uint8Array; realPath?: string } {
  if (file.guardedRead) return readGuardedStartupFileBytes(file);
  if (file.orientation === "role" && fs.readPersonaRole) {
    try { return fs.readPersonaRole(file.absolutePath); }
    catch { /* An evidence-only guard does not change delivery of previously unguarded files. */ }
  }
  return { content: fs.readFile(file.absolutePath) };
}
