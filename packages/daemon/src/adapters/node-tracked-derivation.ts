// workspaces-5k4o4: proves on disk which secret-looking ignored files hold only committed content (domain/worktree/tracked-derivation.ts).
// Every doubt (a link, an unreadable or very large file, a listing that failed) leaves the file out, and the removal rule then keeps the tree.
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import * as path from "node:path";
import { buildProductName, isBuildProductOf, type TrackedDerivation } from "../domain/worktree/tracked-derivation.js";
import type { GitResult } from "./node-worktree-removal-facts.js";

type RunGit = (args: string[], cwd: string) => Promise<GitResult>;

const READ_CAP = 64 * 1024 * 1024;
const LIST_HEAD = ["ls-tree", "-r", "-z", "HEAD"];
const HISTORY_OF_NAME = ["log", "--full-history", "--format=", "--raw", "--no-abbrev", "--no-renames", "-z", "HEAD", "--"];
/** Characters a glob pathspec would read as a pattern. */
const GLOB_CHARACTERS = /[*?[\]\\]/;

/** The regular files HEAD holds, by basename: each one's path by its blob id. */
type HeadFiles = ReadonlyMap<string, ReadonlyMap<string, string>>;

async function headFiles(worktree: string, runGit: RunGit): Promise<HeadFiles | null> {
  const listed = await runGit(LIST_HEAD, worktree);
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

/** The blobs HEAD's history ever gave a regular file of this name. One that was only staged, or is on another branch, is not among them. */
async function committedVersions(worktree: string, base: string, runGit: RunGit): Promise<ReadonlySet<string>> {
  const ids: Set<string> = new Set();
  if (GLOB_CHARACTERS.test(base)) return ids;
  const log = await runGit([...HISTORY_OF_NAME, ":(glob)**/" + base], worktree);
  if (log.code !== 0) return ids;
  for (const match of log.stdout.matchAll(/:\d{6} 100(?:644|755) [0-9a-f]+ ([0-9a-f]+) [A-Z]\0/g)) if (match[1] !== undefined) ids.add(match[1]);
  return ids;
}

/** A regular file's bytes, never through a link; null when it is anything else, too large, or cannot be read. */
async function regularFileBytes(file: string): Promise<Buffer | null> {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      return stat.isFile() && stat.size <= READ_CAP ? await handle.readFile() : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** The blob id of some bytes in either object format. */
function blobIds(bytes: Buffer): string[] {
  return ["sha1", "sha256"].map((format) => createHash(format).update("blob " + String(bytes.length) + "\0").update(bytes).digest("hex"));
}

/** Which of the files (relative to the tree) hold only committed content. */
export async function derivedFromTracked(worktree: string, files: readonly string[], runGit: RunGit): Promise<TrackedDerivation[]> {
  if (files.length === 0) return [];
  const head = await headFiles(worktree, runGit);
  if (head === null) return [];
  const versions: Map<string, ReadonlySet<string>> = new Map();
  const sourceOf = async (file: string): Promise<string | null> => {
    const bytes = await regularFileBytes(path.join(worktree, file));
    if (bytes === null) return null;
    const ids = blobIds(bytes);
    const base = path.basename(file);
    // A copy keeps its source's name: equal bytes under another name are a coincidence, and prove nothing about a file named .env.
    for (const id of ids) {
      const copied = head.get(base)?.get(id);
      if (copied !== undefined) return copied;
    }
    const product = buildProductName(file);
    if (product !== null) {
      for (const [sourceBase, named] of head) {
        const [source] = named.values();
        if (source !== undefined && product.fits(sourceBase) && isBuildProductOf(product.kind, bytes, sourceBase)) return source;
      }
    }
    const known = versions.get(base) ?? await committedVersions(worktree, base, runGit);
    versions.set(base, known);
    return ids.some((id) => known.has(id)) ? base : null;
  };
  const derived: TrackedDerivation[] = [];
  for (const file of files) {
    const source = await sourceOf(file);
    if (source !== null) derived.push({ file, source });
  }
  return derived;
}
