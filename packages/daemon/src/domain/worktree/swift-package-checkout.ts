// workspaces-z95ks: where SwiftPM keeps the repositories of a package's dependencies. Bounded context: seat worktree placement, beside the
// removal rule. Each of them keeps the tree, checkout and mirror alike, whatever it holds: a commit made in one looks like any other there, and
// nothing in the tree proves that it exists elsewhere (workspaces-8t5oa). A checkout does tell which build products come from its sources. PURE.

/** SwiftPM's checkout of one dependency. Every path is relative to the worktree. */
export interface SwiftPackageCheckout {
  readonly dir: string;
  /** The .build folder of the package that depends on it. */
  readonly buildDir: string;
}

const REPO_ENTRY = "/.git";
const CHECKOUT_DIR = /^((?:[^]+\/)?\.build)\/(?:index-build\/)?checkouts\/[^/]+$/;
const MIRROR_DIR = /^(?:[^]+\/)?\.build\/(?:index-build\/)?repositories\/[^/]+$/;
const LINKED_PLACE = /^(?:[^]+\/)?\.build\/(?:index-build|(?:index-build\/)?(?:checkouts|repositories)(?:\/[^/]+)?)$/;

/** The checkout a nested repository's .git entry belongs to, or null when it does not lie where SwiftPM keeps one. */
export function swiftPackageCheckout(repoEntry: string): SwiftPackageCheckout | null {
  if (!repoEntry.endsWith(REPO_ENTRY)) return null;
  const dir = repoEntry.slice(0, -REPO_ENTRY.length);
  const buildDir = CHECKOUT_DIR.exec(dir)?.[1];
  return buildDir === undefined ? null : { dir, buildDir };
}

/** Whether the build that made this checkout can have made a file: only its own package's .build folder holds products of its sources. */
export function buildsInto(checkout: SwiftPackageCheckout, file: string): boolean {
  return file.startsWith(checkout.buildDir + "/");
}

/** Whether a folder is one of the bare mirrors those checkouts borrow their objects from. It has no .git entry, so a search for those misses it. */
export function isSwiftPackageMirror(dir: string): boolean {
  return MIRROR_DIR.test(dir);
}

/**
 * Whether SwiftPM reaches its repositories through this path, so that a link here keeps the tree wherever it points. SwiftPM makes no link there; one
 * may stand for a repository inside the tree, which a search that follows no links does not see at this place.
 */
export function leadsToSwiftPackageRepository(link: string): boolean {
  return LINKED_PLACE.test(link);
}
