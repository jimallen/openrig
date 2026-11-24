// workspaces-42t: the one maker and remover of a temporary directory the caller made. A recursive delete of a computed path may remove
// only what its caller made (on 2026-11-19 a test mutant turned a teardown into a recursive delete of /tmp). makeOwnedTemp makes the
// directory with mkdtemp and records its real path and its identity (device and inode); removeOwnedTemp deletes only a recorded
// directory, or a path strictly inside one, while the directory at that path is still the one it made, and refuses anything else
// before any filesystem change, so a wrong or widened path, or a directory put in its place, cannot be reached (verify-sec F3).
//
// Accepted residual (CoS ruling, 2026-11-19): between the identity check (lstat) and the remover's use of the path, a process of the
// same user could swap the directory. That process could delete the target directly anyway, so the window adds no reach; it is out
// of scope. The same holds for the bundle resolvers' cleanup (domain/bundle/bundle-source-resolver.ts).
import fs from "node:fs";
import nodePath from "node:path";

/** The directories this process made with makeOwnedTemp and has not yet removed: real path -> identity at creation. */
const made = new Map<string, { dev: bigint; ino: bigint }>();

/** The identity of what is at `p` now (not following a link at `p`), or null when nothing is there. */
function identity(p: string): { dev: bigint; ino: bigint; dir: boolean } | null {
  try {
    const st = fs.lstatSync(p, { bigint: true });
    return { dev: st.dev, ino: st.ino, dir: st.isDirectory() };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Where a path lies, without following a link at the path itself: its parent's real path, then its own name. */
function located(p: string): string {
  const abs = nodePath.resolve(p);
  try { return nodePath.join(fs.realpathSync(nodePath.dirname(abs)), nodePath.basename(abs)); } catch { return abs; }
}

/** The recorded directory that `p` is, or lies strictly inside; null when there is none. */
function ownerOf(p: string): string | null {
  const at = located(p);
  for (const root of made.keys()) {
    const rel = nodePath.relative(root, at);
    if (rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel))) return root;
  }
  return null;
}

/** `fs.mkdtempSync(prefix)`, recorded as made by this process. `prefix` is a path prefix, as mkdtemp takes it. */
export function makeOwnedTemp(prefix: string): string {
  const dir = fs.mkdtempSync(prefix);
  const real = fs.realpathSync(dir);
  const id = identity(real);
  if (!id || !id.dir) throw new Error(`owned temp: ${dir} is not a directory right after mkdtemp`);
  made.set(real, { dev: id.dev, ino: id.ino });
  return dir;
}

export interface OwnedTempRemoval { remove: (p: string) => void }

const realRemoval: OwnedTempRemoval = { remove: (p) => fs.rmSync(p, { recursive: true, force: true }) };

/**
 * Deletes `dir` (recursively; a missing one is fine) only when this process made it with makeOwnedTemp, or it lies strictly inside
 * such a directory. Anything else is refused with an error before anything is deleted. `removal` lets a test watch the refusal.
 */
export function removeOwnedTemp(dir: string, removal: OwnedTempRemoval = realRemoval): void {
  const root = ownerOf(dir);
  if (root === null) throw new Error(`owned temp: refusing to delete ${dir}: it is not a directory this process made with makeOwnedTemp, nor inside one`);
  const recorded = made.get(root)!;
  const now = identity(root);
  const isRoot = located(dir) === root;
  if (now === null) { // the directory it made is gone, so nothing inside it is either: nothing to delete
    if (isRoot) made.delete(root);
    return;
  }
  if (!now.dir || now.dev !== recorded.dev || now.ino !== recorded.ino) {
    throw new Error(`owned temp: refusing to delete ${dir}: the directory at ${root} is no longer the one makeOwnedTemp made (it was moved or replaced)`);
  }
  removal.remove(dir);
  if (isRoot) made.delete(root);
}
