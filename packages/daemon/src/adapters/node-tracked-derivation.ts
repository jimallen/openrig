// workspaces-5k4o4: proves on disk which secret-looking ignored files hold only committed content (domain/worktree/tracked-derivation.ts).
// Every doubt (a link, an unreadable or very large file, a listing that failed) leaves the file out, and the removal rule then keeps the tree.
import { createHash } from "node:crypto";
import * as path from "node:path";
import { buildProductName, isBuildProductOf, type TrackedDerivation } from "../domain/worktree/tracked-derivation.js";
import { buildsInto, type PinnedCheckout } from "../domain/worktree/swift-package-checkout.js";
import { DerivationWork, type DerivationOptions, type RunGit } from "./node-derivation-work.js";
import { inCheckout } from "./node-swift-package-checkouts.js";

const LIST_FILES = ["ls-tree", "-r", "-z"];
const HISTORY_OF_NAMES = ["log", "--full-history", "--format=", "--raw", "--no-abbrev", "--no-renames", "-z", "HEAD", "--"];
/** Characters a glob pathspec would read as a pattern. */
const GLOB_CHARACTERS = /[*?[\]\\]/;

/** The regular files a commit holds, by basename: each one's path by its blob id. */
type CommittedFiles = ReadonlyMap<string, ReadonlyMap<string, string>>;

async function committedFiles(cwd: string, listing: string[], work: DerivationWork): Promise<CommittedFiles | null> {
  const listed = await work.git(listing, cwd);
  if (listed.code !== 0) return null;
  const byBase: Map<string, Map<string, string>> = new Map();
  for (const line of listed.stdout.split("\0")) {
    const entry = /^100(?:644|755) blob ([0-9a-f]+)\t([^]+)$/.exec(line);
    const id = entry?.[1];
    const file = entry?.[2];
    if (id === undefined || file === undefined) continue;
    const base = path.basename(file);
    const named = byBase.get(base) ?? new Map<string, string>();
    byBase.set(base, named.set(id, file));
  }
  return byBase;
}

/** The blobs HEAD's history ever gave a regular file of each of these names, read in one call. One that was only staged, or is on another branch, is not among them. */
async function committedVersions(worktree: string, bases: readonly string[], work: DerivationWork): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const ids: Map<string, Set<string>> = new Map(bases.filter((base) => !GLOB_CHARACTERS.test(base)).map((base) => [base, new Set<string>()]));
  if (ids.size === 0) return ids;
  const log = await work.git([...HISTORY_OF_NAMES, ...[...ids.keys()].map((base) => ":(glob)**/" + base)], worktree);
  if (log.code !== 0) return new Map();
  for (const [, id, file] of log.stdout.matchAll(/:\d{6} 100(?:644|755) [0-9a-f]+ ([0-9a-f]+) [A-Z]\0([^\0]+)\0/g)) {
    if (id !== undefined && file !== undefined) ids.get(path.basename(file))?.add(id);
  }
  return ids;
}

/** The blob id of some bytes in either object format. */
function blobIds(bytes: Buffer): string[] {
  return ["sha1", "sha256"].map((format) => createHash(format).update("blob " + String(bytes.length) + "\0").update(bytes).digest("hex"));
}

/**
 * Which of the files (relative to the tree) hold only committed content. Throws, with the reason, when the budget runs out: nothing is
 * then proved, and the caller keeps the tree. A pinned checkout's sources count for the files under its own package's .build folder.
 */
export async function derivedFromTracked(worktree: string, files: readonly string[], runGit: RunGit, options: DerivationOptions = {}, checkouts: readonly PinnedCheckout[] = []): Promise<TrackedDerivation[]> {
  if (files.length === 0) return [];
  const work = new DerivationWork("secret-looking files", files.length, runGit, options);
  const head = await committedFiles(worktree, [...LIST_FILES, "HEAD"], work);
  if (head === null) return [];
  const dependencies: Dependency[] = [];
  for (const checkout of checkouts) {
    if (!files.some((file) => buildsInto(checkout, file))) continue;
    const root = path.join(worktree, checkout.dir);
    const committed = await committedFiles(root, inCheckout(root, [...LIST_FILES, checkout.revision]), work);
    if (committed !== null) dependencies.push({ checkout, committed });
  }
  const derived: TrackedDerivation[] = [];
  const unsettled: { readonly file: string; readonly base: string; readonly ids: readonly string[] }[] = [];
  for (const file of files) {
    const bytes = await work.read(path.join(worktree, file));
    if (bytes === null) continue;
    const ids = blobIds(bytes);
    const base = path.basename(file);
    const source = sourceIn(head, file, base, ids, bytes) ?? sourceInDependencies(dependencies, file, base, ids, bytes);
    if (source === null) unsettled.push({ file, base, ids });
    else derived.push({ file, source });
  }
  const versions = await committedVersions(worktree, [...new Set(unsettled.map(({ base }) => base))], work);
  for (const { file, base, ids } of unsettled) if (ids.some((id) => versions.get(base)?.has(id) === true)) derived.push({ file, source: base });
  return derived;
}

/** One pinned dependency and its committed files. */
interface Dependency {
  readonly checkout: PinnedCheckout;
  readonly committed: CommittedFiles;
}

function sourceInDependencies(dependencies: readonly Dependency[], file: string, base: string, ids: readonly string[], bytes: Buffer): string | null {
  for (const { checkout, committed } of dependencies) {
    const source = buildsInto(checkout, file) ? sourceIn(committed, file, base, ids, bytes) : null;
    if (source !== null) return checkout.dir + "/" + source;
  }
  return null;
}

/** The committed file these bytes are a copy or a product of, or null. */
function sourceIn(committed: CommittedFiles, file: string, base: string, ids: readonly string[], bytes: Buffer): string | null {
  // A copy keeps its source's name: equal bytes under another name are a coincidence, and prove nothing about a file named .env.
  for (const id of ids) {
    const copied = committed.get(base)?.get(id);
    if (copied !== undefined) return copied;
  }
  const product = buildProductName(file);
  if (product === null) return null;
  for (const [sourceBase, named] of committed) {
    const [source] = named.values();
    if (source !== undefined && product.fits(sourceBase) && isBuildProductOf(product.kind, bytes, sourceBase)) return source;
  }
  return null;
}
