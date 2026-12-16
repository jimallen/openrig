// workspaces-xhgb1 / workspaces-rlah5: Provenance-verified loader for the prebuilt darwin N-API v8
// held-directory & C4 file-open native module. Verifies the binary's SHA-256 against manifest.json
// before loading and fails closed (returns null) on any platform/arch/hash/load mismatch.
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { WorkTreeEntry, WorkTreeStat } from "../domain/code-mode-exec/git-read/work-tree-files.js";

export interface DarwinOpenedFile {
  readonly fd: number;
  readonly size: number;
  readonly verifiedPath: string;
}

export interface DarwinHeldDirAddon {
  listDir(
    rootReal: string,
    relComponents: readonly string[],
    maxEntries: number,
    onHeldHook?: () => void,
  ): readonly WorkTreeEntry[] | null;
  lstatAt(
    rootReal: string,
    parentComponents: readonly string[],
    name: string,
    onHeldHook?: () => void,
  ): WorkTreeStat | null;
  readlinkAt(
    rootReal: string,
    parentComponents: readonly string[],
    name: string,
    onHeldHook?: () => void,
  ): Buffer | null;
  openFileAt(
    rootReal: string,
    parentComponents: readonly string[],
    name: string,
    onHeldHook?: () => void,
  ): DarwinOpenedFile | null;
}

export interface DarwinAddonManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface DarwinAddonManifest {
  readonly schemaVersion: number;
  readonly napiVersion: number;
  readonly sourceFile: string;
  readonly sourceSha256: string;
  readonly binaries: Readonly<Record<string, DarwinAddonManifestEntry>>;
}

export interface LoadDarwinHeldDirOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly nativeRootDir?: string | undefined;
  readonly requireFn?: ((id: string) => unknown) | undefined;
}

const DEFAULT_NATIVE_ROOT = path.resolve(import.meta.dirname, "../../native/darwin-held-dir");
const HEX_SHA256 = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifestEntry(raw: unknown): DarwinAddonManifestEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw["path"] !== "string" || typeof raw["sha256"] !== "string" || typeof raw["bytes"] !== "number") {
    return null;
  }
  if (!HEX_SHA256.test(raw["sha256"]) || !Number.isInteger(raw["bytes"]) || raw["bytes"] <= 0) {
    return null;
  }
  return { path: raw["path"], sha256: raw["sha256"], bytes: raw["bytes"] };
}

export function parseDarwinAddonManifest(raw: unknown): DarwinAddonManifest | null {
  if (!isRecord(raw)) return null;
  if (raw["schemaVersion"] !== 1 || raw["napiVersion"] !== 8) return null;
  if (typeof raw["sourceFile"] !== "string" || typeof raw["sourceSha256"] !== "string") return null;
  if (!HEX_SHA256.test(raw["sourceSha256"])) return null;
  if (!isRecord(raw["binaries"])) return null;
  const binaries: Record<string, DarwinAddonManifestEntry> = {};
  for (const [key, val] of Object.entries(raw["binaries"])) {
    const entry = parseManifestEntry(val);
    if (!entry) return null;
    binaries[key] = entry;
  }
  return {
    schemaVersion: 1,
    napiVersion: 8,
    sourceFile: raw["sourceFile"],
    sourceSha256: raw["sourceSha256"],
    binaries,
  };
}

function isDarwinHeldDirAddon(value: unknown): value is DarwinHeldDirAddon {
  if (!isRecord(value)) return false;
  return (
    typeof value["listDir"] === "function" &&
    typeof value["lstatAt"] === "function" &&
    typeof value["readlinkAt"] === "function" &&
    typeof value["openFileAt"] === "function"
  );
}

function sha256HexEqual(expectedHex: string, actualHex: string): boolean {
  if (expectedHex.length !== actualHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expectedHex, "utf8"), Buffer.from(actualHex, "utf8"));
}

/**
 * Load and SHA-256-verify the prebuilt darwin N-API v8 held-directory addon.
 * Fails closed (returns null) on non-darwin platforms, missing manifest, unsupported arch,
 * missing/corrupt binary, SHA-256 mismatch, or dlopen failure.
 */
export function loadDarwinHeldDir(opts: LoadDarwinHeldDirOptions = {}): DarwinHeldDirAddon | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const arch = opts.arch ?? process.arch;
  const targetKey = `darwin-${arch}`;
  const nativeRoot = opts.nativeRootDir ?? DEFAULT_NATIVE_ROOT;

  let manifest: DarwinAddonManifest | null;
  try {
    const manifestPath = path.join(nativeRoot, "manifest.json");
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest = parseDarwinAddonManifest(parsed);
  } catch {
    return null;
  }
  if (!manifest) return null;

  const entry = manifest.binaries[targetKey];
  if (!entry) return null;

  // Reject path traversal in manifest entry before reading or requiring.
  const binaryPath = path.resolve(nativeRoot, entry.path);
  const rel = path.relative(nativeRoot, binaryPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(binaryPath);
  } catch {
    return null;
  }
  if (bytes.length !== entry.bytes) return null;

  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (!sha256HexEqual(entry.sha256, actualSha256)) return null;

  try {
    const req = opts.requireFn ?? createRequire(import.meta.url);
    const loaded: unknown = req(binaryPath);
    return isDarwinHeldDirAddon(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

let cachedDefaultAddon: DarwinHeldDirAddon | null | undefined;

/** Cached default darwin held-directory addon for the running host, or null (fail closed). */
export function getDarwinHeldDir(): DarwinHeldDirAddon | null {
  if (cachedDefaultAddon === undefined) {
    cachedDefaultAddon = loadDarwinHeldDir();
  }
  return cachedDefaultAddon;
}

/** Canonical on-disk path (exact case and system symlink resolution) for F_GETPATH equality. */
export function canonicalDarwinPath(inputPath: string): string {
  return fs.realpathSync.native(inputPath);
}

/** Return the default native addon directory path (for provenance tests and packaging). */
export function darwinHeldDirNativeRoot(): string {
  return DEFAULT_NATIVE_ROOT;
}
