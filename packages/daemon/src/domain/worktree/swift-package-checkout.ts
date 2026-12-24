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

/** A checkout whose files are proved to be those of the pinned revision. */
export interface PinnedCheckout extends SwiftPackageCheckout {
  readonly revision: string;
  /** Whether its repository is proved to hold nothing else either, so that removing it loses nothing. */
  readonly rebuildable: boolean;
}

const REPO_ENTRY = "/.git";
const MIRROR_DIR = /^(?:[^]+\/)?\.build\/(?:index-build\/)?repositories\/[^/]+$/;
const CHECKOUT_DIR = /^((?:([^]+)\/)?\.build)\/(?:index-build\/)?checkouts\/([^/]+)$/;

/** The checkout a nested repository's .git entry belongs to, or null when it does not lie where SwiftPM keeps one. */
export function swiftPackageCheckout(repoEntry: string): SwiftPackageCheckout | null {
  if (!repoEntry.endsWith(REPO_ENTRY)) return null;
  const dir = repoEntry.slice(0, -REPO_ENTRY.length);
  const [, buildDir, packageDir, dependency] = CHECKOUT_DIR.exec(dir) ?? [];
  if (buildDir === undefined || dependency === undefined) return null;
  return { dir, dependency, buildDir, resolvedFile: packageDir === undefined ? "Package.resolved" : packageDir + "/Package.resolved" };
}

/**
 * Whether a folder is one of SwiftPM's bare mirrors, which its checkouts borrow their objects from. A mirror always keeps the tree: a commit somebody
 * pushed into it looks like any other there, and nothing on this machine proves that another copy will last (workspaces-8t5oa).
 */
export function isSwiftPackageMirror(dir: string): boolean {
  return MIRROR_DIR.test(dir);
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

/** What a checkout's files are, as its own repository reports them. */
export interface CheckoutFiles {
  readonly head: string;
  /** Whether its status lists any changed or untracked path. */
  readonly changed: boolean;
  readonly ignoredFiles: readonly string[];
  /** The tag of every index entry; any but "H" hides edits from the status. */
  readonly indexTags: readonly string[];
}

/** Whether a checkout's files are those of the pinned revision and nothing a person could miss. */
export function holdsOnlyRevision(files: CheckoutFiles, revision: string): boolean {
  return files.head === revision && !files.changed && files.indexTags.every((tag) => tag === "H") && !files.ignoredFiles.some((file) => looksSecret(file));
}

/**
 * Whether a repository stores nothing but what a revision reaches, whichever ref, stash or reflog holds it, or none. The pin names that revision
 * at the dependency's own address, so all of it can be fetched again; one object more may be work done here.
 */
export function storesOnly(objects: readonly string[], reachedByRevision: ReadonlySet<string>): boolean {
  return objects.every((object) => reachedByRevision.has(object));
}
