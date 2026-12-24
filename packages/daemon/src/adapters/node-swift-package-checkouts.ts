// workspaces-z95ks: proves on disk which nested repositories are SwiftPM's checkouts at their pinned revision, and which of those hold nothing
// more (domain/worktree/swift-package-checkout.ts). Every doubt leaves the repository out, and the removal rule then keeps the tree.
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { holdsOnlyRevision, pinnedRevision, storesOnly, swiftPackageCheckout, type CheckoutFiles, type PinnedCheckout } from "../domain/worktree/swift-package-checkout.js";
import type { DerivationWork } from "./node-derivation-work.js";

/**
 * Arguments that make a call read this checkout and no other: without the two paths a damaged one would fall back to the repository around
 * it, and its own settings could name another folder. The setting keeps it from starting a file monitor of its own.
 */
export function inCheckout(checkout: string, args: readonly string[]): string[] {
  return ["-c", "core.fsmonitor=false", "--git-dir=" + path.join(checkout, ".git"), "--work-tree=" + checkout, ...args];
}

const OBJECT_NAMES = "--batch-check=%(objectname)";
/** Files of a repository that lend it objects of another, or give a commit other parents than its own. */
const BORROWS_OR_GRAFTS = ["objects/info/alternates", "info/grafts"];

const listed = (output: string, end = "\0"): string[] => output.split(end).filter(Boolean);

/** Whether nothing has this path; any doubt says no. */
async function isAbsent(file: string): Promise<boolean> {
  return fs.lstat(file).then(() => false, (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT");
}

/** One call's output, or null when it failed or did not see everything (any stderr, even at exit 0). */
async function read(checkout: string, work: DerivationWork, ...args: string[]): Promise<string | null> {
  const result = await work.git(inCheckout(checkout, args), checkout);
  return result.code === 0 && result.stderr.trim() === "" ? result.stdout : null;
}

/** What the checkout's files are, or null when any part of that could not be read. */
async function filesOf(checkout: string, work: DerivationWork): Promise<CheckoutFiles | null> {
  // A .git file points at a repository somewhere else; SwiftPM never makes one.
  const isRepository = await fs.lstat(path.join(checkout, ".git")).then((stat) => stat.isDirectory(), () => false);
  if (!isRepository) return null;
  const head = await read(checkout, work, "rev-parse", "--verify", "HEAD^{commit}");
  const status = await read(checkout, work, "status", "--porcelain=v1", "--untracked-files=all", "-z");
  const ignored = await read(checkout, work, "ls-files", "--others", "--ignored", "--exclude-standard", "-z");
  const index = await read(checkout, work, "ls-files", "-v", "-z");
  if (head === null || status === null || ignored === null || index === null) return null;
  return { head: head.trim(), changed: status !== "", ignoredFiles: listed(ignored), indexTags: listed(index).map((entry) => entry.slice(0, 1)) };
}

/** Whether the checkout's repository stores all its objects itself, and only those the revision reaches. */
async function isRebuildable(checkout: string, revision: string, work: DerivationWork): Promise<boolean> {
  for (const file of BORROWS_OR_GRAFTS) if (!(await isAbsent(path.join(checkout, ".git", file)))) return false;
  const objects = await read(checkout, work, "cat-file", "--batch-all-objects", OBJECT_NAMES);
  const reached = await read(checkout, work, "rev-list", "--objects", "--no-object-names", revision);
  return objects !== null && reached !== null && storesOnly(listed(objects, "\n"), new Set(listed(reached, "\n")));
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
    const dir = path.join(worktree, checkout.dir);
    const files = await filesOf(dir, work);
    if (files !== null && holdsOnlyRevision(files, revision)) pinned.push({ ...checkout, revision, rebuildable: await isRebuildable(dir, revision, work) });
  }
  return pinned;
}
