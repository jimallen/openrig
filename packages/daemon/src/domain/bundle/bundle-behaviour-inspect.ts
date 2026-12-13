import path from "node:path";
import type { BundleFileReader } from "./bundle-ports.js";
import { describeBundleBehaviour, type BundleBehaviour, type DescribeBundleInput } from "./bundle-behaviour.js";

/** Called only for the private directory produced by the existing archive inspection. */
export function inspectBundleBehaviour(
  reader: BundleFileReader,
  archiveRoot: string,
  input: Omit<DescribeBundleInput, "files" | "omittedFiles">,
): BundleBehaviour {
  const files: Map<string, string> = new Map();
  const omittedFiles: string[] = [];
  // Description is diagnostic, so oversized/binary files are unknown, not a new install refusal.
  let remainingBytes = 8 * 1024 * 1024;
  const walk = (directory: string, prefix: string) => {
    for (const entry of [...reader.listDirectory(directory)].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.kind === "directory") { walk(absolute, relative); continue; }
      if (entry.kind !== "file") { omittedFiles.push(relative); continue; }
      const read = reader.readFileWithoutFollowing(absolute, Math.min(1024 * 1024, remainingBytes));
      if (read.kind === "refused") { omittedFiles.push(relative); continue; }
      const bytes = read.bytes;
      if (bytes.includes(0)) { omittedFiles.push(relative); continue; }
      try {
        const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        remainingBytes -= bytes.byteLength;
        files.set(relative, content);
      } catch { omittedFiles.push(relative); }
    }
  };
  try { walk(archiveRoot, ""); }
  catch { omittedFiles.push("<unread archive members>"); }
  return describeBundleBehaviour({ ...input, files, omittedFiles });
}
