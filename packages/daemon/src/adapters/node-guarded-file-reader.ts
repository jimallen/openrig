// node-guarded-file-reader.ts: node:fs bound to the shared guarded file reader (workspaces-yx6). The guards' procedures live in the
// domain as pure functions over ports in their own nouns (culture-file-guard.ts checkGuardedFileWith over GuardedReadOps; the
// vendored file and tree ports; the persona file reader; the spec source files); this file only supplies node:fs to them, so no
// guard imports node:fs itself (local/architecture/hexagonal-boundary.md).
import fs from "node:fs";
import { guardedReadOpsFrom, type GuardedReadOps } from "../domain/credential-file.js";
import type { GuardedFileCheck } from "../domain/culture-file-guard.js";
import { checkVendoredFileWith, type VendoredDirEntry, type VendoredTreeDeps } from "../domain/vendored-file-guard.js";
import { readPersonaFileWith } from "../domain/agent-ref-guard.js";
import type { SpecSourceFiles } from "../domain/rig-spec-source-service.js";

/** node:fs as the guarded read's operations: one O_NOFOLLOW|O_NONBLOCK open, fstat and read on that descriptor, lstat identity. */
export const nodeGuardedReadOps: GuardedReadOps = guardedReadOpsFrom(fs);

/** A bundled file through the guarded reader (regular file, one link, VENDORED_FILE_MAX_BYTES, one descriptor). */
export function checkVendoredFile(
  requested: string,
  resolvedPath: string,
  hooks?: { beforeOpen?: () => void; afterRead?: () => void },
): GuardedFileCheck {
  return checkVendoredFileWith(nodeGuardedReadOps, requested, resolvedPath, hooks);
}

function direntKind(entry: fs.Dirent): VendoredDirEntry["kind"] {
  if (entry.isDirectory()) return "directory";
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isFile()) return "file";
  return "other";
}

/** The vendored file and tree ports over node:fs: what bundle create reads a persona, docs, skill or project folder through. */
export const productionVendoredReadDeps: VendoredTreeDeps = {
  realpath: (p) => fs.realpathSync(p),
  check: (requested, resolved) => checkVendoredFile(requested, resolved),
  readDir: (p) => fs.readdirSync(p, { withFileTypes: true }).map((entry) => ({ name: entry.name, kind: direntKind(entry) })),
  isDirectory: (p) => fs.statSync(p).isDirectory(),
};

/** Read one persona file (agent.yaml) through the guarded reader. Throws PersonaFileRefused with the refusal message. */
export function readGuardedPersonaFile(path: string): string {
  return readPersonaFileWith(nodeGuardedReadOps, path);
}

/**
 * The production additions to an `AgentResolverFsOps` (spread them into every filesystem the resolver is given outside tests):
 * realpath for confinement and the guarded agent.yaml reader. Without them the resolver can only check refs lexically, which is
 * all an in-memory test filesystem needs.
 */
export const guardedAgentRefFsOps = {
  realpath: (p: string): string => fs.realpathSync(p),
  readPersonaFile: readGuardedPersonaFile,
};

/** The spec source files port over node:fs: a plain realpath and UTF-8 read (behaviour unchanged by workspaces-yx6). */
export const nodeSpecSourceFiles: SpecSourceFiles = {
  realpath: (p) => fs.realpathSync(p),
  readText: (p) => fs.readFileSync(p, "utf-8"),
};
