// Slice Story View v0 + v1 — per-tab payload projector.
//
// Given a SliceRecord (from SliceIndexer), this assembles the full
// per-slice payload covering all six tabs: Story, Acceptance, Decisions,
// Docs, Tests/Verification, Topology. Read-only; no mutations. Composes
// already-shipped tables (queue_items, queue_transitions,
// mission_control_actions, workflow_specs, workflow_instances,
// workflow_step_trails) + slice docs on disk + dogfood-evidence.
//
// v1 enrichment (per slices/slice-story-view-v1/IMPLEMENTATION-PRD.md):
// when a workflow_instance is bound to the slice, four dimensions
// activate — spec-graph topology, spec-driven phase tagging, current-
// step + allowed exits in Acceptance, routing-type edge metadata
// (default `direct` only at v1 per audit-row-6 carve-out).
//
// v0 hardcoded legacy phase taxonomy ("discovery"/"product-lab"/
// "delivery"/"lifecycle"/"qa"/"other") is REMOVED at v1 per PRD § Write
// Set Sketch. StoryEvent.phase is now an open-ended string-or-null:
// when bound to a workflow_instance, the value is the spec-defined
// step.id; otherwise null (UI groups under "Untagged").

import type { ReviewFiles } from "../review/review-files.js";
import { compareStoredInstants } from "../time-values.js";
import * as path from "node:path";
import type { SliceRecord, SliceProofPacket } from "./slice-indexer.js";
import type { SliceIndex } from "./slice-indexes.js";
import type { WorkflowSpecCache } from "../workflow/workflow-spec-cache.js";
import { sessionRigOf } from "../session-name.js";
import { findSliceWorkflowBinding } from "../workflow/slice-workflow-binding.js";
import type { WorkflowInstances } from "../workflow/workflow-instances.js";
import type { WorkflowStepTrails } from "../workflow/workflow-step-trails.js";
import {
  isScaffoldPlaceholderText,
  GENERIC_SCAFFOLD_ACCEPTANCE,
} from "../scope/scaffold-placeholder.js";
// VM-006 (progress-review-done-coherence): the QA-verdict union reuses
// Review's OWN exported derivation pair + the ONE proof-artifact reader
// (arch A1 one-home) — never a second derivation. Cycle-free: compose is
// pure and proof-io imports only compose + node; nothing in review imports
// slices.
import {
  extractProofContractSelected,
  composeDelivered,
  parseLogicalCheckboxes,
} from "../review/compose.js";
import { readSliceReadiness, type ProofReadFs, type ScopeReadiness } from "../proof/judgments.js";

function proofFsFromSliceDetailFiles(files: SliceDetailFiles): ProofReadFs {
  return {
    exists: (p) => files.exists(p),
    readFile: (p) => {
      try { return files.readText(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    },
    readBytes: (p) => {
      try { return files.readBytes(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    },
    listDir: (p) => files.entries(p),
    isDirectory: (p) => files.isDirectory ? files.isDirectory(p) : false,
    isFile: (p) => files.isFile ? files.isFile(p) : files.exists(p),
    isSymbolicLink: (p) => files.isSymbolicLink ? files.isSymbolicLink(p) : false,
    realpath: (p) => files.realPath(p),
  };
}
import { readProofArtifacts } from "../review/proof-io.js";
import { isNodeFile, resolveNodeFile } from "../scope/node-file.js";
import {
  projectSpecGraph,
  projectPhaseDefinitions,
  projectCurrentStep,
  type SpecGraphPayload,
  type PhaseDefinition,
  type CurrentStepPayload,
} from "../workflow/slice-workflow-projection.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { MissionControlActionQuestions } from "../mission-control/audit-browse.js";
import type { QueueItems } from "../queue-items.js";
import { TRANSITIONS_UNREADABLE_REASON, type QueueTransitions } from "../queue-transition-log.js";

export interface StoryEvent {
  ts: string;
  /** Spec-defined step.id when the event traces back through a workflow
   *  step trail; null when the event is untagged (no trail mapping or
   *  the slice has no bound workflow_instance). v1 removed the v0
   *  hardcoded legacy phase enum. */
  phase: string | null;
  kind: string;
  actorSession: string | null;
  qitemId: QitemId | null;
  summary: string;
  detail: Record<string, unknown> | null;
  /** workspaces-ztzw (additive): provenance stamp from queue_transitions or mission_control_actions when stored; omitted when null/absent. */
  identityProvenance?: string | null;
}

export interface AcceptanceItem {
  text: string;
  done: boolean;
  source: { file: string; line: number };
  /** VM-006 (FR-4, additive): how `done` was derived on a slice with an
   *  authored proof contract — the author's tick vs the QA-verdict lift.
   *  Omitted entirely when the slice has no authored contract or the row is
   *  not done; no consumer is required to read it. */
  doneVia?: "checkbox" | "qa-verdict";
}

/** VM-006 (arch PIN-C): the ONE key behind the acceptance dedup, the
 *  Progress↔Review join, and the FS-1 guard. VERBATIM the historical dedup
 *  expression — trim + casefold, and deliberately NO whitespace collapse.
 *
 *  Sharing a single helper across all three is what makes join-relation ==
 *  dedup-relation a fact of the code rather than a claim. A join key that is
 *  COARSER than the dedup key (e.g. one that strips inline images, so that
 *  `X ![shot](a.png)` and a plain `X` collapse together) maps two distinct
 *  acceptance rows onto one obligation and silently lifts the wrong row —
 *  that is the B1 collision this successor exists to kill. */
function textKey(text: string): string {
  return text.trim().toLowerCase();
}

export interface AcceptancePayload {
  totalItems: number;
  doneItems: number;
  percentage: number;
  items: AcceptanceItem[];
  closureCallout: string | null;
  /** v1 dimension #3: bound workflow_instance's current step + the
   *  spec-declared allowed next steps. Null when the slice has no
   *  bound instance (UI falls back to PROGRESS.md checkbox view only). */
  currentStep: CurrentStepPayload | null;
}

export interface DecisionRow {
  actionId: string;
  ts: string;
  actor: string;
  verb: string;
  qitemId: QitemId;
  reason: string | null;
  beforeState: string | null;
  afterState: string | null;
  /** workspaces-ztzw (additive): provenance stamp from mission_control_actions.identity_provenance when stored; omitted when null/absent. */
  identityProvenance?: string | null;
}

export interface DocsTreeEntry {
  name: string;
  type: "file" | "dir";
  size: number | null;
  mtime: string | null;
  /** Relative path under the slice folder. */
  relPath: string;
}

export interface ProofPacketRendered {
  dirName: string;
  /** Headline markdown file (latest mtime). */
  primaryMarkdown: { relPath: string; content: string } | null;
  /** All other markdown files in the proof packet directory (latest-first). */
  additionalMarkdown: Array<{ relPath: string; content: string }>;
  /** Screenshot relative paths suitable for /api/slices/:name/proof-asset/<path> serving. */
  screenshots: string[];
  /** Video relative paths suitable for the <video> player. */
  videos: string[];
  /** Trace zip relative paths (download links only — not auto-rendered). */
  traces: string[];
  /** Heuristic pass/fail badge derived from primary markdown content. */
  passFailBadge: "pass" | "fail" | "partial" | "unknown";
}

export interface TopologyRigEntry {
  rigId: string;
  rigName: string;
  sessionNames: string[];
}

export interface TopologyPayload {
  affectedRigs: TopologyRigEntry[];
  /** Total unique seats touching the slice across all rigs. */
  totalSeats: number;
  /** v1 dimension #1: workflow_spec graph (nodes + edges) when the
   *  slice is bound to a workflow_instance. Null when unbound (UI falls
   *  back to the v0 per-rig session listing). */
  specGraph: SpecGraphPayload | null;
}

export interface WorkflowBindingPayload {
  instanceId: string;
  workflowName: string;
  workflowVersion: string;
  status: string;
  currentStepId: string | null;
  currentFrontier: string[];
  hopCount: number;
  createdAt: string;
  completedAt: string | null;
  /** Other workflow_instances also touching this slice's qitem set;
   *  v1 picks the most recent as the primary binding (per PRD), and
   *  exposes the rest here so the UI can render a "+N more" indicator. */
  additionalInstanceIds: string[];
  /** OF-146: present only when the instance's saved frontier is not readable (then `currentFrontier` is `[]` because of it). */
  unreadable?: string[];
}

/** workspaces-pocg.9.16: a read behind the page that FAILED (not one that found nothing). The part it would have filled is served as
 *  its empty shape, and this entry says why that shape is not an answer. `story_phase_tags`: the workflow step trail could not be read,
 *  so the story's events carry no phase. `workflow_spec`: the bound workflow's spec could not be read from the cache, so the spec-driven
 *  fields (phase definitions, current step, spec graph) are null. `decisions`: the action log could not be read, so the rows are empty.
 *  workspaces-bjuy: `story_transitions`: the queue_transitions read failed, so the story has no state-change events. `story_action_log`: the
 *  action-log read failed, so the story has no operator-verb events.
 *  An ABSENT table behind any of these is not a failure (an ordinary empty); only a read that failed on a table that exists is named. */
export interface UnavailablePart {
  part: "story_phase_tags" | "workflow_spec" | "decisions" | "story_transitions" | "story_action_log";
  message: string;
}

const UNAVAILABLE_REASON: Record<UnavailablePart["part"], string> = {
  story_phase_tags: "the workflow step trail could not be read",
  workflow_spec: "the workflow spec could not be read",
  decisions: "the action log could not be read",
  story_transitions: TRANSITIONS_UNREADABLE_REASON,
  story_action_log: "the action log could not be read",
};

export interface SliceDetailPayload {
  readiness: ScopeReadiness;
  name: string;
  missionId: string | null;
  proofAmbiguity?: import("./slice-indexer.js").SliceProofAmbiguity;
  slicePath: string;
  displayName: string;
  railItem: string | null;
  status: string;
  rawStatus: string | null;
  qitemIds: string[];
  commitRefs: string[];
  lastActivityAt: string | null;
  /** v1: bound workflow_instance metadata (most-recent if multiple),
   *  null when no workflow_instance touches this slice's qitems. */
  workflowBinding: WorkflowBindingPayload | null;
  story: {
    events: StoryEvent[];
    /** v1 dimension #2: spec-declared phase definitions when bound;
     *  null when unbound (UI falls back to ungrouped chronological). */
    phaseDefinitions: PhaseDefinition[] | null;
  };
  acceptance: AcceptancePayload;
  decisions: { rows: DecisionRow[] };
  docs: { tree: DocsTreeEntry[] };
  tests: { proofPackets: ProofPacketRendered[]; aggregate: { passCount: number; failCount: number } };
  topology: TopologyPayload;
  /** The reads that failed while building this payload; `[]` when every read answered. An absent table or an unbound slice is not a failure. */
  unavailable: UnavailablePart[];
}

export interface SliceDetailDirEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
}

export interface SliceDetailFiles extends ReviewFiles {
  readDirEntries(dirPath: string): SliceDetailDirEntry[];
  statFile(filePath: string): { isFile: boolean; size: number; mtimeIso: string };
}

export interface SliceDetailRigs {
  listRigNameIds(): Map<string, string>;
}

export interface SliceDetailProjectorOpts {
  reviewFiles: SliceDetailFiles;
  rigs: SliceDetailRigs;
  indexer: SliceIndex;
  /** The mission-control action log, asked questions (workspaces-pocg.19): the timeline's operator verbs and the decisions tab read it through this port. */
  actionQuestions: MissionControlActionQuestions;
  /** The queue's transition history, asked through its port (workspaces-b5qy): the story's transition events. A store without the log answers empty; a log that cannot be read throws and is named in `unavailable`. */
  transitions: QueueTransitions;
  /** Queue-owned source and destination session pairs. */
  items: Pick<QueueItems, "sessionPairsOf" | "storySnapshotsOf">;
  /** v1: optional WorkflowSpecCache used to resolve the bound
   *  workflow_instance's spec for spec-graph + phase + current-step
   *  projection. When omitted, the projector silently degrades to v0
   *  behavior (everything renders as before; v1 fields are null). */
  workflowSpecCache?: WorkflowSpecCache | undefined;
  /** workspaces-pocg.9 U9a: the workflow instance store, asked which instance binds the slice (required: wired in startup.ts). */
  workflowInstances: WorkflowInstances;
  /** workspaces-pocg.9 U9c-1: the workflow step trail store, asked which step closed each packet (required: wired in startup.ts). */
  workflowStepTrails: WorkflowStepTrails;
}

export class SliceDetailProjector {
  private readonly reviewFiles: SliceDetailFiles;
  private readonly rigs: SliceDetailRigs;
  private readonly indexer: SliceIndex;
  private readonly actionQuestions: MissionControlActionQuestions;
  private readonly transitions: QueueTransitions;
  private readonly items: Pick<QueueItems, "sessionPairsOf" | "storySnapshotsOf">;
  private readonly workflowSpecCache: WorkflowSpecCache | undefined;
  private readonly workflowInstances: WorkflowInstances;
  private readonly workflowStepTrails: WorkflowStepTrails;

  constructor(opts: SliceDetailProjectorOpts) {
    this.reviewFiles = opts.reviewFiles;
    this.rigs = opts.rigs;
    this.items = opts.items;
    this.workflowInstances = opts.workflowInstances;
    this.workflowStepTrails = opts.workflowStepTrails;
    this.indexer = opts.indexer;
    this.actionQuestions = opts.actionQuestions;
    this.transitions = opts.transitions;
    this.workflowSpecCache = opts.workflowSpecCache;
  }

  withIndexer(indexer: SliceIndex): SliceDetailProjector {
    return new SliceDetailProjector({ reviewFiles: this.reviewFiles, rigs: this.rigs, indexer, actionQuestions: this.actionQuestions, transitions: this.transitions, items: this.items, workflowSpecCache: this.workflowSpecCache, workflowInstances: this.workflowInstances, workflowStepTrails: this.workflowStepTrails });
  }

  project(slice: SliceRecord): SliceDetailPayload {
    // v1: resolve workflow_instance binding once; the bound spec drives
    // four downstream dimensions (story phase tags, spec graph, current
    // step, phase definitions). When unbound or when the spec is no
    // longer cached (operator deleted the spec file, etc.), all v1
    // fields return null and v0 fallbacks apply.
    const bindingResult = findSliceWorkflowBinding(this.workflowInstances, slice.qitemIds);
    const binding = bindingResult.primary;
    // workspaces-pocg.9.16: a read that FAILED is named in `unavailable` and its part served empty; a read that found nothing (unbound slice,
    // spec not cached, trail table absent) stays an ordinary empty. pocg9-rules: a fallback never pretends.
    const unavailable: UnavailablePart[] = [];
    // One rule for every read here: a store that never had the table answers empty from its adapter (an ordinary empty); a read that FAILED on a
    // table that exists (a broken schema, a locked database) throws and is named here.
    const attempt = <T>(part: UnavailablePart["part"], empty: T, read: () => T): T => {
      try { return read(); } catch { unavailable.push({ part, message: UNAVAILABLE_REASON[part] }); return empty; }
    };
    const spec = binding && this.workflowSpecCache
      ? attempt("workflow_spec", null, () => this.getSpec(binding.workflowName, binding.workflowVersion))
      : null;
    const trailQitemToStep = binding
      ? attempt("story_phase_tags", new Map<string, string>(), () => this.buildTrailQitemToStepMap(binding.instanceId))
      : new Map<string, string>();
    const decisionRows = attempt("decisions", [] as DecisionRow[], () => this.buildDecisions(slice));

    const readiness = readSliceReadiness(slice.slicePath, proofFsFromSliceDetailFiles(this.reviewFiles));
    return {
      readiness,
      name: slice.name,
      missionId: slice.missionId,
      ...(slice.proofAmbiguity ? { proofAmbiguity: slice.proofAmbiguity } : {}),
      slicePath: slice.slicePath,
      displayName: slice.displayName,
      railItem: slice.railItem,
      status: slice.status,
      rawStatus: slice.rawStatus,
      qitemIds: slice.qitemIds,
      commitRefs: slice.commitRefs,
      lastActivityAt: slice.lastActivityAt,
      workflowBinding: binding ? {
        instanceId: binding.instanceId,
        workflowName: binding.workflowName,
        workflowVersion: binding.workflowVersion,
        status: binding.status,
        currentStepId: binding.currentStepId,
        currentFrontier: binding.currentFrontier,
        hopCount: binding.hopCount,
        createdAt: binding.createdAt,
        completedAt: binding.completedAt,
        additionalInstanceIds: bindingResult.additionalInstanceIds,
        ...(binding.unreadable ? { unreadable: binding.unreadable } : {}),
      } : null,
      story: {
        events: this.buildStory(slice, trailQitemToStep, unavailable),
        phaseDefinitions: spec ? projectPhaseDefinitions(spec) : null,
      },
      acceptance: {
        ...this.buildAcceptance(slice, readiness),
        currentStep: spec && binding
          ? projectCurrentStep(spec, binding.currentStepId, binding.hopCount, binding.status)
          : null,
      },
      decisions: { rows: decisionRows },
      docs: { tree: this.buildDocsTree(slice) },
      tests: this.buildTests(slice.proofPacket),
      topology: {
        ...this.buildTopology(slice),
        specGraph: spec && binding ? projectSpecGraph(spec, binding.currentStepId) : null,
      },
      unavailable,
    };
  }

  // --- v1 helpers ---

  /** The cached spec, or null when none is cached under that name and version. A cache that cannot be read throws (the caller names it). */
  private getSpec(name: string, version: string) {
    if (!this.workflowSpecCache) return null;
    const row = this.workflowSpecCache.getByNameVersionIfStored(name, version);
    return row?.spec ?? null;
  }

  /**
   * Builds a qitem_id → step_id map by reading the bound instance's
   * workflow_step_trails. Each trail row's prior_qitem_id maps to the
   * step that closed (`step_id`), and next_qitem_id maps to the
   * subsequent step's first packet. Used by buildStory to tag each
   * StoryEvent with the spec-defined phase the qitem traces back to.
   */
  private buildTrailQitemToStepMap(instanceId: string): Map<string, string> {
    const map = new Map<string, string>();
    // The prior_qitem_id of each closure is the packet that closed AT step_id: events for that qitem belong to step_id's phase.
    for (const t of this.workflowStepTrails.listPriorPacketSteps(instanceId)) map.set(t.priorQitemId, t.stepId);
    return map;
  }

  // --- Story tab ---

  private buildStory(slice: SliceRecord, trailQitemToStep: Map<string, string>, unavailable: UnavailablePart[]): StoryEvent[] {
    const events: StoryEvent[] = [];
    // v1: phase tag = spec step.id from trail mapping (when bound),
    // null otherwise. v0's hardcoded legacy phase taxonomy is gone.
    const phaseFor = (qitemId: QitemId | null): string | null =>
      qitemId ? trailQitemToStep.get(qitemId) ?? null : null;

    if (slice.qitemIds.length > 0) {
      // Queue creation snapshots keep the original timestamp text and legacy summary fallback.
      try {
        for (const r of this.items.storySnapshotsOf(slice.qitemIds.map(mintQitemId))) {
          events.push({
            ts: r.createdAt.text,
            phase: phaseFor(r.qitemId),
            kind: "queue.created",
            actorSession: r.sourceSession,
            qitemId: r.qitemId,
            summary: r.summary ?? `${r.sourceSession} → ${r.destinationSession}: ${truncate(r.body, 100)}`,
            detail: { tier: r.tier, state: r.state },
          });
        }
      } catch {
        // Preserve the existing empty story-snapshot behavior on a failed read.
      }

      // The queue's transition history (per-state-change log), asked through the QueueTransitions port: a store without the log answers empty (an
      // ordinary empty); a log that exists but cannot be read throws and is named (workspaces-bjuy, workspaces-b5qy).
      try {
        for (const t of this.transitions.listForStory(slice.qitemIds.map(mintQitemId))) {
          const note = t.transitionNote ?? t.closureReason;
          events.push({
            ts: t.ts,
            phase: phaseFor(t.qitemId),
            kind: `transition.${t.state}`,
            actorSession: t.actorSession,
            qitemId: t.qitemId,
            summary: `→ ${t.state}${note ? ` (${truncate(note, 60)})` : ""}`,
            detail: null,
            ...(t.identityProvenance != null ? { identityProvenance: t.identityProvenance } : {}),
          });
        }
      } catch {
        unavailable.push({ part: "story_transitions", message: TRANSITIONS_UNREADABLE_REASON });
      }

      // The operator verbs from the action log (PL-005 Phase A), asked of the audit port.
      try {
        for (const a of this.actionQuestions.actionsOnQitemsOldestFirst(slice.qitemIds)) {
          const note = a.annotation ?? a.reason;
          events.push({
            ts: a.actedAt.text,
            phase: phaseFor(a.qitemId),
            kind: `mission_control.${a.actionVerb}`,
            actorSession: a.actorSession,
            qitemId: a.qitemId,
            summary: `${a.actorSession} ${a.actionVerb}${note ? `: ${truncate(note, 60)}` : ""}`,
            detail: { before: a.beforeStateJson, after: a.afterStateJson },
            ...(a.identityProvenance != null ? { identityProvenance: a.identityProvenance } : {}),
          });
        }
      } catch {
        // workspaces-bjuy: the same read as the decisions tab, so the same answer: a log that cannot be read is named, never skipped (a store without the log answers empty, in the adapter).
        unavailable.push({ part: "story_action_log", message: UNAVAILABLE_REASON.story_action_log });
      }
    }

    // Slice doc edits (mtimes inside the slice folder). v1: no phase tag
    // — these aren't qitem-bound so they don't trace to a spec step.
    // UI will group them under "Untagged" or render them without a tag.
    try {
      const sliceDir = slice.slicePath;
      const docEntries = this.reviewFiles.readDirEntries(sliceDir);
      for (const entry of docEntries) {
        if (!entry.isFile || !entry.name.endsWith(".md")) continue;
        const st = this.reviewFiles.statFile(path.join(sliceDir, entry.name));
        events.push({
          ts: st.mtimeIso,
          phase: null,
          kind: "doc.edited",
          actorSession: null,
          qitemId: null,
          summary: `Doc edited: ${entry.name}`,
          detail: null,
        });
      }
    } catch {
      // slice folder unreadable — skip
    }

    // Proof packet emission — single event per packet using directory mtime.
    // v1: also untagged (not qitem-bound).
    if (slice.proofPacket) {
      events.push({
        ts: slice.proofPacket.mtime,
        phase: null,
        kind: "proof_packet.emitted",
        actorSession: null,
        qitemId: null,
        summary: `Proof packet emitted: ${slice.proofPacket.dirName}`,
        detail: {
          markdownCount: slice.proofPacket.markdownFiles.length,
          screenshotCount: slice.proofPacket.screenshots.length,
          videoCount: slice.proofPacket.videos.length,
        },
      });
    }

    events.sort((a, b) => compareStoredInstants(a.ts, b.ts, "asc"));
    return events;
  }

  // --- Acceptance tab ---

  private buildAcceptance(slice: SliceRecord, readiness: ScopeReadiness): Omit<AcceptancePayload, "currentStep"> {
    const items: AcceptanceItem[] = [];
    // Parse README + IMPLEMENTATION-PRD + PROGRESS.md for [ ]/[x] checkbox lines.
    // Source citation = file + 1-based line number so the operator can jump.
    const sliceDir = slice.slicePath;
    // Scan the SELECTED node file once. Scanning both SPEC.md and README.md on a both-present node
    // parses the shadowed file too, so every checkbox it shares with the live one becomes a second
    // acceptance row — a duplicated or stale contract presented as the slice's own.
    const selectedNode = resolveNodeFile({ exists: (p) => this.reviewFiles.exists(p) }, sliceDir);
    const candidateFiles = [
      ...(selectedNode ? [path.basename(selectedNode)] : []),
      "IMPLEMENTATION-PRD.md",
      "PROGRESS.md",
      "IMPLEMENTATION.md",
    ];
    // VM-006: the PRD bytes are captured during this existing scan — zero new
    // IO for the proof-contract extraction below. PM dogfood #1: the README
    // bytes are captured the same way (this scan already reads them) so the
    // contract extraction can apply the per-section selection.
    let prdContent: string | null = null;
    let readmeContent: string | null = null;
    let specContent: string | null = null;
    let readmeFileContent: string | null = null;
    for (const fname of candidateFiles) {
      const full = path.join(sliceDir, fname);
      if (!this.reviewFiles.exists(full)) continue;
      const content = this.reviewFiles.readText(full);
      if (fname === "IMPLEMENTATION-PRD.md") prdContent = content;
      // SPEC.md and the legacy README.md are the same role — whichever is present carries the
      // node body the contract extraction below reads.
      if (isNodeFile(fname) && readmeContent === null) readmeContent = content;
      // KI-5.3-2 second face: SPEC and README captured DISTINCTLY so the
      // one-homed source selection labels honestly (spec vs readme) while the
      // node-file precedence (SPEC first) is preserved by the selection order.
      if (fname === "SPEC.md") specContent = content;
      if (fname === "README.md") readmeFileContent = content;
      // qitem-render-driver B — the SHARED logical-checkbox relation (the
      // same parser Review's proof contract consumes). rawText carries any
      // joined continuation and IS the VM-006 join key, so acceptance rows
      // and promised items key off identical bytes by construction; a second
      // parser here would silently desynchronize the QA-verdict lift.
      for (const logical of parseLogicalCheckboxes(content)) {
        // release-0.4.7 intent-stage (edit 1): scaffold-template placeholder
        // rows are not acceptance items (shared grammar:
        // ../scope/scaffold-placeholder.ts).
        if (isScaffoldPlaceholderText(logical.rawText)) continue;
        items.push({
          // rawText UNCHANGED — image-bearing rows keep their authored bytes,
          // preserving the join relation.
          text: logical.rawText,
          done: logical.checked,
          source: { file: fname, line: logical.sourceLine },
        });
      }
    }
    // release-0.4.7 intent-stage (edit 2): dedup by normalized text
    // (casefold + trim). First occurrence wins for BOTH the source jump-link
    // and the done-state — deterministic via the candidateFiles scan order
    // (README > IMPLEMENTATION-PRD > PROGRESS > IMPLEMENTATION).
    const seenText = new Set<string>();
    const deduped: AcceptanceItem[] = [];
    for (const item of items) {
      const key = textKey(item.text);
      if (seenText.has(key)) continue;
      seenText.add(key);
      deduped.push(item);
    }
    // release-0.4.7 intent-stage (edit 3): skip the generic scaffold triple
    // ONLY-WHILE-PRISTINE — all three slice-progress.md literals present,
    // all unchecked, and they are the ONLY checkbox rows sourced from
    // PROGRESS.md. ANY check, ANY text edit, or ANY added PROGRESS row makes
    // them real (arch AR-6: strictest-pristine — over-count noise beats
    // silent under-count of deliberately-kept items; deliberate-keep stays
    // expressible by checking or editing any of the three).
    const progressRows = deduped.filter((i) => i.source.file === "PROGRESS.md");
    const pristineTriple =
      progressRows.length === GENERIC_SCAFFOLD_ACCEPTANCE.length &&
      progressRows.every((i) => !i.done) &&
      GENERIC_SCAFFOLD_ACCEPTANCE.every((lit) => progressRows.some((i) => i.text === lit));
    let finalItems = pristineTriple
      ? deduped.filter((i) => i.source.file !== "PROGRESS.md")
      : deduped;
    // VM-006 (progress-review-done-coherence): union the done-state for
    // proof-contract rows — done = checkboxTicked OR qaVerified. Review
    // derives `verified` from the QA passing verdict while the tick-state
    // here never moves (`rig proof add` does not tick the authored box), so
    // the two tabs disagreed about the same obligations.
    //
    // The join is a MULTIPLICITY-GATED 1:1 association on `textKey`, taken
    // over the RAW authored text on BOTH sides (`promised.rawText` vs
    // `item.text`). Raw-on-both is precisely what keeps the join relation
    // identical to the dedup relation above. Joining the STRIPPED promised
    // text against the raw row text would need a coarser comparator, and a
    // coarser relation collapses two distinct rows onto one obligation — the
    // B1 collision that false-lifted a non-contract row (guard BLOCKING on
    // predecessor 0ec6411c).
    //
    // The 1:1 gate — a key reaching >1 obligation OR >1 row lifts NOTHING —
    // makes pm's FR-2 invariants structural rather than argued: (1) lift only
    // via a 1:1 association to a single verified obligation, and (2) the
    // Progress verified-lift count can never exceed Review's verified count.
    // Under raw keys the guard's two collisions become distinctions, so the
    // gate is armed-but-vacuous on real slices; its live purpose is the
    // degenerate case of two byte-identical authored contract lines, where
    // fail-closed (stay ACTIVE) beats a coin-flip lift (arch AR-6).
    //
    // NEVER sets done=false — the author's record is never reversed (FR-3).
    // PM dogfood #1 — the SAME per-section selection Review compose uses
    // (one selection rule, one grammar home): an authored README contract
    // wins over a pristine scaffold-only PRD contract, so the VM-006 lift
    // joins against the contract the author actually wrote.
    const promised = extractProofContractSelected(prdContent, readmeFileContent, specContent).items;
    if (promised.length > 0) {
      const promisedByKey = new Map<string, number[]>();
      promised.forEach((p, i) => {
        const k = textKey(p.rawText);
        const at = promisedByKey.get(k);
        if (at) at.push(i);
        else promisedByKey.set(k, [i]);
      });
      const rowsByKey = new Map<string, AcceptanceItem[]>();
      for (const item of finalItems) {
        const k = textKey(item.text);
        const at = rowsByKey.get(k);
        if (at) at.push(item);
        else rowsByKey.set(k, [item]);
      }
      // FS-1 guard (arch-endorsed): buildAcceptance runs per slice across a
      // whole mission on the Progress tab, so the proof-dir read fires ONLY
      // when an authored contract still has an unticked row — the union can
      // only lift, so all-ticked and contract-free slices do ZERO extra IO.
      // Keyed by the SAME textKey as the join: a guard on a different relation
      // could skip the read for a row the join would then have lifted.
      const hasUntickedContractRow = finalItems.some(
        (i) => !i.done && promisedByKey.has(textKey(i.text)),
      );
      if (hasUntickedContractRow) {
        // The ONE reader Review uses (arch A1 one-home) + Review's OWN join:
        // composeDelivered binds `verified` to the promised INDEX, and we read
        // items[i].verified back — the verdict is never re-derived here.
        const delivered = composeDelivered(promised, readProofArtifacts(this.reviewFiles, sliceDir));
        for (const item of finalItems) {
          if (item.done) continue;
          const k = textKey(item.text);
          const at = promisedByKey.get(k);
          if (!at || at.length !== 1) continue;
          if (rowsByKey.get(k)?.length !== 1) continue;
          if (delivered.items[at[0]!]!.verified !== "verified") continue;
          item.done = true;
          item.doneVia = "qa-verdict";
        }
      }
      for (const item of finalItems) {
        if (item.done && item.doneVia === undefined) item.doneVia = "checkbox";
      }
    }
    if (readiness.configured) {
      // Current acceptance is the selected contract. Other checkbox rows remain historical sources.
      finalItems = readiness.items.map(item => ({ text: item.text, done: !readiness.issues.length && item.state === "accepted", source: item.source }));
    }
    const total = finalItems.length;
    const done = finalItems.filter((i) => i.done).length;
    const pct = total === 0 ? 0 : Math.round((done / total) * 100);
    const closureCallout = readiness.configured ? `Current proof readiness: ${readiness.state} · ${readiness.revision.slice(0, 12)}` : slice.status === "done"
      ? `Goal Met (status: ${slice.rawStatus ?? "done"})`
      : null;
    return {
      totalItems: total,
      doneItems: done,
      percentage: pct,
      items: finalItems,
      closureCallout,
    };
  }

  // --- Decisions tab ---

  private buildDecisions(slice: SliceRecord): DecisionRow[] {
    if (slice.qitemIds.length === 0) return [];
    // A failing action-log read throws; project() names it in `unavailable` (workspaces-pocg.9.16).
    return this.actionQuestions.actionsOnQitemsNewestFirst(slice.qitemIds).map((r) => ({
      actionId: r.actionId,
      ts: r.actedAt.text,
      actor: r.actorSession,
      verb: r.actionVerb,
      qitemId: r.qitemId,
      reason: r.annotation ?? r.reason,
      beforeState: r.beforeStateJson,
      afterState: r.afterStateJson,
      ...(r.identityProvenance != null ? { identityProvenance: r.identityProvenance } : {}),
    }));
  }

  // --- Docs tab ---

  private buildDocsTree(slice: SliceRecord): DocsTreeEntry[] {
    const sliceDir = slice.slicePath;
    const out: DocsTreeEntry[] = [];
    const walk = (dir: string, relPrefix: string): void => {
      let entries: SliceDetailDirEntry[];
      try {
        entries = this.reviewFiles.readDirEntries(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory) {
          out.push({ name: entry.name, type: "dir", size: null, mtime: null, relPath: rel });
          walk(full, rel);
          continue;
        }
        if (!entry.isFile) continue;
        try {
          const st = this.reviewFiles.statFile(full);
          out.push({
            name: entry.name,
            type: "file",
            size: st.size,
            mtime: st.mtimeIso,
            relPath: rel,
          });
        } catch {
          // skip
        }
      }
    };
    walk(sliceDir, "");
    out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return out;
  }

  /** Read a single doc file from the slice folder for the Docs tab. Returns null if missing or outside the slice folder. */
  readDoc(sliceName: string, relPath: string, missionId?: string): string | null {
    const slice = this.indexer.get(sliceName, missionId);
    if (!slice) return null;
    const sliceDir = slice.slicePath;
    const resolved = path.resolve(sliceDir, relPath);
    if (!resolved.startsWith(`${path.resolve(sliceDir)}${path.sep}`) && resolved !== path.resolve(sliceDir)) {
      // Path-traversal guard.
      return null;
    }
    try {
      return this.reviewFiles.readText(resolved);
    } catch {
      return null;
    }
  }

  // --- Tests / Verification tab ---

  private buildTests(proofPacket: SliceProofPacket | null): SliceDetailPayload["tests"] {
    if (!proofPacket) {
      return { proofPackets: [], aggregate: { passCount: 0, failCount: 0 } };
    }
    const additionalMarkdown: ProofPacketRendered["additionalMarkdown"] = [];
    let primaryMarkdown: ProofPacketRendered["primaryMarkdown"] = null;
    for (let i = 0; i < proofPacket.markdownFiles.length; i++) {
      const rel = proofPacket.markdownFiles[i]!;
      const content = this.readProofAsset(proofPacket, rel) ?? "";
      if (i === 0) {
        primaryMarkdown = { relPath: rel, content };
      } else {
        additionalMarkdown.push({ relPath: rel, content });
      }
    }
    const passFailBadge = inferPassFailBadge(primaryMarkdown?.content ?? "");
    const rendered: ProofPacketRendered = {
      dirName: proofPacket.dirName,
      primaryMarkdown,
      additionalMarkdown,
      screenshots: proofPacket.screenshots,
      videos: proofPacket.videos,
      traces: proofPacket.traces,
      passFailBadge,
    };
    return {
      proofPackets: [rendered],
      aggregate: {
        passCount: passFailBadge === "pass" ? 1 : 0,
        failCount: passFailBadge === "fail" ? 1 : 0,
      },
    };
  }

  /**
   * Read a proof-packet asset (markdown content or check existence of binary
   * files like screenshots/videos). Path-traversal guarded by absPath prefix
   * check.
   */
  readProofAsset(proofPacket: SliceProofPacket, relPath: string): string | null {
    const resolved = path.resolve(proofPacket.absPath, relPath);
    if (!resolved.startsWith(`${path.resolve(proofPacket.absPath)}${path.sep}`)) {
      return null;
    }
    try {
      return this.reviewFiles.readText(resolved);
    } catch {
      return null;
    }
  }

  /** Returns the absolute on-disk path of a proof asset for binary serving. Path-traversal guarded. */
  resolveProofAssetPath(proofPacket: SliceProofPacket, relPath: string): string | null {
    const resolved = path.resolve(proofPacket.absPath, relPath);
    if (!resolved.startsWith(`${path.resolve(proofPacket.absPath)}${path.sep}`)) {
      return null;
    }
    try {
      const st = this.reviewFiles.statFile(resolved);
      if (!st.isFile) return null;
      return resolved;
    } catch {
      return null;
    }
  }

  // --- Topology tab ---

  private buildTopology(slice: SliceRecord): Omit<TopologyPayload, "specGraph"> {
    if (slice.qitemIds.length === 0) {
      return { affectedRigs: [], totalSeats: 0 };
    }
    try {
      const rows = this.items.sessionPairsOf(slice.qitemIds.map(mintQitemId));

      const sessionsByRig = new Map<string, Set<string>>();
      for (const r of rows) {
        for (const s of [r.sourceSession, r.destinationSession]) {
          if (!s) continue;
          const rig = sessionRigKey(s);
          const set = sessionsByRig.get(rig) ?? new Set<string>();
          set.add(s);
          sessionsByRig.set(rig, set);
        }
      }

      // Resolve rig display names from the rigs table when possible. If the
      // rig isn't registered locally (e.g., session names from another host),
      // we keep the parsed key as a placeholder rigId.
      const rigNames = this.rigs.listRigNameIds();

      const affectedRigs: TopologyRigEntry[] = [];
      for (const [rigKey, sessionSet] of sessionsByRig) {
        affectedRigs.push({
          rigId: rigNames.get(rigKey) ?? rigKey,
          rigName: rigKey,
          sessionNames: Array.from(sessionSet).sort(),
        });
      }
      affectedRigs.sort((a, b) => a.rigName.localeCompare(b.rigName));

      const totalSeats = Array.from(sessionsByRig.values()).reduce((sum, set) => sum + set.size, 0);
      return { affectedRigs, totalSeats };
    } catch {
      return { affectedRigs: [], totalSeats: 0 };
    }
  }

  // v1: classifyPhase() heuristic removed — phase tagging is now
  // spec-driven (via workflow_step_trails join in buildTrailQitemToStepMap)
  // or null (untagged) when no workflow_instance is bound. The v0
  // hardcoded legacy phase taxonomy ("discovery"/"product-lab"/"delivery"/
  // "lifecycle"/"qa"/"other" inferred from session-name substrings) is
  // gone. Per slices/slice-story-view-v1/IMPLEMENTATION-PRD.md § Write
  // Set Sketch — explicit deletion noted in commit message.
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n)}…`;
}

function sessionRigKey(session: string): string {
  // Sessions are usually "<member>@<rig>" — the rig portion is the key.
  // Non-canonical names (no @, legacy, malformed) are their own rig key.
  // OPR.0.4.6.MH1 FR-8: the shared parse contract (greedy first-@ rig).
  return sessionRigOf(session) ?? session;
}

function inferPassFailBadge(content: string): "pass" | "fail" | "partial" | "unknown" {
  if (!content) return "unknown";
  const lower = content.toLowerCase();
  if (/\b(accept|accepted|passed|all green|all pass|fully green|green after fix|complete|✅|🟢)/.test(lower)) return "pass";
  if (/\b(blocker|blocked|fail|red|🔴|❌)/.test(lower)) return "fail";
  if (/\b(partial|partially|in progress|standing by)/.test(lower)) return "partial";
  return "unknown";
}
