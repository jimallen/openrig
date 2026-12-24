// workspaces-z95ks: proves on disk which nested repositories are SwiftPM's checkouts at their pinned revision and nothing more
// (domain/worktree/swift-package-checkout.ts). Every doubt leaves the repository out, and the removal rule then keeps the tree.
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { holdsOnlyRevision, pinnedRevision, swiftPackageCheckout, type CheckoutContents, type PinnedCheckout } from "../domain/worktree/swift-package-checkout.js";
import type { DerivationWork } from "./node-derivation-work.js";

/**
 * Arguments that make a call read this checkout and no other: without the two paths a damaged one would fall back to the repository around
 * it, and its own settings could name another folder. The setting keeps it from starting a file monitor of its own.
 */
export function inCheckout(checkout: string, args: readonly string[]): string[] {
  return ["-c", "core.fsmonitor=false", "--git-dir=" + path.join(checkout, ".git"), "--work-tree=" + checkout, ...args];
}

/** What the count of a repository's own objects says, loose and packed, when it has none; borrowed ones are not in it. */
const NO_OBJECTS = ["count: 0", "in-pack: 0"];

const listed = (output: string): string[] => output.split("\0").filter(Boolean);

/** What the checkout holds, or null when any part of it could not be read. */
async function contentsOf(checkout: string, work: DerivationWork): Promise<CheckoutContents | null> {
  // A .git file points at a repository somewhere else; SwiftPM never makes one.
  const isRepository = await fs.lstat(path.join(checkout, ".git")).then((stat) => stat.isDirectory(), () => false);
  if (!isRepository) return null;
  const read = async (...args: string[]): Promise<string | null> => {
    const result = await work.git(inCheckout(checkout, args), checkout);
    // Any stderr means it did not see everything, even at exit 0.
    return result.code === 0 && result.stderr.trim() === "" ? result.stdout : null;
  };
  const head = await read("rev-parse", "--verify", "HEAD^{commit}");
  const status = await read("status", "--porcelain=v1", "--untracked-files=all", "-z");
  const ignored = await read("ls-files", "--others", "--ignored", "--exclude-standard", "-z");
  const index = await read("ls-files", "-v", "-z");
  const objects = await read("count-objects", "-v");
  if (head === null || status === null || ignored === null || index === null || objects === null) return null;
  return { head: head.trim(), changed: status !== "", ignoredFiles: listed(ignored), indexTags: listed(index).map((entry) => entry.slice(0, 1)), ownObjects: !NO_OBJECTS.every((line) => objects.split("\n").includes(line)) };
}

/** Which of the nested repositories (their .git entries, relative to the tree) are such checkouts. Throws, with the reason, when the time runs out. */
export async function pinnedCheckouts(worktree: string, repoEntries: readonly string[], work: DerivationWork): Promise<PinnedCheckout[]> {
  const candidates = repoEntries.map((entry) => swiftPackageCheckout(entry)).filter((checkout) => checkout !== null);
  if (candidates.length === 0) return [];
  work.begin("dependency checkouts");
  const pinned: PinnedCheckout[] = [];
  for (const checkout of candidates) {
    const resolved = await work.read(path.join(worktree, checkout.resolvedFile));
    const revision = resolved === null ? null : pinnedRevision(resolved.toString("utf8"), checkout.dependency);
    if (revision === null) continue;
    const contents = await contentsOf(path.join(worktree, checkout.dir), work);
    if (contents !== null && holdsOnlyRevision(contents, revision)) pinned.push({ ...checkout, revision });
  }
  return pinned;
}
