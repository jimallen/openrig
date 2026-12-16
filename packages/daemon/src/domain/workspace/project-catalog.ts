import * as path from "node:path";
import { parse } from "yaml";
import { decodeUtf8, type FileReader } from "../files/files-ports.js";

/** What the catalog reads need from the file system: whether a file is there, its bytes, and where a path really is. */
export type CatalogReader = Pick<FileReader, "exists" | "readBytes" | "realPath">;

export class ProjectReadError extends Error {
  readonly code: string;
  readonly candidates: string[] | undefined;
  constructor(code: string, message: string, candidates?: string[]) {
    super(message);
    this.code = code;
    this.candidates = candidates;
  }
}
export function yamlObject(reader: CatalogReader, file: string): Record<string, unknown> {
  try {
    const read = reader.readBytes(file);
    if (read.kind !== "read") throw new Error(read.message);
    const value: unknown = parse(decodeUtf8(read.bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a YAML object");
    return value as Record<string, unknown>;
  } catch (err) { throw new ProjectReadError("workspace_catalog_invalid", `${file}: ${(err as Error).message}`); }
}
/** The existing workspace.yaml catalog, shared by work-install and project reads. */
export function readProjectCatalog(reader: CatalogReader, catalogPath: string): { id: string; root: string }[] | null {
  if (!reader.exists(catalogPath)) return null;
  const entries = yamlObject(reader, catalogPath)["projects"];
  const isCatalogEntry = (e: unknown): e is { id: string; root: string } =>
    typeof e === "object" && e !== null && !Array.isArray(e)
    && typeof (e as Record<string, unknown>)["id"] === "string"
    && typeof (e as Record<string, unknown>)["root"] === "string";
  if (!Array.isArray(entries) || !entries.every(isCatalogEntry))
    throw new ProjectReadError("workspace_catalog_invalid", `${catalogPath} projects must each declare string id and root values`);
  const ids = entries.map(e => e.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate) throw new ProjectReadError("project_identity_ambiguous", `project id '${duplicate}' names multiple roots in ${catalogPath}`);
  return entries.map(e => ({ id: e.id, root: e.root }));
}
export function selectCatalogProject(reader: CatalogReader, catalogPath: string, selectedId?: string): { id: string; root: string } | null {
  const projects = readProjectCatalog(reader, catalogPath);
  if (!projects) return null;
  const candidates = projects.map(p => p.id);
  const [onlyProject] = projects;
  const id = selectedId ?? (projects.length === 1 ? onlyProject?.id : undefined);
  if (!id) throw new ProjectReadError("project_required", "multiple projects are declared; select one with --project", candidates);
  const selected = projects.find(p => p.id === id);
  if (!selected) throw new ProjectReadError("project_not_found", `project '${id}' is not declared in ${catalogPath}`, candidates);
  const nominal = path.resolve(path.dirname(catalogPath), selected.root);
  const root = reader.realPath(nominal);
  if (root === undefined) throw new ProjectReadError("project_root_missing", `project '${id}' root does not exist: ${nominal}`);
  return { id, root };
}
/** The rig of a canonical seat session (`member@rig`). Pod and member ids can't
 *  contain `@`, so the rig is everything after the first one. */
export function rigFromSession(sessionName: string | null | undefined): string | null {
  if (!sessionName) return null;
  const at = sessionName.indexOf("@");
  return at > 0 && at < sessionName.length - 1 ? sessionName.slice(at + 1) : null;
}

export type CatalogInferenceBasis = "rig" | "cwd" | "unclaimed";

function catalogEntries(reader: CatalogReader, catalogPath: string): unknown[] {
  try {
    const value = yamlObject(reader, catalogPath)["projects"];
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
function canonicalExisting(reader: CatalogReader, file: string): string | null {
  return reader.realPath(file) ?? null;
}
function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}
function selectInferred(reader: CatalogReader, catalogPath: string, id: string, selectedBy: CatalogInferenceBasis): { id: string; root: string; selectedBy: CatalogInferenceBasis } {
  const selected = selectCatalogProject(reader, catalogPath, id);
  if (!selected) throw new ProjectReadError("project_not_found", `project '${id}' is not declared in ${catalogPath}`);
  return { ...selected, selectedBy };
}

/** Steps 3-5 of project selection, used only where the catalog alone would stop
 *  with project_required: the calling rig's association (workspace.yaml
 *  `projects[].rigs`), then the unique deepest project root containing the
 *  working directory, then the only entry that no rig claims. The last keeps a
 *  user's own rigs on their project after a claimed project (a contributor
 *  bundle) is added beside it. None adds a refusal: an unusable signal is a
 *  warning, and no unique answer throws the original project_required.
 *  Shared by work-install and operating posture, so both pick the same project. */
export function inferCatalogProject(
  reader: CatalogReader,
  catalogPath: string,
  required: ProjectReadError,
  signals: { rigName?: string | null; cwd?: string | null | undefined },
  warnings: string[],
): { id: string; root: string; selectedBy: CatalogInferenceBasis } {
  const claims: Map<string, string[]> = new Map();
  const malformed: Set<string> = new Set();
  for (const entry of catalogEntries(reader, catalogPath)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { id, rigs } = entry as { id?: unknown; rigs?: unknown };
    if (typeof id !== "string" || rigs === undefined) continue;
    if (!Array.isArray(rigs) || !rigs.every((name) => typeof name === "string")) {
      warnings.push(`${catalogPath}: project '${id}' rigs must be a list of rig names; ignored it`);
      malformed.add(id);
      continue;
    }
    claims.set(id, rigs);
  }

  const rig = signals.rigName ?? null;
  if (rig) {
    const claimants = [...claims].filter(([, rigs]) => rigs.includes(rig)).map(([id]) => id);
    if (claimants.length > 1) {
      throw new ProjectReadError("project_required", `rig '${rig}' is listed under several projects in ${catalogPath}; select one with --project`, claimants);
    }
    const [singleClaimant] = claimants;
    if (singleClaimant !== undefined) return selectInferred(reader, catalogPath, singleClaimant, "rig");
  }

  const cwd = signals.cwd ? canonicalExisting(reader, signals.cwd) : null;
  if (cwd) {
    const containing: { id: string; root: string; depth: number }[] = [];
    for (const entry of readProjectCatalog(reader, catalogPath) ?? []) {
      const root = canonicalExisting(reader, path.resolve(path.dirname(catalogPath), entry.root));
      if (!root) {
        warnings.push(`project '${entry.id}' root does not exist; skipped it for working-directory selection`);
        continue;
      }
      if (inside(root, cwd)) containing.push({ id: entry.id, root, depth: root.split(path.sep).filter(Boolean).length });
    }
    const depth = Math.max(...containing.map((entry) => entry.depth));
    const deepest = containing.filter((entry) => entry.depth === depth);
    const [singleDeepest] = deepest;
    if (deepest.length === 1 && singleDeepest) return { id: singleDeepest.id, root: singleDeepest.root, selectedBy: "cwd" };
    if (deepest.length > 1) {
      throw new ProjectReadError(
        "project_required",
        `the working directory is inside several projects with the same root; select one with --project`,
        deepest.map((entry) => entry.id),
      );
    }
  }

  const unclaimed = (readProjectCatalog(reader, catalogPath) ?? [])
    .filter((entry) => !malformed.has(entry.id) && (claims.get(entry.id) ?? []).length === 0);
  const [singleUnclaimed] = unclaimed;
  if (unclaimed.length === 1 && singleUnclaimed) return selectInferred(reader, catalogPath, singleUnclaimed.id, "unclaimed");
  throw required;
}

/** Exact project membership; unscoped historical rows are not assigned to a selected project. */
export function belongsToProject(raw: string | null | undefined, id: string): boolean {
  try {
    const tags: unknown = JSON.parse(raw ?? "null");
    return Array.isArray(tags) && tags.flatMap(t => typeof t === "string" ? t.split(",").map(s => s.trim()) : []).includes(`project:${id}`);
  } catch { return false; }
}
