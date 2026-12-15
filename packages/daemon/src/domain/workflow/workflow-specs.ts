// workspaces-pocg.9 U9b: the persistence port of the workflow spec cache (the workflow_specs table). The cache (workflow-spec-cache.ts) decides: it reads a spec file,
// parses it, and judges whether the stored copy is current. The scanner (spec-library-workflow-scanner.ts) lists what is stored. This port is what they ask of the
// store, in the domain's words; the SQL, the snake_case row and the legacy-schema probes live in adapters/sqlite-workflow-specs.ts.

import type { Instant } from "../time-values.js";
import type { WorkflowInstanceStatus } from "./workflow-types.js";

/**
 * #511: the status of a cached version kept only because unfinished work is pinned to it after its source file disappeared. Readable by name and version;
 * excluded from discovery listings.
 */
export const RETAINED_STATUS = "retained";

/** Whether a cached spec is retained only for an unfinished instance. */
export function isRetainedWorkflowSpec(status: string | undefined): boolean {
  return status === RETAINED_STATUS;
}

/**
 * #511 / 43k2.4.1: what unfinished work means for one cached spec version. `pinned`: an instance that can still run or resume
 * (active, waiting, or failed and resumable) reads it, so it outlives its source file. `free`: every instance on it has finished
 * (completed or aborted), or there are none. `unknown`: the instances could not be read, or one carries a status the domain does
 * not know; a caller neither deletes nor retains on that, it leaves the version alone.
 */
export type SpecVersionPin = "pinned" | "free" | "unknown";

const UNFINISHED_INSTANCE_STATUSES: ReadonlySet<string> = new Set<WorkflowInstanceStatus>(["active", "waiting", "failed"]);
const FINISHED_INSTANCE_STATUSES: ReadonlySet<string> = new Set<WorkflowInstanceStatus>(["completed", "aborted"]);

/** 43k2.4.1: the pin rule, from the statuses the store read for one version (`"unreadable"` when it could not read them). */
export function pinOfSpecVersion(statuses: readonly string[] | "unreadable"): SpecVersionPin {
  if (statuses === "unreadable") return "unknown";
  if (statuses.some((status) => UNFINISHED_INSTANCE_STATUSES.has(status))) return "pinned";
  return statuses.every((status) => FINISHED_INSTANCE_STATUSES.has(status)) ? "free" : "unknown";
}

/**
 * #511 / F607: extract the workflow `(name, version)` identity a cached spec row stands for.
 * A blanked error row with no version still carries them in its stored `specJson`.
 * Returns `null` when the row carries no stored identity, or `"unreadable"` when `specJson` is damaged.
 */
export function storedSpecIdentity(
  row: Pick<StoredWorkflowSpec, "name" | "version" | "specJson">,
): { name: string; version: string } | null | "unreadable" {
  if (row.version) return { name: row.name, version: row.version };
  if (!row.specJson) return null;
  try {
    const stored = JSON.parse(row.specJson) as { id?: unknown; version?: unknown };
    return typeof stored.id === "string" && typeof stored.version === "string"
      ? { name: stored.id, version: stored.version }
      : null;
  } catch {
    return "unreadable";
  }
}

/**
 * F607 (DDD-003): whether a cached noise-directory spec row is safe to prune.
 * Never prune a row whose identity is unreadable or whose pin status is not `"free"`
 * (pinned by an active, waiting, or failed instance, or unknown because instances could not be read).
 */
export function isWorkflowSpecPrunable(
  row: Pick<StoredWorkflowSpec, "name" | "version" | "specJson">,
  instanceStatusesOf: (name: string, version: string) => readonly string[] | "unreadable",
): boolean {
  const identity = storedSpecIdentity(row);
  if (identity === "unreadable") return false;
  if (identity === null) return true;
  return pinOfSpecVersion(instanceStatusesOf(identity.name, identity.version)) === "free";
}

/** One stored spec, as the store holds it. `status`, `errorMessage` and `specJson` are absent on a store older than the migration that added them. */
export interface StoredWorkflowSpec {
  specId: string;
  name: string;
  version: string;
  purpose: string | null;
  targetRig: string | null;
  rolesJson: string;
  stepsJson: string;
  coordinationTerminalTurnRule: string;
  sourcePath: string;
  sourceHash: string;
  /** When the row was cached, parsed at the adapter: null when the stored text is not a canonical instant. A damaged row must still list (OF-136), so a read does not refuse it. */
  cachedAt: Instant | null;
  /** What the store holds for the cached time, as text, for display only: a decision never reads it. */
  cachedAtText: string;
  status?: string;
  errorMessage?: string | null;
  /** OPR.0.4.6.WF1 (migration 050): the FULL parsed spec; null on a legacy row. */
  specJson?: string | null;
}

/** What the cache writes for one parsed spec: a new row (insert) or the row it replaces (update). */
export interface WorkflowSpecWrite {
  name: string;
  version: string;
  purpose: string | null;
  targetRig: string | null;
  rolesJson: string;
  stepsJson: string;
  coordinationTerminalTurnRule: string;
  sourcePath: string;
  sourceHash: string;
  cachedAt: Instant;
  specJson: string;
}

/** One failed file: the reason is stored beside the path so the Library can render an error row where the operator dropped the file. */
export interface WorkflowSpecDiagnostic {
  sourcePath: string;
  sourceHash: string;
  errorMessage: string;
  cachedAt: Instant;
}

/** What the folder scan asks of the newest stored row of one path: when it was written and which bytes it holds. */
export interface WorkflowSpecScanMark {
  /** null when the stored text is not a canonical instant: the scan then cannot trust the mark and reads the file. */
  cachedAt: Instant | null;
  sourceHash: string;
}

/** A stored spec under a scanned folder: enough to decide whether its file is gone and to name what was removed. */
export interface WorkflowSpecUnderFolder {
  sourcePath: string;
  specId: string | null;
  name: string | null;
  version: string | null;
}

export interface WorkflowSpecs {
  findByNameVersion(name: string, version: string): StoredWorkflowSpec | undefined;
  /** Like findByNameVersion, for a reader that must tell "this store holds no spec library" (an ordinary empty: undefined) from "the library cannot be
   *  read" (a table that exists but fails: throws). */
  findByNameVersionIfStored(name: string, version: string): StoredWorkflowSpec | undefined;
  findById(specId: string): StoredWorkflowSpec | undefined;

  /**
   * A file that failed earlier leaves a row with status 'error'. One that still holds a stored spec is a cached version an earlier diagnostic writer
   * blanked: the only copy of that version, so never reused here (#503). Only a row with no stored spec is diagnostic-only. A store with no diagnostic
   * columns holds none.
   */
  findDiagnosticOnlyBySourcePath(sourcePath: string): StoredWorkflowSpec | undefined;
  /** A successful parse supersedes this file's diagnostic-only rows (#503) except `keepSpecId`. Returns how many were removed. */
  clearDiagnosticOnly(sourcePath: string, keepSpecId: string): number;
  /** A repair back to the cached bytes records this scan, so the next scan skips the file. */
  recordRepair(specId: string, cachedAt: Instant): void;
  /** Self-heal a legacy row: store its full spec. A store with no spec column has none to fill. */
  backfillSpecJson(specId: string, specJson: string): void;
  /** Replace the row `specId` with this parse (same name and version, content changed, or a diagnostic row recovered). */
  replace(specId: string, write: WorkflowSpecWrite): void;
  add(specId: string, write: WorkflowSpecWrite): void;

  /** The stored path of the named valid spec (the latest version when several exist), or null. */
  resolveSourcePathByName(name: string): string | null;
  /** Every discoverable spec, ordered by name then version; a retained version is not discoverable. */
  listDiscoverable(): StoredWorkflowSpec[];

  /** One diagnostic row per path: update the path's error row or add one, naming it after its file (or its path when another blanked row holds that name, #511). */
  recordDiagnostic(diagnostic: WorkflowSpecDiagnostic): void;

  /**
   * #511 / 43k2.4.1: the statuses of the workflow instances on one spec version, as stored; `"unreadable"` when they cannot be read.
   * A store with no instances table holds none. Which statuses pin the version is the domain's rule (`pinOfSpecVersion`).
   */
  instanceStatusesOf(name: string, version: string): readonly string[] | "unreadable";
  /** #511: keep a pinned version whose file is gone: readable by name and version, hidden from discovery. */
  retain(specId: string): void;
  removeBySpecId(specId: string): number;
  removeBySourcePath(sourcePath: string): number;
  /** OPR.0.3.2.22 Bug 4 / F607: prune rows whose path lives in a noise directory; `installRoot` rows and rows pinned by unfinished instances (`shouldPrune` / `isWorkflowSpecPrunable`) are kept. Returns how many were removed. */
  pruneNoiseDirRows(installRoot?: string, shouldPrune?: (row: StoredWorkflowSpec) => boolean): number;

  /** The folder scan: the newest non-retained row of `sourcePath`, or none. */
  newestScanMark(sourcePath: string): WorkflowSpecScanMark | undefined;
  /** The folder scan: every stored spec whose path starts with `folderPrefix`. The store matches with SQL LIKE, so a `%` or `_` in the folder path can over-match; the caller keeps only rows whose path literally starts with the prefix (the scanner always did). */
  listUnderFolder(folderPrefix: string): WorkflowSpecUnderFolder[];
  /** The library listing: every stored row, retained included, ordered by name then version. A store with no such table lists nothing. */
  listForLibrary(): StoredWorkflowSpec[];
  /** The library review: one row by name and version; a store with no such table holds none. */
  findForLibrary(name: string, version: string): StoredWorkflowSpec | undefined;
}
