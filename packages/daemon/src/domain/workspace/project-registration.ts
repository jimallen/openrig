import nodePath from "node:path";
import { type Document, isMap, isScalar, isSeq, parse as parseYaml, parseDocument, type YAMLMap, type YAMLSeq } from "yaml";
import { decodeUtf8, type FileIo, type FileReader, type FileSnapshot } from "../files/files-ports.js";
import { projectManifestId } from "../bundle/ports.js";

/**
 * Registers a bundle's project in the workspace catalog and records which rig
 * works in it, before that rig's first turn.
 *
 * The record is an optional `rigs` list on the catalog entry:
 *   projects: [{ id, root, rigs: [<rig name>] }]
 * `rig context work-install` reads it to resolve a seat's project from its rig.
 * The entry names a catalog id and a root; nothing else stores the path.
 *
 * Rules (agreed with the work-install selection order):
 * 1. The catalog is found through workspace.catalog_path, never a literal.
 * 2. An existing catalog is never rewritten: every byte already there stays.
 *    A new entry is appended as text in the file's own indentation and line
 *    endings, and a rig joins an entry by a one-line edit of its `rigs: [...]`.
 *    Each edit is checked by re-parsing. When neither applies (for example a
 *    flow-style list), nothing is written and the result gives the exact line
 *    to add. Only a catalog created from scratch is written whole.
 * 3. An entry with the same id and the same canonical root is the same
 *    project: the rig name is added once, so reinstalling changes nothing.
 * 4. If the id is taken by another root, the root is registered under another
 *    id, or the rig is already listed under another project, nothing is
 *    written for that part. The result says so, with the fix; it is reported,
 *    never thrown.
 */

export interface ProjectRegistrationInput {
  /** Extracted project folder from the bundle (holds project.yaml). */
  bundleProjectDir: string;
  projectId: string;
  rigName: string;
  /** workspace.projects_root: the project folder is materialized at <projectsRoot>/<id>. */
  projectsRoot: string;
  /** workspace.root: a catalog written from scratch keeps it as the default project. */
  workspaceRoot: string;
  /** workspace.catalog_path. */
  catalogPath: string;
  /** The files context's file system: the catalog, the workspace manifest and the project folder go through it. */
  fileIo: FileIo;
}

export interface ProjectRegistrationResult {
  /** registered: entry added; associated: rig added to an existing entry; already_registered: nothing to change; conflict: nothing written for the catalog part. */
  status: "registered" | "associated" | "already_registered" | "conflict";
  projectId: string;
  projectRoot: string;
  catalogPath: string;
  rigName: string;
  /** The project folder already existed with different files; it was kept unchanged. */
  projectFolderKept?: boolean;
  detail?: string;
}

const CATALOG_HEADER = "schema: openrig.workspace/v0alpha1\n";

/** Create a missing catalog exclusively or replace the exact version read for the edit. */
function writeCatalog(fileIo: FileIo, target: string, text: string, expected: FileSnapshot | undefined): void {
  if (expected === undefined) {
    const created = fileIo.writer.createExclusively(target, text, { mode: 0o644 });
    if (created.kind === "exists") {
      const hint = fileIo.reader.exists(target) ? "" : " (the catalog path may be a dangling symlink)";
      throw new Error(`catalog changed while registering: ${target}${hint}`);
    }
    if (created.kind === "failed") throw new Error(created.message);
    return;
  }
  const written = fileIo.writer.replaceAtomically(target, text, { mode: expected.mode & 0o7777, expected });
  if (written.kind === "changed") throw new Error(`catalog changed while registering: ${target}`);
  if (written.kind === "failed") throw new Error(written.message);
}

/** The real path, or, for a folder not created yet, its real parent plus its name. */
function canonical(reader: FileReader, p: string): string {
  const real = reader.realPath(p);
  if (real !== undefined) return real;
  const parent = reader.realPath(nodePath.dirname(p));
  return parent !== undefined ? nodePath.join(parent, nodePath.basename(p)) : nodePath.resolve(p);
}

function listFiles(reader: FileReader, dir: string, prefix = ""): string[] {
  const out: string[] = [];
  const listing = reader.readDirectory(dir);
  if (listing.kind !== "listed") throw new Error(listing.message);
  for (const entry of listing.entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "directory") out.push(...listFiles(reader, nodePath.join(dir, entry.name), rel));
    else if (entry.kind === "file") out.push(rel);
  }
  return out;
}

/** The bytes of a file, or null when they cannot be read. */
function bytesOf(reader: FileReader, path: string): Uint8Array | null {
  const read = reader.readBytes(path);
  return read.kind === "read" ? read.bytes : null;
}

/** Copy the bundle's project folder into place unless something is already there. Returns true when an existing, different folder was kept. */
function materializeProjectFolder(fileIo: FileIo, source: string, target: string): boolean {
  const { reader, writer } = fileIo;
  if (!reader.exists(target)) {
    const made = writer.makeDirectory(nodePath.dirname(target));
    if (made.kind === "failed") throw new Error(made.message);
    const copied = writer.copyTree(source, target);
    if (copied.kind === "failed") throw new Error(copied.message);
    return false;
  }
  const identical = listFiles(reader, source).every((rel) => {
    const installed = bytesOf(reader, nodePath.join(target, rel));
    const bundled = bytesOf(reader, nodePath.join(source, rel));
    return installed !== null && bundled !== null && Buffer.from(installed).equals(Buffer.from(bundled));
  });
  return !identical;
}

/**
 * A YAML scalar for a string value: plain only when it is a simple name or path that YAML reads back as
 * the same string (so not `false`, `null`, `123` and the like); otherwise double-quoted.
 */
function scalar(value: string): string {
  const simple = /^[A-Za-z0-9_/][A-Za-z0-9._/-]*$|^\.{1,2}(\/[A-Za-z0-9._/-]*)?$/.test(value);
  return simple && parseYaml(value) === value ? value : JSON.stringify(value);
}

/**
 * Append one entry to a block-style `projects:` list as text, matching the
 * file's indentation and line endings, so nothing already there changes.
 * Returns null when `projects:` is not the last top-level key in block style,
 * or when re-parsing does not give exactly the old list plus the new entry.
 */
function appendEntryText(source: string, entry: { id: string; root: string; rigs: string[] }): string | null {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => /^projects:\s*(#.*)?$/.test(line));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  if (rest.some((line) => /^[^\s#]/.test(line))) return null;
  const firstItem = rest.map((line) => /^(\s*)-(\s+)\S/.exec(line)).find((m): m is RegExpExecArray => m !== null);
  if (!firstItem) return null;
  const dash = firstItem[1];
  const gap = firstItem[2];
  if (dash === undefined || gap === undefined) return null;
  const inner = " ".repeat(dash.length + 1 + gap.length);
  const text = [
    `${dash}-${gap}id: ${scalar(entry.id)}`,
    `${inner}root: ${scalar(entry.root)}`,
    `${inner}rigs: [${entry.rigs.map(scalar).join(", ")}]`,
  ].join(eol) + eol;
  const appended = (/\r?\n$/.test(source) ? source : source + eol) + text;
  const before = (parseDocument(source).toJS() as { projects?: unknown[] } | null)?.projects;
  const after = parseDocument(appended);
  if (!Array.isArray(before) || after.errors.length > 0) return null;
  const afterProjects = (after.toJS() as { projects?: unknown[] } | null)?.projects;
  return JSON.stringify(afterProjects) === JSON.stringify([...before, entry]) ? appended : null;
}

/**
 * Add a rig to an entry's one-line `rigs: [...]` list as a text edit. Returns
 * null when the entry has no such line, or when re-parsing does not give the
 * old catalog with only that rig added.
 */
function addRigText(source: string, projectId: string, rigName: string): string | null {
  const lines = source.split(/(?<=\n)/);
  const escaped = projectId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const idLine = lines.findIndex((line) => new RegExp(`^\\s*(-\\s+)?id:\\s*["']?${escaped}["']?\\s*(#.*)?\\r?\\n?$`).test(line));
  const idLineText = lines[idLine];
  if (idLine < 0 || idLineText === undefined) return null;
  const itemColumn = idLineText.search(/\S/);
  let rigsLine = -1;
  for (let i = idLine + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (/^\S/.test(line) || (/^\s*-\s/.test(line) && line.search(/\S/) <= itemColumn)) break;
    if (/^\s*rigs:\s*\[[^\]]*\]\s*(#.*)?\r?\n?$/.test(line)) { rigsLine = i; break; }
  }
  const rigsLineText = lines[rigsLine];
  if (rigsLine < 0 || rigsLineText === undefined) return null;
  lines[rigsLine] = rigsLineText.replace(/\[([^\]]*)\]/, (_m, inside: string) => `[${inside.trim() ? `${inside.trimEnd()}, ` : ""}${scalar(rigName)}]`);
  const edited = lines.join("");
  const before = (parseDocument(source).toJS() as { projects?: Record<string, unknown>[] } | null)?.projects;
  const after = parseDocument(edited);
  if (!Array.isArray(before) || after.errors.length > 0) return null;
  const expected = before.map((p) => (p["id"] === projectId ? { ...p, rigs: [...((p["rigs"] as unknown[] | undefined) ?? []), rigName] } : p));
  return JSON.stringify((after.toJS() as { projects?: unknown[] }).projects) === JSON.stringify(expected) ? edited : null;
}

function entryString(entry: YAMLMap, key: string): string | undefined {
  const value = entry.get(key);
  return typeof value === "string" ? value : undefined;
}

function entryRigs(entry: YAMLMap): string[] {
  const rigs = entry.get("rigs");
  return isSeq(rigs) ? rigs.items.map((item) => String(isScalar(item) ? item.value : item)) : [];
}

/** A manifest's text; an unreadable one throws, as the base's read did, so the caller's catch keeps its fallback. */
function manifestText(reader: FileReader, path: string): string {
  const read = reader.readBytes(path);
  if (read.kind !== "read") throw new Error(read.message);
  return decodeUtf8(read.bytes);
}

export function registerBundleProject(input: ProjectRegistrationInput): ProjectRegistrationResult {
  const projectRoot = nodePath.join(input.projectsRoot, input.projectId);
  const catalogDir = nodePath.dirname(input.catalogPath);
  const relativeRoot = nodePath.relative(catalogDir, projectRoot).split(nodePath.sep).join("/") || ".";
  const base = { projectId: input.projectId, projectRoot, catalogPath: input.catalogPath, rigName: input.rigName };
  // The project folder is placed only once every check has passed, so a conflict changes nothing.
  const placeFolder = (): { projectFolderKept?: true } =>
    (materializeProjectFolder(input.fileIo, input.bundleProjectDir, projectRoot) ? { projectFolderKept: true } : {});

  let doc: Document;
  let existingText: string | undefined;
  let catalogSnapshot: FileSnapshot | undefined;
  let catalogTarget = input.catalogPath;
  if (input.fileIo.reader.exists(input.catalogPath)) {
    // Resolve a symlink once, so the snapshot and replacement address the same file.
    catalogTarget = input.fileIo.reader.realPath(input.catalogPath) ?? input.catalogPath;
    const catalogRead = input.fileIo.reader.snapshot(catalogTarget);
    if (catalogRead.kind !== "read") throw new Error(catalogRead.message);
    catalogSnapshot = catalogRead.snapshot;
    existingText = decodeUtf8(catalogSnapshot.content);
    doc = parseDocument(existingText);
    const [firstError] = doc.errors;
    if (firstError) {
      return { ...base, status: "conflict", detail: `${input.catalogPath} does not parse (${firstError.message}); nothing was changed. Fix the file, then install the bundle again` };
    }
  } else {
    // A workspace with no catalog resolves every rig to the workspace root. Keep that for the user's
    // own rigs: a default entry for the workspace root stays the one unclaimed entry beside the
    // bundle's project. Its root is relative to the catalog, which need not sit in the workspace root.
    // Its id is the one the workspace's own project.yaml declares, which work-install already uses
    // for an uncatalogued workspace; "default" when it declares none.
    const defaultRoot = nodePath.relative(catalogDir, input.workspaceRoot).split(nodePath.sep).join("/") || ".";
    let defaultId = "default";
    const workspaceManifest = nodePath.join(input.workspaceRoot, "project.yaml");
    if (input.fileIo.reader.exists(workspaceManifest)) {
      try { defaultId = projectManifestId(parseYaml(manifestText(input.fileIo.reader, workspaceManifest))) ?? "default"; } catch { /* work-install ignores an unreadable project.yaml too */ }
    }
    if (defaultId === input.projectId) {
      return {
        ...base, status: "conflict",
        detail: `this workspace's own project.yaml (${workspaceManifest}) already uses the id '${input.projectId}'; no catalog was written. Give one of the two projects another id, then install the bundle again`,
      };
    }
    doc = parseDocument(`${CATALOG_HEADER}projects:\n  - id: ${scalar(defaultId)}\n    root: ${scalar(defaultRoot)}\n`);
  }

  let projects = doc.get("projects");
  if (!isSeq(projects)) {
    doc.set("projects", doc.createNode([]));
    projects = doc.get("projects");
  }
  const entries = (projects as YAMLSeq).items.filter((item): item is YAMLMap => isMap(item));

  const projectCanonical = canonical(input.fileIo.reader, projectRoot);
  const sameRoot = entries.find((entry) => {
    const root = entryString(entry, "root");
    return root !== undefined && canonical(input.fileIo.reader, nodePath.resolve(catalogDir, root)) === projectCanonical;
  });
  const sameId = entries.find((entry) => entryString(entry, "id") === input.projectId);
  const target = sameRoot ?? sameId;
  const targetId = target ? entryString(target, "id") : input.projectId;

  if (sameRoot && entryString(sameRoot, "id") !== input.projectId) {
    return {
      ...base, status: "conflict",
      detail: `${projectRoot} is already registered in ${input.catalogPath} as project '${entryString(sameRoot, "id") ?? "(missing catalog id)"}', but its project.yaml says '${input.projectId}'; nothing was changed. Make the two ids agree, then install the bundle again`,
    };
  }
  if (!sameRoot && sameId) {
    return {
      ...base, status: "conflict",
      detail: `project id '${input.projectId}' is already registered in ${input.catalogPath} with a different root (${entryString(sameId, "root") ?? "(missing catalog root)"}); nothing was changed. Rename one of the two ids in ${input.catalogPath}, then install the bundle again`,
    };
  }
  if (targetId === undefined) {
    return {
      ...base, status: "conflict",
      detail: `the selected project entry in ${input.catalogPath} has (missing catalog id); nothing was changed. Repair the catalog id, then install the bundle again`,
    };
  }
  const claimedElsewhere = entries.find((entry) => entry !== target && entryRigs(entry).includes(input.rigName));
  if (claimedElsewhere) {
    return {
      ...base, status: "conflict",
      detail: `rig '${input.rigName}' is already associated with project '${entryString(claimedElsewhere, "id") ?? "(missing catalog id)"}' in ${input.catalogPath}; nothing was changed. Remove '${input.rigName}' from that entry's rigs to associate it with '${targetId}'`,
    };
  }

  if (target) {
    if (entryRigs(target).includes(input.rigName)) return { ...base, ...placeFolder(), projectId: targetId, status: "already_registered" };
    const edited = existingText !== undefined ? addRigText(existingText, targetId, input.rigName) : null;
    if (edited === null) {
      return {
        ...base, projectId: targetId, status: "conflict",
        detail: `could not add rig '${input.rigName}' to project '${targetId}' in ${input.catalogPath} without rewriting the file; nothing was changed. Add ${scalar(input.rigName)} to that entry's rigs list by hand`,
      };
    }
    writeCatalog(input.fileIo, catalogTarget, edited, catalogSnapshot);
    const placed = placeFolder();
    return { ...base, ...placed, projectId: targetId, status: "associated" };
  }

  const entry = { id: input.projectId, root: relativeRoot, rigs: [input.rigName] };
  if (existingText !== undefined) {
    const appended = appendEntryText(existingText, entry);
    if (appended === null) {
      return {
        ...base, status: "conflict",
        detail: `could not append project '${input.projectId}' to ${input.catalogPath} without rewriting the file; nothing was changed. Add this entry under projects by hand: { id: ${scalar(input.projectId)}, root: ${scalar(relativeRoot)}, rigs: [${scalar(input.rigName)}] }`,
      };
    }
    writeCatalog(input.fileIo, catalogTarget, appended, catalogSnapshot);
    const placed = placeFolder();
    return { ...base, ...placed, status: "registered" };
  }
  (projects as YAMLSeq).add(doc.createNode(entry));
  const catalogDirMade = input.fileIo.writer.makeDirectory(catalogDir);
  if (catalogDirMade.kind === "failed") throw new Error(catalogDirMade.message);
  writeCatalog(input.fileIo, catalogTarget, doc.toString(), catalogSnapshot);
  const placed = placeFolder();
  return { ...base, ...placed, status: "registered" };
}
