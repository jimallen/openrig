import { inventoryCaptureOptions, type ShadowCapture } from "../domain/shadow-capture.js";
import { seatInventoryOf } from "./seat-inventory-of.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import { captureCurrentStateForSeat } from "../domain/rehydrate-eligibility.js";
import { Hono } from "hono";
import { observeInventoryHandler } from "../middleware/request-phase.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionRecords } from "../domain/session-records.js";
import { describeResumeTokenRefusal, type SessionRegistry } from "../domain/session-registry.js";
import type { NodeLauncher } from "../domain/node-launcher.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { createNodeHostEnvironment } from "../adapters/node-host-environment.js";
import type { TranscriptStore } from "../domain/transcript-store.js";
import type { AgentActivityStore } from "../domain/agent-activity-store.js";
import type { SeatActivityService } from "../domain/seat-activity-service.js";
import type { SeatStructuralActivityService } from "../domain/seat-structural-activity-service.js";
import {
  attachAgentActivity,
  attachTerminalActivityAndWork,
} from "../domain/node-inventory.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
import type { RigLifecycleService } from "../domain/rig-lifecycle-service.js";
import type { SessionTransport } from "../domain/session-transport.js";
import type { PreviewRateLimiter } from "../domain/preview/preview-rate-limiter.js";
import type { SessionReconciler } from "../domain/session-reconciler.js";
import type { PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import { convergeOp } from "../domain/topology-converge.js";
import type { RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import { launchStatusIsRunning } from "../domain/launch-status.js";
import { terminalAuthGuard } from "../middleware/terminal-auth-guard.js";
import type { EventBus } from "../domain/event-bus.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import type { PermissionDriftReader } from "../domain/permission-drift-observer.js";
import { ProcessCensus } from "../domain/process-census.js";
import { CodexThreadIdResolver } from "../domain/codex-thread-id.js";
import { resolveLiveCodexThreadId } from "../domain/model-divergence/current-generation-record.js";
import { redactedRecordView } from "../domain/generation-record-view.js";
import { createHash } from "node:crypto";
import { SeatIdentityStore } from "../domain/seat-identity-store.js";
import { parseSqliteUtcMs } from "../domain/sqlite-time.js";
import { requestPdaRelease } from "../domain/pda-release.js";
import { pdaSeatRunner } from "../adapters/runner-seat-files.js";
import { transportSenderSession } from "./require-sender-identity.js";
import type { SeatTerminalStatusReader } from "../domain/seat-posture.js";
import type { SeatOpenCallsSource } from "../domain/codex-open-calls.js";
import { registeredPaneOf } from "../domain/binding-pane.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { logicalId as mintLogicalId } from "../domain/logical-id.js";
import { rigId as mintRigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SeatCredentials } from "../domain/seat-identity/seat-credentials.js";


export const sessionsRoutes = new Hono();
export const nodesRoutes = new Hono();
export const sessionAdminRoutes = new Hono();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    shadowCapture: c.get("shadowCapture" as never) as ShadowCapture | undefined,
    rigRepo: c.get("rigRepo" as never) as RigRepository,
    queueRepo: c.get("queueRepo") as QueueRepository | undefined,
    sessionRegistry: c.get("sessionRegistry" as never) as SessionRegistry,
    sessionRecords: c.get("sessionRecords") as SessionRecords,
    nodeLauncher: c.get("nodeLauncher" as never) as NodeLauncher,
    tmuxAdapter: c.get("tmuxAdapter" as never) as TmuxAdapter,
    agentActivityStore: c.get("agentActivityStore" as never) as AgentActivityStore | undefined,
    seatActivityService: c.get("seatActivityService" as never) as SeatActivityService | undefined,
    seatStructuralActivityService: c.get("seatStructuralActivityService" as never) as SeatStructuralActivityService | undefined,
    seatTerminalStatus: c.get("seatTerminalStatus" as never) as SeatTerminalStatusReader | undefined,
    codexOpenCalls: c.get("codexOpenCalls" as never) as SeatOpenCallsSource | undefined,
    rigLifecycleService: c.get("rigLifecycleService" as never) as RigLifecycleService | undefined,
    restoreOrchestrator: c.get("restoreOrchestrator" as never) as RestoreOrchestrator | undefined,
  };
}

function narrowLaunchErrorStatus(code: string | undefined): 404 | 409 | 500 {
  if (code === "rig_not_found" || code === "no_matching_nodes" || code === "snapshot_not_found" || code === "snapshot_wrong_rig" || code === "no_usable_snapshot") return 404;
  if (code === "snapshot_unusable") return 409;
  return 500;
}

// OPR.0.4.3.20 FR-7 (Gap 2a) — build the runtime adapters + fsOps a node-subset
// launch needs so its pod-aware seats run the SAME resume/continuity verification
// as a full restore (mirrors routes/snapshots.ts). Without these, launchNodeSubset
// skipped verification and returned `fresh-primed` — a silent fresh-prime. When no
// adapters are wired, FR-7's fail-closed lands a resume seat at awaiting-decision.
async function resumeLaunchOpts(c: { get: (key: string) => unknown }): Promise<{
  adapters: Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter>;
  fsOps: { exists(path: string): boolean };
}> {
  const adapters = (c.get("runtimeAdapters" as never) as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined) ?? {};
  const fs = await import("node:fs");
  return { adapters, fsOps: { exists: (p: string) => fs.existsSync(p) } };
}

// GET /api/rigs/:rigId/sessions
sessionsRoutes.get("/", (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const { sessionRecords } = getDeps(c);
  return c.json(sessionRecords.sessionsOfRig(rigId));
});

// GET /api/rigs/:rigId/nodes — node inventory projection
// ?refresh=true triggers a context-monitor re-sample before responding
nodesRoutes.get("/", observeInventoryHandler, async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const deps = getDeps(c);
  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);

  const refresh = c.req.query("refresh") === "true";
  if (refresh) {
    const monitor = c.get("contextMonitor" as never) as { pollOnce(): Promise<void> } | undefined;
    if (monitor) {
      try {
        await monitor.pollOnce();
      } catch (err) {
        return c.json({
          error: "Context refresh failed. Stale data may be returned.",
          code: "context_refresh_failed",
          detail: err instanceof Error ? err.message : String(err),
        }, 502);
      }
    }
  }

  const contextUsageStore = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore | undefined;
  const inventory = contextUsageStore
    ? seatInventoryOf(c).ofRigWithContext(rigId, contextUsageStore, transcriptStore)
    : seatInventoryOf(c).ofRig(rigId);
  // Slice 15 — enrich with the two new orthogonal primitives. Order is
  // independent (each enrichment reads its own source), so the chain
  // composes cleanly with attachAgentActivity. The non-inference
  // contract is preserved at the data layer; this route is purely
  // assembling the JSON response.
  // OPR.0.4.3 healthz-wedge amplification fix: cheap by default (no per-node tmux
  // capture). Opt into the per-node fallback with ?full=true / ?refresh=true — the
  // latter already implies a fresh sweep above.
  const full = c.req.query("full") === "true" || refresh;
  const withActivity = await attachAgentActivity(inventory, {
    ...inventoryCaptureOptions(deps.rigRepo.db, deps.shadowCapture),
    tmuxAdapter: deps.tmuxAdapter,
    host: createNodeHostEnvironment(() => deps.tmuxAdapter.hostKind),
    activityStore: deps.agentActivityStore,
    structuralActivity: deps.seatStructuralActivityService,
    seatTerminalStatus: deps.seatTerminalStatus,
    codexOpenCalls: deps.codexOpenCalls,
    // ACTIVITY D1+D2 — the SAME SeatActivityService instance `attachTerminalActivityAndWork` reads
    // just below. One observation now feeds both the TERMINAL column and the ACTIVITY verdict.
    //
    // They can still DISAGREE, deliberately: TERMINAL projects the cached `isActiveWithinWindow`
    // computed at POLL time, while ACTIVITY re-ages the raw `lastActivityAt` against the REQUEST
    // clock. When the tmux read has been failing, `pollSeat` leaves the last record in place, so the
    // cached boolean can stay `true` long after the pane went quiet — TERMINAL keeps reporting that
    // stale `true` and ACTIVITY refuses it.
    //
    // That divergence IS the stale-cache protection working, not an inconsistency to reconcile. Do
    // not "fix" it by making ACTIVITY trust the cached boolean again: the re-aging is the guard, and
    // removing it restores a state where an unavailable observation reads as an affirmative liveness
    // claim.
    seatActivity: deps.seatActivityService,
    captureFallback: full,
  });
  const withTerminalAndWork = attachTerminalActivityAndWork(withActivity, {
    assignedWork: () => seatInventoryOf(c).assignedWorkBySession(),
    seatActivity: deps.seatActivityService,
    structuralActivity: deps.seatStructuralActivityService,
  });
  // Slice 13 fix 2 — HOST ATTRIBUTION AT THE SOURCE. A daemon only inventories its own seats, so
  // every row it serves lives on THIS host; stamping the boot-reconciled self-id here means a
  // merged multi-host roster stays attributable row-by-row (a roster missing a host is legible as
  // partial instead of looking authoritative). Explicit null before the boot reconcile: the key is
  // always present, so "not yet known" is a value, never an absence a consumer can misread.
  // selfHostId ONLY — never host.name (display-only; the DP4 conflation healthz already refuses).
  const hostSelfId = getSelfHostId();
  const credentials = c.get("seatCredentials" as never) as SeatCredentials | null | undefined;
  return c.json(withTerminalAndWork.map((n) => {
    let seatCredentialReady: boolean | null = null;
    if (credentials) { try { seatCredentialReady = credentials.ready(n.nodeId); } catch { /* unavailable is unknown */ } }
    return { ...n, hostSelfId, seatCredentialReady };
  }));
});

// GET /api/rigs/:rigId/nodes/:logicalId — node detail
nodesRoutes.get("/:logicalId", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const logicalId = mintLogicalId(c.req.param("logicalId")!);
  const deps = getDeps(c);
  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);
  const items = deps.queueRepo?.itemReads;
  if (!items) return c.json({ error: "queue_store_unavailable" }, 503);
  try { items.assertStoreQueryable(); } catch { return c.json({ error: "queue_store_unavailable" }, 503); }
  const contextUsageStore = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  const detail = contextUsageStore
    ? seatInventoryOf(c).detailWithContext(rigId, logicalId, contextUsageStore)
    : seatInventoryOf(c).detail(rigId, logicalId);
  if (!detail) return c.json({ error: `Node "${logicalId}" not found in rig "${rigId}". Check node IDs with: rig ps --nodes` }, 404);
  // Node DETAIL is a single node — the per-node tmux capture is cheap here, so
  // detail always runs the full fallback (freshest needs_input for the one seat).
  const [detailWithActivity] = await attachAgentActivity([detail], { ...inventoryCaptureOptions(deps.rigRepo.db, deps.shadowCapture), tmuxAdapter: deps.tmuxAdapter, host: createNodeHostEnvironment(() => deps.tmuxAdapter.hostKind), activityStore: deps.agentActivityStore, seatActivity: deps.seatActivityService, backgroundJobActivity: deps.seatStructuralActivityService, seatTerminalStatus: deps.seatTerminalStatus, codexOpenCalls: deps.codexOpenCalls, captureFallback: true });
  const [detailWithTerminalAndWork] = attachTerminalActivityAndWork(detailWithActivity ? [detailWithActivity] : [detail], {
    assignedWork: () => seatInventoryOf(c).assignedWorkBySession(),
    seatActivity: deps.seatActivityService,
  });
  Object.assign(detail, {
    agentActivity: detailWithTerminalAndWork?.agentActivity,
    seatPosture: detailWithTerminalAndWork?.seatPosture,
    terminalActive: detailWithTerminalAndWork?.terminalActive,
    // ARCH RULING 3a947fb1: serve the raw lastActivityAt fact on node-detail too
    // (the list route serves the whole entry wholesale) — same per-seat surface.
    lastActivityAt: detailWithTerminalAndWork?.lastActivityAt,
    hasAssignedWork: detailWithTerminalAndWork?.hasAssignedWork,
    pendingWorkCount: detailWithTerminalAndWork?.pendingWorkCount,
    // Slice 13 fix 2 — same host attribution as the list route (see its comment).
    hostSelfId: getSelfHostId(),
  });

  // W3: detail is a single explicit seat, so this read-only filesystem
  // observation is allowed here. It is deliberately absent from the list path.
  const observer = c.get("permissionDriftObserver" as never) as PermissionDriftReader | undefined;
  if (observer) {
    const row = deps.rigRepo.db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?")
      .get(rigId, logicalId) as { id: NodeId } | undefined;
    if (row) detail.permissionDrift = observer.diagnose(row.id);
  }

  // PL-019 item 5: surface in-progress qitems on node-detail when the
  // node has a session name (matches /graph payload's enrichment shape).
  if (detail.canonicalSessionName) {
    const rows = items.currentInProgressForSessions([detail.canonicalSessionName], 3);
    Object.assign(detail, {
      currentQitems: rows.map((r) => ({
        qitemId: r.qitemId,
        bodyExcerpt: r.body.length > 80 ? `${r.body.slice(0, 80)}…` : r.body,
        tier: r.tier,
      })),
    });
  }

  // Enrich transcript info from TranscriptStore (not available to pure DB helper)
  const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore | undefined;
  if (transcriptStore?.enabled && detail.canonicalSessionName) {
    const path = transcriptStore.getTranscriptPath(rig.rig.name, detail.canonicalSessionName);
    detail.transcript = {
      enabled: true,
      path,
      tailCommand: `rig transcript ${detail.canonicalSessionName} --tail 100`,
    };
  }

  return c.json(detail);
});

// POST /api/rigs/:rigId/nodes/:logicalId/launch
nodesRoutes.post("/:logicalId/launch", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const seatRef = c.req.param("logicalId")!;
  const logicalId = mintLogicalId(seatRef);
  const { rigRepo, nodeLauncher } = getDeps(c);

  const rig = rigRepo.getRig(rigId);
  if (!rig) {
    return c.json({ ok: false, code: "rig_not_found", error: `Rig "${rigId}" not found` }, 404);
  }

  const node = rig.nodes.find((entry) => entry.logicalId === logicalId || entry.id === seatRef);
  if (!node) {
    return c.json({ ok: false, code: "node_not_found", error: `Node "${logicalId}" not found in rig "${rigId}"` }, 404);
  }

  const body = await c.req.json().catch(() => ({})) as { snapshotId?: string; retryStartupFrom?: { member?: Record<string, unknown>; rigRoot?: string } };
  if (body.retryStartupFrom !== undefined) {
    const retry = body.retryStartupFrom;
    if (body.snapshotId || !retry || !retry.member || typeof retry.member !== "object" || Array.isArray(retry.member) || typeof retry.rigRoot !== "string") {
      return c.json({ ok: false, code: "invalid_retry", message: "Supply retryStartupFrom.member and an absolute rigRoot, without snapshotId." }, 400);
    }
    const instantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
    if (!instantiator) return c.json({ ok: false, code: "internal_error", message: "Pod instantiator unavailable" }, 500);
    const result = await instantiator.retryFirstStart(rigId, node.id, retry.member, retry.rigRoot);
    return c.json(result, result.ok ? 201 : result.code === "failed" ? 500 : 409);
  }

  if (node.podId) {
    const { restoreOrchestrator } = getDeps(c);
    if (!restoreOrchestrator) {
      return c.json({ ok: false, code: "internal_error", error: "Restore orchestrator not available" }, 500);
    }
    let result = await restoreOrchestrator.launchSingleNode(rigId, node.logicalId, { snapshotId: body.snapshotId, ...(await resumeLaunchOpts(c)) });
    // workspaces-sue: a seat stopped with rig seat stop in a rig never taken down has no rig snapshot (only rig down takes one).
    // With none named and none usable, take the rig as it is now (the startup route's auto-rehydrate) and restore this one seat
    // from it: a seat that can resume resumes; one that cannot gets the decision rig down's snapshot would give it.
    if (!result.ok && result.code === "no_usable_snapshot" && !body.snapshotId) {
      const snapshotCapture = c.get("snapshotCapture" as never) as SnapshotCapture | undefined;
      if (!snapshotCapture) return c.json({ ok: false, code: "internal_error", error: "Snapshot capture not available" }, 500);
      const captured = captureCurrentStateForSeat(rigRepo.db, (c.get("eventBus" as never) as EventBus).eventLog, getDeps(c).sessionRecords, snapshotCapture, rig, node, (c.get("sessionRegistry" as never) as import("../domain/session-registry.js").SessionRegistry).sessionRecords);
      if (!captured.ok) return c.json({ ok: false, code: captured.code, message: captured.message }, 409);
      for (const warning of captured.warnings) console.warn(`[launch] ${warning}`);
      result = await restoreOrchestrator.launchSingleNode(rigId, node.logicalId, { snapshotId: captured.snapshot.id, ...(await resumeLaunchOpts(c)) });
    }
    if (!result.ok) {
      return c.json(result, narrowLaunchErrorStatus(result.code));
    }
    const failedTarget = result.failedTargets?.find((n) => n.logicalId === node.logicalId);
    if (failedTarget) {
      return c.json({ ok: false, code: "target_liveness_unknown", error: `Target '${node.logicalId}' tmux probe failed (fail-closed). Cannot determine if seat is live.`, failedTargets: result.failedTargets }, 503);
    }
    const launchedNode = result.launched?.[0];
    if (launchedNode) {
      // OPR.0.4.3.20 FR-7 — a restore that landed awaiting-decision / attention_required
      // / failed is NOT a successful launch (no session is running). Never report it as
      // 201 ok:true — surface it honestly so the CLI exits non-zero.
      if (!launchStatusIsRunning(launchedNode.status)) {
        return c.json({
          ok: false, rigId, nodeId: launchedNode.nodeId, logicalId: launchedNode.logicalId,
          code: launchedNode.status, status: launchedNode.status, error: launchedNode.error,
          launched: result.launched, held: result.held, warnings: result.warnings,
          snapshotSelection: result.snapshotSelection, nonTargetEffects: result.nonTargetEffects,
        }, launchedNode.status === "failed" ? 500 : 409);
      }
      return c.json({ ok: true, rigId, nodeId: launchedNode.nodeId, logicalId: launchedNode.logicalId, launched: result.launched, held: result.held, alreadyRunning: result.alreadyRunning, warnings: result.warnings, snapshotSelection: result.snapshotSelection, nonTargetEffects: result.nonTargetEffects }, 201);
    }
    const alreadyRunningNode = result.alreadyRunning?.find((n) => n.logicalId === node.logicalId);
    if (alreadyRunningNode) {
      return c.json({ ok: true, rigId, nodeId: alreadyRunningNode.nodeId, logicalId: alreadyRunningNode.logicalId, code: "already_running", launched: result.launched, held: result.held, alreadyRunning: result.alreadyRunning, snapshotSelection: result.snapshotSelection, nonTargetEffects: result.nonTargetEffects });
    }
    return c.json(result);
  }

  const result = await nodeLauncher.launchNode(rigId, logicalId);

  if (!result.ok) {
    const status = result.code === "node_not_found" ? 404
      : result.code === "already_bound" ? 409
      : result.code === "invalid_session_name" ? 400
      : result.code === "seat_cwd_unusable" ? 409 // the person can fix it: create the folder (OF-69)
      : result.code === "claude_config_dir_missing" ? 409 // likewise: create the seat's Claude home, or clear its choice
      : 500;
    return c.json(result, status);
  }

  return c.json(result, 201);
});

// POST /api/rigs/:rigId/nodes/launch-subset — multi-target managed subset launch
nodesRoutes.post("/launch-subset", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const { restoreOrchestrator } = getDeps(c);
  if (!restoreOrchestrator) {
    return c.json({ ok: false, code: "internal_error", error: "Restore orchestrator not available" }, 500);
  }
  const body = await c.req.json().catch(() => ({})) as { seats?: string[]; holdReason?: string; snapshotId?: string; plan?: boolean; nonTargetMode?: "unchanged" | "detach_and_hold" };
  if (!Array.isArray(body.seats) || body.seats.length === 0) {
    return c.json({ ok: false, code: "invalid_request", error: "Request body must include a non-empty 'seats' array of logical IDs" }, 400);
  }
  const seats = body.seats.map((id) => mintLogicalId(id));
  const result = body.plan === true
    ? restoreOrchestrator.planNodeSubset(rigId, seats, { holdReason: body.holdReason, snapshotId: body.snapshotId, nonTargetMode: body.nonTargetMode })
    : await restoreOrchestrator.launchNodeSubset(rigId, seats, { holdReason: body.holdReason, snapshotId: body.snapshotId, ...(await resumeLaunchOpts(c)) });
  if (!result.ok) {
    return c.json(result, narrowLaunchErrorStatus(result.code));
  }
  // OPR.0.4.3.20 FR-7 — a target that landed awaiting-decision / attention_required /
  // failed is NOT launched (no running session). Success requires at least one running
  // launch AND zero non-running targets; otherwise surface ok:false + 409 so the CLI
  // exits non-zero and never prints a false "Launched".
  const launchedEntries = result.launched ?? [];
  const nonRunning = launchedEntries.filter((n) => !launchStatusIsRunning(n.status));
  const running = launchedEntries.filter((n) => launchStatusIsRunning(n.status));
  const status = nonRunning.length > 0 ? 409 : running.length > 0 ? 201 : 200;
  return c.json({ ...result, ok: nonRunning.length === 0 && result.ok }, status);
});

// GET /api/rigs/:rigId/nodes/:logicalId/preview?lines=N
//
// Preview Terminal v0 (PL-018): returns the seat's last N lines via
// SessionTransport.capture. Rate-limited per session through the
// daemon-side PreviewRateLimiter (default 1 sec window) so live polling
// from multiple panes doesn't hammer tmux.
//
// Returns 404 when the rig/node/session can't be resolved (UI surfaces
// this as "preview unavailable on this rig"). Returns 503 when
// SessionTransport is missing from context (degraded daemon).
nodesRoutes.get("/:logicalId/preview", terminalAuthGuard(), async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const seatRef = c.req.param("logicalId")!;
  const logicalId = mintLogicalId(seatRef);
  const deps = getDeps(c);
  const sessionTransport = c.get("sessionTransport" as never) as SessionTransport | undefined;
  const rateLimiter = c.get("previewRateLimiter" as never) as PreviewRateLimiter<{
    content: string;
    lines: number;
    sessionName: string;
    capturedAt: string;
  }> | undefined;
  if (!sessionTransport) {
    return c.json({ error: "preview_unavailable", hint: "SessionTransport not configured on this daemon." }, 503);
  }

  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found.` }, 404);

  // Resolve canonical session name. The node-detail projector already
  // does this; we re-use the raw rig object to keep the route cheap.
  const node = rig.nodes.find((n) => n.logicalId === logicalId || n.id === seatRef);
  if (!node) return c.json({ error: `Node "${logicalId}" not found in rig "${rigId}".` }, 404);
  const sessionName = node.binding?.tmuxSession;
  if (!sessionName) {
    return c.json({
      error: "session_unbound",
      hint: "Node has no tmux session yet. Use rig up or rig launch to start the seat.",
    }, 409);
  }

  const linesRaw = c.req.query("lines");
  const linesParsed = linesRaw ? parseInt(linesRaw, 10) : NaN;
  // Clamp lines to a sensible range; default 50 matches the v0 UI pref.
  const lines = Number.isFinite(linesParsed) && linesParsed > 0
    ? Math.min(linesParsed, 1000)
    : 50;

  // Cache key includes the line count so a 50-line poll doesn't poison
  // a 200-line manual fetch (and vice versa).
  const cacheKey = `${sessionName}:${lines}`;
  const cached = rateLimiter?.get(cacheKey);
  if (cached) {
    return c.json(cached.payload);
  }

  const result = await sessionTransport.capture(sessionName, { lines });
  if (!result.ok) {
    return c.json({
      error: result.reason ?? "capture_failed",
      hint: result.error,
      sessionName,
    }, 502);
  }
  const payload = {
    content: result.content ?? "",
    lines: result.lines ?? lines,
    sessionName,
    capturedAt: new Date().toISOString(),
  };
  rateLimiter?.set(cacheKey, payload);
  return c.json(payload);
});

// DELETE /api/rigs/:rigId/nodes/:logicalId
nodesRoutes.delete("/:logicalId", async (c) => {
  const rigId = mintRigId(c.req.param("rigId")!);
  const nodeRef = c.req.param("logicalId")!;
  const fallbackDestination = c.req.query("fallback");
  const { rigLifecycleService } = getDeps(c);
  if (!rigLifecycleService) {
    return c.json({ error: "Lifecycle service not available" }, 500);
  }

  const result = await rigLifecycleService.removeNode(rigId, nodeRef, { fallbackDestination });
  if (!result.ok) {
    const status = result.code === "rig_not_found" ? 404
      : result.code === "node_not_found" ? 404
      : result.code === "active_qitems" ? 409
      : result.code === "fallback_not_running" ? 409
      : result.code === "fallback_in_target" ? 409
      : result.code === "kill_failed" ? 409
      : 500;
    return c.json(result, status);
  }

  return c.json(result, 200);
});

// GET /api/sessions/:sessionName/preview?lines=N
//
// Preview Terminal v0 (PL-018) — session-keyed alias for /preview.
// Used by surfaces that hold a sessionName but not a (rigId, logicalId)
// pair (Steering Loop State panel, Slice Story View Topology tab).
// Behavior identical to the rig+node-keyed route otherwise.
sessionAdminRoutes.get("/:sessionName/preview", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const sessionTransport = c.get("sessionTransport" as never) as SessionTransport | undefined;
  const rateLimiter = c.get("previewRateLimiter" as never) as PreviewRateLimiter<{
    content: string;
    lines: number;
    sessionName: string;
    capturedAt: string;
  }> | undefined;
  if (!sessionTransport) {
    return c.json({ error: "preview_unavailable", hint: "SessionTransport not configured on this daemon." }, 503);
  }

  const linesRaw = c.req.query("lines");
  const linesParsed = linesRaw ? parseInt(linesRaw, 10) : NaN;
  const lines = Number.isFinite(linesParsed) && linesParsed > 0
    ? Math.min(linesParsed, 1000)
    : 50;

  const cacheKey = `${sessionName}:${lines}`;
  const cached = rateLimiter?.get(cacheKey);
  if (cached) return c.json(cached.payload);

  const result = await sessionTransport.capture(sessionName, { lines });
  if (!result.ok) {
    return c.json({
      error: result.reason ?? "capture_failed",
      hint: result.error,
      sessionName,
    }, 502);
  }
  const payload = {
    content: result.content ?? "",
    lines: result.lines ?? lines,
    sessionName,
    capturedAt: new Date().toISOString(),
  };
  rateLimiter?.set(cacheKey, payload);
  return c.json(payload);
});

// POST /api/sessions/:sessionName/reconcile — OPR.0.3.4.3 no-launch reconcile.
// Adopt a LIVE hand-resumed canonical session back into its persisted node via
// the reconcile_session converge op (sugar over the topology spine). Never
// launches/kills/replays startup or writes input into the target pane.
sessionAdminRoutes.post("/:sessionName/reconcile", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const sessionReconciler = c.get("sessionReconciler" as never) as SessionReconciler | undefined;
  const podInstantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
  if (!sessionReconciler || !podInstantiator) {
    return c.json({ error: "Reconcile unavailable: claim service not configured on this daemon." }, 503);
  }

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const rigId = typeof body["rigId"] === "string" ? mintRigId(body["rigId"]) : undefined;
  const logicalId = typeof body["logicalId"] === "string" ? mintLogicalId(body["logicalId"]) : undefined;
  if ((rigId && !logicalId) || (!rigId && logicalId)) {
    return c.json({ error: "rigId and logicalId must be provided together (or both omitted)." }, 400);
  }

  const converged = await convergeOp(
    { instantiator: podInstantiator, sessionReconciler },
    rigId ?? "",
    { kind: "reconcile_session", sessionName, rigId, logicalId },
    ".",
  );
  if (converged.kind !== "reconcile_session" || !converged.supported) {
    return c.json({ error: "Unexpected converge result for reconcile_session" }, 500);
  }
  const outcome = converged.outcome;

  if (!outcome.ok) {
    switch (outcome.code) {
      case "session_not_found":
      case "node_not_found":
      case "rig_not_found":
        return c.json(outcome, 404);
      case "node_mismatch":
        return c.json(outcome, 409);
      default:
        return c.json(outcome, 500);
    }
  }

  return c.json(outcome, 200);
});

// POST /api/sessions/:sessionName/clear-attention — OPR.0.3.4.10.
sessionAdminRoutes.post("/:sessionName/clear-attention", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const reconciler = c.get("seatAttentionReconciler" as never) as import("../domain/seat-attention-reconciler.js").SeatAttentionReconciler | undefined;
  if (!reconciler) {
    return c.json({ error: "Seat attention reconciler not configured on this daemon." }, 503);
  }
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const reason = typeof body["reason"] === "string" ? body["reason"].trim() : undefined;
  const result = await reconciler.clearAttention(sessionName, reason ? { reason } : undefined);
  if (!result.ok) {
    return c.json(result, result.code === "not_in_attention" ? 409 : 422);
  }
  return c.json(result, 200);
});

// POST /api/sessions/:sessionName/pda-release — pda L2a round 2 (`rig seat pda-release <session> --reason <why>`).
// Asks a pda seat's runner to retry its held message once more, by creating `release.request` in the seat's own
// state dir. GUARDED by terminalAuthGuard() (it re-sends a message into an agent). Every fail-closed rule is in
// domain/pda-release.ts; the route only resolves its inputs.
sessionAdminRoutes.post("/:sessionName/pda-release", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const { sessionRegistry, sessionRecords } = getDeps(c);
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;
  const adapters = c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined;
  const pda = adapters?.["pda"] as { stateRoot?: unknown } | undefined;
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const actor = transportSenderSession(c) ?? (typeof body["operator"] === "string" && body["operator"].trim() ? body["operator"].trim() : null);
  const result = requestPdaRelease({
    db: sessionRegistry.db,
    stateRoot: typeof pda?.stateRoot === "string" ? pda.stateRoot : null,
    runner: pdaSeatRunner,
    findSession: (name) => sessionRecords.findResumeContextByName(name),
    ...(eventBus ? { emit: (event) => eventBus.emit(event) } : {}),
  }, { sessionName, reason: body["reason"], actor });
  return result.ok ? c.json(result) : c.json(result, result.status);
});

/** workspaces-dnec: the one answer for a token another seat holds, at the route's check and at the registry's own check at the write. */
function heldElsewhereAnswer(holders: string[]): { error: "resume_token_held_elsewhere"; holders: string[]; message: string } {
  return {
    error: "resume_token_held_elsewhere",
    holders,
    message: `Resume token not set: another seat already holds it (${holders.join(", ")}), in a rig that is not archived. Two seats`
      + " resuming one conversation would both write to it. To give it to this seat anyway, run again with"
      + " --allow-held-by-other-seat; your --reason is recorded with the override.",
  };
}

// POST /api/sessions/:sessionName/resume-token — OPR.0.4.0.22.
// Managed, attested, audited SET of a seat's durable resume token (the
// host-upgrade de-risk gate; replaces the manual-SQLite-edit anti-pattern).
// GUARDED by terminalAuthGuard() (credential write). The raw token arrives in
// the request BODY (the CLI reads it from stdin, never argv) and is NEVER
// echoed back, placed in an error message, logged, or written to the audit
// event — it is credential-class.
sessionAdminRoutes.post("/:sessionName/resume-token", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const { sessionRecords } = getDeps(c);
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const reason = typeof body["reason"] === "string" ? body["reason"].trim() : "";
  if (!reason) {
    return c.json({ error: "missing_reason", message: "set-resume-token requires --reason (operator attestation)." }, 400);
  }

  const ctx = sessionRecords.findResumeContextByName(sessionName);
  if (!ctx) {
    return c.json({ error: "session_not_found", message: `Session '${sessionName}' not found.` }, 404);
  }

  // FR-2: validate per runtime; reject malformed. The error is redacted (it
  // never contains the token value).
  const validation = validateResumeToken(ctx.runtime, body["token"]);
  if (!validation.ok) {
    return c.json({ error: "invalid_token", message: validation.error }, 422);
  }

  // workspaces-dnec: a token another seat holds (another node's row, in a rig that is not archived) is refused unless the operator
  // overrides it, exactly `allowHeldByOtherSeat: true` (the CLI's --allow-held-by-other-seat); the override and the seats that held
  // it ride the audit event with the operator's reason. An unreadable holder check refuses (the registry would refuse the write).
  let heldBy: string[];
  try {
    heldBy = sessionRecords.resumeTokenHoldersElsewhere(ctx.sessionId, validation.resumeType, validation.token);
  } catch {
    return c.json({ error: "resume_token_holders_unreadable", message: "Resume token not set: could not check whether another seat holds it." }, 503);
  }
  const override = body["allowHeldByOtherSeat"] === true && heldBy.length > 0;
  if (heldBy.length > 0 && !override) {
    return c.json(heldElsewhereAnswer(heldBy), 409);
  }

  // FR-1: operator/attested provenance OUTRANKS hook/scrape.
  // workspaces-dnec (verify-qa2 F3): the registry checks the holders again at the write; a refusal there (a holder that arrived
  // after the check above, or a check it could not read) is answered as not set, with no audit event.
  const write = sessionRecords.writeResumeToken(ctx.sessionId, validation.resumeType, validation.token, "operator", { allowHeldByOtherSeat: override });
  if (!write.written) {
    if (write.reason === "held_by_other_seat") {
      return c.json(heldElsewhereAnswer(write.heldBy), 409);
    }
    if (write.reason === "holders_unreadable") {
      return c.json({ error: "resume_token_holders_unreadable", message: "Resume token not set: could not check whether another seat holds it." }, 503);
    }
    return c.json({ error: "resume_token_not_set", reason: write.reason, message: `Resume token not set: ${describeResumeTokenRefusal(write)}.` }, 409);
  }

  // FR-5: append-only audit event — NO raw token.
  if (eventBus) {
    eventBus.emit({
      type: "session.resume_token_set",
      rigId: ctx.rigId,
      nodeId: ctx.nodeId,
      sessionName,
      sessionId: ctx.sessionId,
      resumeType: validation.resumeType,
      previousProvenance: (ctx.currentProvenance as "hook" | "scrape" | "operator" | null) ?? null,
      newProvenance: "operator",
      source: "operator_set",
      reason,
      ...(override ? { heldByOtherSeatOverride: true, heldBy } : {}),
      redacted: true,
    });
  }

  // Response carries NO token (FR-2 redaction).
  return c.json({
    ok: true,
    sessionName,
    resumeType: validation.resumeType,
    provenance: "operator",
    previousProvenance: ctx.currentProvenance ?? null,
    reason,
    redacted: true,
  }, 200);
});

// GET /api/sessions/:sessionName/generation-record?sinceBytes=N
// Mechanics-gate fix (desk ruling d9b3989a): the CONSUMPTION-BY-EFFECT source for `rig walk`.
// Serves the seat's current-generation append-only conversation record identity plus the suffix
// from sinceBytes. Claude uses its context sidecar; Codex joins the current bound pane/process
// to its native thread and then the existing context store's thread table — never a pane snapshot
// or a transcript-recency search. Refuses LOUD when the seat has no resolvable record: verification is
// impossible, never receive an empty success.
// Round-2 (r2 HIGH-2): a TERMINAL-CLASS surface behind the same bearer gate as its neighbors (401/401/200; null-token
// loopback passes). workspaces-o9o.60: the suffix is a REDACTED VIEW at RAW offsets (domain/generation-record-view.ts):
// totalBytes and sinceBytes address the record's bytes on disk, and the text served from sinceBytes is its complete lines
// with every string redacted by the shared transcript policy.
sessionAdminRoutes.get("/:sessionName/generation-record", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const store = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  if (!store) {
    return c.json({ error: "unsupported_runtime", message: "No context-usage store on this daemon; the seat's generation record cannot be resolved." }, 409);
  }
  const { sessionRegistry: registry, sessionRecords, tmuxAdapter } = getDeps(c);
  const context = sessionRecords?.findResumeContextByName(sessionName);
  const occupant = context ? sessionRecords.currentTenureOf(context.nodeId) : null;
  const runtime = context?.runtime ?? "claude-code";
  let transcriptPath: string | null;
  let sessionId: string | null;
  if (runtime === "codex") {
    const binding = sessionRecords.bindingOf(context!.nodeId);
    const identity = new SeatIdentityStore(registry.db).getForNode(context!.nodeId);
    const boundPane = registeredPaneOf(binding);
    if (!occupant || !binding || !boundPane || binding.tmuxSession !== sessionName
      || identity?.verdict !== "verified" || identity.sessionName !== sessionName
      || identity.evidence.registeredPane !== boundPane
      || !(Date.parse(identity.observedAt) >= parseSqliteUtcMs(occupant.bootAt))) {
      return c.json({ error: "record_identity_unverified", message: `No verified current occupant/pane binding for '${sessionName}'.` }, 409);
    }
    try {
      const pid = await tmuxAdapter?.getPanePid?.(boundPane);
      if (!pid || pid !== identity.evidence.observedPid) {
        return c.json({ error: "record_identity_unverified", message: `The bound pane for '${sessionName}' no longer matches its verified occupant.` }, 409);
      }
      const live = await resolveLiveCodexThreadId(boundPane, {
        getPanePid: async () => pid,
        listProcesses: () => (c.get("generationCensus" as never) as ProcessCensus).list(),
        readThreadIdByPid: (nativePid, startedAt) => startedAt
          ? (c.get("generationThreadIds" as never) as CodexThreadIdResolver).resolve(nativePid, startedAt) : undefined,
      });
      if (!live.ok) return c.json({ error: "record_identity_unverified", message: live.reason }, 409);
      sessionId = live.id;
      transcriptPath = store.readCodexTranscriptPath(sessionId);
      if (sessionRecords.currentTenureOf(context!.nodeId)?.generationUuid !== occupant.generationUuid
        || registeredPaneOf(sessionRecords.bindingOf(context!.nodeId)) !== boundPane
        || await tmuxAdapter.getPanePid?.(boundPane) !== pid) {
        return c.json({ error: "record_identity_unverified", message: `The occupant binding changed while resolving '${sessionName}'.` }, 409);
      }
    } catch (err) {
      return c.json({ error: "record_identity_unverified", message: `Cannot resolve '${sessionName}': ${(err as Error).message}` }, 409);
    }
  } else {
    const usage = store.readAndNormalize(sessionName);
    transcriptPath = usage.transcriptPath;
    sessionId = usage.sessionId;
  }
  if (!transcriptPath || !sessionId) {
    return c.json({ error: "unsupported_runtime", message: `No current-generation record resolves for '${sessionName}' (${runtime}) — consumption cannot be verified for this seat.` }, 409);
  }
  const fs = await import("node:fs");
  const sinceRaw = c.req.query("sinceBytes");
  const since = sinceRaw === undefined ? 0 : Number(sinceRaw);
  // workspaces-o9o.82: rig walk asks for its piece by digest; the view marks the record whose raw text it is.
  const pieceSha256 = c.req.query("pieceSha256");
  if (pieceSha256 !== undefined && !/^[0-9a-f]{64}$/.test(pieceSha256)) {
    return c.json({ error: "invalid_piece_sha256", message: "pieceSha256 must be 64 lower-case hex characters." }, 400);
  }
  const matchesPiece = pieceSha256 === undefined ? undefined
    : (text: string) => createHash("sha256").update(text, "utf8").digest("hex") === pieceSha256;
  if (!Number.isSafeInteger(since) || since < 0 || sinceRaw === "") {
    return c.json({ error: "invalid_since_bytes", message: "sinceBytes must be a non-negative safe integer." }, 400);
  }
  // Cap the served suffix — the caller polls; a runaway record must not become a runaway response.
  const MAX_SUFFIX_BYTES = 8 * 1024 * 1024;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error("record is not a regular file");
      const totalBytes = stat.size;
      // Identity and bytes come from the same open file. Appends preserve this identity;
      // replacing a rollout at the same path changes it, even if its native id is unchanged.
      const generationId = JSON.stringify([occupant?.generationUuid ?? null, sessionId, transcriptPath, stat.dev, stat.ino, stat.birthtimeMs]);
      if (runtime === "codex") {
        let header = "";
        for (let offset = 0; offset < Math.min(totalBytes, MAX_SUFFIX_BYTES) && !header.includes("\n");) {
          const chunk = Buffer.alloc(Math.min(64 * 1024, totalBytes - offset, MAX_SUFFIX_BYTES - offset));
          const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
          if (!n) break;
          header += chunk.subarray(0, n).toString("utf8");
          offset += n;
        }
        let meta;
        try { meta = JSON.parse(header.slice(0, header.indexOf("\n"))); } catch { /* explicit no-answer below */ }
        if (meta?.type !== "session_meta" || meta.payload?.id !== sessionId) {
          return c.json({ error: "record_identity_mismatch", message: `The rollout header does not identify current thread '${sessionId}'.` }, 409);
        }
      }
      if (sinceRaw === undefined) return c.json({ generationId, sessionId, runtime, totalBytes });
      if (since > totalBytes) return c.json({ error: "record_truncated", message: "Generation record shrank below the requested byte boundary." }, 409);
      const length = Math.min(totalBytes - since, MAX_SUFFIX_BYTES);
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, since);
      // Is sinceBytes a line start? Only the byte before it can say (a raw offset may land inside a line, even a token).
      const before = Buffer.alloc(1);
      const startsAtLine = since === 0 || (fs.readSync(fd, before, 0, 1, since - 1) === 1 && before[0] === 0x0a);
      return c.json({ generationId, sessionId, runtime, totalBytes, suffix: redactedRecordView(buf.subarray(0, read).toString("utf8"), startsAtLine, matchesPiece), truncated: totalBytes - since > read, ...(matchesPiece ? { pieceMatching: true } : {}) });
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return c.json({ error: "record_unreadable", message: `Generation record for '${sessionName}' is unreadable: ${(err as Error).message}` }, 409);
  }
});
