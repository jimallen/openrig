import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { createTestApp } from "./helpers/test-app.js";
import { composePackageInstallService } from "../src/adapters/sqlite-install-repository.js";
import { resolvePackage } from "../src/domain/bundle/package-resolve-helper.js";
import type { FsOps } from "../src/domain/bundle/package-resolver.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function parseJson(raw: string): PackageEventPayload {
  return JSON.parse(raw) as PackageEventPayload;
}

interface ValidateManifestSummary {
  name: string;
  version: string;
  summary: string;
  runtimes: string[];
  exportCounts: { skills: number };
  roles: { name: string; description: string }[];
  requirements: {
    cliTools: { name: string }[];
    systemPackages: { name: string }[];
  };
}

interface ValidateResponse {
  valid: boolean;
  manifest: ValidateManifestSummary;
  errors?: string[];
  error?: string;
}

interface PlanEntry {
  exportType: string;
  policyStatus?: string;
}

interface PlanResponse {
  packageName: string;
  packageVersion: string;
  entries: PlanEntry[];
  actionable: number;
  deferred: number;
  conflicts: number;
  noOps: number;
  rejected: number;
  code?: string;
  error?: string;
  errors?: string[];
}

interface InstallResponse {
  installId: string;
  packageId: string;
  packageName: string;
  applied: { exportType: string }[];
  policyRejected: { entry: { exportType: string } }[];
  verification: { passed: boolean };
  code?: string;
  error?: string;
  errors?: string[];
  conflicts?: unknown[];
  rejected?: unknown[];
}

interface RollbackResponse {
  installId: string;
  restored: unknown[];
  deleted: unknown[];
  error?: string;
  code?: string;
  status?: string;
}

interface PackageSummaryItem {
  name: string;
  version?: string;
  installCount: number;
  latestInstallStatus: string;
}

interface InstallSummaryItem {
  id: string;
  appliedCount: number;
  deferredCount: number | null;
}

interface PackageEventPayload {
  type?: string;
  packageName?: string;
  packageVersion?: string;
  installId?: string;
  applied?: number;
  deferred?: number;
  restored?: number;
  code?: string;
  message?: string;
  valid?: boolean;
  actionable?: number;
  conflicts?: number;
}

interface AgentValidateResponse {
  valid: boolean;
  errors: string[];
}


const VALID_MANIFEST_YAML = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: A test package
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/helper
      name: helper
      supported_scopes:
        - project_shared
      default_scope: project_shared
`.trim();

const SKILL_CONTENT = "# Helper Skill\nDo helpful things.";

const GUIDANCE_MANIFEST_YAML = `
schema_version: 1
name: guidance-pkg
version: "1.0.0"
summary: A guidance package
compatibility:
  runtimes:
    - claude-code
exports:
  guidance:
    - source: guidance/rules.md
      name: rules
      kind: claude_md
      supported_scopes:
        - project_shared
      default_scope: project_shared
      merge_strategy: managed_block
`.trim();

const MIXED_MANIFEST_YAML = `
schema_version: 1
name: mixed-pkg
version: "1.0.0"
summary: Skills + guidance
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/tool
      name: tool
      supported_scopes:
        - project_shared
      default_scope: project_shared
  guidance:
    - source: guidance/rules.md
      name: rules
      kind: claude_md
      supported_scopes:
        - project_shared
      default_scope: project_shared
      merge_strategy: managed_block
`.trim();

describe("Package API routes", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let app: ReturnType<typeof createTestApp>["app"];
  let tmpDir: string;
  let pkgDir: string;
  let targetDir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-routes-"));
    pkgDir = path.join(tmpDir, "pkg");
    targetDir = path.join(tmpDir, "target");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    setup = createTestApp(db);
    app = setup.app;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writePkg(dir: string, manifestYaml: string, files?: Record<string, string>) {
    fs.writeFileSync(path.join(dir, "package.yaml"), manifestYaml);
    if (files) {
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
    }
  }

  // --- Test 1: POST /validate valid manifest → 200 ---
  it("stale role hooks produce no warning and do not block either role's installation", async () => {
    const yaml = VALID_MANIFEST_YAML + `
roles:
  - name: stale
    skills: [helper]
    hooks: [hooks/old.yaml]
  - name: current
    skills: [helper]
`;
    writePkg(pkgDir, yaml, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const request = (route: string, body: Record<string, unknown>) => app.request(`/api/packages/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, ...body }),
    });
    const validation = await request("validate", {});
    expect(validation.status).toBe(200);
    expect(await jsonOf<Record<string, unknown>>(validation)).not.toHaveProperty("warnings");
    for (const roleName of ["stale", "current"]) {
      const root = path.join(targetDir, roleName);
      fs.mkdirSync(root);
      const plan = await request("plan", { targetRoot: root, roleName });
      expect(plan.status).toBe(200);
      const planned = await jsonOf<PlanResponse>(plan);
      expect(planned).not.toHaveProperty("warnings");
      expect(planned.actionable).toBe(1);
      const installed = await request("install", { targetRoot: root, roleName });
      expect(installed.status).toBe(201);
      expect(fs.readFileSync(path.join(root, ".claude/skills/helper/SKILL.md"), "utf-8")).toBe(SKILL_CONTENT);
    }
  });

  it("POST /api/packages/validate valid manifest → 200 with manifest summary", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    const res = await app.request("/api/packages/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir }),
    });

    expect(res.status).toBe(200);
    const body = await jsonOf<ValidateResponse>(res);
    expect(body.valid).toBe(true);
    expect(body.manifest.name).toBe("test-pkg");
    expect(body.manifest.version).toBe("1.0.0");
    expect(body.manifest.summary).toBe("A test package");
    expect(body.manifest.runtimes).toContain("claude-code");
    expect(body.manifest.exportCounts.skills).toBe(1);
  });

  // --- Test 2: POST /validate invalid manifest → 400 with errors[] ---
  it("POST /api/packages/validate invalid manifest → 400 with errors array", async () => {
    writePkg(pkgDir, "schema_version: 1\n# missing name, version, etc.");

    const res = await app.request("/api/packages/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir }),
    });

    expect(res.status).toBe(400);
    const body = await jsonOf<ValidateResponse>(res);
    expect(body.valid).toBe(false);
    expect(Array.isArray(body.errors)).toBe(true);
    expect(must(body.errors).length).toBeGreaterThan(0);
    // No singular "error" field for validation failures
    expect(body.error).toBeUndefined();
  });

  // --- Test 3: POST /validate missing package.yaml → 400 with error string ---
  it("POST /api/packages/validate missing package.yaml → 400 with error string", async () => {
    const emptyDir = path.join(tmpDir, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });

    const res = await app.request("/api/packages/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: emptyDir }),
    });

    expect(res.status).toBe(400);
    const body = await jsonOf<ValidateResponse>(res);
    expect(body.valid).toBe(false);
    expect(typeof body.error).toBe("string");
    // No errors array for resolution failures
    expect(body.errors).toBeUndefined();
  });

  it("delegates plan-entry classification to the package domain", () => {
    const route = fs.readFileSync(new URL("../src/routes/packages.ts", import.meta.url), "utf8");
    const service = fs.readFileSync(new URL("../src/domain/bundle/package-install-service.ts", import.meta.url), "utf8");
    expect(service).toContain("annotatePackagePlan");
    expect(route).not.toContain("annotatePackagePlan");
  });

  it("preserves the exact plan response and invalid-runtime precedence", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const invalid = await app.request("/api/packages/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "invalid" }) });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "Unknown runtime: 'invalid'. Must be 'claude-code' or 'codex'" });
    const missing = await app.request("/api/packages/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "sourceRef and targetRoot are required" });
    const res = await app.request("/api/packages/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      packageName: "test-pkg", packageVersion: "1.0.0",
      entries: [{ exportType: "skill", exportName: "helper/SKILL.md", classification: "safe_projection", targetPath: path.join(targetDir, ".claude/skills/helper/SKILL.md"), sourcePath: path.join(pkgDir, "skills/helper/SKILL.md"), scope: "project_shared", deferred: false, policyStatus: "approved" }],
      actionable: 1, deferred: 0, conflicts: 0, noOps: 0, rejected: 0,
    });
  });

  it("preserves exact plan resolution, manifest and planning failures", async () => {
    const request = (body: Record<string, unknown>) => app.request("/api/packages/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const missingDir = path.join(tmpDir, "missing");
    const unresolved = await request({ sourceRef: missingDir, targetRoot: targetDir });
    expect(unresolved.status).toBe(400);
    expect(await unresolved.json()).toEqual({ error: `No package.yaml found at ${path.join(missingDir, "package.yaml")}` });
    writePkg(pkgDir, "schema_version: 1\n# missing required fields");
    const invalid = await request({ sourceRef: pkgDir, targetRoot: targetDir });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "Invalid manifest", errors: ["name is required and must be a string", "version is required and must be a string", "summary is required and must be a string", "compatibility.runtimes is required and must be a non-empty array", "exports is required and must be an object"] });
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const role = await request({ sourceRef: pkgDir, targetRoot: targetDir, roleName: "nonexistent" });
    expect(role.status).toBe(400);
    expect(await role.json()).toEqual({ error: "Role 'nonexistent' not found in manifest", code: "plan_error" });
  });

  // --- Test 4: POST /plan → 200 with classified entries ---
  it("POST /api/packages/plan → 200 with classified entries", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    const res = await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
      }),
    });

    expect(res.status).toBe(200);
    const body = await jsonOf<PlanResponse>(res);
    expect(body.packageName).toBe("test-pkg");
    expect(body.packageVersion).toBe("1.0.0");
    expect(Array.isArray(body.entries)).toBe(true);
    expect(body.entries.length).toBeGreaterThan(0);
    expect(typeof body.actionable).toBe("number");
    expect(typeof body.deferred).toBe("number");
    expect(typeof body.conflicts).toBe("number");
    expect(typeof body.noOps).toBe("number");
  });

  // --- Test 5: POST /install clean repo → 201 with applied + verification ---
  it("POST /api/packages/install clean repo → 201 with install result", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
      }),
    });

    expect(res.status).toBe(201);
    const body = await jsonOf<InstallResponse>(res);
    expect(body.installId).toBeTruthy();
    expect(body.packageId).toBeTruthy();
    expect(body.packageName).toBe("test-pkg");
    expect(Array.isArray(body.applied)).toBe(true);
    expect(body.applied.length).toBeGreaterThan(0);
    expect(body.verification).toBeTruthy();
    expect(body.verification.passed).toBe(true);

    // Verify file was actually written
    const skillPath = path.join(targetDir, ".claude", "skills", "helper", "SKILL.md");
    expect(fs.existsSync(skillPath)).toBe(true);
    expect(fs.readFileSync(skillPath, "utf-8")).toBe(SKILL_CONTENT);
  });

  // --- Test 6: POST /install with conflicts → 409 ---
  it("POST /api/packages/install with conflicts → 409 conflict_blocked", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    // Pre-create conflicting skill with different content
    const conflictPath = path.join(targetDir, ".claude", "skills", "helper", "SKILL.md");
    fs.mkdirSync(path.dirname(conflictPath), { recursive: true });
    fs.writeFileSync(conflictPath, "# Different content");

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
      }),
    });

    expect(res.status).toBe(409);
    const body = await jsonOf<InstallResponse>(res);
    expect(body.code).toBe("conflict_blocked");
    expect(Array.isArray(body.conflicts)).toBe(true);
    expect(must(body.conflicts).length).toBeGreaterThan(0);
  });

  // --- Test 7: POST /install with allowMerge → 201 merged guidance ---
  it("POST /api/packages/install with allowMerge → 201 merged guidance", async () => {
    writePkg(pkgDir, GUIDANCE_MANIFEST_YAML, {
      "guidance/rules.md": "Follow these rules.",
    });

    // Pre-create CLAUDE.md so guidance is classified as managed_merge
    fs.writeFileSync(path.join(targetDir, "CLAUDE.md"), "# Existing content\n");

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
        allowMerge: true,
      }),
    });

    expect(res.status).toBe(201);
    const body = await jsonOf<InstallResponse>(res);
    expect(body.applied.length).toBeGreaterThan(0);

    // Verify managed block was inserted
    const claudeMd = fs.readFileSync(path.join(targetDir, "CLAUDE.md"), "utf-8");
    expect(claudeMd).toContain("<!-- BEGIN OpenRig MANAGED BLOCK: guidance-pkg -->");
    expect(claudeMd).toContain("<!-- END OpenRig MANAGED BLOCK: guidance-pkg -->");
    expect(claudeMd).toContain("# Existing content");
  });

  // --- Test 8: POST /install mixed policy: skills approved, guidance rejected ---
  it("POST /api/packages/install mixed policy → 201 with applied + policyRejected", async () => {
    writePkg(pkgDir, MIXED_MANIFEST_YAML, {
      "skills/tool/SKILL.md": "# Tool skill",
      "guidance/rules.md": "Follow these rules.",
    });

    // Pre-create CLAUDE.md so guidance is classified as managed_merge
    fs.writeFileSync(path.join(targetDir, "CLAUDE.md"), "# Existing\n");

    // Do NOT set allowMerge — skills are safe_projection (approved), guidance is managed_merge (rejected)
    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
      }),
    });

    expect(res.status).toBe(201);
    const body = await jsonOf<InstallResponse>(res);
    // Skills were applied
    expect(body.applied.length).toBeGreaterThan(0);
    expect(body.applied.some((e) => e.exportType === "skill")).toBe(true);
    // Guidance was rejected by policy
    expect(Array.isArray(body.policyRejected)).toBe(true);
    expect(body.policyRejected.length).toBeGreaterThan(0);
    expect(body.policyRejected.some((r) => r.entry.exportType === "guidance")).toBe(true);
  });

  // --- Test 9: POST /install guidance-only without allowMerge → 422 ---
  it("POST /api/packages/install guidance-only without allowMerge → 422 policy_rejected", async () => {
    writePkg(pkgDir, GUIDANCE_MANIFEST_YAML, {
      "guidance/rules.md": "Follow these rules.",
    });

    // Pre-create CLAUDE.md so guidance is classified as managed_merge
    fs.writeFileSync(path.join(targetDir, "CLAUDE.md"), "# Existing\n");

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
        // allowMerge NOT set
      }),
    });

    expect(res.status).toBe(422);
    const body = await jsonOf<InstallResponse>(res);
    expect(body.code).toBe("policy_rejected");
    expect(Array.isArray(body.rejected)).toBe(true);
    expect(must(body.rejected).length).toBeGreaterThan(0);
  });

  // --- Test 10: POST /rollback → 200 ---
  it("POST /api/packages/:installId/rollback → 200 rollback result", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    // First install
    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    const { installId } = await jsonOf<InstallResponse>(installRes);

    // Now rollback
    const res = await app.request(`/api/packages/${installId}/rollback`, {
      method: "POST",
    });

    expect(res.status).toBe(200);
    const body = await jsonOf<RollbackResponse>(res);
    expect(body.installId).toBe(installId);
    expect(Array.isArray(body.restored)).toBe(true);
    expect(Array.isArray(body.deleted)).toBe(true);

    // Skill file should be gone (was new, no backup → deleted)
    const skillPath = path.join(targetDir, ".claude", "skills", "helper", "SKILL.md");
    expect(fs.existsSync(skillPath)).toBe(false);
  });

  // --- Test 11: POST /rollback not found → 404 ---
  it("POST /api/packages/:installId/rollback not found → 404", async () => {
    const res = await app.request("/api/packages/nonexistent-id/rollback", {
      method: "POST",
    });

    expect(res.status).toBe(404);
    const body = await jsonOf<RollbackResponse>(res);
    expect(body.error).toBe("Install not found");
  });

  // --- Test 12: GET /packages → 200 list ---
  it("GET /api/packages → 200 package list", async () => {
    const res = await app.request("/api/packages");
    expect(res.status).toBe(200);
    const body = await jsonOf<unknown[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(0);
  });

  // --- Test 13: GET /:packageId/installs → 200 list ---
  it("GET /api/packages/:packageId/installs → 200 install list", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    // Install first
    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    const { packageId } = await jsonOf<InstallResponse>(installRes);

    const res = await app.request(`/api/packages/${packageId}/installs`);
    expect(res.status).toBe(200);
    const body = await jsonOf<InstallSummaryItem[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(1);
  });

  // --- Test 14: GET /installs/:installId/journal → 200 entries ---
  it("GET /api/packages/installs/:installId/journal → 200 journal entries", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    const { installId } = await jsonOf<InstallResponse>(installRes);

    const res = await app.request(`/api/packages/installs/${installId}/journal`);
    expect(res.status).toBe(200);
    const body = await jsonOf<unknown[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
  });

  // --- Test 15: GET /installs/:installId/journal not found → 404 ---
  it("GET /api/packages/installs/:installId/journal not found → 404", async () => {
    const res = await app.request("/api/packages/installs/nonexistent/journal");
    expect(res.status).toBe(404);
    const body = await jsonOf<{ error: string }>(res);
    expect(body.error).toBe("Install not found");
  });

  // --- Test 16: Dedup — install same name+version twice → 1 package, 2 installs ---
  it("install same package twice → 1 package row, 2 install rows", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    // First install
    const res1 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res1.status).toBe(201);
    const body1 = await jsonOf<InstallResponse>(res1);
    const packageId = body1.packageId;

    // Rollback first install so target is clean for second
    await app.request(`/api/packages/${body1.installId}/rollback`, { method: "POST" });

    // Second install — same package
    const res2 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res2.status).toBe(201);
    const body2 = await jsonOf<InstallResponse>(res2);

    // Same package ID reused
    expect(body2.packageId).toBe(packageId);

    // GET /packages → 1 package
    const pkgRes = await app.request("/api/packages");
    const pkgs = await jsonOf<unknown[]>(pkgRes);
    expect(pkgs.length).toBe(1);

    // GET /:packageId/installs → 2 installs
    const installsRes = await app.request(`/api/packages/${packageId}/installs`);
    const installs = await jsonOf<InstallSummaryItem[]>(installsRes);
    expect(installs.length).toBe(2);
  });

  // --- Test 17: POST /plan with invalid manifest → 400 with errors[] ---
  it("POST /api/packages/plan invalid manifest → 400 with errors array", async () => {
    writePkg(pkgDir, "schema_version: 1\n# missing name, version, etc.");

    const res = await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir }),
    });

    expect(res.status).toBe(400);
    const body = await jsonOf<PlanResponse>(res);
    expect(typeof body.error).toBe("string");
    expect(Array.isArray(body.errors)).toBe(true);
    expect(must(body.errors).length).toBeGreaterThan(0);
  });

  // --- Test 18: POST /install with invalid manifest → 400 with errors[] ---
  it("POST /api/packages/install invalid manifest → 400 with errors array", async () => {
    writePkg(pkgDir, "schema_version: 1\n# missing name, version, etc.");

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir }),
    });

    expect(res.status).toBe(400);
    const body = await jsonOf<InstallResponse>(res);
    expect(typeof body.error).toBe("string");
    expect(Array.isArray(body.errors)).toBe(true);
    expect(must(body.errors).length).toBeGreaterThan(0);
  });

  // --- Test 19: POST /install verification failure → 500 verification_failed ---
  it("POST /api/packages/install verification failure → 500 verification_failed", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, {
      "skills/helper/SKILL.md": SKILL_CONTENT,
    });

    // Spy on verifier to force a failure
    vi.spyOn(setup.installVerifier, "verify").mockReturnValueOnce({
      passed: false,
      installId: "will-be-overridden",
      entries: [],
      statusCheck: { name: "forced_failure", passed: false, expected: "pass", actual: "forced fail" },
    });

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });

    expect(res.status).toBe(500);
    const body = await jsonOf<InstallResponse>(res);
    expect(body.code).toBe("verification_failed");
    expect(body.error).toBe("Post-apply verification failed");
    expect(typeof body.installId).toBe("string");
    expect(body.verification).toBeTruthy();
    expect(body.verification.passed).toBe(false);

    vi.restoreAllMocks();
  });

  // === PUX-T02: Summary endpoint ===

  // --- Test: GET /api/packages/summary returns install count + latest status ---
  it("GET /api/packages/summary returns packages with installCount and latestInstallStatus", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Install a package
    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(installRes.status).toBe(201);

    const res = await app.request("/api/packages/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<PackageSummaryItem[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(1);
    expect(must(body[0]).name).toBe("test-pkg");
    expect(must(body[0]).installCount).toBe(1);
    expect(must(body[0]).latestInstallStatus).toBe("applied");
  });

  // --- Test: GET /api/packages/summary latestInstallStatus follows actual latest install ---
  it("GET /api/packages/summary latestInstallStatus reflects latest install deterministically", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // First install — succeeds (applied)
    const res1 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res1.status).toBe(201);
    const { installId } = await jsonOf<InstallResponse>(res1);

    // Rollback first install (status -> rolled_back)
    await app.request(`/api/packages/${installId}/rollback`, { method: "POST" });

    // Second install — succeeds (applied)
    const res2 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res2.status).toBe(201);

    // Summary should show 2 installs and latest status = applied (not rolled_back)
    const summaryRes = await app.request("/api/packages/summary");
    const summary = await jsonOf<PackageSummaryItem[]>(summaryRes);
    expect(summary.length).toBe(1);
    expect(must(summary[0]).installCount).toBe(2);
    expect(must(summary[0]).latestInstallStatus).toBe("applied");
  });

  // === PUX-T03: Widened API endpoint tests ===

  // --- Test: POST /validate returns roles + requirements ---
  it("POST /api/packages/validate returns roles and requirements", async () => {
    const richManifest = `
schema_version: 1
name: rich-pkg
version: "1.0.0"
summary: Package with roles and requirements
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/tool
      name: tool
      supported_scopes:
        - project_shared
      default_scope: project_shared
roles:
  - name: dev
    description: Developer role
    skills:
      - tool
requirements:
  cli_tools:
    - name: jq
  system_packages:
    - name: git
`.trim();

    writePkg(pkgDir, richManifest, {
      "skills/tool/SKILL.md": "# Tool\nDo things.",
    });

    const res = await app.request("/api/packages/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir }),
    });

    expect(res.status).toBe(200);
    const body = await jsonOf<ValidateResponse>(res);
    expect(body.valid).toBe(true);

    // Roles
    expect(Array.isArray(body.manifest.roles)).toBe(true);
    expect(body.manifest.roles.length).toBe(1);
    expect(must(body.manifest.roles[0]).name).toBe("dev");
    expect(must(body.manifest.roles[0]).description).toBe("Developer role");

    // Requirements
    expect(Array.isArray(body.manifest.requirements.cliTools)).toBe(true);
    expect(body.manifest.requirements.cliTools.length).toBe(1);
    expect(must(body.manifest.requirements.cliTools[0]).name).toBe("jq");

    expect(Array.isArray(body.manifest.requirements.systemPackages)).toBe(true);
    expect(body.manifest.requirements.systemPackages.length).toBe(1);
    expect(must(body.manifest.requirements.systemPackages[0]).name).toBe("git");
  });

  // --- Test: POST /plan with allowMerge returns policy-annotated entries ---
  it("POST /api/packages/plan with allowMerge returns policy-annotated entries", async () => {
    writePkg(pkgDir, GUIDANCE_MANIFEST_YAML, {
      "guidance/rules.md": "Follow these rules.",
    });

    // Pre-create CLAUDE.md so guidance is classified as managed_merge
    fs.writeFileSync(path.join(targetDir, "CLAUDE.md"), "# Existing content\n");

    // Without allowMerge — guidance should be rejected
    const resRejected = await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
        allowMerge: false,
      }),
    });

    expect(resRejected.status).toBe(200);
    const bodyRejected = await jsonOf<PlanResponse>(resRejected);
    const rejectedEntry = bodyRejected.entries.find(
      (e) => e.exportType === "guidance",
    );
    expect(rejectedEntry).toBeTruthy();
    expect(must(rejectedEntry).policyStatus).toBe("rejected");
    expect(bodyRejected.rejected).toBeGreaterThan(0);

    // With allowMerge — guidance should be approved
    const resApproved = await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: pkgDir,
        targetRoot: targetDir,
        runtime: "claude-code",
        allowMerge: true,
      }),
    });

    expect(resApproved.status).toBe(200);
    const bodyApproved = await jsonOf<PlanResponse>(resApproved);
    const approvedEntry = bodyApproved.entries.find(
      (e) => e.exportType === "guidance",
    );
    expect(approvedEntry).toBeTruthy();
    expect(must(approvedEntry).policyStatus).toBe("approved");
    expect(bodyApproved.actionable).toBeGreaterThan(0);
  });

  // === PUX-T04: Package detail + install history ===

  // --- Test: GET /api/packages/:packageId returns package or 404 ---
  it("GET /api/packages/:packageId returns package or 404", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Install a package to create the package record
    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(installRes.status).toBe(201);
    const { packageId } = await jsonOf<InstallResponse>(installRes);

    // GET existing package → 200
    const res = await app.request(`/api/packages/${packageId}`);
    expect(res.status).toBe(200);
    const body = await jsonOf<{ name: string; version: string }>(res);
    expect(body.name).toBe("test-pkg");
    expect(body.version).toBe("1.0.0");

    // GET nonexistent package → 404
    const res404 = await app.request("/api/packages/nonexistent");
    expect(res404.status).toBe(404);
  });

  // --- Test: GET /api/packages/:packageId/installs returns InstallSummary with appliedCount and deferredCount ---
  it("GET /api/packages/:packageId/installs returns InstallSummary with appliedCount and deferredCount", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Install a package
    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(installRes.status).toBe(201);
    const { packageId } = await jsonOf<InstallResponse>(installRes);

    // GET installs for this package → 200 array
    const res = await app.request(`/api/packages/${packageId}/installs`);
    expect(res.status).toBe(200);
    const body = await jsonOf<InstallSummaryItem[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(1);

    // Assert appliedCount is a number > 0
    expect(typeof must(body[0]).appliedCount).toBe("number");
    expect(must(body[0]).appliedCount).toBeGreaterThan(0);

    // Assert deferredCount === null (explicitly)
    expect(must(body[0]).deferredCount).toBe(null);
  });

  // --- Test: install history orders same-second installs deterministically ---
  it("GET /api/packages/:packageId/installs orders same-second installs by rowid DESC", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // First install
    const res1 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res1.status).toBe(201);
    const { installId: id1, packageId } = await jsonOf<InstallResponse>(res1);

    // Rollback so target is clean for second install
    await app.request(`/api/packages/${id1}/rollback`, { method: "POST" });

    // Second install — same second (in-memory DB, both get same datetime('now'))
    const res2 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res2.status).toBe(201);
    const { installId: id2 } = await jsonOf<InstallResponse>(res2);

    // Newest first (id2 before id1)
    const listRes = await app.request(`/api/packages/${packageId}/installs`);
    const installs = await jsonOf<InstallSummaryItem[]>(listRes);
    expect(installs.length).toBe(2);
    expect(must(installs[0]).id).toBe(id2);
    expect(must(installs[1]).id).toBe(id1);
  });

  // === PUX-T00: Event emission tests ===

  function getEvents(database: Database.Database): { type: string; payload: string }[] {
    return database.prepare("SELECT type, payload FROM events ORDER BY seq").all() as { type: string; payload: string }[];
  }

  function packageEvents(): PackageEventPayload[] {
    return getEvents(db).filter((event) => event.type.startsWith("package.")).map((event) => parseJson(event.payload));
  }

  it("keeps package event order and exact payloads across validate, plan, install and rollback", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const request = (route: string, body: Record<string, unknown>) => app.request(`/api/packages/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const input = { sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" };
    expect((await request("validate", input)).status).toBe(200);
    expect((await request("plan", input)).status).toBe(200);
    const install = await request("install", input);
    expect(install.status).toBe(201);
    const { installId } = await jsonOf<InstallResponse>(install);
    const rollback = await request(`${installId}/rollback`, {});
    expect(rollback.status).toBe(200);
    expect(packageEvents()).toEqual([
      { type: "package.validated", packageName: "test-pkg", valid: true },
      { type: "package.planned", packageName: "test-pkg", actionable: 1, deferred: 0, conflicts: 0 },
      { type: "package.installed", packageName: "test-pkg", packageVersion: "1.0.0", installId, applied: 1, deferred: 0 },
      { type: "package.rolledback", installId, restored: 0 },
    ]);
  });

  it("keeps validation refusal silent and conflict plan and install events exact", async () => {
    const request = (route: string, body: Record<string, unknown>) => app.request(`/api/packages/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await request("validate", { sourceRef: pkgDir })).status).toBe(400);
    expect(packageEvents()).toEqual([]);
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const conflictPath = path.join(targetDir, ".claude", "skills", "helper", "SKILL.md");
    fs.mkdirSync(path.dirname(conflictPath), { recursive: true });
    fs.writeFileSync(conflictPath, "# Different");
    const input = { sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" };
    expect((await request("plan", input)).status).toBe(200);
    expect((await request("install", input)).status).toBe(409);
    expect(packageEvents()).toEqual([
      { type: "package.planned", packageName: "test-pkg", actionable: 0, deferred: 0, conflicts: 1 },
      { type: "package.install_failed", packageName: "test-pkg", code: "conflict_blocked", message: "1 unresolved conflicts" },
    ]);
  });

  it("keeps bootstrap's direct package install free of package API events", () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const fsOps: FsOps = {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      exists: (p) => fs.existsSync(p),
      listFiles: (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name))),
    };
    const resolved = resolvePackage(pkgDir, tmpDir, fsOps);
    if (!resolved.ok) throw new Error("fixture did not resolve");
    const result = setup.packageInstallService.install({
      resolved: resolved.resolved, targetRoot: targetDir, runtime: "claude-code", fsOps,
    });
    expect(result.ok).toBe(true);
    expect(packageEvents()).toEqual([]);
  });

  // --- Test 20: Install emits package.installed event ---
  it("POST /api/packages/install emits package.installed event", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });

    const events = getEvents(db).filter((e) => e.type === "package.installed");
    expect(events.length).toBe(1);
    const payload = parseJson(must(events[0]).payload);
    expect(payload.type).toBe("package.installed");
    expect(payload.packageName).toBe("test-pkg");
    expect(payload.packageVersion).toBe("1.0.0");
    expect(typeof payload.installId).toBe("string");
    expect(typeof payload.applied).toBe("number");
    expect(typeof payload.deferred).toBe("number");
  });

  // --- Test 21: Rollback emits package.rolledback event ---
  it("POST /api/packages/:installId/rollback emits package.rolledback event", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    const { installId } = await jsonOf<InstallResponse>(installRes);

    await app.request(`/api/packages/${installId}/rollback`, { method: "POST" });

    const events = getEvents(db).filter((e) => e.type === "package.rolledback");
    expect(events.length).toBe(1);
    const payload = parseJson(must(events[0]).payload);
    expect(payload.installId).toBe(installId);
    expect(typeof payload.restored).toBe("number");
  });

  // --- Test 22: Install conflict emits package.install_failed ---
  it("POST /api/packages/install with conflict emits package.install_failed", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Create conflicting skill
    const conflictPath = path.join(targetDir, ".claude", "skills", "helper", "SKILL.md");
    fs.mkdirSync(path.dirname(conflictPath), { recursive: true });
    fs.writeFileSync(conflictPath, "# Different");

    await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });

    const events = getEvents(db).filter((e) => e.type === "package.install_failed");
    expect(events.length).toBe(1);
    const payload = parseJson(must(events[0]).payload);
    expect(payload.code).toBe("conflict_blocked");
    expect(payload.packageName).toBe("test-pkg");
  });

  // --- Test 23: SSE global stream receives package.installed event ---
  it("GET /api/events (global) receives package.installed via SSE", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Start SSE stream (no rigId = global)
    const ssePromise = app.request("/api/events");

    // Small delay to let SSE subscribe
    await new Promise((r) => setTimeout(r, 50));

    // Trigger install
    await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });

    // Read SSE events
    const sseRes = await ssePromise;
    const reader = must(sseRes.body).getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let buffer = "";
    const bound = waitBound(1_000);
    const sseEvents: { id: string; data: string }[] = [];

    while (sseEvents.length < 1) {
      if (bound.expired()) throw waitTimedOut("no SSE event reached the global stream after the install", bound);
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((resolve) =>
          setTimeout(() => { resolve({ value: undefined, done: true }); }, Math.max(1, bound.deadline - Date.now()))
        ),
      ]);
      if (done && !value) {
        if (bound.expired()) continue; // the read timed out: give up above
        break; // the stream ended
      }
      if (value) buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split("\n\n");
      buffer = must(blocks.pop());
      for (const block of blocks) {
        if (!block.trim()) continue;
        let id = "";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          if (line.startsWith("data:")) data = line.slice(5).trim();
        }
        if (data) sseEvents.push({ id, data });
      }
    }
    reader.cancel().catch(() => { return; });

    // Find the package.installed event in the SSE stream
    const installedEvents = sseEvents.filter((e) => {
      const parsed = parseJson(e.data);
      return parsed.type === "package.installed";
    });
    expect(installedEvents.length).toBeGreaterThanOrEqual(1);
    const parsed = parseJson(must(installedEvents[0]).data);
    expect(parsed.packageName).toBe("test-pkg");
  });

  // --- Test 24: Validate emits package.validated event ---
  it("POST /api/packages/validate emits package.validated event", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    await app.request("/api/packages/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir }),
    });

    const events = getEvents(db).filter((e) => e.type === "package.validated");
    expect(events.length).toBe(1);
    const payload = parseJson(must(events[0]).payload);
    expect(payload.packageName).toBe("test-pkg");
    expect(payload.valid).toBe(true);
  });

  // --- Test 25: Plan emits package.planned event ---
  it("POST /api/packages/plan emits package.planned event", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });

    const events = getEvents(db).filter((e) => e.type === "package.planned");
    expect(events.length).toBe(1);
    const payload = parseJson(must(events[0]).payload);
    expect(payload.packageName).toBe("test-pkg");
    expect(typeof payload.actionable).toBe("number");
    expect(typeof payload.deferred).toBe("number");
    expect(typeof payload.conflicts).toBe("number");
  });

  // --- Test 26: SSE with rigId still works (backward compat) ---
  it("GET /api/events?rigId=X returns only rig-scoped events, not package events", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Emit a rig event first
    setup.eventBus.emit({ type: "rig.created", rigId: mintRigId("test-rig") });

    // Trigger a package event
    await app.request("/api/packages/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir }),
    });

    // SSE with rigId should only get rig events
    const sseRes = await app.request("/api/events?rigId=test-rig");
    const reader = must(sseRes.body).getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + 500;
    const sseEvents: { data: string }[] = [];

    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((resolve) =>
          setTimeout(() => { resolve({ value: undefined, done: true }); }, Math.max(1, deadline - Date.now()))
        ),
      ]);
      if (done && !value) break;
      if (value) buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split("\n\n");
      buffer = must(blocks.pop());
      for (const block of blocks) {
        if (!block.trim()) continue;
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("data:")) data = line.slice(5).trim();
        }
        if (data) sseEvents.push({ data });
      }
    }
    reader.cancel().catch(() => { return; });

    // Should have rig.created, but NOT package.validated
    const types = sseEvents.map((e) => parseJson(e.data).type);
    expect(types).toContain("rig.created");
    expect(types).not.toContain("package.validated");
  });

  // --- Test 27: manifest_hash_mismatch emits package.install_failed ---
  it("POST /api/packages/install manifest_hash_mismatch emits package.install_failed", async () => {
    // First install with original manifest
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const res1 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res1.status).toBe(201);

    // Modify the manifest (different content, same name+version)
    const altManifest = VALID_MANIFEST_YAML.replace("A test package", "A DIFFERENT test package");
    writePkg(pkgDir, altManifest, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Second install — same name+version, different manifest hash
    const altTargetDir = path.join(tmpDir, "target2");
    fs.mkdirSync(altTargetDir, { recursive: true });
    const res2 = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: altTargetDir, runtime: "claude-code" }),
    });

    expect(res2.status).toBe(409);
    const body = await jsonOf<InstallResponse>(res2);
    expect(body.code).toBe("manifest_hash_mismatch");

    // Verify event was emitted
    const events = getEvents(db).filter((e) => e.type === "package.install_failed");
    const hashMismatchEvents = events.filter((e) => parseJson(e.payload).code === "manifest_hash_mismatch");
    expect(hashMismatchEvents.length).toBe(1);
    const payload = parseJson(must(hashMismatchEvents[0]).payload);
    expect(payload.packageName).toBe("test-pkg");
    expect(payload.code).toBe("manifest_hash_mismatch");
  });

  // --- Test 28: package.planned event actionable count matches response (R2-M1) ---
  it("POST /api/packages/plan event actionable count matches response after policy", async () => {
    // Guidance-only package: with allowMerge:false, policy rejects managed_merge entries
    // so response actionable=0 but pre-policy actionable=1
    writePkg(pkgDir, GUIDANCE_MANIFEST_YAML, { "guidance/rules.md": "# Rules" });
    // Create existing CLAUDE.md so guidance classifies as managed_merge
    fs.writeFileSync(path.join(targetDir, "CLAUDE.md"), "# Existing");

    const res = await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code", allowMerge: false }),
    });

    expect(res.status).toBe(200);
    const body = await jsonOf<PlanResponse>(res);
    // Response says 0 actionable because policy rejected managed_merge without allowMerge
    expect(body.actionable).toBe(0);
    expect(body.rejected).toBe(1);

    // Event must match response — actionable:0, not pre-policy 1
    const events = getEvents(db).filter((e) => e.type === "package.planned");
    expect(events.length).toBe(1);
    const eventPayload = parseJson(must(events[0]).payload);
    expect(eventPayload.actionable).toBe(body.actionable);
  });

  // --- Test 29: /plan returns 400 on nonexistent role (R2-M2) ---
  it("POST /api/packages/plan with nonexistent role returns 400", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    const res = await app.request("/api/packages/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code", roleName: "nonexistent" }),
    });

    expect(res.status).toBe(400);
    const body = await jsonOf<PlanResponse>(res);
    expect(body.code).toBe("plan_error");
    expect(body.error).toContain("nonexistent");
  });

  // --- workspaces-43k2.14: the install route and PackageInstallService answer one failure with one code ---
  describe("workspaces-43k2.14 install route = PackageInstallService, per failure", () => {
    const nodeFsOps: FsOps = {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      exists: (p) => fs.existsSync(p),
      listFiles: (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))),
    };
    const cases: { name: string; arrange: () => void; request: Record<string, unknown> }[] = [
      { name: "plan failure (unknown role)", arrange: () => { writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT }); }, request: { roleName: "nonexistent" } },
      { name: "content conflict", arrange: () => {
        writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
        const conflictPath = path.join(targetDir, ".claude", "skills", "helper", "SKILL.md");
        fs.mkdirSync(path.dirname(conflictPath), { recursive: true });
        fs.writeFileSync(conflictPath, "# Different content");
      }, request: {} },
      { name: "nothing approved by policy", arrange: () => {
        writePkg(pkgDir, GUIDANCE_MANIFEST_YAML, { "guidance/rules.md": "Follow these rules." });
        fs.writeFileSync(path.join(targetDir, "CLAUDE.md"), "# Existing\n");
      }, request: {} },
    ];
    it("install() reduces the report to the summary bootstrap journals: counts on success, the message on failure", () => {
      const service = composePackageInstallService({ packageRepo: setup.packageRepo, installRepo: setup.installRepo, installEngine: setup.installEngine, installVerifier: setup.installVerifier });
      writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
      const resolved = resolvePackage(pkgDir, tmpDir, nodeFsOps);
      if (!resolved.ok) throw new Error("fixture did not resolve");
      const ok = service.install({ resolved: resolved.resolved, targetRoot: targetDir, runtime: "claude-code", fsOps: nodeFsOps });
      expect(ok).toMatchObject({ ok: true, applied: 1, deferred: 0 });
      fs.writeFileSync(path.join(targetDir, ".claude", "skills", "helper", "SKILL.md"), "# Different content");
      expect(service.install({ resolved: resolved.resolved, targetRoot: targetDir, runtime: "claude-code", fsOps: nodeFsOps }))
        .toEqual({ ok: false, code: "conflict_blocked", message: "1 unresolved conflicts" });
    });

    for (const tc of cases) {
      it(`${tc.name}: the route's code is the service's code`, async () => {
        tc.arrange();
        const resolved = resolvePackage(pkgDir, tmpDir, nodeFsOps);
        if (!resolved.ok) throw new Error("fixture did not resolve");
        const service = composePackageInstallService({ packageRepo: setup.packageRepo, installRepo: setup.installRepo, installEngine: setup.installEngine, installVerifier: setup.installVerifier });
        const outcome = service.install({ resolved: resolved.resolved, targetRoot: targetDir, runtime: "claude-code", fsOps: nodeFsOps, ...(typeof tc.request["roleName"] === "string" ? { roleName: tc.request["roleName"] } : {}) });
        const res = await app.request("/api/packages/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code", ...tc.request }),
        });
        const body = await jsonOf<InstallResponse>(res);
        expect(outcome.ok).toBe(false);
        expect(body.code).toBe(outcome.ok ? "ok" : outcome.code);
      });
    }
  });

  // --- workspaces-43k2.14: an install engine failure is 500 apply_error with a package.install_failed event ---
  it("POST /api/packages/install engine failure → 500 apply_error and a package.install_failed event", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    vi.spyOn(setup.installEngine, "apply").mockImplementationOnce(() => { throw new Error("Disk full"); });
    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Disk full", code: "apply_error" });
    const failed = getEvents(db).filter((e) => e.type === "package.install_failed").map((e) => parseJson(e.payload));
    expect(failed).toEqual([{ type: "package.install_failed", packageName: "test-pkg", code: "apply_error", message: "Disk full" }]);
    vi.restoreAllMocks();
  });

  // --- workspaces-43k2.14: the HTTP contract kept when the route moved onto the service ---
  it("POST /api/packages/install plan failure emits no package.install_failed event", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code", roleName: "nonexistent" }),
    });
    expect(res.status).toBe(400);
    expect(getEvents(db).filter((e) => e.type.startsWith("package.")).map((e) => e.type)).toEqual([]);
  });

  it("POST /api/packages/install manifest_hash_mismatch names the package and both hashes", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });
    const first = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(first.status).toBe(201);
    const registered = must(setup.packageRepo.findByNameVersion("test-pkg", "1.0.0")).manifestHash;
    writePkg(pkgDir, VALID_MANIFEST_YAML.replace("A test package", "A DIFFERENT test package"), { "skills/helper/SKILL.md": SKILL_CONTENT });
    const altTargetDir = path.join(tmpDir, "target2");
    fs.mkdirSync(altTargetDir, { recursive: true });
    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: altTargetDir, runtime: "claude-code" }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(409);
    expect(body["error"]).toBe("Package 'test-pkg' v1.0.0 already registered with different content (manifest hash mismatch)");
    expect(body["existingHash"]).toBe(registered);
    expect(typeof body["currentHash"]).toBe("string");
    expect(body["currentHash"]).not.toBe(registered);
  });

  // --- Test 30: /install returns 400 on nonexistent role (R2-M2) ---
  it("POST /api/packages/install with nonexistent role returns 400", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    const res = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code", roleName: "nonexistent" }),
    });

    expect(res.status).toBe(400);
    const body = await jsonOf<InstallResponse>(res);
    expect(body.code).toBe("plan_error");
    expect(body.error).toContain("nonexistent");
  });

  // --- Test 31: Double rollback returns 409 with no journal/event growth (R2-M3) ---
  it("POST rollback on already rolled-back install returns 409, no journal/event growth", async () => {
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": SKILL_CONTENT });

    // Install
    const installRes = await app.request("/api/packages/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: pkgDir, targetRoot: targetDir, runtime: "claude-code" }),
    });
    expect(installRes.status).toBe(201);
    const { installId } = await jsonOf<InstallResponse>(installRes);

    // First rollback — should succeed
    const rollback1 = await app.request(`/api/packages/${installId}/rollback`, { method: "POST" });
    expect(rollback1.status).toBe(200);

    // Capture journal and event counts after first rollback
    const journalAfterFirst = db.prepare("SELECT COUNT(*) AS cnt FROM install_journal WHERE install_id = ?").get(installId) as { cnt: number };
    const eventsAfterFirst = getEvents(db).filter((e) => e.type === "package.rolledback").length;

    // Second rollback — should be rejected
    const rollback2 = await app.request(`/api/packages/${installId}/rollback`, { method: "POST" });
    expect(rollback2.status).toBe(409);
    const body = await jsonOf<RollbackResponse>(rollback2);
    expect(body.code).toBe("not_applied");
    expect(body.status).toBe("rolled_back");

    // Journal count must NOT have grown
    const journalAfterSecond = db.prepare("SELECT COUNT(*) AS cnt FROM install_journal WHERE install_id = ?").get(installId) as { cnt: number };
    expect(journalAfterSecond.cnt).toBe(journalAfterFirst.cnt);

    // Event count must NOT have grown
    const eventsAfterSecond = getEvents(db).filter((e) => e.type === "package.rolledback").length;
    expect(eventsAfterSecond).toBe(eventsAfterFirst);
  });
});

describe("AgentSpec validation route", () => {
  let db: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createTestApp>["app"];

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const setup = createTestApp(db);
    app = setup.app;
  });

  afterEach(() => {
    db.close();
  });

  it("POST /api/agents/validate with valid YAML returns valid:true", async () => {
    const yaml = 'name: test-agent\nversion: "1.0"\nprofiles: {}';
    const res = await app.request("/api/agents/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: yaml,
    });
    expect(res.status).toBe(200);
    const body = await jsonOf<AgentValidateResponse>(res);
    expect(body.valid).toBe(true);
    expect(body.errors).toEqual([]);
  });

  it("POST /api/agents/validate with empty body returns 400", async () => {
    const res = await app.request("/api/agents/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "  ",
    });
    expect(res.status).toBe(400);
    const body = await jsonOf<AgentValidateResponse>(res);
    expect(body.valid).toBe(false);
    expect(body.errors).toContain("Empty YAML body");
  });

  it("POST /api/agents/validate with invalid spec returns errors", async () => {
    const yaml = "summary: missing name and version";
    const res = await app.request("/api/agents/validate", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: yaml,
    });
    expect(res.status).toBe(200);
    const body = await jsonOf<AgentValidateResponse>(res);
    expect(body.valid).toBe(false);
    expect(body.errors.length).toBeGreaterThan(0);
  });
});
