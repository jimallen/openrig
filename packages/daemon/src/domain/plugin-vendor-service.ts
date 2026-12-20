// PluginVendorService — vendoring + auto-fetch for plugin trees.
//
// Per plugin-primitive Phase 3a slice 3.2 (IMPL-PRD §2.5 + DESIGN.md §5.5).
//
// Responsibilities:
//   1. ensureVendored(name): make ~/.openrig/plugins/<name>/ match the running
//      package's packages/daemon/assets/plugins/<name>/ byte for byte, whatever
//      version the installed copy says, then verify it (workspaces-o9o.17; Jim,
//      2026-11-16: "Running package wins"). Every seat projects plugin files and
//      skills from that copy, so a copy that drifts gives every seat old content.
//   2. attemptAutoFetch(name): try to fetch latest from
//      github.com/mvschwarz/openrig-plugins. Tolerates 404, network errors,
//      and timeouts silently per orch direction 2026-05-10 (vendored is
//      always the fallback). Logs outcome for operator observability.
//   3. ensureLatest(name): resolves local vendored/installed authority first,
//      then attempts auto-fetch. A local copy remains if fetch fails.
//
// Design notes:
//   - All fs ops + httpClient are injectable (testable without real
//     filesystem or network).
//   - 5s network timeout per IMPL-PRD §2.5.
//   - The repo at github.com/mvschwarz/openrig-plugins is currently empty
//     per founder authorization 2026-05-10 (LICENSE only); 404 is the
//     expected normal-state response until a separate publish authorization.

import nodePath from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { ProcessIdentity } from "./time-values.js";

export interface PluginVendorFs {
  readFile(path: string): string;
  /**
   * Replace `path` with `content` atomically (a temp file in the same directory, renamed over it), so a failed write
   * leaves the old file or none, never a partial one, and leaves no temp behind. `mode` sets the new file's permission
   * bits before the rename.
   */
  writeFile(path: string, content: string, mode?: number): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listFiles(dir: string): string[];
  /** What is at `path` without following a symlink there; null when nothing is. */
  lstat(path: string): "file" | "directory" | "symlink" | "other" | null;
  /** Remove one file or symlink (never its target, never recursively). */
  removeFile(path: string): void;
  /**
   * The top of the git work tree that holds `path` (or, when `path` does not exist yet, its nearest existing
   * parent), with symlinks resolved; null when no git work tree holds it.
   */
  gitWorkTreeOf(path: string): string | null;
  /** Source file permission bits (for mode-preserving vendor staging). Optional: no-op if absent. */
  statMode?(path: string): number;
  /** Apply permission bits to a file (for mode-preserving vendor staging). Optional: no-op if absent. */
  chmod?(path: string, mode: number): void;
  /** Create one directory; fails if anything (a link included) is already at `path` (workspaces-o9o.55: the staging folder). */
  makeDir(path: string): void;
  /** Rename `from` to `to` in the same folder; acts on `from` itself, never through a link at it. */
  rename(from: string, to: string): void;
  /** Remove `path` and everything under it, never following a link (a link is removed, not its target). */
  removeTree(path: string): void;
  /** The names in a folder; [] when it does not exist. */
  readdir(dir: string): string[];
}

export interface HttpClientResponse {
  ok: boolean;
  status: number;
  /** Body parsed by caller — not exercised in v0 since fetch failures are
   *  the expected normal-state. Future tarball-extraction would consume this. */
  body?: unknown;
}

export type HttpClient = (url: string, opts?: { timeoutMs?: number }) => Promise<HttpClientResponse>;

export interface PluginVendorServiceDeps {
  processIdentity: ProcessIdentity;
  vendoredAssetsDir: string;
  userPluginsDir: string;
  fs: PluginVendorFs;
  /** Asks for the latest plugin release. null turns the auto-fetch off: attemptAutoFetch makes no request and logs nothing,
   *  and the vendored copy stays the authority, as it is on every fetch outcome (test runs, workspaces-xuy). */
  httpClient: HttpClient | null;
  logger?: (...args: unknown[]) => void;
  /** Where a copy that still differs from the package after a refresh is reported. Defaults to logger. */
  errorLogger?: (...args: unknown[]) => void;
}

const DEFAULT_TIMEOUT_MS = 5000;
const REPO_BASE = "https://github.com/mvschwarz/openrig-plugins";
const PLUGIN_MANIFESTS = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"] as const;
const GLOBAL_VENDOR_VERSION = ".openrig-vendor-version";

function parseNumericVersion(raw: string, source: string): number[] {
  const value = raw.trim();
  if (!/^\d+(?:\.\d+){2}$/.test(value)) {
    throw new Error(`[plugin-vendor] invalid version '${value}' at ${source}; expected numeric x.y.z authority`);
  }
  return value.split(".").map(Number);
}

/** Distinguishes two refreshes in one millisecond in one process (the staging folder is created exclusively anyway). */
let swapCounter = 0;

export class PluginVendorService {
  private vendoredAssetsDir: string;
  private userPluginsDir: string;
  private fs: PluginVendorFs;
  private httpClient: HttpClient | null;
  private logger: (...args: unknown[]) => void;
  private errorLogger: (...args: unknown[]) => void;
  private readonly processIdentity: PluginVendorServiceDeps["processIdentity"];

  constructor(deps: PluginVendorServiceDeps) {
    this.processIdentity = deps.processIdentity;
    this.vendoredAssetsDir = deps.vendoredAssetsDir;
    this.userPluginsDir = deps.userPluginsDir;
    this.fs = deps.fs;
    this.httpClient = deps.httpClient;
    const ignoreLog = (): void => undefined;
    this.logger = deps.logger ?? ignoreLog;
    this.errorLogger = deps.errorLogger ?? this.logger;
  }

  /** One plugin version across both harness manifests. Divergence is an
   * authority error: choosing either copy would make the other runtime lie. */
  private pluginVersion(pluginDir: string): string {
    const versions = PLUGIN_MANIFESTS
      .map((rel) => nodePath.join(pluginDir, rel))
      .filter((path) => this.fs.exists(path))
      .map((path) => {
        let parsed: { version?: unknown };
        try {
          parsed = JSON.parse(this.fs.readFile(path)) as { version?: unknown };
        } catch {
          throw new Error(`[plugin-vendor] invalid plugin manifest at ${path}`);
        }
        if (typeof parsed.version !== "string") {
          throw new Error(`[plugin-vendor] plugin manifest at ${path} has no string version`);
        }
        parseNumericVersion(parsed.version, path);
        return parsed.version;
      });
    const firstVersion = versions[0];
    if (firstVersion === undefined) {
      throw new Error(`[plugin-vendor] no plugin manifest found under ${pluginDir}`);
    }
    if (versions.some((version) => version !== firstVersion)) {
      throw new Error(`[plugin-vendor] plugin manifests disagree under ${pluginDir}: ${versions.join(", ")}`);
    }
    return firstVersion;
  }

  /**
   * Make <userPluginsDir>/<pluginName> match the running package's
   * <vendoredAssetsDir>/<pluginName> byte for byte, then verify it. The running package
   * wins whatever version the installed copy declares, equal, older or newer (Jim,
   * 2026-11-16, workspaces-o9o.17: "Running package wins"): the fork does not bump the
   * plugin version with every change, so a version gate kept a 10-21 copy for weeks.
   * A replaced installed version is logged. A copy with no manifest was not written by
   * OpenRig and is left unchanged; a copy that still differs afterwards is reported
   * through errorLogger. No-op when the plugin is not bundled.
   */
  ensureVendored(pluginName: string): Promise<void> {
    return new Promise((resolve) => {
      const sourceDir = nodePath.join(this.vendoredAssetsDir, pluginName);
      const targetDir = nodePath.join(this.userPluginsDir, pluginName);

      if (!this.fs.exists(sourceDir)) {
        this.logger(`[plugin-vendor] no vendored asset for "${pluginName}" at ${sourceDir}; skipping`);
        resolve();
        return;
      }

      const sourceVersion = this.pluginVersion(sourceDir);
      if (this.fs.exists(targetDir)) {
        const hasTargetManifest = PLUGIN_MANIFESTS.some((rel) => this.fs.exists(nodePath.join(targetDir, rel)));
        if (!hasTargetManifest) {
          this.logger(`[plugin-vendor] existing plugin '${pluginName}' has no version authority at ${targetDir}; leaving it unchanged`);
          resolve();
          return;
        }
        const targetVersion = this.pluginVersion(targetDir);
        const differing = this.drift(sourceDir, targetDir, new Set());
        if (differing.length > 0) {
          this.logger(`[plugin-vendor] replacing installed '${pluginName}' ${targetVersion} at ${targetDir} with the running package's ${sourceVersion} (${String(differing.length)} path(s) differ)`);
        }
      }

      this.replaceTree(pluginName, sourceDir, targetDir);
      this.reportDrift(`plugin '${pluginName}'`, sourceDir, targetDir, new Set());
      resolve();
    });
  }

  /**
   * workspaces-o9o.55: replace targetDir with a copy of sourceDir as a whole tree, never file by file in place. The copy
   * is built in a private staging folder beside it (created exclusively), verified against the source, then swapped in
   * with two renames (installed -> old, staged -> installed) and the old tree removed. A failure before the swap leaves
   * the installed copy exactly as it was and removes the staging folder; a failure between the renames puts the old
   * copy back. Staging and old folders a crashed refresh left (OpenRig's own names only) are removed first.
   */
  private replaceTree(pluginName: string, sourceDir: string, targetDir: string): void {
    const anchor = nodePath.dirname(this.userPluginsDir);
    const refusal = this.unsafe(anchor, targetDir, targetDir);
    if (refusal !== null) {
      this.errorLogger(`[plugin-vendor] not writing ${targetDir}: ${refusal}`);
      return;
    }
    this.fs.mkdirp(this.userPluginsDir);
    // OpenRig's own leftovers from a crashed refresh go first, whether or not the copy needs rewriting: a crash after the
    // swap but before the old tree's removal leaves an exact copy beside them (o9o.55 review).
    const leftover = new RegExp(`^\\.${pluginName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.openrig-(staging|old)-`);
    for (const name of this.fs.readdir(this.userPluginsDir)) {
      if (leftover.test(name)) this.fs.removeTree(nodePath.join(this.userPluginsDir, name));
    }
    // Already exact: no new tree. The in-place mirror then writes no content (every file hash-matches) and only reconciles
    // modes, so a start with nothing to change rewrites nothing.
    if (this.fs.lstat(targetDir) === "directory" && this.drift(sourceDir, targetDir, new Set()).length === 0) {
      this.mirror(sourceDir, targetDir, new Set(), anchor);
      return;
    }
    const suffix = `${String(this.processIdentity.pid)}-${this.processIdentity.now().toString(36)}-${(swapCounter++).toString(36)}`;
    const staged = nodePath.join(this.userPluginsDir, `.${pluginName}.openrig-staging-${suffix}`);
    const old = nodePath.join(this.userPluginsDir, `.${pluginName}.openrig-old-${suffix}`);
    this.fs.makeDir(staged);
    let differing: string[];
    try {
      this.mirror(sourceDir, staged, new Set(), anchor);
      differing = this.drift(sourceDir, staged, new Set());
    } catch (err) {
      this.fs.removeTree(staged);
      throw err;
    }
    if (differing.length > 0) {
      // A staged copy that does not match the package is never swapped in: the installed copy stays as it was.
      this.fs.removeTree(staged);
      this.errorLogger(`[plugin-vendor] not replacing ${targetDir}: the staged copy still differs from the running package in ${String(differing.length)} path(s): ${differing.slice(0, 10).join(", ")}`);
      return;
    }
    const hadTarget = this.fs.lstat(targetDir) !== null;
    if (hadTarget) this.fs.rename(targetDir, old);
    try {
      this.fs.rename(staged, targetDir);
    } catch (err) {
      if (hadTarget) this.fs.rename(old, targetDir);
      this.fs.removeTree(staged);
      throw err;
    }
    if (hadTarget) {
      try { this.fs.removeTree(old); } catch (err) {
        this.errorLogger(`[plugin-vendor] could not remove the replaced copy ${old}: ${(err as Error).message}; the next start removes it`);
      }
    }
  }

  /**
   * Make targetDir hold exactly sourceDir's files (and their modes), apart from the names in `keep`. Every mutating
   * step (mkdirp, write, chmod, unlink) is preceded, immediately, by a check that walks every component from `anchor`
   * down to the path it touches and refuses a symlink or a non-directory among them (workspaces-o9o.17, verify-sec
   * review): a symlinked ancestor (OPENRIG_HOME/plugins -> elsewhere) or a link inside the copy cannot carry a write or a
   * delete outside it. A refused target is reported, not written.
   *
   * Residual, accepted on 2026-11-16 by OpenRig's 15-minute auto-answer (the question to Jim went unanswered, so OpenRig
   * took its Recommended option, "Accept the residual", at 18:21Z; queue record qa-f5c084b1679e94516e44aff1e88a8361), which counts
   * as Jim's go under his 2026-11-08 rule. The residual: an ancestor directory swapped for a symlink between
   * the last lstat walk and the mkdir, open, chmod, rename or unlink that follows it. Node has no
   * openat/renameat/unlinkat on a directory handle, so the window cannot be closed here. rename and unlink act on the
   * final component itself (never through a link there), and temps are created O_EXCL. Precondition: a concurrent
   * process running as the same user, writing inside the managed tree during that window; such a process is outside
   * the threat model, since it can already write the managed files directly.
   */
  private mirror(sourceDir: string, targetDir: string, keep: ReadonlySet<string>, anchor: string): void {
    const refusal = this.unsafe(anchor, targetDir, targetDir);
    if (refusal !== null) {
      this.errorLogger(`[plugin-vendor] not writing ${targetDir}: ${refusal}`);
      return;
    }
    this.fs.mkdirp(targetDir);
    const sourceFiles = this.fs.listFiles(sourceDir);
    const wanted = new Set(sourceFiles);
    for (const relPath of sourceFiles) {
      const srcPath = nodePath.join(sourceDir, relPath);
      const destPath = nodePath.join(targetDir, relPath);
      if (this.unsafe(anchor, targetDir, destPath)) continue;
      const content = this.fs.readFile(srcPath);
      const mode = this.fs.statMode ? this.fs.statMode(srcPath) & 0o777 : undefined;
      // Hash-skip: only write if content differs (idempotent re-runs). Reconcile mode even on
      // skip — a byte-identical copy staged earlier may still carry the wrong (default) mode.
      if (this.fs.exists(destPath) && hashContent(this.fs.readFile(destPath)) === hashContent(content)) {
        if (this.unsafe(anchor, targetDir, destPath)) continue;
        this.preserveMode(srcPath, destPath);
        continue;
      }
      if (this.unsafe(anchor, targetDir, destPath)) continue;
      this.fs.mkdirp(nodePath.dirname(destPath));
      if (this.unsafe(anchor, targetDir, destPath)) continue;
      this.fs.writeFile(destPath, content, mode);
    }
    for (const relPath of this.fs.listFiles(targetDir)) {
      if (wanted.has(relPath) || keep.has(relPath)) continue;
      const destPath = nodePath.join(targetDir, relPath);
      if (this.unsafe(anchor, targetDir, destPath)) continue;
      this.fs.removeFile(destPath);
    }
  }

  /**
   * Why `path` may not be written or removed as part of `root`, or null when it may: `path` must sit lexically inside
   * `root`, `root` inside `anchor`, and no component from below `anchor` down to `path` may be a symlink or (above `path`)
   * a non-directory. Components that do not exist yet end the walk: mkdirp creates them as real directories.
   */
  private unsafe(anchor: string, root: string, path: string): string | null {
    const inside = (outer: string, inner: string, allowSame: boolean) => {
      const rel = nodePath.relative(outer, inner);
      if (rel === "") return allowSame;
      return !(rel === ".." || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel));
    };
    if (!inside(root, path, path === root)) return "outside the managed directory";
    if (!inside(anchor, root, false)) return `the managed directory is not inside ${anchor}`;
    let current = anchor;
    for (const part of nodePath.relative(anchor, path).split(nodePath.sep)) {
      current = nodePath.join(current, part);
      const kind = this.fs.lstat(current);
      if (kind === null) return null;
      if (kind === "symlink") return `${current} is a symlink`;
      if (current !== path && kind !== "directory") return `${current} is not a directory`;
    }
    return null;
  }

  /** The paths under targetDir that do not match sourceDir (missing, extra or different), apart from `keep`. */
  private drift(sourceDir: string, targetDir: string, keep: ReadonlySet<string>): string[] {
    if (!this.fs.exists(targetDir)) return this.fs.listFiles(sourceDir);
    const source = new Set(this.fs.listFiles(sourceDir));
    const target = new Set(this.fs.listFiles(targetDir).filter((rel) => !keep.has(rel)));
    const differing: string[] = [];
    for (const rel of source) {
      if (!target.has(rel)) differing.push(`${rel} (missing)`);
      else if (
        this.fs.lstat(nodePath.join(targetDir, rel)) !== "file" ||
        hashContent(this.fs.readFile(nodePath.join(targetDir, rel))) !== hashContent(this.fs.readFile(nodePath.join(sourceDir, rel)))
      ) differing.push(`${rel} (differs)`);
    }
    for (const rel of target) if (!source.has(rel)) differing.push(`${rel} (not in the package)`);
    return differing.sort();
  }

  /** Verify a refreshed copy against its source and report what still differs. */
  private reportDrift(what: string, sourceDir: string, targetDir: string, keep: ReadonlySet<string>): void {
    const differing = this.drift(sourceDir, targetDir, keep);
    if (differing.length === 0) return;
    this.errorLogger(`[plugin-vendor] ${what} at ${targetDir} still differs from the running package at ${sourceDir} after the refresh; seats will load these paths from the old copy: ${differing.join(", ")}`);
  }

  /**
   * Reapply the source file's permission bits to the staged/projected dest. Plain
   * readFile+writeFile (writeFileSync) creates the dest with the process default mode,
   * dropping executable bits on nested plugin helpers (e.g. claude-compaction-restore/
   * scripts/*.mjs, 0755). This vendor-staging hop (assets -> ~/.openrig/plugins) runs
   * UPSTREAM of the adapter CWD projection, so an unfixed mode here strands 0644 in the
   * staged copy that the adapters then faithfully preserve. No-op when the fs adapter does
   * not expose mode primitives (keeps existing mock-fs callers unaffected).
   */
  private preserveMode(src: string, dest: string): void {
    if (!this.fs.statMode || !this.fs.chmod) return;
    const srcMode = this.fs.statMode(src) & 0o777;
    if ((this.fs.statMode(dest) & 0o777) !== srcMode) this.fs.chmod(dest, srcMode);
  }

  /** Project one plugin skill, from the running package, into the harness-global skill roots. */
  ensureSkillGlobally(
    pluginName: string,
    skillName: string,
    globalSkillRoots: readonly GlobalSkillRoot[],
    onRefusal?: (message: string) => void,
  ): void {
    // From the running package, never from OPENRIG_HOME/plugins: a copy the refresh refused (a symlinked one, say)
    // would otherwise carry its old seed over a marked global target (verify-sec review, workspaces-o9o.17).
    const sourceDir = nodePath.join(
      this.vendoredAssetsDir,
      pluginName,
      "skills",
      skillName,
    );
    if (!this.fs.exists(sourceDir)) {
      throw new Error(
        `Required global seed '${skillName}' is missing from the running package's plugin '${pluginName}'`,
      );
    }

    const sourceVersion = this.pluginVersion(nodePath.join(this.vendoredAssetsDir, pluginName));
    this.ensureSkillDirGlobally(sourceDir, skillName, sourceVersion, globalSkillRoots, onRefusal);
  }

  /**
   * Project one skill folder into the harness-global skill roots under `sourceVersion`
   * authority. A target without OpenRig's version marker was installed another way (for
   * example by skills.sh) and is left unchanged, as is a target that is itself a symlink
   * (a shared canon). A target inside a git work tree is left unchanged too, marked or not and
   * existing or not: the repo is its authority, and a write would erase the owner's tracked edits
   * and leave the repo dirty (measured on stu 2026-11-16: ~/.agents is a git repo whose tracked
   * skills/rigs carries OpenRig's marker and Jim's own commits). A target carrying the marker
   * otherwise is OpenRig's own copy: it is made to match the running package's folder whatever
   * version the marker says (Jim, 2026-11-16, workspaces-o9o.17), and a replaced version is logged.
   */
  ensureSkillDirGlobally(
    sourceDir: string,
    skillName: string,
    sourceVersion: string,
    globalSkillRoots: readonly GlobalSkillRoot[],
    onRefusal?: (message: string) => void,
  ): void {
    if (!this.fs.exists(sourceDir)) {
      throw new Error(`Required global seed '${skillName}' is missing at ${sourceDir}`);
    }
    parseNumericVersion(sourceVersion, `${skillName} source`);
    const keep = new Set([GLOBAL_VENDOR_VERSION]);
    for (const seedRoot of globalSkillRoots) {
      const root = typeof seedRoot === "string" ? seedRoot : seedRoot.dir;
      const targetDir = nodePath.join(root, skillName);
      const versionMarker = nodePath.join(targetDir, GLOBAL_VENDOR_VERSION);
      const workTree = this.fs.gitWorkTreeOf(targetDir);
      if (workTree !== null) {
        this.logger(`[plugin-vendor] global skill '${skillName}' at ${targetDir} is inside the git work tree at ${workTree}; the repo is its authority, leaving it unchanged`);
        continue;
      }
      if (this.fs.exists(targetDir) || this.fs.lstat(targetDir) !== null) {
        if (this.fs.lstat(targetDir) === "symlink") {
          this.logger(`[plugin-vendor] global skill '${skillName}' at ${targetDir} is a symlink, unversioned/external authority; leaving it unchanged`);
          continue;
        }
        if (!this.fs.exists(versionMarker)) {
          this.logger(`[plugin-vendor] global skill '${skillName}' at ${targetDir} is unversioned/external authority; leaving it unchanged`);
          continue;
        }
        // workspaces-cr0: a marked target the owner deliberately forked (metadata.openrig vendoring_pattern:
        // modify-the-file) is left alone, as a git work tree is — reconciling it would erase the owner's edits.
        // Only the target is checked: the running package is the authority, never a fork.
        const targetSkillMd = nodePath.join(targetDir, "SKILL.md");
        if (this.fs.exists(targetSkillMd) && skillVendoringPattern(this.fs.readFile(targetSkillMd)) === "modify-the-file") {
          this.logger(`[plugin-vendor] global skill '${skillName}' at ${targetDir} is marked vendoring_pattern: modify-the-file (a deliberate fork); leaving it unchanged`);
          continue;
        }
        const targetVersion = this.fs.readFile(versionMarker).trim();
        parseNumericVersion(targetVersion, versionMarker);
        const differing = this.drift(sourceDir, targetDir, keep);
        if (differing.length > 0) {
          this.logger(`[plugin-vendor] replacing global skill '${skillName}' ${targetVersion} at ${targetDir} with the running package's ${sourceVersion} (${String(differing.length)} path(s) differ)`);
        }
      }
      // The anchor is the seed root's parent (~/.claude for ~/.claude/skills): a symlinked seed root is refused. A root from
      // `globalSkillSeedRoots` names its own anchor, a trusted root (the user's home, else the filesystem root), so a linked
      // Claude home or a linked ancestor of one is refused too (workspaces-vj3vg, review-273 F1).
      const anchor = typeof seedRoot === "string" ? nodePath.dirname(root) : seedRoot.guardedFrom;
      // A refused root is refused and reported, never silent, and the other roots are still seeded (o9o.17). A caller that
      // passes onRefusal gets the report as a value (the launch's warnings at a seat launch, workspaces-vj3vg); otherwise it
      // goes to the error log, naming the link either way.
      const refusal = this.unsafe(anchor, targetDir, targetDir);
      if (refusal !== null) {
        const message = `not writing ${targetDir}: ${refusal}`;
        if (onRefusal) onRefusal(message);
        else this.errorLogger(`[plugin-vendor] ${message}`);
        continue;
      }
      this.mirror(sourceDir, targetDir, keep, anchor);
      if (!this.unsafe(anchor, targetDir, versionMarker)) this.fs.writeFile(versionMarker, `${sourceVersion}\n`);
      this.reportDrift(`global skill '${skillName}'`, sourceDir, targetDir, keep);
    }
  }

  /**
   * Attempt to fetch the latest plugin tree from
   * github.com/mvschwarz/openrig-plugins. Tolerates 404, network errors,
   * and timeouts silently — vendored copy is ALWAYS the fallback.
   * Logs outcome for operator observability. With no client (auto-fetch off) it does nothing.
   */
  async attemptAutoFetch(pluginName: string): Promise<void> {
    const client = this.httpClient;
    if (client === null) return;
    const url = `${REPO_BASE}/releases/latest/download/${pluginName}.tar.gz`;
    try {
      const response = await client(url, { timeoutMs: DEFAULT_TIMEOUT_MS });
      if (!response.ok) {
        if (response.status === 404) {
          this.logger(`[plugin-vendor] fetch ${pluginName} returned 404 (repo empty or release not published yet); falling back to vendored`);
        } else {
          this.logger(`[plugin-vendor] fetch ${pluginName} returned status ${String(response.status)}; falling back to vendored`);
        }
        return;
      }
      // v0: tarball extraction NOT implemented — when slice 3.6 lands marketplace-
      // consumption, this is where fetch-then-extract logic lives. For now,
      // success path just logs. EXPLICIT MODE DECISION: v0 writes no files here, so there is
      // no mode to preserve; the future extract path MUST route its writes through
      // preserveMode() (or a tar extractor that preserves mode) so fetched executable helpers
      // keep 0755 — same invariant as ensureVendored/ensureSkillGlobally.
      this.logger(`[plugin-vendor] fetch ${pluginName} succeeded (${String(response.status)}); v0 vendored copy still authoritative`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger(`[plugin-vendor] fetch ${pluginName} failed: ${msg}; falling back to vendored`);
    }
  }

  /**
   * Orchestrate vendored-first then fetch-attempt.
   * Local vendored/installed authority resolves first so a usable local copy
   * remains even if the fetch path fails for any reason.
   */
  async ensureLatest(pluginName: string): Promise<void> {
    await this.ensureVendored(pluginName);
    await this.attemptAutoFetch(pluginName);
  }
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The `vendoring_pattern` under `metadata.openrig` in a SKILL.md's frontmatter, or null (workspaces-cr0). Parses the
 * frontmatter with the domain's YAML parser (the same `yaml` the rest of the domain uses — no new dependency), so the
 * path is read EXACTLY: top-level `metadata` -> `openrig` -> `vendoring_pattern`, never a deeper `metadata/openrig`
 * suffix and never marker-looking text inside a block scalar (verify-sec review, workspaces-cr0). `modify-the-file`
 * marks a deliberate fork the seed reconcile must leave alone (reconciling it would erase the owner's edits — the
 * same reason the reconcile leaves a git work tree alone).
 */
export function skillVendoringPattern(skillMd: string): string | null {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  const frontmatter = block?.[1];
  if (frontmatter === undefined) return null;
  let doc: unknown;
  try { doc = parseYaml(frontmatter); } catch { return null; }
  const metadata = asRecord(doc)?.["metadata"];
  const openrig = asRecord(metadata)?.["openrig"];
  const vendoringPattern = asRecord(openrig)?.["vendoring_pattern"];
  return typeof vendoringPattern === "string" ? vendoringPattern : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Daemon start's plugin refresh and the global seed refreshes that follow it. Each step has its own failure: a refresh
 * that fails (a full disk, say) leaves the installed copy as it was (workspaces-o9o.55) and does not skip the seeds,
 * which copy from the running package, not from the plugin copy. Every failure is reported through `warn`.
 */
export async function refreshPluginAndSeeds(
  vendor: Pick<PluginVendorService, "ensureLatest" | "ensureSkillGlobally">,
  pluginName: string,
  skills: readonly string[],
  seedRoots: readonly GlobalSkillRoot[],
  warn: (message: string) => void,
): Promise<void> {
  try {
    await vendor.ensureLatest(pluginName);
  } catch (err) {
    warn(`${pluginName} plugin refresh warning: ${(err as Error).message}; the installed copy was left as it was`);
  }
  seedPluginSkills(vendor, pluginName, skills, seedRoots, warn);
}

/** Seed each plugin skill into every root, each skill on its own: one that fails is reported through `warn` and the rest go on. */
export function seedPluginSkills(
  vendor: Pick<PluginVendorService, "ensureSkillGlobally">,
  pluginName: string,
  skills: readonly string[],
  seedRoots: readonly GlobalSkillRoot[],
  warn: (message: string) => void,
): void {
  for (const skill of skills) {
    try {
      vendor.ensureSkillGlobally(pluginName, skill, seedRoots, (message) => { warn(`global ${skill} skill setup warning: ${message}`); });
    } catch (err) {
      warn(`global ${skill} skill setup warning: ${(err as Error).message}`);
    }
  }
}

/** A global seed root: a path guarded from its parent, or a skills folder with the trusted folder its guard walks from. */
export type GlobalSkillRoot = string | { readonly dir: string; readonly guardedFrom: string };

/** The Claude homes OpenRig's global skills are seeded into, besides the user's default ones (workspaces-vj3vg). */
export interface GlobalSkillHomes {
  /** The user's home: its ~/.claude/skills and ~/.agents/skills are the default roots. */
  userHome: string;
  /** The Claude home the daemon itself selected (CLAUDE_CONFIG_DIR), which a seat without a home of its own inherits. */
  daemonClaudeHome: string;
  /** Every Claude home a seat was launched with or has chosen (nodes and sessions claude_config_dir). */
  seatClaudeHomes: readonly string[];
}

/**
 * Every skill root OpenRig's global seeds go to, once each (workspaces-vj3vg): the user's default Claude and Agents roots, the
 * daemon's selected Claude home, and each seat's own Claude home. A Claude session reads its user skills from <its home>/skills,
 * so a seat on its own claude_config_dir (Code Mode needs one) sees only what is seeded there.
 */
export function globalSkillSeedRoots(homes: GlobalSkillHomes): GlobalSkillRoot[] {
  const dirs = [
    nodePath.join(homes.userHome, ".claude", "skills"),
    nodePath.join(homes.userHome, ".agents", "skills"),
    nodePath.join(homes.daemonClaudeHome, "skills"),
    ...homes.seatClaudeHomes.map((home) => nodePath.join(home, "skills")),
  ].map((dir) => nodePath.resolve(dir));
  // A home that is both a user's or the daemon's and a seat's own is seeded once: every root has the same trusted anchor rule.
  return [...new Set(dirs)].map((dir) => ({ dir, guardedFrom: trustedSeedAnchor(dir, homes.userHome) }));
}

/**
 * The folder a seed root's guard walks from (review-273 F1): the user's home when the root is inside it, else the filesystem
 * root. Every component below it, the Claude home and its parents included, must be a real directory, so a home that is a
 * link, or sits under one, is refused rather than written through. The user's home itself is trusted as configured.
 */
export function trustedSeedAnchor(dir: string, userHome: string): string {
  const home = nodePath.resolve(userHome);
  const rel = nodePath.relative(home, nodePath.resolve(dir));
  const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
  return inside ? home : nodePath.parse(nodePath.resolve(dir)).root;
}

/** A seat's own Claude home as a seed root: <home>/skills, guarded from a trusted root, so a home that is a link or sits under one
 *  is refused (review-273 F1). */
export function seatHomeSeedRoot(claudeHome: string, userHome: string): { dir: string; guardedFrom: string } {
  const dir = nodePath.join(nodePath.resolve(claudeHome), "skills");
  return { dir, guardedFrom: trustedSeedAnchor(dir, userHome) };
}
