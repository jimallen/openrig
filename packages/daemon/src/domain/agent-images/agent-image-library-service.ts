// Fork Primitive + Starter Agent Images v0 (PL-016) — library service.
//
// Walks discovery roots, parses each image's manifest.yaml + stats.json,
// and emits AgentImageEntry records for daemon HTTP routes + UI library
// + CLI verb family. Mirrors ContextPackLibraryService (PL-014) in
// shape; differences:
//   - sourceResumeToken passes through to consumers (the instantiator
//     consumes it; the operator-facing surfaces redact it)
//   - stats.json is a separate file (mutable; updated atomically on
//     fork-count increment)
//   - .pinned sentinel file pins an image from prune
//
// Storage filesystem-canonical at ~/.openrig/agent-images/<name>/ +
// workspace-local .openrig/agent-images/<name>/. NO new SQLite tables.

import { basename, join, relative } from "node:path";
import type { AgentImageShelf, SpecLibrarySource } from "./agent-image-ports.js";
import { evaluateProtection, type ImageProtectionStatus } from "./evidence-guard.js";
import { parseAgentImageManifest } from "./manifest-parser.js";
import {
  AgentImageError,
  type AgentImageEntry,
  type AgentImageEntryFile,
  type AgentImageManifest,
  type AgentImageSourceType,
  type AgentImageStats,
} from "./agent-image-types.js";

export interface AgentImageLibraryRoot {
  /** Absolute path to a directory whose immediate children are image dirs. */
  path: string;
  sourceType: AgentImageSourceType;
}

/**
 * workspaces-p646: which library root an operation means, by the root's configured path. An id more than one root holds names no one
 * image; only an id plus its root does.
 */
export interface ImageRootChoice {
  root?: string;
}

export interface AgentImageLibraryOpts {
  roots: AgentImageLibraryRoot[];
  /** Where the images are stored; the composition root wires the node adapter. */
  shelf: AgentImageShelf;
}

/** Evidence read through the spec-library port when an image may be removed. */
export interface ImageRemovalEvidence {
  specRoots: readonly string[];
  specLibrary: SpecLibrarySource;
}

export interface ImageDiscardDecision extends ImageRemovalEvidence {
  force: boolean;
}

export interface ImagePruneDecision extends ImageDiscardDecision {
  dryRun: boolean;
}

/** A capability minted only after this library installed a new image. A path alone never grants cleanup authority. */
export interface PendingImageInstall {
  readonly imagePath: string;
}

/** Stable id format: agent-image:<name>:<version> (parallel to context-pack:). */
export function agentImageId(name: string, version: string): string {
  return `agent-image:${name}:${version}`;
}

export function parseAgentImageId(id: string): { name: string; version: string } | null {
  if (!id.startsWith("agent-image:")) return null;
  const rest = id.slice("agent-image:".length);
  const last = rest.lastIndexOf(":");
  if (last === -1) return null;
  return { name: rest.slice(0, last), version: rest.slice(last + 1) };
}

import { estimateTokensFromBytes } from "../context-packs/ports.js";
export { estimateTokensFromBytes };

const STATS_FILENAME = "stats.json";

const DEFAULT_STATS: AgentImageStats = {
  forkCount: 0,
  lastUsedAt: null,
  estimatedSizeBytes: 0,
  lineage: [],
};

/**
 * Invariant (workspaces-p646): an id names an image only when exactly one library root holds it, or when the caller names the root.
 * Every operation that takes an id refuses any other id (image_ambiguous or image_not_found) and touches nothing: none picks a root.
 * An operation that changes an image, or launches from one, reads the roots as they are at that moment, never an earlier scan.
 */
export class AgentImageLibraryService {
  /** Every image in every root, in discovery order: two roots may hold the same id, and both are kept. */
  private images: AgentImageEntry[] = [];
  private readonly roots: AgentImageLibraryRoot[];
  private readonly shelf: AgentImageShelf;
  private readonly pendingInstalls: WeakMap<PendingImageInstall, string> = new WeakMap();

  constructor(opts: AgentImageLibraryOpts) {
    this.roots = opts.roots;
    this.shelf = opts.shelf;
  }

  getRoots(): readonly AgentImageLibraryRoot[] {
    return this.roots;
  }

  /** Refuse a capture that would make its name/version ambiguous across library roots. */
  assertCaptureUnambiguous(name: string, version: string, targetRoot: string): void {
    if (!this.roots.some((root) => root.path === targetRoot)) throw new Error("snapshot target is not a configured image library root");
    this.scan();
    const id = agentImageId(name, version);
    const otherRoots = this.images.filter((image) => image.id === id && image.libraryRoot !== targetRoot).map((image) => image.libraryRoot);
    if (otherRoots.length > 0) {
      const roots = [...new Set([targetRoot, ...otherRoots])];
      throw new AgentImageError("image_ambiguous", `agent image '${id}' would be held by ${String(roots.length)} library roots (${roots.join(", ")}); nothing was created. Choose another image name or version.`, { id, roots });
    }
  }

  scan(): { count: number; errors: { source: string; error: string }[] } {
    const next: AgentImageEntry[] = [];
    const errors: { source: string; error: string }[] = [];
    for (const root of this.roots) {
      for (const name of this.shelf.imageDirectoryNames(root.path)) {
        const imageDir = join(root.path, name);
        if (!this.shelf.hasManifest(imageDir)) continue;
        try {
          next.push(this.readImageEntry(imageDir, join(imageDir, "manifest.yaml"), root));
        } catch (err) {
          errors.push({
            source: imageDir,
            error: err instanceof AgentImageError ? `${err.code}: ${err.message}` : (err as Error).message,
          });
        }
      }
    }
    this.images = next;
    return { count: next.length, errors };
  }

  /** Every image, every copy of a shared id included, each with its own libraryRoot. */
  list(): AgentImageEntry[] {
    return [...this.images].sort((a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version) || a.libraryRoot.localeCompare(b.libraryRoot),
    );
  }

  /** The image an id names, from the last scan; null when none does; image_ambiguous when more than one root holds it and no root is given. */
  get(id: string, choice: ImageRootChoice = {}): AgentImageEntry | null {
    return this.named(id, choice);
  }

  getByNameVersion(name: string, version: string, choice: ImageRootChoice = {}): AgentImageEntry | null {
    return this.named(agentImageId(name, version), choice);
  }

  /** The image to launch from: read from the roots as they are now (see the invariant); null when none holds it. */
  currentImage(name: string, version: string, choice: ImageRootChoice = {}): AgentImageEntry | null {
    this.scan();
    return this.named(agentImageId(name, version), choice);
  }

  private named(id: string, choice: ImageRootChoice): AgentImageEntry | null {
    const holders = this.images.filter((e) => e.id === id && (choice.root === undefined || e.libraryRoot === choice.root));
    if (holders.length > 1) {
      const roots = holders.map((e) => e.libraryRoot);
      throw new AgentImageError(
        "image_ambiguous",
        `agent image '${id}' is held by ${String(holders.length)} library roots (${roots.join(", ")}); nothing was changed. Name the root, or remove or rename all but one copy.`,
        { id, roots, imageDirs: holders.map((e) => e.sourcePath) },
      );
    }
    return holders[0] ?? null;
  }

  /** The one image an id names in the roots as they are now, for an operation that changes it (see the invariant). */
  private exactEntry(id: string, choice: ImageRootChoice): AgentImageEntry {
    this.scan();
    const entry = this.named(id, choice);
    if (!entry) throw new AgentImageError("image_not_found", `agent image '${id}' not found${choice.root === undefined ? "" : ` in library root '${choice.root}'`}`);
    return entry;
  }

  /**
   * Atomically update stats.json — bump lastUsedAt always; increment
   * forkCount only when `incrementForkCount: true` (default true to
   * preserve back-compat with the first-shipped signature). Used by
   * the instantiator in two phases:
   *   1. Pre-launch (incrementForkCount: false): records the operator's
   *      INTENT to consume the image. lastUsedAt updates so the library
   *      view shows recent activity even when the launch ultimately
   *      fails — operators see "this image was tried" without conflating
   *      attempts with successful forks.
   *   2. Post-launch on success (incrementForkCount: true): increments
   *      forkCount only when startupResult.ok===true. Prior
   *      behavior incremented on intent regardless of outcome, which
   *      polluted forkCount with failed-launch noise.
   *
   * Best-effort: a stat-write failure surfaces as an AgentImageError but
   * does NOT abort the consumer (the image consumption path itself does
   * not depend on stats; the operator just loses fork-count visibility
   * on this consumption).
   *
   * The image is the one the id names in the roots as they are now, in `root` when given (workspaces-p646: the invariant above); a
   * shared id with no root is refused and no stats are written.
   *
   * Back-compat: legacy `recordConsumption(id, () => new Date())` form
   * still works — a positional function argument is treated as the
   * `now` clock with `incrementForkCount: true`.
   */
  recordConsumption(
    id: string,
    optsOrNow?: { incrementForkCount?: boolean; now?: () => Date; root?: string | undefined } | (() => Date),
  ): void {
    const opts = typeof optsOrNow === "function"
      ? { incrementForkCount: true, now: optsOrNow, choice: {} }
      : {
        incrementForkCount: optsOrNow?.incrementForkCount ?? true,
        now: optsOrNow?.now ?? (() => new Date()),
        choice: optsOrNow?.root === undefined ? {} : { root: optsOrNow.root },
      };
    const entry = this.exactEntry(id, opts.choice);
    const statsPath = join(entry.sourcePath, STATS_FILENAME);
    let current: Partial<AgentImageStats> = { ...entry.stats };
    try {
      const raw = this.shelf.readStatsText(entry.sourcePath);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as Partial<AgentImageStats>;
        current = { ...current, ...parsed };
      }
    } catch {
      // Malformed stats.json — fall through with the in-memory copy.
    }
    const next: AgentImageStats = {
      forkCount: (current.forkCount ?? 0) + (opts.incrementForkCount ? 1 : 0),
      lastUsedAt: opts.now().toISOString(),
      estimatedSizeBytes: current.estimatedSizeBytes ?? entry.stats.estimatedSizeBytes,
      lineage: current.lineage ?? entry.stats.lineage,
    };
    try {
      this.shelf.writeStatsText(entry.sourcePath, JSON.stringify(next, null, 2) + "\n");
    } catch (err) {
      throw new AgentImageError(
        "stats_write_failed",
        `failed to update stats.json for ${id}: ${(err as Error).message}`,
        { id, statsPath },
      );
    }
    // Mirror the new stats into the in-memory entry so subsequent reads
    // see the bumped fork-count without re-walking the filesystem.
    entry.stats = next;
  }

  /** Pin an image — creates a `.pinned` sentinel file inside the image directory. */
  pin(id: string, choice: ImageRootChoice = {}): void {
    const entry = this.exactEntry(id, choice);
    this.shelf.pin(entry.sourcePath, new Date().toISOString() + "\n");
    entry.pinned = true;
  }

  /** Unpin — removes the `.pinned` sentinel. */
  unpin(id: string, choice: ImageRootChoice = {}): void {
    const entry = this.exactEntry(id, choice);
    this.shelf.unpin(entry.sourcePath);
    entry.pinned = false;
  }

  /** Remove only an evictable image, unless the caller explicitly overrides protection. */
  discard(id: string, choice: ImageRootChoice, decision: ImageDiscardDecision): void {
    const entry = this.exactEntry(id, choice);
    if (!decision.force) {
      const status = this.protectionStatuses(decision).find((candidate) => candidate.imageId === id);
      if (status?.protected) {
        throw new AgentImageError("image_referenced", `Agent image '${id}' is protected: ${status.reasons.join(", ")}. Use force=true to override.`,
          { reasons: status.reasons, references: status.references });
      }
    }
    this.shelf.discard(entry.sourcePath);
    this.scan();
  }

  /** List or remove the current evictable images; protection and force selection live here. */
  prune(decision: ImagePruneDecision):
    | { dryRun: true; protected: ImageProtectionStatus[]; evictable: { imageId: string; imageName: string; imageVersion: string }[] }
    | { dryRun: false; forced: boolean; deleted: string[]; errors: { imageId: string; error: string; message: string; details: Record<string, unknown> | null }[]; protected: ImageProtectionStatus[] } {
    const protections = this.protectionStatuses(decision);
    const protectedImages = protections.filter((status) => status.protected);
    const evictable = protections.filter((status) => !status.protected);
    if (decision.dryRun) {
      return { dryRun: true, protected: protectedImages,
        evictable: evictable.map((status) => ({ imageId: status.imageId, imageName: status.imageName, imageVersion: status.imageVersion })) };
    }
    const targets = decision.force ? protections : evictable;
    const deleted: string[] = [];
    const errors: { imageId: string; error: string; message: string; details: Record<string, unknown> | null }[] = [];
    const tried: Set<string> = new Set();
    for (const target of targets) {
      if (tried.has(target.imageId)) continue;
      tried.add(target.imageId);
      try {
        this.shelf.discard(this.exactEntry(target.imageId, {}).sourcePath);
        this.scan();
        deleted.push(target.imageId);
      } catch (error) {
        if (error instanceof AgentImageError && error.code === "image_not_found") continue;
        errors.push(error instanceof AgentImageError
          ? { imageId: target.imageId, error: error.code, message: error.message, details: error.details ?? null }
          : { imageId: target.imageId, error: (error as Error).message, message: (error as Error).message, details: null });
      }
    }
    this.scan();
    return { dryRun: false, forced: decision.force, deleted, errors, protected: decision.force ? [] : protectedImages };
  }

  private protectionStatuses(evidence: ImageRemovalEvidence): ImageProtectionStatus[] {
    this.scan();
    return evaluateProtection({ images: this.list(), specRoots: evidence.specRoots, specLibrary: evidence.specLibrary });
  }

  private pendingImageDir(receipt: PendingImageInstall): string {
    const dir = this.pendingInstalls.get(receipt);
    if (!dir) throw new AgentImageError("image_not_found", "not a pending image install in this library; nothing was changed");
    return dir;
  }

  /** Pin a new image while its fork is pending. A caller cannot name an older image by path. */
  pinPending(receipt: PendingImageInstall): void {
    const dir = this.pendingImageDir(receipt);
    if (!this.shelf.hasImageDirectory(dir)) throw new AgentImageError("image_not_found", `no image directory at '${dir}'`, { imageDir: dir });
    this.shelf.pin(dir, new Date().toISOString() + "\n");
    this.scan();
  }

  /** Unpin only the image this pending receipt installed. */
  unpinPending(receipt: PendingImageInstall): void {
    this.shelf.unpin(this.pendingImageDir(receipt));
    this.scan();
  }

  /** Roll back only a still-pending install; retain the receipt on failure so cleanup can be retried. */
  discardPending(receipt: PendingImageInstall): void {
    this.shelf.discard(this.pendingImageDir(receipt));
    this.pendingInstalls.delete(receipt);
    this.scan();
  }

  /** A retained image is no longer eligible for failed-fork cleanup. */
  commitPending(receipt: PendingImageInstall): void {
    this.pendingImageDir(receipt);
    this.pendingInstalls.delete(receipt);
  }

  private readImageEntry(
    imageDir: string,
    manifestPath: string,
    root: AgentImageLibraryRoot,
  ): AgentImageEntry {
    const raw = this.shelf.readManifestText(imageDir);
    const manifest = parseAgentImageManifest(raw, manifestPath);

    let mostRecentMtime = 0;
    let totalBytes = 0;
    const manifestFacts = this.shelf.factsOf(manifestPath);
    if (manifestFacts) {
      mostRecentMtime = manifestFacts.modifiedMs;
      totalBytes += manifestFacts.sizeBytes;
    }

    const files: AgentImageEntryFile[] = manifest.files.map((mf) => {
      const abs = join(imageDir, mf.path);
      let bytes: number | null = null;
      let mtime = 0;
      const facts = this.shelf.factsOf(abs);
      if (facts) {
        bytes = facts.sizeBytes;
        mtime = facts.modifiedMs;
        totalBytes += bytes;
      }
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

    // Read stats.json if present; default to empty stats.
    const statsPath = join(imageDir, STATS_FILENAME);
    let stats: AgentImageStats = { ...DEFAULT_STATS };
    const statRaw = this.shelf.readStatsText(imageDir);
    if (statRaw !== null) {
      try {
        const parsed = JSON.parse(statRaw) as Partial<AgentImageStats>;
        stats = {
          forkCount: typeof parsed.forkCount === "number" ? parsed.forkCount : 0,
          lastUsedAt: typeof parsed.lastUsedAt === "string" ? parsed.lastUsedAt : null,
          estimatedSizeBytes: typeof parsed.estimatedSizeBytes === "number" ? parsed.estimatedSizeBytes : totalBytes,
          lineage: Array.isArray(parsed.lineage) ? parsed.lineage.filter((l): l is string => typeof l === "string") : [],
        };
        const statsFacts = this.shelf.factsOf(statsPath);
        if (!statsFacts) throw new Error("stats unreadable");
        if (statsFacts.modifiedMs > mostRecentMtime) mostRecentMtime = statsFacts.modifiedMs;
      } catch {
        // Malformed stats — surface zero values; the daemon refresh
        // overwrites on next consumption.
      }
    }
    if (stats.estimatedSizeBytes === 0) stats.estimatedSizeBytes = totalBytes;
    if (stats.lineage.length === 0 && manifest.lineage) stats.lineage = [...manifest.lineage];

    const pinned = this.shelf.isPinned(imageDir);

    return {
      id: agentImageId(manifest.name, manifest.version),
      kind: "agent-image",
      name: manifest.name,
      version: manifest.version,
      runtime: manifest.runtime,
      sourceSeat: manifest.sourceSeat,
      sourceSessionId: manifest.sourceSessionId,
      sourceResumeToken: manifest.sourceResumeToken,
      // Surface sourceCwd verbatim from the manifest.
      // null when the manifest predates source_cwd support (back-compat).
      sourceCwd: manifest.sourceCwd ?? null,
      notes: manifest.notes ?? null,
      createdAt: manifest.createdAt,
      sourceType: root.sourceType,
      sourcePath: imageDir,
      libraryRoot: root.path,
      relativePath: relative(root.path, imageDir) || ".",
      updatedAt: new Date(mostRecentMtime || Date.now()).toISOString(),
      manifestEstimatedTokens: typeof manifest.estimatedTokens === "number" ? manifest.estimatedTokens : null,
      derivedEstimatedTokens,
      files,
      stats,
      lineage: stats.lineage,
      pinned,
    };
  }

  /** Install a new image in a configured root and mint its one pending cleanup capability. */
  installPending(targetRootPath: string, manifest: AgentImageManifest, fileContents: Map<string, string>): PendingImageInstall {
    const name = manifest.name;
    if (!this.roots.some((root) => root.path === targetRootPath) || name === "" || name === "." || name === ".." || name !== basename(name)) {
      throw new AgentImageError("image_not_found", "not an image directory in this library's roots; nothing was changed");
    }
    const imagePath = this.install(targetRootPath, manifest, fileContents);
    const receipt = Object.freeze({ imagePath });
    this.pendingInstalls.set(receipt, imagePath);
    return receipt;
  }

  /** Write a fresh manifest + empty stats.json + cwd-deltas (if any) to a new image directory. */
  install(
    targetRootPath: string,
    manifest: AgentImageManifest,
    fileContents: Map<string, string>,
  ): string {
    const targetDir = join(targetRootPath, manifest.name);
    if (this.shelf.hasImageDirectory(targetDir)) {
      throw new AgentImageError(
        "image_referenced",
        `agent image directory already exists at ${targetDir}; choose a different name or remove the existing dir`,
        { name: manifest.name, targetDir },
      );
    }
    for (const relPath of fileContents.keys()) {
      if (relPath.includes("..") || relPath.startsWith("/")) {
        throw new AgentImageError(
          "manifest_invalid",
          `install file path '${relPath}' must be relative inside the image (no '..', no leading '/')`,
        );
      }
    }
    // Emit manifest as YAML — write camelCase keys mapped to snake_case
    // for forward-compat with operator hand-edits.
    const yamlLines = [
      `name: ${quoteYamlString(manifest.name)}`,
      `version: ${quoteYamlString(manifest.version)}`,
      `runtime: ${quoteYamlString(manifest.runtime)}`,
      `source_seat: ${quoteYamlString(manifest.sourceSeat)}`,
      `source_session_id: ${quoteYamlString(manifest.sourceSessionId)}`,
      `source_resume_token: ${quoteYamlString(manifest.sourceResumeToken)}`,
      `created_at: ${quoteYamlString(manifest.createdAt)}`,
    ];
    // Persist sourceCwd to manifest YAML so the
    // Use-as-starter snippet can emit `cwd: <source_cwd>` from the
    // library entry. Omitted when capture-time cwd was unknown.
    if (manifest.sourceCwd) {
      yamlLines.push(`source_cwd: ${quoteYamlString(manifest.sourceCwd)}`);
    }
    if (manifest.notes !== undefined) {
      yamlLines.push(`notes: ${quoteYamlString(manifest.notes)}`);
    }
    if (typeof manifest.estimatedTokens === "number") yamlLines.push(`estimated_tokens: ${String(manifest.estimatedTokens)}`);
    if (manifest.lineage && manifest.lineage.length > 0) {
      yamlLines.push("lineage:");
      for (const l of manifest.lineage) yamlLines.push(`  - ${quoteYamlString(l)}`);
    }
    yamlLines.push("files:");
    for (const f of manifest.files) {
      yamlLines.push(`  - path: ${quoteYamlString(f.path)}`);
      yamlLines.push(`    role: ${quoteYamlString(f.role)}`);
      if (f.summary) yamlLines.push(`    summary: ${quoteYamlString(f.summary)}`);
    }
    // Empty stats — fork count starts at 0; lineage from manifest.
    const stats: AgentImageStats = {
      forkCount: 0,
      lastUsedAt: null,
      estimatedSizeBytes: 0,
      lineage: manifest.lineage ? [...manifest.lineage] : [],
    };
    const result = this.shelf.install(targetDir, {
      statsText: JSON.stringify(stats, null, 2) + "\n",
      members: Array.from(fileContents, ([relativePath, content]) => ({ relativePath, content })),
      // The scanner's discovery marker is published only after every member.
      manifestText: yamlLines.join("\n") + "\n",
    });
    if (result.kind === "exists") {
      throw new AgentImageError("image_referenced",
        `agent image directory already exists at ${targetDir}; choose a different name or remove the existing dir`,
        { name: manifest.name, targetDir });
    }
    if (result.kind === "failed") throw result.error;
    return targetDir;
  }
}

function quoteYamlString(s: string): string {
  // JSON string literals are valid YAML scalars and prevent implicit coercion.
  return JSON.stringify(s);
}
