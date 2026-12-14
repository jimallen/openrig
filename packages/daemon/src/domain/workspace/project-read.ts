import * as path from "node:path";
import { parse, YAMLParseError } from "yaml";
import type { SettingsReader } from "../user-settings/ports.js";
import { NODE_FILE_PRECEDENCE } from "../scope/ports.js";
import { decodeUtf8, type FileReader } from "../files/files-ports.js";
import { readProjectCatalog, selectCatalogProject, yamlObject, ProjectReadError, type CatalogReader } from "./project-catalog.js";

/** What a project read needs from the file system: the catalog reads, plus a directory listing. */
export type ProjectReader = CatalogReader & Pick<FileReader, "readDirectory">;

export interface ProjectReadDeps {
  readonly reader?: ProjectReader | undefined;
  readonly settingsStore: Pick<SettingsReader, "resolveOne"> | undefined;
}

export interface ProjectSelectionInput {
  readonly projectId: string | undefined;
  readonly expectedRoot?: string | undefined;
}

export interface ProjectReadRefusal {
  readonly code: string;
  readonly message: unknown;
}

function requireProjectReader(reader: ProjectReader | undefined): ProjectReader {
  if (!reader) throw new ProjectReadError("source_unavailable", "the file system is not wired into this app (createApp needs fileIo)");
  return reader;
}

export interface ProjectRead { id: string; root: string; name: string; sourcePath: string | null; missionsRoot: string; error?: string }

export function projectCatalogPaths(settingsStore: Pick<SettingsReader, "resolveOne"> | undefined): { workspace: string; catalog: string } {
  const workspace = settingsStore?.resolveOne("workspace.root").value;
  if (typeof workspace !== "string" || !workspace) throw new ProjectReadError("workspace_root_missing", "Workspace root is not configured");
  const configured = settingsStore?.resolveOne("workspace.catalog_path").value;
  return { workspace, catalog: typeof configured === "string" && configured ? configured : path.join(workspace, "workspace.yaml") };
}
export function insideProject(reader: ProjectReader, root: string, target: string): string {
  const actual = reader.realPath(target);
  if (actual === undefined) throw new Error(`ENOENT: no such file or directory, realpath '${target}'`);
  const rel = path.relative(root, actual);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) throw new ProjectReadError("project_path_escape", `Source is outside selected project: ${target}`);
  return actual;
}
export function workSource(reader: ProjectReader, root: string, dir: string, validate = true): string {
  insideProject(reader, root, dir);
  const source = NODE_FILE_PRECEDENCE.map(name => path.join(dir, name)).find(file => reader.exists(file));
  if (!source) throw new ProjectReadError("source_unavailable", `No work source at ${dir}`);
  insideProject(reader, root, source);
  if (!validate) return source;
  const read = reader.readBytes(source);
  if (read.kind !== "read") throw new Error(read.message);
  const text = decodeUtf8(read.bytes);
  if (text.startsWith("---")) {
    const end = text.indexOf("\n---", 3);
    if (end < 0) throw new ProjectReadError("source_invalid", `Unterminated frontmatter: ${source}`);
    let value: unknown;
    try { value = parse(text.slice(3, end)); }
    catch (err) {
      if (!(err instanceof YAMLParseError)) throw err;
      const at = err.linePos?.[0];
      throw new ProjectReadError("source_invalid", `Invalid frontmatter: ${source} (${err.code}${at ? `, line ${String(at.line)}, column ${String(at.col)}` : ""}). Read the source to correct it.`);
    }
    if (value !== null && (typeof value !== "object" || Array.isArray(value))) throw new ProjectReadError("source_invalid", `Invalid frontmatter: ${source}`);
  }
  return source;
}
function insideRealPath(reader: ProjectReader, root: string): string {
  const real = reader.realPath(root);
  if (real === undefined) throw new Error(`ENOENT: no such file or directory, realpath '${root}'`);
  return real;
}
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function projectEntry(reader: ProjectReader, id: string, root: string): ProjectRead {
  const p: ProjectRead = { id, root, name: id, sourcePath: null, missionsRoot: path.join(root, "missions") };
  try {
    p.root = insideRealPath(reader, root);
    const manifest = path.join(p.root, "project.yaml");
    const value = reader.exists(manifest) ? yamlObject(reader, insideProject(reader, p.root, manifest)) : {};
    const metadata = asRecord(value["metadata"]);
    const declared = value["id"] ?? metadata?.["id"];
    if (declared && declared !== id) throw new ProjectReadError("project_identity_conflict", `Catalog ${id} conflicts with project identity ${typeof declared === "string" || typeof declared === "number" ? String(declared) : JSON.stringify(declared)}`);
    p.name = typeof metadata?.["name"] === "string" ? metadata["name"] : id;
    const missionsConfig = asRecord(value["missions"]);
    const missions = missionsConfig?.["root"] ?? "missions";
    if (typeof missions !== "string" || path.isAbsolute(missions) || missions.split(/[\\/]/).includes("..")) throw new ProjectReadError("missions_root_escape", "Invalid project missions.root");
    p.missionsRoot = path.resolve(p.root, missions);
    p.sourcePath = workSource(reader, p.root, p.root);
    if (reader.exists(p.missionsRoot)) insideProject(reader, p.root, p.missionsRoot);
  } catch (err) { p.error = (err as Error).message; }
  return p;
}
export function listProjects(deps: ProjectReadDeps): { catalogPath: string; projects: ProjectRead[] } {
  const { workspace, catalog } = projectCatalogPaths(deps.settingsStore);
  const reader = requireProjectReader(deps.reader);
  const entries = readProjectCatalog(reader, catalog);
  if (entries) return { catalogPath: catalog, projects: entries.map(e => projectEntry(reader, e.id, path.resolve(path.dirname(catalog), e.root))) };
  // Uncatalogued workspaces keep their existing single-project authority.
  const manifest = path.join(workspace, "project.yaml");
  const value = reader.exists(manifest) ? yamlObject(reader, manifest) : {};
  const metadata = asRecord(value["metadata"]);
  const rawId = value["id"] ?? metadata?.["id"];
  const projectId = typeof rawId === "string" && rawId ? rawId : "workspace";
  return { catalogPath: catalog, projects: [projectEntry(reader, projectId, workspace)] };
}
function lookupProject(deps: ProjectReadDeps, id: string): ProjectRead {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new ProjectReadError("invalid_project", "Invalid project ID");
  const { catalog } = projectCatalogPaths(deps.settingsStore);
  const reader = requireProjectReader(deps.reader);
  const selected = selectCatalogProject(reader, catalog, id);
  const p = selected ? projectEntry(reader, selected.id, selected.root) : listProjects(deps).projects.find(p => p.id === id);
  if (!p) throw new ProjectReadError("project_not_found", `Project ${id} is unavailable`);
  return p;
}
function usableProject(reader: ProjectReader, p: ProjectRead): ProjectRead {
  if (p.error) throw new ProjectReadError("project_unavailable", `${p.id}: ${p.error}`);
  if (!reader.exists(p.missionsRoot)) throw new ProjectReadError("missions_unavailable", `${p.id}: missions root is unavailable: ${p.missionsRoot}`);
  return p;
}
/** One catalog project by id, with the same resolution and checks as `?project=` selection. */
export function projectById(deps: ProjectReadDeps, id: string): ProjectRead {
  const reader = requireProjectReader(deps.reader);
  return usableProject(reader, lookupProject(deps, id));
}
export function selectedProject(deps: ProjectReadDeps, selection: ProjectSelectionInput): ProjectRead | null {
  const id = selection.projectId;
  if (id === undefined) return null;
  const p = lookupProject(deps, id);
  if (selection.expectedRoot && selection.expectedRoot !== p.root) throw new ProjectReadError("project_changed", `Project ${id} root changed; choose it again`);
  return usableProject(requireProjectReader(deps.reader), p);
}
function refusalMessage(err: unknown): unknown {
  if (err === null || err === undefined) {
    throw new TypeError(`Cannot read properties of ${String(err)} (reading 'message')`);
  }
  if (typeof err === "object" || typeof err === "function") {
    return "message" in err ? err.message : undefined;
  }
  return undefined;
}
export function projectReadRefusal(err: unknown): ProjectReadRefusal {
  return {
    code: err instanceof ProjectReadError ? err.code : "project_source_unavailable",
    message: refusalMessage(err),
  };
}
export function projectMission(reader: ProjectReader, p: ProjectRead, mission: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(mission)) throw new ProjectReadError("invalid_mission", "Invalid mission directory");
  const dir = path.join(p.missionsRoot, mission);
  workSource(reader, p.root, dir);
  const slices = path.join(dir, "slices");
  if (reader.exists(slices)) {
    insideProject(reader, p.root, slices);
    const listing = reader.readDirectory(slices);
    if (listing.kind !== "listed") throw new Error(listing.message);
    for (const child of listing.entries) {
      // Keep containment checks for every source consumed by mission readers.
      // A child's syntax belongs to that child's read, not its healthy siblings.
      // (A listing reports a link as `other`, so `kind !== "file"` keeps the base's directory-or-link rule.)
      if (child.kind !== "file") {
        const childDir = insideProject(reader, p.root, path.join(slices, child.name));
        const source = NODE_FILE_PRECEDENCE.map(name => path.join(childDir, name)).find(file => reader.exists(file));
        if (source) insideProject(reader, p.root, source);
      }
    }
  }
  return dir;
}
