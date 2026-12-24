// workspaces-z95ks: when a repository under a Swift package's build folder is only SwiftPM's checkout of a dependency, which the next build
// fetches again. Bounded context: seat worktree placement, beside the removal rule that asks it. The place alone never decides: the checkout
// must be at the revision its package's Package.resolved pins, and hold nothing else. PURE: an adapter reads the files and the repository.
import { looksSecret } from "./worktree-removal.js";

/** Where SwiftPM keeps one dependency of a package. Every path is relative to the worktree. */
export interface SwiftPackageCheckout {
  /** The checkout's own folder; its last segment is the dependency's name. */
  readonly dir: string;
  readonly dependency: string;
  /** The package's .build folder. */
  readonly buildDir: string;
  /** The package's file of pinned revisions. */
  readonly resolvedFile: string;
}

/** Whether the build that made this checkout can have made a file: only its own package's .build folder holds products of its sources. */
export function buildsInto(checkout: SwiftPackageCheckout, file: string): boolean {
  return file.startsWith(checkout.buildDir + "/");
}

/** A checkout proved to hold only the pinned revision. */
export interface PinnedCheckout extends SwiftPackageCheckout {
  readonly revision: string;
}

const REPO_ENTRY = "/.git";
const MIRROR_DIR = /^(?:[^]+\/)?\.build\/(?:index-build\/)?repositories\/([^/]+)$/;
const CHECKOUT_DIR = /^((?:([^]+)\/)?\.build)\/(?:index-build\/)?checkouts\/([^/]+)$/;

/** The checkout a nested repository's .git entry belongs to, or null when it does not lie where SwiftPM keeps one. */
export function swiftPackageCheckout(repoEntry: string): SwiftPackageCheckout | null {
  if (!repoEntry.endsWith(REPO_ENTRY)) return null;
  const dir = repoEntry.slice(0, -REPO_ENTRY.length);
  const [, buildDir, packageDir, dependency] = CHECKOUT_DIR.exec(dir) ?? [];
  if (buildDir === undefined || dependency === undefined) return null;
  return { dir, dependency, buildDir, resolvedFile: packageDir === undefined ? "Package.resolved" : packageDir + "/Package.resolved" };
}

/** The name of the repository SwiftPM's checkouts of one dependency borrow their objects from, or null when the folder is not where SwiftPM keeps one. */
export function swiftPackageMirror(dir: string): string | null {
  return MIRROR_DIR.exec(dir)?.[1] ?? null;
}

/**
 * Whether removing a mirror loses nothing: SwiftPM made it as a copy of the same repository in the user's shared cache, outside the tree, so each of
 * its objects must be there. A commit somebody pushed into the mirror looks like any other in it; only its absence from the cache shows it.
 */
export function isCopiedInCache(mirrorObjects: readonly string[], cachedObjects: ReadonlySet<string>): boolean {
  return mirrorObjects.every((object) => cachedObjects.has(object));
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? new Map<string, unknown>(Object.entries(value)).get(name) : undefined;
}

/** One entry of a Package.resolved, whatever its format. */
interface Pin {
  /** The name SwiftPM gives the checkout, or null when the entry has no address. */
  readonly checkout: string | null;
  /** The package's identity; undefined in format 1, which has none. */
  readonly identity: unknown;
  readonly revision: unknown;
}

/** The pins of a Package.resolved, or none when its format is not known. */
function pinsOf(resolved: unknown): Pin[] {
  const version = field(resolved, "version");
  const revisionOf = (pin: unknown): unknown => field(field(pin, "state"), "revision");
  const listed = version === 1 ? field(field(resolved, "object"), "pins") : field(resolved, "pins");
  if (!Array.isArray(listed)) return [];
  if (version === 1) return listed.map((pin: unknown) => ({ checkout: checkoutName(field(pin, "repositoryURL")), identity: undefined, revision: revisionOf(pin) }));
  if (version !== 2 && version !== 3) return [];
  // An entry without an identity is not one SwiftPM wrote.
  return listed.map((pin: unknown) => ({ checkout: checkoutName(field(pin, "location")), identity: field(pin, "identity") ?? null, revision: revisionOf(pin) }));
}

/** SwiftPM names a checkout after the last part of the dependency's address. */
function checkoutName(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const trimmed = address.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1).replace(/\.git$/, "");
}

/**
 * The full revision a Package.resolved pins for a dependency, or null. Exactly one pin must claim it, by name or by
 * identity, compared without case because two such names are one folder on macOS. With two, nothing says which package the folder holds, even
 * when their revisions agree.
 */
export function pinnedRevision(resolvedText: string, dependency: string): string | null {
  let resolved: unknown;
  try {
    resolved = JSON.parse(resolvedText);
  } catch {
    return null;
  }
  const identity = dependency.toLowerCase();
  const claims = pinsOf(resolved).filter((pin) => pin.checkout?.toLowerCase() === identity || pin.identity === identity);
  const [pin] = claims;
  if (pin === undefined || claims.length > 1 || pin.checkout !== dependency) return null;
  // SwiftPM's identity of a package is the last part of its address in lower case.
  if (pin.identity !== undefined && pin.identity !== identity) return null;
  const { revision } = pin;
  return typeof revision === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) ? revision : null;
}

/** What a checkout holds, as its own repository reports it. */
export interface CheckoutContents {
  readonly head: string;
  /** Whether its status lists any changed or untracked path. */
  readonly changed: boolean;
  readonly ignoredFiles: readonly string[];
  /** The tag of every index entry; any but "H" hides edits from the status. */
  readonly indexTags: readonly string[];
  /**
   * Whether the repository stores any object itself. SwiftPM's checkout borrows every object from the mirror beside it, so one of its own was
   * made here: a commit, tag, stash or staged file, whichever ref still holds it, or none.
   */
  readonly ownObjects: boolean;
  /** The object folders it borrows from. */
  readonly borrowsFrom: readonly string[];
}

/** Whether a checkout holds the pinned revision and nothing a person could miss. Every folder it borrows from must be that of a mirror already proved copied. */
export function holdsOnlyRevision(contents: CheckoutContents, revision: string, copiedObjectFolders: ReadonlySet<string>): boolean {
  return contents.head === revision && !contents.changed && !contents.ownObjects && contents.borrowsFrom.every((folder) => copiedObjectFolders.has(folder))
    && contents.indexTags.every((tag) => tag === "H") && !contents.ignoredFiles.some((file) => looksSecret(file));
}
