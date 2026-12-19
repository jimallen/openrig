import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { seatOwnsTree } from "../domain/worktree/ports.js";

// Read only small regular metadata files. Never follow a marker or pointer symlink.
async function metadata(file: string): Promise<string | null> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8192) return null;
    return await readFile(file, "utf8");
  } catch { return null; }
}

/** Find a normal checkout's common metadata directory without running Git. */
async function checkoutMetadata(workspace: string): Promise<{ repo: string; common: string } | null> {
  let dir = await realpath(workspace);
  let expectedCommon: string | null = null;
  for (;;) {
    const dot = path.join(dir, ".git");
    try {
      const info = await lstat(dot);
      if (info.isSymbolicLink()) return null;
      if (info.isDirectory()) {
        if (expectedCommon && expectedCommon !== dot) return null;
        return { repo: dir, common: dot };
      }
      if (!info.isFile()) return null;
      const pointer = (await metadata(dot))?.trim();
      if (!pointer?.startsWith("gitdir: ")) return null;
      const admin = path.resolve(dir, pointer.slice(8));
      if (await realpath(admin) !== admin || !(await stat(admin)).isDirectory()) return null;
      const commonPointer = (await metadata(path.join(admin, "commondir")))?.trim();
      if (!commonPointer) {
        if (!await metadata(path.join(admin, "HEAD")) || (expectedCommon && expectedCommon !== admin)) return null;
        return { repo: dir, common: admin };
      }
      const common = path.resolve(admin, commonPointer);
      if (await realpath(common) !== common) return null;
      if (path.dirname(path.dirname(admin)) !== common || path.basename(path.dirname(admin)) !== "worktrees") return null;
      if (expectedCommon && expectedCommon !== common) return null;
      expectedCommon = common;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Resolve registered, recorded seat-owned worktrees without spawning Git or accepting model-provided roots. */
export async function ownedCodeModeWorktrees(workspace: string, session: string | undefined): Promise<string[]> {
  if (!session) return [];
  try {
    const checkout = await checkoutMetadata(workspace);
    if (!checkout) return [];
    const treeBase = path.join(checkout.repo, ".rig-worktrees");
    const treeInfo = await lstat(treeBase);
    if (!treeInfo.isDirectory() || treeInfo.isSymbolicLink() || await realpath(treeBase) !== treeBase) return [];
    const registry = path.join(checkout.common, "worktrees");
    const registryInfo = await lstat(registry);
    if (!registryInfo.isDirectory() || registryInfo.isSymbolicLink()) return [];
    const entries = await readdir(registry, { withFileTypes: true });
    if (entries.length > 2048) return [];
    const roots: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const admin = path.join(registry, entry.name);
      try {
        const marker = await metadata(path.join(admin, "openrig-owner"));
        const ownership = seatOwnsTree({ ok: true, value: marker }, session);
        if (!("owned" in ownership) || !ownership.owned) continue;
        const gitdir = (await metadata(path.join(admin, "gitdir")))?.trim();
        if (!gitdir || !path.isAbsolute(gitdir) || path.basename(gitdir) !== ".git") continue;
        const tree = path.dirname(gitdir);
        if (!tree.startsWith(treeBase + path.sep) || await realpath(tree) !== tree) continue;
        const pointer = (await metadata(gitdir))?.trim();
        if (!pointer?.startsWith("gitdir: ")) continue;
        const linkedAdmin = path.resolve(tree, pointer.slice(8));
        if (linkedAdmin !== admin || await realpath(linkedAdmin) !== admin) continue;
        const common = (await metadata(path.join(admin, "commondir")))?.trim();
        if (!common || path.resolve(admin, common) !== checkout.common) continue;
        roots.push(tree);
      } catch { /* An unreadable or stale registration grants nothing. */ }
    }
    return roots.sort();
  } catch { return []; }
}
