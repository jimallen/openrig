import { createRouteApp } from "../middleware/json-body-error.js";
import type { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import type { BootstrapRepository } from "../domain/bootstrap-repository.js";
import { readBundleInstallMetadataBestEffort } from "../domain/bundle/bundle-install-operation.js";
import type { BundleIo } from "../domain/bundle/bundle-io.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { bundleInstallOperationOf } from "./bundle-install-of.js";
import type { Hono } from "hono";

export const bootstrapRoutes: Hono = createRouteApp();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    bootstrapOrchestrator: c.get("bootstrapOrchestrator") as BootstrapOrchestrator,
    bootstrapRepo: c.get("bootstrapRepo") as BootstrapRepository,
    bundleIo: c.get("bundleIo") as BundleIo | undefined,
    rigRepo: c.get("rigRepo") as RigRepository | undefined,
    tmuxAdapter: c.get("tmuxAdapter") as { deliveryGuard?: { lifecycleHeld(nodeId: NodeId): boolean } | undefined } | undefined,
  };
}

function applyFailureStatus(result: { stages: { stage: string; status: string; detail: unknown }[] }): 400 | 409 | 500 {
  const hasBlocked = result.stages.some((s) => s.status === "blocked");
  const hasBadRequest = result.stages.some((s) => {
    if (s.stage !== "resolve_spec") return false;
    const detail = s.detail as { code?: string } | undefined;
    return detail?.code === "file_not_found" || detail?.code === "parse_error" || detail?.code === "validation_failed" || detail?.code === "invalid_cwd" || detail?.code === "bundle_version_mismatch" || detail?.code === "target_root_required" || detail?.code === "configuration_not_applicable";
  });
  return hasBlocked ? 409 : hasBadRequest ? 400 : 500;
}

/** Map failed plan result to HTTP status using structured stage codes */
function planFailureStatus(result: { stages: { stage: string; status: string; detail: unknown }[] }): 400 | 409 | 500 {
  const failedStage = result.stages.find((s) => s.status === "failed" || s.status === "blocked");
  if (!failedStage) return 500;

  if (failedStage.stage === "resolve_spec") {
    const detail = failedStage.detail as { code?: string } | undefined;
    if (detail?.code === "file_not_found" || detail?.code === "parse_error" || detail?.code === "validation_failed" || detail?.code === "invalid_cwd" || detail?.code === "bundle_version_mismatch" || detail?.code === "configuration_not_applicable") {
      return 400;
    }
    return 500;
  }

  if (failedStage.status === "blocked") return 409;
  return 500;
}

// POST /api/bootstrap/plan
bootstrapRoutes.post("/plan", async (c) => {
  const { bootstrapOrchestrator, bundleIo, rigRepo, tmuxAdapter } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;
  const sourceKind = typeof body["sourceKind"] === "string" ? body["sourceKind"] : undefined;
  const skipVersionCheck = body["skipVersionCheck"] === true;
  const cliVersion = typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined;

  if (!sourceRef) {
    return c.json({ error: "sourceRef is required" }, 400);
  }

  // Concurrency lock — consistent state during plan
  if (!bootstrapOrchestrator.tryAcquire(sourceRef)) {
    return c.json({ error: "Bootstrap already in progress for this spec", code: "conflict" }, 409);
  }

  try {
    if (sourceKind === "rig_bundle") {
      const operation = bundleInstallOperationOf({ bootstrapOrchestrator, bundleIo, rigRepo, tmuxAdapter });
      const outcome = await operation.execute({
        policy: "local_bootstrap",
        bundlePath: sourceRef,
        plan: true,
        autoApprove: false,
        nonInterruptive: undefined,
        targetRoot: undefined,
        cwdOverride,
        skipVersionCheck,
        cliVersion,
        force: false,
      }, { bundleManifest: {}, rigName: undefined });
      switch (outcome.kind) {
        case "conflict": return c.json(outcome.conflict, 400);
        case "plan": return outcome.result.status === "planned"
          ? c.json(outcome.result, 200)
          : c.json(outcome.result, planFailureStatus(outcome.result));
        case "plan_error": return c.json({ error: outcome.error }, 500);
        case "completed": return c.json(outcome.response, 201);
        case "partial": return c.json(outcome.response, 200);
        case "failed": return c.json(outcome.result, planFailureStatus(outcome.result));
        case "apply_error": return c.json({ runId: outcome.runId, status: "failed", error: outcome.error }, 500);
      }
    }

    const result = await bootstrapOrchestrator.bootstrap({
      mode: "plan",
      bundleInstallPolicy: "local_bootstrap",
      sourceRef,
      cwdOverride,
      skipVersionCheck,
      cliVersion,
      sourceKind,
    });

    // The orchestrator settled the run and published its outcome (workspaces-43k2.43).
    if (result.status === "planned") return c.json(result, 200);
    return c.json(result, planFailureStatus(result));
  } finally {
    bootstrapOrchestrator.release(sourceRef);
  }
});

// POST /api/bootstrap/apply
bootstrapRoutes.post("/apply", async (c) => {
  const { bootstrapOrchestrator, bundleIo, rigRepo, tmuxAdapter } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";

  if (!sourceRef) {
    return c.json({ error: "sourceRef is required" }, 400);
  }

  // Concurrency lock — acquire before creating run
  if (!bootstrapOrchestrator.tryAcquire(sourceRef)) {
    return c.json({ error: "Bootstrap already in progress for this spec", code: "conflict" }, 409);
  }

  const sourceKind = typeof body["sourceKind"] === "string" ? body["sourceKind"] : "rig_spec";
  const autoApprove = body["autoApprove"] === true;
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;
  const targetRoot = typeof body["targetRoot"] === "string" ? body["targetRoot"] : undefined;
  const approvedActionKeys = Array.isArray(body["approvedActionKeys"]) ? body["approvedActionKeys"] as string[] : undefined;
  const skipVersionCheck = body["skipVersionCheck"] === true;
  const cliVersion = typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined;

  try {
    if (sourceKind === "rig_bundle") {
      const installMeta = await readBundleInstallMetadataBestEffort(bundleIo ?? bootstrapOrchestrator.bundleIo, sourceRef);
      const operation = bundleInstallOperationOf({ bootstrapOrchestrator, bundleIo, rigRepo, tmuxAdapter });
      const outcome = await operation.execute({
        policy: "local_bootstrap",
        bundlePath: sourceRef,
        plan: false,
        autoApprove,
        nonInterruptive: undefined,
        targetRoot,
        cwdOverride,
        approvedActionKeys,
        skipVersionCheck,
        cliVersion,
        force: false,
      }, installMeta);
      switch (outcome.kind) {
        case "conflict": return c.json(outcome.conflict, 400);
        case "plan": return c.json(outcome.result, outcome.result.status === "planned" ? 200 : planFailureStatus(outcome.result));
        case "plan_error": return c.json({ error: outcome.error }, 500);
        case "completed": return c.json(outcome.response, 201);
        case "partial": return c.json(outcome.response, 200);
        case "failed": return c.json(outcome.result, applyFailureStatus(outcome.result));
        case "apply_error": return c.json({ runId: outcome.runId, status: "failed", error: outcome.error }, 500);
      }
    }

    // The run starts (running, with bootstrap.started, in one commit) BEFORE orchestrator work.
    const run = bootstrapOrchestrator.startRun(sourceKind, sourceRef);

    let result;
    try {
      result = await bootstrapOrchestrator.bootstrap({
        mode: "apply",
        bundleInstallPolicy: "local_bootstrap",
        sourceRef,
        sourceKind,
        cwdOverride,
        targetRoot,
        autoApprove,
        approvedActionKeys,
        runId: run.id,
        skipVersionCheck,
        cliVersion,
      });
    } catch (err) {
      // Exception boundary: the run settles as failed unless it already settled (workspaces-43k2.43).
      const errorMsg = err instanceof Error ? err.message : (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string" ? (err as { message: string }).message : "bootstrap failed");
      bootstrapOrchestrator.failRun(run, errorMsg);
      return c.json({ runId: run.id, status: "failed", error: errorMsg }, 500);
    }

    // The orchestrator settled the run and published its outcome.
    if (result.status === "completed") {
      return c.json(result, 201);
    } else if (result.status === "partial") {
      return c.json(result, 200);
    } else {
      return c.json(result, applyFailureStatus(result));
    }
  } finally {
    bootstrapOrchestrator.release(sourceRef);
  }
});

// GET /api/bootstrap/:id
bootstrapRoutes.get("/:id", (c) => {
  const { bootstrapRepo } = getDeps(c);
  const id = c.req.param("id");

  const run = bootstrapRepo.getRun(id);
  if (!run) {
    return c.json({ error: "Bootstrap run not found" }, 404);
  }

  const actions = bootstrapRepo.getRunActions(id);
  return c.json({ ...run, actions });
});

// GET /api/bootstrap
bootstrapRoutes.get("/", (c) => {
  const { bootstrapRepo } = getDeps(c);
  return c.json(bootstrapRepo.listRuns());
});
