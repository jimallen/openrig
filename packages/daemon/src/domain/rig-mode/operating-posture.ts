import type { SessionNameLookup } from "../session-name-lookup.js";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { resolveWorkNodeDirs } from "../current-work.js";
import { parseFrontmatter } from "../slices/ports.js";
import type { HealthRecord } from "../health/ports.js";
import type { RigModeStore } from "./rig-mode-store.js";
import { missionModeQualifier, type OperatorContextReadContext, type OperatorContextScope } from "./rig-mode-types.js";
import { validateModeName, validateRecord } from "./rig-mode-validator.js";
import { RowColumnReader } from "../unreadable-row.js";
import { type CatalogReader, inferCatalogProject, rigFromSession, selectCatalogProject, ProjectReadError } from "../workspace/ports.js";
import type { SettingsStore } from "../user-settings/ports.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { WorkflowInstances } from "../workflow/ports.js";
import type { QueueItems } from "../queue-items.js";

/** Production wiring for the catalogPath callback: an explicitly configured
 *  workspace.catalog_path (env or config file). When it's only the derived
 *  default, return undefined so the service keeps its own default,
 *  <real workspace>/workspace.yaml: a relative project root such as ../gamma then
 *  resolves beside the real workspace folder even when workspace.root is a symlink. */
export function configuredCatalogPath(settings: Pick<SettingsStore, "resolveOne">): () => string | undefined {
  return () => {
    const setting = settings.resolveOne("workspace.catalog_path");
    return setting.source !== "default" && typeof setting.value === "string" && setting.value ? setting.value : undefined;
  };
}

export interface OperatingContext extends OperatorContextReadContext {
  phase: { value: string | null; source: string | null };
  sources: string[];
  paths?: { project: string; mission?: string; workstream?: string };
  /** Signals the shared project inference skipped (for example a malformed rigs list). */
  warnings?: string[];
}
export interface OperatingPosture {
  posture: "human-led" | "delegated" | "unknown";
  source: "product-default" | "binding" | "unknown";
  context: OperatingContext | null;
  binding: { id: string; scope: OperatorContextScope; setAt: string; evidence: string } | null;
  reason: string;
  grantsAuthority: false;
  members?: { qitemId: QitemId; posture: string; source: string; bindingId: string | null }[];
}

const segment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function requiredSegment(value: string, label: string): string {
  if (!segment.test(value)) throw new Error(label + " must be one bounded identity segment");
  return value;
}
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
export interface OperatingPostureRecords {
  findRigIdsByIdOrName(value: string): string[];
  getNodeCwd(nodeId: string): string | null;
  getRigName(rigId: string): string | null;
}

export interface OperatingPostureFiles {
  readBytes(filePath: string): Buffer;
  readText(filePath: string): string;
  readdir(dirPath: string): string[];
  realpath(filePath: string): string;
}

function yamlFile(files: OperatingPostureFiles, path: string): Record<string, unknown> {
  const bytes = files.readBytes(path);
  if (bytes.length > 65536) throw new Error("scope source exceeds 64 KiB: " + path);
  const data: unknown = parseYaml(bytes.toString());
  const record = asRecord(data);
  if (!record) throw new Error("invalid scope source: " + path);
  return record;
}
function inside(files: OperatingPostureFiles, root: string, path: string): string {
  const actual = files.realpath(path), rel = relative(files.realpath(root), actual);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error("scope escapes its project: " + path);
  return actual;
}
function unknown(reason: string, context: OperatingContext | null = null): OperatingPosture {
  return { posture: "unknown", source: "unknown", context, binding: null, reason, grantsAuthority: false };
}

/** One reader over existing mode bindings, queue/workflow identities, and authored work nodes.
 * Preferences never create authorization, rewrite phase, or modify health policy. */
export class OperatingPostureService {
  private readonly records: OperatingPostureRecords;
  private readonly workflowInstances: WorkflowInstances;
  private readonly items: Pick<QueueItems, "postureContextOf">;
  private readonly modes: RigModeStore;
  /** The files context's reader: the catalog and the workspace folder are read through it. */
  private readonly reader: CatalogReader;
  private readonly workspaceRoot: () => string;
  private readonly sessionNames: SessionNameLookup;
  private readonly files: OperatingPostureFiles;
  /** Configured workspace.catalog_path; <workspace>/workspace.yaml when unset. */
  private readonly catalogPath: (() => string | undefined) | undefined;
  constructor(records: OperatingPostureRecords, workflowInstances: WorkflowInstances, items: Pick<QueueItems, "postureContextOf">, modes: RigModeStore,
    reader: CatalogReader,
    workspaceRoot: () => string,
    sessionNames: SessionNameLookup,
    files: OperatingPostureFiles,
    catalogPath?: () => string | undefined) {
    this.records = records;
    this.workflowInstances = workflowInstances;
    this.items = items;
    this.modes = modes;
    this.reader = reader;
    this.workspaceRoot = workspaceRoot;
    this.sessionNames = sessionNames;
    this.files = files;
    this.catalogPath = catalogPath;
  }

  context(input: OperatorContextReadContext): OperatingContext {
    const ctx: OperatingContext = { ...input, phase: { value: null, source: null }, sources: [] };
    const rigIdentity = (value: string) => {
      const rigs = this.records.findRigIdsByIdOrName(value);
      const rigId = rigs[0];
      if (rigs.length !== 1 || rigId === undefined) throw new Error("rig identity missing or ambiguous: " + value);
      return rigId;
    };
    for (const value of Object.values(input) as unknown[]) if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error("empty scope identity");
    if (ctx.rigId) ctx.rigId = rigIdentity(ctx.rigId);
    const merge = (key: keyof OperatorContextReadContext, value: unknown, source: string) => {
      if (value === undefined || value === null) return;
      if (typeof value !== "string" || !value.trim()) throw new Error("invalid " + key + " from " + source);
      if (key === "rigId") value = rigIdentity(value);
      if (ctx[key] && ctx[key] !== value) throw new Error("conflicting " + key + " from " + source);
      ctx[key] = value as string; ctx.sources.push(source);
    };
    if (ctx.workstreamId?.includes("/")) {
      const parts = ctx.workstreamId.split("/");
      if (parts.length !== 3) throw new Error("use project/mission/slice-id workstream identity");
      merge("projectId", parts[0], "workstream qualifier"); merge("missionId", parts[1], "workstream qualifier");
      const sliceId = parts[2];
      if (sliceId !== undefined) ctx.workstreamId = sliceId;
    }
    let destination: string | null = null;
    if (ctx.qitemId) {
      const row = this.items.postureContextOf(mintQitemId(ctx.qitemId));
      if (!row) throw new Error("qitem not found: " + ctx.qitemId);
      destination = row.destinationSession;
      // OF-117: damaged tags are a named refusal (UnreadableRowError), the posture reads "unknown" with that reason.
      const tagColumns = new RowColumnReader("queue_items", ctx.qitemId);
      const tags: unknown = tagColumns.json("tags", row.tags ?? "[]");
      tagColumns.refuseIfDamaged();
      if (!Array.isArray(tags) || !tags.every((t): t is string => typeof t === "string")) throw new Error("invalid qitem tags");
      for (const [prefix, key] of [["project:", "projectId"], ["mission:", "missionId"], ["slice:", "workstreamId"], ["workstream:", "workstreamId"]] as const) {
        for (const tag of tags.filter((t) => t.startsWith(prefix))) merge(key, tag.slice(prefix.length), "queue:" + ctx.qitemId + "/" + prefix);
      }
      const workflows = this.workflowInstances.findFrontierMembership(mintQitemId(ctx.qitemId)).map((m) => ({ step_id: m.stepId, instance_id: m.instanceId, bound_rig: m.boundRig, lifecycle_binding_json: m.lifecycleBindingJson }));
      if (workflows.length > 1) throw new Error("ambiguous workflow membership");
      const workflow = workflows[0];
      if (workflow) {
        const bindingColumns = new RowColumnReader("workflow_instances", workflow.instance_id);
        const binding = bindingColumns.json<{ identity?: { project?: string; mission?: string } }>("lifecycle_binding_json", workflow.lifecycle_binding_json);
        bindingColumns.refuseIfDamaged();
        merge("projectId", binding?.identity?.project, "workflow:" + workflow.instance_id);
        merge("missionId", binding?.identity?.mission, "workflow:" + workflow.instance_id);
        merge("rigId", workflow.bound_rig, "workflow:" + workflow.instance_id);
        ctx.phase = { value: workflow.step_id, source: "workflow:" + workflow.instance_id + "/frontier/" + ctx.qitemId };
      }
      if (row.destinationSession.includes("@")) merge("rigId", row.destinationSession.slice(row.destinationSession.lastIndexOf("@") + 1), "queue:" + ctx.qitemId + "/destination");
      if (!ctx.projectId && !ctx.missionId) throw new Error("qitem project/mission linkage is missing");
    }
    if (ctx.rigId) {
      ctx.sources.push("rig:" + ctx.rigId);
    }
    if (ctx.projectId || ctx.missionId || ctx.workstreamId) {
      const workspace = this.files.realpath(this.workspaceRoot());
      // The same catalog and reader as work-install and the project reads.
      const configuredCatalogPath = this.catalogPath?.();
      const catalogPath = configuredCatalogPath !== undefined && configuredCatalogPath.length > 0 ? configuredCatalogPath : join(workspace, "workspace.yaml");
      let projectRoot = workspace;
      let selected: { id: string; root: string } | null;
      try { selected = selectCatalogProject(this.reader, catalogPath, ctx.projectId); }
      catch (error) {
        if (!(error instanceof ProjectReadError) || error.code !== "project_required") throw error;
        // The same order as work-install: the rig's association, then the seat's working folder, then the only
        // unclaimed entry. No unique answer re-throws project_required, so the read stays unknown.
        const signals = this.inferenceSignals(ctx, destination), warnings: string[] = [];
        const inferred = inferCatalogProject(this.reader, catalogPath, error, signals, warnings);
        selected = inferred;
        let selectionSignal = "";
        if (inferred.selectedBy === "rig") {
          if (signals.rigName === null) throw new Error("Rig-selected project has no rig signal", { cause: error });
          selectionSignal = `:${signals.rigName}`;
        } else if (inferred.selectedBy === "cwd") {
          if (signals.cwd === null) throw new Error("Directory-selected project has no directory signal", { cause: error });
          selectionSignal = `:${signals.cwd}`;
        }
        ctx.sources.push(`${catalogPath}#selected-by=${inferred.selectedBy}${selectionSignal}`);
        if (warnings.length) ctx.warnings = warnings;
      }
      if (selected) {
        if (ctx.projectId === undefined || ctx.projectId.length === 0) ctx.projectId = selected.id;
        projectRoot = selected.root;
        ctx.sources.push(catalogPath);
      }
      const projectPath = join(projectRoot, "project.yaml");
      const project = yamlFile(this.files, projectPath);
      const projectMeta = asRecord(project["metadata"]);
      const projectId = projectMeta?.["id"] ?? projectMeta?.["name"] ?? project["project"];
      merge("projectId", projectId, projectPath);
      if (!ctx.projectId) throw new Error("project identity missing");
      requiredSegment(ctx.projectId, "project");
      ctx.paths = { project: projectRoot };
      if (ctx.workstreamId && !ctx.missionId) throw new Error("workstream needs project/mission identity");
      if (ctx.missionId) {
        requiredSegment(ctx.missionId, "mission");
        const workNodeFiles = { readdir: (d: string) => this.files.readdir(d), readText: (p: string) => this.files.readText(p) };
        const projectMissions = asRecord(project["missions"]);
        const rawMissionsRoot = projectMissions?.["root"] ?? "missions";
        if (typeof rawMissionsRoot !== "string") throw new Error("invalid missions.root in " + projectPath);
        const missions = inside(this.files, projectRoot, resolve(projectRoot, rawMissionsRoot));
        const matches = resolveWorkNodeDirs(missions, ctx.missionId, workNodeFiles);
        const match = matches[0];
        if (matches.length !== 1 || match === undefined) throw new Error("mission identity missing or ambiguous: " + ctx.missionId);
        ctx.missionId = match.dir;
        const missionRoot = inside(this.files, projectRoot, join(missions, ctx.missionId));
        ctx.paths.mission = missionRoot;
        const missionPath = join(missionRoot, "mission.yaml");
        const mission = yamlFile(this.files, missionPath);
        const missionMeta = asRecord(mission["metadata"]);
        const missionRelease = asRecord(mission["release"]);
        if (missionMeta?.["name"] && missionMeta["name"] !== ctx.missionId) throw new Error("mission manifest identity conflicts with directory");
        const phase = missionRelease?.["phase"] ?? missionMeta?.["status"];
        if (typeof phase !== "string" || !phase) throw new Error("mission phase/status missing");
        if (!ctx.phase.value) ctx.phase = { value: phase, source: missionPath };
        ctx.sources.push(missionPath);
        if (ctx.workstreamId) {
          requiredSegment(ctx.workstreamId, "workstream");
          const slices = inside(this.files, projectRoot, join(missionRoot, "slices"));
          const matches = resolveWorkNodeDirs(slices, ctx.workstreamId, workNodeFiles);
          const sliceMatch = matches[0];
          if (matches.length !== 1 || sliceMatch === undefined) throw new Error("workstream must resolve to one authored slice");
          const specPath = join(inside(this.files, projectRoot, join(slices, sliceMatch.dir)), "SPEC.md");
          ctx.paths.workstream = dirname(specPath);
          const spec = this.files.readText(specPath);
          if (Buffer.byteLength(spec) > 65536) throw new Error("slice source exceeds 64 KiB");
          const fm = parseFrontmatter(spec);
          if (typeof fm["id"] !== "string" || !fm["id"]) throw new Error("slice identity missing");
          requiredSegment(fm["id"], "slice");
          if (fm["mission"] && fm["mission"] !== ctx.missionId) throw new Error("slice mission identity conflicts");
          // The workstream is the existing authored work node, qualified by its project and mission.
          ctx.workstreamId = ctx.projectId + "/" + ctx.missionId + "/" + fm["id"];
          if (!ctx.phase.source?.startsWith("workflow:")) ctx.phase = { value: typeof fm["stage"] === "string" ? fm["stage"] : typeof fm["status"] === "string" ? fm["status"] : null, source: specPath };
          ctx.sources.push(specPath);
        }
      }
    }
    if (!ctx.rigId && !ctx.projectId) throw new Error("select an exact rig or project/work scope");
    return ctx;
  }

  /** What the shared inference reads: a qitem's destination rig and that seat's working folder, or for a
   *  rig-scoped read the rig's name alone. */
  private inferenceSignals(ctx: OperatingContext, destination: string | null): { rigName: string | null; cwd: string | null } {
    if (destination) {
      const latest = this.sessionNames.latest(destination);
      const cwd = latest ? this.records.getNodeCwd(latest.nodeId) : null;
      return { rigName: rigFromSession(destination), cwd };
    }
    const rigName = ctx.rigId ? this.records.getRigName(ctx.rigId) : null;
    return { rigName, cwd: null };
  }

  resolve(input: OperatorContextReadContext): OperatingPosture {
    let context: OperatingContext | null = null;
    try {
      context = this.context(input);
      const resolved = this.modes.resolveEffective(context, ["human-led", "delegated"]);
      if (!resolved) return { posture: "human-led", source: "product-default", context, binding: null,
        reason: "No explicit operating posture at this resolved scope; the product default is human-led.", grantsAuthority: false };
      const b = resolved.binding;
      if (!validateModeName(b.mode).ok || !validateRecord(b.record).ok) throw new Error("stored mode binding is invalid");
      return { posture: b.mode as "human-led" | "delegated", source: "binding", context,
        binding: { id: b.id, scope: resolved.resolvedScope, setAt: b.setAt.text, evidence: b.record.evidence_citation },
        reason: "Explicit operating posture at the most specific applicable scope.", grantsAuthority: false };
    } catch (error) { return unknown(String(error), context); }
  }

  /** Canonicalize only deliberate operating-posture writes; legacy ergonomic modes keep their contract. */
  target(scope: OperatorContextScope, qualifier: string | null): string | null {
    if (scope === "global_host") return null;
    const rawQualifier = qualifier ?? "";
    const parts = rawQualifier.split("/");
    const input: OperatorContextReadContext = scope === "rig" ? { rigId: rawQualifier }
      : scope === "project" ? { projectId: rawQualifier }
      : scope === "qitem" ? { qitemId: rawQualifier }
      : { projectId: parts[0], missionId: parts[1], ...(scope === "workstream" ? { workstreamId: parts[2] } : {}) };
    if (scope === "mission" && parts.length !== 2 || scope === "workstream" && parts.length !== 3) throw new Error("use project/mission[/slice-id] qualifier");
    const ctx = this.context(input);
    if (scope === "rig") {
      if (ctx.rigId === undefined) throw new Error("rig identity missing");
      return ctx.rigId;
    }
    if (scope === "project") {
      if (ctx.projectId === undefined) throw new Error("project identity missing");
      return ctx.projectId;
    }
    if (scope === "mission") {
      if (ctx.projectId === undefined || ctx.missionId === undefined) throw new Error("mission identity missing");
      return missionModeQualifier(ctx.projectId, ctx.missionId);
    }
    if (scope === "workstream") {
      if (ctx.workstreamId === undefined) throw new Error("workstream identity missing");
      return ctx.workstreamId;
    }
    if (ctx.qitemId === undefined) throw new Error("qitem identity missing");
    return ctx.qitemId;
  }

  forHealth(record: HealthRecord): OperatingPosture {
    const scope = record.scope;
    const input: OperatorContextReadContext = scope.type === "mission" || scope.type === "slice"
      ? { projectId: scope.projectId, missionId: scope.missionId, ...(scope.type === "slice" ? { workstreamId: scope.sliceId } : {}) }
      : scope.type === "rig" || scope.type === "seat" ? { rigId: scope.rigId } : {};
    const ids = [...new Set(record.evidence.flatMap(e => e.type === "queue-transition" ? [e.qitemId] : []))];
    if (record.ceremony?.lineageId && !ids.includes(record.ceremony.lineageId)) ids.push(record.ceremony.lineageId);
    if (!ids.length) return this.resolve(input);
    const results = ids.map(qitemId => ({ qitemId, result: this.resolve({ ...input, qitemId }) }));
    const members = results.map(({ qitemId, result }) => ({ qitemId, posture: result.posture, source: result.source, bindingId: result.binding?.id ?? null }));
    const unresolved = results.find(r => r.result.posture === "unknown");
    if (unresolved) return { ...unknown(unresolved.qitemId + ": " + unresolved.result.reason, unresolved.result.context), members };
    if (new Set(results.map(r => r.result.posture)).size !== 1) return { ...unknown("Finding spans different operating postures; inspect its exact members."), members };
    if (new Set(results.map(r => JSON.stringify([r.result.context?.projectId, r.result.context?.missionId, r.result.context?.workstreamId]))).size !== 1)
      return { ...unknown("Finding spans different work contexts; no single project authority is selected."), members };
    const first = results[0];
    if (!first) return this.resolve(input);
    return { ...first.result, members, reason: "All finding members resolve to " + first.result.posture + "; binding/source above describe the first member. Inspect members for each source." };
  }
}
