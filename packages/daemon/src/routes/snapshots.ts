import type { Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { RigNotFoundError } from "../domain/errors.js";
import { UnreadableSnapshotError, snapshotListingEntryView } from "../domain/snapshot-repository.js";
import { deriveRestoreAttemptReceipt } from "../domain/restore-attempt-receipt.js";
import { rigId as mintRigId } from "../domain/rig-id.js";
import { resolveNodeReference } from "../domain/node-reference.js";
import type { NodeId } from "../domain/node-id.js";
import { isSnapshotCaptureKind } from "../domain/snapshot-occupant-reading.js";
import type { Hono } from "hono";

export const snapshotsRoutes: Hono = createRouteApp();
export const restoreRoutes: Hono = createRouteApp();

function getDeps(c: Context) {
  return {
    snapshotCapture: c.get("snapshotCapture"),
    snapshotRepo: c.get("snapshotRepo"),
    restoreOrchestrator: c.get("restoreOrchestrator"),
    // OPR.0.4.3.20 FR-4 — for refresh-before-serialize on manual snapshots.
    resumeMetadataRefresher: c.get("resumeMetadataRefresher"),
    sessionRecords: c.get("sessionRecords"),
    rigRepo: c.get("rigRepo"),
    eventBus: c.get("eventBus"),
  };
}

function requireRigId(c: Context) {
  const rigIdParam = c.req.param("rigId");
  if (!rigIdParam) throw new Error("Missing required :rigId route parameter");
  return mintRigId(rigIdParam);
}

// POST /api/rigs/:rigId/snapshots
snapshotsRoutes.post("/", async (c) => {
  const rigId = requireRigId(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const requestedKind = typeof body["kind"] === "string" ? body["kind"] : "manual";
  // workspaces-xdac4: a snapshot kind decides how the capture reads each seat's occupant, so only a kind with a decision is captured.
  if (!isSnapshotCaptureKind(requestedKind)) {
    return c.json({ error: `Unknown snapshot kind '${requestedKind}'. Omit kind for a manual snapshot.` }, 400);
  }
  const kind = requestedKind;
  const { snapshotCapture, resumeMetadataRefresher, sessionRecords, rigRepo } = getDeps(c);

  try {
    // OPR.0.4.3.20 FR-4 — refresh live tokens before serialize, in its OWN
    // try/catch so a refresh throw NEVER skips the snapshot (guard caveat).
    const maybeDep = <T>(value: T): T | undefined => value;
    if (resumeMetadataRefresher && maybeDep(sessionRecords)) {
      try {
        // fillNullOnly: a routine snapshot refresh fills null tokens (lightweight
        // sidecar/pid-log reads) but NEVER clears a present token nor spawns a
        // `claude --resume` probe (rev1 fix — keep stale-present for FR-6, no
        // recurring probe blast radius).
        await resumeMetadataRefresher.refresh(
          sessionRecords.latestLiveSessionsOfRig(rigId),
          { fillNullOnly: true },
        );
      } catch { /* best-effort — the snapshot still writes below */ }
    }
    let intendedNodeIds: NodeId[] | undefined;
    if (body["intendedSeats"] !== undefined) {
      if (!Array.isArray(body["intendedSeats"])) {
        return c.json({ error: "intendedSeats must be a non-empty array of node references" }, 400);
      }
      const rawRequested = body["intendedSeats"] as unknown[];
      if (rawRequested.length === 0 || !rawRequested.every((value) => typeof value === "string" && value.trim().length > 0)) {
        return c.json({ error: "intendedSeats must be a non-empty array of node references" }, 400);
      }
      const requested = rawRequested.map((value) => (value as string).trim());
      const rig = rigRepo.getRig(rigId);
      if (!rig) throw new RigNotFoundError(rigId);
      intendedNodeIds = requested.map((ref) => resolveNodeReference(rig.nodes, ref)?.id).filter((id): id is NodeId => id !== undefined);
      if (intendedNodeIds.length !== requested.length || new Set(intendedNodeIds).size !== intendedNodeIds.length) {
        return c.json({ error: "Every intendedSeats entry must name a unique node in the target rig" }, 400);
      }
    }
    const snapshot = snapshotCapture.captureSnapshot(rigId, kind, { intendedNodeIds });
    return c.json(snapshot, 201);
  } catch (err) {
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return c.json({ error: "Failed to capture snapshot" }, 500);
  }
});

// GET /api/rigs/:rigId/restore/status/:attemptId — derived, read-only receipt.
restoreRoutes.get("/status/:attemptId", (c) => {
  const rigId = requireRigId(c);
  const attemptId = Number(c.req.param("attemptId"));
  if (!Number.isSafeInteger(attemptId) || attemptId < 1) {
    return c.json({ error: "attemptId must be a positive integer", code: "invalid_attempt_id" }, 400);
  }
  const { eventBus } = getDeps(c);
  const receipt = deriveRestoreAttemptReceipt(eventBus.eventLog, rigId, attemptId);
  if (!receipt.ok) {
    const status = receipt.code === "attempt_not_found" || receipt.code === "attempt_wrong_rig" ? 404
      : receipt.code === "attempt_incomplete" ? 409
      : 500;
    return c.json({ error: receipt.message, code: receipt.code }, status);
  }
  return c.json(receipt);
});

// GET /api/rigs/:rigId/snapshots
snapshotsRoutes.get("/", (c) => {
  const rigId = requireRigId(c);
  const { snapshotRepo } = getDeps(c);
  return c.json(snapshotRepo.listSnapshots(rigId).map(snapshotListingEntryView));
});

// GET /api/rigs/:rigId/snapshots/:id
snapshotsRoutes.get("/:id", (c) => {
  const id = c.req.param("id");
  const { snapshotRepo } = getDeps(c);

  let snapshot;
  try {
    snapshot = snapshotRepo.getSnapshot(id);
  } catch (err) {
    // OF-51: a damaged saved snapshot is named as damaged, not a 500.
    if (err instanceof UnreadableSnapshotError) return c.json({ error: err.message, code: "snapshot_unreadable" }, 422);
    throw err;
  }
  const rigId = requireRigId(c);
  if (snapshot?.rigId !== rigId) {
    return c.json({ error: "Snapshot not found" }, 404);
  }

  return c.json(snapshot);
});

// POST /api/rigs/:rigId/restore/:snapshotId
//
// L3: returns `{ ok: true, attemptId, status: "started", rigId }` AS SOON AS the
// orchestrator has emitted `restore.started`, BEFORE per-node restore work
// completes. The persisted `restore.started` event seq IS the attempt id
// (Decision 1: no separate restore_attempts table). Per-node work continues in
// the background; clients query event log / node inventory to follow progress.
//
// Pre-restore validation failures and other "couldn't even start" errors return
// the original error payloads with appropriate HTTP status codes (404/409/500),
// because in those cases no `restore.started` event was emitted.
restoreRoutes.post("/:snapshotId", async (c) => {
  const snapshotId = c.req.param("snapshotId");
  const { snapshotRepo, restoreOrchestrator } = getDeps(c);

  // Cross-rig guard: verify snapshot belongs to this rig
  let snapshot;
  try {
    snapshot = snapshotRepo.getSnapshot(snapshotId);
  } catch (err) {
    if (err instanceof UnreadableSnapshotError) return c.json({ error: err.message, code: "snapshot_unusable" }, 409);
    throw err;
  }
  const rigId = requireRigId(c);
  if (snapshot?.rigId !== rigId) {
    return c.json({ error: "Snapshot not found" }, 404);
  }

  const adapters = c.get("runtimeAdapters");
  const fs = await import("node:fs");

  return new Promise<Response>((resolve) => {
    let resolved = false;

    const maybeDep = <T>(value: T): T | undefined => value;
    const restorePromise = restoreOrchestrator.restore(snapshotId, {
      adapters: maybeDep(adapters) ?? {},
      fsOps: { exists: (p: string) => fs.existsSync(p) },
      onAttemptStarted: (attemptId) => {
        if (resolved) return;
        resolved = true;
        // Per-node restore work runs in background; client receives attemptId
        // immediately and can poll /api/events or node inventory for progress.
        resolve(c.json({ ok: true, attemptId, status: "started", rigId }, 202));
      },
    });

    restorePromise
      .then((outcome) => {
        if (resolved) {
          // Background path: response already sent. Per-node failures are in
          // the event log; no need to do anything here.
          return;
        }
        // Pre-restore-started error path: no `restore.started` was emitted, so
        // the route should respond with the original error mapping.
        resolved = true;
        if (!outcome.ok) {
          if (outcome.code === "pre_restore_validation_failed") {
            resolve(c.json({
              error: outcome.message,
              code: outcome.code,
              ...outcome.result,
              remediation: outcome.result.blockers?.map((blocker) => blocker.remediation) ?? [],
            }, 409));
            return;
          }
          const status = outcome.code === "snapshot_not_found" || outcome.code === "rig_not_found"
            ? 404
            : outcome.code === "snapshot_unusable" || outcome.code === "restore_in_progress" || outcome.code === "rig_not_stopped" || outcome.code === "saved_row_damaged" || outcome.code === "rig_archived"
            ? 409
            : 500;
          resolve(c.json({ error: outcome.message, code: outcome.code }, status));
          return;
        }
        // Defensive: outcome.ok with no onAttemptStarted firing means the
        // orchestrator emitted restore.started but the callback was somehow
        // bypassed. Surface the result anyway with a synthesized attemptId.
        resolve(c.json({ ok: true, attemptId: -1, status: "completed", rigId, result: outcome.result }, 200));
      })
      .catch((err: unknown) => {
        if (resolved) return;
        resolved = true;
        resolve(c.json({
          error: err instanceof Error ? err.message : String(err),
          code: "restore_error",
        }, 500));
      });
  });
});
