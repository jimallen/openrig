import { compareStoredInstants } from "./time-values.js";
import { resolveNodeFile } from "./scope/ports.js";
import { belongsToProject } from "./workspace/ports.js";
import { inspectStoredWorkflowGraph, type WorkflowReconciliationFiles } from "./workflow/ports.js";
import type { WorkflowSpecCache } from "./workflow/ports.js";
import type { WorkflowInstances } from "./workflow/ports.js";
import { createProofPolicyRead, readMissionReadiness, readProjectReadiness, type ProofReadFs } from "./proof/ports.js";

function proofFsFromExecutionFiles(files: ExecutionViewFiles): ProofReadFs {
  return {
    exists: (p) => files.exists(p),
    readFile: (p) => files.readTextIfPresent(p),
    readBytes: (p) => files.readBytesIfPresent(p),
    listDir: (p) => files.readdir(p),
    isDirectory: (p) => files.isDirectory(p),
    isFile: (p) => files.isFile ? files.isFile(p) : files.exists(p) && !files.isDirectory(p),
    isSymbolicLink: (p) => files.isSymbolicLink(p),
    realpath: (p) => files.realpath(p),
  };
}
import { lifecycleObligations, requiredLifecycleSteps } from "./lifecycle-obligations.js";
import type { QueueItems } from "./queue-items.js";
import { type QueueWakes, derivePickup } from "./queue/ports.js";
// S27 (OPR.0.5.6.27) — the execution view: one JSON document answering the six
// execution questions (who-where, sequencing, care-dial, done-ness-by-rung, park
// honesty, parallelism health), EVERY field derived at read time.
//
// The laws this module obeys (design contract, DESIGN-execution-view-data-contract):
// - DERIVED, NEVER AUTHORED: no field is copied from a label a human wrote about
//   state; volatile facts come from the DB, slice frontmatter, git, statfs, and
//   the daemon's own build stamp — at read time, per call. No cache, no scheduler.
// - INDETERMINATE FLOOR: an unreachable or unconfigured source renders the string
//   "INDETERMINATE" (with a named basis), never idle/dead/done/false.
// - THE LADDER IS THE SCHEMA: done-ness is five named rungs
//   (locked/built/reviewed/folded/adopted); a single "done" boolean does not exist.
// - PROJECTION, NOT AUTHORITY: every cell carries the row/artifact/command that
//   makes it one command from source.
//
// Data conventions consumed (landed with this slice):
// - EC-1: slice frontmatter `depends_on:` + `SOFT-AFTER: [ids] — reason` line in
//   the Territory section (exact regex below — a designated machine line, not
//   prose scraping).
// - EC-2: the latest queue row tagged `format:wave-map-v1` carries a fenced
//   ```json block with {waves:[{id,slices,serialized_order?,review_model?}]}.
//   Dial: frontmatter `approved-spec-dial`.
// - EC-3: dispatch batons carry a body line `worktree_path=<path>`; rows without
//   it join by naming only and are marked fragile_join.

import * as path from "node:path";
import type { WorkspaceRepository } from "./workspace-repository.js";
import { parse as parseYaml } from "yaml";
import { shellQuote } from "./shell-quote.js";
import { parseFrontmatter } from "./slices/ports.js";
import { TRANSITIONS_UNREADABLE_REASON, type QueueTransitions } from "./queue-transition-log.js";
import type { SettingsReader } from "./user-settings/ports.js";
import { resolveWorkNodeDirs } from "./current-work.js";
import { BUILD_INFO, type BuildInfo } from "../build-info.js";
import { validateMissionComposition } from "./lifecycle-manifest.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import type { SessionName } from "./session-name.js";
import type { WatchdogJobs } from "./watchdog-jobs.js";

export const INDETERMINATE = "INDETERMINATE" as const;
export type Indeterminate = typeof INDETERMINATE;

export interface ExecutionViewFiles extends WorkflowReconciliationFiles {
  readdir(dirPath: string): string[];
  statfs(filePath: string): { bavail: number; bsize: number };
}

export interface ExecutionViewSessions {
  listDistinctSessionNames(): SessionName[];
}

export interface ExecutionViewDeps {
  /** workspaces-pocg.9 U9a: the workflow instance store (required: wired in startup.ts), asked each lifecycle execution's reconciliation and obligations. */
  workflowInstances: WorkflowInstances;
  /** The daemon's settings (the pickup stall threshold); DEFAULT_SETTINGS when absent (workspaces-6ul). */
  settings?: SettingsReader;
  sessions: ExecutionViewSessions;
  files: ExecutionViewFiles;
  queueItems: Pick<QueueItems, "executionMissionRows" | "executionMissionCandidateIds" | "lifecyclePacketOf" | "lifecycleBlockerOf" | "executionWaveMaps" | "executionActiveMissionRows">;
  watchdogJobs: Pick<WatchdogJobs, "scheduleOf">;
  /** The Queue aggregate's park-wake port (pocg.9.10 Q1): a lifecycle packet's wake status is read through it, not from a raw table. */
  queueWakes: QueueWakes;
  /** The queue's transition history, asked through its port (workspaces-b5qy): the motion after a claim, the last meaningful change and a packet's newest transition. */
  queueTransitions: QueueTransitions;
  /** The workflow spec cache the graph reconciliation reads a bound instance's stored spec through (wired in startup.ts). */
  specCache: WorkflowSpecCache;
  /** The missions root (workspace.slices_root). Null => fs-derived sections floor
   *  to INDETERMINATE; the queue-derived sections still answer. */
  slicesRoot: () => string | null;
  /** THE one activity oracle (S19 locked contract): SeatActivityService's
   *  ARBITRATED seat-keyed read — the same source rig ps, node inventory, and
   *  parked-query consume. The vocabulary (working | idle-at-prompt | unknown)
   *  and the separate needsInput {count, reason} pass through UNTRANSLATED —
   *  this module never re-arbitrates. sessions.status and the parallel
   *  AgentActivityStore ingest are NOT acceptable stand-ins (live specimen:
   *  working lanes labeled `superseded`). Absent => INDETERMINATE floors. */
  seatActivity?: {
    getSeatStateBySession(sessionName: string): {
      activity: "working" | "idle-at-prompt" | "unknown";
      needsInput: { count: number; reason: string | null };
      decidedBy: string | null;
      changedAt: string;
    } | null;
  };
  now?: () => Date;
  buildInfo?: BuildInfo;
  /** How the repository is asked its commits and ancestry (injectable for tests); default: the installed workspace repository. */
  /** The workspace repository the view asks git through (startup.ts hands it the node adapter). */
  repository: WorkspaceRepository;
  /** The shared-docs rigs folder review artifacts are scanned in: the host's (HostEnvironment.sharedDocsRigsRoot), named by the caller. */
  rigsRoot: () => string;
}

interface ExecutionMissionCandidate {
  summary?: string | null;
  qitemId: QitemId;
  sourceSession: string;
  destinationSession: string;
  state: string;
  tags: string | null;
  body: string | null;
  claimedAt: string | null;
  lastHeartbeat: string | null;
  blockedOn: string | null;
  createdAt: string;
  updatedAt: string;
  postClaimMotion?: number;
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as unknown[]).map(String) : [];
  } catch {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
}

/** EC-3 — the designated machine line, exact. */
const WORKTREE_LINE = /^worktree_path=(\S+)$/m;
/** EC-1 — the designated soft-edge machine line, exact. */
const SOFT_AFTER_LINE = /^SOFT-AFTER:\s*\[([^\]]*)\]/m;
/** EC-2 — the fenced JSON block in a wave-map row body. */
const WAVE_MAP_BLOCK = /```json\s*\n([\s\S]*?)\n```/;

/** Frontmatter values arrive as raw strings from parseFrontmatter; EC-1 writes
 *  inline JSON arrays (`depends_on: ["OPR..."]`), so parse that shape here. */
function parseArrayField(v: unknown): string[] | Indeterminate {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(v.trim());
      return Array.isArray(parsed) ? (parsed as unknown[]).map(String) : INDETERMINATE;
    } catch {
      return INDETERMINATE;
    }
  }
  return INDETERMINATE;
}

const SLICE_TAG = /^slice:(.+)$/;
const CANDIDATE_TAG = /^candidate:(.+)$/;

/** Candidate identity is a COMMIT, not a string. Production carries mixed forms —
 *  abbreviated tags (`dced9edb0`), full 40-hex artifact fields, and annotated
 *  fields (`dced9edb0 (exact tip over base …)`). Extract the leading hex token;
 *  anything without one is malformed and floors excluded, never matched. */
const SHA_TOKEN = /^([0-9a-fA-F]{7,40})(?:\b|$)/;
function extractShaToken(raw: string | null): string | null {
  if (!raw) return null;
  const m = SHA_TOKEN.exec(raw.trim());
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** Resolve a (possibly abbreviated) sha token to its full commit id via the repo
 *  context. Ambiguous or non-resolving tokens return null — raw prefix string
 *  equality is never accepted as commit identity. */
async function resolveCommit(
  repository: WorkspaceRepository,
  repoCtx: string,
  token: string,
  cache: Map<string, string | null>,
): Promise<string | null> {
  if (cache.has(token)) return cache.get(token) ?? null;
  // ambiguous, unknown, or malformed at the object store — floors honestly (null)
  const full = await repository.resolveCommit(repoCtx, token);
  cache.set(token, full);
  return full;
}

/** Numeric-aware compare of release-mission dir names (release-0.5.10 > release-0.5.6). */
function compareReleaseDirs(a: string, b: string): number {
  const nums = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const na = nums(a);
  const nb = nums(b);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? -1) - (nb[i] ?? -1);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}

function missionReferences(missionsRoot: string | null, mission: string, files: ExecutionViewFiles): string[] {
  const references = new Set([mission]);
  if (!missionsRoot) return [...references];
  try {
    const nodeFile = resolveNodeFile({ exists: (p) => files.exists(p) }, path.join(missionsRoot, mission));
    if (!nodeFile) return [...references];
    const fm = parseFrontmatter(files.readText(nodeFile));
    if (typeof fm["id"] === "string") references.add(fm["id"]);
  } catch {
    // A missing authored node is valid legacy state; the directory name still binds.
  }
  return [...references];
}

interface SliceFacts {
  dir: string;
  specPath: string;
  id: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

function readMissionSlices(missionsRoot: string, mission: string, files: ExecutionViewFiles): SliceFacts[] {
  const slicesDir = path.join(missionsRoot, mission, "slices");
  let entries: string[];
  try {
    entries = files.readdir(slicesDir);
  } catch {
    return [];
  }
  const out: SliceFacts[] = [];
  for (const dir of entries.sort()) {
    const specPath = resolveNodeFile({ exists: (p) => files.exists(p) }, path.join(slicesDir, dir));
    if (!specPath) continue;
    let raw: string;
    try {
      raw = files.readText(specPath);
    } catch {
      continue;
    }
    const fm = parseFrontmatter(raw);
    out.push({
      dir,
      specPath,
      id: typeof fm["id"] === "string" ? fm["id"] : INDETERMINATE,
      frontmatter: fm,
      body: raw.replace(/^---\n[\s\S]*?\n---\n?/, ""),
    });
  }
  return out;
}

/** Locate the slice facts for a dep id, resolving out-of-mission deps to their
 *  own release dir by id prefix (OPR.0.5.5.x -> release-0.5.5). */
function resolveDep(
  depId: string,
  current: SliceFacts[],
  missionsRoot: string | null,
  cache: Map<string, SliceFacts | null>,
  files: ExecutionViewFiles,
): SliceFacts | null {
  const inMission = current.find((s) => s.id === depId);
  if (inMission) return inMission;
  if (cache.has(depId)) return cache.get(depId) ?? null;
  let found: SliceFacts | null = null;
  const m = /^OPR\.(\d+\.\d+\.\d+)\.\d+$/.exec(depId);
  if (m && m[1] !== undefined && missionsRoot) {
    const releaseDir = `release-${m[1]}`;
    for (const s of readMissionSlices(missionsRoot, releaseDir, files)) {
      if (s.id === depId) {
        found = s;
        break;
      }
    }
  }
  cache.set(depId, found);
  return found;
}

interface WaveMapData {
  rowId: string;
  waves: { id: string; slices: string[]; serialized_order?: string[]; review_model?: string }[];
}

interface ArrangementSlice {
  plannedOwners: { component: string; owner: string; source: string }[];
  path: string;
  order: number;
  wave?: string;
  reviewModel?: string;
  dependsOn?: string[];
}

function hasInvalidGitRefChar(ref: string): boolean {
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return /[\s~^:?*[\\]/.test(ref);
}

function isValidGitRef(ref: string): boolean {
  if (typeof ref !== "string" || !ref || ref.startsWith("-") || ref === "@") return false;
  if (ref.startsWith("/") || ref.endsWith("/") || ref.includes("//")) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".")) return false;
  if (hasInvalidGitRefChar(ref)) return false;
  const parts = ref.split("/");
  for (const part of parts) {
    if (part.startsWith(".") || part.endsWith(".lock") || part === "") return false;
  }
  return true;
}

type ArrangementData =
  | { state: "missing"; missionPath: string }
  | { state: "malformed"; missionPath: string; warning: string; declaredIntegrationRef?: string }
  | {
      state: "valid";
      missionPath: string;
      byId: Map<string, ArrangementSlice>;
      byDir: Map<string, ArrangementSlice>;
      guidance: { label: string; text: string; source: string; wave?: string }[];
      integrationRef?: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** The reason the queue_db source cell gives when the wake table exists but cannot be read. Fixed text: the error's own message names tables and columns. */
export const WAKES_UNREADABLE_REASON = "wake table unreadable";

/** A read of the wake table that names a failure and answers `empty`. */
type WakeRead = <T>(empty: T, read: () => T) => T;

/** A read of the transition history that names a failure once and answers `empty` from then on. */
type HistoryRead = <T>(empty: T, read: () => T) => T;

function lifecycleProjectAction(input: {
  instanceId: string;
  packetId: QitemId;
  owner: string;
  acceptance: Record<string, unknown> | null;
  receiptRequired?: boolean;
}): string {
  const base = `rig workflow project --instance ${input.instanceId} --current-packet ${input.packetId} --exit <handoff|waiting|done|failed> --actor-session ${input.owner}${input.receiptRequired ? " --evidence-ref <agent-judged-receipt>" : ""}`;
  if (!input.acceptance) return base;
  const verdicts = Array.isArray(input.acceptance["verdicts"])
    ? input.acceptance["verdicts"].filter((value): value is string => typeof value === "string")
    : [];
  const singleVerdict = verdicts.length === 1 ? verdicts[0] : undefined;
  const verdict = singleVerdict !== undefined ? singleVerdict : `<${verdicts.join("|")}>`;
  return `${base} --acceptance-candidate ${shellQuote(String(input.acceptance["candidate"]))} --acceptance-verdict ${shellQuote(verdict)} --acceptance-evidence-ref ${shellQuote(String(input.acceptance["evidence_ref"]))}`;
}

/**
 * S06 lifecycle projection for the existing execution view. Mutable owner,
 * queue state, and blocker facts are joined from queue_items at read time;
 * lifecycle_binding_json carries identity/provenance only. Older databases
 * have no migration-079 columns and therefore return an honest empty list.
 */
function readLifecycleExecutions(items: ExecutionViewDeps["queueItems"], jobs: Pick<WatchdogJobs, "scheduleOf">, wakes: QueueWakes, wakeRead: WakeRead, transitions: QueueTransitions, history: HistoryRead, specCache: WorkflowSpecCache, workflowInstances: WorkflowInstances, files: ExecutionViewFiles, mission: string, project?: string): Record<string, unknown>[] {
  const instances = workflowInstances.listLifecycleBound();
  const output: Record<string, unknown>[] = [];
  for (const instance of instances) {
    const binding = isRecord(instance.lifecycleBinding) ? instance.lifecycleBinding : {};
    const identity = isRecord(binding["identity"]) ? binding["identity"] : {};
    if (identity["mission"] !== mission || (project && identity["project"] !== project)) continue;
    const instanceId = instance.instanceId;
    // A damaged saved frontier reads as empty (the instance was read with the "mark" policy), as it always has here.
    const frontier = instance.currentFrontier.map((id) => mintQitemId(id));
    const specRoot = parseJsonRecord(specCache.storedSpecJson(instance.workflowName, instance.workflowVersion));
    const steps = Array.isArray(specRoot["steps"])
      ? (specRoot["steps"] as unknown[]).filter(isRecord)
      : [];
    const unknowns: string[] = [];
    const packets = frontier.map((packetId) => {
      const matches = workflowInstances.listFrontierBindings(instanceId).filter((bound) => bound.packetId === packetId);
      const packet = items.lifecyclePacketOf(packetId);
      const newest = history(null, () => transitions.lastTransitionOf(packetId));
      const transition = newest
        ? {
            ts: newest.tsText,
            state: newest.state,
            transition_note: newest.transitionNote,
            actor_session: newest.actorSession,
            ...(newest.identityProvenance !== undefined ? { identity_provenance: newest.identityProvenance } : {}),
          }
        : null;
      const wake = wakeRead(null, () => wakes.getStatus(packetId));
      const blockerFact = typeof packet?.blockedOn === "string" ? items.lifecycleBlockerOf(mintQitemId(packet.blockedOn)) : null;
      const blocker = blockerFact ? { qitem_id: blockerFact.qitemId, summary: blockerFact.summary, destination_session: blockerFact.destinationSession,
        state: blockerFact.state, evidence_ref: blockerFact.evidenceRef } : null;
      const jobSchedule = wake && wake.kind !== "blocker" ? jobs.scheduleOf(wake.ref) : null;
      const schedule = jobSchedule ? { policy: jobSchedule.policy, interval_seconds: jobSchedule.intervalSeconds,
        ...(jobSchedule.numericUnavailable ? { numeric_unavailable: jobSchedule.numericUnavailable } : {}),
        last_evaluation_at: jobSchedule.lastEvaluationAt?.text ?? null } : null;
      if (matches.length !== 1) unknowns.push(`frontier packet ${packetId} has ${String(matches.length)} step bindings`);
      if (!packet) unknowns.push(`frontier packet ${packetId} has no queue row`);
      const singleMatch = matches.length === 1 ? matches[0] : undefined;
      const stepId = singleMatch ? singleMatch.stepId : null;
      const step = stepId ? steps.find((candidate) => candidate["id"] === stepId) : undefined;
      const acceptance = step && isRecord(step["acceptance"]) ? step["acceptance"] : null;
      return {
        packet_id: packetId,
        step_id: stepId ?? INDETERMINATE,
        owner: packet?.destinationSession ?? INDETERMINATE,
        queue_state: packet?.state ?? INDETERMINATE,
        blocked_on: packet?.blockedOn ?? null,
        blocker,
        summary: packet?.summary ?? null,
        evidence_ref: packet?.evidenceRef ?? null,
        objective: step?.["objective"] ?? null,
        latest_transition: transition,
        wake,
        wake_schedule: schedule,
        depends_on: step && Array.isArray(step["depends_on"]) ? step["depends_on"] : [],
        gate: step && isRecord(step["gate"]) ? step["gate"] : null,
        acceptance,
        targeted_action: matches.length === 1 && packet
          ? lifecycleProjectAction({ instanceId, packetId, owner: String(packet.destinationSession), acceptance, receiptRequired: stepId !== null && requiredLifecycleSteps(binding).includes(stepId) })
          : INDETERMINATE,
      };
    });
    const failures = workflowInstances.listFailureOccurrences(instanceId, undefined).map((failure) => ({
      occurrence_id: failure.occurrenceId,
      step_id: failure.stepId,
      status: failure.status,
      failure_reason: failure.failureReason,
      redrive_packet_id: failure.redrivePacketId,
      failed_at: failure.failedAt.text,
      resolved_at: failure.resolvedAt === null ? null : failure.resolvedAt.text,
      targeted_action:
        failure.status === "unresolved" &&
        instance.status !== "completed" &&
        instance.status !== "aborted"
        ? `rig workflow resume ${instanceId} --occurrence ${failure.occurrenceId} --actor-session <you>`
        : null,
    }));
    output.push({
      instance_id: instanceId,
      workflow_name: instance.workflowName,
      workflow_version: instance.workflowVersion,
      description: specRoot["description"] ?? null,
      steps: steps.map((step) => ({ id: step["id"], objective: step["objective"] ?? null, next_hop: step["next_hop"] ?? null })),
      status: instance.status,
      operation_key: instance.lifecycleOperationKey,
      compiled_input_digest: instance.compiledInputDigest,
      identity,
      sources: Array.isArray(binding["sources"]) ? binding["sources"] : [],
      dependencies: Array.isArray(binding["dependencies"]) ? binding["dependencies"] : [],
      graph_source: binding["graphSource"] ?? null,
      reconciliation: inspectStoredWorkflowGraph(workflowInstances, instanceId, specCache, files),
      boundary_obligations: lifecycleObligations(workflowInstances, instanceId, binding,
        steps.filter((step) => typeof step["id"] === "string").map((step) => ({ id: String(step["id"]) })), frontier),
      frontier_packets: packets,
      failure_occurrences: failures,
      unknowns,
    });
  }
  return output;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}


/** The manifest arrangement is optional. Missing means compatibility fallback;
 * malformed means the same fallback plus ONE named warning cell in `sources`.
 * A valid manifest becomes the ordering/wave/dependency authority. */
function readArrangement(missionsRoot: string, mission: string, slices: SliceFacts[], files: ExecutionViewFiles): ArrangementData {
  const missionRoot = path.join(missionsRoot, mission);
  const missionPath = path.join(missionRoot, "mission.yaml");
  if (!files.exists(missionPath)) return { state: "missing", missionPath };
  let declaredIntegrationRef: string | undefined;
  try {
    const manifest = parseYaml(files.readText(missionPath)) as unknown;
    if (!isRecord(manifest)) throw new Error("root is not a mapping");
    const arrangement = manifest["arrangement"];
    if (isRecord(arrangement) && isRecord(arrangement["source"])) {
      const raw = arrangement["source"]["integration_ref"];
      if (raw !== undefined) {
        declaredIntegrationRef = typeof raw === "string"
          ? raw
          : typeof raw === "number" || typeof raw === "boolean" || raw === null
            ? String(raw)
            : JSON.stringify(raw);
      }
    }
    const compositionMembers = validateMissionComposition(manifest, missionPath, files);
    const waveReview: Map<string, string> = new Map();
    const waveBySlice: Map<string, string> = new Map();
    const guidance: { label: string; text: string; source: string; wave?: string }[] = [];
    const addGuidance = (label: string, value: unknown, field: string, wave?: string) => {
      if (typeof value === "string" && value.trim()) guidance.push({
        label, text: value.trim().replace(/\s+/g, " "), source: `${missionPath}#arrangement.${field}`,
        ...(wave ? { wave } : {}),
      });
    };
    let integrationRef: string | undefined;
    if (isRecord(arrangement)) {
      for (const [field, label, key] of [
        ["source", "Integration decision", "rule"],
        ["planning_posture", "Planning posture", "rule"],
        ["execution_posture", "Execution posture", "parallelism"],
        ["integration_exit", "Shared acceptance", "rule"],
      ] as const) {
        const value = arrangement[field];
        if (isRecord(value)) addGuidance(label, value[key], `${field}.${key}`);
      }
      const source = arrangement["source"];
      if (isRecord(source) && source["integration_ref"] !== undefined) {
        const raw = source["integration_ref"];
        if (typeof raw !== "string" || !isValidGitRef(raw.trim())) {
          throw new Error("arrangement.source.integration_ref must be a valid Git ref name not starting with '-'");
        }
        integrationRef = raw.trim();
      }
    }
    if (isRecord(arrangement) && arrangement["waves"] != null) {
      if (!Array.isArray(arrangement["waves"])) throw new Error("arrangement.waves is not a list");
      for (const [index, rawWave] of arrangement["waves"].entries()) {
        if (!isRecord(rawWave) || typeof rawWave["id"] !== "string") {
          throw new Error("arrangement.waves contains an invalid entry");
        }
        let waveSlices: unknown[];
        if (Array.isArray(rawWave["slices"])) {
          waveSlices = rawWave["slices"];
        } else if (isRecord(rawWave["lanes"])) {
          const lanes = Object.values(rawWave["lanes"]);
          if (lanes.some((value) => !Array.isArray(value))) throw new Error("arrangement.waves lanes are not lists");
          waveSlices = lanes.flatMap((value) => value as unknown[]);
        } else {
          throw new Error("arrangement.waves entry has neither slices nor lanes");
        }
        if (waveSlices.some((value) => typeof value !== "string")) {
          throw new Error("arrangement.waves contains a non-string slice id");
        }
        for (const sliceId of waveSlices as string[]) waveBySlice.set(sliceId, rawWave["id"]);
        if (typeof rawWave["review_model"] === "string") waveReview.set(rawWave["id"], rawWave["review_model"]);
        for (const [key, label] of [["admission", "Admission"], ["review", "Review"], ["exit", "Exit"]] as const)
          addGuidance(label, rawWave[key], `waves[${String(index)}].${key}`, rawWave["id"]);
      }
    }
    const byId: Map<string, ArrangementSlice> = new Map();
    const byDir: Map<string, ArrangementSlice> = new Map();
    for (const member of compositionMembers) {
      if (!member.active) continue;
      const ref = member.ref;
      const resolved = member.path;
      if (path.basename(resolved) !== "slice.yaml") throw new Error(`slice ref must address slice.yaml: ${ref}`);
      const relative = path.relative(files.realpath(path.join(missionRoot, "slices")), resolved);
      const dir = relative.split(path.sep)[0];
      if (!dir || dir === "..") throw new Error(`slice ref is outside slices/: ${ref}`);
      const sliceManifest = parseYaml(files.readText(resolved)) as unknown;
      if (!isRecord(sliceManifest)) throw new Error(`${ref} root is not a mapping`);
      const execution = sliceManifest["execution"];
      if (execution != null && !isRecord(execution)) throw new Error(`${ref} execution is not a mapping`);
      const dependsRaw = isRecord(execution) ? execution["depends_on"] : undefined;
      if (dependsRaw != null && (!Array.isArray(dependsRaw) || dependsRaw.some((v) => typeof v !== "string"))) {
        throw new Error(`${ref} execution.depends_on is not a string list`);
      }
      const facts = slices.find((slice) => slice.dir === dir);
      const wave = isRecord(execution) && typeof execution["wave"] === "string"
        ? execution["wave"]
        : facts && facts.id !== INDETERMINATE
          ? waveBySlice.get(facts.id)
          : undefined;
      const reviewModel = wave ? waveReview.get(wave) : undefined;
      const entry: ArrangementSlice = {
        plannedOwners: (() => {
          const sdlc = sliceManifest["sdlc"];
          const components = isRecord(sdlc) ? sdlc["components"] : null;
          return Array.isArray(components) ? components.flatMap((component, index) =>
            isRecord(component) && typeof component["id"] === "string" && typeof component["owner"] === "string"
              ? [{ component: component["id"], owner: component["owner"], source: `${resolved}#sdlc.components[${String(index)}].owner` }] : []) : [];
        })(),
        path: resolved,
        order: member.order,
        ...(wave ? { wave } : {}),
        ...(reviewModel !== undefined ? { reviewModel } : {}),
        ...(dependsRaw ? { dependsOn: dependsRaw as string[] } : {}),
      };
      byDir.set(dir, entry);
      if (facts && facts.id !== INDETERMINATE) byId.set(facts.id, entry);
    }
    return { state: "valid", missionPath, byId, byDir, guidance, ...(integrationRef ? { integrationRef } : {}) };
  } catch (err) {
    return {
      state: "malformed",
      missionPath,
      warning: err instanceof Error ? err.message : String(err),
      ...(declaredIntegrationRef !== undefined ? { declaredIntegrationRef } : {}),
    };
  }
}

function readWaveMap(items: ExecutionViewDeps["queueItems"], missions: string[], project?: string): WaveMapData {
  const row = items.executionWaveMaps(missions);
  const selectedRow = row.find(r => !project || belongsToProject(r.tags, project));
  if (!selectedRow?.body) return { rowId: INDETERMINATE, waves: [] };
  const block = WAVE_MAP_BLOCK.exec(selectedRow.body);
  if (!block) return { rowId: INDETERMINATE, waves: [] };
  try {
    const parsed: unknown = JSON.parse(block[1] ?? "");
    if (!isRecord(parsed) || parsed["format"] !== "wave-map-v1" || !Array.isArray(parsed["waves"])) {
      return { rowId: INDETERMINATE, waves: [] };
    }
    return { rowId: selectedRow.qitemId, waves: parsed["waves"] as WaveMapData["waves"] };
  } catch {
    return { rowId: INDETERMINATE, waves: [] };
  }
}

interface ReviewArtifactFact {
  path: string;
  verdict: string;
  candidateSha: string | null;
  artifactType: string | null;
}

/** Read review drops co-located with this slice, plus the legacy global registry
 * when no catalogued project was selected. Both sources keep the same slice and
 * built-commit join; unbound global artifacts cannot establish project review. */
function scanReviewArtifacts(rigsRoot: string, sliceDirOrId: string[], proofDir: string, includeGlobal: boolean, io: ExecutionViewFiles): ReviewArtifactFact[] | Indeterminate {
  const out: ReviewArtifactFact[] = [];
  let readable = false;
  const scanDirectory = (dir: string, local: boolean) => {
    let files: string[];
    try {
      files = io.readdir(dir).filter((f) => f.endsWith(".md"));
      readable = true;
    } catch { return; }
    for (const f of files) {
      let raw: string;
      try { raw = io.readText(path.join(dir, f)); }
      catch { continue; }
      const fm = parseFrontmatter(raw);
      const sliceVal = typeof fm["slice"] === "string" ? fm["slice"] : null;
      if (!sliceVal || !sliceDirOrId.includes(sliceVal)) continue;
      const artifactType = typeof fm["artifact_type"] === "string" ? fm["artifact_type"] : null;
      // A local QA/guard drop does not become a review leg merely by living in proof/.
      if (local && !["rev1-r1", "rev1-r2", "adjudication"].includes(artifactType ?? "")) continue;
      out.push({ path: path.join(dir, f),
        verdict: typeof fm["verdict"] === "string" ? fm["verdict"] : INDETERMINATE,
        candidateSha: typeof fm["candidate_sha"] === "string" ? fm["candidate_sha"] : null,
        artifactType });
    }
  };
  scanDirectory(proofDir, true);
  if (includeGlobal) {
    let rigs: string[] = [];
    try { rigs = io.readdir(rigsRoot); readable = true; } catch { /* Local proof remains usable. */ }
    for (const rig of rigs) {
      const stateDir = path.join(rigsRoot, rig, "state");
      let entries: string[];
      try { entries = io.readdir(stateDir); } catch { continue; }
      for (const entry of entries.filter((e) => e.startsWith("review"))) scanDirectory(path.join(stateDir, entry), false);
    }
  }
  return readable ? out : INDETERMINATE;
}

type Rung =
  | { value: boolean; basis: string }
  | { value: Indeterminate | "NOT_APPLICABLE"; basis: string };

async function gitAncestor(repository: WorkspaceRepository, repoCtx: string, sha: string, ref: string, declaredRef?: string): Promise<Rung> {
  const answer = await repository.ancestry(repoCtx, sha, ref);
  if (answer.kind === "ancestor") return { value: true, basis: `git -C ${repoCtx} merge-base --is-ancestor ${sha} ${ref} (exit 0)` };
  if (answer.kind === "not_ancestor") return { value: false, basis: `git -C ${repoCtx} merge-base --is-ancestor ${sha} ${ref} (exit 1)` };
  const refContext = declaredRef ? ` (${declaredRef})` : "";
  return { value: INDETERMINATE, basis: `merge-base failed in ${repoCtx}${refContext}: ${answer.message.slice(0, 120)}` };
}

export async function buildExecutionView(deps: ExecutionViewDeps, opts?: { mission?: string | undefined; rig?: string | undefined; project?: string | undefined }): Promise<Record<string, unknown>> {
  const now = deps.now ?? (() => new Date());
  const repository = deps.repository;
  const buildInfo = deps.buildInfo ?? BUILD_INFO;
  const derivedAt = now().toISOString();
  const asof = () => now().toISOString();

  const missionsRoot = deps.slicesRoot();

  // Default mission: the newest real in-progress mission on the board. The TUI
  // asks without a mission before it has any mission state of its own; choosing
  // the lexically newest directory can surface a planned future release instead
  // of the mission people are actually executing. Explicit `?mission=` still
  // wins, and the historical newest-directory behavior remains the fallback.
  const workNodeFiles = { readdir: (d: string) => deps.files.readdir(d), readText: (p: string) => deps.files.readText(p) };
  let mission: string = opts?.mission ?? INDETERMINATE;
  if (mission !== INDETERMINATE && missionsRoot) {
    const matches = resolveWorkNodeDirs(missionsRoot, mission, workNodeFiles);
    const match = matches[0];
    if (matches.length === 1 && match !== undefined) mission = match.dir;
  }
  if (mission === INDETERMINATE && missionsRoot) {
    const active = deps.queueItems.executionActiveMissionRows();
    for (const row of active) {
      if (opts?.project && !belongsToProject(row.tags, opts.project)) continue;
      const tag = parseTags(row.tags).find((value) => value.startsWith("mission:"));
      // Canonical tags win; the conventional handoff line keeps older/body-only batons visible.
      const bodyMissions = [...new Set(
        [...(row.body?.matchAll(/^Mission:[ \t]+(\S+)[ \t]*$/gm) ?? [])].flatMap((match) => match[1] !== undefined ? [match[1]] : []),
      )];
      const candidate = tag?.slice("mission:".length) ?? (bodyMissions.length === 1 ? bodyMissions[0] : undefined);
      const matches = candidate ? resolveWorkNodeDirs(missionsRoot, candidate, workNodeFiles) : [];
      const match = matches[0];
      if (matches.length === 1 && match !== undefined) {
        mission = match.dir;
        break;
      }
    }
  }
  if (mission === INDETERMINATE && missionsRoot) {
    try {
      const releases = deps.files.readdir(missionsRoot).filter((d) => /^release-\d/.test(d));
      const newest = releases.sort(compareReleaseDirs)[releases.length - 1];
      if (newest) mission = newest;
    } catch {
      /* stays INDETERMINATE */
    }
  }

  const slices = missionsRoot && mission !== INDETERMINATE ? readMissionSlices(missionsRoot, mission, deps.files) : [];
  const depCache: Map<string, SliceFacts | null> = new Map();

  // ---- queue rows bound to this mission (tag or body mention, per the binding law) ----
  const missionLikes = mission === INDETERMINATE
    ? ["%"]
    : missionReferences(missionsRoot, mission, deps.files).map((reference) => `%${reference}%`);
  // One rule for the transition history, asked through the QueueTransitions port: a store without the log answers empty (an ordinary empty); a log that
  // exists but cannot be read throws, is named in the queue_db source cell, and the rows are still served without it. The motion count is read for every
  // candidate row that was ever claimed (the mission's rows, not limited), and the reads stop at the first failure.
  const transitionsState: { unreadable: string | null } = { unreadable: null };
  const history: HistoryRead = (empty, read) => {
    if (transitionsState.unreadable !== null) return empty;
    try { return read(); } catch { transitionsState.unreadable = TRANSITIONS_UNREADABLE_REASON; return empty; }
  };
  const candidateRows: ExecutionMissionCandidate[] = deps.queueItems.executionMissionRows(missionLikes).map((row) => {
    const claimedAtInstant = row.claimedAt?.at ?? null;
    return {
      qitemId: row.qitemId, sourceSession: row.sourceSession, destinationSession: row.destinationSession, state: row.state,
      tags: row.tags, body: row.body, summary: row.summary, claimedAt: row.claimedAt?.text ?? null,
      lastHeartbeat: row.lastHeartbeat?.text ?? null, blockedOn: row.blockedOn, createdAt: row.tsCreated.text, updatedAt: row.tsUpdated.text,
      postClaimMotion: claimedAtInstant ? history(0, () => deps.queueTransitions.motionAfterClaim(row.qitemId, claimedAtInstant)) : 0,
    };
  });
  const meaningfulOf = (qitemId: QitemId) => history(null, () => deps.queueTransitions.lastMeaningfulOf(qitemId));
  const isClaimOf = (qitemId: QitemId, transitionId: number) => history(false, () => deps.queueTransitions.isClaimTransition(qitemId, transitionId));

  const rows = candidateRows.filter(row => !opts?.project || belongsToProject(row.tags, opts.project));

  const sliceOfRow = (r: ExecutionMissionCandidate): string | null => {
    for (const t of parseTags(r.tags)) {
      const m = SLICE_TAG.exec(t);
      if (m?.[1]) return m[1];
    }
    const bodySlices = [...new Set(
      [...(r.body?.matchAll(/^Slice:[ \t]+(\S+)[ \t]*$/gm) ?? [])].flatMap((match) => match[1] !== undefined ? [match[1]] : []),
    )];
    const singleSlice = bodySlices.length === 1 ? bodySlices[0] : undefined;
    return singleSlice ?? null;
  };

  // ---- Q1: who is on what, where ----
  const lanes: Record<string, unknown>[] = [];
  // Repo context for the ladder's git legs: the first REACHABLE worktree_path
  // carried by ANY row bound to this mission (worktrees share the repo's refs).
  // In-progress lanes are preferred by trying them first below; this fallback
  // scan means one historical EC-3 row is enough to make folded derivable.
  let repoCtx: string | null = null;
  for (const r of rows) {
    const m = r.body?.match(WORKTREE_LINE);
    if (!m?.[1]) continue;
    if (await repository.isRepository(m[1])) {
      repoCtx = m[1];
      break;
    } // else an unreachable candidate: keep scanning
  }
  for (const r of rows.filter((r) => r.state === "in-progress")) {
    const slice = sliceOfRow(r);
    if (!slice) continue;
    const wtMatch = r.body?.match(WORKTREE_LINE);
    let worktreePath: string = INDETERMINATE;
    let branch: string = INDETERMINATE;
    let headSha: string = INDETERMINATE;
    let fragileJoin = false;
    let joinBasis: string;
    if (wtMatch?.[1]) {
      worktreePath = wtMatch[1];
      joinBasis = "EC-3 worktree_path field on the row body";
      try {
        const where = await repository.branchAndHead(worktreePath);
        branch = where.branch;
        headSha = where.head;
        if (!repoCtx) repoCtx = worktreePath;
      } catch {
        branch = INDETERMINATE;
        headSha = INDETERMINATE;
        joinBasis += " (path unreachable at read time)";
      }
    } else {
      fragileJoin = true;
      joinBasis = "row/branch naming only (EC-3 field absent — legacy baton)";
    }
    const arbitrated = deps.seatActivity?.getSeatStateBySession(r.destinationSession) ?? null;
    const meaningful = meaningfulOf(r.qitemId);
    const pickup = derivePickup({
      state: r.state,
      lastMeaningfulAt: meaningful?.at.text,
      lastMeaningfulIsClaim: meaningful !== null && isClaimOf(r.qitemId, meaningful.id),
      activity: arbitrated?.activity, needsInput: arbitrated?.needsInput.count,
      claimedAt: r.claimedAt,
      lastHeartbeat: r.lastHeartbeat,
      postClaimMotionCount: Number(r.postClaimMotion ?? 0),
      now: now(),
    }, deps.settings);
    lanes.push({
      qitem_id: r.qitemId,
      slice,
      seat: r.destinationSession,
      worktree_path: worktreePath,
      branch,
      head_sha: headSha,
      fragile_join: fragileJoin,
      join_basis: joinBasis,
      activity: arbitrated
        ? {
            activity: arbitrated.activity,
            needs_input: arbitrated.needsInput,
            decided_by: arbitrated.decidedBy,
            changed_at: arbitrated.changedAt,
            source: "SeatActivityService arbitrated seat state (the one oracle; vocabulary passed through untranslated)",
          }
        : {
            activity: INDETERMINATE,
            basis: deps.seatActivity ? "no arbitrated state for this seat" : "seat-activity oracle not wired on this deps set",
            source: "SeatActivityService arbitrated seat state (no answer floors INDETERMINATE, never idle/dead)",
          },
      pickup,
      source: { qitem_id: r.qitemId },
    });
  }

  // ---- arrangement authority: mission/slice YAML, with legacy EC-2 fallback ----
  const waveMap = mission === INDETERMINATE
    ? { rowId: INDETERMINATE as Indeterminate, waves: [] }
    : readWaveMap(deps.queueItems, missionReferences(missionsRoot, mission, deps.files), opts?.project);
  const arrangement = missionsRoot && mission !== INDETERMINATE
    ? readArrangement(missionsRoot, mission, slices, deps.files)
    : null;
  const declaredRef = arrangement?.state === "valid"
    ? arrangement.integrationRef
    : arrangement?.state === "malformed"
      ? arrangement.declaredIntegrationRef
      : undefined;
  const isUnusableDeclaration = arrangement?.state === "malformed" && arrangement.declaredIntegrationRef !== undefined;
  const targetRef = arrangement?.state === "valid" && arrangement.integrationRef
    ? arrangement.integrationRef
    : "main";
  // One rule for the wake table, shared by every wake read of this view (the lifecycle frontier and the park honesty): a store without the table answers none
  // (an ordinary empty); a table that exists but cannot be read throws from the QueueWakes port, is named in the queue_db source cell by a FIXED reason (never
  // the SQLite text, which carries table and column names), and the rows are still served without a wake.
  const wakesState: { unreadable: string | null } = { unreadable: null };
  const wakeRead: WakeRead = (empty, read) => {
    try { return read(); } catch { wakesState.unreadable = WAKES_UNREADABLE_REASON; return empty; }
  };
  const lifecycleExecutions = mission === INDETERMINATE ? [] : readLifecycleExecutions(deps.queueItems, deps.watchdogJobs, deps.queueWakes, wakeRead, deps.queueTransitions, history, deps.specCache, deps.workflowInstances, deps.files, mission, opts?.project);
  const arrangementSlice = (id: string, dir?: string): ArrangementSlice | null => {
    if (arrangement?.state !== "valid") return null;
    return arrangement.byId.get(id) ?? (dir ? arrangement.byDir.get(dir) : undefined) ?? null;
  };
  const waveOfSlice = (id: string): { wave: string; rank: number; review_model?: string | undefined } | null => {
    if (arrangement?.state === "valid") {
      const facts = slices.find((slice) => slice.id === id);
      const item = arrangementSlice(id, facts?.dir);
      if (!item?.wave) return null;
      return {
        wave: item.wave,
        rank: item.order,
        ...(item.reviewModel ? { review_model: item.reviewModel } : {}),
      };
    }
    for (let wi = 0; wi < waveMap.waves.length; wi++) {
      const w = waveMap.waves[wi];
      if (!w) continue;
      const order = w.serialized_order ?? w.slices;
      const si = order.indexOf(id);
      if (si >= 0 || w.slices.includes(id)) {
        return { wave: w.id, rank: wi * 100 + (si >= 0 ? si : 50), review_model: w.review_model };
      }
    }
    return null;
  };

  // ---- Q4 ladder (also feeds Q2's deps-folded) ----
  const rigsRoot = deps.rigsRoot();
  const commitCache: Map<string, string | null> = new Map();
  const orderedCandidateIds = deps.queueItems.executionMissionCandidateIds(missionLikes);
  const ladderOf = async (facts: SliceFacts): Promise<Record<string, unknown>> => {
    const fm = facts.frontmatter;
    const locked: Rung = typeof fm["approved-spec-at"] === "string"
      ? { value: true, basis: `frontmatter approved-spec-at=${fm["approved-spec-at"]}` }
      : { value: false, basis: "no approved-spec-at in frontmatter" };
    // built: latest candidate:<sha> tag on a row bound to this slice.
    const candidatesById = new Map(rows.filter((r) => sliceOfRow(r) === facts.id || sliceOfRow(r) === facts.dir).map((r) => [r.qitemId, r]));
    const candRows = orderedCandidateIds.flatMap((qitemId) => { const row = candidatesById.get(qitemId); return row ? [row] : []; });
    let candidateSha: string | null = null;
    let candidateRow: string | null = null;
    for (const r of candRows) {
      for (const t of parseTags(r.tags)) {
        const m = CANDIDATE_TAG.exec(t);
        if (m?.[1]) {
          candidateSha = m[1];
          candidateRow = r.qitemId;
          break;
        }
      }
      if (candidateSha) break;
    }
    // Candidate identity is COMMIT-AWARE: the tag token resolves to a full
    // commit id through the repo context; raw prefix string equality is never
    // commit identity.
    const activeRepoCtx = repoCtx;
    const builtToken = extractShaToken(candidateSha);
    const builtResolved = builtToken && activeRepoCtx ? await resolveCommit(repository, activeRepoCtx, builtToken, commitCache) : null;
    const built = candidateSha && candidateRow !== null
      ? {
          candidate_sha: builtToken ?? candidateSha,
          resolved_commit: builtResolved ?? INDETERMINATE,
          basis: `candidate:* tag on row ${candidateRow}${builtResolved ? " (resolved to full commit via repo context)" : activeRepoCtx ? " (token did not resolve to a commit)" : " (no repo context to resolve through)"}`,
        }
      : { candidate_sha: INDETERMINATE, basis: "no candidate:* tag on any row bound to this slice (unbuilt and unrecorded are indistinguishable here)" };
    // reviewed: registry artifacts naming this slice, SCOPED TO THE BUILT COMMIT —
    // the contract is {legs+verdicts at sha}. Mixed production forms (abbreviated
    // tags, full shas, annotated fields) join by RESOLVED commit; malformed,
    // ambiguous, or non-resolving inputs are excluded with the reason carried —
    // they neither clear nor poison.
    const artifacts = scanReviewArtifacts(rigsRoot, [facts.dir, ...(typeof facts.id === "string" ? [facts.id] : [])], path.join(path.dirname(facts.specPath), "proof"), !opts?.project, deps.files);
    let reviewed: Record<string, unknown>;
    if (artifacts === INDETERMINATE) {
      reviewed = { value: INDETERMINATE, basis: opts?.project ? `slice-local review-artifact root unreadable (${path.dirname(facts.specPath)}/proof)` : `review-artifact roots unreadable (slice proof/ and ${rigsRoot})`, legs: [] };
    } else if (!candidateSha || !builtToken) {
      reviewed = { value: INDETERMINATE, basis: "no built candidate token to scope review legs to", legs: [] };
    } else if (!builtResolved || !activeRepoCtx) {
      reviewed = {
        value: INDETERMINATE,
        basis: activeRepoCtx
          ? `built token ${builtToken} did not resolve to a commit — identity join impossible`
          : "no repo context to resolve candidate identity through",
        legs: [],
      };
    } else {
      const excluded: { path: string; reason: string }[] = [];
      const atCommit: ReviewArtifactFact[] = [];
      for (const a of artifacts) {
        const token = extractShaToken(a.candidateSha);
        if (!token) {
          excluded.push({ path: a.path, reason: "malformed candidate_sha (no sha token)" });
          continue;
        }
        const resolved = await resolveCommit(repository, activeRepoCtx, token, commitCache);
        if (!resolved) {
          excluded.push({ path: a.path, reason: `token ${token} did not resolve to a commit` });
          continue;
        }
        if (resolved === builtResolved) atCommit.push(a);
      }
      reviewed = atCommit.length === 0
        ? { value: INDETERMINATE, basis: `no review artifact resolves to the built commit ${builtResolved.slice(0, 9)} on the registry surface checked`, legs: [], excluded }
        : {
            value: atCommit.every((a) => ["CLEAR", "PASS"].includes(a.verdict)),
            basis: `frontmatter verdicts at ${String(atCommit.length)} artifact(s) joined by resolved commit ${builtResolved.slice(0, 9)}`,
            legs: atCommit.map((a) => ({ path: a.path, verdict: a.verdict, candidate_sha: a.candidateSha, artifact_type: a.artifactType })),
            excluded,
          };
    }
    // The selected project has no binding to the OpenRig daemon's source.
    // Missing Git objects cannot establish applicability. Keep daemon ancestry
    // only on the legacy unscoped view, with its existing unknown/false rules.
    const folded: Rung = isUnusableDeclaration && declaredRef !== undefined
      ? { value: INDETERMINATE, basis: `declared integration_ref unusable (${declaredRef})` }
      : !candidateSha
        ? { value: INDETERMINATE, basis: "no candidate sha to test" }
        : !repoCtx
          ? { value: INDETERMINATE, basis: "no reachable repo context (no EC-3 worktree on the board)" }
          : await gitAncestor(repository, repoCtx, builtResolved ?? candidateSha, targetRef, declaredRef);
    const adopted: Rung = opts?.project
      ? { value: "NOT_APPLICABLE", basis: "selected project has no binding to the OpenRig daemon source; daemon adoption is not project progress" }
      : !candidateSha || !repoCtx
        ? { value: INDETERMINATE, basis: folded.basis }
        : buildInfo.commit
          ? await gitAncestor(repository, repoCtx, builtResolved ?? candidateSha, buildInfo.commit)
          : { value: INDETERMINATE, basis: "daemon build stamp absent (dev run) — adopted rung underivable" };
    return { slice_id: facts.id, dir: facts.dir, locked, built, reviewed, folded, adopted };
  };

  const ladderCache: Map<string, Record<string, unknown>> = new Map();
  const ladderFor = async (facts: SliceFacts): Promise<Record<string, unknown>> => {
    const key = facts.specPath;
    const cached = ladderCache.get(key);
    if (cached !== undefined) return cached;
    const computed = await ladderOf(facts);
    ladderCache.set(key, computed);
    return computed;
  };

  // Keep Git children serial and bounded per call; caches belong to this read,
  // so mutable refs (HEAD/main) are observed again on the next request.
  const q4: Record<string, unknown>[] = [];
  for (const s of slices) q4.push(await ladderFor(s));

  // ---- Q2 sequencing ----
  const q2 = [];
  for (const s of slices) {
    const fm = s.frontmatter;
    const arranged = typeof s.id === "string" ? arrangementSlice(s.id, s.dir) : null;
    const dependsOn = arranged?.dependsOn ?? parseArrayField(fm["depends_on"]);
    const softMatch = SOFT_AFTER_LINE.exec(s.body);
    const softAfter = softMatch?.[1] ? softMatch[1].split(",").map((x) => x.trim()).filter(Boolean) : [];
    // Only LIVE rows can hold work blocked: stale blockedOn on a terminal row is
    // record, not state, and must not govern dispatchability.
    const blockedRows = rows
      .filter((r) => (sliceOfRow(r) === s.id || sliceOfRow(r) === s.dir) && r.blockedOn
        && ["pending", "in-progress", "blocked"].includes(r.state))
      .map((r) => ({ qitem_id: r.qitemId, blocked_on: r.blockedOn }));
    const claimedLane = lanes.some((l) => l["slice"] === s.id || l["slice"] === s.dir);
    const ownFolded = (await ladderFor(s))["folded"] as Rung;
    let nextUp: boolean | Indeterminate;
    let nextUpBasis: string;
    if (dependsOn === INDETERMINATE) {
      nextUp = INDETERMINATE;
      nextUpBasis = "depends_on absent from frontmatter (EC-1 not applied here)";
    } else if (blockedRows.length > 0) {
      nextUp = false;
      nextUpBasis = `blocked rows present (${blockedRows.map((b) => b.qitem_id).join(", ")})`;
    } else if (claimedLane) {
      nextUp = false;
      nextUpBasis = "already claimed in-progress";
    } else if (ownFolded.value === true) {
      nextUp = false;
      nextUpBasis = `own candidate already folded to ${targetRef} — nothing left to dispatch`;
    } else if (ownFolded.value === INDETERMINATE) {
      // Unknown own-completion must never read as dispatchable — INDETERMINATE
      // is the honest verdict, not true (the S24/S25 live false-green class).
      nextUp = INDETERMINATE;
      nextUpBasis = `own completion rung INDETERMINATE (${ownFolded.basis})`;
    } else {
      nextUp = true;
      nextUpBasis = "unblocked, unclaimed";
      for (const dep of dependsOn) {
        const depFacts = resolveDep(dep, slices, missionsRoot, depCache, deps.files);
        if (!depFacts) {
          nextUp = INDETERMINATE;
          nextUpBasis = `dep ${dep} unresolvable on this missions root`;
          break;
        }
        const depLadder = await ladderFor(depFacts);
        const foldedRung = depLadder["folded"] as Rung;
        if (foldedRung.value === INDETERMINATE) {
          nextUp = INDETERMINATE;
          nextUpBasis = `dep ${dep} folded-rung INDETERMINATE (${foldedRung.basis})`;
          break;
        }
        if (foldedRung.value === false) {
          nextUp = false;
          nextUpBasis = `dep ${dep} not folded`;
          break;
        }
      }
    }
    const wave = typeof s.id === "string" ? waveOfSlice(s.id) : null;
    q2.push({
      slice_id: s.id,
      dir: s.dir,
      planned_owners: arranged?.plannedOwners ?? [],
      work_rows: rows.filter(r => (sliceOfRow(r) === s.id || sliceOfRow(r) === s.dir)
        && ["pending", "in-progress", "blocked"].includes(r.state))
        .sort((a, b) => compareStoredInstants(a.updatedAt, b.updatedAt, "desc") || b.qitemId.localeCompare(a.qitemId))
        .map(r => ({ qitem_id: r.qitemId, seat: r.destinationSession, state: r.state,
          summary: r.summary ?? null, blocked_on: r.blockedOn, claimed_at: r.claimedAt })),
      depends_on: dependsOn,
      soft_after: softAfter,
      blocked_on_rows: blockedRows,
      next_up: nextUp,
      next_up_basis: nextUpBasis,
      next_up_rank: nextUp === true && wave ? wave.rank : null,
      source: {
        spec_path: s.specPath,
        wave_map_row: waveMap.rowId,
        ...(arranged ? { arrangement_path: arranged.path } : {}),
      },
    });
  }

  // ---- Q3 care dial ----
  const q3 = slices.map((s) => {
    const wave = typeof s.id === "string" ? waveOfSlice(s.id) : null;
    const arranged = typeof s.id === "string" ? arrangementSlice(s.id, s.dir) : null;
    const dial = typeof s.frontmatter["approved-spec-dial"] === "string"
      ? s.frontmatter["approved-spec-dial"]
      : INDETERMINATE;
    return {
      slice_id: s.id,
      build_wave: wave?.wave ?? INDETERMINATE,
      review_model: wave?.review_model ?? INDETERMINATE,
      planning_dial: dial,
      source: {
        wave_map_row: waveMap.rowId,
        ...(arranged ? { arrangement_path: arranged.path } : {}),
        dial: dial === INDETERMINATE ? "no approved-spec-dial frontmatter field" : `frontmatter approved-spec-dial at ${s.specPath}`,
      },
    };
  });

  // ---- Q5 park honesty ----
  // The armed wake is asked of the QueueWakes port: a store without the wake table answers none (an ordinary empty); a table that exists but cannot be
  // read throws, is named in the queue_db source cell, and the park rows are still served without a wake.
  const armedWake = (qitemId: QitemId): { ref: string } | null => wakeRead(null, () => deps.queueWakes.armedWakeOf(qitemId));
  const q5 = rows
    .filter((r) => r.state === "blocked" || (r.claimedAt && ["in-progress", "pending"].includes(r.state)))
    .map((r) => {
      const activity = deps.seatActivity?.getSeatStateBySession(r.destinationSession);
      const meaningful = meaningfulOf(r.qitemId);
      const pickup = derivePickup({
        lastMeaningfulAt: meaningful?.at.text,
        lastMeaningfulIsClaim: meaningful !== null && isClaimOf(r.qitemId, meaningful.id),
        activity: activity?.activity, needsInput: activity?.needsInput.count,
        state: r.state,
        claimedAt: r.claimedAt,
        lastHeartbeat: r.lastHeartbeat,
        postClaimMotionCount: Number(r.postClaimMotion ?? 0),
        now: now(),
      }, deps.settings);
      const wake = armedWake(r.qitemId);
      // park_kind is a CLOSED enum from the DESIGN: deliberate-with-wake |
      // stalled | indeterminate. Nothing else may leak in (the live artifact
      // once emitted 'working' here), and the enum member is lowercase.
      let parkKind: "deliberate-with-wake" | "stalled" | "indeterminate";
      if (pickup.state === "parked" && wake) {
        parkKind = "deliberate-with-wake";
      } else if (pickup.state === "stalled-after-claim") {
        parkKind = "stalled";
      } else {
        parkKind = "indeterminate";
      }
      const ageMinutes = pickup.ageMinutes ?? (r.claimedAt ? Math.floor((now().getTime() - Date.parse(r.claimedAt)) / 60_000) : null);
      return {
        qitem_id: r.qitemId,
        pickup_state: pickup.state,
        ...(pickup.evidence ? { pickup_evidence: pickup.evidence } : {}),
        park_kind: parkKind,
        park_kind_basis: wake
          ? `armed wake ${wake.ref} on queue_transition_wakes`
          : "no armed wake row (deliberate-park-without-wake vs strand is underivable here — rig parked owns wake diagnosis)",
        wake_target: wake?.ref ?? null,
        age_minutes: ageMinutes,
        source: { qitem_id: r.qitemId },
      };
    });

  // ---- Q6 parallelism health ----
  const inProgressSeats = new Set(rows.filter((r) => r.state === "in-progress").map((r) => r.destinationSession));
  // Idle capacity: the ROSTER comes from sessions (names only); idleness comes
  // from the ACTIVITY ORACLE — sessions.status is not consulted (it labeled
  // live working lanes `superseded` on the real board).
  let idleSeats: number | Indeterminate = INDETERMINATE;
  let idleBasis = "seat-activity oracle not wired on this deps set";
  const seatActivity = deps.seatActivity;
  if (seatActivity) {
    try {
      const roster = deps.sessions.listDistinctSessionNames();
      idleSeats = roster.filter((sessionName) => {
        if (inProgressSeats.has(sessionName)) return false;
        const a = seatActivity.getSeatStateBySession(sessionName);
        // Capacity = arbitrated idle-at-prompt with NOTHING demanding input —
        // a needs-input seat is waiting on someone, not available.
        return !!a && a.activity === "idle-at-prompt" && a.needsInput.count === 0;
      }).length;
      idleBasis = "arbitrated seat state idle-at-prompt with needsInput.count=0 over the sessions roster (names only), minus seats holding in-progress rows";
    } catch {
      idleSeats = INDETERMINATE;
      idleBasis = "sessions roster unreadable";
    }
  }
  const heavyRow = rows.find((r) => r.state === "in-progress" && parseTags(r.tags).includes("heavy-slot"));
  let dfMargin: Record<string, unknown> = { available_kib: INDETERMINATE, basis: "no readable path for statfs" };
  const dfPath = repoCtx ?? missionsRoot;
  if (dfPath) {
    try {
      const st = deps.files.statfs(dfPath);
      dfMargin = {
        available_kib: Math.floor((st.bavail * st.bsize) / 1024),
        path: dfPath,
        basis: "fs.statfsSync at read time",
      };
    } catch {
      dfMargin = { available_kib: INDETERMINATE, path: dfPath, basis: "statfs failed" };
    }
  }
  const readPolicy = createProofPolicyRead();
  const proofIo = proofFsFromExecutionFiles(deps.files);
  const readiness = missionsRoot && mission !== INDETERMINATE ? readMissionReadiness(path.join(missionsRoot, mission), proofIo, readPolicy) : null;
  if (readiness) {
    for (const sequenced of q2) {
      const derived = readiness.slices.find(s => s.scope === sequenced.dir);
      if (!derived?.readiness.configured) continue;
      sequenced.next_up = derived.eligible === null ? INDETERMINATE : derived.eligible && derived.readiness.state !== "ready" && sequenced.work_rows.length === 0;
      sequenced.next_up_basis = `Attributed proof readiness ${readiness.revision}; dependency eligibility ${derived.eligible === null ? "unknown" : String(derived.eligible)}`;
    }
  }
  const q6 = {
    lanes_live: lanes.length,
    lanes_possible: q2.filter((s) => s.next_up === true).length,
    idle_seats_with_capacity: { value: idleSeats, basis: idleBasis },
    heavy_slot_holder: heavyRow
      ? { value: heavyRow.qitemId, basis: "in-progress row tagged heavy-slot" }
      : { value: null, basis: "no in-progress row tagged heavy-slot — absence of the tag, not proof of an idle lane" },
    df_margin: dfMargin,
  };

  return {
    ...(opts?.project ? { project: opts.project, membership: "exact project:<id> queue tags and lifecycle identity; unscoped rows excluded" } : {}),
    view: "execution",
    readiness,
    project_readiness: missionsRoot ? readProjectReadiness(missionsRoot, proofIo, readPolicy) : null,
    // Authored guidance is carried verbatim in meaning, never parsed into edges or acceptance.
    planning_guidance: arrangement?.state === "valid" ? arrangement.guidance : [],
    mission,
    derived_at: derivedAt,
    sources: {
      queue_db: {
        asof: asof(),
        basis: "queue_items/queue_transitions/queue_transition_wakes/sessions at read time",
        ...(transitionsState.unreadable !== null ? { transitions_unreadable: transitionsState.unreadable } : {}),
        ...(wakesState.unreadable !== null ? { wakes_unreadable: wakesState.unreadable } : {}),
      },
      slice_frontmatter: { root: missionsRoot ?? INDETERMINATE, asof: asof() },
      wave_map: {
        row: waveMap.rowId,
        asof: asof(),
        ...(arrangement?.state === "valid" ? { superseded_by: `${arrangement.missionPath} + referenced slice.yaml files` } : {}),
      },
      ...(arrangement?.state === "valid"
        ? {
            arrangement: {
              manifest: arrangement.missionPath,
              asof: asof(),
              basis: "mission.yaml composition order + referenced slice.yaml execution fields",
            },
          }
        : arrangement?.state === "malformed"
          ? {
              arrangement: {
                value: INDETERMINATE,
                manifest: arrangement.missionPath,
                asof: asof(),
                basis: `mission.yaml arrangement malformed (${arrangement.warning}); fallback to legacy format:wave-map-v1 and SPEC frontmatter`,
              },
            }
          : {}),
      git: { basis: repoCtx ? `per-lane git -C; repo context ${repoCtx}` : "no reachable repo context", asof: asof() },
      build_info: { commit: buildInfo.commit ?? INDETERMINATE, asof: asof(), basis: "OpenRig daemon source build; not a selected project deployment" },
      review_artifacts: { root: rigsRoot, asof: asof() },
      disk: { asof: asof() },
      workflow_lifecycle: {
        asof: asof(),
        basis: "workflow_instances identity joined to packet bindings, failure occurrences, workflow spec, and current queue rows at read time",
      },
    },
    lifecycle_instances: lifecycleExecutions,
    q1_lanes: lanes,
    q2_sequencing: q2,
    q3_care: q3,
    q4_ladder: q4,
    q5_park: q5,
    q6_parallelism: q6,
  };
}
