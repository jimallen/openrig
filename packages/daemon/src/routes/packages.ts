import fs from "node:fs";
import nodePath from "node:path";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { PackageRepository } from "../domain/bundle/package-repository.js";
import type { InstallRepository } from "../domain/install-repository.js";
import type { InstallEngine } from "../domain/install-engine.js";
import type { PackageInstallService } from "../domain/bundle/package-install-service.js";
import { InstallPlanner } from "../domain/install-planner.js";
import { detectConflicts } from "../domain/conflict-detector.js";
import { applyPolicy } from "../domain/install-policy.js";
import type { FsOps } from "../domain/bundle/package-resolver.js";
import type { EventBus } from "../domain/event-bus.js";
import { resolvePackage } from "../domain/bundle/package-resolve-helper.js";
import { isNativeRuntime } from "../domain/runtime.js";
import type { Hono } from "hono";

export const packagesRoutes: Hono = createRouteApp();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    packageRepo: c.get("packageRepo") as PackageRepository,
    installRepo: c.get("installRepo") as InstallRepository,
    installEngine: c.get("installEngine") as InstallEngine,
    packageInstallService: c.get("packageInstallService") as PackageInstallService,
    eventBus: c.get("eventBus") as EventBus,
  };
}

function realFsOps(): FsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    exists: (p) => fs.existsSync(p),
    listFiles: (dirPath) => {
      const results: string[] = [];
      function walk(dir: string, prefix: string) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            walk(nodePath.join(dir, entry.name), nodePath.join(prefix, entry.name));
          } else {
            results.push(prefix ? nodePath.join(prefix, entry.name) : entry.name);
          }
        }
      }
      walk(dirPath, "");
      return results;
    },
  };
}

// POST /api/packages/validate
packagesRoutes.post("/validate", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const cwd = typeof body["cwd"] === "string" ? body["cwd"] : process.cwd();

  if (!sourceRef) {
    return c.json({ valid: false, error: "sourceRef is required" }, 400);
  }

  const result = resolvePackage(sourceRef, cwd, realFsOps());
  if (!result.ok) {
    if (result.kind === "validation") {
      return c.json({ valid: false, errors: result.errors }, 400);
    }
    return c.json({ valid: false, error: result.error }, 400);
  }

  const m = result.resolved.manifest;
  const { eventBus } = getDeps(c);
  eventBus.emit({ type: "package.validated", packageName: m.name, valid: true });

  return c.json({
    valid: true,
    manifest: {
      name: m.name,
      version: m.version,
      summary: m.summary,
      runtimes: m.compatibility.runtimes,
      exportCounts: {
        skills: m.exports.skills?.length ?? 0,
        guidance: m.exports.guidance?.length ?? 0,
        agents: m.exports.agents?.length ?? 0,
        hooks: m.exports.hooks?.length ?? 0,
        mcp: m.exports.mcp?.length ?? 0,
      },
      roles: m.roles?.map((r) => ({ name: r.name, description: r.description })) ?? [],
      requirements: m.requirements ? {
        cliTools: m.requirements.cliTools?.map((t) => ({ name: t.name })) ?? [],
        systemPackages: m.requirements.systemPackages?.map((p) => ({ name: p.name })) ?? [],
      } : { cliTools: [], systemPackages: [] },
    },
  });
});

// POST /api/packages/plan
packagesRoutes.post("/plan", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const cwd = typeof body["cwd"] === "string" ? body["cwd"] : process.cwd();
  const targetRoot = typeof body["targetRoot"] === "string" ? body["targetRoot"] : "";
  const runtimeInput = typeof body["runtime"] === "string" ? body["runtime"] : "claude-code";
  if (!isNativeRuntime(runtimeInput)) {
    return c.json({ error: `Unknown runtime: '${runtimeInput}'. Must be 'claude-code' or 'codex'` }, 400);
  }
  const runtime = runtimeInput;
  const roleName = typeof body["roleName"] === "string" ? body["roleName"] : undefined;
  const allowMerge = body["allowMerge"] === true;

  if (!sourceRef || !targetRoot) {
    return c.json({ error: "sourceRef and targetRoot are required" }, 400);
  }

  const fsOps = realFsOps();
  const result = resolvePackage(sourceRef, cwd, fsOps);
  if (!result.ok) {
    if (result.kind === "validation") {
      return c.json({ error: "Invalid manifest", errors: result.errors }, 400);
    }
    return c.json({ error: result.error }, 400);
  }

  let plan, refined, policyResult;
  try {
    const planner = new InstallPlanner(fsOps);
    plan = planner.plan(result.resolved, targetRoot, runtime, { roleName });
    refined = detectConflicts(plan, fsOps);
    policyResult = applyPolicy(refined, { allowMerge });
  } catch (err) {
    return c.json({ error: (err as Error).message, code: "plan_error" }, 400);
  }

  // Build a set of approved entry keys for annotation
  const approvedKeys = new Set(policyResult.approved.map((e) => `${e.exportType}:${e.exportName}`));
  const rejectedKeys = new Set(policyResult.rejected.map((r) => `${r.entry.exportType}:${r.entry.exportName}`));
  const noOpKeys = new Set(refined.noOps.map((e) => `${e.exportType}:${e.exportName}`));
  const conflictKeys = new Set(refined.conflicts.map((e) => `${e.exportType}:${e.exportName}`));

  const annotatedEntries = refined.entries.map((e) => {
    const key = `${e.exportType}:${e.exportName}`;
    let policyStatus: string;
    if (noOpKeys.has(key)) policyStatus = "noop";
    else if (conflictKeys.has(key)) policyStatus = "conflict";
    else if (e.deferred) policyStatus = "deferred";
    else if (approvedKeys.has(key)) policyStatus = "approved";
    else if (rejectedKeys.has(key)) policyStatus = "rejected";
    else policyStatus = "unknown";
    return { ...e, policyStatus };
  });

  const { eventBus } = getDeps(c);
  eventBus.emit({
    type: "package.planned",
    packageName: refined.packageName,
    actionable: policyResult.approved.length,
    deferred: refined.deferred.length,
    conflicts: refined.conflicts.length,
  });

  return c.json({
    packageName: refined.packageName,
    packageVersion: refined.packageVersion,
    entries: annotatedEntries,
    actionable: policyResult.approved.length,
    deferred: refined.deferred.length,
    conflicts: refined.conflicts.length,
    noOps: refined.noOps.length,
    rejected: policyResult.rejected.length,
  });
});

// POST /api/packages/install
packagesRoutes.post("/install", async (c) => {
  const { packageInstallService, eventBus } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const cwd = typeof body["cwd"] === "string" ? body["cwd"] : process.cwd();
  const targetRoot = typeof body["targetRoot"] === "string" ? body["targetRoot"] : "";
  const installRuntimeInput = typeof body["runtime"] === "string" ? body["runtime"] : "claude-code";
  if (!isNativeRuntime(installRuntimeInput)) {
    return c.json({ error: `Unknown runtime: '${installRuntimeInput}'. Must be 'claude-code' or 'codex'` }, 400);
  }
  const runtime = installRuntimeInput;
  const roleName = typeof body["roleName"] === "string" ? body["roleName"] : undefined;
  const allowMerge = body["allowMerge"] === true;

  if (!sourceRef || !targetRoot) {
    return c.json({ error: "sourceRef and targetRoot are required" }, 400);
  }

  // Resolve with structured error handling
  const fsOps = realFsOps();
  const resolveResult = resolvePackage(sourceRef, cwd, fsOps);
  if (!resolveResult.ok) {
    if (resolveResult.kind === "validation") {
      return c.json({ error: "Invalid manifest", errors: resolveResult.errors }, 400);
    }
    return c.json({ error: resolveResult.error }, 400);
  }
  const resolved = resolveResult.resolved;

  // The pipeline is the domain service's (workspaces-43k2.14); this route only renders its report.
  const report = packageInstallService.installReport({ resolved, targetRoot, runtime, allowMerge, fsOps, ...(roleName !== undefined ? { roleName } : {}) });
  const packageName = resolved.manifest.name;
  if (!report.ok) {
    if (report.code !== "plan_error") {
      eventBus.emit({ type: "package.install_failed", packageName, code: report.code, message: report.message });
    }
    switch (report.code) {
      case "plan_error":
        return c.json({ error: report.message, code: report.code }, 400);
      case "conflict_blocked":
        return c.json({ error: "Unresolved conflicts", code: report.code, conflicts: report.conflicts }, 409);
      case "policy_rejected":
        return c.json({ error: report.message, code: report.code, rejected: report.rejected }, 422);
      case "manifest_hash_mismatch":
        return c.json({
          error: `Package '${packageName}' v${resolved.manifest.version} already registered with different content (manifest hash mismatch)`,
          code: report.code,
          existingHash: report.existingHash,
          currentHash: report.currentHash,
        }, 409);
      case "apply_error":
        return c.json({ error: report.message, code: report.code }, 500);
      case "verification_failed":
        return c.json({ error: report.message, code: report.code, installId: report.installId, verification: report.verification }, 500);
    }
  }

  const { result, verification, policyRejected } = report;
  eventBus.emit({
    type: "package.installed",
    packageName,
    packageVersion: resolved.manifest.version,
    installId: result.installId,
    applied: result.applied.length,
    deferred: result.deferred.length,
  });

  return c.json({
    installId: result.installId,
    packageId: report.packageId,
    packageName,
    applied: result.applied,
    deferred: result.deferred,
    conflicts: result.conflicts,
    verification,
    ...(policyRejected.length > 0 ? { policyRejected } : {}),
  }, 201);
});

// POST /api/packages/:installId/rollback
packagesRoutes.post("/:installId/rollback", (c) => {
  const { installEngine, installRepo } = getDeps(c);
  const installId = c.req.param("installId");

  const install = installRepo.getInstall(installId);
  if (!install) {
    return c.json({ error: "Install not found" }, 404);
  }

  if (install.status !== "applied") {
    return c.json({ error: "Install is not in applied state", code: "not_applied", status: install.status }, 409);
  }

  try {
    const result = installEngine.rollback(installId);
    const { eventBus } = getDeps(c);
    eventBus.emit({ type: "package.rolledback", installId, restored: result.restored.length });
    return c.json(result);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

// GET /api/packages/summary — packages with install count + latest status
// NOTE: Must be registered before GET / to avoid route collision
packagesRoutes.get("/summary", (c) => {
  const { packageRepo } = getDeps(c);
  return c.json(packageRepo.listPackageSummaries());
});

// GET /api/packages
packagesRoutes.get("/", (c) => {
  const { packageRepo } = getDeps(c);
  return c.json(packageRepo.listPackages());
});

// GET /api/packages/installs/:installId/journal
// NOTE: Must be registered before /:packageId/installs to avoid route collision
packagesRoutes.get("/installs/:installId/journal", (c) => {
  const { installRepo } = getDeps(c);
  const installId = c.req.param("installId");

  const install = installRepo.getInstall(installId);
  if (!install) {
    return c.json({ error: "Install not found" }, 404);
  }

  return c.json(installRepo.getJournalEntries(installId));
});

// GET /api/packages/:packageId
// NOTE: Registered after /summary and /installs/:installId/journal to avoid collision
packagesRoutes.get("/:packageId", (c) => {
  const { packageRepo } = getDeps(c);
  const packageId = c.req.param("packageId");
  const pkg = packageRepo.getPackage(packageId);
  if (!pkg) {
    return c.json({ error: "Package not found" }, 404);
  }
  return c.json(pkg);
});

// GET /api/packages/:packageId/installs
packagesRoutes.get("/:packageId/installs", (c) => {
  const { installRepo } = getDeps(c);
  const packageId = c.req.param("packageId");
  return c.json(installRepo.listInstallSummaries(packageId));
});

// NOTE: /api/packages/validate-agentspec was moved to /api/agents/validate (agents.ts)
