// workspaces-dnko: the `realpath` answer of the path ports (PathJudgeIo, CatalogTreeReads) and of the owned-temp and Codex
// workspace judges, on the one shared resolver (os-resolved-path.ts). node's fs.realpathSync collapses `..` before it follows
// links, so `link/..` judged as the folder holding `link` while the effect (a grant, a read, an exec, a delete) reached the folder
// above the link's target. This answers what the OS opens instead. It resolves nothing itself.
import { lstatSync } from "node:fs";
import { osResolvedPath, UnresolvablePathError } from "./os-resolved-path.js";

/**
 * The real path of an existing `path`, as the operating system walks it. Like fs.realpathSync it throws when the path does
 * not exist as given (ENOENT, a dangling link included) or cannot be reached, with node's own error and `code`.
 */
export function osRealPath(path: string): string {
  let located: string;
  try {
    located = osResolvedPath(path);
  } catch (error) {
    if (error instanceof UnresolvablePathError && error.cause instanceof Error) throw error.cause;
    throw error;
  }
  // The resolver also answers for a path whose tail does not exist yet; a real path is only that of an existing entry.
  lstatSync(path);
  return located;
}
