import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The TUI may be launched by rig or directly from the published package or a workspace build. */
export function resolveCliEntry(explicit: string | undefined, tuiEntry: URL, exists: (path: string) => boolean): string | undefined {
  if (explicit) return explicit;
  const dir = dirname(fileURLToPath(tuiEntry));
  const candidates = [resolve(dir, "../../dist/bin-wrapper.js"), resolve(dir, "../../cli/dist/bin-wrapper.js")];
  return candidates.find(exists);
}
