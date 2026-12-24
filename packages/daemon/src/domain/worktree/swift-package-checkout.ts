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
const CHECKOUT_DIR = /^((?:([^]+)\/)?\.build)\/(?:index-build\/)?checkouts\/([^/]+)$/;

/** The checkout a nested repository's .git entry belongs to, or null when it does not lie where SwiftPM keeps one. */
export function swiftPackageCheckout(repoEntry: string): SwiftPackageCheckout | null {
  if (!repoEntry.endsWith(REPO_ENTRY)) return null;
  const dir = repoEntry.slice(0, -REPO_ENTRY.length);
  const [, buildDir, packageDir, dependency] = CHECKOUT_DIR.exec(dir) ?? [];
  if (buildDir === undefined || dependency === undefined) return null;
  return { dir, dependency, buildDir, resolvedFile: packageDir === undefined ? "Package.resolved" : packageDir + "/Package.resolved" };
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? new Map<string, unknown>(Object.entries(value)).get(name) : undefined;
}

/** The pins of a Package.resolved, and the field that holds each one's address: format 1 differs from 2 and 3. */
function pinsOf(resolved: unknown): { readonly pins: unknown; readonly address: string } {
  const version = field(resolved, "version");
  if (version === 1) return { pins: field(field(resolved, "object"), "pins"), address: "repositoryURL" };
  return { pins: version === 2 || version === 3 ? field(resolved, "pins") : null, address: "location" };
}

/** SwiftPM names a checkout after the last part of the dependency's address. */
function checkoutName(address: string): string {
  const trimmed = address.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1).replace(/\.git$/, "");
}

/** The one full revision a Package.resolved pins for a dependency, or null. */
export function pinnedRevision(resolvedText: string, dependency: string): string | null {
  let resolved: unknown;
  try {
    resolved = JSON.parse(resolvedText);
  } catch {
    return null;
  }
  const { pins, address } = pinsOf(resolved);
  if (!Array.isArray(pins)) return null;
  const revisions: Set<unknown> = new Set();
  for (const pin of pins) {
    const from = field(pin, address);
    if (typeof from === "string" && checkoutName(from) === dependency) revisions.add(field(field(pin, "state"), "revision"));
  }
  const [revision] = revisions;
  return revisions.size === 1 && typeof revision === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) ? revision : null;
}

/** What a checkout holds, as its own repository reports it. */
export interface CheckoutContents {
  readonly head: string;
  /** Whether its status lists any changed or untracked path. */
  readonly changed: boolean;
  readonly ignoredFiles: readonly string[];
  /** The tag of every index entry; any but "H" hides edits from the status. */
  readonly indexTags: readonly string[];
  /** Whether a branch or the stash holds a commit that came neither from the remote nor with the pinned revision. */
  readonly ownCommits: boolean;
}

/** Whether a checkout holds the pinned revision and nothing a person could miss. */
export function holdsOnlyRevision(contents: CheckoutContents, revision: string): boolean {
  return contents.head === revision && !contents.changed && !contents.ownCommits
    && contents.indexTags.every((tag) => tag === "H") && !contents.ignoredFiles.some((file) => looksSecret(file));
}
