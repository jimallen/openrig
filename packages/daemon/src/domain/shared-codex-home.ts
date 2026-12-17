import path from "node:path";

export class InvalidSharedCodexHomeError extends Error {}

/** Resolve the shared login home once from the host's configured selection and home directory. */
export function resolveSharedCodexHome(selection: string | undefined, homeDir: string): string {
  if (selection && !path.isAbsolute(selection)) {
    throw new InvalidSharedCodexHomeError(`CODEX_HOME must be an absolute path for managed seats: ${selection}`);
  }
  if (!selection && !path.isAbsolute(homeDir)) {
    throw new InvalidSharedCodexHomeError(`The home directory must be an absolute path for the shared Codex home: ${homeDir}`);
  }
  return selection !== null && selection !== undefined && selection.length > 0 ? selection : path.join(homeDir, ".codex");
}
