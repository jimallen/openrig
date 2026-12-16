import nodePath from "node:path";
import { assertShippableSubstance } from "../agent-resolver.js";
import { collectVendoredTree, readContainedVendoredFile, type VendoredTreeDeps, VendoredTreeBudget } from "../vendored-file-guard.js";
import type { BundleFileReader, BundleFileWriter } from "./bundle-ports.js";
import {
  isRelativeSafePath,
  normalizePreconditionsBlock,
  parsePodBundleManifest,
  type BundlePluginReference,
  type BundlePrecondition,
} from "./bundle-types.js";

/**
 * Cross-primitive fields extracted from an author-supplied `bundle.yaml` at the
 * bundle source root. Returned to the bundle-create route so it can attach them
 * to the assembled manifest before integrity calculation.
 */
export interface AuthorBundleCrossPrimitives {
  warnings?: string[];
  preconditions?: BundlePrecondition[] | undefined;
  skills?: string[];
  plugins?: BundlePluginReference[];
  workflowSpecs?: string[];
  contextPacks?: string[];
  agentImages?: string[];
}

/** Test seam only (production passes nothing): runs exactly between the guarded pass over a declared tree and the writes. */
export interface AuthorBundleHooks {
  afterGuardedPass?: (declared: string) => void;
}

/**
 * Narrow view of the bundle context's reader/writer ports (`BundleIo.reader` /
 * `BundleIo.writer`). Reuses `BundleFileWriter` directly because `writeFile`
 * already honors `{ mode }` (including `chmod` on POSIX).
 */
export interface AuthorBundleVendoringFiles {
  readonly reader: Pick<BundleFileReader, "exists">;
  readonly writer: Pick<BundleFileWriter, "ensureDirectory" | "writeFile">;
}

/** The most entries one declared tree may list: a symlink fan-out must not walk forever. */
const AUTHOR_TREE_MAX_ENTRIES = 20_000;

/**
 * Consume an author-supplied `bundle.yaml` at `sourceRoot` and vendor its
 * declared cross-primitive content (`skills`, `plugins`, `workflow_specs`,
 * `context_packs`, `agent_images`) into `staging`.
 *
 * Invariant: nothing outside `sourceRoot`'s canonical real path is vendored,
 * and `staging` receives ONLY the bytes read during the guarded pass (never
 * re-reading the tree after the guard, closing the symlink-swap window).
 */
export function consumeAuthorBundleYaml(
  sourceRoot: string,
  staging: string,
  deps: VendoredTreeDeps,
  files: AuthorBundleVendoringFiles,
  hooks?: AuthorBundleHooks,
): AuthorBundleCrossPrimitives {
  const { reader, writer } = files;
  const authorBundlePath = nodePath.join(sourceRoot, "bundle.yaml");
  if (!reader.exists(authorBundlePath)) return {};

  // Canonicalize sourceRoot before vendoring: lexical containment + dereference
  // allows symlinks under sourceRoot to escape. Resolve the root once; every
  // declared path's realpath must stay within this boundary.
  const sourceRootReal = deps.realpath(sourceRoot);
  const stagingResolved = nodePath.resolve(staging);

  /** Realpath-contain check: the actual file/dir behind `absPath` (after
   *  symlink resolution) must live under sourceRootReal. Throws on escape. */
  const assertSourceRealContained = (absPath: string, kindLabel: string, declared: string): string => {
    let realPath: string;
    try {
      realPath = deps.realpath(absPath);
    } catch (err) {
      throw new Error(`author bundle ${kindLabel} '${declared}' does not exist in source: ${(err as Error).message}`, { cause: err });
    }
    if (realPath !== sourceRootReal && !realPath.startsWith(sourceRootReal + nodePath.sep)) {
      throw new Error(`author bundle ${kindLabel} '${declared}' resolves outside bundle source root (symlink escape); rejected`);
    }
    return realPath;
  };

  /** Pre-walk a directory tree without following symlinks; for every symlink
   *  encountered, realpath-check containment under sourceRootReal. Throws on
   *  any escape or unreadable symlink. */
  const assertNoSymlinkEscapeInTree = (dirAbs: string, kindLabel: string, declared: string): void => {
    const stack: string[] = [dirAbs];
    // A directory symlink that points back up the tree would otherwise be pushed forever.
    const visited: Set<string> = new Set();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === undefined) break;
      if (visited.has(cur)) continue;
      visited.add(cur);
      let entries: ReturnType<VendoredTreeDeps["readDir"]>;
      try {
        entries = deps.readDir(cur);
      } catch {
        // Unreadable dir — skip; guarded walk below surfaces the failure if material
        continue;
      }
      for (const entry of entries) {
        const entryAbs = nodePath.join(cur, entry.name);
        if (entry.kind === "symlink") {
          let entryReal: string;
          try {
            entryReal = deps.realpath(entryAbs);
          } catch (err) {
            throw new Error(`author bundle ${kindLabel} '${declared}' has unreadable symlink at '${nodePath.relative(sourceRootReal, entryAbs)}': ${(err as Error).message}`, { cause: err });
          }
          if (entryReal !== sourceRootReal && !entryReal.startsWith(sourceRootReal + nodePath.sep)) {
            throw new Error(`author bundle ${kindLabel} '${declared}' contains nested symlink at '${nodePath.relative(sourceRootReal, entryAbs)}' escaping bundle source root; rejected`);
          }
          try {
            if (deps.isDirectory(entryReal)) stack.push(entryReal);
          } catch {
            /* unreadable — skip */
          }
        } else if (entry.kind === "directory") {
          stack.push(entryAbs);
        }
      }
    }
  };

  // bundle.yaml itself goes through the guard: a FIFO named bundle.yaml would
  // stall the read, and a link out of the source root is refused like any other file.
  const authorYaml = Buffer.from(readContainedVendoredFile(deps, sourceRootReal, "bundle.yaml", authorBundlePath)).toString("utf-8");
  const authorParsed = parsePodBundleManifest(authorYaml) as Record<string, unknown>;
  const result: AuthorBundleCrossPrimitives = {};
  result.preconditions = normalizePreconditionsBlock(authorParsed["preconditions"], (reason) => {
    (result.warnings ??= []).push(`Ignored author bundle preconditions: ${reason}; the whole block was omitted.`);
  });
  for (const [index, precondition] of (result.preconditions ?? []).entries()) {
    if (precondition.commands?.some((command) => /[;|`<>]|&&|\$\(/.test(command))) {
      (result.warnings ??= []).push(`preconditions[${String(index)}].commands contains shell operators; retained as data, but a site may omit setup commands that fail its plain-command rule.`);
    }
  }

  const vendorFile = (declared: string, kindLabel: string): void => {
    if (!isRelativeSafePath(declared)) throw new Error(`author bundle ${kindLabel} path '${declared}' is not safe`);
    const sourceAbs = nodePath.resolve(sourceRootReal, declared);
    if (sourceAbs !== sourceRootReal && !sourceAbs.startsWith(sourceRootReal + nodePath.sep)) {
      throw new Error(`author bundle ${kindLabel} path '${declared}' escapes bundle source root`);
    }
    if (!reader.exists(sourceAbs)) throw new Error(`author bundle ${kindLabel} '${declared}' does not exist in source`);
    assertSourceRealContained(sourceAbs, kindLabel, declared);
    const targetAbs = nodePath.resolve(staging, declared);
    if (!targetAbs.startsWith(stagingResolved + nodePath.sep)) {
      throw new Error(`author bundle ${kindLabel} target '${declared}' escapes staging`);
    }
    const content = Buffer.from(readContainedVendoredFile(deps, sourceRootReal, declared, sourceAbs));
    assertShippableSubstance([{ path: declared, bytes: content }]);
    writer.ensureDirectory(nodePath.dirname(targetAbs));
    writer.writeFile(targetAbs, content);
  };

  const vendorDir = (declared: string, kindLabel: string): void => {
    if (!isRelativeSafePath(declared)) throw new Error(`author bundle ${kindLabel} path '${declared}' is not safe`);
    const sourceAbs = nodePath.resolve(sourceRootReal, declared);
    if (sourceAbs !== sourceRootReal && !sourceAbs.startsWith(sourceRootReal + nodePath.sep)) {
      throw new Error(`author bundle ${kindLabel} path '${declared}' escapes bundle source root`);
    }
    if (!reader.exists(sourceAbs)) throw new Error(`author bundle ${kindLabel} '${declared}' does not exist in source`);
    // Realpath-validate the declared dir itself (catches symlink-to-outside-dir)
    const sourceReal = assertSourceRealContained(sourceAbs, kindLabel, declared);
    // Pre-walk the realpath-resolved dir to catch nested symlink escapes (and cycles) before anything is read
    assertNoSymlinkEscapeInTree(sourceReal, kindLabel, declared);
    const sources = collectVendoredTree({
      rootReal: sourceRootReal,
      startReal: sourceReal,
      label: `author bundle ${kindLabel} '${declared}'`,
      display: (relativePath) => nodePath.join(declared, relativePath),
      budget: new VendoredTreeBudget(`author bundle ${kindLabel} '${declared}'`),
      maxEntries: AUTHOR_TREE_MAX_ENTRIES,
      deps,
    }).map((file) => ({ ...file, path: nodePath.join(declared, file.relativePath) }));
    assertShippableSubstance(sources);
    const targetAbs = nodePath.resolve(staging, declared);
    if (!targetAbs.startsWith(stagingResolved + nodePath.sep)) {
      throw new Error(`author bundle ${kindLabel} target '${declared}' escapes staging`);
    }
    hooks?.afterGuardedPass?.(declared);
    // Write the bytes the guarded pass already read, never re-read the tree: a second read (cpSync) reopened the
    // swap window (a directory swapped for a link out, a file swapped for a runaway or a FIFO link), and on
    // Node 26 cpSync does not dereference file symlinks at all. Source mode bits survive (the executable bit).
    writer.ensureDirectory(targetAbs);
    for (const source of sources) {
      const dest = nodePath.resolve(targetAbs, source.relativePath);
      if (!dest.startsWith(targetAbs + nodePath.sep)) throw new Error(`author bundle ${kindLabel} target '${source.path}' escapes staging`);
      writer.ensureDirectory(nodePath.dirname(dest));
      writer.writeFile(dest, source.bytes, { mode: source.mode | 0o600 });
    }
  };

  // A portable skill includes its helpers/references. Retain the legacy
  // single-file payload contract outside the discovered skills/<name> tree.
  const rawSkills = authorParsed["skills"];
  if (Array.isArray(rawSkills) && rawSkills.length > 0) {
    const skills = rawSkills.filter((s): s is string => typeof s === "string" && s.length > 0);
    for (const declared of skills) {
      vendorFile(declared, "skill");
      if (/^skills\/[^/]+\/SKILL\.md$/.test(declared)) vendorDir(nodePath.dirname(declared), "skill");
    }
    if (skills.length > 0) result.skills = skills;
  }

  // plugins[] — dir paths via source.path
  const rawPlugins = authorParsed["plugins"];
  if (Array.isArray(rawPlugins) && rawPlugins.length > 0) {
    const plugins: BundlePluginReference[] = [];
    for (const entry of rawPlugins) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const p = entry as Record<string, unknown>;
      const s = p["source"];
      if (typeof p["id"] !== "string" || !p["id"]) continue;
      if (!s || typeof s !== "object" || Array.isArray(s)) continue;
      const src = s as Record<string, unknown>;
      if (src["kind"] !== "local" || typeof src["path"] !== "string" || !src["path"]) continue;
      vendorDir(src["path"], `plugin '${p["id"]}'`);
      plugins.push({ id: p["id"], source: { kind: "local", path: src["path"] } });
    }
    if (plugins.length > 0) result.plugins = plugins;
  }

  // workflow_specs[] — file paths
  const rawWorkflowSpecs = authorParsed["workflow_specs"];
  if (Array.isArray(rawWorkflowSpecs) && rawWorkflowSpecs.length > 0) {
    const workflowSpecs = rawWorkflowSpecs.filter((s): s is string => typeof s === "string" && s.length > 0);
    for (const declared of workflowSpecs) vendorFile(declared, "workflow_spec");
    if (workflowSpecs.length > 0) result.workflowSpecs = workflowSpecs;
  }

  // context_packs[] — manifest.yaml paths; vendor the parent dir
  const rawContextPacks = authorParsed["context_packs"];
  if (Array.isArray(rawContextPacks) && rawContextPacks.length > 0) {
    const contextPacks = rawContextPacks.filter((s): s is string => typeof s === "string" && s.length > 0);
    for (const declared of contextPacks) {
      const parentRel = nodePath.dirname(declared);
      if (parentRel === ".") continue; // declared at root; nothing meaningful to vendor
      vendorDir(parentRel, `context_pack parent of '${declared}'`);
    }
    if (contextPacks.length > 0) result.contextPacks = contextPacks;
  }

  // agent_images[] — dir paths
  const rawAgentImages = authorParsed["agent_images"];
  if (Array.isArray(rawAgentImages) && rawAgentImages.length > 0) {
    const agentImages = rawAgentImages.filter((s): s is string => typeof s === "string" && s.length > 0);
    for (const declared of agentImages) vendorDir(declared, "agent_image");
    if (agentImages.length > 0) result.agentImages = agentImages;
  }

  return result;
}

/** Scan the exact finalized staging tree that will be packed, including generated files. */
export function assertShippableStagingTree(
  staging: string,
  reader: Pick<BundleFileReader, "listDirectory" | "readBytes">,
): void {
  const sources: { path: string; bytes: Buffer }[] = [];
  const walk = (current: string): void => {
    const entries = [...reader.listDirectory(current)].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = nodePath.join(current, entry.name);
      if (entry.kind === "directory") {
        walk(absolute);
      } else if (entry.kind === "file") {
        sources.push({
          path: nodePath.relative(staging, absolute).split(nodePath.sep).join("/"),
          bytes: Buffer.from(reader.readBytes(absolute)),
        });
      } else {
        throw new Error(`Public artifact substance refusal: unsupported staged entry '${nodePath.relative(staging, absolute)}'`);
      }
    }
  };
  walk(staging);
  assertShippableSubstance(sources);
}
