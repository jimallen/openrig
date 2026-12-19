import fs from "node:fs";
import nodePath from "node:path";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { PackageRepository } from "../domain/bundle/package-repository.js";
import type { InstallRepository } from "../domain/install-repository.js";
import { InstallRollbackRefusal, type InstallEngine } from "../domain/install-engine.js";
import type { PackageInstallService } from "../domain/bundle/package-install-service.js";
import type { FsOps } from "../domain/bundle/package-resolver.js";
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
  getDeps(c).packageInstallService.validate(result.resolved);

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

  const plan = getDeps(c).packageInstallService.plan({ resolved: result.resolved, targetRoot, runtime, allowMerge, fsOps, ...(roleName !== undefined ? { roleName } : {}) });
  if (!plan.ok) return c.json({ error: plan.error, code: "plan_error" }, 400);
  return c.json(plan.report);
});

// POST /api/packages/install
packagesRoutes.post("/install", async (c) => {
  const { packageInstallService } = getDeps(c);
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
  const report = packageInstallService.installWithEvents({ resolved, targetRoot, runtime, allowMerge, fsOps, ...(roleName !== undefined ? { roleName } : {}) });
  const packageName = resolved.manifest.name;
  if (!report.ok) {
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
  const { installEngine } = getDeps(c);
  const installId = c.req.param("installId");

  try {
    const result = installEngine.rollback(installId);
    return c.json(result);
  } catch (err) {
    if (err instanceof InstallRollbackRefusal) {
      if (err.code === "install_not_found") return c.json({ error: err.message }, 404);
      return c.json({ error: err.message, code: "not_applied", status: err.status }, 409);
    }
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
