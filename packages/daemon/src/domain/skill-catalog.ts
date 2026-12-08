import { createHash, randomBytes } from "node:crypto";
import nodePath from "node:path";
import { parse as parseYaml } from "yaml";
import { guardedFileOpsFrom, readCredentialFileWith, rewriteGuardedFileWith, writeReplacingWith, type CredentialFilePolicy, type GuardedFileOps, type NodeFsWriteLike } from "./credential-file.js";
import { unprotectedChainProblem, type PathJudgeIo } from "./provider/codex/codex-mcp-servers.js";
import { parseSkillFrontmatter } from "./skill/skill-discovery.js";
import type { CatalogTreeReads, TreeDirent, TreeStat } from "./skill-catalog-tree-reads.js";
import { CATALOG_GIT_FIX, catalogGitDirsWith, catalogGitProblemWith, insideRealHome, type CatalogGitDirs } from "./skill/skill-catalog-git-judge.js";
import type { CatalogRepositoryReads } from "./skill-catalog-repository-reads.js";
import { type NativeRuntime, type PluginType, vendorOf } from "./runtime.js";

const CATALOG_SCHEMA = "openrig.skill-catalog/v1";
const MANIFEST_SCHEMA = "openrig.skill-loadout/v1";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_TOPOLOGY_OWNER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export type SkillSelectionSource = "system" | "topology" | "project";

export interface CatalogSkill {
  id: string;
  sourceDir: string;
  sourceRoot: string;
  revision: string;
  digest: string;
  files: Record<string, string>;
  selectedBy: SkillSelectionSource[];
  /** Set when the skill comes from a selected plugin. Such a skill never displaces
   *  a same-name skill OpenRig does not own (see reconcileSkillLoadout). */
  pluginId?: string;
}

/** A catalog skill left out of the loadout because its folder has uncommitted or untracked content. */
export interface SkippedCatalogSkill {
  id: string;
  sourceDir: string;
  /** Empty when nothing selected it. */
  selectedBy: SkillSelectionSource[];
  /** `catalog_skill_skipped: …`, or `selected_skill_skipped: …` when something selected it. */
  message: string;
}

export interface SkillLoadout {
  catalogRoot: string;
  catalogRevision: string | null;
  catalogDigest: string | null;
  /** Distinguishes an explicitly installed empty project loadout from a
   *  startup that has no project-world input and must retain the installed one. */
  projectSelectionDeclared: boolean;
  projectSelection: string[];
  entries: CatalogSkill[];
  /** Dirty skills left out of `entries`; each blocks only itself. */
  skipped?: SkippedCatalogSkill[];
}

export interface SkillCatalogFailure {
  code: string;
  message: string;
  path?: string;
}

export type ResolveSkillLoadoutResult =
  | { ok: true; loadout: SkillLoadout }
  | { ok: false; errors: SkillCatalogFailure[] };

export type SkillProjectionStatus = "current" | "missing" | "shadowed" | "stale" | "conflicting";

export interface SkillProjectionReceipt {
  id: string;
  selectedBy: SkillSelectionSource[];
  sourceRoot: string;
  revision: string;
  digest: string;
  target: string;
  status: SkillProjectionStatus;
  detail: string;
}

interface OwnedSkill {
  id: string;
  target: string;
  sourceDir: string;
  sourceRoot: string;
  revision: string;
  digest: string;
  files: Record<string, string>;
  selectedBy: SkillSelectionSource[];
}

interface OwnershipManifest {
  schema: typeof MANIFEST_SCHEMA;
  runtime: NativeRuntime;
  targetRoot: string;
  updatedAt: string;
  topologySelections: Record<string, string[]>;
  projectSelection: string[];
  skills: OwnedSkill[];
}

interface GitIgnorePlan {
  path: string;
  originalExists: boolean;
  originalContent: string;
  nextContent: string;
  changed: boolean;
}

export interface ReconcileSkillLoadoutResult {
  ok: boolean;
  applied: boolean;
  freshLaunchRequired: boolean;
  runtime: NativeRuntime;
  targetRoot: string;
  manifestPath: string;
  receipts: SkillProjectionReceipt[];
  removed: string[];
  errors: SkillCatalogFailure[];
  /** workspaces-o9o.30: the reconciling owner's topology selection as the ownership manifest records it now
   *  (`recorded`), and as this loadout would record it (`planned`). Set once both are known, so a dry run
   *  (`apply: false`) can say how a launch that does not reconcile differs from one that would. */
  topologySelection?: { owner: string; recorded: string[]; planned: string[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function compareBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pathEntryExists(tree: CatalogTreeReads, path: string): boolean {
  try {
    tree.lstat(path);
    return true;
  } catch {
    return false;
  }
}

function isSafeRelativePath(path: string): boolean {
  return path.length > 0
    && !nodePath.posix.isAbsolute(path)
    && !path.split("/").some((part) => part === "" || part === "." || part === "..");
}

function isWithin(parent: string, child: string): boolean {
  const relative = nodePath.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative);
}

function readYamlObject(tree: CatalogTreeReads, path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseYaml(tree.readText(path));
  } catch (err) {
    throw new Error(`${path} is not valid YAML: ${(err as Error).message}`, { cause: err });
  }
  if (!isRecord(parsed)) throw new Error(`${path} must contain a YAML object`);
  return parsed;
}

function readStringList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && SAFE_ID.test(entry))) {
    throw new Error(`${label} must be a list of bounded skill identities`);
  }
  return value as string[];
}

export function readSystemSkillSelection(tree: CatalogTreeReads, catalogRoot: string): string[] {
  const manifestPath = nodePath.join(catalogRoot, "catalog.yaml");
  if (!tree.pathExists(manifestPath)) return [];
  const manifest = readYamlObject(tree, manifestPath);
  if (manifest["schema"] !== CATALOG_SCHEMA) {
    throw new Error(`${manifestPath} must declare schema: ${CATALOG_SCHEMA}`);
  }
  return readStringList(manifest["system"], `${manifestPath} system`);
}

export function readProjectSkillSelection(tree: CatalogTreeReads, projectRoot: string): string[] {
  const manifestPath = nodePath.join(projectRoot, "project.yaml");
  if (!tree.pathExists(manifestPath)) return [];
  const manifest = readYamlObject(tree, manifestPath);
  const install = manifest["install"];
  if (install === undefined || install === null) return [];
  if (!isRecord(install)) throw new Error(`${manifestPath} install must be a YAML object`);
  return readStringList(install["skills"], `${manifestPath} install.skills`);
}

export function inspectSkillDirectory(tree: CatalogTreeReads, root: string): { digest: string; files: Record<string, string> } {
  const rootStat = tree.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`managed skill target must be a real directory, not a symlink or file: ${root}`);
  }
  const files: Record<string, string> = {};
  const fileModes: Record<string, number> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of tree.readEntries(dir).sort((a, b) => compareBytes(a.name, b.name))) {
      const absolute = nodePath.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = tree.lstat(absolute);
      if (stat.isSymbolicLink()) throw new Error(`symlink is not allowed in a managed skill: ${absolute}`);
      if (stat.isDirectory()) walk(absolute, relative);
      else if (stat.isFile()) {
        files[relative] = sha256(tree.readBytes(absolute));
        fileModes[relative] = stat.mode & 0o777;
      }
      else throw new Error(`unsupported filesystem entry in a managed skill: ${absolute}`);
    }
  };
  // Walk the folder the OS opens for `root`: its listing follows a link before `..`, so the paths joined onto it must start
  // from that same folder, not from `root` with its `..` collapsed (workspaces-dnko).
  walk(tree.realpath(root), "");
  const digest = sha256(Object.keys(files).sort(compareBytes)
    .map((path) => `${path}\0${fileModes[path]!.toString(8).padStart(3, "0")}\0${files[path]}`)
    .join("\n"));
  return { digest, files };
}

/** The catalog's HEAD, and the top-level folders holding uncommitted or untracked content. A skill folder with
 *  such content is skipped by itself; content directly in the catalog root (such as catalog.yaml) still makes the
 *  whole catalog unavailable, because it can change what every skill selection means. */
export function readCatalogGitState(catalogRoot: string, reads: CatalogRepositoryReads, tree: CatalogTreeReads): { revision: string; dirtyDirs: Set<string>; committedName: (dir: string) => string | null } {
  const repoRoot = reads.repositoryRoot(catalogRoot);
  if (repoRoot === null) throw new Error(`managed skill catalog is not inside a readable Git repository: ${catalogRoot}`);
  const rel = nodePath.relative(tree.realpath(repoRoot), tree.realpath(catalogRoot)).split(nodePath.sep).join("/");
  const status = reads.statusPorcelain(repoRoot, rel || ".");
  const dirtyDirs = new Set<string>();
  const fields = status.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.length < 4) continue;
    const xy = field.slice(0, 2);
    // A rename or copy is followed by its original path as the next field.
    const paths = [field.slice(3), ...(/[RC]/.test(xy) ? [fields[++i] ?? ""] : [])];
    for (const path of paths) {
      const inCatalog = !rel ? path : path.startsWith(`${rel}/`) ? path.slice(rel.length + 1) : null;
      if (inCatalog === null || inCatalog === "") continue;
      const slash = inCatalog.indexOf("/");
      if (slash < 0) {
        throw new Error(`managed skill catalog has uncommitted content at ${nodePath.join(catalogRoot, inCatalog)}; commit or restore it before projection`);
      }
      dirtyDirs.add(inCatalog.slice(0, slash));
    }
  }
  const revision = reads.headRevision(repoRoot);
  // The frontmatter name of `dir`'s SKILL.md at HEAD: null when HEAD has none there, "" when it doesn't parse.
  const committedName = (dir: string): string | null => {
    const text = reads.committedText(repoRoot, revision, `${rel ? `${rel}/` : ""}${dir}/SKILL.md`);
    if (text === null) return null;
    const parsed = parseSkillFrontmatter(text);
    return parsed.ok && SAFE_ID.test(parsed.frontmatter.name) ? parsed.frontmatter.name : "";
  };
  return { revision, dirtyDirs, committedName };
}

function scanCatalog(catalogRoot: string, reads: CatalogRepositoryReads, tree: CatalogTreeReads): {
  revision: string;
  digest: string;
  skills: Map<string, Omit<CatalogSkill, "selectedBy">>;
  /** Dirty skill folders, keyed by folder name, current frontmatter name and committed frontmatter name. */
  skipped: Map<string, string>;
} {
  if (!tree.pathExists(catalogRoot)) throw new Error(`managed skill catalog root does not exist: ${catalogRoot}`);
  const rootStat = tree.lstat(catalogRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`managed skill catalog root must be a real directory, not a symlink: ${catalogRoot}`);
  }
  const { revision, dirtyDirs, committedName } = readCatalogGitState(catalogRoot, reads, tree);
  const skills = new Map<string, Omit<CatalogSkill, "selectedBy">>();
  const skipped = new Map<string, string>();
  // A folder that is a skill now or at HEAD, with working-tree bytes that are not the committed revision: it is not
  // projected, and nothing else is affected. It answers to every name it has had, so a selection by its committed
  // name finds it after a rename, a deleted SKILL.md or a deleted folder. Any other dirty folder isn't a skill.
  const skipDirty = (dir: string): void => {
    const sourceDir = nodePath.join(catalogRoot, dir);
    const skillFile = nodePath.join(sourceDir, "SKILL.md");
    const committed = committedName(dir);
    if (committed === null && !tree.pathExists(skillFile)) return;
    const names = [dir, ...(committed ? [committed] : [])];
    try {
      const parsed = parseSkillFrontmatter(tree.readText(skillFile));
      if (parsed.ok && SAFE_ID.test(parsed.frontmatter.name)) names.push(parsed.frontmatter.name);
    } catch { /* deleted or unreadable: the folder and committed names still identify it */ }
    for (const name of names) skipped.set(name, sourceDir);
  };
  for (const entry of tree.readEntries(catalogRoot).sort((a, b) => compareBytes(a.name, b.name))) {
    if (!entry.isDirectory()) continue;
    const sourceDir = nodePath.join(catalogRoot, entry.name);
    if (tree.lstat(sourceDir).isSymbolicLink()) {
      throw new Error(`symlinked skill directories are not allowed: ${sourceDir}`);
    }
    const skillFile = nodePath.join(sourceDir, "SKILL.md");
    if (dirtyDirs.has(entry.name)) {
      skipDirty(entry.name);
      continue;
    }
    if (!tree.pathExists(skillFile)) continue;
    const parsed = parseSkillFrontmatter(tree.readText(skillFile));
    if (!parsed.ok) throw new Error(`${skillFile}: ${parsed.reason}`);
    const id = parsed.frontmatter.name;
    if (!SAFE_ID.test(id)) throw new Error(`${skillFile}: frontmatter name '${id}' is not a bounded skill identity`);
    const prior = skills.get(id);
    if (prior) {
      throw new Error(`duplicate managed skill identity '${id}' at ${prior.sourceDir} and ${sourceDir}`);
    }
    const inspected = inspectSkillDirectory(tree, sourceDir);
    skills.set(id, {
      id,
      sourceDir,
      sourceRoot: catalogRoot,
      revision,
      digest: inspected.digest,
      files: inspected.files,
    });
  }
  // A committed skill whose folder was deleted in the working tree is named too, not reported as missing.
  for (const dir of [...dirtyDirs].sort(compareBytes)) {
    if (!tree.pathExists(nodePath.join(catalogRoot, dir))) skipDirty(dir);
  }
  const digest = sha256([...skills.values()].map((skill) => `${skill.id}\0${skill.digest}`).join("\n"));
  return { revision, digest, skills, skipped };
}

/** What to do about an unprotected catalog root (workspaces-n31), in rig doctor's words for spec folders. */
export const CATALOG_ROOT_FIX = "Remove group and other write access from each folder named (chmod go-w <folder>), and keep the catalog in folders"
  + " owned by you or root; or point skills.root (OPENRIG_SKILLS_ROOT) back at the default under the OpenRig home.";

/**
 * Whether the managed skill catalog root could be changed by another user (workspaces-n31). The default root sits under the OpenRig home,
 * which instance-privacy narrows to 0700; a root configured anywhere else (skills.root, OPENRIG_SKILLS_ROOT) was judged by nothing. It is
 * now judged by the owner and mode half of the spec folder rule: every folder of its written and resolved paths, up to `/`, owned by you
 * or root and not writable by group or others. The location half does not apply: a catalog is a git work tree by design.
 * Only a root that RESOLVES outside the OpenRig home is judged (CoS ruling (A)): inside it, instance-privacy (o9o.36) narrows the home to
 * 0700 at every daemon start. Real paths are compared, so a link inside the home that points outside counts as outside. With no home
 * given, every root is judged (fail closed).
 * The verdict is decided ONCE per run and every reader honours it (verify-sec2 F1): a root that does not exist (ENOENT) is `absent`, and
 * NO catalog is read in that run, even if one appears at that path a moment later; any other error resolving it refuses, named.
 */
export type CatalogRootVerdict =
  | { kind: "absent" }
  | { kind: "inside_home" }
  | { kind: "protected" }
  | { kind: "refused"; why: string };

export function catalogRootVerdict(catalogRoot: string, io: PathJudgeIo, openrigHome?: string): CatalogRootVerdict {
  let real: string;
  try { real = io.realpath(catalogRoot); } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    return { kind: "refused", why: `the managed skill catalog root ${catalogRoot} cannot be resolved (${code ?? "unreadable"})` };
  }
  // The catalog is read both through the root as given (folder listings, git -C: the OS follows a link before `..`) and through
  // paths joined onto it (catalog.yaml, skill folders: `..` collapsed first). When the two readings name different folders, no
  // single folder can be judged for both, so the root is refused with both named (workspaces-dnko).
  const lexicalPath = nodePath.resolve(catalogRoot);
  let lexical: string | null;
  try { lexical = io.realpath(lexicalPath); } catch { lexical = null; }
  if (lexical !== real) {
    return { kind: "refused", why: `the managed skill catalog root ${catalogRoot} names two folders: ${real} as the operating system opens it, and ${lexical ?? `${lexicalPath} (unresolvable)`} once its ".." is collapsed` };
  }
  if (openrigHome !== undefined && insideRealHome(real, openrigHome, io)) return { kind: "inside_home" };
  const why = unprotectedChainProblem(catalogRoot, "the managed skill catalog root", nodePath.resolve(catalogRoot), real, io)?.why;
  return why ? { kind: "refused", why } : { kind: "protected" };
}

/** The refusal for a refused verdict, in one wording for every reader. */
export function catalogRootRefusal(verdict: Extract<CatalogRootVerdict, { kind: "refused" }>, catalogRoot: string): SkillCatalogFailure {
  return { code: "catalog_root_unprotected", message: `${verdict.why}. ${CATALOG_ROOT_FIX}`, path: catalogRoot };
}

// The managed skill catalog's Git judgement is a domain core in skill-catalog-git-judge.ts. Every caller supplies the
// CatalogRepositoryReads outbound port; the node implementation lives in adapters/skill-catalog-git-reads.ts and is wired at composition roots.
export { CATALOG_GIT_FIX, type CatalogGitDirs } from "./skill/skill-catalog-git-judge.js";
export type { CatalogRepositoryReads } from "./skill-catalog-repository-reads.js";
export type { CatalogTreeReads } from "./skill-catalog-tree-reads.js";

/** Where the catalog's git directory is, as git itself resolves it (see catalogGitDirsWith). */
export function catalogGitDirs(catalogRoot: string, git: CatalogRepositoryReads, tree: CatalogTreeReads): CatalogGitDirs {
  return catalogGitDirsWith(catalogRoot, git, tree);
}

/** Whether the catalog's git directory could be changed by another user (see catalogGitProblemWith). */
export function catalogGitProblem(
  catalogRoot: string, git: CatalogRepositoryReads, tree: CatalogTreeReads, io: PathJudgeIo, openrigHome?: string, dirs?: CatalogGitDirs,
): string | null {
  return catalogGitProblemWith(catalogRoot, io, git, tree, openrigHome, dirs ?? catalogGitDirsWith(catalogRoot, git, tree));
}

export function resolveSkillLoadout(input: {
  catalogRoot: string;
  systemSkills?: string[];
  topologySkills?: string[];
  projectRoot?: string;
  projectSkills?: string[];
  allowMissingTopology?: boolean;
  /** The path judge's reads (workspaces-n31); node:fs unless a caller passes another. */
  pathJudgeIo: PathJudgeIo;
  /** The OpenRig home (workspaces-n31): a root that resolves inside it is not judged. Absent, every root is judged. */
  openrigHome?: string;
  /** The verdict a caller already decided for this run (workspaces-n31, verify-sec2 F1): honoured, never decided again. */
  rootVerdict?: CatalogRootVerdict;
  /** The git directory judgement a caller already decided for this run (workspaces-g9q; null: protected): honoured, never decided again. */
  gitProblem?: string | null;
  /** The catalog git judgement's outbound reads port; every caller supplies the node adapter or a test fake. */
  catalogGitReads: CatalogRepositoryReads;
  /** The file tree's reads (workspaces-je62): a sibling of the git port, the working tree now against the commit at HEAD. */
  catalogTreeReads: CatalogTreeReads;
}): ResolveSkillLoadoutResult {
  // workspaces-n31: nothing is read from a catalog root another user could change, not even catalog.yaml; and a root decided absent is
  // never read in this run, even if one appears there afterwards.
  const verdict = input.rootVerdict ?? catalogRootVerdict(input.catalogRoot, input.pathJudgeIo, input.openrigHome);
  if (verdict.kind === "refused") return { ok: false, errors: [catalogRootRefusal(verdict, input.catalogRoot)] };
  const absent = verdict.kind === "absent";
  // workspaces-g9q: nor from a catalog whose git directory another user could change: the reader runs git there. A root decided absent
  // is never read in this run (n31), so it has no git directory to judge.
  const gitUnprotected = absent ? null
    : input.gitProblem !== undefined ? input.gitProblem : catalogGitProblem(input.catalogRoot, input.catalogGitReads, input.catalogTreeReads, input.pathJudgeIo, input.openrigHome);
  if (gitUnprotected) {
    return { ok: false, errors: [{ code: "catalog_git_unprotected", message: `${gitUnprotected}. ${CATALOG_GIT_FIX}`, path: input.catalogRoot }] };
  }
  const errors: SkillCatalogFailure[] = [];
  let system: string[];
  let project: string[];
  const projectSelectionDeclared = input.projectSkills !== undefined
    || (input.projectRoot !== undefined && input.catalogTreeReads.pathExists(nodePath.join(input.projectRoot, "project.yaml")));
  try {
    system = input.systemSkills ?? (absent ? [] : readSystemSkillSelection(input.catalogTreeReads, input.catalogRoot));
    project = input.projectSkills ?? (input.projectRoot ? readProjectSkillSelection(input.catalogTreeReads, input.projectRoot) : []);
    readStringList(system, "system skill selection");
    readStringList(input.topologySkills ?? [], "topology skill selection");
  } catch (err) {
    return { ok: false, errors: [{ code: "selector_invalid", message: (err as Error).message }] };
  }

  const selected = new Map<string, SkillSelectionSource[]>();
  for (const [source, ids] of [
    ["system", system],
    ["topology", input.topologySkills ?? []],
    ["project", project],
  ] as Array<[SkillSelectionSource, string[]]>) {
    for (const id of ids) {
      const sources = selected.get(id) ?? [];
      if (!sources.includes(source)) sources.push(source);
      selected.set(id, sources);
    }
  }

  const catalogManifestExists = !absent && input.catalogTreeReads.pathExists(nodePath.join(input.catalogRoot, "catalog.yaml"));
  const catalogRequired = system.length > 0 || project.length > 0 || (!input.allowMissingTopology && selected.size > 0);
  if (!catalogManifestExists && !catalogRequired) {
    return {
      ok: true,
      loadout: {
        catalogRoot: input.catalogRoot,
        catalogRevision: null,
        catalogDigest: null,
        projectSelectionDeclared,
        projectSelection: [...project].sort(compareBytes),
        entries: [],
      },
    };
  }

  if (absent) {
    // Decided absent for this run: the same answer scanCatalog gives a missing root, without looking again.
    return { ok: false, errors: [{ code: "catalog_unavailable", message: `managed skill catalog root does not exist: ${input.catalogRoot}`, path: input.catalogRoot }] };
  }
  let catalog: ReturnType<typeof scanCatalog>;
  try {
    catalog = scanCatalog(input.catalogRoot, input.catalogGitReads, input.catalogTreeReads);
  } catch (err) {
    return { ok: false, errors: [{ code: "catalog_unavailable", message: (err as Error).message, path: input.catalogRoot }] };
  }

  const entries: CatalogSkill[] = [];
  const skipped: SkippedCatalogSkill[] = [];
  const reported = new Set<string>();
  for (const [id, selectedBy] of [...selected.entries()].sort(([a], [b]) => compareBytes(a, b))) {
    const skill = catalog.skills.get(id);
    const dirtyDir = skill ? undefined : catalog.skipped.get(id);
    if (dirtyDir) {
      // Only this skill fails: it is reported and left out, and every other selected skill still projects.
      reported.add(dirtyDir);
      skipped.push({
        id,
        sourceDir: dirtyDir,
        selectedBy,
        message: `selected_skill_skipped: '${id}' (selected by ${selectedBy.join("+")}) has uncommitted content at ${dirtyDir}; a copy already projected is kept as it was, and the new content is not projected until it is committed or restored`,
      });
      continue;
    }
    if (!skill) {
      if (input.allowMissingTopology && selectedBy.every((source) => source === "topology")) continue;
      errors.push({
        code: "selected_skill_missing",
        message: `selected skill '${id}' is missing from managed catalog ${input.catalogRoot}`,
        path: input.catalogRoot,
      });
      continue;
    }
    entries.push({ ...skill, selectedBy });
  }
  if (errors.length > 0) return { ok: false, errors };
  // Unselected dirty skills are named too, so a catalog edit left uncommitted doesn't go unnoticed.
  for (const [name, dir] of [...catalog.skipped.entries()].sort(([a], [b]) => compareBytes(a, b))) {
    if (reported.has(dir)) continue;
    reported.add(dir);
    skipped.push({ id: name, sourceDir: dir, selectedBy: [], message: `catalog_skill_skipped: '${name}' has uncommitted content at ${dir}; commit or restore it` });
  }
  return {
    ok: true,
    loadout: {
      catalogRoot: input.catalogRoot,
      catalogRevision: catalog.revision,
      catalogDigest: catalog.digest,
      projectSelectionDeclared,
      projectSelection: [...project].sort(compareBytes),
      entries,
      ...(skipped.length ? { skipped } : {}),
    },
  };
}

/** A selected plugin's skills as loadout entries for one runtime. Neither Claude Code
 *  nor Codex reads skills from the plugin folder OpenRig projects into a seat's working
 *  directory, so they travel in the managed loadout instead. A plugin applies to a
 *  runtime as the adapters decide: an explicit pluginType, otherwise the runtime's own
 *  manifest (.claude-plugin/ or .codex-plugin/). With `include` (the profile's
 *  `uses.plugin_skills` for this plugin), only the skills it names are returned; the
 *  caller checks the names first with listPluginSkillNames. */
export function resolvePluginSkills(input: {
  /** The file tree's reads (workspaces-je62). */
  tree: CatalogTreeReads;
  pluginId: string;
  pluginRoot: string;
  runtime: NativeRuntime;
  pluginType?: PluginType;
  include?: readonly string[];
}): { entries: CatalogSkill[]; warnings: string[] } {
  const pluginRoot = nodePath.resolve(input.pluginRoot);
  const manifestDir = input.runtime === "claude-code" ? ".claude-plugin" : ".codex-plugin";
  const pluginType = input.pluginType ?? "auto";
  const applies = pluginType === "auto"
    ? input.tree.pathExists(nodePath.join(pluginRoot, manifestDir, "plugin.json"))
    : pluginType === vendorOf(input.runtime);
  if (!applies) return { entries: [], warnings: [] };
  const all = readPluginSkills(input.tree, input.pluginId, pluginRoot, manifestDir);
  if (!input.include) return all;
  const include = new Set(input.include);
  return { entries: all.entries.filter((entry) => include.has(entry.id)), warnings: all.warnings };
}

/** The names of a plugin's skills (each SKILL.md's frontmatter `name`), for checking a profile's `uses.plugin_skills`
 *  before launch, whether or not the plugin applies to the runtime. The skills folder is read through the runtime's own
 *  manifest first (.codex-plugin for Codex, .claude-plugin otherwise), as resolvePluginSkills reads it, so the names
 *  checked are the ones that runtime would project. Runtimes that project no plugin skills (Pi, OMP) are checked
 *  against the Claude manifest. A skill folder the plugin can't supply is left out. */
export function listPluginSkillNames(tree: CatalogTreeReads, pluginRoot: string, runtime: NativeRuntime = "claude-code"): string[] {
  const manifestDir = runtime === "codex" ? ".codex-plugin" : ".claude-plugin";
  return readPluginSkills(tree, "", nodePath.resolve(pluginRoot), manifestDir).entries.map((entry) => entry.id);
}

function readPluginSkills(tree: CatalogTreeReads, pluginId: string, pluginRoot: string, manifestDir: string): { entries: CatalogSkill[]; warnings: string[] } {
  const entries: CatalogSkill[] = [];
  const warnings: string[] = [];
  let manifest: Record<string, unknown> = {};
  const manifestPath = [manifestDir, ".claude-plugin", ".codex-plugin"]
    .map((dir) => nodePath.join(pluginRoot, dir, "plugin.json"))
    .find((path) => tree.pathExists(path));
  if (manifestPath) {
    try {
      const parsed: unknown = JSON.parse(tree.readText(manifestPath));
      if (isRecord(parsed)) manifest = parsed;
    } catch { /* the plugin's own projection reports an unreadable manifest */ }
  }
  const skillsDir = nodePath.resolve(pluginRoot, typeof manifest["skills"] === "string" ? manifest["skills"] : "skills");
  if (!isWithin(pluginRoot, skillsDir) || !tree.pathExists(skillsDir)) return { entries, warnings };
  const revision = `plugin:${pluginId}${typeof manifest["version"] === "string" ? `@${manifest["version"]}` : ""}`;

  let listing: TreeDirent[];
  try {
    listing = tree.readEntries(skillsDir);
  } catch (err) {
    warnings.push(`plugin_skill_skipped: plugin ${pluginId} skills at ${skillsDir}: ${(err as Error).message}`);
    return { entries, warnings };
  }
  for (const entry of listing.sort((a, b) => compareBytes(a.name, b.name))) {
    if (!entry.isDirectory()) continue;
    const sourceDir = nodePath.join(skillsDir, entry.name);
    const skillFile = nodePath.join(sourceDir, "SKILL.md");
    if (!tree.pathExists(skillFile)) continue;
    try {
      const parsed = parseSkillFrontmatter(tree.readText(skillFile));
      if (!parsed.ok) throw new Error(parsed.reason);
      const id = parsed.frontmatter.name;
      if (!SAFE_ID.test(id)) throw new Error(`frontmatter name '${id}' is not a bounded skill identity`);
      if (entries.some((skill) => skill.id === id)) throw new Error(`the plugin has another skill named '${id}'`);
      const inspected = inspectSkillDirectory(tree, sourceDir);
      entries.push({
        id,
        sourceDir,
        sourceRoot: pluginRoot,
        revision,
        digest: inspected.digest,
        files: inspected.files,
        selectedBy: ["topology"],
        pluginId,
      });
    } catch (err) {
      warnings.push(`plugin_skill_skipped: plugin ${pluginId} skill at ${sourceDir}: ${(err as Error).message}`);
    }
  }
  entries.sort((a, b) => compareBytes(a.id, b.id));
  return { entries, warnings };
}

const KEPT_DETAIL = "kept: ";

/** The plugin an owned record came from, from the revision resolvePluginSkills wrote. */
function pluginIdOf(revision: string): string | undefined {
  return /^plugin:([^@]+)/.exec(revision)?.[1];
}

/** A plugin skill left out because a skill OpenRig does not own already has its name. */
export function isKeptPluginSkill(receipt: SkillProjectionReceipt): boolean {
  return receipt.status === "shadowed" && receipt.detail.startsWith(KEPT_DETAIL);
}

function targetRootFor(runtime: NativeRuntime, cwd: string): string {
  return nodePath.join(cwd, runtime === "claude-code" ? ".claude" : ".agents", "skills");
}

function ownershipManifestPath(cwd: string, runtime: NativeRuntime): string {
  return nodePath.join(cwd, ".openrig", "skill-loadouts", `${runtime}.json`);
}

/** The ownership manifest's read rule (workspaces-rbn, verify-sec): one plain file of this user's, read on a descriptor opened without
 *  following a link. A link (a dangling one included), anything but a regular file, a hard-linked or an oversize file is refused, named;
 *  only a name that is truly absent is an empty manifest. No mode rule: a manifest an older OpenRig wrote under umask 002 stays readable. */
const OWNERSHIP_MANIFEST_POLICY: CredentialFilePolicy = { label: "the skill ownership manifest", kind: "user-config", maxBytes: 4 * 1024 * 1024 };

function readOwnershipManifest(ops: ProjectionFileOps, path: string, runtime: NativeRuntime, targetRoot: string): OwnershipManifest {
  const read = readCredentialFileWith(ops, path, OWNERSHIP_MANIFEST_POLICY);
  // Absent: no entry at the name, or its folder is a plain file (ENOTDIR, which the shared reader calls unreadable): nothing can be there,
  // and the projection then fails at its own write and rolls back. Anything else it could not read stays refused, named.
  const parent = !read.ok && read.problem === "unreadable" ? ops.entryAt(nodePath.dirname(path)) : null;
  if (!read.ok && (read.problem === "missing" || parent?.kind === "file")) {
    return { schema: MANIFEST_SCHEMA, runtime, targetRoot, updatedAt: "", topologySelections: {}, projectSelection: [], skills: [] };
  }
  if (!read.ok) throw new Error(read.message);
  let value: unknown;
  try {
    value = JSON.parse(read.content);
  } catch (err) {
    throw new Error(`skill ownership manifest is unreadable at ${path}: ${(err as Error).message}`, { cause: err });
  }
  if (!isRecord(value) || value["schema"] !== MANIFEST_SCHEMA || value["runtime"] !== runtime || value["targetRoot"] !== targetRoot || !Array.isArray(value["skills"])) {
    throw new Error(`skill ownership manifest has an incompatible shape at ${path}; move it aside and re-run inspection`);
  }
  const rawSkills = value["skills"] as unknown[];
  const parsedSkills: OwnedSkill[] = [];
  for (const entry of rawSkills) {
    if (
      !isRecord(entry)
      || typeof entry["id"] !== "string"
      || !SAFE_ID.test(entry["id"])
      || entry["target"] !== nodePath.join(targetRoot, entry["id"])
      || typeof entry["sourceRoot"] !== "string"
      || !nodePath.isAbsolute(entry["sourceRoot"])
      || (entry["sourceDir"] !== undefined && typeof entry["sourceDir"] !== "string")
      || typeof entry["revision"] !== "string"
      || entry["revision"].length === 0
      || typeof entry["digest"] !== "string"
      || !SHA256.test(entry["digest"])
      || !isRecord(entry["files"])
      || !Array.isArray(entry["selectedBy"])
    ) {
      throw new Error(`skill ownership manifest contains an invalid skill record at ${path}; move it aside and re-run inspection`);
    }
    const files: Record<string, string> = {};
    for (const [file, digest] of Object.entries(entry["files"])) {
      if (!isSafeRelativePath(file) || typeof digest !== "string" || !SHA256.test(digest)) {
        throw new Error(`skill ownership manifest contains an invalid skill record at ${path}; move it aside and re-run inspection`);
      }
      files[file] = digest;
    }
    const rawSelectedBy: unknown[] = entry["selectedBy"];
    const selectedBy: SkillSelectionSource[] = [];
    for (const source of rawSelectedBy) {
      if (source !== "system" && source !== "topology" && source !== "project") {
        throw new Error(`skill ownership manifest contains an invalid skill record at ${path}; move it aside and re-run inspection`);
      }
      selectedBy.push(source);
    }
    const sourceDir = entry["sourceDir"] ?? nodePath.join(entry["sourceRoot"], entry["id"]);
    if (!nodePath.isAbsolute(sourceDir) || !isWithin(entry["sourceRoot"], sourceDir)) {
      throw new Error(`skill ownership manifest contains an invalid skill record at ${path}; move it aside and re-run inspection`);
    }
    parsedSkills.push({
      id: entry["id"],
      target: entry["target"],
      sourceDir,
      sourceRoot: entry["sourceRoot"],
      revision: entry["revision"],
      digest: entry["digest"],
      files,
      selectedBy,
    });
  }
  if (new Set(parsedSkills.map((entry) => entry.id)).size !== parsedSkills.length) {
    throw new Error(`skill ownership manifest contains duplicate skill identities at ${path}; move it aside and re-run inspection`);
  }
  const rawTopology = value["topologySelections"];
  const topologySelections: Record<string, string[]> = {};
  if (rawTopology !== undefined) {
    if (!isRecord(rawTopology)) {
      throw new Error(`skill ownership manifest contains invalid topology selections at ${path}; move it aside and re-run inspection`);
    }
    for (const [owner, ids] of Object.entries(rawTopology)) {
      if (
        !SAFE_TOPOLOGY_OWNER.test(owner)
        || !Array.isArray(ids)
        || !ids.every((id): id is string => typeof id === "string" && SAFE_ID.test(id))
        || new Set(ids).size !== ids.length
      ) {
        throw new Error(`skill ownership manifest contains invalid topology selections at ${path}; move it aside and re-run inspection`);
      }
      topologySelections[owner] = ids;
    }
  }
  const rawProject = value["projectSelection"];
  let projectSelection: string[] | undefined;
  if (rawProject !== undefined) {
    if (
      !Array.isArray(rawProject)
      || !rawProject.every((id): id is string => typeof id === "string" && SAFE_ID.test(id))
      || new Set(rawProject).size !== rawProject.length
    ) {
      throw new Error(`skill ownership manifest contains an invalid project selection at ${path}; move it aside and re-run inspection`);
    }
    projectSelection = rawProject;
  }
  return {
    schema: MANIFEST_SCHEMA,
    runtime,
    targetRoot,
    updatedAt: typeof value["updatedAt"] === "string" ? value["updatedAt"] : "",
    topologySelections,
    projectSelection: projectSelection
      ?? parsedSkills.filter((skill) => skill.selectedBy.includes("project")).map((skill) => skill.id).sort(compareBytes),
    skills: parsedSkills,
  };
}

/**
 * The projection's file port (workspaces-rbn, CoS ruling (d)): the credential rule's write half (GuardedFileOps, for the managed Git ignore
 * files of workspaces-727 and the ownership manifest) plus what the staged copy needs. reconcileSkillLoadout takes it as `fileOps`; the
 * daemon passes nothing and gets node:fs (projectionFileOpsFrom, the guardedFileOpsFrom precedent for a domain module that already imports
 * node:fs). Errors carry the errno `code`.
 *
 * The threat model (CoS ruling, the write half's, as on workspaces-42t): entries planted by anyone before OpenRig opens a name, and swaps in
 * any folder another user can write, are defended; a swap by this same user inside a folder only this user can write (the 0700 staging
 * folder, between an exclusive create and the rename into place) is the ACCEPTED RESIDUAL, documented here and not defended.
 */
export interface ProjectionFileOps extends GuardedFileOps {
  /** mkdir, never recursive: fails (EEXIST) when anything is already at the name, a link included. */
  makeDirectory(path: string, mode: number): void;
  listDirectory(path: string): string[];
  /** lstat, never following a link: the entry's kind, identity, owner and mode, or null when absent (ENOENT). */
  entryAt(path: string): ProjectionEntry | null;
  writeBytes(fd: number, bytes: Uint8Array): void;
  /** mkdir -p: this folder and any parents it lacks (workspaces-je62). */
  makeDirectories(path: string): void;
  /** mkdtemp: a new private folder named `prefix` plus a random suffix; its path. */
  makeTemporaryDirectory(prefix: string): string;
  /** Remove a folder and everything in it, or a file; a missing name is not an error. Only ever handed a path this run made. */
  removeTree(path: string): void;
}

export interface ProjectionEntry {
  kind: "file" | "directory" | "link" | "other";
  dev: number;
  ino: number;
  uid: number;
  mode: number;
}

/** The node:fs surface projectionFileOpsFrom uses beyond the write half's, typed structurally. */
export interface NodeFsProjectionLike extends NodeFsWriteLike {
  mkdirSync(path: string, options: { mode: number } | { recursive: true }): unknown;
  mkdtempSync(prefix: string): string;
  rmSync(path: string, options: { force: true; recursive?: boolean }): void;
  readdirSync(path: string): string[];
  lstatSync(path: string): { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean; mode: number; dev: number; ino: number; uid: number };
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
}

export function projectionFileOpsFrom(fs: NodeFsProjectionLike): ProjectionFileOps {
  return {
    ...guardedFileOpsFrom(fs, () => (typeof process.getuid === "function" ? process.getuid() : -1), () => randomBytes(6).toString("hex"), () => process.pid),
    makeDirectory: (path, mode) => { fs.mkdirSync(path, { mode }); },
    makeDirectories: (path) => { fs.mkdirSync(path, { recursive: true }); },
    makeTemporaryDirectory: (prefix) => fs.mkdtempSync(prefix),
    removeTree: (path) => { fs.rmSync(path, { recursive: true, force: true }); },
    listDirectory: (path) => fs.readdirSync(path),
    entryAt: (path) => {
      try {
        const st = fs.lstatSync(path);
        const kind = st.isSymbolicLink() ? "link" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
        return { kind, dev: st.dev, ino: st.ino, uid: st.uid, mode: st.mode };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    writeBytes: (fd, bytes) => {
      for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done, bytes.length - done);
    },
  };
}


type EntryIdentity = Pick<ProjectionEntry, "dev" | "ino">;
const sameEntry = (a: EntryIdentity, b: EntryIdentity): boolean => a.dev === b.dev && a.ino === b.ino;

/** The folder at `path` must still be the one OpenRig made (CoS ruling (a)): a folder, never a link, with the identity it had when made. */
function expectMadeDirectory(ops: ProjectionFileOps, path: string, made: EntryIdentity): void {
  const now = ops.entryAt(path);
  if (now === null || now.kind !== "directory" || !sameEntry(now, made)) {
    throw new Error(`refusing to stage into ${path}: it is no longer the folder OpenRig made for staging (replaced, or a link)`);
  }
}

/** Make a staging folder `name` inside `parent` (which must still be the folder OpenRig made), exclusively; its identity. */
function makeStagedDirectory(ops: ProjectionFileOps, parent: string, parentMade: EntryIdentity, name: string, mode: number): { path: string; made: EntryIdentity } {
  expectMadeDirectory(ops, parent, parentMade);
  const path = nodePath.join(parent, name);
  ops.makeDirectory(path, mode);
  const made = ops.entryAt(path);
  if (made === null || made.kind !== "directory") throw new Error(`refusing to stage into ${path}: what was made there is not a folder`);
  return { path, made };
}

/**
 * Read one source file of a skill (CoS ruling (e)): judged by lstat, then opened without following a link, and the open descriptor must be
 * that same file (device and inode); the bytes are read from the descriptor and the mode is taken from its fstat. A file swapped in
 * between the judgement and the read is refused, never staged.
 */
function readSourceFile(ops: ProjectionFileOps, src: string, judged: EntryIdentity): { bytes: Uint8Array; mode: number } {
  let fd: number;
  try { fd = ops.openNoFollow(src); } catch (err) {
    throw new Error(`refusing to read the managed skill file ${src}: it changed after it was checked (${(err as NodeJS.ErrnoException).code ?? "unreadable"})`, { cause: err });
  }
  try {
    if (!sameEntry(ops.fdIdentity(fd), judged)) throw new Error(`refusing to read the managed skill file ${src}: another file was swapped in after it was checked`);
    const facts = ops.fstat(fd);
    if (!facts.isFile) throw new Error(`refusing to read the managed skill file ${src}: it is not a regular file`);
    let buf = new Uint8Array(facts.size + 1);
    let n = 0;
    for (;;) {
      if (n === buf.length) { const bigger = new Uint8Array(buf.length * 2); bigger.set(buf); buf = bigger; }
      const got = ops.read(fd, buf, n, buf.length - n);
      if (got === 0) break;
      n += got;
    }
    return { bytes: buf.subarray(0, n), mode: facts.mode & 0o777 };
  } finally {
    ops.close(fd);
  }
}

/** Copy a skill tree into the staging folder `target` (already made by OpenRig, identity `targetMade`). Folders are made exclusively inside
 *  folders OpenRig made; each file is read by descriptor (readSourceFile) and created exclusively, never through a link at its name, with
 *  the source's mode set on its own descriptor (workspaces-rbn). */
function copyDirectoryExact(ops: ProjectionFileOps, source: string, target: string, targetMade: EntryIdentity): void {
  for (const name of ops.listDirectory(source).sort(compareBytes)) {
    const src = nodePath.join(source, name);
    const entry = ops.entryAt(src);
    if (entry === null) throw new Error(`a managed skill file vanished while it was staged: ${src}`);
    if (entry.kind === "link") throw new Error(`symlink is not allowed in a managed skill: ${src}`);
    if (entry.kind === "directory") {
      const child = makeStagedDirectory(ops, target, targetMade, name, 0o777);
      copyDirectoryExact(ops, src, child.path, child.made);
    } else if (entry.kind === "file") {
      const { bytes, mode } = readSourceFile(ops, src, entry);
      expectMadeDirectory(ops, target, targetMade);
      const fd = ops.createExclusive(nodePath.join(target, name), 0o600);
      try {
        ops.fchmod(fd, mode);
        ops.writeBytes(fd, bytes);
      } finally {
        ops.close(fd);
      }
    } else throw new Error(`unsupported filesystem entry in a managed skill: ${src}`);
  }
}

function gitIgnorePattern(base: string, path: string, directory: boolean): string {
  const relative = nodePath.relative(base, path);
  if (!relative || relative === ".." || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) {
    throw new Error(`managed skill projection path is outside its Git working tree: ${path}`);
  }
  const escaped = relative
    .split(nodePath.sep)
    .join("/")
    .replace(/([\\*?[\] !#])/g, "\\$1");
  return `/${escaped}${directory ? "/" : ""}`;
}

function replaceGitIgnoreBlock(original: string, begin: string, end: string, patterns: string[] | null): string {
  const beginAt = original.indexOf(begin);
  const endAt = original.indexOf(end);
  if ((beginAt === -1) !== (endAt === -1)) {
    throw new Error(`managed Git exclusion block is incomplete (${begin})`);
  }
  if (beginAt !== -1) {
    if (
      original.indexOf(begin, beginAt + begin.length) !== -1
      || original.indexOf(end, endAt + end.length) !== -1
      || (beginAt > 0 && original[beginAt - 1] !== "\n")
      || endAt < beginAt
      || (original[endAt + end.length] !== undefined && original[endAt + end.length] !== "\n")
    ) {
      throw new Error(`managed Git exclusion block is ambiguous (${begin})`);
    }
    const after = original[endAt + end.length] === "\n" ? endAt + end.length + 1 : endAt + end.length;
    const block = patterns === null ? "" : `${begin}\n${patterns.join("\n")}\n${end}\n`;
    return `${original.slice(0, beginAt)}${block}${original.slice(after)}`;
  }
  if (patterns === null) return original;
  const separator = original.length > 0 && !original.endsWith("\n") ? "\n" : "";
  return `${original}${separator}${begin}\n${patterns.join("\n")}\n${end}\n`;
}

function planGitIgnoreFile(input: {
  reads: CatalogRepositoryReads;
  tree: CatalogTreeReads;
  repoRoot: string;
  path: string;
  begin: string;
  end: string;
  targets: Array<{ path: string; directory: boolean }>;
  coveragePaths: string[];
}): GitIgnorePlan | null {
  // workspaces-727: a managed Git ignore file is rewritten only as a plain file. A symbolic link there (a dotfiles layout) is refused
  // before anything changes, like an unmanaged or a tracked one: OpenRig never replaces the link or writes its block into the far file.
  if (lstatIfPresent(input.tree, input.path)?.isSymbolicLink()) {
    throw new Error(`refusing to modify a Git ignore file that is a symbolic link at ${input.path}; replace the link with the file itself`);
  }
  const originalExists = input.tree.pathExists(input.path);
  const originalContent = originalExists ? input.tree.readText(input.path) : "";
  const hasManagedBlock = originalContent.includes(input.begin) || originalContent.includes(input.end);
  const hasOtherManagedBlock = (["claude-code", "codex"] as const).some((runtime) =>
    originalContent.includes(`# BEGIN OpenRig managed skill loadout ${runtime}`)
    && originalContent.includes(`# END OpenRig managed skill loadout ${runtime}`));
  if (!hasManagedBlock && !hasOtherManagedBlock) {
    if (input.coveragePaths.every((path) => input.reads.isIgnored(input.repoRoot, path))) return null;
    if (originalExists) {
      throw new Error(`refusing to modify an existing unmanaged Git ignore file at ${input.path}`);
    }
  }
  const patterns = input.targets.length === 0
    ? null
    : ["/.gitignore", ...input.targets
      .map((target) => gitIgnorePattern(nodePath.dirname(input.path), target.path, target.directory))
      .sort(compareBytes)];
  const nextContent = replaceGitIgnoreBlock(originalContent, input.begin, input.end, patterns);
  if (nextContent !== originalContent && input.reads.isTracked(input.repoRoot, nodePath.relative(input.repoRoot, input.path))) {
    throw new Error(`refusing to modify a tracked Git ignore file at ${input.path}`);
  }
  return { path: input.path, originalExists, originalContent, nextContent, changed: nextContent !== originalContent };
}

export function planGitIgnores(input: {
  /** The git questions' port (workspaces-vo33). */
  catalogGitReads: CatalogRepositoryReads;
  catalogTreeReads: CatalogTreeReads;
  cwd: string;
  runtime: NativeRuntime;
  targetRoot: string;
  manifestPath: string;
  owned: OwnedSkill[];
}): GitIgnorePlan[] {
  const repoRoot = input.catalogGitReads.repositoryRoot(input.cwd);
  if (repoRoot === null) return [];
  const canonicalRepoRoot = input.catalogTreeReads.realpath(repoRoot);
  const canonicalCwd = input.catalogTreeReads.realpath(input.cwd);
  const fromCanonicalCwd = (path: string): string => {
    const relative = nodePath.relative(input.cwd, path);
    if (!relative || relative === ".." || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) {
      throw new Error(`managed skill projection path is outside its working directory: ${path}`);
    }
    return nodePath.join(canonicalCwd, relative);
  };
  const canonicalTargetRoot = fromCanonicalCwd(input.targetRoot);
  const canonicalManifestPath = fromCanonicalCwd(input.manifestPath);
  const key = input.runtime;
  const begin = `# BEGIN OpenRig managed skill loadout ${key}`;
  const end = `# END OpenRig managed skill loadout ${key}`;
  const plans = [
    planGitIgnoreFile({
      reads: input.catalogGitReads,
      tree: input.catalogTreeReads,
      repoRoot: canonicalRepoRoot,
      path: nodePath.join(canonicalTargetRoot, ".gitignore"),
      begin,
      end,
      targets: input.owned.map((skill) => ({ path: fromCanonicalCwd(skill.target), directory: true })),
      coveragePaths: input.owned.flatMap((skill) => Object.keys(skill.files)
        .map((path) => nodePath.join(fromCanonicalCwd(skill.target), path))),
    }),
    planGitIgnoreFile({
      reads: input.catalogGitReads,
      tree: input.catalogTreeReads,
      repoRoot: canonicalRepoRoot,
      path: nodePath.join(nodePath.dirname(canonicalManifestPath), ".gitignore"),
      begin,
      end,
      targets: [{ path: canonicalManifestPath, directory: false }],
      coveragePaths: [canonicalManifestPath],
    }),
  ];
  return plans.filter((plan): plan is GitIgnorePlan => plan !== null);
}

/** lstat, or undefined when nothing is there: a missing name (ENOENT) or a parent that is not a directory (ENOTDIR), the two answers
 *  existsSync also reads as absent. */
function lstatIfPresent(tree: CatalogTreeReads, path: string): TreeStat | undefined {
  try {
    return tree.lstat(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** workspaces-727: a managed Git ignore file is held to the credential rule's write half (o9o.182) as user configuration: a plain file of
 *  this user's, with one name. */
const GIT_IGNORE_POLICY: CredentialFilePolicy = { label: "the managed Git ignore file", kind: "user-config", maxBytes: 4 * 1024 * 1024 };

/**
 * Write a managed Git ignore file through the credential rule's write half (workspaces-727, verify-sec2; exported for its own rows): the
 * file is judged first (a link, another user's file or a hard-linked one is refused and left exactly as it is), then replaced by a fresh
 * temp file created O_CREAT|O_EXCL|O_NOFOLLOW with the judged file's mode (0644 for a new one) pinned on its descriptor, fsynced and
 * renamed into place. Nothing is ever chmod-ed by path, so a name swapped in at the temp file cannot have its target changed, and an
 * entry swapped in there is refused after the rename by the shared writer itself (workspaces-ct2: "swapped_during_write"), so it is never
 * reported as done.
 */
export function writeGitIgnoreWith(ops: GuardedFileOps & Pick<ProjectionFileOps, "makeDirectories">, path: string, content: string): void {
  ops.makeDirectories(nodePath.dirname(path));
  const result = rewriteGuardedFileWith(ops, path, GIT_IGNORE_POLICY, () => content, { createMode: 0o644 });
  if (!result.ok) throw new Error(result.message);
}

function applyGitIgnore(ops: ProjectionFileOps, plan: GitIgnorePlan): void {
  if (plan.nextContent.length === 0) ops.removeQuiet(plan.path);
  else writeGitIgnoreWith(ops, plan.path, plan.nextContent);
}

function restoreGitIgnore(ops: ProjectionFileOps, tree: CatalogTreeReads, plan: GitIgnorePlan): void {
  if (plan.nextContent.length === 0) {
    if (tree.pathExists(plan.path)) return;
  } else if (!tree.pathExists(plan.path) || tree.readText(plan.path) !== plan.nextContent) return;
  if (plan.originalExists) writeGitIgnoreWith(ops, plan.path, plan.originalContent);
  else ops.removeQuiet(plan.path);
}

function classifySkillProjectionTarget(
  tree: CatalogTreeReads,
  skill: Pick<CatalogSkill, "digest">,
  prior: Pick<OwnedSkill, "digest"> | undefined,
  target: string,
): Pick<SkillProjectionReceipt, "status" | "detail"> {
  if (!pathEntryExists(tree, target)) {
    return { status: "missing", detail: "selected skill is not projected" };
  }
  try {
    const actual = inspectSkillDirectory(tree, target);
    if (actual.digest === skill.digest) {
      return prior
        ? { status: "current", detail: "owned target matches selected source bytes" }
        : { status: "shadowed", detail: "equal unowned target already supplies these bytes" };
    }
    if (prior && actual.digest === prior.digest) {
      return { status: "stale", detail: "owned target still matches the prior projection and can be refreshed safely" };
    }
    return {
      status: "conflicting",
      detail: prior
        ? "target differs from both the selected source and OpenRig's last owned projection; refusing to overwrite an operator edit"
        : "unowned target differs from the selected skill source; move it aside or reconcile its bytes explicitly",
    };
  } catch (err) {
    return { status: "conflicting", detail: (err as Error).message };
  }
}

export function reconcileSkillLoadout(input: {
  loadout: SkillLoadout;
  runtime: NativeRuntime;
  cwd: string;
  apply?: boolean;
  /** Stable seat/session identity whose topology selector is being reconciled.
   *  Different seats may share one cwd; their role selections compose as a
   *  union instead of deleting one another. CLI-only reconciliation uses the
   *  workspace owner. */
  topologyOwner?: string;
  /** The projection's file port (workspaces-rbn); required (workspaces-je62): the domain holds no node default. */
  fileOps: ProjectionFileOps;
  /** The git questions the projection's ignore planning asks (workspaces-vo33); required, as the catalog judgement's port is (workspaces-jda9). */
  catalogGitReads: CatalogRepositoryReads;
  catalogTreeReads: CatalogTreeReads;
}): ReconcileSkillLoadoutResult {
  const ops = input.fileOps;
  const cwd = nodePath.resolve(input.cwd);
  const targetRoot = targetRootFor(input.runtime, cwd);
  const manifestPath = ownershipManifestPath(cwd, input.runtime);
  const receipts: SkillProjectionReceipt[] = [];
  const errors: SkillCatalogFailure[] = [];
  let manifest: OwnershipManifest;
  try {
    manifest = readOwnershipManifest(ops, manifestPath, input.runtime, targetRoot);
  } catch (err) {
    return { ok: false, applied: false, freshLaunchRequired: false, runtime: input.runtime, targetRoot, manifestPath, receipts, removed: [], errors: [{ code: "ownership_manifest_invalid", message: (err as Error).message, path: manifestPath }] };
  }
  const owned = new Map(manifest.skills.map((skill) => [skill.id, skill]));

  // A plugin's skill never displaces one OpenRig does not own: that target keeps its
  // bytes, and the selection is not recorded, so no seat sharing this folder later
  // depends on an ownership record that was never written.
  // Names that differ only in ASCII letter case count as the same name, because Git may
  // compare them that way (core.ignorecase) and an ignore entry would then hide the
  // user's folder.
  const keptReceipts: SkillProjectionReceipt[] = [];
  const foldCase = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
  let existingNames: string[] = [];
  try { existingNames = ops.listDirectory(targetRoot); } catch { /* no skill folder yet */ }
  const loadoutEntries = input.loadout.entries.filter((entry) => {
    if (!entry.pluginId || owned.has(entry.id)) return true;
    const existing = existingNames.includes(entry.id)
      ? entry.id
      : existingNames.find((name) => foldCase(name) === foldCase(entry.id));
    if (existing === undefined) return true;
    const target = nodePath.join(targetRoot, existing);
    const observed = classifySkillProjectionTarget(input.catalogTreeReads, entry, undefined, target);
    keptReceipts.push({
      id: entry.id,
      selectedBy: entry.selectedBy,
      sourceRoot: entry.sourceRoot,
      revision: entry.revision,
      digest: entry.digest,
      target,
      status: "shadowed",
      detail: observed.status === "shadowed"
        ? observed.detail
        : `${KEPT_DETAIL}a skill with this name that OpenRig does not own is already here; plugin ${entry.pluginId}'s copy was not projected`,
    });
    return false;
  });

  if (
    input.loadout.catalogRevision === null
    && input.loadout.entries.length === 0
    && manifest.skills.length === 0
    && manifest.projectSelection.length === 0
    && Object.keys(manifest.topologySelections).length === 0
  ) {
    return { ok: true, applied: false, freshLaunchRequired: false, runtime: input.runtime, targetRoot, manifestPath, receipts, removed: [], errors };
  }

  const topologyOwner = input.topologyOwner?.trim() || "workspace";
  if (!SAFE_TOPOLOGY_OWNER.test(topologyOwner)) {
    return {
      ok: false,
      applied: false,
      freshLaunchRequired: false,
      runtime: input.runtime,
      targetRoot,
      manifestPath,
      receipts,
      removed: [],
      errors: [{ code: "topology_owner_invalid", message: `topology owner '${topologyOwner}' is not a bounded seat identity` }],
    };
  }
  const topologySelections: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const owner of Object.keys(manifest.topologySelections).sort(compareBytes)) {
    topologySelections[owner] = [...manifest.topologySelections[owner]!].sort(compareBytes);
  }
  // A topology skill skipped for uncommitted catalog content stays in this owner's selection while its kept copy
  // exists, so another owner reconciling the same cwd doesn't remove that copy as deselected.
  const keptSkippedTopology = (input.loadout.skipped ?? [])
    .filter((skip) => skip.selectedBy.includes("topology"))
    .filter((skip) => {
      const prior = owned.get(skip.id);
      return prior !== undefined && pathEntryExists(input.catalogTreeReads, prior.target);
    })
    .map((skip) => skip.id);
  const currentTopology = [...new Set([
    ...loadoutEntries.filter((entry) => entry.selectedBy.includes("topology")).map((entry) => entry.id),
    ...keptSkippedTopology,
  ])].sort(compareBytes);
  if (currentTopology.length > 0) topologySelections[topologyOwner] = currentTopology;
  else delete topologySelections[topologyOwner];
  const canonicalTopologySelections: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const owner of Object.keys(topologySelections).sort(compareBytes)) {
    canonicalTopologySelections[owner] = topologySelections[owner]!;
  }
  const retainedTopology = new Set(Object.values(topologySelections).flat());
  const effectiveEntries = [...loadoutEntries];
  // Skills the catalog skipped for uncommitted content: named once by the resolver, never an error here.
  const skippedIds = new Set((input.loadout.skipped ?? []).map((skip) => skip.id));
  for (const id of [...retainedTopology].sort(compareBytes)) {
    const current = effectiveEntries.find((entry) => entry.id === id);
    if (current) {
      current.selectedBy = (["system", "topology", "project"] as SkillSelectionSource[])
        .filter((source) => current.selectedBy.includes(source) || source === "topology");
      continue;
    }
    const prior = owned.get(id);
    if (!prior) {
      if (skippedIds.has(id)) continue;
      errors.push({
        code: "topology_selection_unavailable",
        message: `topology owner still selects '${id}', but its owned source record is absent; relaunch that owner or clear its selection explicitly`,
        path: manifestPath,
      });
      continue;
    }
    if (skippedIds.has(id) && !pathEntryExists(input.catalogTreeReads, prior.target)) continue;
    const pluginId = pluginIdOf(prior.revision);
    effectiveEntries.push({
      id: prior.id,
      sourceDir: prior.sourceDir,
      sourceRoot: prior.sourceRoot,
      revision: prior.revision,
      digest: prior.digest,
      files: prior.files,
      selectedBy: ["topology"],
      ...(pluginId ? { pluginId } : {}),
    });
  }
  const projectSelection = (input.loadout.projectSelectionDeclared
    ? input.loadout.projectSelection
    : manifest.projectSelection).slice().sort(compareBytes);
  for (const id of projectSelection) {
    const current = effectiveEntries.find((entry) => entry.id === id);
    if (current) {
      current.selectedBy = (["system", "topology", "project"] as SkillSelectionSource[])
        .filter((source) => current.selectedBy.includes(source) || source === "project");
      continue;
    }
    const prior = owned.get(id);
    if (!prior) {
      if (skippedIds.has(id)) continue;
      errors.push({
        code: "project_selection_unavailable",
        message: `installed project still selects '${id}', but its owned source record is absent; run an explicit project install to repair or clear it`,
        path: manifestPath,
      });
      continue;
    }
    if (skippedIds.has(id) && !pathEntryExists(input.catalogTreeReads, prior.target)) continue;
    effectiveEntries.push({
      id: prior.id,
      sourceDir: prior.sourceDir,
      sourceRoot: prior.sourceRoot,
      revision: prior.revision,
      digest: prior.digest,
      files: prior.files,
      selectedBy: ["project"],
    });
  }
  // A selected skill skipped for uncommitted catalog content keeps the copy already projected, owned and
  // unchanged, rather than being removed as deselected; it refreshes once its catalog content is committed.
  for (const skip of input.loadout.skipped ?? []) {
    if (skip.selectedBy.length === 0 || effectiveEntries.some((entry) => entry.id === skip.id)) continue;
    const prior = owned.get(skip.id);
    if (!prior || !pathEntryExists(input.catalogTreeReads, prior.target)) continue;
    effectiveEntries.push({
      id: prior.id,
      sourceDir: prior.sourceDir,
      sourceRoot: prior.sourceRoot,
      revision: prior.revision,
      digest: prior.digest,
      files: prior.files,
      selectedBy: skip.selectedBy,
    });
  }
  effectiveEntries.sort((a, b) => compareBytes(a.id, b.id));

  // An edit to OpenRig's own copy of a plugin skill is kept too, under the same record.
  const keptOwned = new Set<string>();
  for (const skill of effectiveEntries) {
    const target = nodePath.join(targetRoot, skill.id);
    const prior = owned.get(skill.id);
    let { status, detail } = classifySkillProjectionTarget(input.catalogTreeReads, skill, prior, target);
    if (status === "conflicting" && skill.pluginId && prior) {
      keptOwned.add(skill.id);
      status = "shadowed";
      detail = `${KEPT_DETAIL}this copy was changed after OpenRig projected it; plugin ${skill.pluginId}'s copy was not projected`;
    }
    receipts.push({
      id: skill.id,
      selectedBy: skill.selectedBy,
      sourceRoot: skill.sourceRoot,
      revision: skill.revision,
      digest: skill.digest,
      target,
      status,
      detail,
    });
    if (status === "missing" || status === "stale") {
      try {
        const source = inspectSkillDirectory(input.catalogTreeReads, skill.sourceDir);
        if (source.digest !== skill.digest) {
          status = "conflicting";
          detail = "selected source bytes no longer match the resolved loadout; resolve a fresh loadout before applying";
          receipts[receipts.length - 1]!.status = status;
          receipts[receipts.length - 1]!.detail = detail;
        }
      } catch (err) {
        status = "conflicting";
        detail = `selected source cannot be projected safely: ${(err as Error).message}`;
        receipts[receipts.length - 1]!.status = status;
        receipts[receipts.length - 1]!.detail = detail;
      }
      // A plugin copy OpenRig owns whose source moved on (an upgrade, or a moved plugin
      // folder) keeps its record and waits for a seat that selects the plugin to refresh it.
      if (status === "conflicting" && skill.pluginId && prior && pluginIdOf(prior.revision) === skill.pluginId) {
        keptOwned.add(skill.id);
        status = "shadowed";
        detail = `${KEPT_DETAIL}plugin ${skill.pluginId} changed or moved since OpenRig projected this copy; a seat that selects the plugin refreshes it at its next launch`;
        receipts[receipts.length - 1]!.status = status;
        receipts[receipts.length - 1]!.detail = detail;
      }
    }
    if (status === "conflicting") errors.push({ code: "target_conflict", message: `${skill.id}: ${detail}`, path: target });
  }
  receipts.push(...keptReceipts);

  const selectedIds = new Set(effectiveEntries.map((entry) => entry.id));
  const safeRemovals: OwnedSkill[] = [];
  for (const prior of manifest.skills) {
    if (selectedIds.has(prior.id)) continue;
    if (!pathEntryExists(input.catalogTreeReads, prior.target)) continue;
    let failure: SkillCatalogFailure | null = null;
    try {
      if (inspectSkillDirectory(input.catalogTreeReads, prior.target).digest !== prior.digest) failure = {
        code: "stale_target_modified",
        message: `${prior.id}: deselected owned target was modified after projection; refusing to remove it`,
        path: prior.target,
      };
    } catch (err) {
      failure = { code: "stale_target_unreadable", message: `${prior.id}: ${(err as Error).message}`, path: prior.target };
    }
    if (!failure) {
      safeRemovals.push(prior);
      continue;
    }
    // A deselected plugin copy that was changed stays where it is and stops being OpenRig's.
    const pluginId = pluginIdOf(prior.revision);
    if (!pluginId) {
      errors.push(failure);
      continue;
    }
    receipts.push({
      id: prior.id,
      selectedBy: prior.selectedBy,
      sourceRoot: prior.sourceRoot,
      revision: prior.revision,
      digest: prior.digest,
      target: prior.target,
      status: "shadowed",
      detail: `${KEPT_DETAIL}plugin ${pluginId} is no longer selected and this copy differs from what OpenRig projected; left in place and no longer managed by OpenRig`,
    });
  }

  if (errors.length > 0 || !input.apply) {
    const topologySelection = { owner: topologyOwner, recorded: Object.hasOwn(manifest.topologySelections, topologyOwner) ? [...manifest.topologySelections[topologyOwner]!].sort(compareBytes) : [], planned: currentTopology };
    return { ok: errors.length === 0, applied: false, freshLaunchRequired: false, runtime: input.runtime, targetRoot, manifestPath, receipts, removed: [], errors, topologySelection };
  }

  const changed = receipts.filter((receipt) => receipt.status === "missing" || receipt.status === "stale");
  const nextOwned = effectiveEntries
    .filter((skill) => keptOwned.has(skill.id) || receipts.find((receipt) => receipt.id === skill.id)?.status !== "shadowed")
    .map((skill): OwnedSkill => keptOwned.has(skill.id) ? owned.get(skill.id)! : ({
      id: skill.id,
      target: nodePath.join(targetRoot, skill.id),
      sourceDir: skill.sourceDir,
      sourceRoot: skill.sourceRoot,
      revision: skill.revision,
      digest: skill.digest,
      files: skill.files,
      selectedBy: skill.selectedBy,
    }))
    .sort((a, b) => compareBytes(a.id, b.id));
  let gitIgnorePlans: GitIgnorePlan[];
  try {
    gitIgnorePlans = planGitIgnores({ catalogGitReads: input.catalogGitReads, catalogTreeReads: input.catalogTreeReads, cwd, runtime: input.runtime, targetRoot, manifestPath, owned: nextOwned });
  } catch (err) {
    return {
      ok: false,
      applied: false,
      freshLaunchRequired: false,
      runtime: input.runtime,
      targetRoot,
      manifestPath,
      receipts,
      removed: [],
      errors: [{ code: "git_exclusion_failed", message: `skill projection could not preserve clean Git state: ${(err as Error).message}` }],
    };
  }
  if (
    changed.length === 0
    && safeRemovals.length === 0
    && JSON.stringify(manifest.skills) === JSON.stringify(nextOwned)
    && JSON.stringify(manifest.topologySelections) === JSON.stringify(canonicalTopologySelections)
    && JSON.stringify(manifest.projectSelection) === JSON.stringify(projectSelection)
    && !gitIgnorePlans.some((plan) => plan.changed)
  ) {
    return { ok: true, applied: false, freshLaunchRequired: false, runtime: input.runtime, targetRoot, manifestPath, receipts, removed: [], errors: [] };
  }
  const removed: string[] = [];
  const rollback: Array<{ target: string; backup: string | null }> = [];
  let stagingRoot: string | null = null;
  const appliedGitIgnores: GitIgnorePlan[] = [];
  try {
    ops.makeDirectories(nodePath.dirname(targetRoot));
    // workspaces-42t: made with mkdtemp, so the two cleanups below provably delete only this attempt's own staging tree.
    stagingRoot = ops.makeTemporaryDirectory(nodePath.join(nodePath.dirname(targetRoot), ".openrig-skill-stage-"));
    // workspaces-rbn, CoS ruling (a): the staging root is the folder mkdtemp just made, this user's and 0700; every staged folder is made by
    // OpenRig inside it, and a parent that is no longer the folder made (replaced, or a link) is refused before anything is written into it.
    const rootEntry = ops.entryAt(stagingRoot);
    const myUid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (rootEntry === null || rootEntry.kind !== "directory" || rootEntry.uid !== myUid || (rootEntry.mode & 0o077) !== 0) {
      throw new Error(`refusing to stage in ${stagingRoot}: it is not a private folder of this user's`);
    }
    const staged = makeStagedDirectory(ops, stagingRoot, rootEntry, "new", 0o700);
    const backups = makeStagedDirectory(ops, stagingRoot, rootEntry, "old", 0o700).path;

    for (const receipt of changed) {
      const skill = effectiveEntries.find((entry) => entry.id === receipt.id)!;
      const target = makeStagedDirectory(ops, staged.path, staged.made, skill.id, 0o777);
      copyDirectoryExact(ops, skill.sourceDir, target.path, target.made);
    }
    for (const plan of gitIgnorePlans.filter((candidate) => candidate.changed)) {
      // workspaces-rbn, CoS ruling (c): in the rollback set BEFORE it is written, so a write the guarded writer refuses after its rename
      // (an entry swapped in, a second name) is still restored; restoreGitIgnore puts the original back only over this plan's own content.
      appliedGitIgnores.push(plan);
      applyGitIgnore(ops, plan);
    }
    ops.makeDirectories(targetRoot);
    for (const receipt of changed) {
      const backup = pathEntryExists(input.catalogTreeReads, receipt.target) ? nodePath.join(backups, receipt.id) : null;
      if (backup) ops.rename(receipt.target, backup);
      ops.rename(nodePath.join(staged.path, receipt.id), receipt.target);
      rollback.push({ target: receipt.target, backup });
      receipt.status = "current";
      receipt.detail = "projected exact selected source bytes";
    }
    for (const prior of safeRemovals) {
      const backup = nodePath.join(backups, `removed-${prior.id}`);
      ops.rename(prior.target, backup);
      rollback.push({ target: prior.target, backup });
      removed.push(prior.id);
    }

    ops.makeDirectories(nodePath.dirname(manifestPath));
    const nextManifest: OwnershipManifest = {
      schema: MANIFEST_SCHEMA,
      runtime: input.runtime,
      targetRoot,
      updatedAt: new Date().toISOString(),
      topologySelections: canonicalTopologySelections,
      projectSelection,
      skills: nextOwned,
    };
    // workspaces-rbn: a fresh temp file created exclusively (never through a link at its name), 0644 set on its descriptor, fsynced and
    // renamed into place (the plain writeFileSync at the temp name followed a link planted there).
    writeReplacingWith(ops, manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 0o644);
    ops.removeTree(stagingRoot);
    return {
      ok: true,
      applied: true,
      freshLaunchRequired: changed.length > 0 || removed.length > 0,
      runtime: input.runtime,
      targetRoot,
      manifestPath,
      receipts,
      removed,
      errors: [],
    };
  } catch (err) {
    for (const action of rollback.reverse()) {
      try {
        if (pathEntryExists(input.catalogTreeReads, action.target)) ops.removeTree(action.target);
        if (action.backup && pathEntryExists(input.catalogTreeReads, action.backup)) ops.rename(action.backup, action.target);
      } catch { /* retain the original failure; rollback is best-effort */ }
    }
    for (const plan of appliedGitIgnores.reverse()) {
      try { restoreGitIgnore(ops, input.catalogTreeReads, plan); } catch { /* retain the original failure; rollback is best-effort */ }
    }
    for (const receipt of changed) {
      const skill = effectiveEntries.find((entry) => entry.id === receipt.id)!;
      const restored = classifySkillProjectionTarget(input.catalogTreeReads, skill, owned.get(receipt.id), receipt.target);
      receipt.status = restored.status;
      receipt.detail = restored.detail;
    }
    if (stagingRoot) ops.removeTree(stagingRoot);
    return {
      ok: false,
      applied: false,
      freshLaunchRequired: false,
      runtime: input.runtime,
      targetRoot,
      manifestPath,
      receipts,
      removed: [],
      errors: [{ code: "projection_failed", message: `skill projection failed and was rolled back: ${(err as Error).message}` }],
    };
  }
}
