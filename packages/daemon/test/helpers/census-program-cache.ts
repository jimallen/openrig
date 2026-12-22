import { createHash, type Hash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const DAEMON_ROOT: string = fileURLToPath(new URL("../../", import.meta.url));
export const DAEMON_SRC_ROOT: string = path.join(DAEMON_ROOT, "src");

export interface CachedTsProgram {
  readonly files: readonly string[];
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
}

interface StoredTsProgram extends CachedTsProgram {
  readonly fingerprint: string;
}

const programCache: Map<string, StoredTsProgram> = new Map();

/** Recursively collects every `.ts` file under `dir` in deterministic sorted order. */
export function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
    }
  };
  visit(dir);
  return out.sort();
}

function writeU64BE(hash: Hash, value: number): void {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(BigInt(value), 0);
  hash.update(buf);
}

function writeLengthPrefixed(hash: Hash, bytes: Buffer): void {
  writeU64BE(hash, bytes.byteLength);
  hash.update(bytes);
}

/**
 * Computes an exact, collision-free SHA-256 fingerprint over the sorted deduplicated file paths
 * and their raw bytes using 8-byte big-endian length-prefixed framing (plus item count).
 *
 * Unlike delimiter-based framing (`path\0content\0`), length-prefixed framing is injective over
 * arbitrary byte payloads (including embedded NUL bytes) and immune to mtime granularity or
 * same-length in-place edits.
 */
export function fingerprintFiles(
  filePaths: readonly string[],
  extraRecords: readonly Buffer[] = [],
): string {
  const uniqueSorted = [...new Set(filePaths)].sort();
  const hash = createHash("sha256");
  writeU64BE(hash, uniqueSorted.length);
  for (const filePath of uniqueSorted) {
    writeLengthPrefixed(hash, Buffer.from(filePath, "utf8"));
    writeLengthPrefixed(hash, readFileSync(filePath));
  }
  writeU64BE(hash, extraRecords.length);
  for (const rec of extraRecords) {
    writeLengthPrefixed(hash, rec);
  }
  return hash.digest("hex");
}

function resolveExtendsPath(fromConfigPath: string, specifier: string): string | null {
  const baseDir = path.dirname(fromConfigPath);
  const candidates: string[] = [];
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
    const resolved = path.resolve(baseDir, specifier);
    candidates.push(resolved, `${resolved}.json`, path.join(resolved, "tsconfig.json"));
  } else {
    try {
      const req = createRequire(fromConfigPath);
      candidates.push(req.resolve(specifier));
    } catch {
      try {
        const req = createRequire(fromConfigPath);
        candidates.push(req.resolve(`${specifier}/tsconfig.json`));
      } catch {
        return null;
      }
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Recursively collects `configPath` and every parent tsconfig referenced via `extends` (string or
 * string[]), so edits to any ancestor config (e.g. `tsconfig.base.json`) invalidate the cache.
 */
export function collectTsconfigChain(configPath: string): string[] {
  const visited: Set<string> = new Set();
  const chain: string[] = [];

  const walkConfig = (currentPath: string): void => {
    const abs = path.resolve(currentPath);
    if (visited.has(abs)) return;
    visited.add(abs);
    chain.push(abs);

    const parsed = ts.readConfigFile(abs, (p) => ts.sys.readFile(p));
    if (parsed.error || !parsed.config || typeof parsed.config !== "object") return;
    const rawExtends = (parsed.config as Record<string, unknown>)["extends"];
    const extendsList = typeof rawExtends === "string"
      ? [rawExtends]
      : Array.isArray(rawExtends)
        ? rawExtends.filter((e): e is string => typeof e === "string")
        : [];
    for (const spec of extendsList) {
      const parentPath = resolveExtendsPath(abs, spec);
      if (parentPath) walkConfig(parentPath);
    }
  };

  walkConfig(configPath);
  return chain;
}

/**
 * Loads (or reuses) a TypeScript `Program` + `TypeChecker` for `configPath`, keyed on the exact
 * length-prefixed SHA-256 fingerprint of:
 *   - the full `tsconfig` `extends` chain (`configPath` + all ancestors such as `tsconfig.base.json`),
 *   - every source file resolved by `parseJsonConfigFileContent`,
 *   - any additional watched paths (e.g. a walked `sourceRoot`), and
 *   - the serialized resolved `compilerOptions`.
 *
 * Any added, removed, or edited source or ancestor tsconfig file changes the fingerprint and forces
 * a clean `ts.createProgram` rebuild.
 */
export function loadCachedTsProgram(
  configPath: string,
  extraWatchedFiles: readonly string[] = [],
): CachedTsProgram {
  const baseDir = path.dirname(configPath);
  const config = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  if (config.error) {
    throw new Error(`Failed to read tsconfig ${configPath}: ${ts.flattenDiagnosticMessageText(config.error.messageText, "\n")}`);
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, baseDir);
  const configChain = collectTsconfigChain(configPath);
  const optionsRecord = Buffer.from(JSON.stringify(parsed.options), "utf8");
  const fingerprint = fingerprintFiles([...configChain, ...parsed.fileNames, ...extraWatchedFiles], [optionsRecord]);
  const cached = programCache.get(configPath);
  if (cached?.fingerprint === fingerprint) {
    return cached;
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const entry: StoredTsProgram = {
    fingerprint,
    files: parsed.fileNames,
    program,
    checker: program.getTypeChecker(),
  };
  programCache.set(configPath, entry);
  return entry;
}

/** Convenience wrapper for the daemon package's `tsconfig.json` or `tsconfig.test.json`. */
export function loadCachedDaemonProgram(
  tsconfigName: "tsconfig.json" | "tsconfig.test.json" = "tsconfig.json",
  extraWatchedFiles: readonly string[] = [],
): CachedTsProgram {
  return loadCachedTsProgram(path.join(DAEMON_ROOT, tsconfigName), extraWatchedFiles);
}
