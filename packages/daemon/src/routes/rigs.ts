import { matchesSnapshotOccupants, assessRehydrateState } from "../domain/rehydrate-eligibility.js";
import { timeTextOf } from "../domain/time-values.js";
import type { StartupReadPorts } from "./startup-read-ports-context.js";
import type { ContinuityStates } from "../domain/continuity-states.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { captureSkippingUnreadable } from "../domain/snapshot-capture.js";
import { seatInventoryOf } from "./seat-inventory-of.js";
import type { NativeProcessLister } from "../domain/native-process-lineage.js";
import { restoreLeaseJudge } from "./restore-lease-judge.js";
import { fragmentRelaunchChecksRefusal } from "../domain/relaunch-checks.js";
import type { ShadowCapture } from "../domain/shadow-capture.js";
import { checkedInventoryCaptureOptions } from "../adapters/sqlite-inventory-capture-guard.js";
import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import { setOff } from "../domain/active-occupant.js";
import { existsSync } from "node:fs";
import { Hono } from "hono";
import { observeInventoryHandler, observeInventoryQuery } from "../middleware/request-phase.js";
import { type RigRepository } from "../domain/rig-repository.js";
import type { RigRecords } from "../domain/rig-records.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { EventBus } from "../domain/event-bus.js";
import { summarizeSnapshot, type SnapshotRepository } from "../domain/snapshot-repository.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import { projectRigToGraph, type InventoryOverlay, type CurrentQitemSummary } from "../domain/graph-projection.js";
import {
  attachAgentActivity,
  attachTerminalActivityAndWork,
} from "../domain/node-inventory.js";
import { projectionLane } from "../domain/projection-lane.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { createNodeHostEnvironment } from "../adapters/node-host-environment.js";
import { archiveRigRecord, broadcastOver, deleteRigRecord, rigRecordTransitionsOver, seatsRemovedWith, unarchiveRigRecord, type ArchivedRigReconciler, type RigDirectory, type RigStates } from "../domain/rig-record-lifecycle.js";
import type { AgentActivityStore } from "../domain/agent-activity-store.js";
import type { SeatActivityService } from "../domain/seat-activity-service.js";
import type { SeatStructuralActivityService } from "../domain/seat-structural-activity-service.js";
import { deriveRigAgentPresence, deriveRigLifecycleState, deriveRigLifecycleFromInventory } from "../domain/ps-projection.js";
import { buildRestorePlanPreview, previewSessionRows, predictedPlanRefusals, previewContinuity } from "../domain/restore-plan-preview.js";
import { freshOccupantRelations } from "../domain/fresh-occupant-relation.js";
import { composeRigStatus, type SeatLifecycleInput } from "../domain/rig-status-compose.js";
import { createRestoreCheckService } from "./restore-check.js";
import type { RuntimeAdapter } from "../domain/runtime-adapter.js";
import type { SeatStartupSpecReader } from "../domain/seat-startup-source.js";
import type { KernelBootTracker, KernelState } from "../domain/kernel-boot-tracker.js";
import type { RecoveryPlan } from "../domain/restore-check-service.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
import type { TranscriptStore } from "../domain/transcript-store.js";
import type { Pod } from "../domain/types.js";
import type { ExpansionPodFragment } from "../domain/rig-expansion-service.js";
import type { RigExpansionService } from "../domain/rig-expansion-service.js";
import type { PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import { convergeOp } from "../domain/topology-converge.js";
import type { SeatAdmission } from "../domain/seat-tasks/seat-admission.js";
import type { RigLifecycleService } from "../domain/rig-lifecycle-service.js";
import { rigAdviceHandle } from "../domain/rig-ref.js";
import { listRigEdges, RigEdgeService } from "../domain/rig-edge-service.js";
import { transportSenderSession } from "./require-sender-identity.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { LogicalId, logicalId as mintLogicalId } from "../domain/logical-id.js";
import { RigId, rigId as mintRigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";

export const rigsRoutes = new Hono();

// PL-019 item 5: read-side join helper. Returns map of
// destination_session → in-progress qitems (capped at MAX_QITEMS_PER_NODE
// per node), keyed by canonicalSessionName so the route can stitch into
// the InventoryOverlay. Body is excerpted to stay phone-friendly in
// tooltip / drawer surfaces (item 5's UI consumers).
const MAX_QITEMS_PER_NODE = 3;
const BODY_EXCERPT_MAX_CHARS = 80;

export function loadCurrentQitemsForSessions(
  items: Pick<QueueItems, "currentInProgressForSessions">,
  sessionNames: string[]
): Map<string, CurrentQitemSummary[]> {
  const out = new Map<string, CurrentQitemSummary[]>();
  for (const row of items.currentInProgressForSessions(sessionNames)) {
    const list = out.get(row.destinationSession) ?? [];
    if (list.length < MAX_QITEMS_PER_NODE) {
      list.push({
        qitemId: row.qitemId,
        bodyExcerpt: row.body.length > BODY_EXCERPT_MAX_CHARS
          ? `${row.body.slice(0, BODY_EXCERPT_MAX_CHARS)}…`
          : row.body,
        tier: row.tier,
      });
    }
    out.set(row.destinationSession, list);
  }
  return out;
}

/**
 * Dual-spelling read for an expansion member field. `rig up` reads ONLY the snake_case spelling
 * (the canonical RigSpec schema rejects any camelCase member key as unknown), so when both
 * spellings are present the snake_case value is the one that must reach the canonical validator:
 * a valid camelCase value must never shadow an invalid snake_case one. camelCase is an
 * expand-only alias consulted only when the snake_case key is absent.
 */
function readMemberSpelling(
  m: Record<string, unknown>,
  snake: string,
  camel: string,
): { present: boolean; value: unknown } {
  if (snake in m) return { present: true, value: m[snake] };
  if (camel in m) return { present: true, value: m[camel] };
  return { present: false, value: undefined };
}

function normalizeExpansionPodFragment(raw: Record<string, unknown>): ExpansionPodFragment | null {
  if (!raw || typeof raw !== "object") return null;
  const id = raw["id"];
  const label = raw["label"];
  const members = raw["members"];
  if (typeof id !== "string" || !Array.isArray(members)) return null;

  return {
    id,
    label: typeof label === "string" ? label : id,
    summary: typeof raw["summary"] === "string" ? raw["summary"] : undefined,
    members: members.map((member) => {
      const m = (member ?? {}) as Record<string, unknown>;
      // OPR.0.5.6.3 presence invariant: track KEY PRESENCE, not value shape —
      // any present sessionSource/session_source (null, primitive, mode-only,
      // ref:null, unknown mode, malformed ref fields) must reach the ONE
      // canonical validator; only a truly absent key stays absent (the
      // permission_policy R2 precedent, applied to session_source).
      const hasSessionSource = readMemberSpelling(m, "session_source", "sessionSource").present;
      const rawSessionSource: unknown = readMemberSpelling(m, "session_source", "sessionSource").value;
      let sessionSource: import("../domain/types.js").SessionSourceSpec | undefined;
      if (rawSessionSource !== undefined && rawSessionSource !== null && typeof rawSessionSource === "object") {
        const ss = rawSessionSource as Record<string, unknown>;
        const mode = ss["mode"];
        const ref = ss["ref"];
        if (ref !== null && typeof ref === "object") {
          const refRec = ref as Record<string, unknown>;
          const kind = refRec["kind"];
          if (mode === "fork" && (kind === "native_id" || kind === "artifact_path" || kind === "name" || kind === "last")) {
            const value = typeof refRec["value"] === "string" ? (refRec["value"] as string) : undefined;
            sessionSource = { mode: "fork", ref: { kind, ...(value !== undefined ? { value } : {}) } };
          } else if (mode === "rebuild" && kind === "artifact_set" && Array.isArray(refRec["value"])) {
            const paths: string[] = [];
            for (const p of refRec["value"] as unknown[]) {
              if (typeof p === "string" && p.trim() !== "") paths.push(p);
            }
            if (paths.length > 0) {
              sessionSource = { mode: "rebuild", ref: { kind: "artifact_set", value: paths } };
            }
          } else if (mode === "agent_image") {
            // OPR.0.5.6.3 repair: agent_image rides the ingress like fork/rebuild.
            // Valid v0 shape (image_name kind, non-empty string value, string|number
            // version) constructs typed with SCHEMA-PARITY String() coercion, exactly
            // like rigspec-schema.ts normalize (YAML `version: 3` arrives as a JSON
            // number; omitting it would recreate the silent-default defect).
            const versionRaw = refRec["version"];
            const validValue = kind === "image_name"
              && typeof refRec["value"] === "string" && refRec["value"].trim() !== "";
            const validVersion = versionRaw === undefined
              || typeof versionRaw === "string" || typeof versionRaw === "number";
            if (validValue && validVersion) {
              const version = versionRaw === undefined ? undefined : String(versionRaw);
              sessionSource = {
                mode: "agent_image",
                ref: { kind: "image_name", value: refRec["value"] as string, ...(version !== undefined ? { version } : {}) },
              };
            }
          }
        }
      }
      // Presence fallthrough: a present value that did not normalize to a valid
      // typed shape carries RAW so the canonical validator rejects it structurally
      // — never converted to absence.
      if (hasSessionSource && sessionSource === undefined) {
        sessionSource = rawSessionSource as import("../domain/types.js").SessionSourceSpec;
      }
      const agentRef = readMemberSpelling(m, "agent_ref", "agentRef");
      const codexConfigProfile = readMemberSpelling(m, "codex_config_profile", "codexConfigProfile");
      const restorePolicy = readMemberSpelling(m, "restore_policy", "restorePolicy");
      const permissionPolicy = readMemberSpelling(m, "permission_policy", "permissionPolicy");
      const remoteControl = readMemberSpelling(m, "remote_control", "remoteControl");
      const askInModal = readMemberSpelling(m, "ask_in_modal", "askInModal");
      const codeMode = readMemberSpelling(m, "code_mode", "codeMode");
      const claudeConfigDir = readMemberSpelling(m, "claude_config_dir", "claudeConfigDir");
      const starterRef = readMemberSpelling(m, "starter_ref", "starterRef");
      const compactionStrategy = readMemberSpelling(m, "compaction_strategy", "compactionStrategy");
      const mechanic = readMemberSpelling(m, "mechanic", "mechanic");
      const startup = readMemberSpelling(m, "startup", "startup");
      const mcpServers = readMemberSpelling(m, "mcp_servers", "mcp_servers");
      const pda = readMemberSpelling(m, "pda", "pda");
      const envPassthrough = readMemberSpelling(m, "env_passthrough", "envPassthrough");
      const modelOverrides = readMemberSpelling(m, "model_overrides", "modelOverrides");
      const pi = readMemberSpelling(m, "pi", "pi");
      return {
        id: typeof m["id"] === "string" ? m["id"] : "",
        runtime: typeof m["runtime"] === "string" ? m["runtime"] : "",
        // agent_ref / codex_config_profile / restore_policy: PRESENCE-preserving RAW carry like the other
        // dual-spelling fields -- a non-string (5, null, ...) must reach the canonical validator and
        // reject there as `rig up` does, never be erased to "absent" (the old string-only read).
        ...(agentRef.present ? { agentRef: agentRef.value } : {}),
        profile: typeof m["profile"] === "string" ? m["profile"] : undefined,
        ...(codexConfigProfile.present ? { codexConfigProfile: codexConfigProfile.value } : {}),
        cwd: typeof m["cwd"] === "string" ? m["cwd"] : undefined,
        model: typeof m["model"] === "string" ? m["model"] : undefined,
        // effort rides the ingress like model (a declared effort must never be silently dropped).
        // Non-string values stay absent here; the canonical RigSpec schema owns the advisory.
        effort: typeof m["effort"] === "string" ? m["effort"] : undefined,
        // R2 (4ac243c3): PRESERVE raw presence — a present-invalid value (null, number,
        // object, …) must reach the canonical RigSpec validator as-is and reject there;
        // only a truly ABSENT key stays absent. No route-local validation, no coercion.
        ...(permissionPolicy.present ? { permissionPolicy: permissionPolicy.value } : {}),
        // remote_control: raw presence is preserved (like permissionPolicy above); the canonical
        // RigSpec validator owns the boolean / claude-code-only check.
        ...(remoteControl.present ? { remoteControl: remoteControl.value } : {}),
        // ask_in_modal: raw presence preserved like remote_control; the canonical validator owns the checks.
        ...(askInModal.present ? { askInModal: askInModal.value } : {}),
        // code_mode: the same (workspaces-o9o.123).
        ...(codeMode.present ? { codeMode: codeMode.value } : {}),
        // claude_config_dir: raw presence preserved; the canonical validator owns the shape and runtime checks.
        ...(claudeConfigDir.present ? { claudeConfigDir: claudeConfigDir.value } : {}),
        ...(restorePolicy.present ? { restorePolicy: restorePolicy.value } : {}),
        // env_passthrough: PRESENCE-preserving RAW carry like remote_control; the canonical validator owns the
        // pi-only, list and name checks, so a present-invalid value rejects exactly as it does for `rig up`.
        ...(envPassthrough.present ? { envPassthrough: envPassthrough.value } : {}),
        // model_overrides (OF-270): PRESENCE-preserving RAW carry like env_passthrough; the canonical validator owns the checks.
        ...(modelOverrides.present ? { modelOverrides: modelOverrides.value } : {}),
        // pi (OF-279): PRESENCE-preserving RAW carry like model_overrides; the canonical validator owns the checks.
        ...(pi.present ? { pi: pi.value } : {}),
        label: typeof m["label"] === "string" ? m["label"] : undefined,
        // role / starter_ref: PRESENCE-preserving like permission_policy/remote_control above. A
        // present-invalid value (role "", 7, null; starter_ref {}, {name:""}, a string, null, []) must
        // reach the canonical RigSpec validator and reject there exactly as `rig up` does; only a
        // truly absent key is omitted. No route-local validation or coercion. Both spellings of
        // starter_ref: camelCase wins, as for every other dual-spelling field in this normalizer.
        ...("role" in m ? { role: m["role"] } : {}),
        ...(starterRef.present ? { starterRef: starterRef.value } : {}),
        // compaction_strategy / mechanic / startup: PRESENCE-preserving RAW carry (no route-local
        // validation). The canonical RigSpec validator owns the vocabulary, the canonical
        // seat@rig address shape and the startup-block shape, so a present-invalid value rejects
        // exactly as it does for `rig up`.
        ...(compactionStrategy.present ? { compactionStrategy: compactionStrategy.value } : {}),
        ...(mechanic.present ? { mechanic: mechanic.value } : {}),
        ...(startup.present ? { startup: startup.value } : {}),
        // mcp_servers: carried RAW so the expansion service refuses it by name instead of dropping it.
        ...(mcpServers.present ? { mcpServers: mcpServers.value } : {}),
        // Keep a retired block visible to validation so it is rejected instead of silently discarded.
        ...(pda.present ? { pda: pda.value } : {}),
        // Presence-governed, never truthiness: null/false/primitive raw values
        // must survive to canonical validation, not vanish at a truthy check.
        ...(hasSessionSource ? { sessionSource } : {}),
      };
    }),
    edges: Array.isArray(raw["edges"])
      ? raw["edges"].map((edge) => {
          const e = (edge ?? {}) as Record<string, unknown>;
          return {
            from: typeof e["from"] === "string" ? e["from"] : "",
            to: typeof e["to"] === "string" ? e["to"] : "",
            kind: typeof e["kind"] === "string" ? e["kind"] : "",
          };
        })
      : [],
  };
}

function getRepo(c: { get: (key: string) => unknown }): RigRepository {
  return c.get("rigRepo" as never) as RigRepository;
}

function getQueueRepo(c: { get: (key: string) => unknown }): QueueRepository | undefined {
  return c.get("queueRepo") as QueueRepository | undefined;
}

function getRigLifecycleService(c: { get: (key: string) => unknown }): RigLifecycleService | undefined {
  return c.get("rigLifecycleService" as never) as RigLifecycleService | undefined;
}

// GET /api/rigs/summary — MUST be registered before /:id to avoid Hono resolving "summary" as a rig ID
rigsRoutes.get("/summary", (c) => {
  const repo = getRepo(c);
  // OPR.0.3.3.19 - default excludes archived; ?includeArchived=true / ?archived=only opt in.
  const includeArchived = c.req.query("includeArchived") === "true";
  const archivedOnly = c.req.query("archived") === "only";
  // slice-04: the WHOLE response (summaries + scoped inventory fold + enrichment +
  // c.json) runs as ONE cooperative lane job shared with /api/ps, so a concurrent
  // burst yields the event loop between jobs and /healthz stays responsive. Only the
  // query flags are parsed before the lane.
  //   - The inventory fold is SCOPED to the rigs THIS request returns (default
  //     active-only; archived variants pass their archived rig-ids), so the per-node
  //     fold never widens to excluded rigs — one fleet startup + one restore scan.
  //   - Live per request; NO cache/staleness (getRigSummaries + fold read live db).
  return projectionLane.run(() => {
    const summaries = repo.getRigSummaries({ includeArchived, archivedOnly });
    const invByRig = seatInventoryOf(c).ofRigs(new Set(summaries.map((s) => s.id)));
    const enriched = summaries.map((s) => {
      const inventory = invByRig.get(s.id) ?? [];
      const lifecycleState = deriveRigLifecycleFromInventory(inventory);
      // Restore eligibility still accounts for every seat, including intentional stops.
      const restoreLifecycleState = deriveRigLifecycleState(inventory.map((entry) => entry.lifecycleState));
      // Presence is separate from lifecycle/attention, and uses this same inventory fold (workspaces-qtwx: an ended session is not live).
      const hasLiveAgents = deriveRigAgentPresence(inventory);
      // The summary row's times are StoredTime; the wire carries their stored text, in the same key positions (workspaces-yn3o.3).
      return { ...s, latestSnapshotAt: s.latestSnapshotAt?.text ?? null, archivedAt: s.archivedAt?.text ?? null, lifecycleState, restoreLifecycleState, hasLiveAgents };
    });
    return c.json(enriched);
  });
});

// OPR.0.4.3.22 — GET /api/rigs/:id/status — the composed rig-status object.
// A pure FOLD (composeRigStatus) of four SHIPPED signals: ps-lifecycle +
// restore-plan (read-only forecast) + restore-check readiness + kernel-status
// (kernel rig only). Status is NEVER inferred from pane text or daemon /healthz;
// `src[]` carries the composed provenance (the non-inference contract). The fold
// preserves per-seat truth — a rig never globally flips to fresh (the LOCK).
rigsRoutes.get("/:id/status", async (c) => {
  const repo = getRepo(c);
  const rig = repo.getRig(mintRigId(c.req.param("id")));
  if (!rig) return c.json({ error: `Rig "${c.req.param("id")}" not found` }, 404);

  const snapshotRepo = c.get("snapshotRepo" as never) as SnapshotRepository;
  const snapshot = snapshotRepo.findLatestRestoreUsable(rig.rig.id) ?? null;
  // Read-only per-seat forecast (mutated:false) — the restore-plan signal.
  const plan = buildRestorePlanPreview(rig, snapshot, previewSessionRows((c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords, rig, snapshot), undefined, Date.now(), freshOccupantRelations((c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords.currentGenerationsOfRig(rig.rig.id), (c.get("eventBus" as never) as EventBus).eventLog, rig.rig.id), new Map(), previewContinuity(c.get("continuityStates" as never) as ContinuityStates, rig), rigAdviceHandle(repo, rig.rig.id, rig.rig.name), restoreLeaseJudge(c, rig.rig.name));

  // ps-lifecycle — per-node lifecycleState (never from pane text).
  const nodes: SeatLifecycleInput[] = seatInventoryOf(c).ofRig(rig.rig.id).map((e) => ({
    logicalId: e.logicalId,
    runtime: e.runtime,
    lifecycleState: e.lifecycleState,
  }));

  // restore-check readiness — the RecoveryPlan status. Defensive: a probe throw
  // contributes nothing (fold still reads plan + lifecycle) rather than 500-ing.
  let recovery: RecoveryPlan | null = null;
  try {
    recovery = (await createRestoreCheckService(repo, (c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords, seatInventoryOf(c), snapshotRepo, (c.get("eventBus" as never) as EventBus).eventLog, c.get("tmuxAdapter" as never) as TmuxAdapter | undefined, {
      runtimeAdapters: (c.get("runtimeAdapters" as never) as Record<string, RuntimeAdapter> | undefined) ?? {},
      specReader: (c.get("podInstantiator" as never) as SeatStartupSpecReader | undefined) ?? null,
      listProcesses: c.get("listProcesses" as never) as NativeProcessLister | undefined,
      sessionRecords: c.get("sessionRecords" as never) as SessionRecords | undefined,
      startupStore: c.get("startupReadPorts" as never) as import("../domain/seat-startup-records.js").StartupReadPorts,
      continuityStates: c.get("continuityStates" as never) as ContinuityStates,
      queueItems: getQueueRepo(c)?.itemReads,
    })
      .checkWithLiveness({ rig: rig.rig.name, noQueue: true, noHooks: true, recoveryOnly: true }))
      .recovery;
  } catch {
    recovery = null;
  }

  // kernel-status — folded ONLY for the kernel rig, from the boot tracker.
  // NEVER inferred from daemon /healthz (guard 4).
  const isKernel = rig.rig.name === "kernel";
  let kernelState: KernelState | null = null;
  if (isKernel) {
    const tracker = c.get("kernelBootTracker" as never) as KernelBootTracker | undefined;
    kernelState = tracker ? tracker.getStatus().kernelState : null;
  }

  return c.json(
    composeRigStatus({ rigId: rig.rig.id, rigName: rig.rig.name, isKernel, nodes, plan, recovery, kernelState }),
  );
});

// OPR.0.4.3.22 — POST /api/rigs/:id/launch-plan — the READ-ONLY per-seat plan.
// The launch/recovery modal fetches this BEFORE any mutation. This route NEVER
// restores, creates/kills/replaces/resumes a session, writes a projection, or
// captures a snapshot — it only forecasts (buildRestorePlanPreview, mutated:false).
// Optional freshLogicalIds forecasts the fresh-primed plan for an explicit fresh
// choice (the LOCK: fresh is only ever a per-seat list, never a global flip).
rigsRoutes.post("/:id/launch-plan", async (c) => {
  const repo = getRepo(c);
  const rig = repo.getRig(mintRigId(c.req.param("id")));
  if (!rig) return c.json({ error: `Rig "${c.req.param("id")}" not found` }, 404);

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const freshLogicalIds = Array.isArray(body["freshLogicalIds"])
    ? (body["freshLogicalIds"] as unknown[]).filter((v): v is string => typeof v === "string").map((v) => mintLogicalId(v))
    : undefined;

  const snapshotRepo = c.get("snapshotRepo" as never) as SnapshotRepository;
  const snapshot = snapshotRepo.findLatestRestoreUsable(rig.rig.id) ?? null;
  // a2 (OF-171 sibling): a listed seat restore would refuse is named here too.
  const { refusals, refusalPredictionError } = await planRefusals(c, repo, rig, snapshot, freshLogicalIds);
  return c.json({
    ...buildRestorePlanPreview(rig, snapshot, previewSessionRows((c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords, rig, snapshot), freshLogicalIds, Date.now(), freshOccupantRelations((c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords.currentGenerationsOfRig(rig.rig.id), (c.get("eventBus" as never) as EventBus).eventLog, rig.rig.id), refusals, previewContinuity(c.get("continuityStates" as never) as ContinuityStates, rig), rigAdviceHandle(repo, rig.rig.id, rig.rig.name), restoreLeaseJudge(c, rig.rig.name)),
    ...(refusalPredictionError ? { refusalPredictionError } : {}),
  }, 200);
});

/** OF-171: the listed (--fresh) seats a restore with the default startup source would refuse, by logical id, asked of the
 *  function restore calls (predictedPlanRefusals). A prediction that throws is reported, never read as "nothing refused". */
async function planRefusals(
  c: { get: (key: string) => unknown },
  repo: RigRepository,
  rig: NonNullable<ReturnType<RigRepository["getRig"]>>,
  snapshot: Parameters<typeof predictedPlanRefusals>[2],
  freshLogicalIds: LogicalId[] | undefined,
): Promise<{ refusals: Map<string, string>; refusalPredictionError?: string }> {
  try {
    return { refusals: await predictedPlanRefusals(
      {
        startupRecords: (c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts).startupRecords, rigNames: (c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts).rigNames, rigRepo: repo, specReader: (c.get("podInstantiator") as SeatStartupSpecReader | undefined) ?? null,
        runtimeAdapters: (c.get("runtimeAdapters") as Record<string, RuntimeAdapter> | undefined) ?? {}, exists: existsSync,
      },
      rig, snapshot, freshLogicalIds, "spec",
    ) };
  } catch (err) {
    return { refusals: new Map(), refusalPredictionError: err instanceof Error ? err.message : String(err) };
  }
}

rigsRoutes.post("/", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const name = body["name"];
  if (!name || typeof name !== "string") {
    return c.json({ error: "name is required" }, 400);
  }
  const rig = getRepo(c).createRig(name);
  return c.json(rig, 201);
});

rigsRoutes.get("/", observeInventoryHandler, (c) => {
  // OPR.0.3.3.19 - default excludes archived; ?includeArchived=true / ?archived=only opt in.
  const includeArchived = c.req.query("includeArchived") === "true";
  const archivedOnly = c.req.query("archived") === "only";
  const rigs = getRepo(c).listRigs({ includeArchived, archivedOnly }, observeInventoryQuery(c));
  return c.json(rigs);
});

rigsRoutes.get("/:id", (c) => {
  const rig = getRepo(c).getRig(mintRigId(c.req.param("id")));
  if (!rig) {
    return c.json({ error: "rig not found" }, 404);
  }
  return c.json(rig);
});

rigsRoutes.get("/:id/graph", async (c) => {
  const rig = getRepo(c).getRig(mintRigId(c.req.param("id")));
  if (!rig) {
    return c.json({ error: "rig not found" }, 404);
  }
  const queueItems = getQueueRepo(c)?.itemReads;
  if (!queueItems) return c.json({ error: "queue_store_unavailable" }, 503);
  try { queueItems.assertStoreQueryable(); } catch { return c.json({ error: "queue_store_unavailable" }, 503); }
  const rigId = mintRigId(c.req.param("id"));
  const sessions = (c.get("sessionRecords" as never) as SessionRecords).sessionsOfRig(rigId);
  // Overlay inventory data for enriched graph fields.
  const ctxStore = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore | undefined;
  const inventory = ctxStore
    ? seatInventoryOf(c).ofRigWithContext(rigId, ctxStore, transcriptStore)
    : seatInventoryOf(c).ofRig(rigId);

  // PL-019 item 4: enrich inventory with agentActivity at graph-payload time
  // so UI consumers receive activity in a single fetch (no separate
  // /api/rigs/:id/nodes round-trip just to color the topology dots).
  const tmuxAdapter = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
  const agentActivityStore = c.get("agentActivityStore" as never) as AgentActivityStore | undefined;
  // OPR.0.4.3 healthz-wedge amplification fix: cheap by default (no per-node tmux
  // capture) — the 30s topology poll colors dots from the snapshot (running/idle) +
  // hook activity; ?full=true opts into the per-node needs_input capture.
  const graphFull = c.req.query("full") === "true";
  const seatStructuralActivityService = c.get("seatStructuralActivityService" as never) as SeatStructuralActivityService | undefined;
  // ACTIVITY D1+D2 — resolved BEFORE attachAgentActivity now, because the ACTIVITY ladder reads the
  // same motion observation the TERMINAL column reads. Order matters only for this declaration.
  //
  // Sharing that observation does NOT collapse the slice-15 non-inference contract, which is between
  // `terminalActive` and `hasAssignedWork` — ACTIVITY still reads no queue/assignment state. And the
  // two surfaces can legitimately disagree: ACTIVITY re-ages the raw timestamp at read time while
  // TERMINAL projects the poll-time boolean (see the sessions route for why that gap is the
  // stale-cache protection rather than an inconsistency).
  const seatActivityService = c.get("seatActivityService" as never) as SeatActivityService | undefined;
  const inventoryWithActivityOnly = tmuxAdapter
    ? await attachAgentActivity(inventory, { ...checkedInventoryCaptureOptions(c.get("sessionRecords" as never) as SessionRecords, c.get("shadowCapture" as never) as ShadowCapture | undefined, getRepo(c)), tmuxAdapter, host: createNodeHostEnvironment(() => tmuxAdapter.hostKind), activityStore: agentActivityStore, structuralActivity: seatStructuralActivityService, seatActivity: seatActivityService, captureFallback: graphFull, paneComposerParsers: seatStructuralActivityService?.paneComposerParsers })
    : inventory;
  const inventoryWithActivity = attachTerminalActivityAndWork(inventoryWithActivityOnly, {
    assignedWork: () => seatInventoryOf(c).assignedWorkBySession(),
    seatActivity: seatActivityService,
  });

  // PL-019 item 5: read-side join for active-qitem enrichment. Cheap by
  // virtue of the existing idx_queue_items_destination_state index. The
  // helper is exported so it can be unit-tested without spinning up the
  // full route stack.
  const currentQitemsBySession = loadCurrentQitemsForSessions(
    queueItems,
    inventoryWithActivity
      .map((n) => n.canonicalSessionName)
      .filter((s): s is SessionName => Boolean(s))
  );

  const pods = (c.get("eventBus" as never) as EventBus).db
    .prepare("SELECT id, rig_id, namespace, label, summary, continuity_policy_json, created_at FROM pods WHERE rig_id = ? ORDER BY created_at")
    .all(rigId) as Array<{ id: string; rig_id: RigId; namespace: string; label: string; summary: string | null; continuity_policy_json: string | null; created_at: string }>;
  const overlay: InventoryOverlay[] = inventoryWithActivity.map((n) => ({
    logicalId: n.logicalId,
    sessionStatus: n.sessionStatus,
    startupStatus: n.startupStatus,
    storedStartupStatus: n.storedStartupStatus ?? null,
    canonicalSessionName: n.canonicalSessionName,
    restoreOutcome: n.restoreOutcome,
    oriented: n.oriented,
    contextUsedPercentage: n.contextUsage?.usedPercentage ?? null,
    contextFresh: n.contextUsage?.fresh ?? false,
    contextAvailability: n.contextUsage?.availability ?? "unknown",
    contextTotalInputTokens: n.contextUsage?.totalInputTokens ?? null,
    contextTotalOutputTokens: n.contextUsage?.totalOutputTokens ?? null,
    agentActivity: n.agentActivity ?? null,
    currentQitems: n.canonicalSessionName
      ? currentQitemsBySession.get(n.canonicalSessionName) ?? []
      : [],
    terminalActive: n.terminalActive,
    hasAssignedWork: n.hasAssignedWork ?? false,
    assignedWorkCount: n.assignedWorkCount ?? 0,
    pendingWorkCount: n.pendingWorkCount ?? 0,
    inProgressWorkCount: n.inProgressWorkCount ?? 0,
    blockedWorkCount: n.blockedWorkCount ?? 0,
    identityVerdict: n.identityVerdict ?? null,
    // workspaces-fmfe (verify-qa): a held seat's reason, which the graph draws as ◐ like the node route's table
    heldReason: n.heldReason ?? null,
    // workspaces-wu6q: the status the node route decided, so the graph draws it instead of a reader re-deriving it
    seatStatus: n.seatStatus ?? null,
  }));
  const projectedPods: Pod[] = pods.map((pod) => ({
    id: pod.id,
    rigId: pod.rig_id,
    namespace: pod.namespace,
    label: pod.label,
    summary: pod.summary,
    continuityPolicyJson: pod.continuity_policy_json,
    createdAt: timeTextOf(pod.created_at),
  }));
  return c.json(projectRigToGraph({ ...rig, sessions, pods: projectedPods }, overlay));
});

// The rig record transitions (delete, archive, unarchive) are domain/rig-record-lifecycle.ts's; this file is their HTTP adapter: the ports over
// the repository and the event bus, the request fields, the statuses and the words.
function recordPorts(c: { get: (key: string) => unknown }) {
  const repo = getRepo(c);
  const eventBus = c.get("eventBus") as EventBus;
  const rigs: RigDirectory = { find: (id) => { const rig = repo.getRig(id); return rig ? { name: rig.rig.name } : null; } };
  const states: RigStates = { seats: (id) => seatInventoryOf(c).ofRig(id) };
  // Archive, unarchive and delete are the RigRecords port's. Where the daemon did not wire it they answer 503 (see the two routes), never a silent no-op.
  const rigRecords = c.get("rigRecords") as RigRecords | undefined;
  const transitions = rigRecords ? rigRecordTransitionsOver(rigRecords) : null;
  const broadcast = broadcastOver(eventBus);
  const simulators = c.get("simulatorLifecycle") as import("../domain/simulator-lifecycle.js").SimulatorLifecycle | undefined;
  // pocg.9.20: the reconciler is the composition root's (AppDeps.archivedRigReconciler), never built here from a db handle.
  const reconciler = c.get("archivedRigReconciler") as ArchivedRigReconciler;
  return { rigs, states, transitions, broadcast, simulators, reconciler };
}

rigsRoutes.delete("/:id", async (c) => {
  const rigId = mintRigId(c.req.param("id"));
  const rig = getRepo(c).getRig(rigId);
  // Only delete if the rig exists
  if (!rig) {
    return c.body(null, 204);
  }
  // OF-208: the seats are read before the delete, and BEFORE the guard wait (a seat added while waiting is not this delete's to erase); a failed
  // read is not inside the try, so it answers the app's own 500 as it always did.
  const { transitions, ...ports } = recordPorts(c);
  if (!transitions) return c.json({ error: "rig records unavailable" }, 503);
  const removedSeats = seatsRemovedWith(ports.simulators, rigId);
  try {
    const remove = () => {
      deleteRigRecord({ ...ports, transitions }, rigId, removedSeats);
      return Promise.resolve(c.body(null, 204));
    };
    const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
    return guard ? await guard.lifecycle(rig.nodes.map(node => node.id), remove) : await remove();
  } catch (err) {
    if (err instanceof DeliveryGuardError) throw err;
    return c.json({ error: "delete failed" }, 500);
  }
});

// OPR.0.3.3.19 - POST /api/rigs/:id/archive - soft, reversible archive (NOT delete).
// The rigs row + topology rows + snapshots are RETAINED; only `archived_at` is set.
rigsRoutes.post("/:id/archive", async (c) => {
  const rigId = mintRigId(c.req.param("id"));
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const ports = recordPorts(c);
  if (!ports.transitions) return c.json({ error: "rig records unavailable" }, 503);
  const outcome = await archiveRigRecord({ ...ports, transitions: ports.transitions }, rigId, { force: body["force"] === true });
  switch (outcome.kind) {
    case "not_found": return c.json({ error: "rig not found" }, 404);
    case "live_rig": return c.json({
      error: {
        fact: `Rig '${outcome.rigName}' is ${outcome.lifecycleState} (it has live sessions).`,
        consequence: "Archiving it would hide a rig with running seats from the default view.",
        action: `Stop it first ('rig down ${rigId}'), or re-run with --force to archive anyway.`,
      },
    }, 409);
    case "notify_failed": return c.json({ error: "archive failed" }, 500);
    case "archived": return c.json({ ok: true, rigId, archived: outcome.changed });
  }
});

// OPR.0.3.3.19 - POST /api/rigs/:id/unarchive - reverse the archive flag.
rigsRoutes.post("/:id/unarchive", (c) => {
  const rigId = mintRigId(c.req.param("id"));
  const ports = recordPorts(c);
  if (!ports.transitions) return c.json({ error: "rig records unavailable" }, 503);
  const outcome = unarchiveRigRecord({ ...ports, transitions: ports.transitions }, rigId);
  switch (outcome.kind) {
    case "not_found": return c.json({ error: "rig not found" }, 404);
    case "unarchived": return c.json({ ok: true, rigId, unarchived: outcome.changed });
  }
});

// POST /api/rigs/:id/release — non-destructive release of claimed sessions
rigsRoutes.post("/:id/release", async (c) => {
  const rigId = mintRigId(c.req.param("id")!);
  const rigLifecycleService = getRigLifecycleService(c);
  if (!rigLifecycleService) {
    return c.json({ error: "Rig lifecycle service not available" }, 500);
  }

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await rigLifecycleService.releaseRig(rigId, {
    delete: body["delete"] === true,
  });

  if (result.ok) {
    return c.json(result, result.status === "partial" ? 207 : 200);
  }

  switch (result.code) {
    case "rig_not_found":
      return c.json(result, 404);
    case "contains_launched_nodes":
      return c.json(result, 409);
    default:
      return c.json(result, 500);
  }
});

// POST /api/rigs/:id/up — power-on an existing rig from its latest restore-usable snapshot
// L3b: prefers `auto-pre-down` when present but falls back to the latest manual
// snapshot whose structural metadata satisfies pre-validation. Echoes
// `snapshotKind` so operators see which snapshot was used.
rigsRoutes.post("/:id/up", async (c) => {
  const rigId = mintRigId(c.req.param("id")!);
  const repo = getRepo(c);
  const rig = repo.getRig(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);

  // OPR.0.3.4.4 — this independent Explorer restore route previously parsed
  // NO body, so plan:true was silently ignored and the route always mutated.
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const plan = body["plan"] === true;
  // OPR.0.3.4.1 — thread freshLogicalIds so the id-based route supports
  // the awaiting-decision fresh-prime retry (operation B).
  const freshLogicalIds = Array.isArray(body["freshLogicalIds"])
    ? (body["freshLogicalIds"] as unknown[]).filter((v): v is string => typeof v === "string").map((v) => mintLogicalId(v))
    : undefined;

  const snapshotRepo = c.get("snapshotRepo" as never) as SnapshotRepository;
  const snapshotCapture = c.get("snapshotCapture" as never) as SnapshotCapture;
  const rehydrate: StartupReadPorts["rehydrateSnapshotFacts"] = c.get("startupReadPorts").rehydrateSnapshotFacts;
  const automaticSelection = snapshotRepo.selectRestoreUsable(rigId);
  let snapshot = automaticSelection.ok ? automaticSelection.snapshot : null;
  let snapshotSelection = automaticSelection.ok ? automaticSelection.selection : undefined;
  let staleSnapshot = false;
  if (snapshot && !matchesSnapshotOccupants(rehydrate,  (c.get("eventBus" as never) as EventBus).eventLog, rig, snapshot, (c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords)) {
    snapshot = null;
    snapshotSelection = undefined;
    staleSnapshot = true;
  }
  let capturedCurrentState = false;
  // OF-36 Q1: what the auto-rehydrate capture could not copy (a seat whose saved startup context is not JSON).
  let captureWarnings: string[] = [];
  if (!snapshot) {
    const eligibility = assessRehydrateState(rehydrate,  (c.get("eventBus" as never) as EventBus).eventLog, rig, (c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords);
    if (!eligibility.ok) {
      return c.json({
        error: `Rig "${rig.rig.name}" exists but ${staleSnapshot ? "its restore snapshots name an older occupant" : "has no restore-usable snapshot"} and current DB state is insufficient for rehydrate. Start fresh with ${setOff("rig up <spec-path>")}.`,
        code: "no_snapshot",
        blockers: eligibility.blockers,
      }, 404);
    }
  }

  // OPR.0.3.4.4 — read-only plan gate BEFORE the auto-rehydrate capture
  // (the capture is itself a mutation) and before restoreOrch.restore().
  if (plan) {
    // OF-171: the plan forecasts the --fresh list this route restores with, and names a listed seat restore would refuse
    // (as POST /api/up does). This route restores with the default startup source.
    const { refusals, refusalPredictionError } = await planRefusals(c, repo, rig, snapshot ?? null, freshLogicalIds);
    return c.json({
      ...buildRestorePlanPreview(rig, snapshot ?? null, previewSessionRows((c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords, rig, snapshot ?? null), freshLogicalIds, Date.now(), freshOccupantRelations((c.get("sessionRegistry" as never) as SessionRegistry).sessionRecords.currentGenerationsOfRig(rig.rig.id), (c.get("eventBus" as never) as EventBus).eventLog, rig.rig.id), refusals, previewContinuity(c.get("continuityStates" as never) as ContinuityStates, rig), rigAdviceHandle(repo, rig.rig.id, rig.rig.name), restoreLeaseJudge(c, rig.rig.name)),
      ...(refusalPredictionError ? { refusalPredictionError } : {}),
    }, 200);
  }

  if (!snapshot) {
    const captured = captureSkippingUnreadable(snapshotCapture, rigId, "auto-rehydrate");
    snapshot = captured.snapshot;
    captureWarnings = captured.warnings;
    snapshotSelection = {
      ...summarizeSnapshot(snapshot),
      mode: "automatic",
      rationale: "automatic rehydrate captured current eligible state because no current-occupant snapshot was usable",
      newerUsableAlternative: null,
    };
    capturedCurrentState = true;
  }

  const restoreOrch = c.get("restoreOrchestrator" as never) as RestoreOrchestrator | undefined;
  if (!restoreOrch) {
    return c.json({ error: "Restore orchestrator not available" }, 500);
  }

  const adapters = c.get("runtimeAdapters" as never) as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined;
  const fs = await import("node:fs");
  const result = await restoreOrch.restore(snapshot.id, {
    adapters: adapters ?? {},
    fsOps: { exists: (p: string) => fs.existsSync(p) },
    freshLogicalIds,
    snapshotSelection,
  });
  if (!result.ok) {
    if (result.code === "pre_restore_validation_failed") {
      return c.json({
        status: "not_attempted",
        rigId,
        rigName: rig.rig.name,
        error: result.message,
        code: result.code,
        snapshotKind: snapshot.kind,
        ...result.result,
        remediation: result.result.blockers?.map((blocker) => blocker.remediation) ?? [],
        warnings: [...captureWarnings, ...(result.result.warnings ?? [])],
      }, 409);
    }
    return c.json({ error: result.message, code: result.code, ...(captureWarnings.length > 0 ? { warnings: captureWarnings } : {}) }, result.code === "rig_not_stopped" || result.code === "saved_row_damaged" ? 409 : 400);
  }

  // Compute attach command from first running/resumed node (same logic as /api/up)
  const inventory = seatInventoryOf(c).ofRig(rigId);
  const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
  const attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;

  return c.json({
    status: "restored",
    rigId,
    rigName: rig.rig.name,
    snapshotId: snapshot.id,
    snapshotKind: snapshot.kind,
    rigResult: result.result.rigResult,
    nodes: result.result.nodes,
    warnings: capturedCurrentState
      ? [staleSnapshot
          ? "Existing restore snapshots named an older occupant; captured current DB state as auto-rehydrate snapshot for reboot recovery."
          : "No restore-usable snapshot existed; captured current DB state as auto-rehydrate snapshot for reboot recovery.", ...captureWarnings, ...result.result.warnings]
      : result.result.warnings,
    attachCommand,
  }, 200);
});

// POST /api/rigs/:rigId/expand — dynamic rig expansion
rigsRoutes.post("/:rigId/expand", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const expansionService = c.get("rigExpansionService" as never) as RigExpansionService | undefined;
  if (!expansionService) {
    return c.json({ error: "Expansion service not available" }, 500);
  }

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  // workspaces-o9o.64: relaunch_checks are read from the recorded spec only; the normalizer would drop them, so refuse them first.
  const relaunchRefusal = fragmentRelaunchChecksRefusal(((body["pod"] ?? {}) as Record<string, unknown>)["members"], "expansion");
  if (relaunchRefusal) return c.json({ ok: false, code: "validation_failed", error: relaunchRefusal }, 400);
  const pod = normalizeExpansionPodFragment((body["pod"] ?? {}) as Record<string, unknown>);
  if (!pod) {
    return c.json({ error: "pod is required with id and members[]" }, 400);
  }

  const crossPodEdges = Array.isArray(body["crossPodEdges"]) ? body["crossPodEdges"] as Array<{ from: string; to: string; kind: string }> : undefined;
  const rigRoot = typeof body["rigRoot"] === "string" ? body["rigRoot"] : undefined;

  const result = await expansionService.expand({ rigId, pod, crossPodEdges, rigRoot, ...("task" in body ? { task: body["task"] } : {}) });

  if (!result.ok) {
    switch (result.code) {
      case "rig_not_found":
      case "target_rig_not_found":
        return c.json(result, 404);
      case "materialize_conflict":
      case "task_not_open":
        return c.json(result, 409);
      case "validation_failed":
      case "preflight_failed":
      case "task_required":
        return c.json(result, 400);
      case "task_unknown":
        return c.json(result, 503);
      default:
        return c.json(result, 500);
    }
  }

  const httpStatus = result.status === "ok" ? 201 : 207;
  return c.json(result, httpStatus);
});

// POST /api/rigs/:rigId/pods/:podNamespace/members — add a single member to an
// EXISTING pod (OPR.0.3.3.24, the add_member converge op). Imperative sugar over
// the converge interface; identity-migration-free. The member fragment uses the
// spec snake_case field names (id, runtime, agent_ref, profile, cwd, ...).
rigsRoutes.post("/:rigId/pods/:podNamespace/members", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const podNamespace = c.req.param("podNamespace")!;
  const podInstantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
  if (!podInstantiator) {
    return c.json({ error: "Pod instantiator not available" }, 500);
  }

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const member = body["member"];
  if (!member || typeof member !== "object" || Array.isArray(member)) {
    return c.json({ error: "member is required (a member fragment with id, runtime, agent_ref)" }, 400);
  }
  // workspaces-o9o.64: as expansion: relaunch_checks are read from the recorded spec only, so a member added here cannot carry them.
  const relaunchRefusal = fragmentRelaunchChecksRefusal(member, "adding a member");
  if (relaunchRefusal) return c.json({ ok: false, code: "validation_failed", errors: [relaunchRefusal] }, 400);
  const rigRoot = typeof body["rigRoot"] === "string" ? body["rigRoot"] : ".";
  // Optional pod-local edges (from/to are member ids within the pod). Carried
  // through to the converge op so declared topology intent is not dropped; the
  // domain validates kinds + resolves endpoints + persists them (no edge-runtime
  // behavior yet). A PRESENT-but-non-array edges field is rejected honestly,
  // never silently treated as absent (governance FM2 no-silent-drop).
  const rawEdges = body["edges"];
  if (rawEdges !== undefined && rawEdges !== null && !Array.isArray(rawEdges)) {
    return c.json({ ok: false, code: "validation_failed", errors: ["edges: must be an array of { from, to, kind }"] }, 400);
  }
  const edges = Array.isArray(rawEdges)
    ? (rawEdges as Array<{ from: string; to: string; kind: string }>)
    : undefined;

  // Optional rig culture file for the added seat (`rig add --culture`). A PRESENT value that is not a
  // non-empty string is rejected, never silently treated as absent.
  const rawCulture = body["cultureFile"];
  if (rawCulture !== undefined && (typeof rawCulture !== "string" || rawCulture.trim() === "")) {
    return c.json({ ok: false, code: "validation_failed", errors: ["cultureFile: must be a non-empty string (a path to the rig's culture file)"] }, 400);
  }

  // workspaces-gy8r: the task the seat is added for (`rig add --task`). Passed as sent; the converge op's admission gate checks it.
  const seatAdmission = c.get("seatAdmission" as never) as SeatAdmission | undefined;
  const converged = await convergeOp(
    { instantiator: podInstantiator, ...(seatAdmission ? { seatAdmission } : {}) },
    rigId,
    { kind: "add_member", pod: podNamespace, member: member as Record<string, unknown>, edges, ...(rawCulture !== undefined ? { cultureFile: rawCulture } : {}), task: body["task"] },
    rigRoot,
  );
  // This route is the add_member sugar over the converge interface.
  if (converged.kind !== "add_member" || !converged.supported) {
    return c.json({ error: "Unexpected converge result for add_member" }, 500);
  }
  const outcome = converged.outcome;

  if (!outcome.ok) {
    switch (outcome.code) {
      case "rig_not_found":
      case "pod_not_found":
        return c.json(outcome, 404);
      case "member_conflict":
      case "task_not_open":
        return c.json(outcome, 409);
      case "edge_unresolved":
      case "validation_failed":
      case "preflight_failed":
      case "task_required":
        return c.json(outcome, 400);
      case "task_unknown":
        return c.json(outcome, 503);
      default:
        return c.json(outcome, 500);
    }
  }

  // 201 created. The node may still be failed/attention_required at launch; that
  // is carried in outcome.result.node.status (mirrors expand's per-node status).
  return c.json(outcome, 201);
});

// GET/POST /api/rigs/:rigId/edges - read or add one edge between existing seats (`rig edge list|add`). Same posture as the
// other rig mutations (add_member, node removal): the /api browser boundary, and the actor from the transport identity when
// present else the body's operator. The write and its rig.edge_added audit event are one transaction (RigEdgeService).
// pocg.9.20: the service is the composition root's (AppDeps.rigEdges), built once with its own same-connection guard.
function edgeService(c: { get: (key: string) => unknown }): RigEdgeService {
  return c.get("rigEdges") as RigEdgeService;
}

rigsRoutes.get("/:rigId/edges", (c) => {
  const result = listRigEdges(getRepo(c), mintRigId(c.req.param("rigId")!));
  return c.json(result, result.ok ? 200 : 404);
});

rigsRoutes.post("/:rigId/edges", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const service = edgeService(c);
  const result = service.add({
    rigId: mintRigId(c.req.param("rigId")!), from: body["from"], to: body["to"], kind: body["kind"],
    reason: str(body["reason"]), operator: transportSenderSession(c) ?? str(body["operator"]),
  });
  if (result.ok) return c.json(result, result.created ? 201 : 200);
  return c.json(result, result.code === "rig_not_found" || result.code === "node_not_found" ? 404
    : result.code === "would_cycle" ? 409 : 400);
});

// DELETE /api/rigs/:rigId/pods/:podRef
rigsRoutes.delete("/:rigId/pods/:podRef", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const podRef = c.req.param("podRef")!;
  const fallbackDestination = c.req.query("fallback");
  const lifecycleService = c.get("rigLifecycleService" as never) as RigLifecycleService | undefined;
  if (!lifecycleService) {
    return c.json({ error: "Lifecycle service not available" }, 500);
  }

  const result = await lifecycleService.shrinkPod(rigId, podRef, { fallbackDestination });
  if (!result.ok) {
    const status = result.code === "rig_not_found" ? 404
      : result.code === "pod_not_found" ? 404
      : result.code === "active_qitems" ? 409
      : result.code === "fallback_not_running" ? 409
      : result.code === "fallback_in_target" ? 409
      : result.code === "kill_failed" ? 409
      : 500;
    return c.json(result, status);
  }

  return c.json(result, result.status === "ok" ? 200 : 207);
});
