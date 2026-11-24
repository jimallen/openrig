import type { HostEnvironment } from "../host-environment.js";
import fs from "node:fs";
import nodePath from "node:path";
import { unpack } from "./bundle-archive.js";
// TODO: AS-T12 — migrate to pod-aware bundle types
import { parseLegacyBundleManifest as parseBundleManifest, validateLegacyBundleManifest as validateBundleManifest, normalizeLegacyBundleManifest as normalizeBundleManifest, type LegacyBundleManifest as BundleManifest } from "./bundle-types.js";
import { resolvePackage } from "../package-resolve-helper.js";
import { isPathInsideRoot } from "../cwd-resolution.js";
import type { ResolvedPackage, FsOps } from "../package-resolver.js";
import { getDefaultOpenRigPath } from "../../openrig-compat.js";

/** Result of resolving a bundle for bootstrap consumption */
export interface BundleResolvedSource {
  specPath: string;
  resolvedPackages: ResolvedPackage[];
  /** Map from original ref (as it appears in rig spec package_refs) to resolved package */
  packageRefMap: Record<string, ResolvedPackage>;
  manifest: BundleManifest;
  tempDir: string;
}

/**
 * Resolves a .rigbundle archive into bootstrap-compatible sources.
 * Extracts, verifies, parses manifest, maps vendored packages.
 */
/** The extraction directories a resolver made: path -> identity (device and inode) when it made it. */
type MadeDirs = Map<string, { dev: bigint; ino: bigint }>;

/** Records a directory a resolver just made with mkdtemp, by its identity, not only its path (verify-sec F4). */
function recordMade(made: MadeDirs, dir: string): void {
  const st = fs.lstatSync(dir, { bigint: true });
  made.set(dir, { dev: st.dev, ino: st.ino });
}

/**
 * workspaces-42t: a resolver's cleanup deletes recursively, so it takes only a directory that same resolver made with mkdtemp, while
 * the directory at that path is still the one it made (one moved away and replaced is refused). "gone" when it no longer exists.
 */
function refuseUnlessMade(made: MadeDirs, tempDir: string): "present" | "gone" {
  const recorded = made.get(tempDir);
  if (!recorded) throw new Error(`bundle source resolver: refusing to delete ${tempDir}: this resolver did not make it`);
  let st: fs.BigIntStats;
  try { st = fs.lstatSync(tempDir, { bigint: true }); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    throw err;
  }
  if (!st.isDirectory() || st.dev !== recorded.dev || st.ino !== recorded.ino) {
    throw new Error(`bundle source resolver: refusing to delete ${tempDir}: it is no longer the directory this resolver made (moved or replaced)`);
  }
  return "present";
}

/** The real remover of a resolver's extraction directory; cleanup calls it only after refuseUnlessMade passes. */
const removeTree = (p: string): void => fs.rmSync(p, { recursive: true, force: true });

// TODO: AS-T12 — migrate to pod-aware bundle source resolver
export class LegacyBundleSourceResolver {
  private fsOps: FsOps;
  /** workspaces-42t: the extraction directories this resolver made; cleanup removes only these. */
  private readonly made: MadeDirs = new Map();

  private readonly host: Pick<HostEnvironment, "tempDir">;

  constructor(deps: { fsOps: FsOps; host: Pick<HostEnvironment, "tempDir"> }) {
    this.fsOps = deps.fsOps;
    this.host = deps.host;
  }

  /**
   * Resolve a bundle archive into bootstrap-compatible sources.
   * Caller must call cleanup(tempDir) after use.
   */
  async resolve(bundlePath: string): Promise<BundleResolvedSource> {
    const tempDir = fs.mkdtempSync(nodePath.join(this.host.tempDir(), "rigbundle-"));
    recordMade(this.made, tempDir);

    try {
      // Extract + verify (archive digest + content integrity)
      await unpack(bundlePath, tempDir);

      // Parse bundle manifest
      const manifestPath = nodePath.join(tempDir, "bundle.yaml");
      if (!fs.existsSync(manifestPath)) {
        throw new Error("Extracted bundle missing bundle.yaml");
      }
      const manifestYaml = fs.readFileSync(manifestPath, "utf-8");
      const raw = parseBundleManifest(manifestYaml);

      // Validate manifest (path safety via isRelativeSafePath in validateBundleManifest)
      const validation = validateBundleManifest(raw, { requireIntegrity: false });
      if (!validation.valid) {
        throw new Error(`Invalid bundle manifest: ${validation.errors.join("; ")}`);
      }

      const manifest = normalizeBundleManifest(raw);

      // Locate rig spec — ensure resolved path stays within tempDir
      const specPath = nodePath.resolve(tempDir, manifest.rigSpec);
      if (!isPathInsideRoot(specPath, tempDir)) {
        throw new Error(`Rig spec path '${manifest.rigSpec}' escapes bundle workspace`);
      }
      if (!fs.existsSync(specPath)) {
        throw new Error(`Rig spec '${manifest.rigSpec}' not found in bundle`);
      }

      // Resolve vendored packages
      const resolvedPackages: ResolvedPackage[] = [];
      const packageRefMap: Record<string, ResolvedPackage> = {};

      for (const entry of manifest.packages) {
        // Ensure package path stays within tempDir
        const vendoredDir = nodePath.resolve(tempDir, entry.path);
        if (!isPathInsideRoot(vendoredDir, tempDir)) {
          throw new Error(`Package path '${entry.path}' escapes bundle workspace`);
        }
        const result = resolvePackage(vendoredDir, undefined, this.fsOps);

        if (!result.ok) {
          const errMsg = result.kind === "validation" ? result.errors.join("; ") : result.error;
          throw new Error(`Failed to resolve vendored package '${entry.name}': ${errMsg}`);
        }

        resolvedPackages.push(result.resolved);

        // Map all original refs to this resolved package
        packageRefMap[entry.originalSource] = result.resolved;
        if (entry.originalSources) {
          for (const src of entry.originalSources) {
            packageRefMap[src] = result.resolved;
          }
        }
        // Also map by vendored path (for local resolution)
        packageRefMap[entry.path] = result.resolved;
        packageRefMap[`./${entry.path}`] = result.resolved;
      }

      return { specPath, resolvedPackages, packageRefMap, manifest, tempDir };
    } catch (err) {
      // Clean up on failure
      this.cleanup(tempDir);
      throw err;
    }
  }

  /** Remove a temp extraction directory this resolver made; any other path is refused (thrown), and nothing is deleted. */
  cleanup(tempDir: string, remove: (p: string) => void = removeTree): void {
    if (refuseUnlessMade(this.made, tempDir) === "gone") { this.made.delete(tempDir); return; }
    try {
      remove(tempDir);
      this.made.delete(tempDir);
    } catch {
      // Best-effort cleanup
    }
  }
}

// -- Pod-aware bundle source resolver (AgentSpec reboot) --

import { parsePodBundleManifest, validatePodBundleManifest, type PodBundleManifest } from "./bundle-types.js";

/** Result of resolving a pod-aware bundle */
export interface PodBundleResolvedSource {
  specPath: string;
  manifest: PodBundleManifest;
  tempDir: string;
}

/**
 * Resolves a pod-aware .rigbundle archive (schemaVersion 2).
 * Extracts, verifies manifest shape, returns paths for downstream resolution.
 */
export class PodBundleSourceResolver {
  /** workspaces-42t: the extraction directories this resolver made; cleanup removes only these. */
  private readonly made: MadeDirs = new Map();

  constructor(private readonly host: Pick<HostEnvironment, "tempDir">) {}

  async resolve(bundlePath: string): Promise<PodBundleResolvedSource> {
    const tempDir = fs.mkdtempSync(nodePath.join(this.host.tempDir(), "podbundle-"));
    recordMade(this.made, tempDir);

    try {
      // Safe unpack with digest/symlink/integrity verification
      await unpack(bundlePath, tempDir);

      const manifestPath = nodePath.join(tempDir, "bundle.yaml");
      if (!fs.existsSync(manifestPath)) {
        throw new Error("Bundle missing bundle.yaml manifest");
      }

      const raw = parsePodBundleManifest(fs.readFileSync(manifestPath, "utf-8"));
      const validation = validatePodBundleManifest(raw);
      if (!validation.valid) {
        throw new Error(`Invalid pod bundle manifest: ${validation.errors.join("; ")}`);
      }

      const m = raw as Record<string, unknown>;
      const manifest: PodBundleManifest = {
        schemaVersion: 2,
        name: m["name"] as string,
        version: m["version"] as string,
        createdAt: m["created_at"] as string,
        rigSpec: m["rig_spec"] as string,
        agents: (m["agents"] as Array<Record<string, unknown>>).map((a) => ({
          name: a["name"] as string,
          version: a["version"] as string,
          path: a["path"] as string,
          originalRef: (a["original_ref"] as string) ?? "",
          hash: a["hash"] as string,
          importEntries: Array.isArray(a["import_entries"])
            ? (a["import_entries"] as Array<Record<string, unknown>>).map((ie) => ({
                name: ie["name"] as string,
                version: ie["version"] as string,
                path: ie["path"] as string,
                originalRef: (ie["original_ref"] as string) ?? "",
                hash: ie["hash"] as string,
              }))
            : [],
        })),
        cultureFile: m["culture_file"] as string | undefined,
      };

      const specPath = nodePath.join(tempDir, manifest.rigSpec);
      if (!fs.existsSync(specPath)) {
        throw new Error(`Bundle missing rig spec at ${manifest.rigSpec}`);
      }

      return { specPath, manifest, tempDir };
    } catch (err) {
      this.cleanup(tempDir);
      throw err;
    }
  }

  /** Remove a temp extraction directory this resolver made; any other path is refused (thrown), and nothing is deleted. */
  cleanup(tempDir: string, remove: (p: string) => void = removeTree): void {
    if (refuseUnlessMade(this.made, tempDir) === "gone") { this.made.delete(tempDir); return; }
    try {
      remove(tempDir);
      this.made.delete(tempDir);
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Copy an extracted (already verified) pod bundle into a stable target root so
 * the rig launched from it keeps a live spec dir, agent refs and `cwd: "."`
 * after the temp extraction is removed.
 *
 * Refuses — writing nothing — when any bundle file would land on a path in the
 * target that holds different content (or a directory). Identical files are
 * left as they are, so re-installing the same bundle into the same target works.
 * For an explicitly requested stopped-team replacement, preserve conflicting
 * paths in the instance before writing the offered bundle. Other files stay put.
 */
export function materializePodBundle(
  extractedDir: string,
  targetRoot: string,
  preserveConflicts = false,
): { ok: true; backupPath?: string } | { ok: false; conflicts: string[] } {
  const files: string[] = [];
  (function walk(dir: string, prefix: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? nodePath.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) walk(nodePath.join(dir, entry.name), rel);
      else if (entry.isFile()) files.push(rel);
    }
  })(extractedDir, "");

  const conflicts = new Set<string>();
  for (const rel of files) {
    const dest = nodePath.join(targetRoot, rel);
    if (!preserveConflicts) {
      // Keep the existing first-install handling of identical linked files.
      const stat = fs.statSync(dest, { throwIfNoEntry: false });
      if (!stat) {
        let parent = nodePath.dirname(dest);
        while (parent.length > targetRoot.length && !fs.existsSync(parent)) parent = nodePath.dirname(parent);
        if (parent.length > targetRoot.length && !fs.statSync(parent).isDirectory()) conflicts.add(nodePath.relative(targetRoot, parent));
      }
      if (stat && (!stat.isFile() || !fs.readFileSync(dest).equals(fs.readFileSync(nodePath.join(extractedDir, rel))))) conflicts.add(rel);
      continue;
    }
    let blockedParent = false;
    const parts = rel.split(nodePath.sep);
    for (let i = 1; i < parts.length; i++) {
      const parentRel = nodePath.join(...parts.slice(0, i));
      const parent = fs.lstatSync(nodePath.join(targetRoot, parentRel), { throwIfNoEntry: false });
      if (!parent) break;
      if (!parent.isDirectory()) {
        conflicts.add(parentRel);
        blockedParent = true;
        break;
      }
    }
    if (blockedParent) continue;
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || !fs.readFileSync(dest).equals(fs.readFileSync(nodePath.join(extractedDir, rel)))) {
      conflicts.add(rel);
    }
  }
  if (conflicts.size > 0 && !preserveConflicts) return { ok: false, conflicts: [...conflicts] };

  let backupPath: string | undefined;
  let roots: string[] = [];
  if (conflicts.size > 0) {
    roots = [...conflicts].filter(rel => ![...conflicts].some(parent => rel.startsWith(parent + nodePath.sep)));
    const backupRoot = getDefaultOpenRigPath("bundle-backups");
    fs.mkdirSync(backupRoot, { recursive: true });
    backupPath = fs.mkdtempSync(nodePath.join(backupRoot, "reinstall-"));
    // A parent conflict owns all its descendants. Preserve the path itself,
    // including a symlink. Copy all originals before removing any; the instance
    // and target may be on different filesystems.
    fs.writeFileSync(nodePath.join(backupPath, "RESTORE.json"), JSON.stringify({ targetRoot, paths: roots }, null, 2));
    for (const rel of roots) {
      const dest = nodePath.join(backupPath, "files", rel);
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
      try { fs.cpSync(nodePath.join(targetRoot, rel), dest, { recursive: true, dereference: false, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false }); }
      catch (error) {
        throw new Error(`Could not preserve target path ${rel}: ${(error as Error).message}. Originals were kept; partial backup is at ${backupPath}.`);
      }
    }
  }

  try {
    for (const rel of roots) fs.rmSync(nodePath.join(targetRoot, rel), { recursive: true });
    for (const rel of files) {
      const dest = nodePath.join(targetRoot, rel);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
      fs.copyFileSync(nodePath.join(extractedDir, rel), dest);
    }
  } catch (error) {
    throw new Error(`Bundle files may have been written to ${targetRoot}: ${(error as Error).message}.${backupPath ? ` Original files are preserved at ${backupPath}; see RESTORE.json.` : ""}`);
  }
  return { ok: true, ...(backupPath ? { backupPath } : {}) };
}
