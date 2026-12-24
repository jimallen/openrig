// workspaces-5k4o4: proves on disk which secret-looking ignored files hold only committed content (domain/worktree/tracked-derivation.ts).
// Every doubt (a link, an unreadable or very large file, a listing that failed) leaves the file out, and the removal rule then keeps the tree.
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import * as path from "node:path";
import { buildProductName, isBuildProductOf, type TrackedDerivation } from "../domain/worktree/tracked-derivation.js";
import { buildsInto, type SwiftPackageCheckout } from "../domain/worktree/swift-package-checkout.js";
import type { MonotonicClock } from "../domain/monotonic-clock.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import type { GitResult } from "./node-worktree-removal-facts.js";

/** Runs the CLI; a call still running after timeoutMs is ended and reported as timedOut. */
type RunGit = (args: string[], cwd: string, timeoutMs: number) => Promise<GitResult>;

const LIST_HEAD = ["ls-tree", "-r", "-z", "HEAD"];
const HISTORY_OF_NAMES = ["log", "--full-history", "--format=", "--raw", "--no-abbrev", "--no-renames", "-z", "HEAD", "--"];
/** Characters a glob pathspec would read as a pattern. */
const GLOB_CHARACTERS = /[*?[\]\\]/;

/** What one tree's proof may cost. */
export interface DerivationLimits {
  /** Secret-looking files to check. */
  readonly files: number;
  /** Bytes read, over all of them. */
  readonly bytes: number;
  /** One file's size; a larger one is not read, and keeps the tree by itself. */
  readonly fileBytes: number;
  /** Time for all of it, CLI calls included. */
  readonly ms: number;
}

export interface DerivationOptions extends Partial<DerivationLimits> {
  readonly clock?: MonotonicClock;
}

const MIB = 1024 * 1024;
export const DERIVATION_LIMITS: DerivationLimits = { files: 1_000, bytes: 256 * MIB, fileBytes: 64 * MIB, ms: 20_000 };

/** The budget of one tree's proof ran out. The caller reports it, and the tree is kept. */
class DerivationStopped extends Error {
  constructor(why: string) {
    super("secret-looking files not checked: " + why);
  }
}

/** One tree's budget: every read and every CLI call goes through it, and it throws when a limit is passed. */
class DerivationWork {
  private readonly limits: DerivationLimits;
  private readonly clock: MonotonicClock;
  private readonly deadline: number;
  private readonly runGit: RunGit;
  private bytes = 0;

  constructor(files: number, runGit: RunGit, options: DerivationOptions) {
    const { clock, ...limits } = options;
    this.limits = { ...DERIVATION_LIMITS, ...limits };
    this.clock = clock ?? nodeMonotonicClock;
    this.runGit = runGit;
    if (files > this.limits.files) throw new DerivationStopped("more than " + String(this.limits.files) + " files");
    this.deadline = this.clock.nowMs() + this.limits.ms;
  }

  private overTime(): DerivationStopped {
    return new DerivationStopped("over " + String(this.limits.ms) + " ms");
  }

  private msLeft(): number {
    const left = this.deadline - this.clock.nowMs();
    if (left <= 0) throw this.overTime();
    return Math.ceil(left);
  }

  async git(args: string[], cwd: string): Promise<GitResult> {
    const result = await this.runGit(args, cwd, this.msLeft());
    if (result.timedOut === true) throw this.overTime();
    return result;
  }

  /** A regular file's bytes, never through a link; null when it is anything else, too large, or cannot be read. */
  async read(file: string): Promise<Buffer | null> {
    const signal = AbortSignal.timeout(this.msLeft());
    try {
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > this.limits.fileBytes) return null;
        this.bytes += stat.size;
        if (this.bytes > this.limits.bytes) throw new DerivationStopped("more than " + String(this.limits.bytes) + " bytes");
        return await handle.readFile({ signal });
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof DerivationStopped) throw error;
      if (signal.aborted) throw this.overTime();
      return null;
    }
  }
}

/** The regular files HEAD holds, by basename: each one's path by its blob id. */
type HeadFiles = ReadonlyMap<string, ReadonlyMap<string, string>>;

async function headFiles(worktree: string, work: DerivationWork): Promise<HeadFiles | null> {
  const listed = await work.git(LIST_HEAD, worktree);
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
 * then proved, and the caller keeps the tree. What a Swift dependency's checkout has committed counts for the files its build can have made; each
 * of those checkouts keeps the tree by itself, so this decides which reasons are listed and never frees a tree.
 */
export async function derivedFromTracked(worktree: string, files: readonly string[], runGit: RunGit, options: DerivationOptions = {}, checkouts: readonly SwiftPackageCheckout[] = []): Promise<TrackedDerivation[]> {
  if (files.length === 0) return [];
  const work = new DerivationWork(files.length, runGit, options);
  const head = await headFiles(worktree, work);
  if (head === null) return [];
  const dependencies: Dependency[] = [];
  for (const checkout of checkouts) {
    if (!files.some((file) => buildsInto(checkout, file))) continue;
    const committed = await headFiles(path.join(worktree, checkout.dir), work);
    if (committed !== null) dependencies.push({ checkout, committed });
  }
  const derived: TrackedDerivation[] = [];
  const unsettled: { readonly file: string; readonly base: string; readonly ids: readonly string[] }[] = [];
  for (const file of files) {
    const bytes = await work.read(path.join(worktree, file));
    if (bytes === null) continue;
    const ids = blobIds(bytes);
    const base = path.basename(file);
    const source = sourceInHead(head, file, base, ids, bytes) ?? sourceInDependencies(dependencies, file, base, ids, bytes);
    if (source === null) unsettled.push({ file, base, ids });
    else derived.push({ file, source });
  }
  const versions = await committedVersions(worktree, [...new Set(unsettled.map(({ base }) => base))], work);
  for (const { file, base, ids } of unsettled) if (ids.some((id) => versions.get(base)?.has(id) === true)) derived.push({ file, source: base });
  return derived;
}

/** One Swift dependency's checkout and the files its HEAD holds. */
interface Dependency {
  readonly checkout: SwiftPackageCheckout;
  readonly committed: HeadFiles;
}

function sourceInDependencies(dependencies: readonly Dependency[], file: string, base: string, ids: readonly string[], bytes: Buffer): string | null {
  for (const { checkout, committed } of dependencies) {
    const source = buildsInto(checkout, file) ? sourceInHead(committed, file, base, ids, bytes) : null;
    if (source !== null) return checkout.dir + "/" + source;
  }
  return null;
}

/** The tracked file these bytes are a copy or a product of, as HEAD holds it now, or null. */
function sourceInHead(head: HeadFiles, file: string, base: string, ids: readonly string[], bytes: Buffer): string | null {
  // A copy keeps its source's name: equal bytes under another name are a coincidence, and prove nothing about a file named .env.
  for (const id of ids) {
    const copied = head.get(base)?.get(id);
    if (copied !== undefined) return copied;
  }
  const product = buildProductName(file);
  if (product === null) return null;
  for (const [sourceBase, named] of head) {
    const [source] = named.values();
    if (source !== undefined && product.fits(sourceBase) && isBuildProductOf(product.kind, bytes, sourceBase)) return source;
  }
  return null;
}
