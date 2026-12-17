import path from "node:path";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { WorkspaceRepository } from "./workspace-repository.js";

/** Filesystem port for generated-file Git exclusion hygiene. */
export interface GeneratedFileHygieneFiles {
  exists(filePath: string): boolean;
  realpathNative(filePath: string): string;
  lstat(filePath: string): { isFile(): boolean };
  stat(filePath: string): { isFile(): boolean };
  mkdir(dirPath: string): void;
  readBytes(filePath: string): Buffer;
  appendText(filePath: string, content: string): void;
}

const within = (root: string, file: string): boolean => {
  const rel = path.relative(root, file);
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const patternFor = (relative: string) => `/${relative.split(path.sep).join("/").replace(/([\\*?[\] !#])/g, "\\$1")}`;
// Git's ignore-case comparison folds ASCII bytes, not Unicode filenames.
const foldCase = (value: string) => value.replace(/[A-Z]/g, c => c.toLowerCase());
// The bundled plugin is imported as shared:openrig-core; keep the unqualified projection too.
const corePluginDirectories = [".codex/plugins/openrig-core", ".codex/plugins/shared:openrig-core"];

/** Only pass files this projection created. Existing names/bytes are not ownership. */
export function excludeNewGeneratedFiles(
  repository: WorkspaceRepository,
  cwd: string,
  createdFiles: string[],
  hygieneFiles: GeneratedFileHygieneFiles,
  monotonicClock: MonotonicClock,
): string[] {
  const warnings: string[] = [];
  const warn = (file: string, reason: string) => {
    const message = `generated_file_exclude_skipped: ${file}: ${reason}`;
    warnings.push(message);
    console.warn(`[openrig] ${message}`);
  };
  const deadline = monotonicClock.nowMs() + 5000;
  const remaining = () => {
    const ms = Math.floor(deadline - monotonicClock.nowMs());
    if (ms <= 0) throw new Error("Git hygiene deadline exceeded; exclusions left unapplied");
    return ms;
  };
  const files = createdFiles.filter(file => hygieneFiles.exists(file));
  if (!files.length) return warnings; // In-memory adapters have no disk projection.
  let root: string;
  try {
    const located = repository.topLevel(cwd, remaining());
    if (located.kind === "not_a_repository") return warnings; // Non-Git workspaces are supported.
    if (located.kind === "failed") throw new Error(located.message);
    root = hygieneFiles.realpathNative(located.path);
  } catch (error) {
    warn(cwd, (error as Error).message);
    return warnings;
  }
  try {
    const { excludePath: exclude, commonDir: common } = repository.metadataPaths(root, remaining());
    // Git does not guarantee info/ or info/exclude exists (a custom or empty template; workspaces-o9o.70): resolve the
    // deepest folder that exists and append the missing names, so an absent info/ is an identity, not an error.
    const metadataIdentity = (file: string) => {
      const missing: string[] = [];
      let existing = file;
      while (!hygieneFiles.exists(existing) && path.dirname(existing) !== existing) {
        missing.unshift(path.basename(existing));
        existing = path.dirname(existing);
      }
      return path.join(hygieneFiles.realpathNative(existing), ...missing);
    };
    const canonicalCwd = hygieneFiles.realpathNative(cwd);
    const coreDirectories = corePluginDirectories.map(directory => path.join(path.relative(root, canonicalCwd), directory));
    const resolvedFiles: { file: string; canonical: string }[] = [];
    for (const file of files) {
      remaining();
      const canonical = hygieneFiles.realpathNative(file);
      if (!within(root, canonical) || !hygieneFiles.lstat(canonical).isFile() || !hygieneFiles.lstat(file).isFile()) {
        warn(file, "not a regular file inside this worktree");
        continue;
      }
      resolvedFiles.push({ file, canonical });
    }
    if (!resolvedFiles.length) return warnings;
    const ignoresCase = (dir: string) => repository.ignoresCase(dir, remaining());
    // One bounded listing per worktree, including ignored files only at relevant paths.
    const inventory = (dir: string, ignoreCase: boolean, paths = coreDirectories) => repository.workTreeFiles(dir, paths, ignoreCase, remaining());
    const rootIgnoreCase = ignoresCase(root);
    // Guidance also needs an exact tracked-file check, but never a directory-wide scan.
    const own = inventory(root, rootIgnoreCase, [...coreDirectories, ...resolvedFiles.map(({ canonical }) => path.relative(root, canonical))]);
    const ignored = repository.ignoredAmong(root, resolvedFiles.map(({ canonical }) => canonical), remaining());
    const candidates: { file: string; relative: string }[] = [];
    for (const { file, canonical } of resolvedFiles) {
      remaining();
      const relative = path.relative(root, canonical);
      if (/[\r\n]/.test(relative)) { warn(file, "Git exclude cannot represent this filename on one line"); continue; }
      if (own.some(item => item.tracked && item.name === relative) || ignored.has(canonical)) continue;
      const fromCwd = path.relative(canonicalCwd, canonical).split(path.sep).join("/");
      if (!corePluginDirectories.some(directory => fromCwd.startsWith(`${directory}/`))) {
        const message = `${file} was created by OpenRig and is untracked. If you do not want to commit it, add this line to ${exclude}: ${patternFor(relative)} (shared by linked worktrees).`;
        warnings.push(message);
        console.warn(`[openrig] ${message}`);
        continue;
      }
      candidates.push({ file, relative });
    }
    if (!candidates.length) return warnings;
    const peers = repository.worktreePaths(root, remaining());
    const conflicts: Set<string> = new Set();
    for (const peer of peers) {
      remaining();
      const isRoot = hygieneFiles.realpathNative(peer) === root;
      const peerExclude = isRoot ? exclude : repository.metadataPaths(peer, remaining()).excludePath;
      if (metadataIdentity(peerExclude) !== metadataIdentity(exclude)) continue;
      const ignoreCase = isRoot ? rootIgnoreCase : ignoresCase(peer);
      const names = isRoot ? own : inventory(peer, ignoreCase);
      const normalize = ignoreCase ? foldCase : (name: string) => name;
      for (const candidate of candidates) {
        remaining();
        const wanted = normalize(candidate.relative);
        if (names.some(item => !(isRoot && !item.tracked && item.name === candidate.relative)
          && (normalize(item.name) === wanted || normalize(item.name).startsWith(`${wanted}/`)))) {
          conflicts.add(candidate.relative);
          warn(candidate.file, `same path or Git case match already exists in worktree ${peer}`);
        }
      }
    }
    const patterns = candidates.filter(c => !conflicts.has(c.relative)).map(c => patternFor(c.relative));
    if (!patterns.length) return warnings;
    remaining();
    const infoDir = path.dirname(exclude);
    if (!hygieneFiles.exists(infoDir)) {
      // Create info/ only as the real common Git directory's own child, never where a link points: --git-path resolves a
      // link at info/ or info/exclude to its target, which this identity check refuses, and an unresolved dangling link
      // still occupies the name, so the non-recursive mkdir fails rather than following it.
      const realInfo = path.join(hygieneFiles.realpathNative(common), "info");
      if (metadataIdentity(infoDir) !== realInfo) throw new Error("Git exclusion path resolves outside repository metadata");
      hygieneFiles.mkdir(realInfo);
    }
    // Write only the repository's own info/exclude, never through a link (workspaces-o9o.70 review): --git-path
    // resolves a link at info/exclude to its target, so the path must be the canonical one, and that must be a regular
    // file or absent. A link to another file inside the Git directory passes the within() checks below; this refuses it.
    const canonicalExclude = path.join(hygieneFiles.realpathNative(common), "info", "exclude");
    let canonicalStat: { isFile(): boolean } | null = null;
    try { canonicalStat = hygieneFiles.lstat(canonicalExclude); } catch { /* absent: created by the append below */ }
    if (metadataIdentity(exclude) !== canonicalExclude || (canonicalStat !== null && !canonicalStat.isFile())) {
      throw new Error("Git exclusion target is not the repository's own regular info/exclude (a symlink or other); nothing was written");
    }
    // Two layers refuse an excludePath that names a file other than the one written (workspaces-vrca), on purpose:
    // the identity check above (Git's spelling must resolve to canonicalExclude) and the native containment check
    // below (that spelling must resolve inside the common Git directory). Either alone refuses a link/.. spelling
    // that leaves the metadata; each is kept so that removing one still leaves a refusal. Only the pair is pinned.
    if (!within(hygieneFiles.realpathNative(common), hygieneFiles.realpathNative(path.dirname(exclude)))
      || (hygieneFiles.exists(exclude) && !within(hygieneFiles.realpathNative(common), hygieneFiles.realpathNative(exclude)))) {
      throw new Error("Git exclusion path resolves outside repository metadata");
    }
    // Every read, stat and append below uses the one OS-resolved spelling, canonicalExclude.
    if (hygieneFiles.exists(canonicalExclude) && !hygieneFiles.stat(canonicalExclude).isFile()) throw new Error("Git exclusion target is not a regular file");
    const original = hygieneFiles.exists(canonicalExclude) ? hygieneFiles.readBytes(canonicalExclude) : Buffer.alloc(0);
    const existing = new Set(original.toString("utf8").split(/\r?\n/));
    const added = [...new Set(patterns)].filter(pattern => !existing.has(pattern));
    if (!added.length) return warnings;
    remaining();
    const separator = original.length && original.at(-1) !== 10 ? "\n" : "";
    hygieneFiles.appendText(canonicalExclude, `${separator}# BEGIN OpenRig generated files\n${added.join("\n")}\n# END OpenRig generated files\n`);
  } catch (error) { warn(cwd, (error as Error).message); }
  return warnings;
}
