import { matchesSnapshotOccupants, assessRehydrateState } from "../domain/rehydrate-eligibility.js";
import type { ContinuityStates } from "../domain/continuity-states.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { captureSkippingUnreadable } from "../domain/snapshot-capture.js";
import { seatInventoryOf } from "./seat-inventory-of.js";
import { leaseJudgeOf } from "./restore-lease-judge.js";
import nodePath from "node:path";
import { Hono } from "hono";
import { bootstrapFailureResponse } from "./bootstrap-failure-response.js";
import type { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import type { BootstrapRepository } from "../domain/bootstrap-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import type { UpCommandRouter } from "../domain/up-command-router.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { summarizeSnapshot, type SnapshotRepository } from "../domain/snapshot-repository.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import { STARTUP_FROM_FORMS, parseStartupFrom, type StartupFrom } from "../domain/seat-startup-source.js";
import { existsSync } from "node:fs";
import { buildRestorePlanPreview, previewSessionRows, predictedPlanRefusals, previewContinuity } from "../domain/restore-plan-preview.js";
import { nodeCwdFs } from "../adapters/node-cwd-fs.js";
import type { SeatStartupSpecReader } from "../domain/seat-startup-source.js";
import { freshOccupantRelations } from "../domain/fresh-occupant-relation.js";
import { loadTopologyManifest } from "../domain/topology/topology-manifest.js";
import { nodeTopologyManifestFiles } from "../adapters/node-topology-manifest-files.js";
import { MultiRigLauncher } from "../domain/topology/multi-rig-launcher.js";
import { remoteUpLeaf } from "../domain/topology/remote-up-leaf.js";
import { loadHostRegistry } from "../domain/hosts/hosts-registry-reader.js";
import type { HttpHostEntry } from "../domain/hosts/hosts-registry-reader.js";
import { nodeCredentialFileReader } from "../adapters/node-credential-file-reader.js";
import { nodeRemoteDaemonClient } from "../adapters/remote-daemon-http.js";
import { hcAttachCommand, tmuxAttachCommand } from "../adapters/tmux-server.js";
import { rigAdviceHandle } from "../domain/rig-ref.js";
import { setOff } from "../domain/running-name-guard.js";
import { shellWord } from "../domain/active-occupant.js";
import { LogicalId, logicalId as mintLogicalId } from "../domain/logical-id.js";
import { RigId } from "../domain/rig-id.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import type { DeclaredConfigurationChoice } from "../domain/declared-configuration.js";

export const upRoutes = new Hono();

/**
 * OPR.0.3.2.CT — assemble the 3-part error response body
 * (fact / consequence / action) when a bootstrap result carries an
 * import_rig stage with status='blocked' and detail.code ===
 * 'attention_required'. Returns null when the result is not in that
 * shape (caller falls through to the normal partial-success path).
 *
 * Exported for narrow unit tests so the HG-4 shape is pinned without
 * needing the full daemon harness. Pure on the result shape.
 */
export function buildAttentionResponse(result: {
  rigId?: RigId;
  stages: Array<{ stage: string; status: string; detail?: unknown }>;
}, attachCommandFor: (sessionName: string) => string | null = tmuxAttachCommand): {
  error: { fact: string; consequence: string; action: string };
  attentionNodes: import("../domain/types.js").AttentionNode[];
} | null {
  const attentionStage = result.stages.find(
    (s) => s.stage === "import_rig"
      && s.status === "blocked"
      && (s.detail as { code?: string } | undefined)?.code === "attention_required",
  );
  if (!attentionStage) return null;
  const detail = attentionStage.detail as {
    code: string;
    message: string;
    attentionNodes: import("../domain/types.js").AttentionNode[];
  };
  const nodeCount = detail.attentionNodes.length;
  const sessionAttachHints = detail.attentionNodes
    .filter((n) => n.sessionName)
    .map((n) => attachCommandFor(n.sessionName))
    .filter((hint): hint is string => hint !== null);
  const visibleAttachHints = sessionAttachHints.slice(0, 3).join(" ; ");
  const remainingAttachHintCount = Math.max(0, sessionAttachHints.length - 3);
  const attachHintText = visibleAttachHints
    ? `${visibleAttachHints}${remainingAttachHintCount > 0 ? ` ; plus ${remainingAttachHintCount} more listed in attentionNodes` : ""}`
    : "see `rig ps`";
  const rigIdDisplay = result.rigId ?? "(rigId unavailable)";
  return {
    error: {
      fact: detail.message,
      consequence: `Rig ${rigIdDisplay} is created and listable via \`rig ps\`. Members marked attention_required have not been proven interactive; a runtime may be waiting for input or may have exited.`,
      action: nodeCount === 1
        ? `Inspect the affected session and its reported reason before choosing recovery: ${attachHintText}.`
        : `Inspect each affected session listed in attentionNodes and its reported reason before choosing recovery: ${attachHintText}.`,
    },
    attentionNodes: detail.attentionNodes,
  };
}

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    bootstrapOrchestrator: c.get("bootstrapOrchestrator") as BootstrapOrchestrator,
    bootstrapRepo: c.get("bootstrapRepo") as BootstrapRepository,
    seatInventory: seatInventoryOf(c),
    eventBus: c.get("eventBus") as EventBus,
    sessionRegistry: c.get("sessionRegistry") as SessionRegistry,
    continuityStates: c.get("continuityStates") as ContinuityStates,
    rehydrateSnapshotFacts: (c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts).rehydrateSnapshotFacts,
    startupRecords: (c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts).startupRecords,
    rigNames: (c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts).rigNames,
    upRouter: c.get("upRouter") as UpCommandRouter,
    rigRepo: c.get("rigRepo") as RigRepository,
    snapshotRepo: c.get("snapshotRepo") as SnapshotRepository,
    snapshotCapture: c.get("snapshotCapture") as SnapshotCapture,
    restoreOrchestrator: c.get("restoreOrchestrator") as RestoreOrchestrator | undefined,
    // workspaces-o9o.71: the plan judges a fresh seat's leases as the restore does.
    seatLeases: c.get("seatLeases") as import("../adapters/seat-lease-store.js").SeatLeaseStore | undefined,
    runtimeAdapters: c.get("runtimeAdapters") as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined,
    podInstantiator: c.get("podInstantiator") as SeatStartupSpecReader | undefined,
    tmuxAdapter: c.get("tmuxAdapter") as import("../adapters/tmux.js").TmuxAdapter | undefined,
  };
}

/**
 * Restore a rig by ID from its latest restore-usable snapshot.
 *
 * L3b: prefers `auto-pre-down` when present (existing behavior preserved as a
 * preference signal) but falls back to the latest manual snapshot whose
 * structural metadata satisfies `RestoreOrchestrator.restore`'s pre-validation.
 * The response payload echoes `snapshotKind` so the operator/CLI can surface
 * which snapshot was used.
 *
 * Shared helper used by both /api/up (rig_name) and /api/rigs/:rigId/up (Explorer).
 */
async function restoreByRigId(rigId: RigId, rigName: string | null, deps: ReturnType<typeof getDeps>, c: { json: (data: unknown, status?: number) => Response }, freshLogicalIds?: LogicalId[], plan?: boolean, nonInterruptive?: boolean, startupFrom?: StartupFrom) {
  const { snapshotRepo, restoreOrchestrator } = deps;

  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) {
    return c.json({ error: `Rig ${rigId} not found`, code: "rig_not_found" }, 404);
  }

  const automaticSelection = snapshotRepo.selectRestoreUsable(rigId);
  let snapshot = automaticSelection.ok ? automaticSelection.snapshot : null;
  let snapshotSelection = automaticSelection.ok ? automaticSelection.selection : undefined;
  let staleSnapshot = false;
  if (snapshot && !matchesSnapshotOccupants(deps.rehydrateSnapshotFacts, deps.eventBus.eventLog, rig, snapshot, deps.sessionRegistry.sessionRecords)) {
    snapshot = null;
    snapshotSelection = undefined;
    staleSnapshot = true;
  }
  let capturedCurrentState = false;
  // OF-36 Q1: what the auto-rehydrate capture could not copy (a seat whose saved startup context is not JSON).
  let captureWarnings: string[] = [];
  if (!snapshot) {
    const eligibility = assessRehydrateState(deps.rehydrateSnapshotFacts, deps.eventBus.eventLog, rig, deps.sessionRegistry.sessionRecords);
    if (!eligibility.ok) {
      return c.json({
        error: `Rig exists but ${staleSnapshot ? "its restore snapshots name an older occupant" : "has no restore-usable snapshot"} and current DB state is insufficient for rehydrate. Start fresh with ${setOff("rig up <spec-path>")}.`,
        code: "no_snapshot",
        blockers: eligibility.blockers,
      }, 404);
    }
  }

  // OPR.0.3.4.4 — read-only plan gate, BEFORE any restore mutation. The
  // rig_name path previously early-returned past the bootstrap plan gate, so
  // `rig up --existing <rig> --plan` mutated (the outage-01 bypass). Plan
  // mode never reaches restoreOrchestrator.restore(), and the auto-rehydrate
  // snapshot capture (itself a mutation) is reported as would-happen, never
  // performed.
  if (plan) {
    // OF-32 follow-up: a listed seat restore would refuse is named here, by the function restore calls.
    let refusals = new Map<string, string>();
    let refusalPredictionError: string | undefined;
    try {
      refusals = await predictedPlanRefusals(
        { startupRecords: deps.startupRecords, rigNames: deps.rigNames, rigRepo: deps.rigRepo, specReader: deps.podInstantiator ?? null, runtimeAdapters: deps.runtimeAdapters ?? {}, exists: existsSync },
        rig, snapshot ?? null, freshLogicalIds, startupFrom ?? "spec",
      );
    } catch (err) {
      // Never read as "nothing refused": the plan says the prediction could not be made.
      refusalPredictionError = err instanceof Error ? err.message : String(err);
    }
    return c.json({
      ...buildRestorePlanPreview(rig, snapshot ?? null, previewSessionRows(deps.sessionRegistry.sessionRecords, rig, snapshot ?? null), freshLogicalIds, Date.now(), freshOccupantRelations(deps.sessionRegistry.sessionRecords.currentGenerationsOfRig(rig.rig.id), deps.eventBus.eventLog, rig.rig.id), refusals, previewContinuity(deps.continuityStates, rig), rigAdviceHandle(deps.rigRepo, rig.rig.id, rig.rig.name), leaseJudgeOf(deps.seatLeases, rig.rig.name), nodeCwdFs),
      ...(refusalPredictionError ? { refusalPredictionError } : {}),
    }, 200);
  }

  if (!snapshot) {
    const captured = captureSkippingUnreadable(deps.snapshotCapture, rigId, "auto-rehydrate");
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

  if (!restoreOrchestrator) {
    return c.json({ error: "Restore orchestrator not available" }, 500);
  }

  const fs = await import("node:fs");
  const result = await restoreOrchestrator.restore(snapshot.id, {
    adapters: deps.runtimeAdapters ?? {},
    fsOps: { exists: (p: string) => fs.existsSync(p) },
    // OPR.0.3.4.2 — operation B opt-in seats from `rig up --existing --fresh`.
    freshLogicalIds,
    // OF-32: where the seats this restore starts fresh take their startup files from (default: the rig's spec now).
    ...(startupFrom ? { startupFrom } : {}),
    nonInterruptive,
    snapshotSelection,
  });
  if (!result.ok) {
    if (result.code === "pre_restore_validation_failed") {
      return c.json({
        status: "not_attempted",
        rigId,
        rigName,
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

  // Compute attach command from first running node (same logic as /api/rigs/:id/up)
  const inventory = deps.seatInventory.ofRig(rigId);
  const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
  const attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;

  return c.json({
    status: "restored",
    rigId,
    rigName,
    // OF-135: how the CLI's advice names this rig (its name while that reaches it alone, else its id).
    rigHandle: rigAdviceHandle(deps.rigRepo, rigId, rig.rig.name),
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
}

// POST /api/up — the hero route
upRoutes.post("/", async (c) => {
  const { bootstrapOrchestrator, bootstrapRepo, eventBus, upRouter } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const plan = body["plan"] === true;
  const autoApprove = body["autoApprove"] === true;
  const nonInterruptive = typeof body["nonInterruptive"] === "boolean" ? body["nonInterruptive"] : undefined;
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;
  const targetRoot = typeof body["targetRoot"] === "string" ? body["targetRoot"] : undefined;
  const onExisting = body["onExisting"] === "fresh" ? "fresh" as const : undefined;
  // OF-32: a spec library link the CLI resolved to its real path; recorded on the rig when it names the same file.
  const specSourceRef = typeof body["specSourceRef"] === "string" && body["specSourceRef"] ? body["specSourceRef"] : undefined;
  // OF-32 stage 3: `rig up <rig> --existing --startup-from stored` replays each fresh seat's saved startup files
  // instead of re-reading the rig's spec. It means something only when this call restores an existing rig.
  const startupFrom = body["startupFrom"];
  if (startupFrom !== undefined && parseStartupFrom(startupFrom) === null) {
    return c.json({ ok: false, code: "invalid_startup_from", error: `startupFrom must be ${STARTUP_FROM_FORMS}.` }, 400);
  }
  const rawConfig = body["configuration"];
  let configuration: DeclaredConfigurationChoice | undefined;
  if (rawConfig !== undefined) {
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
      return c.json({ ok: false, code: "invalid_configuration", error: "configuration must be an object with optional preset, seats, and runtime." }, 400);
    }
    const cfg = rawConfig as Record<string, unknown>;
    const preset = cfg["preset"];
    const runtime = cfg["runtime"];
    const seats = cfg["seats"];
    if (preset !== undefined && typeof preset !== "string") {
      return c.json({ ok: false, code: "invalid_configuration", error: "configuration.preset must be a string." }, 400);
    }
    if (runtime !== undefined && typeof runtime !== "string") {
      return c.json({ ok: false, code: "invalid_configuration", error: "configuration.runtime must be a string." }, 400);
    }
    if (seats !== undefined && (!Array.isArray(seats) || !seats.every((s) => typeof s === "string"))) {
      return c.json({ ok: false, code: "invalid_configuration", error: "configuration.seats must be an array of pod.member=runtime strings." }, 400);
    }
    if (preset !== undefined || runtime !== undefined || (seats !== undefined && seats.length > 0)) {
      configuration = {
        ...(preset !== undefined ? { preset } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
        ...(seats !== undefined && seats.length > 0 ? { seats } : {}),
      };
    }
  }

  if (!sourceRef) {
    return c.json({ error: "sourceRef is required" }, 400);
  }

  // Route source — classify raw sourceRef first, only resolve path for file-based kinds
  let sourceKind: string;
  let resolvedSourceRef: string;
  let restoreTarget: { rigId: RigId; rigName: string; freshLogicalIds: LogicalId[] | undefined } | null = null;
  try {
    const route = upRouter.route(sourceRef);
    sourceKind = route.sourceKind;

    // Rig name: restore from latest auto-pre-down snapshot
    if (sourceKind === "rig_name") {
      if (configuration) {
        return c.json({ ok: false, code: "configuration_not_applicable", error: "--preset/--seat/--runtime only apply when launching a spec, not when restoring an existing rig." }, 400);
      }
      const { rigRepo } = getDeps(c);
      const freshLogicalIdsOf = () => Array.isArray(body["freshLogicalIds"])
        ? (body["freshLogicalIds"] as unknown[]).filter((v): v is string => typeof v === "string").map((v) => mintLogicalId(v))
        : undefined;
      // OF-135: a rig id first (ids are unique, so two rigs sharing a name stay reachable), then a name, as `rig down` and
      // `rig add` resolve (cli/src/rig-handle.ts). An archived rig's id is refused: a restore never wakes an archived rig.
      const byId = rigRepo.findRigByIdText(sourceRef);
      if (byId?.archived) {
        return c.json({ error: `Rig ${sourceRef} ("${byId.rig.name}") is archived. Bring it back first with ${setOff(`rig unarchive ${shellWord(sourceRef)}`)}, then run ${setOff(`rig up ${shellWord(sourceRef)} --existing`)}.`, code: "rig_archived" }, 409);
      }
      if (byId) {
        restoreTarget = { rigId: byId.rig.id, rigName: byId.rig.name, freshLogicalIds: freshLogicalIdsOf() };
      } else {
        const rigs = rigRepo.findUnarchivedRigsByName(sourceRef);
        if (rigs.length === 0) {
          // OF-150: a name only archived rigs carry is refused, as the CLI refuses it (OPR.0.3.3.19 AC-7): a restore never wakes an
          // archived rig, by id (above) or by name. Every client reaches this route (rig up --host, the MCP tool), not only the CLI.
          const archived = rigRepo.findRigsByName(sourceRef);
          if (archived.length > 0) {
            const ids = archived.map((r) => r.id);
            const how = ids.length === 1
              ? `Bring it back first with ${setOff(`rig unarchive ${shellWord(ids[0]!)}`)}, then run ${setOff(`rig up ${shellWord(ids[0]!)} --existing`)}.`
              : `Unarchive the one you want by id with ${setOff("rig unarchive <rig-id>")}, then run ${setOff("rig up <rig-id> --existing")}. Archived rigs named "${sourceRef}": ${ids.join(", ")}.`;
            return c.json({ error: `Rig "${sourceRef}" is archived, so rig up does not restore it by name. ${how}`, code: "rig_archived", archivedRigIds: ids }, 409);
          }
          return c.json({ error: `No rig found named "${sourceRef}". Provide a .yaml spec path to create a new rig.`, code: "rig_not_found" }, 404);
        }
        if (rigs.length > 1) {
          const ids = rigs.map((r) => r.id).join(", ");
          return c.json({ error: `Multiple rigs named "${sourceRef}" found (IDs: ${ids}). Name the one you mean by its id: ${setOff("rig up <rig-id> --existing")}.`, code: "ambiguous_name" }, 409);
        }
        restoreTarget = { rigId: rigs[0]!.id, rigName: sourceRef, freshLogicalIds: freshLogicalIdsOf() };
      }
      resolvedSourceRef = sourceRef;
    } else {
      if (startupFrom !== undefined) {
        return c.json({ ok: false, code: "invalid_startup_from", error: `startupFrom applies only when rig up restores an existing rig (${setOff("rig up <rig-name> --existing")}); a new rig has no saved startup files.` }, 400);
      }

      // File-based: resolve path now
      resolvedSourceRef = nodePath.resolve(sourceRef);
    }
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }

  if (restoreTarget) {
    return restoreByRigId(
      restoreTarget.rigId,
      restoreTarget.rigName,
      getDeps(c),
      c,
      restoreTarget.freshLogicalIds,
      plan,
      nonInterruptive,
      startupFrom as StartupFrom | undefined,
    );
  }

  // ── OPR.0.4.4.11 — topology branch (FR-2..FR-5) ──────────────────────────
  if (sourceKind === "topology") {
    // R11-2 daemon side (arch ruling 4 — enforcement on the public write
    // path so every client inherits): a placement flag combined with a
    // topology source is rejected; per-entry `host:` is the ONLY topology
    // placement mechanism.
    if (typeof body["host"] === "string" && (body["host"]).trim() !== "") {
      return c.json(
        {
          error:
            "a topology source cannot take a host placement flag: per-entry 'host:' in the manifest is the ONLY placement mechanism for topologies (two placement mechanisms must not coexist). Put 'host: <id>' on the entries to place remotely.",
          code: "host_flag_topology",
        },
        400,
      );
    }
    if (plan) {
      return c.json({ error: "plan mode is not supported for topology sources in v0 — validate the manifest with a dry read or run the up directly", code: "topology_plan_unsupported" }, 400);
    }

    const manifestRes = loadTopologyManifest(resolvedSourceRef, nodeTopologyManifestFiles);
    if (!manifestRes.ok) {
      return c.json({ error: manifestRes.errors.join("\n"), errors: manifestRes.errors, code: "invalid_topology_manifest" }, 400);
    }

    // Path-form entry sources resolve against the MANIFEST's directory — the
    // manifest is the portable artifact (FR-1: same file, second
    // environment, same topology). Bare names pass through untouched.
    const manifestDir = nodePath.dirname(resolvedSourceRef);
    const resolveEntrySource = (source: string): string =>
      source.includes("/") || /\.(ya?ml|rigbundle|rigtopology)$/i.test(source)
        ? nodePath.resolve(manifestDir, source)
        : source;

    const launcher = new MultiRigLauncher({
      // The SAME public lock pair this route uses for single-rig ups
      // (guard G-2): the launcher participates in the route-side lock set.
      // resolveLocalRef makes the lock key IDENTICAL to the launch ref
      // (guard F1) — launchLocal receives the already-resolved ref.
      resolveLocalRef: resolveEntrySource,
      tryAcquire: (ref) => bootstrapOrchestrator.tryAcquire(ref),
      release: (ref) => bootstrapOrchestrator.release(ref),
      launchLocal: async (entryRef) => {
        let entryKind: string;
        try {
          entryKind = upRouter.route(entryRef).sourceKind;
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
        // Defense-in-depth only: the parse-time v0 source-form boundary in
        // the manifest validator (spec paths ONLY) rejects these before the
        // walk starts; these guards keep the leaf honest if a future caller
        // bypasses validation.
        if (entryKind === "topology") {
          return { ok: false, error: `entry '${entryRef}' is itself a topology — nested topologies are not supported; entries must be single-rig spec paths` };
        }
        if (entryKind === "rig_name") {
          return {
            ok: false,
            error: `entry '${entryRef}' resolves as an existing-rig name; v0 topology entries are spec paths only — restore existing rigs directly with ${setOff(`rig up ${shellWord(entryRef)}`)}`,
          };
        }
        // The EXISTING single-rig leaf: the same public bootstrap() entry
        // this route calls — stages/locks/provenance untouched (FR-3).
        const result = await bootstrapOrchestrator.bootstrap({
          mode: "apply",
          sourceRef: entryRef,
          sourceKind: entryKind,
          autoApprove,
          nonInterruptive,
          skipVersionCheck: body["skipVersionCheck"] === true,
          cliVersion: typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined,
        });
        if (result.status === "completed") {
          eventBus.emit({ type: "bootstrap.completed", runId: result.runId, rigId: result.rigId!, sourceRef: entryRef });
          return { ok: true };
        }
        eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef: entryRef, error: result.errors[0] ?? result.status });
        return { ok: false, error: result.errors[0] ?? `bootstrap ${result.status}` };
      },
      // The SHIPPED remote single-rig leaf (POST {host}/api/up). Path-form
      // refs resolve on the REMOTE daemon's filesystem — the shipped
      // remote-up semantics, unchanged.
      launchRemote: (source, host) => remoteUpLeaf({ sourceRef: source, autoApprove, nonInterruptive }, host as HttpHostEntry, { remoteDaemons: nodeRemoteDaemonClient() }),
      loadRegistry: () => loadHostRegistry(nodeCredentialFileReader, getDefaultOpenRigPath("hosts.yaml")),
    });

    const aggregate = await launcher.launch(manifestRes.manifest);
    // Honest aggregate either way: 200 only when EVERY entry is ok (FR-5).
    return c.json({ topology: sourceRef, ...aggregate }, aggregate.ok ? 200 : 500);
  }

  // Bundle apply requires targetRoot
  if (sourceKind === "rig_bundle" && configuration) {
    return c.json({ ok: false, code: "configuration_not_applicable", error: "A .rigbundle archive is already built for one configuration; rebuild it with 'rig bundle create --preset/--seat' or pass the source rig spec." }, 400);
  }
  if (sourceKind === "rig_bundle" && !plan && !targetRoot) {
    return c.json({ error: "targetRoot is required for bundle apply mode" }, 400);
  }

  // Concurrency lock
  if (!bootstrapOrchestrator.tryAcquire(sourceRef)) {
    return c.json({ error: "Already in progress for this source", code: "conflict" }, 409);
  }

  try {
    if (plan) {
      // Plan mode — no run lifecycle
      const result = await bootstrapOrchestrator.bootstrap({
        mode: "plan",
        sourceRef: resolvedSourceRef,
        sourceKind,
        cwdOverride,
        targetRoot,
        skipVersionCheck: body["skipVersionCheck"] === true,
        cliVersion: typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined,
        ...(specSourceRef ? { specSourceRef } : {}),
        ...(configuration ? { configuration } : {}),
      });

      if (result.status === "planned") {
        eventBus.emit({ type: "bootstrap.planned", runId: result.runId, sourceRef, stages: result.stages.length });
        return c.json(result, 200);
      }
      // Plan failed
      eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef, error: result.errors[0] ?? "plan failed" });
      const failure = bootstrapFailureResponse(result, "plan");
      return c.json(failure.body, failure.status);
    }

    // Apply mode — full lifecycle
    const run = bootstrapRepo.createRun(sourceKind, sourceRef);
    bootstrapRepo.updateRunStatus(run.id, "running");
    eventBus.emit({ type: "bootstrap.started", runId: run.id, sourceRef });

    try {
      const result = await bootstrapOrchestrator.bootstrap({
        mode: "apply",
        sourceRef: resolvedSourceRef,
        sourceKind,
        autoApprove,
        nonInterruptive,
        cwdOverride,
        targetRoot,
        onExisting,
        runId: run.id,
        skipVersionCheck: body["skipVersionCheck"] === true,
        cliVersion: typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined,
        ...(specSourceRef ? { specSourceRef } : {}),
        ...(configuration ? { configuration } : {}),
      });

      if (result.status === "completed") {
        eventBus.emit({ type: "bootstrap.completed", runId: result.runId, rigId: result.rigId!, sourceRef });

        // Compute attach command from first running node
        let attachCommand: string | null = null;
        if (result.rigId) {
                  const inventory = seatInventoryOf(c).ofRig(result.rigId);
          const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
          attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;
        }

        return c.json({ ...result, attachCommand }, 201);
      }
      if (result.status === "partial") {
        const ok = result.stages.filter((s) => s.status === "ok").length;
        const fail = result.stages.filter((s) => s.status === "failed" || s.status === "blocked").length;
        eventBus.emit({ type: "bootstrap.partial", runId: result.runId, sourceRef, rigId: result.rigId, completed: ok, failed: fail });

        // Compute attach command from first running node
        let attachCommand: string | null = null;
        if (result.rigId) {
                  const inventory = seatInventoryOf(c).ofRig(result.rigId);
          const firstRunning = inventory.find((n) => n.canonicalSessionName && n.sessionStatus === "running");
          attachCommand = firstRunning?.tmuxAttachCommand ?? inventory.find((n) => n.canonicalSessionName)?.tmuxAttachCommand ?? null;
        }

        // OPR.0.3.2.CT — when the partial outcome carries an
        // attention_required import_rig stage (either the all-attention
        // path from the instantiator's new outcome variant OR the
        // mixed launched+attention path the orchestrator routes the
        // same way), surface a 3-part error so the operator sees the
        // affected sessions and inspect their actual state. The rig + sessions are
        // PRESERVED on disk; `rig ps` lists them. PRD HG-4.
        // The advice names how each seat is reached on ITS host (`hc attach` for an hc terminal), not always tmux.
        const attachBySession = new Map<string, string | null>();
        if (result.rigId) {
                  for (const n of seatInventoryOf(c).ofRig(result.rigId)) {
            if (n.canonicalSessionName) attachBySession.set(n.canonicalSessionName, n.tmuxAttachCommand);
          }
        }
        const hostIsHc = (c.get("tmuxAdapter" as never) as import("../adapters/tmux.js").TmuxAdapter | undefined)?.hostKind === "hc";
        const attentionResponse = buildAttentionResponse(
          result,
          (sessionName) => attachBySession.get(sessionName) ?? (hostIsHc ? hcAttachCommand(sessionName) : tmuxAttachCommand(sessionName)),
        );
        if (attentionResponse) {
          return c.json({ ...result, attachCommand, ...attentionResponse }, 409);
        }

        return c.json({ ...result, attachCommand }, 200);
      }
      eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef, error: result.errors[0] ?? "failed" });
      const failure = bootstrapFailureResponse(result, "apply");
      return c.json(failure.body, failure.status);
    } catch (err) {
      bootstrapRepo.updateRunStatus(run.id, "failed");
      eventBus.emit({ type: "bootstrap.failed", runId: run.id, sourceRef, error: (err as Error).message });
      return c.json({ runId: run.id, status: "failed", error: (err as Error).message }, 500);
    }
  } finally {
    bootstrapOrchestrator.release(sourceRef);
  }
});
