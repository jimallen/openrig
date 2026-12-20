import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { pack, resolverIo } from "./helpers/bundle-io.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { LegacyBundleSourceResolver } from "../src/domain/bundle/bundle-source-resolver.js";
import type { FsOps } from "../src/domain/bundle/package-resolver.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { requirePresent } from "./helpers/require-present.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

interface HistoryBody {
  records: Record<string, unknown>[];
  total: number;
}

interface RouteResponseBody {
  status?: string;
  runId?: string;
  attachCommand?: string | null;
  bundleRouting?: unknown;
  skillsRouting?: { routedCount: number; records: { status: string }[] };
  contextPacksRouting?: { routedCount: number };
  routingFailures?: { kind: string; error: string }[];
  warnings?: string[];
  error?: unknown;
  attentionNodes?: { logicalId: string }[];
}

describe("bundle install entry paths share BundleInstallOperation (workspaces-43k2.98)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let tmpDir: string;
  let auditHome: string;
  let origHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-entry-paths-"));
    auditHome = path.join(tmpDir, "openrig-home");
    fs.mkdirSync(auditHome, { recursive: true });
    origHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = auditHome;

    db = createFullTestDb();
    setup = createTestApp(db, {
      upRouterFsOps: {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readHead: (p: string, n: number) => fs.readFileSync(p).subarray(0, n),
      },
    });
    const resolverFs: FsOps = {
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      exists: (p: string) => fs.existsSync(p),
      listFiles: (dir: string) => {
        const out: string[] = [];
        const walk = (d: string, prefix: string): void => {
          for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) walk(path.join(d, entry.name), rel);
            else out.push(rel);
          }
        };
        walk(dir, "");
        return out;
      },
    };
    setup.bootstrapOrchestrator["deps"].bundleSourceResolver = new LegacyBundleSourceResolver({
      host: fixedHostEnvironment(),
      fsOps: resolverFs,
      ...resolverIo,
      clock: systemClock,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    if (origHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = origHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createLegacyBundle(
    name: string,
    opts?: { withSkill?: boolean; sourceHost?: string },
  ): Promise<string> {
    const pkgDir = path.join(tmpDir, `${name}-pkg`);
    fs.mkdirSync(path.join(pkgDir, "skills", "h"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.yaml"),
      [
        "schema_version: 1",
        `name: ${name}-pkg`,
        'version: "1.0.0"',
        "summary: Test",
        "compatibility:",
        "  runtimes:",
        "    - claude-code",
        "exports:",
        "  skills:",
        "    - source: skills/h",
        "      name: h",
        "      supported_scopes: [project_shared]",
        "      default_scope: project_shared",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(pkgDir, "skills", "h", "SKILL.md"), "# H\n");
    if (opts?.withSkill) {
      fs.writeFileSync(path.join(pkgDir, "skills", "ROUTED.md"), "# routed skill\n");
    }

    const specPath = path.join(tmpDir, `${name}-rig.yaml`);
    fs.writeFileSync(
      specPath,
      [
        "schema_version: 1",
        `name: ${name}-rig`,
        'version: "1.0"',
        "nodes:",
        "  - id: dev",
        "    runtime: claude-code",
        "    package_refs:",
        `      - ./${name}-pkg`,
        "edges: []",
      ].join("\n"),
    );

    const bundlePath = path.join(tmpDir, `${name}.rigbundle`);
    const createRes = await setup.app.request("/api/bundles/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        specPath,
        bundleName: name,
        bundleVersion: "0.1.0",
        outputPath: bundlePath,
        ...(opts?.sourceHost ? { provenance: { sourceHost: opts.sourceHost } } : {}),
      }),
    });
    expect(createRes.status).toBe(201);

    if (opts?.withSkill) {
      const staging = fs.mkdtempSync(path.join(tmpDir, `${name}-stage-`));
      const tar = await import("tar");
      await tar.extract({ file: bundlePath, cwd: staging });
      const manifestPath = path.join(staging, "bundle.yaml");
      const original = fs.readFileSync(manifestPath, "utf-8");
      fs.writeFileSync(manifestPath, `${original}\nskills:\n  - packages/${name}-pkg/skills/ROUTED.md\n`);
      await pack(staging, bundlePath);
    }
    return bundlePath;
  }

  async function readHistory(): Promise<HistoryBody> {
    const res = await setup.app.request("/api/bundles/history");
    expect(res.status).toBe(200);
    return (await res.json()) as HistoryBody;
  }

  it.each([
    ["completed", "success", 201],
    ["partial", "partial", 200],
    ["failed", "failed", 500],
  ] as const)(
    "POST /api/up on a rig_bundle writes an install audit record for %s outcome",
    async (bootstrapStatus, expectedOutcome, expectedHttpStatus) => {
      const bundlePath = await createLegacyBundle(`up-${bootstrapStatus}`, { sourceHost: "builder-host" });
      const targetRoot = path.join(tmpDir, `target-${bootstrapStatus}`);
      fs.mkdirSync(targetRoot, { recursive: true });
      const rigId = mintRigId(`01H000000000000000UP${bootstrapStatus.slice(0, 4).toUpperCase()}`);

      vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
        runId: `run-${bootstrapStatus}`,
        status: bootstrapStatus,
        ...(bootstrapStatus !== "failed" ? { rigId } : {}),
        stages: [{ stage: "resolve_spec", status: bootstrapStatus === "failed" ? "failed" : "ok", detail: {} }],
        errors: bootstrapStatus === "failed" ? ["apply failed"] : [],
        warnings: [],
      });

      const res = await setup.app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceRef: bundlePath,
          targetRoot,
          autoApprove: true,
          cliVersion: "1.9.0",
        }),
      });
      expect(res.status).toBe(expectedHttpStatus);

      const history = await readHistory();
      expect(history.total).toBe(1);
      const record = requirePresent(history.records[0]);
      expect(record).toMatchObject({
        bundlePath,
        outcome: expectedOutcome,
        targetRigName: `up-${bootstrapStatus}-rig`,
        sourceHost: "builder-host",
        cliVersion: "1.9.0",
      });
      expect(typeof record["daemonVersion"]).toBe("string");
      if (bootstrapStatus === "failed") {
        expect(record).not.toHaveProperty("targetRigId");
      } else {
        expect(record["targetRigId"]).toBe(rigId);
      }
    },
  );

  it("POST /api/up on a rig_bundle settles the run and writes a failed audit when bootstrap throws", async () => {
    const bundlePath = await createLegacyBundle("up-throw", { sourceHost: "throw-host" });
    const targetRoot = path.join(tmpDir, "target-throw");
    fs.mkdirSync(targetRoot, { recursive: true });

    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockRejectedValue(new Error("boom on /api/up"));

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, targetRoot, autoApprove: true }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as RouteResponseBody;
    expect(body.runId).toBeTypeOf("string");
    expect(setup.bootstrapRepo.getRun(requirePresent(body.runId))?.status).toBe("failed");

    const history = await readHistory();
    expect(history.total).toBe(1);
    expect(requirePresent(history.records[0])).toMatchObject({
      bundlePath,
      outcome: "failed",
      targetRigName: "up-throw-rig",
      sourceHost: "throw-host",
    });
  });

  it("POST /api/up routes declared skills on a completed legacy v1 bundle and exposes skillsRouting", async () => {
    const bundlePath = await createLegacyBundle("up-v1-skills", { withSkill: true });
    const targetRoot = path.join(tmpDir, "target-v1-skills");
    fs.mkdirSync(targetRoot, { recursive: true });

    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
      runId: "run-v1-skills",
      status: "completed",
      rigId: mintRigId("01H000000000000000V1SK001"),
      stages: [{ stage: "resolve_spec", status: "ok", detail: {} }],
      errors: [],
      warnings: [],
    });

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, targetRoot, autoApprove: true }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RouteResponseBody;
    expect(body.skillsRouting?.routedCount).toBe(1);
    expect(body.attachCommand).toBeNull();
    const routedSkillPath = path.join(auditHome, "packages", "up-v1-skills-pkg", "skills", "ROUTED.md");
    expect(fs.existsSync(routedSkillPath)).toBe(true);
    expect(fs.readFileSync(routedSkillPath, "utf-8")).toBe("# routed skill\n");

    const history = await readHistory();
    expect(history.total).toBe(1);
    expect(requirePresent(history.records[0])["outcome"]).toBe("success");
  });

  it("POST /api/up reuses pre-launch bundleRouting without re-routing and records routingFailures in audit", async () => {
    const bundlePath = await createLegacyBundle("up-prelaunch");
    const targetRoot = path.join(tmpDir, "target-prelaunch");
    fs.mkdirSync(targetRoot, { recursive: true });
    const failure = { kind: "contextPacks" as const, error: "disk full" };

    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
      runId: "run-prelaunch",
      status: "partial",
      rigId: mintRigId("01H000000000000000PREL001"),
      stages: [{ stage: "route_bundle_contents", status: "failed", detail: {} }],
      errors: [],
      warnings: ["Bundle contextPacks routing failed: disk full"],
      bundleRouting: {
        contextPacksRouting: { records: [], routedCount: 0, rejectedCount: 1 },
        routingFailures: [failure],
      },
    });
    const reroute = vi.spyOn(setup.bootstrapOrchestrator, "routeBundleContents");

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, targetRoot, autoApprove: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as RouteResponseBody;
    expect(reroute).not.toHaveBeenCalled();
    expect(body.bundleRouting).toBeUndefined();
    expect(body.routingFailures).toEqual([failure]);
    expect(body.warnings).toEqual(["Bundle contextPacks routing failed: disk full"]);
    expect(body.attachCommand).toBeNull();

    const history = await readHistory();
    expect(history.total).toBe(1);
    expect(requirePresent(history.records[0])).toMatchObject({
      bundlePath,
      outcome: "partial",
      routingFailures: [failure],
    });
  });

  it("POST /api/up preserves 409 attention_required response on partial bundle apply and still writes partial audit", async () => {
    const bundlePath = await createLegacyBundle("up-attention");
    const targetRoot = path.join(tmpDir, "target-attention");
    fs.mkdirSync(targetRoot, { recursive: true });

    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
      runId: "run-attention",
      status: "partial",
      rigId: mintRigId("01H000000000000000ATTN001"),
      stages: [
        {
          stage: "import_rig",
          status: "blocked",
          detail: {
            code: "attention_required",
            message: "seat needs approval",
            attentionNodes: [{ logicalId: "dev.impl", sessionName: "dev-impl@up-attention-rig", reason: "prompt" }],
          },
        },
      ],
      errors: [],
      warnings: [],
    });

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, targetRoot, autoApprove: true }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as RouteResponseBody;
    expect(body.attentionNodes).toHaveLength(1);

    const history = await readHistory();
    expect(history.total).toBe(1);
    expect(requirePresent(history.records[0])["outcome"]).toBe("partial");
  });

  it("POST /api/up plan mode writes no audit and keeps local_bootstrap precheck policy (control)", async () => {
    const bundlePath = await createLegacyBundle("up-plan");
    const rig = setup.rigRepo.createRig("up-plan-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev"), { runtime: "claude-code" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev@up-plan-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, plan: true }),
    });
    expect(res.status).toBe(200);
    const history = await readHistory();
    expect(history.total).toBe(0);
  });

  it("POST /api/bootstrap/apply on a rig_bundle routes v1 skills and writes install audit", async () => {
    const bundlePath = await createLegacyBundle("bs-v1-skills", { withSkill: true, sourceHost: "bs-host" });
    const targetRoot = path.join(tmpDir, "target-bs-v1");
    fs.mkdirSync(targetRoot, { recursive: true });

    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
      runId: "run-bs-v1",
      status: "completed",
      rigId: mintRigId("01H000000000000000BS00001"),
      stages: [{ stage: "resolve_spec", status: "ok", detail: {} }],
      errors: [],
      warnings: [],
    });

    const res = await setup.app.request("/api/bootstrap/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceRef: bundlePath,
        sourceKind: "rig_bundle",
        targetRoot,
        autoApprove: true,
        cliVersion: "2.0.0",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RouteResponseBody;
    expect(body.skillsRouting?.routedCount).toBe(1);
    expect(fs.existsSync(path.join(auditHome, "packages", "bs-v1-skills-pkg", "skills", "ROUTED.md"))).toBe(true);

    const history = await readHistory();
    expect(history.total).toBe(1);
    expect(requirePresent(history.records[0])).toMatchObject({
      bundlePath,
      outcome: "success",
      targetRigName: "bs-v1-skills-rig",
      sourceHost: "bs-host",
      cliVersion: "2.0.0",
    });
  });

  it("POST /api/bootstrap/plan on a rig_bundle writes no audit record (control)", async () => {
    const bundlePath = await createLegacyBundle("bs-plan");
    const res = await setup.app.request("/api/bootstrap/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, sourceKind: "rig_bundle" }),
    });
    expect(res.status).toBe(200);
    const history = await readHistory();
    expect(history.total).toBe(0);
  });

  it("POST /api/up on a corrupt .rigbundle still returns structured bundle_error and writes a failed audit", async () => {
    const corruptPath = path.join(tmpDir, "corrupt.rigbundle");
    fs.writeFileSync(corruptPath, "not-a-tar-archive");
    const targetRoot = path.join(tmpDir, "target-corrupt");
    fs.mkdirSync(targetRoot, { recursive: true });

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: corruptPath, targetRoot, autoApprove: true }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { status?: string; code?: string };
    expect(body.status).toBe("failed");
    expect(body.code).toBe("bundle_error");

    const history = await readHistory();
    expect(history.total).toBe(1);
    expect(requirePresent(history.records[0])).toMatchObject({
      bundlePath: corruptPath,
      outcome: "failed",
    });
  });

  it("POST /api/up on a plain rig_spec writes no bundle audit (negative control)", async () => {
    const specPath = path.join(tmpDir, "plain-rig.yaml");
    fs.writeFileSync(
      specPath,
      'schema_version: 1\nname: plain-rig\nversion: "1.0"\nnodes:\n  - id: dev\n    runtime: claude-code\nedges: []\n',
    );
    vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({
      runId: "run-spec",
      status: "completed",
      rigId: mintRigId("01H000000000000000SPEC001"),
      stages: [{ stage: "resolve_spec", status: "ok", detail: {} }],
      errors: [],
      warnings: [],
    });

    const res = await setup.app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: specPath, autoApprove: true }),
    });
    expect(res.status).toBe(201);
    const history = await readHistory();
    expect(history.total).toBe(0);
  });
});
