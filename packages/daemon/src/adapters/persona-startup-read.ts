import { readGuardedStartupFileBytes } from "./node-guarded-file-reader.js";

/** Read role bytes once, then decode those very bytes for delivery. Missing byte support leaves provenance unknown. */
export function readPersonaStartupFile(file: { path: string; absolutePath: string; guardedRead?: boolean; orientation?: string }, fs: {
  readFile(path: string): string;
  readFileBytes?(path: string): Uint8Array;
}): { content: string; raw?: Uint8Array } {
  if (file.guardedRead) return readGuardedStartupFileBytes(file);
  if (file.orientation === "role" && fs.readFileBytes) {
    try {
      const raw = fs.readFileBytes(file.absolutePath);
      return { content: Buffer.from(raw).toString("utf8"), raw };
    } catch { /* Provenance failure must not stop delivery. */ }
  }
  return { content: fs.readFile(file.absolutePath) };
}
