import type { Clock } from "./time-values.js";
import type { CaptureObserver, ObservedBinding } from "./capture-observer.js";
import type { SeatOpenCallsSource } from "./codex-open-calls.js";
import { decodeTime } from "ulid";
import { resolveActiveOccupantRow } from "./active-occupant.js";
import { lastRestartBySeat, type SeatLastRestart } from "./seat-restart-outcome.js";
import type { NodeLifecycleState, NodeOriented, NodeRecoveryGuidance, NodeRestoreOutcome } from "./lifecycle-state-types.js";
import type { BindingAttachmentType, Binding, SeatActivity } from "./types.js";
import type { NodeInventoryEntry, SeatLook } from "./node-inventory-types.js";
import type { WorkspaceSpec } from "./workspace/ports.js";
import type { AgentActivity } from "./agent-activity.js";
import { activityTimeOf, instantOf } from "./time-values.js";
import { hasSnapshotOccupantPayload, type Snapshot, type UsableOccupantSnapshot } from "./snapshot-repository.js";
import type { SeatIdentity } from "./seat/ports.js";
import type { AssignedWorkCounts, SeatInventoryFact, SeatRestoreEvent, SeatInventoryFacts, SeatStartupContext, GenerationIdentity } from "./seat/ports.js";
export type { AssignedWorkCounts, SeatInventoryFact } from "./seat/ports.js";
import { identityVerdictConfirmsSessionMissing, type SeatIdentityVerdict, type SeatIdentityVerdictKind } from "./seat/ports.js";
import { arbitratedNeedsInputSignal, deriveSeatStatus } from "./seat-status.js";
import type { RuntimeAdapter } from "./runtime-adapter.js";
import type { ContextUsageStore } from "./context-usage-store.js";
import type { TranscriptStore } from "./transcript-store.js";
import type { AgentActivityStore } from "./agent-activity-store.js";
import { deriveSeatPosture, refineSeatPosture, type SeatTerminalStatusReader } from "./seat-posture.js";
import type { SeatActivityService } from "./seat-activity-service.js";
import { deriveDisplayActivity, type ArbitratedSeatState } from "./activity-taxonomy.js";
import { backgroundJobsLiftingIdle, operatorFacingActivity } from "./background-job-lift.js";
import type { HostEnvironment } from "./host-environment.js";
import type { SessionTransportTerminal } from "./session-transport.js";
import { probeSessionActivity, mapPaneState } from "./session-transport.js";
import type { RuntimePaneComposerParsers } from "./runtime-adapter.js";
import type { StructuralObservation } from "./seat-structural-activity-service.js";
import { readSavedPackageRefs, readSavedSessionSource } from "./rig-repository.js";
import { resolveNodeWorkspace } from "./workspace/ports.js";
import { deriveCanonicalSessionName, type SessionName } from "./session-name.js";
import { buildNativeResumeCommand, buildClaudeResumePickerCommand, buildCodexResumeCore } from "./native-resume-probe.js";
import type { SeatAttachCommand } from "./seat-attach-command.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import { nodeId as mintNodeId, type NodeId } from "./node-id.js";
import { isRetiredRuntime, isVendor, type NativeRuntime, nativeRuntimeOf } from "./runtime.js";
import { evaluateCodeModeDrift } from "./code-mode-drift.js";
import type { HostEnvVars } from "./host-environment.js";

// -- Helpers --

function computeResumeCommand(runtime: string | null, resumeToken: string | null, codexConfigProfile?: string | null, codeMode?: boolean, claudeConfigDir?: string | null, env: HostEnvVars = {}): string | null {
  return buildNativeResumeCommand(runtime, resumeToken, null, codexConfigProfile, codeMode, claudeConfigDir, env);
}

function computeRecoveryGuidance(input: {
  runtime: string | null;
  resumeToken: string | null;
  cwd: string | null;
  sessionName: SessionName | null;
  codexConfigProfile?: string | null | undefined;
  /** workspaces-o9o.123: the latest conversation runs in Code Mode, so every claude line it shows sets the variable. */
  codeMode?: boolean;
  /** workspaces-8ul: the latest conversation's Claude config home, which every claude line it shows exports. */
  claudeConfigDir?: string | null;
  /** workspaces-ilu0.1: caller-supplied environment (never defaults to process.env). */
  env?: HostEnvVars;
}): NodeRecoveryGuidance | null {
  const { runtime, resumeToken, cwd, sessionName, codexConfigProfile, codeMode, claudeConfigDir } = input;
  const env = input.env ?? {};

  if (runtime === "claude-code") {
    const commands: string[] = [];
    const notes: string[] = [];

    if (resumeToken) {
      const cmd = buildNativeResumeCommand(runtime, resumeToken, sessionName, null, codeMode, claudeConfigDir, env);
      if (cmd) commands.push(cmd);
    }
    if (cwd) {
      commands.push(`cd ${cwd}`);
    }
    commands.push(buildClaudeResumePickerCommand(codeMode, claudeConfigDir));

    if (sessionName) {
      notes.push(`Look for session name: ${sessionName}`);
    }
    notes.push("Choose the full conversation option, not summary.");

    return {
      summary: resumeToken
        ? "Try native Claude resume first, then fall back to the workspace-local picker if needed."
        : "No stored Claude resume token. Use the workspace-local Claude picker fallback.",
      commands,
      notes,
    };
  }

  if (runtime === "codex") {
    const commands: string[] = [];
    const notes: string[] = [];

    if (resumeToken) {
      commands.push(buildCodexResumeCore(resumeToken, codexConfigProfile, undefined, undefined, undefined, undefined, undefined, undefined, undefined, env));
    }
    if (cwd) {
      commands.push(`cd ${cwd}`);
    }
    if (!resumeToken) {
      commands.push(buildCodexResumeCore("", codexConfigProfile, true, undefined, undefined, undefined, undefined, undefined, undefined, env));
    }

    notes.push("Use workspace and recent prompt text to identify the right conversation.");
    if (codexConfigProfile) {
      notes.push(`Preserve Codex config profile: ${codexConfigProfile}`);
    }
    if (sessionName) {
      notes.push(`If the identity anchor was captured, the picker may include: ${sessionName}`);
    }

    return {
      summary: resumeToken
        ? "Try native Codex resume first; the managed launch sets the explicit -s workspace-write floor flag unless a named config profile is present."
        : "No stored Codex resume token. Try codex -s workspace-write resume --last; the managed launch sets the explicit -s workspace-write floor flag unless a named config profile is present.",
      commands,
      notes,
    };
  }

  return null;
}

function deriveNodeKind(runtime: string | null): "agent" | "infrastructure" {
  return runtime === "terminal" ? "infrastructure" : "agent";
}

/**
 * Derives per-node lifecycle state from session/restore truth plus the rig's latest
 * usable snapshot.
 *
 * Priorities (post-L2):
 *   attention_required  — restoreOutcome=failed AND tmux session is alive
 *                         (v0 proxy for the Claude resume-prompt case; revisited in L3).
 *   running             — sessionStatus=running.
 *   recoverable         — non-running session AND the latest usable snapshot has a
 *                         non-null resume token for THIS node.
 *   detached            — anything else (no session, exited, detached without resume token).
 *
 * Permission/IO failures upstream (L1 fail-closed) leave sessionStatus unchanged, so
 * the projection stays honest without misclassifying ambiguous probe failures.
 */
export function deriveNodeLifecycleState(input: {
  sessionStatus: string | null;
  /** Startup attention is live seat state, independent of restore history. */
  startupStatus?: string | null;
  restoreOutcome: NodeRestoreOutcome;
  nodeId: NodeId;
  usableSnapshot: Snapshot | null;
  /** OPR.0.4.3.19 — the persisted liveness identity verdict for this node.
   *  A `mismatch`/`pane_missing` verdict down-ranks a `running` session to
   *  `attention_required` (no false-green). `verified`, `tmux_unavailable`,
   *  and an absent verdict leave the projection unchanged. */
  identityVerdict?: SeatIdentityVerdictKind | null;
}): NodeLifecycleState {
  // L3: the explicit `attention_required` outcome (Claude resume-selection
  // prompt) and the L2 proxy (failed + alive tmux session) both surface as
  // lifecycleState=attention_required.
  if (
    input.startupStatus === "attention_required"
    || input.restoreOutcome === "attention_required"
    || (input.restoreOutcome === "failed" && input.sessionStatus === "running")
  ) {
    return "attention_required";
  }
  if (input.sessionStatus === "running") {
    // OPR.0.4.3.19 — a `running` session projects `running` ONLY when its
    // pane process identity is verified (or not-yet-observed). An explicit
    // mismatch/pane-missing verdict down-ranks to attention_required so a
    // dead/orphaned/squatted pane never surfaces as healthy green.
    if (identityVerdictDownranksRunning(input.identityVerdict)) return "attention_required";
    return "running";
  }
  if (input.usableSnapshot && hasSnapshotOccupantPayload(input.usableSnapshot)) {
    // OPR.0.5.7.1 — recoverability follows the RESOLVED occupant (the same
    // four-way ladder execution consumes), never the first matching row: a
    // token on a historical row the restore would refuse must not render
    // recoverable.
    const resolution = resolveActiveOccupantRow(
      input.usableSnapshot.data.sessions,
      input.usableSnapshot.data.activeSessionIdByNode,
      input.nodeId,
    );
    if (
      resolution.kind === "resolved"
      && typeof resolution.session.resumeToken === "string"
      && resolution.session.resumeToken.length > 0
    ) {
      return "recoverable";
    }
  }
  return "detached";
}

/**
 * Project occupant lifecycle using a verdict already gated to the current binding.
 * Confirmed session absence suppresses stored active state without rewriting it.
 */
function deriveOccupantLifecycle(
  row: SeatInventoryFact,
  identityVerdict: SeatIdentityVerdict | null,
): NodeInventoryEntry["occupantLifecycle"] {
  if (row.occupantLifecycle === "active" && identityVerdictConfirmsSessionMissing(identityVerdict)) {
    return "unknown";
  }
  if (row.occupantLifecycle) {
    return row.occupantLifecycle as NodeInventoryEntry["occupantLifecycle"];
  }
  // OPR.0.4.3.19 — the derived `active` occupant requires a verified (or
  // not-yet-observed) pane identity, mirroring the lifecycleState gate.
  if (row.sessionStatus === "running" && !identityVerdictDownranksRunning(identityVerdict?.verdict)) {
    return "active";
  }
  return "unknown";
}

function deriveContinuityOutcome(
  row: SeatInventoryFact,
  restore: RestoreProjection | undefined,
): NodeInventoryEntry["continuityOutcome"] {
  if (row.continuityOutcome) {
    return row.continuityOutcome as NodeInventoryEntry["continuityOutcome"];
  }
  const restoreOutcome = restore?.outcome ?? "n-a";
  if (restoreOutcome === "n-a") return null;
  // Acknowledgment and responsiveness clear attention, not conversation lineage.
  // Only the winning reconciliation's bound strict proof can infer a resume.
  // Explicit stored outcomes above remain historical facts, not fresh probes.
  if (restoreOutcome === "attention_required") return null;
  if (restoreOutcome === "operator_recovered") {
    return restore?.resumedRuntime === row.runtime ? "resumed" : null;
  }
  // OPR.0.3.4.2: a deliberate fresh-prime IS fresh continuity; awaiting-decision
  // means zero session, so no continuity outcome exists — null (the
  // restoreOutcome field carries the distinct term).
  if (restoreOutcome === "fresh-primed") return "fresh";
  if (restoreOutcome === "awaiting-decision") return null;
  return restoreOutcome;
}

interface RestoreProjection {
  outcome: NodeRestoreOutcome;
  resumedRuntime?: NativeRuntime;
}

function restoreKey(rigId: RigId, nodeId: string): string {
  return JSON.stringify([rigId, nodeId]);
}

function eventObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// One batch for either the selected rig or the fleet. Keep the outcome arm's
// existing partial indexes; exclude the rig-only index for starts (NULL node_id)
// so the node/type index can select them, with a scan fallback if it is absent.
// UNION ALL adds attempt boundaries without a per-node receipt query.
// Ascending seq with overwrites preserves the former newest-node, first-wins
// fold. Evidence is never borrowed
// from an older reconciliation when a newer acknowledgment wins.
function buildRestoreOutcomeMap(rows: readonly SeatRestoreEvent[]): Map<string, RestoreProjection> {
  const map: Map<string, RestoreProjection> = new Map();
  const attempts: Map<string, {
    seq: number;
    start?: Record<string, unknown> | undefined;
    completed: boolean;
    outcomes: Map<string, string>;
  }> = new Map();
  for (const row of rows) {
    let event: Record<string, unknown> | undefined;
    try { event = eventObject(JSON.parse(row.payload)); } catch { /* Unknown evidence. */ }
    if (row.type === "restore.started") {
      // Even an unreadable new attempt prevents reuse of an earlier receipt.
      attempts.set(row.rigId, { seq: row.seq, start: event, completed: false, outcomes: new Map() });
      continue;
    }
    const attempt = attempts.get(row.rigId);
    if (row.type === "restore.completed" && attempt && !attempt.completed) {
      // Match the first completion within this attempt, as the receipt reader
      // does. Missing/corrupt receipts cannot become continuity proof.
      attempt.completed = true;
      const start = attempt.start;
      const result = eventObject(event?.["result"]);
      const roster = start?.["intendedRoster"] ?? result?.["intendedRoster"] ?? result?.["nodes"];
      if (start?.["rigId"] === row.rigId && event?.["rigId"] === row.rigId
        && typeof start["snapshotId"] === "string"
        && event["snapshotId"] === start["snapshotId"] && result?.["snapshotId"] === start["snapshotId"]
        && Array.isArray(result["nodes"]) && Array.isArray(roster)) {
        const intended = new Set((roster as unknown[]).map((node) => eventObject(node)?.["nodeId"]));
        for (const rawNode of result["nodes"] as unknown[]) {
          const node = eventObject(rawNode);
          if (typeof node?.["nodeId"] === "string" && intended.has(node["nodeId"]) && typeof node["status"] === "string") {
            attempt.outcomes.set(node["nodeId"], node["status"]);
          }
        }
      }
    }
    if (!event) continue;
    if (row.type === "restore.outcome_reconciled") {
      if (typeof event["nodeId"] !== "string") continue;
      const evidence = eventObject(event["evidence"]);
      const strict = event["rigId"] === row.rigId && event["nodeId"] === row.nodeId
        && event["to"] === "operator_recovered" && (event["from"] === "failed" || event["from"] === "attention_required")
        && !!attempt && attempt.seq === event["attemptId"] && attempt.outcomes.get(event["nodeId"]) === event["from"]
        && evidence?.["tmux"] === true && evidence["resumeTokenUsed"] === true && evidence["paneState"] === "usable"
        && isVendor(evidence["fgProcess"]);
      const resumedVendor: unknown = evidence?.["fgProcess"];
      map.set(restoreKey(row.rigId, mintNodeId(event["nodeId"])), {
        outcome: mapStatus(typeof event["to"] === "string" ? event["to"] : ""),
        ...(strict && isVendor(resumedVendor) ? { resumedRuntime: nativeRuntimeOf(resumedVendor) } : {}),
      });
      continue;
    }
    const resultObj = eventObject(event["result"]);
    if (!Array.isArray(resultObj?.["nodes"])) continue;
    for (const rawNode of [...(resultObj["nodes"] as unknown[])].reverse()) {
      const node = eventObject(rawNode);
      if (typeof node?.["nodeId"] === "string") {
        map.set(restoreKey(row.rigId, node["nodeId"]), {
          outcome: mapStatus(typeof node["status"] === "string" ? node["status"] : ""),
        });
      }
    }
  }
  return map;
}

function mapStatus(status: string): NodeRestoreOutcome {
  if (status === "resumed") return "resumed";
  if (status === "failed") return "failed";
  if (status === "rebuilt") return "rebuilt";
  if (status === "fresh") return "fresh";
  if (status === "fresh-primed") return "fresh-primed";
  if (status === "awaiting-decision") return "awaiting-decision";
  if (status === "attention_required") return "attention_required";
  if (status === "operator_recovered") return "operator_recovered";
  if (status === "checkpoint_written") return "rebuilt";
  if (status === "fresh_no_checkpoint") return "fresh";
  return "n-a";
}

function deriveHeldReason(facts: SeatInventoryFacts, rigId: RigId, nodeId: NodeId, sessionStatus: string | null): string | null {
  if (sessionStatus === "running") return null;

  const heldRow = facts.latestHeldEvent(nodeId);
  if (!heldRow) return null;

  // Superseded by a later rig-scoped restore event containing this node.
  // restore.completed/restore.subset_completed are rig-scoped (no top-level nodeId),
  // so the receipts are read by rig and their payloads parsed for node containment.
  for (const payload of facts.restoreReceiptsAfter(rigId, heldRow.seq)) {
    try {
      const event = JSON.parse(payload) as { result?: { nodes?: { nodeId: NodeId }[] } } | null;
      if (event?.result?.nodes?.some((n) => n.nodeId === nodeId)) return null;
    } catch { continue; }
  }

  try {
    const parsed = JSON.parse(heldRow.payload) as { reason?: string };
    return parsed.reason ?? null;
  } catch {
    return null;
  }
}

function getLatestError(facts: SeatInventoryFacts, rigId: RigId, nodeId: NodeId): string | null {
  const payload = facts.latestStartupFailure(rigId, nodeId);
  if (payload === null) return null;

  try {
    const event = JSON.parse(payload) as { error?: string };
    return event.error ?? null;
  } catch {
    return null;
  }
}

/**
 * Map persisted projection entries to the installedResources shape.
 * The startup-orchestrator persists: { category, effectiveId, sourceSpec, sourcePath, resourcePath, absolutePath, mergeStrategy, target }
 * We normalize to: { id, category, targetPath }
 */
function mapProjectionEntries(entries: unknown[]): { id: string; category: string; targetPath: string }[] {
  return entries.map((e: unknown) => {
    const entry = e as Record<string, string>;
    return {
      id: entry["effectiveId"] ?? entry["id"] ?? "",
      category: entry["category"] ?? "",
      targetPath: entry["target"] ?? entry["targetPath"] ?? "",
    };
  });
}

/**
 * What a verdict's `registeredPane` is compared with: the terminal address for a seat bound to hc (its `tmux_pane` is NULL
 * by migration 121, and a NULL must not stand in for the registration), the tmux pane id otherwise. A caller that does not
 * select the two optional columns reads every row as tmux.
 */
function registeredPaneOf(row: { bindingTmuxPane: string | null; bindingAttachmentType?: string | null; bindingTerminalAddress?: string | null }): string | null {
  return row.bindingAttachmentType === "hc" ? row.bindingTerminalAddress ?? null : row.bindingTmuxPane;
}

/**
 * OPR.0.4.3.19 rev1-r2 B1 — gate a durable identity verdict to the CURRENT
 * binding. The verdict table is keyed only by node_id, so on rebind/relaunch
 * (same node_id, new session + new pane) the stored verdict describes a pane
 * that is no longer bound. Serving it for the new pane opens a false-green
 * window (a stale `verified` suppresses the down-rank a fresh squat/orphan
 * should trigger; a stale `mismatch` would down-rank a healthy new pane).
 *
 * Same-name/same-pane handovers also replace the occupant. The observation
 * must belong to the latest registration and follow the recorded handover.
 * observedAt is captured before the reconciler's async probes, so a sweep
 * that finishes after cutover still carries its predecessor observation time.
 * Otherwise return null — the projection treats it as ABSENT (fail-open: a
 * running seat is left unchanged, never down-ranked). This keeps the rev1-r1
 * fail-open discipline: turning a stale verdict into ABSENT never down-ranks;
 * only a matching mismatch/pane_missing does.
 */
export function applicableVerdict<V extends Omit<SeatIdentityVerdict, "nodeId">>(
  verdict: V | null,
  row: Pick<SeatInventoryFact, "sessionId" | "sessionName" | "sessionCreatedAt" | "bindingTmuxPane" | "handoverAt">
    & Partial<Pick<SeatInventoryFact, "bindingAttachmentType" | "bindingTerminalAddress">>,
): V | null {
  if (!verdict) return null;
  if (verdict.sessionName !== row.sessionName) return null;
  if (verdict.evidence.registeredPane !== registeredPaneOf(row)) return null;
  const observedAt = Date.parse(verdict.observedAt);
  if (!Number.isFinite(observedAt)) return null;
  // SQLite's datetime('now') is UTC but omits the timezone suffix.
  const utcTime = (value: string) => Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
    ? `${value.replace(" ", "T")}Z` : value);
  if (row.sessionCreatedAt && !(observedAt >= utcTime(row.sessionCreatedAt.text))) return null;
  // Registry session IDs are ULIDs; retain their millisecond precision when
  // two registrations share SQLite's one-second created_at timestamp.
  if (row.sessionId && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(row.sessionId)
    && observedAt <= decodeTime(row.sessionId)) return null;
  // Equal-millisecond observations cannot establish which occupant was read.
  if (row.handoverAt && !(observedAt > utcTime(row.handoverAt.text))) return null;
  return verdict;
}

// -- Public API --

/** What the inventory is built from: the facts port, which also answers the seats' identity observations inside its one snapshot. */
export interface SeatInventoryDeps {
  facts: SeatInventoryFacts;
  conversationRecord?: import("./seat-conversation-size.js").SeatConversationRecord;
  personaRelease?: (nodeId: NodeId) => import("./persona-release-drift.js").PersonaReleaseDrift;
  /** workspaces-ilu0.1: caller-supplied environment for Codex resume command posture (defaults to {}, never process.env). */
  env?: HostEnvVars;
  /** workspaces-43k2.69: the attach command line for a seat, written by the terminal adapter (the domain names no terminal grammar). */
  attachCommand: SeatAttachCommand;
  /** workspaces-siv6.5: optional activity-hook reader so running/ready seats with generation_mismatch are never projected ready. */
  activityStore?: import("./agent-activity-store.js").SeatActivityReadPort | undefined;
}

/** PL-007: the rig's typed workspace block from its stored JSON; absent or malformed is no workspace (null). */
function parseWorkspace(json: string | null | undefined): WorkspaceSpec | null {
  if (!json) return null;
  try { return JSON.parse(json) as WorkspaceSpec; } catch { return null; }
}

/**
 * The canonical inventory of one rig's seats.
 * Single source of truth consumed by CLI, UI, and MCP.
 */
function inventoryOfRig(d: SeatInventoryDeps, rigId: RigId): NodeInventoryEntry[] {
  return d.facts.inSnapshot(() => {
    // Resolve the rig's latest usable snapshot once for the whole projection so per-node
    // recoverability checks share the same source of truth without N extra queries.
    const usableSnapshot = d.facts.usableSnapshot(rigId);
    // PL-007: rig's typed workspace block (if declared) loaded once per
    // projection so per-node kind resolution shares one parse.
    const workspaceSpec = parseWorkspace(d.facts.workspaceJson(rigId));
    // OPR.0.4.3.19: the persisted per-node liveness identity verdicts, read once
    // per projection. Gates the running/active green derivations below.
    const identityVerdicts = d.facts.identityOfRig(rigId);
    // FS-1 W1.3 S1/S2 - the per-node restore-outcome + oriented reads built ONCE
    // for the rig (was a query per node inside the rows.map).
    const restoreOutcomes = buildRestoreOutcomeMap(d.facts.restoreEvents(rigId));
    const orienteds = d.facts.orientedSeats();
    const lastRestarts = lastRestartBySeat(d.facts.restartResults(rigId));

    const rows = d.facts.seatRows({ rig: rigId });

    return rows.map((row) =>
      buildInventoryEntry(d.facts, row, { looks: EVERY_LOOK, usableSnapshot, workspaceSpec, identityVerdicts, restoreOutcomes, orienteds, lastRestarts, personaRelease: d.personaRelease, conversationRecord: d.conversationRecord, env: d.env, attachCommand: d.attachCommand, activityStore: d.activityStore }),
    );
  });
}

/** Every look: what a reader gets that names none. */
const EVERY_LOOK: readonly SeatLook[] = ["conversationSize", "personaRelease"];

/** Per-rig setup context an inventory row is built against. FS-1 W1.2: the
 *  single-rig (`getNodeInventory`) and all-rigs (`getNodeInventoryForAllRigs`)
 *  paths both build entries through THIS one function, so their output is
 *  byte-identical by construction — the collapse changes only HOW the context +
 *  rows are fetched (per-rig vs batched), never how an entry is derived. */
interface InventoryBuildContext {
  looks: readonly SeatLook[];
  conversationRecord?: SeatInventoryDeps["conversationRecord"];
  personaRelease?: SeatInventoryDeps["personaRelease"];
  env?: SeatInventoryDeps["env"];
  attachCommand: SeatInventoryDeps["attachCommand"];
  activityStore?: SeatInventoryDeps["activityStore"];
  usableSnapshot: UsableOccupantSnapshot | null;
  workspaceSpec: WorkspaceSpec | null;
  identityVerdicts: ReadonlyMap<LogicalId, SeatIdentity>;
  // FS-1 W1.3 S1/S2 — the once-per-rig-batched per-node reads, keyed by node_id.
  // Built ONCE per projection (rig-scoped for single-rig, all-rigs for the
  // batched path) and looked up O(1) here instead of a query per node.
  restoreOutcomes: Map<string, RestoreProjection>;
  orienteds: Map<string, NodeOriented>;
  /** kox5 F1 re-review: each seat's newest in-place restart result, by node id, read once per projection. */
  lastRestarts: Map<string, SeatLastRestart>;
}

/**
 * Build the shared inventory projection from a registration and its rig context.
 * Apply only current-occupant identity evidence and retain stored status alongside
 * effective status so readers can distinguish absence from registration history.
 */
function buildInventoryEntry(
  facts: SeatInventoryFacts,
  row: SeatInventoryFact,
  ctx: InventoryBuildContext,
): NodeInventoryEntry {
  const { usableSnapshot, workspaceSpec, identityVerdicts, restoreOutcomes, orienteds } = ctx;
  // FS-1 W1.3 S1 — O(1) lookup into the once-per-rig restore-outcome map
  // (byte-identical to the prior per-node deriveRestoreOutcome; "n-a" when a node
  // is referenced by no restore event, matching the prior fall-through).
  const restore = restoreOutcomes.get(restoreKey(row.rigId, row.nodeId));
  const restoreOutcome = restore?.outcome ?? "n-a";
  const lastRestart = ctx.lastRestarts.get(row.nodeId);
  // OPR.0.4.3.19 rev1-r2 B1 — a durable verdict is keyed only by node_id, so
  // after a rebind/relaunch (same node, NEW session + NEW pane) a stale
  // `verified` verdict for the OLD pane would otherwise be served for the new
  // pane until the next 5s reconcile tick, suppressing down-rank and rendering
  // a fresh squat/orphan false-green. Make applicability LOAD-BEARING at read
  // time: a stored verdict applies ONLY when it was computed against the
  // current binding (its sessionName === the latest session AND its
  // registeredPane === the current binding pane). Otherwise treat it as ABSENT
  // (null) — a STALE verdict becomes fail-open (never down-ranks a running
  // seat), it does NOT itself down-rank. Only a MATCHING mismatch/pane_missing
  // verdict down-ranks.
  const observed = identityVerdicts.get(row.logicalId);
  const identityVerdict = applicableVerdict(observed ? { nodeId: row.nodeId, ...observed } : null, row);
  // Keep registry history intact; only an applicable, explicit absence changes
  // the current status. Unavailable tmux and process mismatches are not absence.
  const sessionStatus = row.sessionStatus === "running" && identityVerdictConfirmsSessionMissing(identityVerdict)
    ? "detached" : row.sessionStatus;
  // workspaces-siv6.5: a running/ready seat whose latest hook is generation_mismatch
  // has no verified activity from its current occupant; downrank both startupStatus and lifecycleState.
  const activityMismatchDownranks = sessionStatus === "running"
    && row.startupStatus === "ready"
    && ctx.activityStore?.getLatestForNode({ nodeId: row.nodeId, sessionName: row.sessionName })?.reason === "generation_mismatch";
  const lifecycleState = deriveNodeLifecycleState({
    sessionStatus,
    startupStatus: activityMismatchDownranks ? "attention_required" : row.startupStatus,
    restoreOutcome,
    nodeId: row.nodeId,
    usableSnapshot,
    identityVerdict: identityVerdict?.verdict ?? null,
  });
  return {
    nodeId: row.nodeId,
    ...(ctx.looks.includes("conversationSize")
      ? { conversationSize: ctx.conversationRecord?.sizeOf({ nodeId: row.nodeId, runtime: row.runtime, sessionName: row.sessionName }) ?? { state: "unknown", reason: "not measured" } } : {}),
    ...(ctx.looks.includes("personaRelease")
      ? { personaRelease: ctx.personaRelease?.(row.nodeId) ?? { state: "unknown", reason: "persona release assessment unavailable" } } : {}),
    codeModeDrift: evaluateCodeModeDrift({
      runtime: row.runtime,
      rigName: row.rigName,
      sessionStatus,
      nodeCodeMode: row.nodeCodeMode ?? null,
      nodeRemoteControl: row.nodeRemoteControl ?? false,
      nodeClaudeConfigDir: row.nodeClaudeConfigDir ?? null,
      sessionCodeMode: row.sessionCodeMode,
    }),
    rigId: row.rigId,
    rigName: row.rigName,
    logicalId: row.logicalId,
    podId: row.podId,
    podNamespace: row.podNamespace,
    // OPR.0.4.6.FAC1: the seat-side role dimension (nodes.role,
    // declared in the pod-member spec) — the workflow binding layer's
    // candidate filter. null = role-less (never role-resolved).
    role: row.role,
    canonicalSessionName: row.sessionName,
    attachmentType: (row.bindingAttachmentType as NodeInventoryEntry["attachmentType"]) ?? null,
    nodeKind: deriveNodeKind(row.runtime),
    runtime: row.runtime,
    ...(isRetiredRuntime(row.runtime) ? { runtimeSupport: "unsupported" as const } : {}),
    sessionStatus,
    storedSessionStatus: row.sessionStatus,
    intentionallyStopped: row.intentionallyStopped
      && row.sessionStatus === "exited" && row.bindingId === null,
    // Match the graph's current-status projection without rewriting the startup
    // result. Applicable mismatch (including ambiguity) overrides a running seat;
    // a confirmed missing session is already projected detached with its stored
    // startupStatus intact (workspaces-fmfe, yt0e class B). A running/ready seat
    // whose latest hook is generation_mismatch also downranks out of "ready" (workspaces-siv6.5).
    storedStartupStatus: row.startupStatus as NodeInventoryEntry["startupStatus"],
    startupStatus: (sessionStatus === "running" && identityVerdictDownranksRunning(identityVerdict?.verdict))
      || activityMismatchDownranks
      ? "attention_required"
      : row.startupStatus as NodeInventoryEntry["startupStatus"],
    restoreOutcome,
    // Only on a seat with a readable result: a seat that never restarted serves the bytes it did before (seat-inventory-0kpl-base).
    ...(lastRestart ? { lastRestart } : {}),
    // FS-1 W1.3 S2 — O(1) lookup into the fleet-batched oriented map
    // (byte-identical to the prior per-node deriveOriented; "n-a" when a node has
    // no proof events, matching deriveOriented's no-challenge branch).
    oriented: orienteds.get(row.nodeId) ?? "n-a",
    lifecycleState,
    occupantLifecycle: deriveOccupantLifecycle(row, identityVerdict),
    continuityOutcome: deriveContinuityOutcome(row, restore),
    handoverResult: row.handoverResult as NodeInventoryEntry["handoverResult"] ?? null,
    previousOccupant: row.previousOccupant,
    handoverAt: row.handoverAt?.text ?? null,
    // The field keeps its name (it crosses repos: the rigs skill reads it); an hc seat's value is the hc attach command.
    tmuxAttachCommand: !row.sessionName ? null
      : row.bindingAttachmentType === "tmux" || row.bindingAttachmentType === "hc" ? ctx.attachCommand(row.bindingAttachmentType, row.sessionName)
      : null,
    resumeCommand: computeResumeCommand(row.runtime, row.resumeToken, row.codexConfigProfile, row.sessionCodeMode, row.sessionClaudeConfigDir, ctx.env ?? {}),
    // OPR.0.4.0.26: recoveryGuidance is NOT inlined per node in the LIST
    // payload. It duplicated ~47KB of templated prose across all nodes and
    // no node-list consumer reads it. The full guidance is recomputed on
    // the single-node detail path (getNodeDetail / GET
    // /api/rigs/:rigId/nodes/:logicalId) — relocation, not loss.
    recoveryGuidance: null,
    latestError: row.startupStatus === "ready" ? null : getLatestError(facts, row.rigId, row.nodeId),
    // Extended fields
    model: row.model,
    agentRef: row.agentRef,
    profile: row.profile,
    codexConfigProfile: row.codexConfigProfile,
    resolvedSpecName: row.resolvedSpecName,
    resolvedSpecVersion: row.resolvedSpecVersion,
    resolvedSpecHash: row.resolvedSpecHash,
    cwd: row.cwd,
    restorePolicy: row.restorePolicy,
    resumeType: row.resumeType,
    resumeToken: row.resumeToken,
    startupCompletedAt: row.startupCompletedAt?.text ?? null,
    // PL-007 Workspace Primitive — per-node workspace summary derived
    // from cwd against the rig's typed workspace block. null when the
    // rig has no workspace declaration.
    workspace: resolveNodeWorkspace({ spec: workspaceSpec, cwd: row.cwd }),
    // OPR.0.4.3.19 — the liveness identity verdict (third axis). null when
    // never observed; carries evidence on mismatch/missing.
    identityVerdict,
    heldReason: deriveHeldReason(facts, row.rigId, row.nodeId, sessionStatus),
  };
}

/**
 * FS-1 W1.2 — the rig-level N+1 collapse. Builds inventory for the PROVIDED rows (all rigs, or a selected rig set) in a bounded,
 * rig-count-INDEPENDENT set of reads: 3 batched setup reads (snapshots / workspaces / identity verdicts), EXACTLY one fleet startup-orientation
 * and one fleet restore-outcome scan, then a NodeInventoryEntry per row through the SAME `buildInventoryEntry` the per-rig path uses, grouped by
 * rig_id with per-rig created_at order preserved. A rig's entries are byte-identical regardless of which caller ran.
 */
function inventoryByRig(d: SeatInventoryDeps, rows: SeatInventoryFact[], looks: readonly SeatLook[] = EVERY_LOOK): Map<string, NodeInventoryEntry[]> {
  const snapshotByRig = d.facts.usableSnapshots();
  const workspaceByRig = d.facts.workspaceJsonOfAllRigs();
  const verdictsByRig = d.facts.identityOfAllRigs();
  // FS-1 W1.3 S1/S2 — the per-node reads built ONCE (O(1) queries, not O(nodes)).
  // Restore map unscoped: a nodeId is referenced only by its own rig's restore
  // events, so each node's value equals the single-rig path.
  const restoreOutcomes = buildRestoreOutcomeMap(d.facts.restoreEvents()); // one fleet restore-outcome scan
  const orienteds = d.facts.orientedSeats();                                // one fleet startup-orientation scan
  const lastRestarts = lastRestartBySeat(d.facts.restartResults());          // one fleet restart-result read
  const out: Map<string, NodeInventoryEntry[]> = new Map();
  for (const row of rows) {
    const entry = buildInventoryEntry(d.facts, row, {
      looks,
      usableSnapshot: snapshotByRig.get(row.rigId) ?? null,
      workspaceSpec: parseWorkspace(workspaceByRig.get(row.rigId)),
      identityVerdicts: verdictsByRig.get(row.rigId) ?? new Map(),
      restoreOutcomes,
      orienteds,
      lastRestarts,
      personaRelease: d.personaRelease,
      conversationRecord: d.conversationRecord,
      env: d.env,
      attachCommand: d.attachCommand,
      activityStore: d.activityStore,
    });
    let list = out.get(row.rigId);
    if (!list) { list = []; out.set(row.rigId, list); }
    list.push(entry);
  }
  return out;
}

function inventoryOfAllRigs(d: SeatInventoryDeps, need: FleetNeed): Map<string, NodeInventoryEntry[]> {
  const without = [...(need.without ?? [])];
  return d.facts.inSnapshot(() => inventoryByRig(d, d.facts.seatRows(without.length > 0 ? { without } : "all"), need.looks));
}

// slice-04 — inventory for a SELECTED set of rigs only (e.g. the rigs a summary actually returns), so the per-node fold never widens to rigs
// the caller excluded (e.g. archived). Empty set → empty Map, NO scans and no invalid `IN ()`.
function inventoryOfRigs(d: SeatInventoryDeps, rigIds: ReadonlySet<string>): Map<string, NodeInventoryEntry[]> {
  if (rigIds.size === 0) return new Map();
  return d.facts.inSnapshot(() => inventoryByRig(d, d.facts.seatRows({ rigs: [...rigIds] })));
}

/** OF-45: the three saved startup columns of a node-detail read, each parsed and held to "a list of objects". */
function readSavedStartupColumns(row: SeatStartupContext):
  { ok: true; files: { path: string; deliveryHint: string; required: boolean }[]; actions: { type: string; value: string }[]; projectionEntries: unknown[] }
  | { ok: false; reason: string } {
  const columns = [
    ["resolved_files_json", row.resolvedFilesJson],
    ["startup_actions_json", row.startupActionsJson],
    ["projection_entries_json", row.projectionEntriesJson],
  ] as const;
  const lists: unknown[][] = [];
  for (const [name, text] of columns) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return { ok: false, reason: `${name} is not JSON` }; }
    if (!Array.isArray(parsed)) return { ok: false, reason: `${name} is not a list` };
    lists.push(parsed.filter((member) => !!member && typeof member === "object" && !Array.isArray(member)));
  }
  return {
    ok: true,
    files: lists[0] as { path: string; deliveryHint: string; required: boolean }[],
    actions: lists[1] as { type: string; value: string }[],
    projectionEntries: lists[2] ?? [],
  };
}

/**
 * Get detailed node information including startup files, resources, and events.
 * The adapter dependency is optional — when provided, uses live listInstalled;
 * otherwise falls back to projection entries from startup context.
 */
function detailOf(
  d: SeatInventoryDeps,
  rigId: RigId,
  logicalId: LogicalId,
  opts?: {
    adapters?: Record<string, RuntimeAdapter>;
    /** Pre-resolved installed resources from adapter.listInstalled() — route layer provides this. */
    installedResourcesOverride?: { id: string; category: string; targetPath: string }[];
  },
): NodeDetailEntry | null {
  // Get the inventory entry first
  const allEntries = inventoryOfRig(d, rigId);
  const entry = allEntries.find((e) => e.logicalId === logicalId);
  if (!entry) return null;

  // Find the node ID
  const nodeId = d.facts.nodeIdOf(rigId, logicalId);
  if (!nodeId) return null;

  // Binding
  const binding = d.facts.binding(nodeId);

  // Startup context
  const ctxRow: SeatStartupContext | null = d.facts.startupContext(nodeId);

  // OF-45: one seat's unreadable saved row must not fail the whole node-detail route. Same split OF-36 draws: a column
  // that is not JSON, and a column that parses but is not what this read dereferences, are both "unreadable"; the row is
  // served as no startup info with the reason marked, and the rest of the node still renders. The read stays lenient
  // like the OF-36 resume-path correction (4728c079): the strict startup-setup rule (parseStartupContextShape) is for
  // launching from a row; holding a display to it would blank lenient rows that render today.
  const startupRead = ctxRow ? readSavedStartupColumns(ctxRow) : null;
  const startupUnreadable = startupRead && !startupRead.ok ? startupRead.reason : null;
  const startupFiles = startupRead?.ok ? startupRead.files : [];
  const startupActions = startupRead?.ok ? startupRead.actions : [];
  const projectionEntries = startupRead?.ok ? startupRead.projectionEntries : [];

  // OF-45: the node row's own damaged columns, surfaced (rig-repository reads them as empty plus this reason).
  const nodeColumns = d.facts.seatRecordColumns(nodeId);
  const packageRefsUnreadable = readSavedPackageRefs(nodeColumns.packageRefs).unreadable ?? null;
  const sessionSourceUnreadable = readSavedSessionSource(nodeColumns.sessionSourceJson).unreadable ?? null;

  // Installed resources: override (from async adapter call) > projection fallback
  let installedResources: NodeDetailEntry["installedResources"];
  const adapter = opts?.adapters?.[entry.runtime ?? ""];
  if (opts?.installedResourcesOverride) {
    installedResources = opts.installedResourcesOverride;
  } else if (adapter && binding) {
    // Adapter is available — caller should have pre-resolved via listInstalled (async).
    // If caller passed adapters but not override, try sync call for test compatibility.
    try {
      const nodeBinding = { ...binding, cwd: entry.cwd ?? "." };
      const resources = adapter.listInstalled(nodeBinding) as unknown;
      // Handle both sync (test mocks) and Promise (real adapters)
      if (Array.isArray(resources)) {
        installedResources = (resources as { effectiveId: string; category: string; installedPath: string }[]).map((r) => ({
          id: r.effectiveId,
          category: r.category,
          targetPath: r.installedPath,
        }));
      } else {
        // Async — fall through to projection
        installedResources = mapProjectionEntries(projectionEntries);
      }
    } catch {
      installedResources = mapProjectionEntries(projectionEntries);
    }
  } else {
    // Projection fallback
    installedResources = mapProjectionEntries(projectionEntries);
  }

  // Recent events (last 20 for this node)
  const eventRows = d.facts.recentEvents(nodeId, 20);

  const recentEvents = eventRows.map((r) => {
    let payload: Record<string, unknown> = {};
    try { payload = eventObject(JSON.parse(r.payload)) ?? {}; } catch { /* empty */ }
    return {
      type: r.type,
      createdAt: r.createdAt.text,
      payload,
    };
  });

  // Infrastructure startup command
  let infrastructureStartupCommand: string | null = null;
  if (entry.nodeKind === "infrastructure" && startupActions.length > 0) {
    const sendTextAction = startupActions.find((a: { type: string }) => a.type === "send_text");
    if (sendTextAction) {
      infrastructureStartupCommand = sendTextAction.value;
    }
  }

  // Peers: other nodes in the same rig
  const peers: NodeDetailPeer[] = allEntries
    .filter((e) => e.logicalId !== logicalId)
    .map((e) => ({
      logicalId: e.logicalId,
      canonicalSessionName: e.canonicalSessionName,
      attachmentType: e.attachmentType,
      runtime: e.runtime,
    }));

  // Edges: outgoing and incoming for this node
  const edgeRows = d.facts.edgesOf(rigId, nodeId);

  const nodeSessionMap = new Map(allEntries.map((e) => [e.logicalId, e.canonicalSessionName]));
  const outgoing: NodeDetailEdge[] = [];
  const incoming: NodeDetailEdge[] = [];
  for (const row of edgeRows) {
    if (row.sourceId === nodeId) {
      outgoing.push({ kind: row.kind, to: { logicalId: row.tgtLogical, sessionName: nodeSessionMap.get(row.tgtLogical) ?? null } });
    }
    if (row.targetId === nodeId) {
      incoming.push({ kind: row.kind, from: { logicalId: row.srcLogical, sessionName: nodeSessionMap.get(row.srcLogical) ?? null } });
    }
  }

  // Compact spec summary
  const compactSpec: NodeDetailCompactSpec = {
    name: entry.resolvedSpecName,
    version: entry.resolvedSpecVersion,
    profile: entry.profile,
    skillCount: installedResources.filter((r) => r.category === "skill" || r.category === "skills").length,
    guidanceCount: installedResources.filter((r) => r.category === "guidance" || r.category === "guidance_merge").length,
  };

  return {
    ...entry,
    // OPR.0.4.0.26: the LIST omits recoveryGuidance to stay slim; the
    // single-node detail recomputes the full guidance from the entry's
    // resume fields (relocation of the per-node prose, not loss).
    recoveryGuidance: computeRecoveryGuidance({
      runtime: entry.runtime,
      resumeToken: entry.resumeToken,
      cwd: entry.cwd,
      sessionName: entry.canonicalSessionName,
      codexConfigProfile: entry.codexConfigProfile,
      codeMode: d.facts.latestSessionCodeMode(nodeId),
      claudeConfigDir: d.facts.latestSessionClaudeConfigDir(nodeId),
      env: d.env ?? {},
    }),
    binding,
    startupFiles,
    startupActions,
    startupUnreadable,
    packageRefsUnreadable,
    sessionSourceUnreadable,
    installedResources,
    recentEvents,
    infrastructureStartupCommand,
    peers,
    edges: { outgoing, incoming },
    transcript: { enabled: false, path: null, tailCommand: null }, // populated by route handler
    compactSpec,
  };
}

/**
 * Context-aware wrapper: returns inventory with context usage attached.
 * Uses one daemon-owned ContextUsageStore for all reads.
 */
function inventoryOfRigWithContext(
  d: SeatInventoryDeps,
  rigId: RigId,
  contextUsageStore: ContextUsageStore,
  transcriptStore?: Pick<TranscriptStore, "getIngestHealth">,
): NodeInventoryEntry[] {
  const entries = inventoryOfRig(d, rigId);

  // Find node IDs for batch read
  const nodeIdByLogicalId = d.facts.nodeIdsOfRig(rigId);

  const contextEntries = entries.map((e) => ({
    nodeId: nodeIdByLogicalId.get(e.logicalId) ?? "",
    currentSessionName: e.canonicalSessionName,
  }));

  const contextMap = contextUsageStore.getForNodes(contextEntries);

  return entries.map((e) => {
    const nodeId = nodeIdByLogicalId.get(e.logicalId) ?? "";
    const usage = contextMap.get(nodeId) ?? contextUsageStore.unknownUsage("no_data");
    // OPR.0.4.0.26: drop the heavy `currentUsage` blob from the LIST
    // contextUsage (a serialized per-node usage payload, ~79KB across a
    // large fleet; no node-list consumer reads it). All scalars are kept so
    // the ring/table/filter consumers are unaffected. The full currentUsage
    // remains on the detail/whoami path (getNodeDetailWithContext, whoami).
    const transcriptIngest = transcriptStore && e.canonicalSessionName
      ? {
          ...transcriptStore.getIngestHealth(e.rigName, e.canonicalSessionName),
          runtime: e.runtime,
        }
      : undefined;
    return {
      ...e,
      contextUsage: { ...usage, currentUsage: null },
      ...(transcriptIngest ? { transcriptIngest } : {}),
    };
  });
}

/**
 * Context-aware wrapper: returns node detail with context usage attached.
 */
function detailOfWithContext(
  d: SeatInventoryDeps,
  rigId: RigId,
  logicalId: LogicalId,
  contextUsageStore: ContextUsageStore,
  opts?: Parameters<typeof detailOf>[3],
): NodeDetailEntry | null {
  const detail = detailOf(d, rigId, logicalId, opts);
  if (!detail) return null;

  const nodeId = d.facts.nodeIdOf(rigId, logicalId);

  if (nodeId) {
    detail.contextUsage = contextUsageStore.getForNode(nodeId, detail.canonicalSessionName);
  } else {
    detail.contextUsage = contextUsageStore.unknownUsage("no_data");
  }

  return detail;
}

/**
 * Slice 15 — populate `terminalActive` + `hasAssignedWork` per node.
 *
 * Two orthogonal enrichments computed independently (non-inference
 * contract per IMPL-PRD §2.3):
 *   - `terminalActive`: read from SeatActivityService (tmux signal)
 *   - assigned-work counts: pending, in-progress, and blocked queue_items
 *     where destination_session matches either canonical coordinate for the seat
 *
 * Pure / synchronous — keeps the projection cheap for both `rig ps` and
 * the UI which both fetch this per-request. The two enrichments do not
 * read each other's source.
 */
export function attachTerminalActivityAndWork(
  entries: NodeInventoryEntry[],
  deps: {
    /** The open work assigned to each destination session (the inventory's `assignedWorkBySession`). */
    assignedWork: () => Map<string, AssignedWorkCounts>;
    seatActivity?: SeatActivityService | undefined;
    /** OF-34 — the cached structural observation, read ONLY to let an arbitrated idle yield to a
     *  background job in this DISPLAY projection. SeatActivityService itself is not changed: the
     *  idle-gate watchdog, execution view and rig-tier ps read its arbitrated state as a decision
     *  input and must keep seeing idle-at-prompt for a seat with a shell running. */
    structuralActivity?: { getStructuralActivity(sessionName: SessionName): StructuralObservation | null } | undefined;
  },
): NodeInventoryEntry[] {
  const seatActivity = deps.seatActivity ?? null;
  const assignedByDest = deps.assignedWork();
  return entries.map((entry) => {
    const sessionMissing = identityVerdictConfirmsSessionMissing(entry.identityVerdict);
    let terminalActive: boolean | null | undefined = sessionMissing ? false : undefined;
    // ARCH RULING 3a947fb1 (FR-7 additive): project the RAW lastActivityAt fact
    // alongside terminalActive from the SAME observation — honest-absence ladder
    // (obs → value, no obs → null, no service → undefined). No ageSeconds
    // sibling; age is derived renderer-side from this fact + a reader clock (C3).
    let lastActivityAt: string | null | undefined = sessionMissing ? null : undefined;
    if (!sessionMissing && seatActivity && entry.canonicalSessionName) {
      const obs = seatActivity.getSeatActivity(entry.canonicalSessionName);
      terminalActive = obs ? obs.isActiveWithinWindow : null;
      lastActivityAt = obs ? obs.lastActivityAt : null;
    }
    // S19 — the arbitrated taxonomy state from the ONE oracle, display pre-derived
    // through the single bridge (consumers render, never re-arbitrate).
    let activityState: NodeInventoryEntry["activityState"] = sessionMissing ? null : undefined;
    // Capability-checked: a partial injected double without the S19 surface keeps the
    // pre-taxonomy shape (undefined) rather than faking a null oracle answer.
    if (!sessionMissing && seatActivity && entry.canonicalSessionName && typeof seatActivity.getSeatStateBySession === "function") {
      const arb = seatActivity.getSeatStateBySession(entry.canonicalSessionName);
      // OF-34: an arbitrated idle with nothing waiting on a person yields to a background job, through the one
      // shared read the parked diagnosis also uses (workspaces-cit5).
      const shown = arb
        ? operatorFacingActivity(arb, deps.structuralActivity?.getStructuralActivity(entry.canonicalSessionName))
        : null;
      activityState = arb && shown
        ? {
            activity: shown.activity,
            display: shown.liftedBy ? "working" : deriveDisplayActivity(arb.activity, arb.needsInput),
            needsInput: shown.needsInput,
            needsInputSignal: arbitratedNeedsInputSignal(arb),
            decidedBy: shown.decidedBy,
            seq: arb.seq,
            lastSwap: arb.lastSwap,
          }
        : null;
    }
    const work = countAssignedWorkForEntry(entry, assignedByDest);
    const withActivity = { ...entry, terminalActive, lastActivityAt, activityState, hasAssignedWork: work.assignedWorkCount > 0, ...work };
    // workspaces-0yz3: the seat's table status, decided once here from the entry as it is served (the lifted activityState above, the
    // modelErrorLoop attachAgentActivity already attached), so every reader takes the same answer.
    return { ...withActivity, seatStatus: deriveSeatStatus(withActivity) };
  });
}

/**
 * QA baseline-deep-dogfood BLOCKING-A2 (qitem-20260518063900-85745917):
 * adopted/live-session rigs do NOT surface assigned queue work because
 * the prior lookup matched destination_session ONLY against
 * canonicalSessionName.
 *
 * For MANAGED seats, canonicalSessionName equals the canonical form
 * `{pod}-{member}@{rig}` (set by deriveCanonicalSessionName at
 * materialize time) and queue operators address them by that form, so
 * the single-key lookup works.
 *
 * For ADOPTED seats, canonicalSessionName is the RAW tmux session
 * name (whatever the adopter chose, e.g., `my-existing-claude`).
 * Operators address adopted seats by the canonical form (logical
 * `{pod}-{member}@{rig}`) through `rig queue create --destination`,
 * so the single-key lookup misses.
 *
 * Resolve via BOTH forms:
 *   1. entry.canonicalSessionName (covers managed + adopted-by-raw)
 *   2. derived `{pod}-{member}@{rig}` from logicalId + rigName
 *      (covers adopted-by-canonical)
 *
 * The logicalId is the pod-aware `pod.member` form (dot-separated).
 * The canonical session form replaces the dot with a dash to match the
 * convention from deriveCanonicalSessionName (so `dev.driver-2` in
 * rig `my-rig` becomes `dev-driver-2@my-rig`).
 *
 * Sums distinct destination_session keys to avoid double-counting
 * when both forms are identical (managed seats whose
 * canonicalSessionName already equals the derived canonical form).
 */
export function countAssignedWorkForEntry(
  entry: NodeInventoryEntry,
  assignedByDest: Map<string, AssignedWorkCounts>,
): AssignedWorkCounts {
  const keys: Set<string> = new Set();
  if (entry.canonicalSessionName) keys.add(entry.canonicalSessionName);
  const derived = deriveCanonicalFromEntry(entry);
  if (derived) keys.add(derived);
  const total: AssignedWorkCounts = {
    assignedWorkCount: 0,
    pendingWorkCount: 0,
    inProgressWorkCount: 0,
    blockedWorkCount: 0,
  };
  for (const key of keys) {
    const counts = assignedByDest.get(key);
    if (!counts) continue;
    total.assignedWorkCount += counts.assignedWorkCount;
    total.pendingWorkCount += counts.pendingWorkCount;
    total.inProgressWorkCount += counts.inProgressWorkCount;
    total.blockedWorkCount += counts.blockedWorkCount;
  }
  return total;
}

/** EXPORTED (OPR.0.4.6.FAC1): the derived canonical coordinate
 *  `{pod}-{member}@{rig}` for an inventory entry — the binding layer's
 *  ONE string rule (tiebreak key AND recorded destination) reuses
 *  exactly this dual-key derivation, never a parallel one. */
export function deriveCanonicalFromEntry(entry: NodeInventoryEntry): SessionName | null {
  if (!entry.rigName || !entry.logicalId) return null;
  const dotIdx = entry.logicalId.indexOf(".");
  if (dotIdx <= 0 || dotIdx === entry.logicalId.length - 1) return null;
  const pod = entry.logicalId.slice(0, dotIdx);
  const member = entry.logicalId.slice(dotIdx + 1);
  return deriveCanonicalSessionName(pod, member, entry.rigName);
}

/** workspaces-eb33: when a running Pi seat's runtime hook is absent or aged past AGENT_ACTIVITY_FRESHNESS_MS
 *  (an idle Pi TUI seat emits no hooks while idle, only 60 s sidecar aliveAt heartbeats), consult the oracle's
 *  live self-report rung (runner-state.json) already polled by SeatActivityService. Strictly Pi-only and running-only;
 *  never masks generation_mismatch, needs_input, or non-Pi runtimes (Claude/Codex keep their exact existing ladder). */
function piSelfReportActivity(
  entry: Pick<NodeInventoryEntry, "runtime" | "sessionStatus" | "canonicalSessionName">,
  hookActivity: AgentActivity | null | undefined,
  seatActivity: { getSeatStateBySession?(sessionName: string): ArbitratedSeatState | null } | undefined,
): AgentActivity | null {
  if (entry.runtime !== "pi" || entry.sessionStatus !== "running" || !entry.canonicalSessionName) return null;
  if (hookActivity && hookActivity.reason !== "stale_runtime_hook") return null;
  if (typeof seatActivity?.getSeatStateBySession !== "function") return null;
  const arb = seatActivity.getSeatStateBySession(entry.canonicalSessionName);
  if (arb?.decidedBy !== "self-report" || arb.needsInput.count > 0) return null;
  if (arb.activity !== "idle-at-prompt" && arb.activity !== "working") return null;
  const selfRung = arb.rungs.find((r) => r.rung === "self-report");
  const sampledAt = activityTimeOf(selfRung?.lastEvidenceAt ?? arb.changedAt);
  return {
    state: arb.activity === "working" ? "running" : "idle",
    reason: arb.activity === "working" ? "runner_sidecar_active" : "runner_sidecar_idle",
    evidenceSource: "runner_sidecar",
    sampledAt,
    evidence: null,
    runtime: "pi",
  };
}

export async function attachAgentActivity(
  entries: NodeInventoryEntry[],
  deps: {
    tmuxAdapter: SessionTransportTerminal;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind">;
    activityStore?: (Pick<AgentActivityStore, "getLatestForNode"> & Partial<Pick<AgentActivityStore, "openToolCalls" | "heldMessagesFor" | "lacksSettingFor" | "modelErrorLoopFor">>) | undefined;
    /** 5b82324b — the cached STRUCTURAL pane observation (SeatStructuralActivityService). READ-only
     *  and capture-FREE: lifts structural motion into the ACTIVITY signal on the DEFAULT path so a
     *  live hook-less/stale-hook seat stops rendering as `unknown`. Absent = the pre-5b behavior. */
    structuralActivity?: { getStructuralActivity(sessionName: SessionName): StructuralObservation | null } | undefined;
    /** ACTIVITY D1+D2 — the cached MOTION observation (SeatActivityService, tmux
     *  `#{window_activity}` at 1Hz). READ-only and capture-FREE, same as `structuralActivity`.
     *
     *  This signal was already computed per seat and already rendered — in the SEPARATE `TERMINAL`
     *  column, and in the UI's own activity fold (activity-visuals.ts has returned
     *  `{state: "running", source: "terminal_activity"}` on `terminalActive === true` since slice
     *  15). ACTIVITY was the one consumer that never read it, which is why the web UI could show a
     *  seat working while `rig ps` called the same seat `unknown`. Absent = the pre-fix behavior. */
    seatActivity?: {
      getSeatActivity(sessionName: SessionName): SeatActivity | null;
      getSeatStateBySession?(sessionName: string): ArbitratedSeatState | null;
    } | undefined;
    /** OF-34 — the structural cache read ONLY for the background-job lift, for callers (node detail)
     *  that must keep their live-probe verdict ladder and so do not pass `structuralActivity`.
     *  Falls back to `structuralActivity` when absent. */
    backgroundJobActivity?: { getStructuralActivity(sessionName: SessionName): StructuralObservation | null } | undefined;
    clock: Clock;
    /** OF-267 (B): a Pi seat's herdr-core terminal status, read only for a seat whose hooks left an open turn. */
    seatTerminalStatus?: SeatTerminalStatusReader | undefined;
    /** Runtime-dispatched framed composer parser port wired by composition root. */
    paneComposerParsers?: RuntimePaneComposerParsers | undefined;
    /** workspaces-o9o.31: a Codex seat's open tool calls, from its rollout (Codex relays no tool hook). Absent = no tool shown for Codex, as before. */
    codexOpenCalls?: SeatOpenCallsSource | undefined;
    // OPR.0.4.3 healthz-wedge amplification fix: cheap by default. The per-node
    // tmux `capturePaneContent` fallback (probeSessionActivity) is the storm that
    // amplifies fleet-scale under the CLI `rig ps --nodes` fan-out + the graph/nodes
    // polls. It is ONLY reached for hook-less seats (getLatestForNode returns null),
    // and it uniquely adds ONLY pane-heuristic `needs_input` for those seats — the
    // SeatActivityService snapshot (terminalActive) already serves running/idle at a
    // higher UI precedence, and getLatestForNode serves hook activity (incl.
    // hook-needs_input). So cheap-default skips the capture and emits an HONEST
    // `unknown/no_runtime_hook` placeholder (running/idle then come from the snapshot
    // at render time). Set `captureFallback: true` (via ?full=/?refresh=) to opt into
    // the per-node tmux capture — needs-input surfaces (useNeedsInputSeats, node
    // detail) request it explicitly.
    captureFallback?: boolean;
    captureObserver?: Pick<CaptureObserver, "record"> | undefined;
    observationBinding?: ((entry: NodeInventoryEntry) => Omit<ObservedBinding, "sessionName">) | undefined;
  },
): Promise<NodeInventoryEntry[]> {
  const sampledAt = new Date(deps.clock.now());
  const captureFallback = deps.captureFallback ?? false;
  const attachOne = async (entry: NodeInventoryEntry): Promise<NodeInventoryEntry> => {
    // A cached hook, pane sample or motion cannot revive a confirmed absent
    // session. Preserve the identity observation's provenance without probing.
    if (entry.identityVerdict && identityVerdictConfirmsSessionMissing(entry.identityVerdict)) {
      return {
        ...entry,
        agentActivity: {
          state: "unknown",
          reason: "session_missing",
          evidenceSource: "tmux_session",
          sampledAt: entry.identityVerdict.observedAt,
          evidence: entry.canonicalSessionName,
        },
      };
    }
    // ACTIVITY D1+D2 — the MOTION reading, resolved once for the activity ladder below.
    const motion = entry.canonicalSessionName
      ? deps.seatActivity?.getSeatActivity(entry.canonicalSessionName) ?? null
      : null;

    /**
     * Freshness is decided HERE, at read time, from the RAW `lastActivityAt` against the request
     * clock — NEVER from the cached `isActiveWithinWindow` boolean alone.
     *
     * WHY (dev50-guard HOLD on 29ad1b2b9): `SeatActivityService.pollSeat` returns null on a tmux
     * error BEFORE it replaces or deletes the cached record, and `pollAllRunningTmuxSeats` only
     * evicts seats that are no longer running in the DB. A seat still marked running whose tmux read
     * keeps failing therefore KEEPS its last observation forever — including a `true`. Trusting that
     * boolean turned an UNAVAILABLE observation into an affirmative liveness claim: ACTIVITY would
     * report `running` indefinitely after the instrument went dark.
     *
     * That is this ladder's own no-fabrication rule broken in the unwatched direction. Three guards
     * below stop motion inventing `idle` from silence; none of them stopped a dead cache inventing
     * `running`. A silent seat and a seat we can no longer SEE are different states, and only the
     * raw timestamp distinguishes them.
     *
     * Fail CLOSED when the fact cannot be aged (absent or unparseable): an un-ageable affirmative is
     * indistinguishable from a long-dead one, so it must not become a liveness claim.
     *
     * The seat's OWN `silenceWindowSeconds` is the threshold — the same one the service used at poll
     * time. No second threshold is invented here. A negative age (raw fact slightly ahead of the
     * request clock) still reads live, preserving pollSeat's deliberate clock-skew tolerance.
     */
    const motionRunning = (() => {
      if (motion?.isActiveWithinWindow !== true) return false;
      const rawMs = motion.lastActivityAt ? Date.parse(motion.lastActivityAt) : Number.NaN;
      if (!Number.isFinite(rawMs)) return false;
      const ageSeconds = (sampledAt.getTime() - rawMs) / 1000;
      return ageSeconds < motion.silenceWindowSeconds;
    })();

    /**
     * ACTIVITY D1+D2 — precedence below, except for a current typed usage limit:
     *
     *     needs_input > running > MOTION > idle / unknown
     *
     * Live motion UPGRADES a verdict of `idle` or `unknown`; it never touches `needs_input` or an
     * already-`running` verdict, and it never MANUFACTURES `idle`. That asymmetry is the whole
     * safety argument, and it is what each half of the defect needs:
     *
     *   D1 (Codex → unknown) is COVERAGE. A Codex seat has no hook, and the structural matcher is
     *     Claude-shaped over a fixed 8-line tail window, so a tall Codex footer pushes the real work
     *     line out of view and the seat falls to `unknown`. Motion is a fact about bytes on the pane,
     *     so it covers every runtime without a matcher per provider — the treadmill this avoids.
     *   D2 (Claude → idle) is PRECEDENCE. A seat that Stopped and then RESUMED still carries the
     *     stale positive `idle` hook as its latest, and the old early-return handed that back as
     *     authoritative before anything else was consulted. A perfect motion source placed further
     *     down the ladder would still have lost to it. Motion has to outrank a POSITIVE idle hook,
     *     not merely an absent one.
     *
     * Why `needs_input` outranks motion: motion cannot tell "working" from "waiting at a prompt" —
     * any per-second redraw keeps the window fresh. If motion outranked a needs_input TEXT verdict,
     * a seat asking for permission would be relabelled `running`, and the parking watch would step
     * over the one seat that is actually blocked.
     *
     * Why motion never yields `idle`: a silent window is not evidence of a quiet agent (a seat can
     * think for a long time without printing). Deriving `idle` from silence would satisfy
     * "not unknown" by relabelling the default, which is the closed union rotting rather than the
     * signal improving. Silence therefore leaves the prior verdict exactly as it was.
     */
    const withMotion = (activity: AgentActivity): AgentActivity => {
      if (!motion || !motionRunning) return activity;
      if (activity.state !== "idle" && activity.state !== "unknown") return activity;
      return {
        state: "running",
        reason: "window_activity_motion",
        evidenceSource: "terminal_activity",
        sampledAt: activityTimeOf(motion.lastObservedAt),
        // The RAW `#{window_activity}` timestamp that earned the verdict — a reader can age it
        // against their own clock and see for themselves why this seat reads running.
        evidence: motion.lastActivityAt,
        runtime: entry.runtime ?? null,
      };
    };

    // Capture-free cache read; the service rejects expired observations.
    const structural = entry.canonicalSessionName
      ? deps.structuralActivity?.getStructuralActivity(entry.canonicalSessionName)
      : null;

    /**
     * BACKGROUND WORK — a seat whose turn ended while shells/monitors keep running posts an `idle`
     * Stop hook, yet is busy. Like motion, background work only UPGRADES `idle` (never `unknown`, never
     * `running`, never `needs_input`), and it yields to a pane that is asking a person something: a
     * structural `attention` reading keeps the verdict it had. The count rides as evidence, and the
     * verdict expires with the observation (the next tick that no longer shows the job reads idle).
     */
    const jobObservation = entry.canonicalSessionName
      ? (deps.backgroundJobActivity ?? deps.structuralActivity)?.getStructuralActivity(entry.canonicalSessionName)
      : null;
    const withBackgroundJob = (activity: AgentActivity): AgentActivity => {
      if (!jobObservation) return activity;
      const jobs = backgroundJobsLiftingIdle(activity.state === "idle", jobObservation);
      if (!jobs) return activity;
      return {
        state: "running",
        reason: "background_job",
        evidenceSource: "pane_heuristic",
        sampledAt: activityTimeOf(jobObservation.observedAt),
        evidence: jobs.evidence,
        runtime: entry.runtime ?? null,
      };
    };

    const hookActivity = deps.activityStore?.getLatestForNode({
      sessionName: entry.canonicalSessionName,
      now: sampledAt,
    });
    // A fresh POSITIVE hook (running/needs_input/idle) is authoritative — EXCEPT that a positive
    // `idle` hook yields to live motion (D2) and to background work. running/needs_input hooks are untouched.
    if (hookActivity && hookActivity.state !== "unknown") {
      return {
        ...entry,
        agentActivity: withMotion(withBackgroundJob(hookActivity)),
      };
    }

    // #763: a typed provider-interruption row (at_limit) is positive evidence
    // even though its state is unknown by construction (it must never count
    // as waiting-on-a-person). Deliver it instead of the cached pane reading
    // so a limited seat shows the limit, not idle — but only while current.
    // Terminal redraws are not recovery evidence and must not erase the limit.
    // Only a strictly newer, current attention observation outranks it.
    // A demoted row (aged out or generation-mismatched) falls through to the
    // structural reading like any other stale hook.
    if (hookActivity?.rawEvent === "at_limit" && hookActivity.stale !== true && !(
      structural?.state === "attention" &&
      Date.parse(structural.observedAt) > Date.parse(hookActivity.eventAt ?? "")
    )) {
      return {
        ...entry,
        agentActivity: hookActivity,
      };
    }

    // Hook ABSENT or unknown/stale → consult the CACHED structural observation. This read is
    // capture-FREE: the pane capture already happened on the background SeatStructuralActivityService
    // tick, never here (the healthz-wedge no-per-request-capture invariant is preserved). A structural
    // motion verdict is a LIVENESS signal that OVERRIDES an absent/stale hook (constraint 2 — liveness
    // beats hook-arrival age) and makes ACTIVITY real on the DEFAULT path for hook-less / Codex /
    // just-finished-a-turn seats: the exact fleet-blindness this fix targets. Structural discrimination
    // is STRUCTURAL (spinner shapes / esc-to-interrupt / idle prompt), never a verb allowlist.
    if (structural && structural.state !== "unknown") {
      return {
        ...entry,
        agentActivity: withMotion(withBackgroundJob({
          state: mapPaneState(structural.state),
          reason: structural.reason,
          evidenceSource: "pane_heuristic",
          sampledAt: activityTimeOf(structural.observedAt),
          evidence: structural.evidence,
        })),
      };
    }

    const piSelfReport = piSelfReportActivity(entry, hookActivity, deps.seatActivity);
    if (piSelfReport) {
      return {
        ...entry,
        agentActivity: withMotion(withBackgroundJob(piSelfReport)),
      };
    }

    // No positive hook and no structural verdict. A stale/unknown hook, if one exists, is delivered
    // HONESTLY as-is (unknown/stale) — never upgraded to a quiet-seat verdict on arrival age alone.
    // Live motion DOES upgrade it. A demoted hook is not exotic: a seat whose agent process lacks the
    // relay's launch environment (for example, relaunched outside the product launcher without
    // OPENRIG_RUNTIME or an occupant generation) posts no new hooks, so its newest stored hook can be
    // an old one from a prior tenure, read as generation_mismatch. Product-launched seats carry the
    // generation and post resolvable hooks. Where a hook is demoted, it — not a positive idle one —
    // is what stands between a working seat and a truthful label.
    if (hookActivity) {
      return {
        ...entry,
        agentActivity: withMotion(hookActivity),
      };
    }

    if (!captureFallback) {
      // CHEAP DEFAULT — no per-node tmux capture. A hook-less seat's pane-heuristic needs_input
      // still requires ?full/?refresh; running now comes from the capture-FREE motion read above,
      // so the honest `unknown` placeholder is reached only by a seat that is genuinely silent.
      return {
        ...entry,
        agentActivity: withMotion({
          state: "unknown",
          reason: "no_runtime_hook",
          evidenceSource: "session_registry",
          sampledAt: instantOf(sampledAt),
          evidence: null,
          fallback: true,
        }),
      };
    }

    return {
      ...entry,
      agentActivity: withMotion(withBackgroundJob(await probeSessionActivity({
      sessionName: entry.canonicalSessionName,
      runtime: entry.runtime,
      attachmentType: entry.attachmentType,
      tmuxAdapter: deps.tmuxAdapter,
      clock: deps.clock,
      host: deps.host,
      now: sampledAt,
      captureObserver: deps.captureObserver,
      binding: deps.captureObserver ? deps.observationBinding?.(entry) : undefined,
      ...(deps.paneComposerParsers ? { paneComposerParsers: deps.paneComposerParsers } : {}),
    }))),
    };
  };
  // OF-267 — the posture reads the newest runtime hook itself (a second capture-free store read), never the arbitrated
  // agentActivity above, which pane motion or a background job may have upgraded.
  return Promise.all(entries.map(async (entry) => {
    const attached = await attachOne(entry);
    if (identityVerdictConfirmsSessionMissing(entry.identityVerdict)) return attached;
    // A hook left behind by a seat that is no longer running (exited, detached) says nothing about busy.
    if (entry.sessionStatus !== "running") return attached;
    const hook = deps.activityStore?.getLatestForNode({ sessionName: entry.canonicalSessionName, now: sampledAt });
    const runtime = entry.runtime ?? null;
    // Capability-checked like heldMessagesFor below: an injected store double without the open-call read keeps the old rule.
    const openCalls = runtime === "codex"
      ? deps.codexOpenCalls?.openToolCalls({ sessionName: entry.canonicalSessionName }) ?? []
      : deps.activityStore?.openToolCalls?.({ sessionName: entry.canonicalSessionName }) ?? [];
    const seatPosture = await refineSeatPosture(deriveSeatPosture(hook, runtime, sampledAt, openCalls), runtime, entry.canonicalSessionName ?? "", deps.seatTerminalStatus, sampledAt);
    const heldMessages = deps.activityStore?.heldMessagesFor?.(entry.canonicalSessionName ?? "", sampledAt) ?? undefined;
    const lacksSetting = deps.activityStore?.lacksSettingFor?.(entry.canonicalSessionName ?? "", sampledAt) ?? undefined;
    const modelErrorLoop = deps.activityStore?.modelErrorLoopFor?.(entry.canonicalSessionName ?? "", runtime, sampledAt) ?? undefined;
    return { ...attached, seatPosture, ...(heldMessages ? { heldMessages } : {}), ...(lacksSetting ? { lacksSetting } : {}), ...(modelErrorLoop ? { modelErrorLoop } : {}) };
  }));
}

export interface NodeDetailCompactSpec {
  name: string | null;
  version: string | null;
  profile: string | null;
  skillCount: number;
  guidanceCount: number;
}

export interface NodeDetailEdge {
  kind: string;
  to?: { logicalId: LogicalId; sessionName: SessionName | null };
  from?: { logicalId: LogicalId; sessionName: SessionName | null };
}

export interface NodeDetailEntry extends NodeInventoryEntry {
  /** W3 opt-in single-seat diagnostic; never populated on inventory lists. */
  permissionDrift?: import("./permission-drift.js").PermissionDriftDiagnostic | null;
  binding: Binding | null;
  startupFiles: { path: string; deliveryHint: string; required: boolean }[];
  startupActions: { type: string; value: string }[];
  /** OF-45: the node row's own damaged columns (see Node.packageRefsUnreadable); null when readable. */
  packageRefsUnreadable: string | null;
  sessionSourceUnreadable: string | null;
  /** OF-45: why the seat's saved startup row cannot be read (not JSON, or not a valid startup setup); null when it can.
   *  When set, startupFiles, startupActions and the projection-based installedResources are empty, not guessed. */
  startupUnreadable: string | null;
  installedResources: { id: string; category: string; targetPath: string }[];
  recentEvents: { type: string; createdAt: string; payload: Record<string, unknown> }[];
  infrastructureStartupCommand: string | null;
  peers: NodeDetailPeer[];
  edges: { outgoing: NodeDetailEdge[]; incoming: NodeDetailEdge[] };
  transcript: NodeDetailTranscript;
  compactSpec: NodeDetailCompactSpec;
}

export interface NodeDetailPeer {
  logicalId: LogicalId;
  canonicalSessionName: SessionName | null;
  attachmentType?: BindingAttachmentType | null | undefined;
  runtime: string | null;
}

export interface NodeDetailTranscript {
  enabled: boolean;
  path: string | null;
  tailCommand: string | null;
}

/**
 * OPR.0.4.3.19 — the two verdict kinds that down-rank a `running`/`active`
 * projection to a non-green state. `verified`, `tmux_unavailable`, and an
 * ABSENT verdict all leave the projection unchanged (fail-open on unknown).
 */
export function identityVerdictDownranksRunning(
  verdict: SeatIdentityVerdictKind | null | undefined,
): boolean {
  return verdict === "mismatch" || verdict === "pane_missing";
}

/** What a reader of the whole fleet needs of it. Left out, it gets every rig and every look. */
export interface FleetNeed {
  /** Rigs whose seats are not built. */
  readonly without?: ReadonlySet<string>;
  /** The looks to take at each seat. */
  readonly looks?: readonly SeatLook[];
}

/** The seat inventory read model, in the domain's words (workspaces-pocg.9 U12d-3a). Each call is one consistent read. */
export interface SeatInventory {
  /** Every seat of the rig, in creation order, with its derived lifecycle, restore outcome and held reason. */
  ofRig(rigId: RigId): NodeInventoryEntry[];
  /** The same for a selected set of rigs, by rig id; an empty set reads nothing. */
  ofRigs(rigIds: ReadonlySet<string>): Map<string, NodeInventoryEntry[]>;
  /** The same for every rig, by rig id, or for the part of it that `need` names. */
  ofAllRigs(need?: FleetNeed): Map<string, NodeInventoryEntry[]>;
  /** One seat in full (binding, startup files, recent events, peers, edges), or null when the rig has no such seat. */
  detail(rigId: RigId, logicalId: LogicalId, opts?: Parameters<typeof detailOf>[3]): NodeDetailEntry | null;
  /** `ofRig` with each seat's context usage (and, given a transcript store, its ingest health) attached. */
  ofRigWithContext(rigId: RigId, contextUsageStore: ContextUsageStore, transcriptStore?: Pick<TranscriptStore, "getIngestHealth">): NodeInventoryEntry[];
  /** `detail` with the seat's context usage attached. */
  detailWithContext(rigId: RigId, logicalId: LogicalId, contextUsageStore: ContextUsageStore, opts?: Parameters<typeof detailOf>[3]): NodeDetailEntry | null;
  /** How much open work is assigned to each destination session, by session name. */
  assignedWorkBySession(): Map<string, AssignedWorkCounts>;
  /** The node row at this seat position now, or null when the rig has none there (read at call time, not from an earlier snapshot). */
  nodeIdOf(rigId: RigId, logicalId: LogicalId): NodeId | null;
  /** The seat's raw stored identity verdict, or null when absent or unreadable. */
  identityOfNode(nodeId: NodeId): GenerationIdentity | null;
}

export class SeatInventoryService implements SeatInventory {
  private readonly deps: SeatInventoryDeps;
  constructor(deps: SeatInventoryDeps) {
    this.deps = deps;
  }

  get inventoryFacts(): SeatInventoryFacts { return this.deps.facts; }

  ofRig(rigId: RigId): NodeInventoryEntry[] { return inventoryOfRig(this.deps, rigId); }
  nodeIdOf(rigId: RigId, logicalId: LogicalId): NodeId | null { return this.deps.facts.nodeIdOf(rigId, logicalId); }
  identityOfNode(nodeId: NodeId): GenerationIdentity | null { return this.deps.facts.identityOfNode(nodeId); }
  ofRigs(rigIds: ReadonlySet<string>): Map<string, NodeInventoryEntry[]> { return inventoryOfRigs(this.deps, rigIds); }
  ofAllRigs(need: FleetNeed = {}): Map<string, NodeInventoryEntry[]> { return inventoryOfAllRigs(this.deps, need); }
  detail(rigId: RigId, logicalId: LogicalId, opts?: Parameters<typeof detailOf>[3]): NodeDetailEntry | null {
    return this.deps.facts.inSnapshot(() => detailOf(this.deps, rigId, logicalId, opts));
  }
  ofRigWithContext(rigId: RigId, contextUsageStore: ContextUsageStore, transcriptStore?: Pick<TranscriptStore, "getIngestHealth">): NodeInventoryEntry[] {
    return this.deps.facts.inSnapshot(() => inventoryOfRigWithContext(this.deps, rigId, contextUsageStore, transcriptStore));
  }
  detailWithContext(rigId: RigId, logicalId: LogicalId, contextUsageStore: ContextUsageStore, opts?: Parameters<typeof detailOf>[3]): NodeDetailEntry | null {
    return this.deps.facts.inSnapshot(() => detailOfWithContext(this.deps, rigId, logicalId, contextUsageStore, opts));
  }
  assignedWorkBySession(): Map<string, AssignedWorkCounts> { return this.deps.facts.assignedWorkBySession(); }
}
