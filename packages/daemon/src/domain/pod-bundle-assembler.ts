import { SHIPPED_CULTURE_PREFIX } from "./culture-file-ref.js";
import nodePath from "node:path";
import type { Clock } from "./time-values.js";
import { RigSpecCodec } from "./rigspec-codec.js";
import { RigSpecSchema } from "./rigspec-schema.js";
import { assertShippableSubstance, resolveAgentRef, type AgentResolverFsOps } from "./agent-resolver.js";
import { serializePodBundleManifest, type PodBundleManifest, type PodBundleAgentEntry, type PodBundleAgentImportEntry, type BundleProvenance, type BundleCompatibility } from "./bundle/ports.js";
import type { StartupBlock } from "./startup-block.js";
import type { CultureFileCheck, GuardedFileCheck } from "./culture-file-guard.js";
import {
  isRecoverableVendoredFailure, readContainedVendoredFile, VendoredFileUnavailable, VendoredTreeBudget,
  type VendoredFileUnavailableReason, type VendoredReadDeps, type VendoredRealPath,
} from "./vendored-file-guard.js";

/** A source file's permission bits, or why they could not be read (workspaces-ca02.5): the bundle's words, mapped at the edge. */
export type VendoredFileMode =
  | { kind: "mode"; mode: number }
  | { kind: "unavailable"; reason: VendoredFileUnavailableReason; message: string };

/** The culture-file guard refused the spec's culture file. A caller-correctable input error (route: 400). */
export class CultureFileRefused extends Error {}
export { VendoredFileRefused } from "./vendored-file-guard.js";

export interface PodAssemblerFsOps extends AgentResolverFsOps {
  /** Raw bytes, for files the bundle copies verbatim (agent packages, culture, docs, startup files). */
  readFileBuffer(path: string): Uint8Array;
  /**
   * The guarded reader for the rig's culture file (adapters/node-guarded-file-reader.ts `checkCultureFile`, over culture-file-guard.ts checkCultureFileWith): one open with
   * O_NOFOLLOW|O_NONBLOCK, regular file, one link, at most the size cap. Production wires it; when absent
   * (in-memory test filesystems) the culture file is read with `readFileBuffer` like any other rig file.
   */
  readCultureFile?(requested: string, resolvedPath: string): CultureFileCheck;
  /**
   * The guarded reader for every other file the bundle copies out of a folder (vendored persona folders, docs,
   * startup files): adapters/node-guarded-file-reader.ts `checkVendoredFile`, one open with O_NOFOLLOW|O_NONBLOCK, regular
   * file, one link, at most the per-file cap. REQUIRED in the type, like readPersonaFile, so a new production
   * construction that forgets it fails to compile. (The test tree is not type-checked, so an in-memory test
   * filesystem may omit it; the assembler then falls back to `readFileBuffer`.)
   */
  readVendoredFile(requested: string, resolvedPath: string): GuardedFileCheck;
  /** Where a bundled file's path really leads, in the bundle's words: the contained read's `resolve` (vendored-file-guard.ts). */
  resolveVendoredPath(path: string): VendoredRealPath;
  realpath(path: string): string;
  /** Required: bundle create must read each persona's agent.yaml through the guard (see agent-ref-guard.ts). */
  readPersonaFile(path: string): string;
  mkdirp(path: string): void;
  /** Source permission bits, used to preserve executable bundle assets. */
  fileMode?(path: string): VendoredFileMode;
  writeFile(path: string, content: string | Uint8Array, mode?: number): void;
  copyDir(src: string, dest: string): void;
  /** Every file under a folder (links not followed). A folder it cannot list is answered to `onUnreadable` with the reason; it
   *  is skipped when that returns true and thrown as the platform raised it otherwise. */
  listFiles(dirPath: string, onUnreadable?: (path: string, reason: VendoredFileUnavailableReason) => boolean): string[];
}

export interface PodAssembleOptions {
  rigRoot: string;
  rigSpecPath: string;
  outputDir: string;
  bundleName: string;
  bundleVersion: string;
  /**
   * Optional Item-1 provenance input. Caller fills the fields it knows
   * (sourceHost, authorSession, daemonVersion, cliVersion, sourceRigId,
   * sourceRigName, notes). The assembler mirrors root createdAt into
   * provenance.createdAt unless caller pre-set it (caller value wins
   * for test determinism). Missing block = no provenance recorded
   * (backward compat).
   */
  provenance?: BundleProvenance | undefined;
  /**
   * Optional Item-2 compatibility input. Caller declares minimum
   * daemon + CLI versions and optional schema_version reaffirmation.
   * Missing block = no compatibility recorded (backward compat).
   */
  compatibility?: BundleCompatibility | undefined;
}

export interface PodAssembleResult {
  manifest: PodBundleManifest;
  collectedFiles: string[];
  warnings?: string[];
}

/**
 * Pod-aware bundle assembler. Walks embedded pod members' agent_ref to
 * collect AgentSpecs and their resources/imports. Produces a self-contained
 * bundle with rewritten refs.
 */
export class PodBundleAssembler {
  private fs: PodAssemblerFsOps;
  private readonly clock: Clock;

  constructor(deps: { fsOps: PodAssemblerFsOps; clock: Clock }) {
    this.fs = deps.fsOps;
    this.clock = deps.clock;
  }

  /**
   * Assemble a pod-aware bundle from a rig spec.
   * @param opts - assembly options
   * @returns manifest and list of collected files
   */
  assemble(opts: PodAssembleOptions): PodAssembleResult {
    // 1. Parse + validate rig spec
    if (!this.fs.exists(opts.rigSpecPath)) {
      throw new Error(`Rig spec not found: ${opts.rigSpecPath}`);
    }
    const rigSpecYaml = this.fs.readFile(opts.rigSpecPath);
    const raw = RigSpecCodec.parse(rigSpecYaml);
    const validation = RigSpecSchema.validate(raw);
    if (!validation.valid) {
      throw new Error(`Invalid rig spec: ${validation.errors.join("; ")}`);
    }
    const rigSpec = RigSpecSchema.normalize(raw as Record<string, unknown>);

    // 2. Collect all files
    const collectedFiles: string[] = [];
    const agentEntries: PodBundleAgentEntry[] = [];
    const resolvedAgentPaths: Set<string> = new Set();
    const unresolvedSkills: Set<string> = new Set();

    // 2a. Rig spec — written after ref rewriting (deferred to step 4)
    this.fs.mkdirp(opts.outputDir);
    collectedFiles.push("rig.yaml");

    // Track ref rewrites: originalRef -> vendored local: ref
    const refRewrites: Map<string, string> = new Map();

    // 2b. Culture file
    // A shipped: culture_file (workspaces-o9o.52) names the installing host's own OpenRig specs: it is portable as written, so the
    // bundle keeps the reference and vendors nothing.
    if (rigSpec.cultureFile && !rigSpec.cultureFile.startsWith(SHIPPED_CULTURE_PREFIX)) {
      this.collectRigFile(rigSpec.cultureFile, opts.rigRoot, opts.outputDir, collectedFiles, true);
    }

    // 2b2. Docs files — required when declared (unlike culture/startup which are optional)
    if (rigSpec.docs) {
      for (const doc of rigSpec.docs) {
        const absPath = nodePath.resolve(opts.rigRoot, doc.path);
        if (!this.fs.exists(absPath)) {
          throw new Error(`Declared doc file not found: ${doc.path} (resolved to ${absPath}). Remove it from the docs field or create the file.`);
        }
        this.collectRigFile(doc.path, opts.rigRoot, opts.outputDir, collectedFiles);
      }
    }

    // 2c. Rig startup files
    this.collectStartupFiles(rigSpec.startup, opts.rigRoot, opts.outputDir, collectedFiles);

    // 2d. Walk pods
    for (const pod of rigSpec.pods) {
      // Pod startup files
      this.collectStartupFiles(pod.startup, opts.rigRoot, opts.outputDir, collectedFiles);

      for (const member of pod.members) {
        // Member startup files
        this.collectStartupFiles(member.startup, opts.rigRoot, opts.outputDir, collectedFiles);

        // Terminal members are bundle-native sentinels, not vendored agents.
        if (member.agentRef === "builtin:terminal") {
          continue;
        }

        // Resolve agent_ref
        const result = resolveAgentRef(member.agentRef, opts.rigRoot, this.fs);
        if (!result.ok) {
          throw new Error(`Failed to resolve agent_ref "${member.agentRef}" for member ${pod.id}.${member.id}: ${result.code === "validation_failed" ? (result as { errors: string[] }).errors.join("; ") : (result as { error: string }).error}`);
        }

        // Limit recoverable read errors to the resolved agents' declared skill trees.
        const declaredSkills = [result.resolved, ...result.imports].flatMap(agent =>
          agent.spec.resources.skills.map(skill => ({
            path: nodePath.resolve(agent.sourcePath, skill.path),
            warning: `Agent "${agent.spec.name}" has unresolved declared skill "${skill.id}" at "${skill.path}" (missing or inaccessible)`,
          })),
        );
        for (const skill of declaredSkills) if (!this.fs.exists(skill.path)) unresolvedSkills.add(skill.warning);
        const onUnreadable = (path: string, reason: VendoredFileUnavailableReason): boolean => {
          if (!isRecoverableVendoredFailure(reason)) return false;
          const affected = declaredSkills.filter(skill => path === skill.path || path.startsWith(skill.path + nodePath.sep));
          for (const skill of affected) unresolvedSkills.add(skill.warning);
          return affected.length > 0;
        };

        // Dedup: skip if already collected (but still record rewrite)
        const agentVendorPath = `agents/${result.resolved.spec.name}`;
        refRewrites.set(member.agentRef, `local:${agentVendorPath}`);

        if (resolvedAgentPaths.has(result.resolved.sourcePath)) continue;
        resolvedAgentPaths.add(result.resolved.sourcePath);
        this.vendorDirectory(result.resolved.sourcePath, nodePath.join(opts.outputDir, agentVendorPath), collectedFiles, agentVendorPath, onUnreadable);

        // Collect import entries — always record provenance, only vendor once
        const importEntries: PodBundleAgentImportEntry[] = [];
        for (const imp of result.imports) {
          const importVendorPath = `agents/${imp.spec.name}`;

          // Vendor files only once (dedup by path), but always record importEntry
          if (!resolvedAgentPaths.has(imp.sourcePath)) {
            resolvedAgentPaths.add(imp.sourcePath);
            this.vendorDirectory(imp.sourcePath, nodePath.join(opts.outputDir, importVendorPath), collectedFiles, importVendorPath, onUnreadable);
          }

          importEntries.push({
            name: imp.spec.name,
            version: imp.spec.version,
            path: importVendorPath,
            originalRef: this.findOriginalImportRef(result.resolved.spec, imp.spec.name, result.imports),
            hash: imp.hash,
          });
        }

        // Rewrite vendored agent.yaml import refs to local: vendored paths
        if (result.imports.length > 0) {
          this.rewriteAgentYamlImportRefs(
            nodePath.join(opts.outputDir, agentVendorPath, "agent.yaml"),
            agentVendorPath,
            result.imports.map((imp) => ({
              originalRef: this.findOriginalImportRef(result.resolved.spec, imp.spec.name, result.imports),
              vendoredPath: `agents/${imp.spec.name}`,
            })),
          );
        }

        agentEntries.push({
          name: result.resolved.spec.name,
          version: result.resolved.spec.version,
          path: agentVendorPath,
          originalRef: member.agentRef,
          hash: result.resolved.hash,
          importEntries,
        });
      }
    }

    // 3. Write rewritten rig.yaml with vendored agent_ref values
    const rewrittenRigYaml = this.rewriteRigSpecRefs(rigSpecYaml, refRewrites);
    this.fs.writeFile(nodePath.join(opts.outputDir, "rig.yaml"), rewrittenRigYaml);

    // 4. Build manifest
    const createdAt = this.clock.now();
    const manifest: PodBundleManifest = {
      schemaVersion: 2,
      name: opts.bundleName,
      version: opts.bundleVersion,
      createdAt,
      rigSpec: "rig.yaml",
      agents: agentEntries,
      cultureFile: rigSpec.cultureFile,
    };
    if (opts.provenance) {
      manifest.provenance = {
        ...opts.provenance,
        createdAt: opts.provenance.createdAt ?? createdAt,
      };
    }
    const warnings = [...unresolvedSkills];
    if (warnings.length > 0) {
      // Reuse durable provenance notes so inspect and recovery see the same caveat.
      const warning = warnings.join("; ");
      manifest.provenance = {
        ...(manifest.provenance ?? { createdAt }),
        notes: manifest.provenance?.notes ? `${manifest.provenance.notes} | ${warning}` : warning,
      };
    }
    if (opts.compatibility) {
      manifest.compatibility = { ...opts.compatibility };
    }

    // Write manifest
    this.fs.writeFile(
      nodePath.join(opts.outputDir, "bundle.yaml"),
      serializePodBundleManifest(manifest),
    );
    collectedFiles.push("bundle.yaml");

    return { manifest, collectedFiles, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  private collectRigFile(relPath: string, rigRoot: string, outputDir: string, collected: string[], guardedCulture = false): void {
    const root = nodePath.resolve(rigRoot);
    const absPath = nodePath.resolve(root, relPath);
    if (absPath !== root && !absPath.startsWith(nodePath.join(root, nodePath.sep))) {
      throw new Error(`Path traversal detected: "${relPath}" escapes rig root`);
    }
    if (!this.fs.exists(absPath)) return; // optional files may not exist
    const realRoot = this.fs.realpath(root);
    const realPath = this.fs.realpath(absPath);
    if (realPath !== realRoot && !realPath.startsWith(nodePath.join(realRoot, nodePath.sep))) {
      throw new Error(`"${relPath}" resolves outside the rig root through a symlink; copy the file into the rig to bundle it`);
    }
    let content: Uint8Array;
    if (guardedCulture && this.fs.readCultureFile) {
      // The culture file is injected into every seat's startup context, so it gets the same refusal the
      // delivery path applies (a FIFO would hang this read; an oversize or hard-linked file would be bundled).
      const checked = this.fs.readCultureFile(relPath, realPath);
      if (!checked.ok) throw new CultureFileRefused(checked.message);
      content = checked.raw;
    } else if (typeof this.fs.readVendoredFile === "function") {
      // Docs and startup files: the rig-root containment above is the folder check; the guard stops a FIFO
      // or device from stalling the read and caps a runaway file.
      content = readContainedVendoredFile(this.vendoredReadDeps(), null, relPath, realPath);
    } else {
      content = this.fs.readFileBuffer(realPath);
    }
    const sourceMode = this.sourceMode(realPath);
    const mode = sourceMode === undefined ? undefined : sourceMode | 0o600;
    assertShippableSubstance([{ path: relPath, bytes: content }]);
    this.fs.mkdirp(nodePath.dirname(nodePath.join(outputDir, relPath)));
    this.fs.writeFile(nodePath.join(outputDir, relPath), content, mode);
    collected.push(relPath);
  }

  private collectStartupFiles(startup: StartupBlock | undefined, rigRoot: string, outputDir: string, collected: string[]): void {
    if (!startup) return;
    for (const file of startup.files) {
      this.collectRigFile(file.path, rigRoot, outputDir, collected);
    }
  }

  private vendoredReadDeps(): VendoredReadDeps {
    return {
      realpath: (p) => this.fs.realpath(p),
      resolve: (p) => this.fs.resolveVendoredPath(p),
      check: (requested, resolved) => this.fs.readVendoredFile(requested, resolved),
    };
  }

  /** A source file's permission bits; a file whose bits cannot be read is unavailable, with the platform's message. */
  private sourceMode(path: string): number | undefined {
    const answer = this.fs.fileMode?.(path);
    if (answer === undefined || answer.kind === "mode") return answer?.mode;
    throw new VendoredFileUnavailable(answer.message, answer.reason);
  }

  private vendorDirectory(srcDir: string, destDir: string, collected: string[], relPrefix: string, onUnreadable?: (path: string, reason: VendoredFileUnavailableReason) => boolean): void {
    const files = this.fs.listFiles(srcDir, onUnreadable);
    const sources: { file: string; content: Uint8Array; mode: number | undefined }[] = [];
    // listFiles does not follow symlinks (a link to a directory is listed as one entry and refused below), but
    // reading a listed entry does, so every read is held to the folder's REAL root and the guarded reader.
    const deps = typeof this.fs.readVendoredFile === "function" ? this.vendoredReadDeps() : undefined;
    const realRoot = deps ? this.fs.realpath(srcDir) : null;
    const budget = new VendoredTreeBudget(`persona folder "${relPrefix}"`);
    for (const file of files) {
      const sourcePath = nodePath.join(srcDir, file);
      try {
        const content = deps
          ? readContainedVendoredFile(deps, realRoot, nodePath.join(relPrefix, file), sourcePath)
          : this.fs.readFileBuffer(sourcePath);
        budget.take(content.byteLength);
        sources.push({ file, content, mode: this.sourceMode(sourcePath) });
      } catch (error) {
        // Only a file the bundle could not have (missing, inaccessible) is recoverable; a refusal or any other failure is thrown.
        if (!(error instanceof VendoredFileUnavailable) || !onUnreadable?.(sourcePath, error.reason)) throw error;
      }
    }
    assertShippableSubstance(sources.map(({ file, content }) => ({
      path: nodePath.join(relPrefix, file),
      bytes: content,
    })));
    this.fs.mkdirp(destDir);
    for (const { file, content, mode } of sources) {
      const destPath = nodePath.join(destDir, file);
      this.fs.mkdirp(nodePath.dirname(destPath));
      // Staging may rewrite this file later; keep execute/access bits while
      // allowing the staging owner to read and write read-only sources.
      this.fs.writeFile(destPath, content, mode === undefined ? undefined : mode | 0o600);
      collected.push(nodePath.join(relPrefix, file).replace(/\\/g, "/"));
    }
  }

  private findOriginalImportRef(spec: import("./agent-manifest.js").AgentSpec, importName: string, resolvedImports: import("./agent-resolver.js").ResolvedAgentSpec[]): string {
    // Match by resolved spec name to original import ref
    for (let i = 0; i < spec.imports.length; i++) {
      const resolved = resolvedImports[i];
      const specImport = spec.imports[i];
      if (resolved && specImport && resolved.spec.name === importName) {
        return specImport.ref;
      }
    }
    return `unknown:${importName}`;
  }

  private rewriteAgentYamlImportRefs(
    vendoredAgentYamlPath: string,
    agentVendorDir: string,
    importMappings: { originalRef: string; vendoredPath: string }[],
  ): void {
    if (!this.fs.exists(vendoredAgentYamlPath)) return;
    const content = this.fs.readFile(vendoredAgentYamlPath);
    let rewritten = content;
    for (const mapping of importMappings) {
      // Compute relative path from agent dir to vendored import dir
      const rel = nodePath.relative(agentVendorDir, mapping.vendoredPath).replace(/\\/g, "/");
      const localRef = `local:${rel}`;
      // Replace the original ref with the vendored local: ref
      rewritten = rewritten.replace(mapping.originalRef, localRef);
    }
    this.fs.writeFile(vendoredAgentYamlPath, rewritten);
  }

  private rewriteRigSpecRefs(originalYaml: string, refRewrites: Map<string, string>): string {
    // Parse as raw object, rewrite agent_ref values, re-serialize
    const raw = RigSpecCodec.parse(originalYaml) as Record<string, unknown>;
    const pods = raw["pods"] as Record<string, unknown>[] | undefined;
    if (pods) {
      for (const pod of pods) {
        const members = pod["members"] as Record<string, unknown>[] | undefined;
        if (members) {
          for (const member of members) {
            const originalRef = member["agent_ref"] as string;
            const rewritten = refRewrites.get(originalRef);
            if (rewritten) {
              member["agent_ref"] = rewritten;
            }
          }
        }
      }
    }
    return RigSpecCodec.serialize(RigSpecSchema.normalize(raw));
  }
}
