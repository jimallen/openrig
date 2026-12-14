import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const DAEMON_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DAEMON_SRC_ROOT = path.join(DAEMON_ROOT, "src");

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

/**
 * Computes an exact SHA-256 fingerprint over the sorted deduplicated file paths and their raw bytes.
 * Immune to mtime granularity and same-length in-place edits; any added, removed, or modified file
 * produces a distinct digest and invalidates the cache.
 */
export function fingerprintFiles(filePaths: readonly string[]): string {
  const uniqueSorted = [...new Set(filePaths)].sort();
  const hash = createHash("sha256");
  for (const filePath of uniqueSorted) {
    hash.update(filePath);
    hash.update("\0");
    hash.update(readFileSync(filePath));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Loads (or reuses) a TypeScript `Program` + `TypeChecker` for `configPath`, keyed on the exact
 * content fingerprint of `configPath`, every file resolved by `parseJsonConfigFileContent`, and
 * any additional watched paths (e.g. a walked `sourceRoot`).
 *
 * Any added, removed, or edited source/config file changes the fingerprint and forces a clean rebuild.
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
  const fingerprint = fingerprintFiles([configPath, ...parsed.fileNames, ...extraWatchedFiles]);
  const cached = programCache.get(configPath);
  if (cached && cached.fingerprint === fingerprint) {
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
