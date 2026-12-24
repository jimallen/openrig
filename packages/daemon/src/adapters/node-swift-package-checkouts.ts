// workspaces-z95ks: proves on disk which nested repositories are SwiftPM's checkouts at their pinned revision and nothing more, and which are
// the mirrors of its shared cache that those borrow from
// (domain/worktree/swift-package-checkout.ts). Every doubt leaves the repository out, and the removal rule then keeps the tree.
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { holdsOnlyRevision, isCopiedInCache, pinnedRevision, swiftPackageCheckout, swiftPackageMirror, type CheckoutContents, type PinnedCheckout } from "../domain/worktree/swift-package-checkout.js";
import { pathPlacement } from "../domain/worktree/worktree-removal.js";
import type { DerivationWork } from "./node-derivation-work.js";

/**
 * Arguments that make a call read this checkout and no other: without the two paths a damaged one would fall back to the repository around
 * it, and its own settings could name another folder. The setting keeps it from starting a file monitor of its own.
 */
export function inCheckout(checkout: string, args: readonly string[]): string[] {
  return ["-c", "core.fsmonitor=false", "--git-dir=" + path.join(checkout, ".git"), "--work-tree=" + checkout, ...args];
}

/** What the count of a repository's own objects says, loose and packed, when it has none; borrowed ones are not in it. */
const OBJECT_NAMES = "--batch-check=%(objectname)";
const NO_OBJECTS = ["count: 0", "in-pack: 0"];

const LENDER = "alternate: ";

/** A path with its links resolved, or as given when it cannot be: nothing proved has that path. */
const realPath = (file: string): Promise<string> => fs.realpath(file).catch(() => file);

/** Where SwiftPM keeps its shared cache of repositories for this user. Another place, set by --cache-path, is not found, and its trees are kept. */
function defaultSwiftPackageCache(): string {
  const caches = process.platform === "darwin" ? path.join(os.homedir(), "Library/Caches") : process.env["XDG_CACHE_HOME"] ?? path.join(os.homedir(), ".cache");
  return path.join(caches, "org.swift.swiftpm/repositories");
}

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
  const objects = (await read("count-objects", "-v"))?.split("\n");
  if (head === null || status === null || ignored === null || index === null || objects === undefined) return null;
  return { head: head.trim(), changed: status !== "", ignoredFiles: listed(ignored), indexTags: listed(index).map((entry) => entry.slice(0, 1)), ownObjects: !NO_OBJECTS.every((line) => objects.includes(line)),
    borrowsFrom: await Promise.all(objects.filter((line) => line.startsWith(LENDER)).map((line) => realPath(line.slice(LENDER.length)))) };
}

/** Every object a bare repository can read, whatever refers to it, or null when that cannot be listed. */
async function objectsOf(repository: string, work: DerivationWork): Promise<string[] | null> {
  const result = await work.git(["--git-dir=" + repository, "cat-file", "--batch-all-objects", OBJECT_NAMES], repository);
  return result.code === 0 && result.stderr.trim() === "" ? result.stdout.split("\n").filter(Boolean) : null;
}

/** The cached repository of that name, or null unless it lies outside the tree and stores all its objects itself. */
async function cachedRepository(worktree: string, cache: string, name: string): Promise<string | null> {
  const repository = await fs.realpath(path.join(cache, name)).catch(() => null);
  if (repository === null || pathPlacement(await realPath(worktree), repository) !== "outside") return null;
  const storesAll = await fs.lstat(path.join(repository, "objects/info/alternates")).then(() => false, (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT");
  return storesAll ? repository : null;
}

/** Which of the nested repositories (relative to the tree) are SwiftPM's mirrors with every object in its shared cache too. */
export async function copiedMirrors(worktree: string, repoEntries: readonly string[], work: DerivationWork, cache: string = defaultSwiftPackageCache()): Promise<string[]> {
  const copied: string[] = [];
  for (const dir of repoEntries) {
    const name = swiftPackageMirror(dir);
    if (name === null) continue;
    work.begin("dependency mirrors");
    const cached = await cachedRepository(worktree, cache, name);
    const known = cached === null ? null : await objectsOf(cached, work);
    const held = known === null ? null : await objectsOf(path.join(worktree, dir), work);
    if (known !== null && held !== null && isCopiedInCache(held, new Set(known))) copied.push(dir);
  }
  return copied;
}

/** Which of the nested repositories (their .git entries, relative to the tree) are such checkouts, given the mirrors proved copied. Throws, with the reason, when the time runs out. */
export async function pinnedCheckouts(worktree: string, repoEntries: readonly string[], mirrors: readonly string[], work: DerivationWork): Promise<PinnedCheckout[]> {
  const candidates = repoEntries.map((entry) => swiftPackageCheckout(entry)).filter((checkout) => checkout !== null);
  if (candidates.length === 0) return [];
  work.begin("dependency checkouts");
  const lenders = new Set(await Promise.all(mirrors.map((mirror) => realPath(path.join(worktree, mirror, "objects")))));
  const pinned: PinnedCheckout[] = [];
  for (const checkout of candidates) {
    const resolved = await work.read(path.join(worktree, checkout.resolvedFile));
    const revision = resolved === null ? null : pinnedRevision(resolved.toString("utf8"), checkout.dependency);
    if (revision === null) continue;
    const contents = await contentsOf(path.join(worktree, checkout.dir), work);
    if (contents !== null && holdsOnlyRevision(contents, revision, lenders)) pinned.push({ ...checkout, revision });
  }
  return pinned;
}
