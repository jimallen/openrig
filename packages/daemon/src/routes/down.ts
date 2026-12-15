import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import type { Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { RigNotFoundError } from "../domain/errors.js";
import { rigId as mintRigId } from "../domain/rig-id.js";
import { rigAdviceHandle } from "../domain/rig-ref.js";
import type { Hono } from "hono";

export const downRoutes: Hono = createRouteApp();

function getDeps(c: Context) {
  return {
    teardownOrchestrator: c.get("teardownOrchestrator"),
  };
}

/**
 * POST /api/down — tear down a rig.
 * @param rigId - required rig identifier
 * @param delete - optional, remove rig record after stop
 * @param force - optional, kill sessions immediately
 * @param snapshot - optional, snapshot before teardown
 * @returns TeardownResult
 */
downRoutes.post("/", async (c) => {
  const { teardownOrchestrator } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const rigIdText = typeof body["rigId"] === "string" ? body["rigId"] : "";
  const deleteRig = body["delete"] === true;
  const force = body["force"] === true;
  const snapshot = body["snapshot"] === true;

  if (!rigIdText) {
    return c.json({ error: "rigId is required" }, 400);
  }
  const rigId = mintRigId(rigIdText);

  try {
    const result = await teardownOrchestrator.teardown(rigId, {
      delete: deleteRig,
      force,
      snapshot,
    });

    // Determine HTTP status
    if (deleteRig && !result.deleted) {
      if (result.deleteBlocked) {
        return c.json(result, 409);
      }
      return c.json(result, 500);
    }

    // Include rig name + canonical advice-handle uniqueness in response for post-command handoff (workspaces-1kzs3 F509)
    const rigRepo = c.get("rigRepo");
    const rig = rigRepo.getRig(rigId);
    const rigName = rig?.rig.name ?? null;
    const isUniqueName = rigName !== null && rigAdviceHandle(rigRepo, rigId, rigName) === rigName;
    const enriched = { ...result, rigName, isUniqueName };
    return c.json(enriched, 200);
  } catch (err) {
    if (err instanceof DeliveryGuardError) throw err;
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return c.json({ error: (err as Error).message }, 500);
  }
});
