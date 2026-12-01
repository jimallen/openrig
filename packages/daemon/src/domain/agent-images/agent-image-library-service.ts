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
import type { AgentImageShelf } from "./agent-image-ports.js";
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

export interface AgentImageLibraryOpts {
  roots: AgentImageLibraryRoot[];
  /** Where the images are stored; the composition root wires the node adapter. */
  shelf: AgentImageShelf;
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

export function estimateTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / 4);
}

const STATS_FILENAME = "stats.json";

const DEFAULT_STATS: AgentImageStats = {
  forkCount: 0,
  lastUsedAt: null,
  estimatedSizeBytes: 0,
  lineage: [],
};

export class AgentImageLibraryService {
  private entries = new Map<string, AgentImageEntry>();
  /** workspaces-p646: ids that more than one root holds, with every image directory holding each. Such an id names no one image. */
  private shared = new Map<string, string[]>();
  private readonly roots: AgentImageLibraryRoot[];
  private readonly shelf: AgentImageShelf;

  constructor(opts: AgentImageLibraryOpts) {
    this.roots = opts.roots;
    this.shelf = opts.shelf;
  }

  getRoots(): readonly AgentImageLibraryRoot[] {
    return this.roots;
  }

  scan(): { count: number; errors: Array<{ source: string; error: string }> } {
    const next = new Map<string, AgentImageEntry>();
    const holders = new Map<string, string[]>();
    const errors: Array<{ source: string; error: string }> = [];
    for (const root of this.roots) {
      for (const name of this.shelf.imageDirectoryNames(root.path)) {
        const imageDir = join(root.path, name);
        if (!this.shelf.hasManifest(imageDir)) continue;
        try {
          const entry = this.readImageEntry(imageDir, join(imageDir, "manifest.yaml"), root);
          // Last-wins on collision (workspace > user_file > builtin in
          // discovery order configured at startup).
          next.set(entry.id, entry);
          holders.set(entry.id, [...(holders.get(entry.id) ?? []), imageDir]);
        } catch (err) {
          errors.push({
            source: imageDir,
            error: err instanceof AgentImageError ? `${err.code}: ${err.message}` : (err as Error).message,
          });
        }
      }
    }
    this.entries = next;
    this.shared = new Map([...holders].filter(([, dirs]) => dirs.length > 1));
    return { count: next.size, errors };
  }

  list(): AgentImageEntry[] {
    return Array.from(this.entries.values()).sort((a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
    );
  }

  get(id: string): AgentImageEntry | null {
    return this.entries.get(id) ?? null;
  }

  getByNameVersion(name: string, version: string): AgentImageEntry | null {
    return this.entries.get(agentImageId(name, version)) ?? null;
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
   * Back-compat: legacy `recordConsumption(id, () => new Date())` form
   * still works — a positional function argument is treated as the
   * `now` clock with `incrementForkCount: true`.
   */
  recordConsumption(
    id: string,
    optsOrNow?: { incrementForkCount?: boolean; now?: () => Date } | (() => Date),
  ): void {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new AgentImageError("image_not_found", `agent image '${id}' not found in library`);
    }
    const opts = typeof optsOrNow === "function"
      ? { incrementForkCount: true, now: optsOrNow }
      : { incrementForkCount: optsOrNow?.incrementForkCount ?? true, now: optsOrNow?.now ?? (() => new Date()) };
    const statsPath = join(entry.sourcePath, STATS_FILENAME);
    let current: AgentImageStats = { ...entry.stats };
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

  /**
   * workspaces-p646: the one image an id names, for an operation that changes it. Entries are last-wins across roots, so an id more than
   * one root holds would name whichever root scanned last; such an id is refused (image_ambiguous) and nothing is touched.
   */
  private exactEntry(id: string): AgentImageEntry {
    const dirs = this.shared.get(id);
    if (dirs) {
      throw new AgentImageError(
        "image_ambiguous",
        `agent image '${id}' is held by ${dirs.length} library roots (${dirs.join(", ")}); nothing was changed. Remove or rename all but one copy.`,
        { id, imageDirs: dirs },
      );
    }
    const entry = this.entries.get(id);
    if (!entry) throw new AgentImageError("image_not_found", `agent image '${id}' not found`);
    return entry;
  }

  /** Pin an image — creates a `.pinned` sentinel file inside the image directory. */
  pin(id: string): void {
    const entry = this.exactEntry(id);
    this.shelf.pin(entry.sourcePath, new Date().toISOString() + "\n");
    entry.pinned = true;
  }

  /** Unpin — removes the `.pinned` sentinel. */
  unpin(id: string): void {
    const entry = this.exactEntry(id);
    this.shelf.unpin(entry.sourcePath);
    entry.pinned = false;
  }

  /** Remove the image an id names and everything in it, then rescan (see exactEntry). */
  discard(id: string): void {
    this.shelf.discard(this.exactEntry(id).sourcePath);
    this.scan();
  }

  /**
   * workspaces-0zo6: the image directory a capture in this process just installed, which a --keep-image fork pins, and unpins and removes
   * when it created no seat. It is addressed by the path install returned, never by an id: entries are last-wins across roots, so an id can
   * name another root's image (workspaces-p646). It must be a directory directly under one of this library's roots; anything else is
   * refused (image_not_found) and nothing is touched.
   */
  private installedImageDir(imageDir: string): string {
    const name = basename(imageDir);
    if (name === "" || name === "." || name === ".." || !this.roots.some((root) => join(root.path, name) === imageDir)) {
      throw new AgentImageError("image_not_found", `'${imageDir}' is not an image directory in this library's roots; nothing was changed`, { imageDir });
    }
    return imageDir;
  }

  /** Pin the image installed at `imageDir` (see installedImageDir), then rescan so entries reflect it. */
  pinInstalled(imageDir: string): void {
    const dir = this.installedImageDir(imageDir);
    if (!this.shelf.hasImageDirectory(dir)) throw new AgentImageError("image_not_found", `no image directory at '${dir}'`, { imageDir: dir });
    this.shelf.pin(dir, new Date().toISOString() + "\n");
    this.scan();
  }

  /** Unpin the image installed at `imageDir` (see installedImageDir), then rescan. */
  unpinInstalled(imageDir: string): void {
    this.shelf.unpin(this.installedImageDir(imageDir));
    this.scan();
  }

  /** Remove the image installed at `imageDir` (see installedImageDir) and everything in it, then rescan. */
  discardInstalled(imageDir: string): void {
    this.shelf.discard(this.installedImageDir(imageDir));
    this.scan();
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
    if (typeof manifest.estimatedTokens === "number") yamlLines.push(`estimated_tokens: ${manifest.estimatedTokens}`);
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
