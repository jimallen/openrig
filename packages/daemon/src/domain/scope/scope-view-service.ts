// workspaces-43k2.95 (U18 F238): Domain service owning mission-level scope projection,
// summary/detail shaping, inline narrative reads, and uniform identifier + root-containment
// enforcement across both `?project=` and default-workspace roots.
import * as path from "node:path";
import {
  createProofPolicyRead,
  readMissionReadiness,
  type MissionReadiness,
  type ProofPolicyRead,
  type ProofReadFs,
} from "../proof/ports.js";
import {
  ProjectReadError,
  insideProject,
  workSource,
  type ProjectRead,
  type ProjectReader,
} from "../workspace/ports.js";
import {
  projectSliceScope,
  type ScopeFsDeps,
  type SliceScopeDetail,
  type SliceScopeSummary,
} from "./scope-view-projection.js";

const SAFE_SCOPE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Valid single path segment for a mission or slice identifier (no traversal or path separators). */
export function isValidScopeSegment(value: string): boolean {
  return SAFE_SCOPE_SEGMENT_RE.test(value);
}

function isRelativeEscape(rel: string): boolean {
  return path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`);
}

/**
 * Enforce lexical and (when present on disk) realpath containment of `target` inside `root`.
 * Used uniformly on the default-workspace branch so symlink or `..` escapes are refused
 * with the same fail-closed rigor as selected-project reads.
 */
export function assertInsideScopeRoot(fs: ScopeFsDeps, root: string, target: string): string {
  const lexicalRoot = path.resolve(root);
  const lexicalTarget = path.resolve(target);
  if (isRelativeEscape(path.relative(lexicalRoot, lexicalTarget))) {
    throw new ProjectReadError("scope_path_escape", `Source is outside scope root: ${target}`);
  }
  if (fs.realpath && fs.exists(root) && fs.exists(target)) {
    const actualRoot = fs.realpath(root);
    const actualTarget = fs.realpath(target);
    if (isRelativeEscape(path.relative(actualRoot, actualTarget))) {
      throw new ProjectReadError("scope_path_escape", `Source is outside scope root: ${target}`);
    }
    return actualTarget;
  }
  return lexicalTarget;
}

export interface ScopeSliceDetailRow extends SliceScopeDetail {
  readonly narrative: string | null;
  readonly error?: string;
  readonly sourcePath?: string;
}

export interface ScopeSliceSummaryRow extends SliceScopeSummary {
  readonly error?: string;
  readonly sourcePath?: string;
}

export interface ScopeMissionView {
  readonly mission: string;
  readonly slices: readonly (ScopeSliceDetailRow | ScopeSliceSummaryRow)[];
  readonly readiness?: MissionReadiness;
  readonly error?: string;
}

export interface ScopeMissionsOverview {
  readonly missions: ScopeMissionView[];
  readonly sources: Record<string, string>;
  readonly readErrors: string[];
  readonly project: ProjectRead | null;
}

export type ScopeMissionReadResult =
  | { readonly ok: true; readonly view: ScopeMissionView }
  | { readonly ok: false; readonly error: "mission_not_found"; readonly mission: string };

export type ScopeSliceReadResult =
  | { readonly ok: true; readonly detail: SliceScopeDetail }
  | { readonly ok: false; readonly error: "invalid_slice" }
  | { readonly ok: false; readonly error: "missing_params" }
  | { readonly ok: false; readonly error: "slice_not_found"; readonly mission: string; readonly slice: string };

export type ScopeNarrativeReadResult =
  | { readonly ok: true; readonly path: string; readonly content: string }
  | { readonly ok: false; readonly error: "invalid_slice" }
  | { readonly ok: false; readonly error: "missing_params" }
  | { readonly ok: false; readonly error: "narrative_not_found" };

export interface ScopeViewDeps {
  readonly fs: ScopeFsDeps;
  readonly proofFs: ProofReadFs;
  readonly projectReader?: (() => ProjectReader) | undefined;
  readonly validateProjectMission?: ((project: ProjectRead, mission: string) => string) | undefined;
  readonly proofPolicy?: (() => ProofPolicyRead) | undefined;
}

function toSummaryRow(slice: ScopeSliceDetailRow): ScopeSliceSummaryRow {
  return {
    ...(slice.readiness !== undefined ? { readiness: slice.readiness } : {}),
    dirName: slice.dirName,
    id: slice.id,
    displayName: slice.displayName,
    status: slice.status,
    stage: slice.stage,
    locks: slice.locks,
    proof: slice.proof,
    ...(slice.error !== undefined ? { error: slice.error } : {}),
    ...(slice.sourcePath !== undefined ? { sourcePath: slice.sourcePath } : {}),
  };
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createContainedScopeFs(
  baseFs: ScopeFsDeps,
  containmentRoot: string,
  selected: ProjectRead | null,
  reader: ProjectReader | null,
): ScopeFsDeps {
  const containmentResolved = path.resolve(containmentRoot);

  const assertTargetContained = (target: string): void => {
    if (selected && reader) {
      insideProject(reader, selected.root, target);
    } else {
      assertInsideScopeRoot(baseFs, containmentRoot, target);
    }
  };

  const isAncestorManifest = (target: string): boolean => {
    if (selected) return false;
    const baseName = path.basename(target);
    if (baseName !== "project.yaml" && baseName !== "mission.yaml") return false;
    const targetDir = path.dirname(path.resolve(target));
    const rel = path.relative(targetDir, containmentResolved);
    if (isRelativeEscape(rel)) return false;
    assertInsideScopeRoot(baseFs, targetDir, target);
    return true;
  };

  const isDirectProofFile = (target: string): boolean => {
    const resolved = path.resolve(target);
    return (
      path.basename(path.dirname(resolved)) === "proof" &&
      baseFs.exists(target) &&
      !baseFs.isDirectory(target)
    );
  };

  const checkFileRead = (target: string, mode: "text" | "bytes"): boolean => {
    if (isAncestorManifest(target)) return true;
    if (isDirectProofFile(target)) {
      try {
        assertTargetContained(target);
        return true;
      } catch (err) {
        // For C1 drop text reads (`readFile`), refuse/skip escaping proof files without
        // reading outside bytes (so swapped evidence symlinks still let `readSliceReadiness`
        // surface `unknown` state honestly), while `readBytes` throws fail-closed.
        if (mode === "text") return false;
        throw err;
      }
    }
    assertTargetContained(target);
    return true;
  };

  return {
    exists: (p) => baseFs.exists(p),
    isDirectory: (p) => baseFs.isDirectory(p),
    listDir: (p) => {
      if (!isAncestorManifest(p) && baseFs.exists(p)) {
        assertTargetContained(p);
      }
      return baseFs.listDir(p);
    },
    readFile: (p) => {
      if (!baseFs.exists(p)) return null;
      if (!checkFileRead(p, "text")) return null;
      return baseFs.readFile(p);
    },
    ...(baseFs.readBytes
      ? {
          readBytes: (p) => {
            if (!baseFs.exists(p)) return null;
            checkFileRead(p, "bytes");
            return baseFs.readBytes ? baseFs.readBytes(p) : null;
          },
        }
      : {}),
    ...(baseFs.realpath ? { realpath: (p) => (baseFs.realpath ? baseFs.realpath(p) : p) } : {}),
  };
}

/**
 * Wrap `ProofReadFs` so every manifest, slice manifest, judgment, and evidence read
 * performed by `readMissionReadiness` / `readSliceReadiness` enforces containment to
 * `containmentRoot` fail-closed before reading any bytes (workspaces-43k2.95, R217 F1).
 */
export function createContainedProofFs(
  baseProofFs: ProofReadFs,
  containmentRoot: string,
  selected: ProjectRead | null,
  reader: ProjectReader | null,
): ProofReadFs {
  const containmentResolved = path.resolve(containmentRoot);

  const assertTargetContained = (target: string): void => {
    if (selected && reader) {
      insideProject(reader, selected.root, target);
    } else {
      assertInsideScopeRoot(baseProofFs, containmentRoot, target);
    }
  };

  const isAncestorManifest = (target: string): boolean => {
    if (selected) return false;
    const baseName = path.basename(target);
    if (baseName !== "project.yaml" && baseName !== "mission.yaml") return false;
    const targetDir = path.dirname(path.resolve(target));
    const rel = path.relative(targetDir, containmentResolved);
    if (isRelativeEscape(rel)) return false;
    assertInsideScopeRoot(baseProofFs, targetDir, target);
    return true;
  };

  return {
    exists: (p) => baseProofFs.exists(p),
    isDirectory: (p) => baseProofFs.isDirectory(p),
    isFile: (p) => baseProofFs.isFile(p),
    isSymbolicLink: (p) => baseProofFs.isSymbolicLink(p),
    realpath: (p) => baseProofFs.realpath(p),
    listDir: (p) => {
      if (baseProofFs.exists(p)) {
        assertTargetContained(p);
      }
      return baseProofFs.listDir(p);
    },
    readFile: (p) => {
      if (!baseProofFs.exists(p)) return null;
      if (!isAncestorManifest(p)) {
        assertTargetContained(p);
      }
      return baseProofFs.readFile(p);
    },
    ...(baseProofFs.readBytes
      ? {
          readBytes: (p) => {
            if (!baseProofFs.exists(p)) return null;
            if (!isAncestorManifest(p)) {
              assertTargetContained(p);
            }
            return baseProofFs.readBytes ? baseProofFs.readBytes(p) : null;
          },
        }
      : {}),
  };
}

/**
 * Domain service owning mission/slice scope projection and uniform identifier +
 * root-containment enforcement across both `?project=` and default-workspace reads
 * (workspaces-43k2.95, U18 F238).
 */
export class ScopeViewProjectionService {
  private readonly deps: ScopeViewDeps;

  constructor(deps: ScopeViewDeps) {
    this.deps = deps;
  }

  private requireReader(): ProjectReader {
    if (!this.deps.projectReader) {
      throw new ProjectReadError("source_unavailable", "the file system is not wired into this app (createApp needs fileIo)");
    }
    return this.deps.projectReader();
  }

  private assertMissionValidAndContained(missionsRoot: string, mission: string, selected: ProjectRead | null): string {
    if (!isValidScopeSegment(mission)) {
      throw new ProjectReadError("invalid_mission", "Invalid mission directory");
    }
    if (selected) {
      if (this.deps.validateProjectMission) {
        return this.deps.validateProjectMission(selected, mission);
      }
      const reader = this.requireReader();
      const dir = path.join(selected.missionsRoot, mission);
      workSource(reader, selected.root, dir);
      return dir;
    }
    const dir = path.join(missionsRoot, mission);
    assertInsideScopeRoot(this.deps.fs, missionsRoot, dir);
    return dir;
  }

  private createContainedScopeFs(
    containmentRoot: string,
    selected: ProjectRead | null,
  ): ScopeFsDeps {
    return createContainedScopeFs(
      this.deps.fs,
      containmentRoot,
      selected,
      selected ? this.requireReader() : null,
    );
  }

  private createContainedProofFs(
    containmentRoot: string,
    selected: ProjectRead | null,
  ): ProofReadFs {
    return createContainedProofFs(
      this.deps.proofFs,
      containmentRoot,
      selected,
      selected ? this.requireReader() : null,
    );
  }

  private detailFor(
    missionsRoot: string,
    missionName: string,
    dirName: string,
    selected: ProjectRead | null,
    readPolicy: ProofPolicyRead,
    containedFs: ScopeFsDeps,
  ): ScopeSliceDetailRow | null {
    const sliceDir = path.join(missionsRoot, missionName, "slices", dirName);
    let sourcePath: string | undefined;
    try {
      if (!isValidScopeSegment(dirName)) {
        throw new ProjectReadError("invalid_slice", `Invalid slice directory: ${dirName}`);
      }
      if (selected) {
        const reader = this.requireReader();
        sourcePath = workSource(reader, selected.root, sliceDir, false);
        workSource(reader, selected.root, sliceDir);
      } else {
        assertInsideScopeRoot(this.deps.fs, missionsRoot, sliceDir);
      }
      const detail = projectSliceScope(containedFs, sliceDir, readPolicy, selected?.root);
      if (!detail) return null;
      // Narrative content rides inline for the `n` display only; projection never derives counts from it.
      let narrative: string | null = null;
      if (detail.progressPath) {
        if (selected) {
          insideProject(this.requireReader(), selected.root, detail.progressPath);
        } else {
          assertInsideScopeRoot(this.deps.fs, missionsRoot, detail.progressPath);
        }
        narrative = containedFs.readFile(detail.progressPath);
      }
      return {
        ...detail,
        narrative,
        ...(selected ? { sourcePath: workSource(this.requireReader(), selected.root, sliceDir) } : {}),
      };
    } catch (err) {
      return {
        dirName,
        id: null,
        displayName: dirName,
        error: errorMessageOf(err),
        ...(sourcePath ? { sourcePath } : {}),
        status: null,
        stage: null,
        locks: { spec: null, delivery: null },
        proof: { paired: 0, total: 0 },
        intent: "",
        miniRequirements: [],
        proofContract: [],
        progressPath: null,
        specShaShort: null,
        prdExists: false,
        narrative: null,
      };
    }
  }

  private projectMission(
    missionsRoot: string,
    name: string,
    wantDetail: boolean,
    selected: ProjectRead | null,
    readPolicy: ProofPolicyRead,
    containedFs: ScopeFsDeps,
    containedProofFs: ProofReadFs,
  ): ScopeMissionView {
    const dir = this.assertMissionValidAndContained(missionsRoot, name, selected);
    const slicesDir = path.join(dir, "slices");
    const slices = containedFs
      .listDir(slicesDir)
      .filter((s) => containedFs.isDirectory(path.join(slicesDir, s)))
      .map((s) => this.detailFor(missionsRoot, name, s, selected, readPolicy, containedFs))
      .filter((s): s is ScopeSliceDetailRow => s !== null);
    return {
      mission: name,
      slices: wantDetail ? slices : slices.map(toSummaryRow),
      readiness: readMissionReadiness(dir, containedProofFs, readPolicy, selected?.root),
    };
  }

  readMission(input: {
    readonly missionsRoot: string;
    readonly mission: string;
    readonly wantDetail: boolean;
    readonly selectedProject: ProjectRead | null;
  }): ScopeMissionReadResult {
    const readPolicy = this.deps.proofPolicy ? this.deps.proofPolicy() : createProofPolicyRead();
    const containmentRoot = input.selectedProject ? input.selectedProject.root : input.missionsRoot;
    const containedFs = this.createContainedScopeFs(containmentRoot, input.selectedProject);
    const containedProofFs = this.createContainedProofFs(containmentRoot, input.selectedProject);
    const dir = this.assertMissionValidAndContained(input.missionsRoot, input.mission, input.selectedProject);
    if (!containedFs.isDirectory(dir)) {
      return { ok: false, error: "mission_not_found", mission: input.mission };
    }
    return {
      ok: true,
      view: this.projectMission(input.missionsRoot, input.mission, input.wantDetail, input.selectedProject, readPolicy, containedFs, containedProofFs),
    };
  }

  listMissions(input: {
    readonly missionsRoot: string;
    readonly wantDetail: boolean;
    readonly selectedProject: ProjectRead | null;
  }): ScopeMissionsOverview {
    const readPolicy = this.deps.proofPolicy ? this.deps.proofPolicy() : createProofPolicyRead();
    const containmentRoot = input.selectedProject ? input.selectedProject.root : input.missionsRoot;
    const containedFs = this.createContainedScopeFs(containmentRoot, input.selectedProject);
    const containedProofFs = this.createContainedProofFs(containmentRoot, input.selectedProject);
    const missionNames = containedFs
      .listDir(input.missionsRoot)
      .filter((entry) => containedFs.isDirectory(path.join(input.missionsRoot, entry)));
    const readErrors: string[] = [];
    const sources: Record<string, string> = {};
    const missions: ScopeMissionView[] = missionNames.map((name) => {
      try {
        if (input.selectedProject) {
          sources[name] = workSource(
            this.requireReader(),
            input.selectedProject.root,
            path.join(input.missionsRoot, name),
            false,
          );
        }
        return this.projectMission(input.missionsRoot, name, input.wantDetail, input.selectedProject, readPolicy, containedFs, containedProofFs);
      } catch (err) {
        return { mission: name, slices: [], error: errorMessageOf(err) };
      }
    });
    return { missions, sources, readErrors, project: input.selectedProject };
  }

  readSlice(input: {
    readonly missionsRoot: string;
    readonly mission: string | undefined;
    readonly slice: string | undefined;
    readonly selectedProject: ProjectRead | null;
  }): ScopeSliceReadResult {
    if (input.mission) {
      this.assertMissionValidAndContained(input.missionsRoot, input.mission, input.selectedProject);
    }
    if (input.slice && !isValidScopeSegment(input.slice)) {
      return { ok: false, error: "invalid_slice" };
    }
    if (!input.mission || !input.slice) {
      return { ok: false, error: "missing_params" };
    }
    const sliceDir = path.join(input.missionsRoot, input.mission, "slices", input.slice);
    if (input.selectedProject) {
      workSource(this.requireReader(), input.selectedProject.root, sliceDir);
    } else {
      assertInsideScopeRoot(this.deps.fs, input.missionsRoot, path.join(input.missionsRoot, input.mission, "slices"));
      assertInsideScopeRoot(this.deps.fs, input.missionsRoot, sliceDir);
    }
    const containedFs = this.createContainedScopeFs(
      input.selectedProject ? input.selectedProject.root : input.missionsRoot,
      input.selectedProject,
    );
    const detail = projectSliceScope(containedFs, sliceDir, undefined, input.selectedProject?.root);
    return detail
      ? { ok: true, detail }
      : { ok: false, error: "slice_not_found", mission: input.mission, slice: input.slice };
  }

  readNarrative(input: {
    readonly missionsRoot: string;
    readonly mission: string | undefined;
    readonly slice: string | undefined;
    readonly selectedProject: ProjectRead | null;
  }): ScopeNarrativeReadResult {
    if (input.mission) {
      this.assertMissionValidAndContained(input.missionsRoot, input.mission, input.selectedProject);
    }
    if (input.slice && !isValidScopeSegment(input.slice)) {
      return { ok: false, error: "invalid_slice" };
    }
    if (!input.mission || !input.slice) {
      return { ok: false, error: "missing_params" };
    }
    const narrativePath = path.join(input.missionsRoot, input.mission, "slices", input.slice, "PROGRESS.md");
    if (input.selectedProject) {
      insideProject(this.requireReader(), input.selectedProject.root, narrativePath);
    } else {
      assertInsideScopeRoot(this.deps.fs, input.missionsRoot, path.join(input.missionsRoot, input.mission, "slices"));
      assertInsideScopeRoot(this.deps.fs, input.missionsRoot, path.join(input.missionsRoot, input.mission, "slices", input.slice));
      assertInsideScopeRoot(this.deps.fs, input.missionsRoot, narrativePath);
    }
    const containmentRoot = input.selectedProject ? input.selectedProject.root : input.missionsRoot;
    const containedFs = this.createContainedScopeFs(containmentRoot, input.selectedProject);
    const content = containedFs.readFile(narrativePath);
    return content !== null
      ? { ok: true, path: narrativePath, content }
      : { ok: false, error: "narrative_not_found" };
  }
}
