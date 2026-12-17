// Rig Context / Composable Context Injection v0 (PL-014) — library
// service.
//
// Walks the configured discovery roots, parses each pack's
// manifest.yaml, and emits ContextPackEntry records ready for the
// daemon HTTP routes + UI library + send mechanism. Workspace-surface
// reconciliation: the operator's filesystem edit always wins on next
// scan() (matches PL-004 Phase D's contract for workflow_specs).

import { extname, join, normalize, relative, resolve, sep } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { parseAddress } from "../markdown-address.js";
import type { Clock } from "../time-values.js";
import { assemblePlainFiles, type PlainFileAssembly } from "./bundle-assembler.js";
import type { ContextPackShelf } from "./context-pack-ports.js";
import { formatEscapingLibraryAtomGuidance, isPathWithinRoot } from "./pack-containment.js";
import { parseSourceRef } from "./profile-source-resolver.js";
import { assertSafePackRef } from "./ref-safety.js";
import { parseManifest } from "./manifest-parser.js";
import { estimateTokensFromBytes } from "./token-estimate.js";
import {
  ContextPackError,
  type ContextPackEntry,
  type ContextPackEntryFile,
  type ContextPackSourceType,
} from "./context-pack-types.js";

export interface ContextPackLibraryRoot {
  /** Absolute path to a discovery root. Slice-03 Atom 2: a pack is any
   *  NESTED directory containing manifest.yaml; its ref is the relative
   *  path from this root (spec §2 path-like refs, e.g.
   *  `packs/compaction-restore`). */
  path: string;
  sourceType: ContextPackSourceType;
}

export interface ContextPackLibraryOpts {
  roots: ContextPackLibraryRoot[];
  /** Where packs live on disk (workspaces-egy6.1 S3): the only way this service reaches the file system. */
  shelf: ContextPackShelf;
  /** Wall clock used when file mtime is unavailable. */
  clock: Clock;
}

export interface ComposeContextPackSource {
  /** Absolute source path, resolved by the local CLI caller. */
  path: string;
  /** Original caller spelling retained as YAML-serialized provenance. */
  label: string;
}

export interface ComposeContextPackResult extends PlainFileAssembly {
  ref: string;
  entry: ContextPackEntry;
}

export interface EscapingLibraryAtom {
  packRef: string;
  sourceType: ContextPackSourceType;
  packPath: string;
  packRealPath: string;
  atomId: string;
  address: string;
  relativePath: string;
  nominalPath: string;
  resolvedTarget: string;
}

export interface EscapingPackFile {
  packRef: string;
  sourceType: ContextPackSourceType;
  packPath: string;
  packRealPath: string;
  relativePath: string;
  nominalPath: string;
  resolvedTarget: string;
}

export interface EscapingAtomAuditRoot {
  path: string;
  sourceType: ContextPackSourceType;
  exists: boolean;
}

export interface EscapingAtomAudit {
  roots: EscapingAtomAuditRoot[];
  scannedPacks: number;
  scannedAtoms: number;
  scannedFiles: number;
  escapingAtomCount: number;
  escapingFileCount: number;
  escapingCount: number;
  escapingAtoms: EscapingLibraryAtom[];
  escapingFiles: EscapingPackFile[];
  errors: { source: string; error: string }[];
}

/** Stable opaque id = `context-pack:<ref>` (Slice-03 Atom 5). The path-like ref
 *  IS the identity, so the id is unique per pack — two refs that share a manifest
 *  name+version no longer collide — and it keeps the `context-pack:` prefix the
 *  UI's library-review dispatch keys on. Colon-id name:version addressing/parsing
 *  was removed with the legacy index; resolution is by-ref only. */
export function contextPackId(ref: string): string {
  return `context-pack:${ref}`;
}

export { estimateTokensFromBytes } from "./token-estimate.js";

export class ContextPackLibraryService {
  /** Slice-03 Atom 2 (guard correction b74e4576): the PRIMARY index — the
   *  normalized safe path-like ref IS the pack identity (spec §2 "refs are
   *  the contract"). getByRef/list/scan().count all observe THIS map; same
   *  ref across roots is last-root-wins here, so precedence holds everywhere
   *  (one row, one count, one resolution). Distinct refs with identical
   *  manifest name/version are independent entries by construction. */
  private entriesByRef: Map<string, ContextPackEntry> = new Map();
  private readonly roots: ContextPackLibraryRoot[];
  private readonly shelf: ContextPackShelf;
  private readonly clock: Clock;

  constructor(opts: ContextPackLibraryOpts) {
    this.roots = opts.roots;
    this.shelf = opts.shelf;
    this.clock = opts.clock;
  }

  /** Slice-03 Atom 2 — recursive path-addressed discovery: walk a root and
   *  return every NESTED dir containing manifest.yaml, with its path-like
   *  ref. Packs are LEAVES: a manifest-bearing dir's subtree belongs to that
   *  pack, so discovery does not descend below it (a nested manifest would
   *  make the outer pack's files ambiguous). Symlinked dirs are never
   *  traversed (dirent.isDirectory() is lstat-shaped — the pre-Atom-2
   *  semantics, carried into the recursion). */
  private discoverPackDirs(rootPath: string): { packDir: string; ref: string }[] {
    const found: { packDir: string; ref: string }[] = [];
    const walk = (dir: string): void => {
      for (const name of this.shelf.subdirectoryNames(dir)) {
        // Installer staging stays on the library filesystem for atomic rename.
        // This reserved prefix cannot be a valid pack ref; never scan its partial tree.
        if (name.startsWith(".tmp-add-")) continue;
        const child = join(dir, name);
        if (this.shelf.hasManifest(child)) {
          found.push({ packDir: child, ref: relative(rootPath, child).split(sep).join("/") });
        } else {
          walk(child);
        }
      }
    };
    if (this.shelf.rootExists(rootPath)) walk(rootPath);
    return found;
  }

  /** Re-walk all roots, replace the in-memory index, return a count. */
  scan(): { count: number; errors: { source: string; error: string }[] } {
    const nextByRef: Map<string, ContextPackEntry> = new Map();
    const claimedPackDirs: Set<string> = new Set();
    const errors: { source: string; error: string }[] = [];

    for (const root of this.roots) {
      // Invariant (workspaces-ijg2): a library root names one folder. A root the OS walks to one place and a join reads as
      // another would index, and let rm remove, packs outside the root's OS location; it is refused whole, naming both.
      const place = this.shelf.rootPlace(root.path);
      if (place.kind === "two") {
        errors.push({ source: root.path, error: `library root ${root.path} names two folders: ${place.lexical} read lexically and ${place.osResolved} as the OS walks it; nothing under it is indexed` });
        continue;
      }
      if (place.kind === "unknowable") {
        errors.push({ source: root.path, error: `library root ${root.path} cannot be resolved as the OS would (${place.reason}); nothing under it is indexed` });
        continue;
      }
      for (const { packDir, ref } of this.discoverPackDirs(root.path)) {
        // Overlapping roots share one address space. The first configured root
        // owns each physical pack, so a nested root cannot give that pack a
        // second ref or shadow a different pack already using that ref.
        // A pack that disappears or becomes unreadable mid-scan keeps its plain path and meets the ordinary read/error path below.
        const physicalPackDir = this.shelf.physicalLocation(packDir) ?? resolve(packDir);
        if (claimedPackDirs.has(physicalPackDir)) continue;
        claimedPackDirs.add(physicalPackDir);
        // DISCOVERY trust boundary (Atom 2): every discovered ref passes the
        // sealed per-segment contract; an unsafe on-disk ref is a STRUCTURED,
        // FAIL-VISIBLE error and the pack is skipped — never indexed.
        try {
          assertSafePackRef(ref);
        } catch (err) {
          errors.push({ source: packDir, error: (err as Error).message });
          continue;
        }
        try {
          const entry = this.readPackEntry(packDir, join(packDir, "manifest.yaml"), root, ref);
          // PRIMARY identity = the ref. Same ref across roots: last root wins
          // (workspace > user_file > builtin in the startup-configured discovery
          // order), so list/count/resolve agree. Distinct refs never collide,
          // whatever their manifests say.
          nextByRef.set(ref, entry);
        } catch (err) {
          errors.push({
            source: packDir,
            error: err instanceof ContextPackError
              ? `${err.code}: ${err.message}`
              : (err as Error).message,
          });
        }
      }
    }
    this.entriesByRef = nextByRef;
    return { count: nextByRef.size, errors };
  }

  /** Slice-03 Atom 2 — RESOLVE trust boundary: get a pack by its path-like
   *  ref. An unsafe ref is a structured, fail-visible error BEFORE any
   *  lookup; a safe-but-absent ref is an honest null. */
  getByRef(ref: string): ContextPackEntry | null {
    try {
      assertSafePackRef(ref);
    } catch (err) {
      throw new ContextPackError("unsafe_ref", (err as Error).message, { ref });
    }
    return this.entriesByRef.get(ref) ?? null;
  }

  /** Slice-03 Atom 4 — DELETE trust boundary: remove a pack by its path-like
   *  ref. Safety ordering mirrors getByRef/compose: an unsafe ref is a
   *  structured, fail-visible error BEFORE any filesystem op; a safe-but-absent
   *  ref is an honest pack_not_found; a shipped `builtin` pack is REFUSED — rm
   *  mirrors add's operator-writable contract (add only ever writes into the
   *  user_file root, and rm never rmSyncs shipped assets under the package
   *  directory). On success the pack directory is deleted and a re-scan makes
   *  the ref stop resolving (durable removal). */
  removeByRef(ref: string): { removed: boolean; ref: string; removedPath: string } {
    try {
      assertSafePackRef(ref);
    } catch (err) {
      throw new ContextPackError("unsafe_ref", (err as Error).message, { ref });
    }
    const entry = this.entriesByRef.get(ref);
    if (!entry) {
      throw new ContextPackError("pack_not_found", `context pack ref '${ref}' not found in the library`, { ref });
    }
    if (entry.sourceType === "builtin") {
      throw new ContextPackError(
        "pack_not_removable",
        `context pack ref '${ref}' is a shipped builtin pack and cannot be removed`,
        { ref, sourceType: entry.sourceType },
      );
    }
    const removedPath = entry.sourcePath;
    this.shelf.removePack(removedPath);
    this.scan();
    return { removed: true, ref, removedPath };
  }

  list(): ContextPackEntry[] {
    // primary-ref-index view: one row per ref; ref is the deterministic
    // tiebreaker for identical manifest name/version
    return Array.from(this.entriesByRef.values()).sort(
      (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version) || a.relativePath.localeCompare(b.relativePath),
    );
  }


  /**
   * Atom 3: compose named files into one durable path-ref pack.
   *
   * Safety ordering is load-bearing: validate the ref first; reject every
   * existing/hidden/unsafe namespace and preflight every source before the
   * first mutation. Members are written before manifest.yaml, so discovery
   * can never observe a partial pack. A failed write removes the new target.
   */
  composeFromFiles(opts: {
    outRef: string;
    sources: ComposeContextPackSource[];
  }): ComposeContextPackResult {
    // FIRST trust-boundary operation: the sealed Atom-1 validator.
    try {
      assertSafePackRef(opts.outRef);
    } catch (err) {
      throw new ContextPackError("unsafe_ref", (err as Error).message, { ref: opts.outRef });
    }

    if (opts.sources.length === 0) {
      throw new ContextPackError(
        "missing_files",
        "context composition requires at least one --from file",
        { missingFiles: [] },
      );
    }

    // Complete source preflight precedes every output/store conflict check.
    const missingFiles = opts.sources
      .filter((source) => !this.shelf.sourceExists(source.path))
      .map((source) => source.path);
    if (missingFiles.length > 0) {
      throw new ContextPackError(
        "missing_files",
        `context composition source file(s) not found: ${missingFiles.join(", ")}`,
        { missingFiles },
      );
    }

    const allowedSuffixes = new Set([".md", ".markdown", ".yaml", ".yml", ".txt"]);
    const members = opts.sources.map((source, index) => {
      const read = this.shelf.readSource(source.path);
      if (read.kind === "failed") {
        throw new ContextPackError(
          "file_read_failed",
          `failed to read composition source ${source.path}: ${read.message}`,
          { path: source.path },
        );
      }
      const content = read.content;
      const candidateSuffix = extname(source.label).toLowerCase();
      const suffix = allowedSuffixes.has(candidateSuffix) ? candidateSuffix : ".txt";
      return {
        path: `source-${String(index + 1).padStart(4, "0")}${suffix}`,
        label: source.label,
        content,
      };
    });

    const writeRoot = this.roots.find((root) => root.sourceType === "user_file");
    if (!writeRoot) {
      throw new ContextPackError(
        "store_unavailable",
        "context pack composition requires a writable user_file store root",
      );
    }

    // Refresh before checking so the exact ref is rejected in ANY root, not
    // merely at the user target path. This preserves Atom-2 precedence truth.
    this.scan();
    if (this.entriesByRef.has(opts.outRef)) {
      throw new ContextPackError(
        "pack_exists",
        `context pack ref '${opts.outRef}' already exists in the library`,
        { ref: opts.outRef },
      );
    }

    const segments = opts.outRef.split("/");
    const targetDir = join(writeRoot.path, ...segments);
    // The shelf sees dangling symlinks too; any physical exact target is a
    // conflict and is never overwritten or merged.
    if (this.shelf.placementOf(targetDir) === "taken") {
      throw new ContextPackError(
        "pack_exists",
        `context pack target '${targetDir}' already exists`,
        { ref: opts.outRef, targetDir },
      );
    }

    // Atom-2 treats manifest-bearing dirs as leaves. Reject an undiscoverable
    // child, and reject symlink/non-directory namespace segments before any
    // mkdir can follow them.
    let cursor = writeRoot.path;
    for (const segment of segments.slice(0, -1)) {
      cursor = join(cursor, segment);
      const segmentKind = this.shelf.namespaceSegment(cursor);
      if (segmentKind === "absent") break;
      if (segmentKind === "link-or-other") {
        throw new ContextPackError(
          "unsafe_ref_namespace",
          `context pack ref '${opts.outRef}' crosses a symlink or non-directory namespace segment '${cursor}'`,
          { ref: opts.outRef, segmentPath: cursor },
        );
      }
      if (this.shelf.hasManifest(cursor)) {
        throw new ContextPackError(
          "pack_ref_below_pack",
          `context pack ref '${opts.outRef}' is below existing pack leaf '${cursor}'`,
          { ref: opts.outRef, ancestor: cursor },
        );
      }
    }

    const name = segments.at(-1);
    if (name === undefined) {
      throw new Error(`context pack ref '${opts.outRef}' has no name segment`);
    }
    // OPR.0.5.6.10 — compose stamps a FIXED `mission` class (desk ruling on
    // qitem-20260828092429-d2f94323: true of every current compose consumer;
    // a caller-supplied taxonomy is DEFERRED to slice 08, where the second
    // consumer earns the option's existence). The emission must satisfy the
    // parser this service itself scans with, or compose rejects its own output.
    const manifest = stringifyYaml({
      name,
      version: "1",
      purpose: `Composed from ${String(members.length)} ordered files`,
      taxonomy: "mission",
      files: members.map((member) => ({
        path: member.path,
        role: "source",
        summary: member.label,
      })),
    });

    const placed = this.shelf.placePack(targetDir, {
      members: members.map((member) => ({ relativePath: member.path, content: member.content })),
      manifestText: manifest,
    });
    if (placed.kind === "exists") {
      throw new ContextPackError(
        "pack_exists",
        `context pack target '${targetDir}' already exists`,
        { ref: opts.outRef, targetDir },
      );
    }
    if (placed.kind === "failed") {
      throw new ContextPackError(
        "pack_write_failed",
        `failed to write context pack '${opts.outRef}': ${placed.error.message}`,
        { ref: opts.outRef, targetDir },
      );
    }

    this.scan();
    const entry = this.entriesByRef.get(opts.outRef);
    if (entry?.sourcePath !== targetDir) {
      this.shelf.removePack(targetDir);
      this.scan();
      throw new ContextPackError(
        "pack_write_failed",
        `composed context pack '${opts.outRef}' was not discoverable at its durable ref`,
        { ref: opts.outRef, targetDir },
      );
    }

    const assembled = assemblePlainFiles({
      files: members.map((member) => ({
        path: member.path,
        content: member.content.toString("utf-8"),
      })),
    });
    return { ref: opts.outRef, entry, ...assembled };
  }

  /** A pack file's text, read through the shelf; thrown when it cannot be read. */
  readPackFileText(path: string): string {
    return this.shelf.readFileText(path);
  }

  /** Read a pack member file after proving its physical path stays inside `packEntry.sourcePath` (workspaces-h07j). */
  readPackFile(packEntry: ContextPackEntry, absolutePath: string): string {
    const relPath = relative(packEntry.sourcePath, absolutePath);
    this.assertPhysicalContainment(packEntry.id, packEntry.relativePath, packEntry.sourcePath, relPath, absolutePath);
    return this.shelf.readFileText(absolutePath);
  }

  /** The pack's manifest text, read through the shelf after proving containment; thrown when it cannot be read. */
  readPackManifestText(packEntry: ContextPackEntry): string {
    const manifestPath = join(packEntry.sourcePath, "manifest.yaml");
    this.assertPhysicalContainment(packEntry.id, packEntry.relativePath, packEntry.sourcePath, "manifest.yaml", manifestPath);
    return this.shelf.readManifestText(packEntry.sourcePath);
  }

  /** Resolve the absolute file path for a pack entry's file, with both lexical
   *  and physical (realpath) containment checks that prevent path-traversal or
   *  escaping symlinks from leaving the pack directory (workspaces-h07j). */
  resolveFileWithinPack(packEntry: ContextPackEntry, relPath: string): string {
    if (relPath.split(/[\\/]/).includes("..") || relPath.startsWith("/")) {
      throw new ContextPackError(
        "file_outside_pack",
        `relative path '${relPath}' must be inside the pack directory (no '..' segments, no leading '/')`,
        { packId: packEntry.id, relPath },
      );
    }
    const abs = normalize(join(packEntry.sourcePath, relPath));
    if (!isPathWithinRoot(packEntry.sourcePath, abs)) {
      throw new ContextPackError(
        "file_outside_pack",
        `resolved path '${abs}' falls outside pack '${packEntry.sourcePath}'`,
        { packId: packEntry.id, relPath, resolved: abs },
      );
    }
    this.assertPhysicalContainment(packEntry.id, packEntry.relativePath, packEntry.sourcePath, relPath, abs);
    return abs;
  }

  /**
   * Read-only dry count of library atoms and declared pack files whose resolved
   * physical path escapes their pack directory (workspaces-h07j). Never reads
   * atom/member file bytes and never mutates disk or the in-memory index.
   */
  auditEscapingAtoms(): EscapingAtomAudit {
    const rootsSummary: EscapingAtomAuditRoot[] = [];
    const claimedPackDirs: Set<string> = new Set();
    const escapingAtoms: EscapingLibraryAtom[] = [];
    const escapingFiles: EscapingPackFile[] = [];
    const errors: { source: string; error: string }[] = [];
    let scannedPacks = 0;
    let scannedAtoms = 0;
    let scannedFiles = 0;

    for (const root of this.roots) {
      const exists = this.shelf.rootExists(root.path);
      rootsSummary.push({ path: root.path, sourceType: root.sourceType, exists });
      const place = this.shelf.rootPlace(root.path);
      if (place.kind === "two") {
        errors.push({ source: root.path, error: `library root ${root.path} names two folders: ${place.lexical} read lexically and ${place.osResolved} as the OS walks it` });
        continue;
      }
      if (place.kind === "unknowable") {
        errors.push({ source: root.path, error: `library root ${root.path} cannot be resolved as the OS would (${place.reason})` });
        continue;
      }
      for (const { packDir, ref } of this.discoverPackDirs(root.path)) {
        const physicalPackDir = this.shelf.physicalLocation(packDir);
        const claimKey = physicalPackDir ?? resolve(packDir);
        if (claimedPackDirs.has(claimKey)) continue;
        claimedPackDirs.add(claimKey);
        try {
          assertSafePackRef(ref);
        } catch (err) {
          errors.push({ source: packDir, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        scannedPacks += 1;
        if (physicalPackDir === null) {
          errors.push({ source: packDir, error: `pack directory '${packDir}' physical location cannot be resolved` });
          continue;
        }
        const manifestPath = join(packDir, "manifest.yaml");
        const realManifest = this.shelf.physicalLocation(manifestPath);
        if (realManifest !== null && !isPathWithinRoot(physicalPackDir, realManifest)) {
          escapingFiles.push({
            packRef: ref,
            sourceType: root.sourceType,
            packPath: packDir,
            packRealPath: physicalPackDir,
            relativePath: "manifest.yaml",
            nominalPath: manifestPath,
            resolvedTarget: realManifest,
          });
          continue;
        }
        let manifest;
        try {
          const raw = this.shelf.readManifestText(packDir);
          manifest = parseManifest(raw, manifestPath);
        } catch (err) {
          errors.push({
            source: packDir,
            error: err instanceof ContextPackError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        for (const mf of manifest.files) {
          scannedFiles += 1;
          const nominalPath = normalize(join(packDir, mf.path));
          const realTarget = this.shelf.physicalLocation(nominalPath);
          if (realTarget !== null && !isPathWithinRoot(physicalPackDir, realTarget)) {
            escapingFiles.push({
              packRef: ref,
              sourceType: root.sourceType,
              packPath: packDir,
              packRealPath: physicalPackDir,
              relativePath: mf.path,
              nominalPath,
              resolvedTarget: realTarget,
            });
          }
        }
        for (const atom of manifest.atoms ?? []) {
          let parsedRef: ReturnType<typeof parseSourceRef>;
          try {
            parsedRef = parseSourceRef(parseAddress(atom.address).ref);
          } catch (err) {
            errors.push({
              source: `${packDir}#${atom.id}`,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
          if (parsedRef.kind !== "library") continue;
          scannedAtoms += 1;
          const nominalPath = normalize(join(packDir, parsedRef.rel));
          const realTarget = this.shelf.physicalLocation(nominalPath);
          if (realTarget !== null && !isPathWithinRoot(physicalPackDir, realTarget)) {
            escapingAtoms.push({
              packRef: ref,
              sourceType: root.sourceType,
              packPath: packDir,
              packRealPath: physicalPackDir,
              atomId: atom.id,
              address: atom.address,
              relativePath: parsedRef.rel,
              nominalPath,
              resolvedTarget: realTarget,
            });
          }
        }
      }
    }

    return {
      roots: rootsSummary,
      scannedPacks,
      scannedAtoms,
      scannedFiles,
      escapingAtomCount: escapingAtoms.length,
      escapingFileCount: escapingFiles.length,
      escapingCount: escapingAtoms.length + escapingFiles.length,
      escapingAtoms,
      escapingFiles,
      errors,
    };
  }

  private assertPhysicalContainment(
    packId: string,
    packRef: string,
    packDir: string,
    relPath: string,
    absolutePath: string,
  ): void {
    const realPack = this.shelf.physicalLocation(packDir);
    if (realPack === null) {
      throw new ContextPackError(
        "file_outside_pack",
        `pack '${packRef}' directory '${packDir}' physical location cannot be resolved — refusing to read '${relPath}' without proven pack containment`,
        { packId, packRef, relPath, nominalPath: absolutePath },
      );
    }
    const realFile = this.shelf.physicalLocation(absolutePath);
    if (realFile === null) {
      const entry = this.shelf.entryAt(absolutePath);
      if (entry === "absent") {
        throw new ContextPackError(
          "file_read_failed",
          `pack '${packRef}' file '${relPath}' does not exist at '${absolutePath}'`,
          { packId, packRef, relPath, nominalPath: absolutePath },
        );
      }
      if (entry === "link-to-nothing") {
        throw new ContextPackError(
          "file_read_failed",
          `pack '${packRef}' file '${relPath}' is a DANGLING symlink: '${absolutePath}' exists but its target does not`,
          { packId, packRef, relPath, nominalPath: absolutePath },
        );
      }
      throw new ContextPackError(
        "file_outside_pack",
        `pack '${packRef}' file '${relPath}' physical location cannot be resolved — refusing to read '${absolutePath}' without proven pack containment`,
        { packId, packRef, relPath, nominalPath: absolutePath },
      );
    }
    if (!isPathWithinRoot(realPack, realFile)) {
      throw new ContextPackError(
        "file_outside_pack",
        formatEscapingLibraryAtomGuidance({
          atomLabel: `pack '${packRef}' file '${relPath}'`,
          nominalPath: absolutePath,
          packRealPath: realPack,
          targetRealPath: realFile,
        }),
        { packId, packRef, relPath, nominalPath: absolutePath, realPath: realFile, packRealPath: realPack },
      );
    }
  }

  private readPackEntry(
    packDir: string,
    manifestPath: string,
    root: ContextPackLibraryRoot,
    ref: string,
  ): ContextPackEntry {
    this.assertPhysicalContainment(contextPackId(ref), ref, packDir, "manifest.yaml", manifestPath);
    const raw = this.shelf.readManifestText(packDir);
    const manifest = parseManifest(raw, manifestPath);

    // An unreadable manifest stat falls back to 0.
    let mostRecentMtime = this.shelf.factsOf(manifestPath)?.modifiedMs ?? 0;

    const files: ContextPackEntryFile[] = manifest.files.map((mf) => {
      const abs = join(packDir, mf.path);
      const facts = this.shelf.factsOf(abs);
      const bytes = facts?.sizeBytes ?? null;
      const mtime = facts?.modifiedMs ?? 0;
      if (mtime > mostRecentMtime) mostRecentMtime = mtime;
      return {
        path: mf.path,
        role: mf.role,
        summary: mf.summary ?? null,
        absolutePath: bytes === null ? null : abs,
        bytes,
        estimatedTokens: bytes === null ? null : estimateTokensFromBytes(bytes),
      };
    });

    const derivedEstimatedTokens = files.reduce((acc, f) => acc + (f.estimatedTokens ?? 0), 0);

    return {
      // id and relativePath share ONE source of truth: the discovered path-like
      // ref (posix-joined). The id is `context-pack:<ref>` — opaque, unique.
      id: contextPackId(ref),
      kind: "context-pack",
      name: manifest.name,
      version: manifest.version,
      purpose: manifest.purpose ?? null,
      taxonomy: manifest.taxonomy,
      sourceType: root.sourceType,
      sourcePath: packDir,
      relativePath: ref,
      updatedAt: mostRecentMtime !== 0 ? new Date(mostRecentMtime).toISOString() : this.clock.now(),
      manifestEstimatedTokens: typeof manifest.estimatedTokens === "number" ? manifest.estimatedTokens : null,
      derivedEstimatedTokens,
      files,
    };
  }
}
