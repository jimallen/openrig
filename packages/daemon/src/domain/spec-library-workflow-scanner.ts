// Workflows in Spec Library + Activation Lens v0 — workflow scanner.
//
// SpecLibraryService knows how to classify rig + agent YAML files. This
// scanner adds workflow_specs as a third library kind by reading
// directly from the workflow_specs SQLite cache (PL-004 Phase D) +
// re-parsing each cached row to extract the per-step routing for the
// review payload's topology graph.
//
// The cache is the single source of truth for which workflow_specs the
// daemon has seen — both built-in starters (seeded at startup by
// loadStarterWorkflowSpecs) and
// operator-authored specs at workspace paths that the workspace-
// surface reconciliation contract has read through. Reading from the
// cache (rather than re-walking directories) means: no new env config,
// no duplicate parse logic, and the scanner stays consistent with
// `rig workflow specs` (same rows, same source-of-truth).
//
// Built-in detection: a row's `source_path` is "built in" iff it falls
// under the daemon's workflowBuiltinSpecsDir (the same `path.sep`
// boundary check used by /api/workflow/specs).

import * as path from "node:path";
import { createHash } from "node:crypto";
import type { WorkflowSpec, WorkflowExitKind, WorkflowAgentHarness, WorkflowGateSpec } from "./workflow/ports.js";
import type { WorkflowSpecCache } from "./workflow/ports.js";
import { isRetainedWorkflowSpec, type StoredWorkflowSpec, type WorkflowSpecs } from "./workflow/ports.js";
import type { EventBus } from "./event-bus.js";

export interface SpecLibraryWorkflowEntry {
  id: string;
  kind: "workflow";
  name: string;
  version: string;
  /** "builtin" when source_path is under workflowBuiltinSpecsDir; else "user_file". */
  sourceType: "builtin" | "user_file";
  sourcePath: string;
  relativePath: string;
  updatedAt: string;
  summary?: string | undefined;
  /** True iff sourcePath is under the daemon's bundled built-in dir. */
  isBuiltIn: boolean;
  /** Cheap counts surfaced in the row summary line. */
  rolesCount: number;
  stepsCount: number;
  terminalTurnRule: string;
  targetRig: string | null;
  /**
   * Slice 11 (workflow-spec-folder-discovery) — diagnostic state.
   * "valid" rows have parsed payload and are operable.
   * "error" rows came from a malformed YAML in the workflows folder
   * scan; Library UI renders them with error styling and surfaces
   * the errorMessage so the operator can fix the file in place.
   */
  status: "valid" | "error";
  /** Populated only when status === "error" — concrete parse/validate diagnostic. */
  errorMessage: string | null;
}

export interface SpecLibraryWorkflowReview {
  kind: "workflow";
  name: string;
  version: string;
  purpose: string | null;
  targetRig: string | null;
  terminalTurnRule: string;
  rolesCount: number;
  stepsCount: number;
  isBuiltIn: boolean;
  sourcePath: string;
  cachedAt: string;
  /** Topology graph projection: nodes from `roles`, edges derived from
   *  each step's next_hop.suggested_roles → next-step ids. Same shape
   *  Slice Story View v1 uses for its Topology tab — consumers reuse
   *  the same UI primitives for rendering.
   *
   *  OPR.0.4.6.WF4 Q1 (arch-ruled): the projection ADDS branch edges
   *  from `next_hop.on` (routingType 'branch' + the triggering exit),
   *  corrects the false-terminal defect (a step with on-targets is not
   *  terminal), and projects optional harness/host/gate node fields —
   *  all byte-identity-by-omission: a suggested-roles-only spec with no
   *  on/harness/host/gate projects EXACTLY as before (no 'branch' edge,
   *  no branchOn key, no optional node key). */
  topology: {
    nodes: {
      stepId: string;
      role: string;
      objective: string | null;
      preferredTarget: string | null;
      isEntry: boolean;
      isTerminal: boolean;
      /** OPR.0.4.6.WF4 Q1-P1 — OMITTED when the step declares none. */
      harness?: WorkflowAgentHarness;
      host?: string;
      gate?: WorkflowGateSpec;
    }[];
    edges: {
      fromStepId: string;
      toStepId: string;
      /** OPR.0.4.6.WF4 Q1-P2 — closed-vocabulary extension of 'direct'. */
      routingType: "direct" | "branch";
      /** The triggering exit; present on 'branch' edges ONLY. */
      branchOn?: WorkflowExitKind;
    }[];
  };
  /** Per-step list rendered below the graph. */
  steps: {
    stepId: string;
    role: string;
    objective: string | null;
    allowedExits: string[];
    /** Resolved destinations from next_hop.suggested_roles → step ids. */
    allowedNextSteps: { stepId: string; role: string }[];
  }[];
}

export interface ScanWorkflowSpecsOpts {
  /** The stored specs the library lists. */
  specs: WorkflowSpecs;
  /** Absolute path to the daemon's bundled builtin starter dir;
   *  null/undefined → no isBuiltIn detection (all rows render as user_file). */
  workflowBuiltinSpecsDir: string | null;
}

export function scanWorkflowSpecs(opts: ScanWorkflowSpecsOpts): SpecLibraryWorkflowEntry[] {
  // A store with no workflow_specs table (a test harness without the migration) lists an empty library: the same graceful degradation as Slice Story View
  // v0's slice indexer.
  const rows: StoredWorkflowSpec[] = opts.specs.listForLibrary();

  const out: SpecLibraryWorkflowEntry[] = [];
  for (const row of rows) {
    // A version kept only for unfinished work after its file was deleted is not discoverable (#511).
    if (isRetainedWorkflowSpec(row.status)) continue;
    const status: "valid" | "error" = row.status === "error" ? "error" : "valid";
    const isBuiltIn = opts.workflowBuiltinSpecsDir
      ? isUnderDir(row.sourcePath, opts.workflowBuiltinSpecsDir)
      : false;

    // Slice 11 — diagnostic rows render without parsed payload. Use the
    // file basename as the row label (already stored in name by
    // writeDiagnostic) and zero counts; errorMessage carries the reason.
    if (status === "error") {
      out.push({
        // Diagnostic rows don't have stable name+version (version is
        // empty when YAML couldn't be parsed); the library id falls
        // back to source_path so the UI can route uniquely.
        id: `workflow:error:${row.sourcePath}`,
        kind: "workflow",
        name: row.name,
        version: row.version,
        sourceType: isBuiltIn ? "builtin" : "user_file",
        sourcePath: row.sourcePath,
        relativePath: row.sourcePath,
        updatedAt: row.cachedAtText,
        summary: row.errorMessage ?? undefined,
        isBuiltIn,
        rolesCount: 0,
        stepsCount: 0,
        terminalTurnRule: row.coordinationTerminalTurnRule || "hot_potato",
        targetRig: null,
        status: "error",
        errorMessage: row.errorMessage ?? null,
      });
      continue;
    }

    let roles: WorkflowSpec["roles"] | null | undefined;
    let steps: WorkflowSpec["steps"];
    try {
      roles = JSON.parse(row.rolesJson) as WorkflowSpec["roles"] | null | undefined;
      steps = JSON.parse(row.stepsJson) as WorkflowSpec["steps"];
    } catch {
      // OF-136: malformed JSON in the cache row. It used to be left out of the library, so a damaged spec looked like a spec
      // that was never there. It is listed as an error entry (the same shape a diagnostic row has), its message naming the
      // damage, and the specs beside it are listed as before.
      out.push({
        id: `workflow:error:${row.sourcePath}`,
        kind: "workflow",
        name: row.name,
        version: row.version,
        sourceType: isBuiltIn ? "builtin" : "user_file",
        sourcePath: row.sourcePath,
        relativePath: row.sourcePath,
        updatedAt: row.cachedAtText,
        summary: undefined,
        isBuiltIn,
        rolesCount: 0,
        stepsCount: 0,
        terminalTurnRule: row.coordinationTerminalTurnRule || "hot_potato",
        targetRig: null,
        status: "error",
        errorMessage: `Saved roles or steps of this workflow spec are not readable JSON. Repair the file and rescan, or remove the cached row.`,
      });
      continue;
    }
    out.push({
      // Stable id derived from name+version so the SpecLibrary's review
      // endpoint can resolve workflow entries the same way it resolves
      // rig/agent entries by id.
      id: workflowLibraryId(row.name, row.version),
      kind: "workflow",
      name: row.name,
      version: row.version,
      sourceType: isBuiltIn ? "builtin" : "user_file",
      sourcePath: row.sourcePath,
      relativePath: row.sourcePath,
      updatedAt: row.cachedAtText,
      summary: row.purpose ?? undefined,
      isBuiltIn,
      rolesCount: roles && typeof roles === "object" ? Object.keys(roles).length : 0,
      stepsCount: Array.isArray(steps) ? steps.length : 0,
      terminalTurnRule: row.coordinationTerminalTurnRule || "hot_potato",
      targetRig: row.targetRig,
      status: "valid",
      errorMessage: null,
    });
  }
  return out;
}

export function getWorkflowReview(opts: ScanWorkflowSpecsOpts & { name: string; version: string }): SpecLibraryWorkflowReview | null {
  const row: StoredWorkflowSpec | undefined = opts.specs.findForLibrary(opts.name, opts.version);
  if (!row || isRetainedWorkflowSpec(row.status)) return null;

  let roles: WorkflowSpec["roles"] | null | undefined;
  let steps: WorkflowSpec["steps"] | null | undefined;
  try {
    roles = JSON.parse(row.rolesJson) as WorkflowSpec["roles"] | null | undefined;
    steps = JSON.parse(row.stepsJson) as WorkflowSpec["steps"] | null | undefined;
  } catch {
    return null;
  }

  const isBuiltIn = opts.workflowBuiltinSpecsDir
    ? isUnderDir(row.sourcePath, opts.workflowBuiltinSpecsDir)
    : false;

  // Project the topology — same shape as Slice Story View v1 uses.
  const stepList = steps ?? [];
  const stepByRole: Map<string, WorkflowSpec["steps"][number]> = new Map();
  for (const step of stepList) {
    if (step.actor_role && !stepByRole.has(step.actor_role)) stepByRole.set(step.actor_role, step);
  }
  // The stored row carries no entry-role column; the entry is the first step's role.
  const entryRole = stepList[0]?.actor_role;
  const entryStepId = entryRole ? stepByRole.get(entryRole)?.id : undefined;

  const stepIds = new Set(stepList.map((s) => s.id));
  const topologyNodes = stepList.map((step) => {
    const stepRole = step.actor_role ?? (step.executor === "guarded_exec" ? "guarded_exec" : "");
    const roleSpec = (step.actor_role ? (roles as Record<string, { preferred_targets?: string[] }>)[step.actor_role] : undefined) ?? {};
    // OPR.0.4.6.WF4 Q1-P3: a step with next_hop.on targets is NOT terminal
    // (the false-terminal defect for branch-only steps like build/verify).
    const hasOnTargets = Object.keys(step.next_hop?.on ?? {}).length > 0;
    return {
      stepId: step.id,
      role: stepRole,
      objective: step.objective ?? null,
      preferredTarget: roleSpec.preferred_targets?.[0] ?? null,
      isEntry: step.id === entryStepId,
      isTerminal: !(step.next_hop?.suggested_roles?.length) && !hasOnTargets,
      // OPR.0.4.6.WF4 Q1-P1: optional node fields, OMITTED when absent
      // (byte-identity-by-omission — a step with none adds no key).
      ...(step.harness ? { harness: step.harness } : {}),
      ...(step.host ? { host: step.host } : {}),
      ...(step.gate ? { gate: step.gate } : {}),
    };
  });

  const topologyEdges: SpecLibraryWorkflowReview["topology"]["edges"] = [];
  for (const step of stepList) {
    for (const role of step.next_hop?.suggested_roles ?? []) {
      const target = stepByRole.get(role);
      if (!target) continue;
      topologyEdges.push({ fromStepId: step.id, toStepId: target.id, routingType: "direct" });
    }
    // OPR.0.4.6.WF4 Q1-P2: branch edges from next_hop.on (exit → successor
    // STEP ID). Absent `on` pushes nothing ⇒ suggested-roles-only specs
    // project a byte-identical edge array. The exit label rides `branchOn`.
    for (const [exit, targetStepId] of Object.entries(step.next_hop?.on ?? {})) {
      if (!targetStepId || !stepIds.has(targetStepId)) continue;
      topologyEdges.push({
        fromStepId: step.id,
        toStepId: targetStepId,
        routingType: "branch",
        branchOn: exit as WorkflowExitKind,
      });
    }
  }

  const stepDetails: SpecLibraryWorkflowReview["steps"] = stepList.map((step) => ({
    stepId: step.id,
    role: step.actor_role ?? (step.executor === "guarded_exec" ? "guarded_exec" : ""),
    objective: step.objective ?? null,
    allowedExits: [...(step.allowed_exits ?? [])],
    allowedNextSteps: (step.next_hop?.suggested_roles ?? [])
      .map((role) => {
        const target = stepByRole.get(role);
        return target ? { stepId: target.id, role } : null;
      })
      .filter((x): x is { stepId: string; role: string } => x !== null),
  }));

  return {
    kind: "workflow",
    name: row.name,
    version: row.version,
    purpose: row.purpose,
    targetRig: row.targetRig,
    terminalTurnRule: row.coordinationTerminalTurnRule || "hot_potato",
    rolesCount: Object.keys(roles ?? {}).length,
    stepsCount: stepList.length,
    isBuiltIn,
    sourcePath: row.sourcePath,
    cachedAt: row.cachedAtText,
    topology: { nodes: topologyNodes, edges: topologyEdges },
    steps: stepDetails,
  };
}

export function workflowLibraryId(name: string, version: string): string {
  // Legacy IDs round-trip every name, but only versions without a colon.
  // An opaque tuple keeps colon-bearing versions distinct without changing
  // any already-unambiguous ID. Legacy valid IDs always contain another colon.
  if (version.includes(":")) return `workflow:@${Buffer.from(JSON.stringify([name, version])).toString("base64url")}`;
  return `workflow:${name}:${version}`;
}

export function parseWorkflowLibraryId(id: string): { name: string; version: string } | null {
  if (!id.startsWith("workflow:")) return null;
  const rest = id.slice("workflow:".length);
  if (rest.startsWith("@") && !rest.includes(":")) {
    try {
      const encoded = rest.slice(1);
      const bytes = Buffer.from(encoded, "base64url");
      if (!encoded || bytes.toString("base64url") !== encoded) return null;
      const pair: unknown = JSON.parse(bytes.toString("utf8"));
      if (!Array.isArray(pair) || pair.length !== 2) return null;
      const [name, version] = pair as [unknown, unknown];
      if (typeof name !== "string" || typeof version !== "string") return null;
      return { name, version };
    } catch { return null; }
  }
  // Preserve legacy names (including literal percent sequences and colons).
  const lastColon = rest.lastIndexOf(":");
  if (lastColon === -1) return null;
  return { name: rest.slice(0, lastColon), version: rest.slice(lastColon + 1) };
}

function isUnderDir(childPath: string, parentDir: string): boolean {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentDir);
  if (child === parent) return false;
  const parentWithSep = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(parentWithSep);
}

// =================================================================
// Slice 11 (release-0.3.1 workflow-spec-folder-discovery)
// =================================================================
//
// scanWorkflowSpecFolder — filesystem walk that turns workspace.specs_root/
// workflows/ into an installable user primitive. The Library route calls
// this opportunistically on each list request (OQ-3 decision); valid YAML
// gets cached via WorkflowSpecCache.readThrough (existing path), invalid
// YAML gets cached via writeDiagnostic (slice 11 path), and files that
// disappear since the last scan get removed via removeBySourcePath
// (OQ-4 decision; deletion + audit log).
//
// OQ-3 mtime check: a file is skipped when its mtime is <= the cache row's
// cached_at (no parse work needed). Otherwise it's re-parsed via the cache
// (which itself hashes the content and returns the prior row when the
// hash matches — second layer of skip for content-stable files whose
// mtime nonetheless advanced, e.g., touch).

export interface ScanWorkflowSpecFolderOpts {
  /** The stored specs the scan looks up (the newest mark of a path, what lies under the folder). */
  specs: WorkflowSpecs;
  /** Cache handle for readThrough / writeDiagnostic / removeBySourcePath. */
  cache: WorkflowSpecCache;
  /** Absolute path to the workspace's workflows folder
   *  (typically `<workspace.specs_root>/workflows`). Missing folder
   *  → empty scan summary; not an error. */
  folder: string;
  /** Daemon's bundled builtin starter dir; used to skip removal logic
   *  for built-in rows (the scanner only owns the folder it walks). */
  builtinDir: string | null;
  /** Optional EventBus — when wired, the scanner emits a
   *  workflow_spec.removed audit event for each cache row removed because
   *  its source file disappeared (OQ-4 acceptance: deletion + audit log).
   *  Omitted in unit tests that don't care about emission. */
  eventBus?: EventBus;
  /** Filesystem port for folder scanning (production: adapters/node-workflow-scanner-files.ts). */
  files: WorkflowFolderScannerFiles;
}

export interface WorkflowFolderScannerFiles {
  exists(path: string): boolean;
  readdir(path: string): string[];
  stat(path: string): { isFile(): boolean; mtimeMs: number };
  readText(path: string): string;
}

export interface ScanWorkflowSpecFolderResult {
  /** Total YAML/YML files found in folder. */
  scanned: number;
  /** Files parsed + cached successfully on this scan. */
  valid: number;
  /** Files that failed parse/validate; recorded as diagnostic rows. */
  errors: number;
  /** Cache rows removed because their source_path no longer exists. */
  removed: number;
  /** Files skipped via mtime check (unchanged since last scan). */
  skipped: number;
}

function isWorkflowYamlFile(name: string): boolean {
  return /\.ya?ml$/i.test(name);
}

export function scanWorkflowSpecFolder(
  opts: ScanWorkflowSpecFolderOpts,
): ScanWorkflowSpecFolderResult {
  const result: ScanWorkflowSpecFolderResult = {
    scanned: 0,
    valid: 0,
    errors: 0,
    removed: 0,
    skipped: 0,
  };
  if (!opts.files.exists(opts.folder)) return result;

  let entries: string[];
  try {
    entries = opts.files.readdir(opts.folder);
  } catch {
    return result;
  }

  const seenPaths: Set<string> = new Set();
  for (const entry of entries) {
    if (!isWorkflowYamlFile(entry)) continue;
    const filePath = path.join(opts.folder, entry);
    let mtimeMs: number;
    try {
      const stat = opts.files.stat(filePath);
      if (!stat.isFile()) continue;
      mtimeMs = stat.mtimeMs;
    } catch {
      continue;
    }
    seenPaths.add(filePath);
    result.scanned += 1;

    // mtime check (OQ-3): if the cache has a row at this source_path
    // whose cached_at is at or after the file's mtime, the file is
    // unchanged since last scan — skip the re-parse work entirely.
    //
    // Compare at second-resolution because some filesystems (HFS+, FAT)
    // round mtime down to whole seconds while cached_at carries ms
    // precision; without this floor a freshly-written file whose mtime
    // is `T - 999ms` would always look "newer" than its cached_at at
    // exactly `T` and never skip.
    // A path can hold several cached versions plus a diagnostic row (#503); the most
    // recently written row is the one that reflects the file's last scan.
    const cachedAt = opts.specs.newestScanMark(filePath);
    if (cachedAt?.cachedAt) {
      const cachedAtMs = Date.parse(cachedAt.cachedAt);
      const cachedAtSec = Math.floor(cachedAtMs / 1000);
      const mtimeSec = Math.floor(mtimeMs / 1000);
      if (Number.isFinite(cachedAtMs) && cachedAtSec >= mtimeSec) {
        let unchanged = cachedAtSec > mtimeSec;
        if (!unchanged) {
          // A same-second edit shares the timestamp bucket. Consult the
          // cache's existing content hash before treating it as unchanged.
          try {
            // Hash the UTF-8 text exactly the way the cache hashes it on
            // write (not the raw bytes): for files that are not clean UTF-8
            // the two digests differ and every scan would re-parse.
            unchanged = createHash("sha256").update(opts.files.readText(filePath)).digest("hex") === cachedAt.sourceHash;
          } catch { /* The existing readThrough path records the diagnostic. */ }
        }
        if (unchanged) {
          result.skipped += 1;
          continue;
        }
      }
    }

    // Parse + validate via cache. If readThrough throws (parse or
    // validation error), record a diagnostic row keyed by source_path
    // so the Library UI can render the error inline.
    try {
      opts.cache.readThrough(filePath);
      result.valid += 1;
    } catch (err) {
      // Diagnostic: hash the raw content best-effort so we can detect
      // edits that fix the error (mtime alone is fine; this is for
      // bookkeeping). Use the empty string when content is unreadable.
      const message = err instanceof Error ? err.message : String(err);
      let sourceHash: string;
      try {
        sourceHash = createHash("sha256").update(opts.files.readText(filePath)).digest("hex");
      } catch {
        // unreadable / disappeared between stat and read; treat as
        // empty hash so the next scan re-evaluates
        sourceHash = "";
      }
      try {
        opts.cache.writeDiagnostic({
          sourcePath: filePath,
          sourceHash,
          errorMessage: message,
        });
      } catch (writeErr) {
        // One file's diagnostic must not end the scan of the rest of the folder (#511).
        console.error(`workflow spec scan: could not record the parse error for ${filePath}: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`);
      }
      result.errors += 1;
    }
  }

  // OQ-4 deletion: cache rows whose source_path lives under the scanned
  // folder AND whose file is no longer present on disk get removed. We
  // scope the removal by source_path prefix to avoid touching built-in
  // rows or rows the scanner doesn't own (e.g., other workflows folders).
  const folderPrefix = opts.folder.endsWith(path.sep) ? opts.folder : `${opts.folder}${path.sep}`;
  const cachedUnderFolder = opts.specs.listUnderFolder(folderPrefix);
  for (const row of cachedUnderFolder) {
    // LIKE treats _ and % in real folder names as patterns. Only this
    // literal directory owns deletion; neighboring cache rows must survive.
    if (!row.sourcePath.startsWith(folderPrefix)) continue;
    if (seenPaths.has(row.sourcePath)) continue;
    if (!row.specId) continue;
    // #511: a version that unfinished work is pinned to stays readable until that work ends;
    // a later scan removes it. Every other row of the vanished file goes, one event per version.
    const identity = opts.cache.storedIdentity(row.specId);
    if (identity === "unreadable") {
      // OF-136: neither deleted nor retained on a guess: whether unfinished work pins this version is unknown. The row stays
      // as it is and is named; a later scan decides once the row is repaired or removed by hand.
      console.error(`workflow spec scan: ${row.sourcePath} is gone but its cached spec ${row.specId} is not readable JSON, so whether work is pinned to it is unknown; left in place (repair or remove the row)`);
      continue;
    }
    const pin = identity ? opts.cache.pinOf(identity.name, identity.version) : "free";
    if (pin === "unknown") {
      // 43k2.4.1: the instances on this version could not be read (or carry a status the domain does not know), so whether
      // unfinished work pins it is unknown. Like an unreadable identity: left as it is and named; the next readable scan decides.
      console.error(`workflow spec scan: ${row.sourcePath} is gone but whether unfinished work is pinned to its cached spec ${row.specId} is unknown (the workflow instances could not be read); left in place`);
      continue;
    }
    if (pin === "pinned") {
      opts.cache.retain(row.specId);
      continue;
    }
    const removed = opts.cache.removeBySpecId(row.specId);
    if (removed > 0) {
      result.removed += removed;
      // OQ-4 audit-log: record the disappearance so operators can trace
      // which spec was reaped when. Emission failures must not abort the
      // scan — the cache row is already gone and the next scan would be
      // a no-op for this path.
      if (opts.eventBus) {
        try {
          opts.eventBus.emit({
            type: "workflow_spec.removed",
            sourcePath: row.sourcePath,
            specId: row.specId,
            specName: row.name ?? null,
            specVersion: row.version ?? null,
            reason: "file_disappeared",
          });
        } catch { /* best-effort audit emission */ }
      }
    }
  }

  return result;
}
