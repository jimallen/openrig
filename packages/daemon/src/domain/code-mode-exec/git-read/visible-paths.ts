// workspaces-q0ygw.9a, C2: a secret path is invisible to the git reader - no name and no content, as Code Mode's own workspace walk
// hides it. Change sets and index listings pass through `withoutSecretPaths` once, before any rendering, so every output form
// (names, status letters, stat, numstat, patch) omits the same entries. A path asked for by name (`<rev>:<secret>`) is refused
// before it is looked up, so the answer never depends on whether it exists.
import { isSecretPath } from "../policy.js";
import { GitReadError } from "./git-objects.js";

/** The entries whose path is not a secret path, in their original order. */
export function withoutSecretPaths<T extends { readonly path: string }>(entries: readonly T[]): T[] {
  return entries.filter((entry) => !isSecretPath(entry.path));
}

/** Refuse a path named explicitly when it is a secret path, whether or not it exists. */
export function refuseSecretPath(path: string): void {
  if (isSecretPath(path)) throw new GitReadError("git_repo_denied", `secret_path_denied: ${path} matches the secret-file denylist`);
}

/** The path of an entry `name` inside a tree at `treePath` ("" for the root tree). */
export function childPath(treePath: string, name: string): string {
  return treePath === "" ? name : `${treePath}/${name}`;
}
