// node-guarded-file-reader.ts: node:fs bound to the shared guarded file reader (workspaces-yx6). The guards' procedures live in the
// domain as pure functions over ports in their own nouns (culture-file-guard.ts checkGuardedFileWith over GuardedReadOps; the
// vendored file and tree ports; the persona file reader; the spec source files); this file only supplies node:fs to them, so no
// guard imports node:fs itself (local/architecture/hexagonal-boundary.md).
import fs from "node:fs";
import type { GuardedReadOps } from "../domain/credential-file.js";
import { guardedReadOpsFrom } from "./node-guarded-read-ops.js";
import {
  checkCultureFileWith, checkGuardedFileWith, persistedCulturePathWith, readGuardedStartupFileWith, readGuardedStartupFileBytesWith, resolveCultureFileWith, SPEC_FILE_KIND,
  type CultureFileCheck, type CultureFileTarget, type GuardedFileCheck, type GuardedFileKind,
} from "../domain/culture-file-guard.js";
import type { CulturePathIo } from "../domain/culture-file-ref.js";
import { runningShippedSpecsRoot } from "../domain/builtin-startup-files.js";
import { checkVendoredFileWith, type VendoredDirEntry, type VendoredTreeDeps } from "../domain/vendored-file-guard.js";
import { PERSONA_FILE_KIND, readPersonaFileWith } from "../domain/agent-ref-guard.js";
import { readSpecSourceWith, specSourceRefused, type SpecSourceFiles } from "../domain/recorded-spec-source-judge.js";
import { readResultOf } from "./node-file-io.js";
import type { GuardedRigSpecFsOps } from "../domain/agent-resolver.js";
import { vendoredRealPathOf } from "./node-vendored-read-answers.js";

/** node:fs as the guarded read's operations: one O_NOFOLLOW|O_NONBLOCK open, fstat and read on that descriptor, lstat identity. */
export const nodeGuardedReadOps: GuardedReadOps = guardedReadOpsFrom(fs);

interface GuardHooks { beforeOpen?: () => void; afterRead?: () => void }

/** Any guarded file (spec, plugin JSON, culture) through the guarded reader: the shared procedure over node:fs. */
export function checkGuardedFile(kind: GuardedFileKind, requested: string, resolvedPath: string, hooks?: GuardHooks): GuardedFileCheck {
  return checkGuardedFileWith(nodeGuardedReadOps, kind, requested, resolvedPath, hooks);
}

/** A culture file through the guarded reader (culture wording and cap). */
export function checkCultureFile(requested: string, resolvedPath: string, hooks?: GuardHooks): CultureFileCheck {
  return checkCultureFileWith(nodeGuardedReadOps, requested, resolvedPath, hooks);
}

/** The real path to persist for a culture file (lexically resolved when it does not resolve). */
export function persistedCulturePath(resolvedPath: string): string {
  return persistedCulturePathWith(nodeGuardedReadOps, resolvedPath);
}

/** Where a rig's culture_file points (culture-file-guard.ts resolveCultureFileWith), resolved on the real file system. */
export function resolveCultureFile(cultureFile: string, rigRoot: string, specsRoot: string = runningShippedSpecsRoot(), io: CulturePathIo = nodeGuardedReadOps): CultureFileTarget {
  return resolveCultureFileWith(io, cultureFile, rigRoot, specsRoot);
}

/** The ONE reader for a startup file flagged `guardedRead` (culture-file-guard.ts readGuardedStartupFileWith), over node:fs. */
export function readGuardedStartupFile(file: { path: string; absolutePath: string }, specsRoot: string = runningShippedSpecsRoot(), io: CulturePathIo = nodeGuardedReadOps): string {
  return readGuardedStartupFileWith(nodeGuardedReadOps, file, specsRoot, io);
}

/** The same checked descriptor read, retaining its original bytes for provenance. */
export function readGuardedStartupFileBytes(file: { path: string; absolutePath: string }): { content: string; raw: Buffer; realPath: string } {
  return readGuardedStartupFileBytesWith(nodeGuardedReadOps, file);
}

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
  resolve: (p) => vendoredRealPathOf(() => fs.realpathSync(p)),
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
 * realpath for confinement, the guarded agent.yaml reader and (workspaces-c2w) the shared guarded file reader the instantiator and
 * preflight read culture and guarded startup files through. Without them the resolver can only check refs lexically, which is all an
 * in-memory test filesystem needs.
 */
export const guardedAgentRefFsOps: Pick<GuardedRigSpecFsOps, "realpath" | "readPersonaFile" | "guardedRead"> = {
  realpath: (p: string): string => fs.realpathSync(p),
  readPersonaFile: readGuardedPersonaFile,
  guardedRead: nodeGuardedReadOps,
};

/** The spec source files port over node:fs (workspaces-ah4): realpath, then the spec's text through the guarded reader with
 *  SPEC_FILE_KIND, as the spec library reads specs. Not found is ENOENT, as before; any other refusal (a FIFO or other non-regular
 *  file, more than one hard link, over SPEC_FILE_MAX_BYTES, unreadable, changed while read) is SPEC_SOURCE_REFUSED with the guard's
 *  message. */
export const nodeSpecSourceFiles: SpecSourceFiles = {
  realpath: (p) => fs.realpathSync(p),
  readText: (p) => {
    const checked = checkGuardedFile(SPEC_FILE_KIND, p, p);
    if (checked.ok) return checked.content;
    if (checked.reason === "not_found") throw Object.assign(new Error(checked.message), { code: "ENOENT" });
    throw specSourceRefused(checked.message);
  },
  read: (p) => readSpecSourceWith((q) => readResultOf(() => fs.realpathSync(q)), nodeGuardedReadOps, p),
};

/** Capture the role bytes and their immutable path from the same guarded read. */
export function readPersonaRoleBytes(path: string): { content: string; raw: Buffer; realPath: string } {
  const checked = checkGuardedFileWith(nodeGuardedReadOps, PERSONA_FILE_KIND, path, path);
  if (!checked.ok) throw new Error(checked.message);
  return { content: checked.content, raw: checked.raw, realPath: checked.realPath };
}
