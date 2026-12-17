/**
 * TRUST MODEL: Bundle integrity verifies self-consistency, not authenticity.
 * The sibling .sha256 detects corruption during transfer. Content hashes
 * detect tampering of individual files within the archive. Neither mechanism
 * authenticates the bundle author — an attacker who can rewrite the full
 * bundle + digest can bypass verification. Users must trust the source they
 * obtained the bundle from (same model as unsigned npm packages/Docker images).
 * Cryptographic signing (Ed25519) is a future enhancement.
 */
import { createHash } from "node:crypto";
import nodePath from "node:path";
import type { Clock } from "../time-values.js";
import { verifyIntegrity, type IntegrityFsOps } from "./bundle-integrity.js";
import type { ArchiveEntryKind, BundleArchiveStore, BundleFileReader, BundleFileWriter } from "./bundle-ports.js";
// TODO: AS-T12 — migrate to pod-aware bundle types
import { parseLegacyBundleManifest as parseBundleManifest, normalizeLegacyBundleManifest as normalizeBundleManifest } from "./bundle-types.js";

/**
 * Normalize a tar entry path for safety checks: Windows backslashes to
 * forward slashes so a `..\\escape` or `C:\\…` entry cannot slip past a
 * POSIX-only check.
 */
export function normalizeArchiveEntryPath(entryPath: string): string {
  return entryPath.replace(/\\/g, "/");
}

/** The refusal label of an entry kind the bundle never extracts (part of the refusal contract). */
const REFUSED_KIND_LABEL: Partial<Record<ArchiveEntryKind, string>> = {
  symlink: "SymbolicLink",
  hardlink: "Link",
  // A pipe or device extracts as a real FIFO/device node, and the integrity check then reads every file the
  // manifest names with a plain synchronous read: a FIFO there would stall the daemon. A bundle holds files.
  fifo: "FIFO",
  "character-device": "CharacterDevice",
  "block-device": "BlockDevice",
};

/**
 * The single unsafe-entry verdict shared by bundle extraction and inspection.
 * Returns a human-readable reason when the entry must be refused, or `null`
 * when the entry is safe. Rejects symlinks/hardlinks, POSIX-absolute and
 * Windows drive-absolute paths, and dot-dot traversal (POSIX or backslash).
 *
 * One source of truth: `unpack()` and the `/api/bundles/inspect` route both
 * call this so a bundle cannot be refused by one and reported safe by the
 * other. The labels (`SymbolicLink:`, `absolute path:`, `path traversal:`)
 * are part of the refusal contract.
 */
export function unsafeArchiveEntryReason(entryPath: string, entryKind?: ArchiveEntryKind): string | null {
  const refused = entryKind === undefined ? undefined : REFUSED_KIND_LABEL[entryKind];
  if (refused) {
    return `${refused}: ${entryPath}`;
  }
  const normalizedPath = normalizeArchiveEntryPath(entryPath);
  if (normalizedPath.startsWith("/") || /^[a-zA-Z]:/.test(normalizedPath)) {
    return `absolute path: ${entryPath}`;
  }
  if (normalizedPath.split("/").some((segment) => segment === "..")) {
    return `path traversal: ${entryPath}`;
  }
  return null;
}

/** Every entry in a .rigbundle is stamped with this time, so the same entries always give the same bytes. */
const DETERMINISTIC_ARCHIVE_TIME = new Date("2026-01-01T00:00:00Z");

/**
 * Packing, verifying and unpacking a .rigbundle, with the archive container and the files behind ports. Constructed only by the
 * composition root (workspaces-egy6.1): there is no module-level default instance.
 */
export class BundleArchive {
  private readonly deps: { archive: BundleArchiveStore; reader: BundleFileReader; writer: BundleFileWriter; clock: Clock };
  constructor(deps: { archive: BundleArchiveStore; reader: BundleFileReader; writer: BundleFileWriter; clock: Clock }) {
    this.deps = deps;
  }

  /**
   * Pack a staging directory into a .rigbundle archive (deterministic tar.gz).
   * Writes sibling .sha256 digest file.
   * @returns SHA-256 hex digest of the archive
   */
  async pack(stagingDir: string, outputPath: string): Promise<string> {
    const { archive, reader, writer } = this.deps;
    if (!outputPath.endsWith(".rigbundle")) {
      throw new Error("Output path must end with .rigbundle");
    }

    const outDir = nodePath.dirname(outputPath);
    if (outDir && !reader.exists(outDir)) {
      writer.ensureDirectory(outDir);
    }

    // Collect all files in deterministic order (alphabetical): the order is the domain's, the store promises none.
    const allFiles = [...reader.listFiles(stagingDir)].sort();

    await archive.create({ stagingDir, archivePath: outputPath, entries: allFiles, modifiedTime: DETERMINISTIC_ARCHIVE_TIME });

    // Compute archive digest
    const archiveHash = this.hashFile(outputPath);
    writer.writeFile(`${outputPath}.sha256`, archiveHash);

    return archiveHash;
  }

  /**
   * Pre-scan an archive and return every unsafe entry reason (empty when clean).
   * Shared by `unpack()` and the `/api/bundles/inspect` route so both apply the
   * same boundary before any extraction happens.
   */
  async collectUnsafeEntries(archivePath: string): Promise<string[]> {
    const unsafeEntries: string[] = [];
    for (const entry of await this.deps.archive.listEntries(archivePath)) {
      const reason = unsafeArchiveEntryReason(entry.path, entry.kind);
      if (reason) unsafeEntries.push(reason);
    }
    return unsafeEntries;
  }

  /**
   * Extract an archive into `outputDir` after the unsafe-entry pre-scan, writing only the entries the unsafe-entry rule accepts.
   * No digest or content integrity check: `unpack` adds those, and `/api/bundles/inspect` reports a broken bundle rather than refusing it.
   */
  async extractSafely(archivePath: string, outputDir: string): Promise<void> {
    const unsafeEntries = await this.collectUnsafeEntries(archivePath);
    if (unsafeEntries.length > 0) {
      throw new Error(`Unsafe archive entries rejected: ${unsafeEntries.join("; ")}`);
    }
    this.deps.writer.ensureDirectory(outputDir);
    await this.deps.archive.extract({ archivePath, outputDir, accept: (entry) => unsafeArchiveEntryReason(entry.path, entry.kind) === null });
  }

  /**
   * Unpack a .rigbundle archive to a directory.
   * Requires sibling .sha256 digest file. Verifies archive integrity before extraction.
   * Rejects symlinks, hardlinks, path traversal, and absolute paths.
   * Runs content integrity verification after extraction.
   */
  async unpack(archivePath: string, outputDir: string): Promise<void> {
    const { reader, writer } = this.deps;
    // Step 1: Verify archive-level digest
    const digestResult = this.verifyDigest(archivePath);
    if (!digestResult.valid) {
      throw new Error(`Archive integrity check failed: expected ${digestResult.expected}, got ${digestResult.actual}`);
    }

    // Steps 2 and 3: pre-scan for unsafe entries BEFORE extraction, then extract only what the rule accepts
    await this.extractSafely(archivePath, outputDir);

    // Step 4: Verify content integrity
    const manifestPath = nodePath.join(outputDir, "bundle.yaml");
    if (!reader.exists(manifestPath)) {
      throw new Error("Extracted archive missing bundle.yaml");
    }

    const rawYaml = reader.readText(manifestPath);
    const raw = parseBundleManifest(rawYaml) as Record<string, unknown>;

    // Schema-version-aware integrity extraction
    const schemaVersion = raw["schema_version"] as number;
    let integrity: { algorithm: string; files: Record<string, string> } | undefined;

    if (schemaVersion === 2) {
      // Pod-aware bundle: integrity is optional in manifest
      if (raw["integrity"] && typeof raw["integrity"] === "object") {
        const integ = raw["integrity"] as Record<string, unknown>;
        integrity = { algorithm: integ["algorithm"] as string, files: (integ["files"] as Record<string, string> | undefined) ?? {} };
      }
    } else {
      // Legacy bundle: parse as v1
      const manifest = normalizeBundleManifest(raw, this.deps.clock);
      integrity = manifest.integrity;
    }

    if (!integrity) {
      throw new Error("Bundle manifest missing integrity section — cannot verify content");
    }

    {
      const fsOps: IntegrityFsOps = {
        readFile: (p) => reader.readText(p),
        readFileBuffer: (p) => Buffer.from(reader.readBytes(p)),
        writeFile: (p, c) => { writer.writeFile(p, c); },
        exists: (p) => reader.exists(p),
        walkFiles: (dir) => [...reader.listFiles(dir)],
      };

      const result = verifyIntegrity(outputDir, { integrity }, fsOps);
      if (!result.passed) {
        const details = [
          ...result.mismatches.map((f) => `tampered: ${f}`),
          ...result.missing.map((f) => `missing: ${f}`),
          ...result.extra.map((f) => `extra: ${f}`),
          ...result.errors,
        ];
        throw new Error(`Content integrity verification failed: ${details.join("; ")}`);
      }
    }
  }

  /**
   * Verify the archive-level SHA-256 digest.
   * Requires sibling .sha256 file.
   */
  verifyDigest(archivePath: string): { valid: boolean; expected: string; actual: string } {
    const digestPath = `${archivePath}.sha256`;
    if (!this.deps.reader.exists(digestPath)) {
      throw new Error(`Archive digest file required but missing: ${digestPath}`);
    }

    const expected = this.deps.reader.readText(digestPath).trim();
    const actual = this.hashFile(archivePath);

    return { valid: expected === actual, expected, actual };
  }

  private hashFile(filePath: string): string {
    return createHash("sha256").update(this.deps.reader.readBytes(filePath)).digest("hex");
  }
}
