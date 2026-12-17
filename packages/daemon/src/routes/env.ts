import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { ServiceOrchestrator } from "../domain/service-orchestrator.js";
import type { ComposeServicesAdapter } from "../adapters/compose-services-adapter.js";
import { rigId as mintRigId } from "../domain/rig-id.js";

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    rigRepo: c.get("rigRepo") as RigRepository,
    serviceOrchestrator: c.get("serviceOrchestrator") as ServiceOrchestrator | undefined,
    composeAdapter: c.get("composeAdapter") as ComposeServicesAdapter | undefined,
  };
}

export function envRoutes(): Hono {
  const app = createRouteApp();

  // GET /api/rigs/:rigId/env — env status with fresh receipt
  app.get("/", async (c) => {
    const rigText = c.req.param("rigId");
    if (!rigText) return c.json({ error: "Missing rigId" }, 400);
    const rigId = mintRigId(rigText);

    const { rigRepo, serviceOrchestrator } = getDeps(c);
    const record = rigRepo.getServicesRecord(rigId);
    if (!record) {
      return c.json({ ok: true, hasServices: false });
    }

    // Refresh receipt with honest probe tracking
    let receipt: unknown = null;
    let probeStatus: "fresh" | "stale" | "no_orchestrator" = "no_orchestrator";
    let probeError: string | undefined;
    if (record.latestReceiptJson) {
      try { receipt = JSON.parse(record.latestReceiptJson); }
      catch { probeError = "Cached service receipt could not be parsed"; }
    }
    if (serviceOrchestrator) {
      try {
        const fresh = await serviceOrchestrator.captureReceipt(rigId);
        if (fresh) {
          receipt = fresh;
          probeStatus = "fresh";
          probeError = undefined;
        } else {
          probeStatus = "stale";
          probeError = "Probe returned no receipt — services record may no longer exist";
        }
      } catch (err) {
        probeStatus = "stale";
        probeError = (err as Error).message;
      }
    }

    // Parse surfaces from specJson (best-effort)
    let surfaces: unknown = undefined;
    try {
      const spec = JSON.parse(record.specJson) as Record<string, unknown>;
      if (spec["surfaces"]) surfaces = spec["surfaces"];
    } catch { /* safe default */ }

    return c.json({
      ok: true,
      hasServices: true,
      kind: record.kind,
      composeFile: record.composeFile,
      projectName: record.projectName,
      receipt,
      probeStatus,
      ...(probeError ? { probeError } : {}),
      ...(surfaces ? { surfaces } : {}),
    });
  });

  // GET /api/rigs/:rigId/env/logs — service logs
  app.get("/logs", async (c) => {
    const rigText = c.req.param("rigId");
    if (!rigText) return c.json({ error: "Missing rigId" }, 400);
    const rigId = mintRigId(rigText);

    const { rigRepo, composeAdapter } = getDeps(c);
    const record = rigRepo.getServicesRecord(rigId);
    if (!record) {
      return c.json({ error: "No services configured for this rig" }, 404);
    }

    if (!composeAdapter) {
      return c.json({ error: "Compose adapter not available" }, 500);
    }

    const service = c.req.query("service");
    const tailStr = c.req.query("tail");
    const tail = tailStr ? parseInt(tailStr, 10) : 100;

    let spec: { profiles?: string[] } = {};
    try { spec = JSON.parse(record.specJson) as { profiles?: string[] }; } catch { /* empty */ }

    const result = await composeAdapter.logs({
      composeFile: record.composeFile,
      projectName: record.projectName,
      profiles: spec.profiles,
      service: service !== undefined && service.length > 0 ? service : undefined,
      tail,
    });

    if (!result.ok) {
      return c.json({ error: result.error }, 500);
    }

    return c.json({ ok: true, output: result.output });
  });

  // POST /api/rigs/:rigId/env/down — tear down services
  app.post("/down", async (c) => {
    const rigText = c.req.param("rigId");
    if (!rigText) return c.json({ error: "Missing rigId" }, 400);
    const rigId = mintRigId(rigText);

    const { rigRepo, serviceOrchestrator } = getDeps(c);
    const record = rigRepo.getServicesRecord(rigId);
    if (!record) {
      return c.json({ error: "No services configured for this rig" }, 404);
    }

    if (!serviceOrchestrator) {
      return c.json({ error: "Service orchestrator not available" }, 500);
    }

    const body = await c.req.json<{ volumes?: unknown } | null>().catch(() => null);
    const volumes = body?.volumes;

    const result = volumes === true
      ? await serviceOrchestrator.teardown(rigId, { policyOverride: "down_and_volumes" })
      : await serviceOrchestrator.teardown(rigId);

    if (!result.ok) {
      return c.json({ ok: false, error: result.error }, 500);
    }

    return c.json({ ok: true, ...(result.kept ? { kept: result.kept } : {}) });
  });

  return app;
}
