import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { pack } from "./helpers/bundle-io.js";
import { computeIntegrity } from "../src/domain/bundle/bundle-integrity.js";
import { stringify } from "yaml";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { materializePodBundle } from "./helpers/bundle-io.js";
import { shellArgv, commandIn } from "./helpers/shell-argv.js";
import type { BootstrapResult, BootstrapStageResult } from "../src/domain/bootstrap-orchestrator.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import type { RigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

interface InstallResponseBody {
  runId?: string;
  rigId: RigId;
  rigName?: string;
  status: string;
  code?: string;
  error?: string;
  stages: BootstrapStageResult[];
  errors: string[];
  warnings: string[];
  bundleInstall: {
    existing: { rigId: string; name: string; state: string; source: string; version: string | null }[];
    offered: { name?: string; version: string | null; source?: string };
    resolutions: string[];
  };
}

describe("bundle reinstall through both public routes", () => {
  let root: string;
  let setup: ReturnType<typeof createTestApp>;
  let db: ReturnType<typeof createFullTestDb>;
  let probeSessionMock: ReturnType<typeof vi.fn<ReturnType<typeof mockTmuxAdapter>["probeSession"]>>;
  let createSessionSpy: ReturnType<typeof vi.fn<ReturnType<typeof mockTmuxAdapter>["createSession"]>>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "reinstall-"));
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    db = createFullTestDb();
    const tmux = mockTmuxAdapter();
    probeSessionMock = vi.fn(() => Promise.resolve({ state: "absent" as const }));
    tmux.probeSession = probeSessionMock;
    createSessionSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    tmux.createSession = createSessionSpy;
    const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
    setup = createTestApp(db, {
      tmux, podInstantiatorFsOps: disk,
      upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) },
    });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  async function bundle(name: string, version = "1.0.0", profile = "none", memberCount = 1, manifestName = name) {
    const stage = fs.mkdtempSync(path.join(root, "stage-"));
    fs.writeFileSync(path.join(stage, "rig.yaml"), stringify({
      version: "0.2", name,
      pods: [{ id: "crew", label: "Crew", members: Array.from({ length: memberCount }, (_, i) => ({ id: i === 0 ? "a" : "b", agent_ref: "builtin:terminal", profile, runtime: "terminal", cwd: "." })), edges: [] }], edges: [],
    }));
    fs.writeFileSync(path.join(stage, "README.md"), "offered team documentation\n");
    const integrity = computeIntegrity(stage, {
      readFile: p => fs.readFileSync(p, "utf8"), readFileBuffer: p => fs.readFileSync(p),
      writeFile: (p, c) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, walkFiles: () => ["rig.yaml", "README.md"],
    });
    fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({ schema_version: 2, name: manifestName, version, created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity }));
    const archive = path.join(root, `${manifestName}-${version}.rigbundle`);
    await pack(stage, archive);
    return archive;
  }

  function seed(name: string, running: boolean) {
    const rig = setup.rigRepo.createRig(name);
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("crew.old"), { runtime: "terminal", cwd: path.join(root, "target") });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName(`crew-old@${name}`));
    forceSessionStatus(setup.sessionRegistry, session.id, running ? "running" : "exited");
    const run = setup.bootstrapRepo.createRun("rig_bundle", "/retained/original.rigbundle");
    setup.bootstrapRepo.bootstrapRecords.settleRun(run.id, {
      status: "completed", rigId: rig.id, applied: true, event: { type: "bootstrap.completed", runId: run.id, rigId: rig.id, sourceRef: run.sourceRef },
    });
    return rig;
  }

  function installedTarget(name: string, target: string) {
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "bundle.yaml"), stringify({ schema_version: 2, name, version: "0.9.0", created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [] }));
  }

  async function install(route: string, archive: string, target = path.join(root, "target"), plan = false, cwdOverride?: string) {
    const response = await setup.app.request(route, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundlePath: archive, sourceRef: archive, targetRoot: target, plan, cwdOverride }) });
    return { status: response.status, body: (await response.json()) as InstallResponseBody, target };
  }

  function stop(rigId: string) {
    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(rigId);
  }

  const failed = (stage: string, code: string, message?: string): BootstrapStageResult => ({
    stage, status: "failed", detail: { code, ...(message ? { message } : {}) },
  });
  const blocked: BootstrapStageResult = { stage: "approve", status: "blocked", detail: { reason: "approval required" } };
  const refusalCases: { label: string; stages: BootstrapStageResult[]; plan: boolean; status: number; code?: string; error?: string }[] = [
    ...["file_not_found", "parse_error", "validation_failed", "bundle_error", "cycle_error", "invalid_cwd"].flatMap(code => [
      { label: `plan resolve ${code}`, stages: [failed("resolve_spec", code)], plan: true, status: 400 },
      { label: `apply resolve ${code}`, stages: [failed("resolve_spec", code)], plan: false, status: 400, code },
    ]),
    { label: "apply target conflict", stages: [failed("resolve_spec", "target_conflict")], plan: false, status: 400, code: "target_conflict" },
    ...["validation_failed", "preflight_failed", "cycle_error", "service_boot_failed", "compose_project_conflict"].map(code => ({
      label: `apply import ${code}`, stages: [failed("import_rig", code)], plan: false, status: 400, code,
    })),
    ...["rig_name_running", "generation_unconfirmed"].flatMap(code => [
      { label: `apply ${code} detail message`, stages: [failed("import_rig", code, "existing rig retained")], plan: false, status: 409, code, error: "existing rig retained" },
      { label: `apply ${code} errors fallback`, stages: [failed("import_rig", code)], plan: false, status: 409, code, error: "fixture refusal" },
    ]),
    ...[true, false].flatMap(plan => [
      { label: `${plan ? "plan" : "apply"} blocked`, stages: [blocked], plan, status: 409 },
      { label: `${plan ? "plan" : "apply"} unknown failure`, stages: [failed("resolve_spec", "unknown_failure")], plan, status: 500 },
      { label: `${plan ? "plan" : "apply"} wrong stage`, stages: [failed("start_nodes", "validation_failed")], plan, status: 500 },
    ]),
    { label: "plan preserves first failure", stages: [failed("resolve_spec", "bundle_error"), blocked], plan: true, status: 400 },
    { label: "apply blocked outranks bad request", stages: [failed("resolve_spec", "bundle_error"), blocked], plan: false, status: 409, code: "bundle_error" },
    { label: "apply conflict outranks bad request", stages: [failed("resolve_spec", "bundle_error"), failed("import_rig", "rig_name_running")], plan: false, status: 409, code: "rig_name_running", error: "fixture refusal" },
  ];

  it.each(refusalCases)("shared bootstrap refusal: $label has the same HTTP status and complete body", async ({ stages, plan, status, code, error }) => {
    const archive = await bundle("workshop");
    const result: BootstrapResult = { runId: "refusal-fixture", status: "failed", stages, errors: ["fixture refusal"], warnings: ["retained warning"] };
    const bootstrap = vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue(result);
    const release = vi.spyOn(setup.bootstrapOrchestrator, "release");
    const expected = { ...result, ...(code ? { code } : {}), ...(error ? { error } : {}) };
    for (const route of ["/api/up", "/api/bundles/install"]) {
      const response = await install(route, archive, undefined, plan);
      expect(response.status).toBe(status);
      expect(response.body).toEqual(expected);
    }
    expect(bootstrap).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, "target"))).toBe(false);
  });

  it.each([
    ["/api/bundles/install", "copied"], ["/api/up", "copied"],
    ["/api/bundles/install", "minimal"], ["/api/up", "minimal"],
  ])("install-root: %s refuses a %s same-name manifest in another folder", async (route, kind) => {
    const target = path.join(root, "installed"), project = path.join(root, "project");
    fs.mkdirSync(project);
    const archive = await bundle("workshop");
    const first = await install(route, archive, target, false, project);
    expect(first.status).toBe(201);
    stop(first.body.rigId);
    fs.writeFileSync(path.join(project, "README.md"), "my project");
    const manifest = kind === "copied" ? fs.readFileSync(path.join(target, "bundle.yaml"), "utf8") : "schema_version: 2\nname: workshop\n";
    fs.writeFileSync(path.join(project, "bundle.yaml"), manifest);
    const result = await install(route, archive, project, false, project);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("target_conflict");
    expect(result.body.status).toBe("failed");
    const resolveSpecStage = result.body.stages.find((stage) => stage.stage === "resolve_spec" && stage.status === "failed");
    expect(resolveSpecStage).toMatchObject({
      stage: "resolve_spec", status: "failed", detail: { code: "target_conflict" },
    });
    expect(result.body.errors.join("\n")).toContain("Nothing was written");
    expect(fs.readFileSync(path.join(project, "README.md"), "utf8")).toBe("my project");
    expect(fs.readFileSync(path.join(project, "bundle.yaml"), "utf8")).toBe(manifest);
    expect(fs.readdirSync(project).sort()).toEqual(["README.md", "bundle.yaml"]);
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id)).toEqual([first.body.rigId]);
  });

  it.each(["/api/bundles/install", "/api/up"])("install-root: %s keeps canonical aliases usable and records each generation", async route => {
    const target = path.join(root, "installed"), alias = path.join(root, "alias"), project = path.join(root, "project");
    fs.mkdirSync(target); fs.mkdirSync(project); fs.symlinkSync(target, alias, "dir");
    const first = await install(route, await bundle("workshop"), alias, false, project);
    expect(first.status).toBe(201);
    expect(setup.rigRepo.getRigInstallRoot(first.body.rigId)).toBe(fs.realpathSync(target));
    stop(first.body.rigId);
    fs.writeFileSync(path.join(target, "README.md"), "installed edits");
    const second = await install(route, await bundle("workshop", "2.0.0"), target, false, project);
    expect(second.status).toBe(201);
    expect(second.body.rigId).not.toBe(first.body.rigId);
    expect(setup.rigRepo.getRigInstallRoot(second.body.rigId)).toBe(fs.realpathSync(target));
    expect(setup.rigRepo.getRigInstallRoot(first.body.rigId)).toBe(fs.realpathSync(target));
    expect(second.body.warnings.join("\n")).toContain("bundle-backups");
    stop(second.body.rigId);
    const third = await install(route, await bundle("workshop", "3.0.0"), alias, false, project);
    expect(third.status).toBe(201);
    expect(setup.rigRepo.getRigInstallRoot(third.body.rigId)).toBe(fs.realpathSync(target));
  });

  it("install-root: a legacy sibling cannot authorize a different target for a recorded generation", async () => {
    const target = path.join(root, "installed"), other = path.join(root, "other");
    const first = await install("/api/up", await bundle("workshop"), target);
    expect(first.status).toBe(201); stop(first.body.rigId);
    const legacy = seed("workshop", false);
    installedTarget("workshop", other);
    fs.writeFileSync(path.join(other, "README.md"), "other folder");
    const result = await install("/api/up", await bundle("workshop", "2.0.0"), other);
    expect(result.status).toBe(400);
    expect(fs.readFileSync(path.join(other, "README.md"), "utf8")).toBe("other folder");
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id).sort()).toEqual([first.body.rigId, legacy.id].sort());
  });

  it("install-root: an empty new target is still installable and gets its own binding", async () => {
    const first = await install("/api/up", await bundle("workshop"));
    expect(first.status).toBe(201); stop(first.body.rigId);
    const target = path.join(root, "new-folder");
    const next = await install("/api/up", await bundle("workshop", "2.0.0"), target);
    expect(next.status).toBe(201);
    expect(setup.rigRepo.getRigInstallRoot(next.body.rigId)).toBe(fs.realpathSync(target));
  });

  it("install-root: a failed seat launch retains the generation's materialization folder", async () => {
    createSessionSpy.mockResolvedValueOnce({ ok: true }).mockResolvedValue({ ok: false, code: "TMUX_ERROR", message: "fixture launch failed" });
    const target = path.join(root, "partial");
    const result = await install("/api/up", await bundle("workshop", "1.0.0", "none", 2), target);
    expect(result.body.status).toBe("partial");
    expect(result.body.rigId).toBeDefined();
    expect(setup.rigRepo.getRigInstallRoot(result.body.rigId)).toBe(fs.realpathSync(target));
  });

  it.each([
    ["GitHub install endpoint, running workshop", "/api/bundles/install", "workshop", "1.0.0"],
    ["local changed manifest version, running workshop", "/api/up", "workshop", "99.0.0"],
    ["local overlapping kernel name", "/api/up", "kernel", "1.0.0"],
  ])("%s gives facts and choices without writing or launching", async (_label, route, name, version) => {
    const previous = seed(name, true);
    const result = await install(route, await bundle(name, version));
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(fs.existsSync(result.target)).toBe(false);
    expect(result.body.bundleInstall).toBeDefined();
    expect(result.body.bundleInstall.existing).toContainEqual({ rigId: previous.id, name, state: "running", source: "/retained/original.rigbundle", version: null });
    expect(result.body.bundleInstall.offered.version).toBe(version);
    expect(result.body.bundleInstall.resolutions.join("\n")).toMatch(/existing team[\s\S]*rig down[\s\S]*archived[\s\S]*Cancel/);
    expect(JSON.stringify(result.body)).not.toMatch(/Checkpoint|--target <newname>/);
    expect(fs.existsSync(result.target)).toBe(false);
    expect(setup.rigRepo.findRigsByName(name)).toHaveLength(1);
    expect(createSessionSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/bundles/install", true, 400], ["/api/up", true, 200],
    ["/api/bundles/install", false, 400], ["/api/up", false, 409],
  ] as const)("%s plan=%s preserves its running-namesake behavior without writing", async (route, plan, status) => {
    const running = seed("workshop", true);
    const result = await install(route, await bundle("workshop"), undefined, plan);
    expect(result.status).toBe(status);
    if (route === "/api/bundles/install") expect(result.body.error).toBe("Bundle install conflict check failed");
    else if (plan) expect(result.body.status).toBe("planned");
    else expect(result.body.code).toBe("rig_name_running");
    expect(result.body.bundleInstall.existing).toContainEqual(expect.objectContaining({ rigId: running.id, state: "running" }));
    expect(fs.existsSync(result.target)).toBe(false);
    expect(createSessionSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])("bundle install with force plan=%s keeps the v2 pre-write guard", async (plan) => {
    seed("workshop", true);
    const archive = await bundle("workshop");
    const target = path.join(root, "target");
    const response = await setup.app.request("/api/bundles/install", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundlePath: archive, targetRoot: target, plan, force: true }),
    });
    const body = await response.json() as InstallResponseBody;
    expect(response.status).toBe(plan ? 200 : 409);
    if (plan) expect(body.status).toBe("planned");
    else expect(body.code).toBe("rig_name_running");
    expect(fs.existsSync(target)).toBe(false);
    expect(createSessionSpy).not.toHaveBeenCalled();
  });

  it("a8va: the bootstrap path takes the installed teams from the BundleInstallFacts port, not the database", async () => {
    // No rig is stored under this name: only the port reports the running team, so a reader of the database finds none.
    const portRig = { rigId: "rig-from-port", name: "workshop", state: "running" as const, source: "port-source", version: null };
    const contextOf = vi.fn((rigName: string, offered: { name: string; version: string | null; source: string }) =>
      ({ offered, existing: [{ ...portRig, name: rigName }], resolutions: ["port-resolution"] }));
    Object.assign(setup.bootstrapOrchestrator, { bundleInstallFacts: { contextOf } });
    const archive = await bundle("workshop", "2.0.0");
    const result = await install("/api/up", archive);
    expect(contextOf).toHaveBeenCalledOnce();
    expect(must(contextOf.mock.calls[0]).slice(0, 2)).toEqual(["workshop", { name: "workshop", version: "2.0.0", source: archive }]);
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(result.body).toMatchObject({ code: "rig_name_running", bundleInstall: { existing: [portRig] } });
    expect(fs.existsSync(result.target)).toBe(false);
  });

  it("nsqc W2b: pod-bundle install queries bundleInstallFacts.contextOf by rig.yaml name, not bundle manifest name", async () => {
    const portRig = { rigId: "rig-from-port", name: "workshop-rig", state: "running" as const, source: "port-source", version: null };
    const contextOf = vi.fn((rigName: string, offered: { name: string; version: string | null; source: string }) =>
      ({ offered, existing: rigName === "workshop-rig" ? [portRig] : [], resolutions: rigName === "workshop-rig" ? ["port-resolution"] : [] }));
    Object.assign(setup.bootstrapOrchestrator, { bundleInstallFacts: { contextOf } });
    const archive = await bundle("workshop-rig", "2.0.0", "none", 1, "workshop-pack");
    const result = await install("/api/up", archive);
    expect(contextOf).toHaveBeenCalledOnce();
    expect(must(contextOf.mock.calls[0]).slice(0, 2)).toEqual(["workshop-rig", { name: "workshop-pack", version: "2.0.0", source: archive }]);
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(result.body).toMatchObject({ code: "rig_name_running", bundleInstall: { existing: [portRig] } });
    expect(fs.existsSync(result.target)).toBe(false);
  });

  it("nsqc O1: no daemon test constructs BootstrapOrchestrator via stubOf omitting bundleInstallFacts", () => {
    const testDir = path.resolve(import.meta.dirname);
    const files = fs.readdirSync(testDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const bareStubSites = files.filter((f) => /new BootstrapOrchestrator\(\s*stubOf\b/.test(fs.readFileSync(path.join(testDir, f), "utf8")));
    expect(bareStubSites).toEqual([]);
  });

  it.each([["/api/bundles/install", "workshop"], ["/api/up", "kernel"]])("%s replaces stopped %s, preserves edited files and returns recovery", async (route, name) => {
    const previous = seed(name, false);
    const target = path.join(root, "target");
    installedTarget(name, target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    fs.writeFileSync(path.join(target, "unrelated.txt"), "leave me here");
    const result = await install(route, await bundle(name, "99.0.0"), target);
    expect(result.status).toBe(201);
    expect(must(result.body.bundleInstall.existing[0]).state).toBe("stopped");
    expect(setup.rigRepo.getRigInstallRoot(previous.id)).toBeNull();
    expect(setup.rigRepo.getRigInstallRoot(result.body.rigId)).toBe(fs.realpathSync(target));
    expect(result.body.warnings.join("\n")).toContain(`rig unarchive ${previous.id}`);
    expect(setup.rigRepo.findUnarchivedRigsByName(name).map(rig => rig.id)).not.toContain(previous.id);
    expect(setup.rigRepo.findRigsByName(name).map(rig => rig.id)).toContain(previous.id);
    expect(setup.rigRepo.listRigs().map(rig => rig.id)).toEqual([result.body.rigId]);
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(fs.readFileSync(path.join(target, "unrelated.txt"), "utf8")).toBe("leave me here");
    const backups = fs.readdirSync(path.join(root, "home", "bundle-backups"));
    const backup = path.join(root, "home", "bundle-backups", must(backups[0]));
    expect(fs.readFileSync(path.join(backup, "files", "README.md"), "utf8")).toBe("my local edits\n");
    expect(result.body.warnings.join("\n")).toContain(backup);
    expect(result.body.warnings.join("\n")).not.toMatch(/Cancel this install|Retry this install|Use the existing team/);
    expect(result.body.bundleInstall.resolutions).toEqual([]);
  });

  it.each([["/api/up", "github-bundle"], ["/api/bundles/install", "my-bundle"]])("%s replaces a stopped team whose folder carries the earlier default name %s", async (route, earlierName) => {
    const previous = seed("workshop", false);
    const target = path.join(root, "target");
    installedTarget(earlierName, target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const result = await install(route, await bundle("workshop", "99.0.0"), target);
    expect(result.status).toBe(201);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id)).not.toContain(previous.id);
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("offered team documentation\n");
    const backups = fs.readdirSync(path.join(root, "home", "bundle-backups"));
    expect(fs.readFileSync(path.join(root, "home", "bundle-backups", must(backups[0]), "files", "README.md"), "utf8")).toBe("my local edits\n");
  });

  it("a stopped team's folder named for another bundle still conflicts", async () => {
    const previous = seed("workshop", false);
    const target = path.join(root, "target");
    installedTarget("another-team", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const result = await install("/api/up", await bundle("workshop", "99.0.0"), target);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("target_conflict");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("my local edits\n");
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id)).toEqual([previous.id]);
  });

  it.each(["present", "transport_unavailable"])("round 2: %s old session leaves stopped-team target untouched", async state => {
    const previous = seed("workshop", false);
    probeSessionMock.mockResolvedValue(state === "present" ? { state: "present" } : { state: "transport_unavailable", cause: "fixture unavailable" });
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "original edits");
    const result = await install("/api/up", await bundle("workshop"), target);
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("generation_unconfirmed");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("original edits");
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id)).toEqual([previous.id]);
  });

  /** A crashed team: rows still `running`, and the daemon holds an applicable confirmed `session_missing` verdict for the seat. */
  function seedCrashed(name: string) {
    const rig = seed(name, true);
    const node = db.prepare("SELECT id FROM nodes WHERE rig_id = ?").get(rig.id) as { id: string };
    new SeededSeatIdentityStore(db).upsert({
      nodeId: mintNodeId(node.id), sessionName: `crew-old@${name}`, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 5000)),
    });
    return { rig, nodeId: node.id };
  }

  /** The daemon's real delivery guard over this test db, reporting a lease held on the given seat only. */
  const leaseOn = (heldNodeId: string) => {
    const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
    vi.spyOn(guard, "lifecycleHeld").mockImplementation((id: string) => id === heldNodeId);
    return guard;
  };
  const target0 = () => path.join(root, "target");
  /** A crashed team whose install folder IS recorded and is the one being aimed at: "its own folder" is true. */
  const goneRefusal = (rigId: string, dir = target0()) => `A rig named "workshop" already exists (${rigId}), and all of its seats have lost their terminals. `
    + `Nothing was created, no file was written and it was not archived. Resume it on its own conversations with 'rig up workshop --existing', `
    + `or archive it first with 'rig archive ${rigId}' and install into a new or empty --target, `
    + `or replace it in its own folder with 'rig up <bundle> --target ${dir} --on-existing fresh'.`;
  /** OF-287 X-N1 F1: no recorded install folder (spec-created, older install, v1 bundle): nothing is known about "its own folder". */
  const goneRefusalUnrecorded = (rigId: string, dir = target0()) => `A rig named "workshop" already exists (${rigId}), and all of its seats have lost their terminals. `
    + `Nothing was created, no file was written and it was not archived. Resume it on its own conversations with 'rig up workshop --existing', `
    + `or archive it first with 'rig archive ${rigId}' and install into a new or empty --target, `
    + `or replace it with the bundle installed in ${dir} (the team is archived) with 'rig up <bundle> --target ${dir} --on-existing fresh'.`;

  const goneResolutionsUnrecorded = (rigId: string, dir = target0()) => [
    "Resume it on its own conversations: 'rig up workshop --existing'.",
    `Archive it first with 'rig archive ${rigId}', then install into a new or empty --target.`,
    `Replace it with the bundle installed in ${dir} (the team is archived) with 'rig up <bundle> --target ${dir} --on-existing fresh'. The /api/bundles/install route and 'rig bundle install' take no --on-existing.`,
  ];

  // OF-287 B1: the refusal says nothing was created, so it must come BEFORE the crashed team's install folder is replaced.
  it.each(["/api/up", "/api/bundles/install"])("%s: reinstalling into the crashed team's own folder refuses first; its files, manifest and backups are untouched", async route => {
    const { rig } = seedCrashed("workshop");
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const manifestBefore = fs.readFileSync(path.join(target, "bundle.yaml"), "utf8");
    const result = await install(route, await bundle("workshop", "2.0.0"), target);
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("generation_unconfirmed");
    expect(result.body.errors).toEqual([goneRefusalUnrecorded(rig.id)]);
    // N2: only the refusal's own ways forward; "retry this install to replace the stopped team" would refuse again.
    expect(result.body.bundleInstall.resolutions).toEqual(goneResolutionsUnrecorded(rig.id));
    expect(result.body.warnings).toContain(goneResolutionsUnrecorded(rig.id)[0]);
    expect(result.body.warnings.join("\n")).not.toContain("Retry this install");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("my local edits\n");
    expect(fs.readFileSync(path.join(target, "bundle.yaml"), "utf8")).toBe(manifestBefore);
    expect(fs.readdirSync(target).sort()).toEqual(["README.md", "bundle.yaml"]);
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([rig.id]);
  });

  // N1: plan says what apply will do.
  it.each(["/api/up", "/api/bundles/install"])("%s plan over a crashed team warns that apply would refuse, offers only the refusal's ways forward, and writes nothing", async route => {
    const { rig } = seedCrashed("workshop");
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const result = await install(route, await bundle("workshop", "2.0.0"), target, true);
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("planned");
    // plan on /api/bundles/install carries no targetRoot, so the replace command keeps the <dir> placeholder there
    const dir = route === "/api/up" ? target : "<dir>";
    expect(result.body.warnings).toContain(`Apply would refuse this install: ${goneRefusalUnrecorded(rig.id, dir)}`);
    expect(result.body.bundleInstall.resolutions).toEqual(goneResolutionsUnrecorded(rig.id, dir));
    expect(JSON.stringify(result.body)).not.toContain("Retry this install");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("my local edits\n");
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([rig.id]);
  });

  it("a plan over a STOPPED team still offers the replace-the-stopped-team retry (no refusal warning)", async () => {
    seed("workshop", false);
    const target = path.join(root, "target"); installedTarget("workshop", target);
    const result = await install("/api/up", await bundle("workshop", "2.0.0"), target, true);
    expect(result.status).toBe(200);
    expect(result.body.warnings.join("\n")).not.toContain("Apply would refuse");
    expect(result.body.warnings.join("\n")).toMatch(/Installed team "workshop" \(\w+\): stopped;/);
    expect(result.body.warnings.join("\n")).not.toContain("all seats lost their terminals");
    expect(result.body.bundleInstall.resolutions.join("\n")).toContain("Retry this install to replace the stopped team");
  });

  // Each instruction in the refusal, followed literally, on the bundle path.
  const archive = (rigId: string) => setup.app.request(`/api/rigs/${rigId}/archive`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });

  it("instruction 1, 'rig up workshop --existing': resumes the SAME rig (restore runs); nothing is created or archived", async () => {
    const { rig } = seedCrashed("workshop");
    const response = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: "workshop" }) });
    const body = (await response.json()) as InstallResponseBody;
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ status: "restored", rigId: rig.id, rigName: "workshop" });
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([rig.id]);
  });

  it.each(["/api/up", "/api/bundles/install"])("instruction 2, %s: 'rig archive <id>' then install into a NEW target succeeds; into the SAME folder it still conflicts (which is why the text says new)", async route => {
    const { rig } = seedCrashed("workshop");
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const archived = await archive(rig.id);
    expect(archived.status, await archived.clone().text()).toBe(200);
    const same = await install(route, await bundle("workshop", "2.0.0"), target);
    expect(same.status).toBe(400);
    expect(same.body.code).toBe("target_conflict");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("my local edits\n");
    const fresh = path.join(root, "new-target");
    const result = await install(route, await bundle("workshop", "2.0.0"), fresh);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(fresh, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).not.toContain(rig.id);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop")).toHaveLength(1);
  });

  it("instruction 3, 'rig up <bundle> --target <dir> --on-existing fresh' (what the CLI sends: targetRoot + onExisting fresh on /api/up): replaces the crashed team in its own folder", async () => {
    const { rig } = seedCrashed("workshop");
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const archivePath = await bundle("workshop", "2.0.0");
    const refused = await install("/api/up", archivePath, target);
    expect(refused.status).toBe(409);
    const response = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundlePath: archivePath, sourceRef: archivePath, targetRoot: target, onExisting: "fresh" }) });
    const body = (await response.json()) as InstallResponseBody;
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("offered team documentation\n");
    const backups = fs.readdirSync(path.join(root, "home", "bundle-backups"));
    expect(fs.readFileSync(path.join(root, "home", "bundle-backups", must(backups[0]), "files", "README.md"), "utf8")).toBe("my local edits\n");
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).not.toContain(rig.id);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop")).toHaveLength(1);
  });

  // OF-287 X-N1: "its own folder" is the crashed team's RECORDED install root, not the folder of the install being attempted.
  /** Installs a team for real in `dir` (so its install root is recorded), then crashes it: rows `running`, terminals confirmed gone. */
  async function installAndCrash(dir: string) {
    const first = await install("/api/up", await bundle("workshop", "1.0.0"), dir);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const rigId = first.body.rigId;
    db.prepare("UPDATE sessions SET status = 'running' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(rigId);
    for (const node of db.prepare("SELECT id FROM nodes WHERE rig_id = ?").all(rigId) as { id: string }[]) {
      new SeededSeatIdentityStore(db).upsert({
        nodeId: mintNodeId(node.id), sessionName: `crew-a@workshop`, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
        evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null },
        observedAt: instantOf(new Date(Date.now() + 5000)),
      });
    }
    fs.writeFileSync(path.join(dir, "README.md"), "my local edits\n");
    return rigId;
  }
  const fresh = async (archivePath: string, dir: string) => {
    const response = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundlePath: archivePath, sourceRef: archivePath, targetRoot: dir, onExisting: "fresh" }) });
    return { status: response.status, body: (await response.json()) as InstallResponseBody };
  };
  const elsewhereText = (rigId: string, a: string, b: string) => `A rig named "workshop" already exists (${rigId}), and all of its seats have lost their terminals. `
    + `Nothing was created, no file was written and it was not archived. Resume it on its own conversations with 'rig up workshop --existing', `
    + `or archive it first with 'rig archive ${rigId}' and install into a new or empty --target, `
    + `or replace it in its own folder (${a}) with 'rig up <bundle> --target ${a} --on-existing fresh', `
    + `or replace it from ${b} instead (the team is archived and the bundle is installed in ${b}; ${a} is left as it is) with 'rig up <bundle> --target ${b} --on-existing fresh'.`;

  it.each(["/api/up", "/api/bundles/install"])("X-N1, %s: crashed in folder A, install aimed at B: the refusal names A as its own folder and B as the other place; the A command replaces it in A", async route => {
    const a = path.join(root, "folder-a"), b = path.join(root, "folder-b");
    const rigId = await installAndCrash(a);
    const archivePath = await bundle("workshop", "2.0.0");
    const refused = await install(route, archivePath, b);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("generation_unconfirmed");
    expect(refused.body.errors).toEqual([elsewhereText(rigId, fs.realpathSync(a), b)]);
    expect(fs.existsSync(b)).toBe(false);
    // follow "replace it in its own folder (A) with rig up <bundle> --target A --on-existing fresh" literally
    const result = await fresh(archivePath, fs.realpathSync(a));
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("offered team documentation\n");
    const backups = fs.readdirSync(path.join(root, "home", "bundle-backups"));
    expect(fs.readFileSync(path.join(root, "home", "bundle-backups", must(backups[0]), "files", "README.md"), "utf8")).toBe("my local edits\n");
    expect(fs.existsSync(b)).toBe(false);
    expect(setup.rigRepo.getRigInstallRoot(result.body.rigId)).toBe(fs.realpathSync(a));
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([result.body.rigId]);
  });

  it("X-N1: crashed in folder A, install aimed at B: the B command archives the team and installs in B, leaving A as it was (as the text says)", async () => {
    const a = path.join(root, "folder-a"), b = path.join(root, "folder-b");
    const rigId = await installAndCrash(a);
    const archivePath = await bundle("workshop", "2.0.0");
    const refused = await install("/api/up", archivePath, b);
    expect(refused.body.errors).toEqual([elsewhereText(rigId, fs.realpathSync(a), b)]);
    const manifestA = fs.readFileSync(path.join(a, "bundle.yaml"), "utf8");
    const result = await fresh(archivePath, b);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(b, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("my local edits\n");
    expect(fs.readFileSync(path.join(a, "bundle.yaml"), "utf8")).toBe(manifestA);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([result.body.rigId]);
    expect(setup.rigRepo.getRigInstallRoot(result.body.rigId)).toBe(fs.realpathSync(b));
  });

  it.each(["/api/up", "/api/bundles/install"])("X-N1, %s: crashed in A, reinstall aimed at A (spelled through a symlink): the text keeps 'its own folder' and following it replaces it there", async route => {
    const a = path.join(root, "folder-a"), alias = path.join(root, "alias-a");
    const rigId = await installAndCrash(a);
    fs.symlinkSync(a, alias);
    const archivePath = await bundle("workshop", "2.0.0");
    const refused = await install(route, archivePath, alias);
    expect(refused.status).toBe(409);
    expect(refused.body.errors).toEqual([goneRefusal(rigId, alias)]);
    expect(refused.body.errors[0]).not.toContain("is left as it is");
    const result = await fresh(archivePath, alias);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([result.body.rigId]);
  });

  it("X-N1: a plan over a crashed team recorded in A, aimed at B, warns with the same two-folder wording and the resolutions list both commands", async () => {
    const a = path.join(root, "folder-a"), b = path.join(root, "folder-b");
    const rigId = await installAndCrash(a);
    const plan = await install("/api/up", await bundle("workshop", "2.0.0"), b, true);
    expect(plan.status).toBe(200);
    const ra = fs.realpathSync(a);
    expect(plan.body.warnings).toContain(`Apply would refuse this install: ${elsewhereText(rigId, ra, b)}`);
    expect(plan.body.bundleInstall.resolutions).toContain(`Replace it in its own folder (${ra}) with 'rig up <bundle> --target ${ra} --on-existing fresh'. The /api/bundles/install route and 'rig bundle install' take no --on-existing.`);
    expect(plan.body.bundleInstall.resolutions).toContain(`Or replace it from ${b} instead (the team is archived and the bundle is installed in ${b}; ${ra} is left as it is) with 'rig up <bundle> --target ${b} --on-existing fresh'.`);
    expect(fs.existsSync(b)).toBe(false);
  });

  it("X-N1: a /api/bundles/install plan carries no target, so a team recorded in A gets A in the command instead of the <dir> placeholder", async () => {
    const a = path.join(root, "folder-a");
    const rigId = await installAndCrash(a);
    const plan = await install("/api/bundles/install", await bundle("workshop", "2.0.0"), path.join(root, "folder-b"), true);
    expect(plan.status).toBe(200);
    const ra = fs.realpathSync(a);
    expect(plan.body.warnings).toContain(`Apply would refuse this install: ${goneRefusal(rigId, ra)}`);
    expect(plan.body.warnings.join("\n")).not.toContain("<dir>");
  });

  // OF-287 review F4: the printed commands are pasted into a shell. A folder with a space or a quote must come back as ONE word.
  const FRESH_END = " --on-existing fresh";
  const targetOf = (command: string): string => {
    const words = shellArgv(command.replace("rig up <bundle> ", ""));
    expect(words.slice(0, 1)).toEqual(["--target"]);
    expect(words.slice(2)).toEqual(["--on-existing", "fresh"]);
    return must(words[1]);
  };

  it("F4: crashed in 'folder a' (a space), reinstall aimed there: the printed command, pasted into a shell, targets that one folder and replaces it", async () => {
    const a = path.join(root, "folder a");
    await installAndCrash(a);
    const archivePath = await bundle("workshop", "2.0.0");
    const plan = await install("/api/up", archivePath, a, true);
    expect(plan.status).toBe(200);
    const line = must(plan.body.bundleInstall.resolutions.find((r) => r.includes("rig up <bundle> --target")));
    const command = commandIn(line, "rig up <bundle>", FRESH_END);
    const target = targetOf(command);
    expect(target).toBe(fs.realpathSync(a));
    const refused = await install("/api/up", archivePath, a);
    expect(refused.status).toBe(409);
    expect(refused.body.errors[0]).toContain(command.includes("'") ? `\`${command}\`` : `'${command}'`);
    const result = await fresh(archivePath, target);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(setup.rigRepo.getRigInstallRoot(result.body.rigId)).toBe(fs.realpathSync(a));
  });

  it("F4: crashed in 'folder a', install aimed at \"it's b\" (space and apostrophe): both printed commands, pasted, target exactly A and exactly B", async () => {
    const a = path.join(root, "folder a"), b = path.join(root, "it's b");
    await installAndCrash(a);
    const archivePath = await bundle("workshop", "2.0.0");
    const plan = await install("/api/up", archivePath, b, true);
    const commands = plan.body.bundleInstall.resolutions.filter((r) => r.includes("rig up <bundle> --target")).map((r) => commandIn(r, "rig up <bundle>", FRESH_END));
    expect(commands.map(targetOf)).toEqual([fs.realpathSync(a), b]);
    // the refusal text carries the same commands, set off so that a quote inside one cannot end it early
    const refused = await install("/api/up", archivePath, b);
    for (const command of commands) expect(refused.body.errors[0]).toContain(command.includes("'") ? `\`${command}\`` : `'${command}'`);
    const result = await fresh(archivePath, targetOf(must(commands[1])));
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(b, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("my local edits\n");
  });

  it("F4: no recorded folder, install aimed at 'folder b': the one command, pasted, targets that one folder", async () => {
    const a = path.join(root, "folder-a"), b = path.join(root, "folder b");
    const rigId = await installAndCrash(a);
    db.prepare("UPDATE rigs SET install_root = NULL WHERE id = ?").run(rigId);
    const plan = await install("/api/up", await bundle("workshop", "2.0.0"), b, true);
    const lines = plan.body.bundleInstall.resolutions.filter((r) => r.includes("rig up <bundle> --target"));
    expect(lines.map((r) => targetOf(commandIn(r, "rig up <bundle>", FRESH_END)))).toEqual([b]);
  });

  it.each(["/api/up", "/api/bundles/install"])("X-N1 F1, %s: no recorded install folder, install aimed at B: the text does not claim 'its own folder'; following it installs in B, as it says, and archives the team", async route => {
    const a = path.join(root, "folder-a"), b = path.join(root, "folder-b");
    const rigId = await installAndCrash(a);
    db.prepare("UPDATE rigs SET install_root = NULL WHERE id = ?").run(rigId);
    const archivePath = await bundle("workshop", "2.0.0");
    const refused = await install(route, archivePath, b);
    expect(refused.status).toBe(409);
    expect(refused.body.errors).toEqual([goneRefusalUnrecorded(rigId, b)]);
    expect(refused.body.errors[0]).not.toContain("its own folder");
    expect(refused.body.bundleInstall.resolutions).toEqual(goneResolutionsUnrecorded(rigId, b));
    expect(fs.existsSync(b)).toBe(false);
    const result = await fresh(archivePath, b);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(fs.readFileSync(path.join(b, "README.md"), "utf8")).toBe("offered team documentation\n");
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("my local edits\n");
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).toEqual([result.body.rigId]);
  });

  it("X-N1 F2: the recorded folder was deleted and is reached through a symlinked parent: it is the same folder, not two", async () => {
    const parent = path.join(root, "parent"), link = path.join(root, "link");
    fs.mkdirSync(parent); fs.symlinkSync(parent, link);
    const rigId = await installAndCrash(path.join(parent, "folder-a"));
    fs.rmSync(path.join(parent, "folder-a"), { recursive: true });
    const refused = await install("/api/up", await bundle("workshop", "2.0.0"), path.join(link, "folder-a"));
    expect(refused.status).toBe(409);
    expect(refused.body.errors).toEqual([goneRefusal(rigId, path.join(link, "folder-a"))]);
    expect(refused.body.errors[0]).not.toContain("is left as it is");
  });

  it("the plan names the crashed team as having lost its terminals, never as 'stopped'", async () => {
    const { rig } = seedCrashed("workshop");
    const target = path.join(root, "target"); installedTarget("workshop", target);
    const result = await install("/api/up", await bundle("workshop", "2.0.0"), target, true);
    const text = result.body.warnings.join("\n");
    expect(text).toContain(`Installed team "workshop" (${rig.id}): all seats lost their terminals;`);
    expect(text).not.toContain(`(${rig.id}): stopped`);
  });

  it("the explicit fresh choice still replaces the crashed team's folder and archives it", async () => {
    const { rig } = seedCrashed("workshop");
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const response = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bundlePath: await bundle("workshop", "2.0.0"), sourceRef: await bundle("workshop", "2.0.0"), targetRoot: target, onExisting: "fresh" }) });
    const body = (await response.json()) as InstallResponseBody;
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(r => r.id)).not.toContain(rig.id);
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("offered team documentation\n");
  });

  // The lease reader at the bundle path's three counting sites. Each sits in front of a later gate, so the observable
  // difference is which refusal answers.
  it("a lease held on the crashed team's seat: the bundles route's own conflict check answers (route lease reader)", async () => {
    const { nodeId } = seedCrashed("workshop");
    setup.tmuxAdapter.deliveryGuard = leaseOn(nodeId);
    const target = path.join(root, "target"); installedTarget("workshop", target);
    const result = await install("/api/bundles/install", await bundle("workshop", "2.0.0"), target);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe("Bundle install conflict check failed");
  });

  it("a lease held on the crashed team's seat: the orchestrator's bundle context answers rig_name_running (orchestrator lease reader)", async () => {
    const { nodeId } = seedCrashed("workshop");
    setup.tmuxAdapter.deliveryGuard = leaseOn(nodeId);
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "my local edits\n");
    const result = await install("/api/up", await bundle("workshop", "2.0.0"), target);
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("rig_name_running");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("my local edits\n");
  });

  it.each(["validation", "late-session"])("round 2: %s refusal after materialization names the backup", async failure => {
    const previous = seed("workshop", false);
    const target = path.join(root, "target"); installedTarget("workshop", target);
    fs.writeFileSync(path.join(target, "README.md"), "original edits");
    if (failure === "late-session") {
      const instantiate = setup.podInstantiator.instantiate.bind(setup.podInstantiator);
      vi.spyOn(setup.podInstantiator, "instantiate").mockImplementation(async (...args) => {
        probeSessionMock.mockResolvedValue({ state: "present" });
        return instantiate(...args);
      });
    }
    const result = await install("/api/up", await bundle("workshop", "1.0.0", failure === "validation" ? "missing-profile" : "none"), target);
    expect(result.status).toBeGreaterThanOrEqual(400);
    const backups = fs.readdirSync(path.join(root, "home", "bundle-backups"));
    const backup = path.join(root, "home", "bundle-backups", must(backups[0]));
    expect(result.body.warnings.join("\n")).toContain(backup);
    expect(result.body.warnings.join("\n")).toContain("Bundle files are installed");
    expect(fs.readFileSync(path.join(backup, "files", "README.md"), "utf8")).toBe("original edits");
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id)).toEqual([previous.id]);
  });

  it.each(["/api/bundles/install", "/api/up"])("round 2: %s leaves a different project's conflicting files in place", async route => {
    seed("workshop", false);
    const target = path.join(root, "unrelated-project"); fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "README.md"), "my project");
    const result = await install(route, await bundle("workshop"), target);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("target_conflict");
    expect(result.body.errors.join("\n")).toContain("Nothing was written");
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("my project");
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
  });

  it.each(["/api/bundles/install", "/api/up"])("round 3: %s replaces the install folder when --cwd points at a project", async route => {
    const target = path.join(root, "installed"), project = path.join(root, "project");
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, "README.md"), "my project");
    const first = await install(route, await bundle("workshop"), target, false, project);
    expect(first.status).toBe(201);
    expect(setup.rigRepo.getRig(first.body.rigId)?.nodes[0]?.cwd).toBe(project);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(first.body.rigId);
    fs.writeFileSync(path.join(target, "README.md"), "edited installed documentation");
    const result = await install(route, await bundle("workshop", "2.0.0"), target, false, project);
    expect(result.status).toBe(201);
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("offered team documentation\n");
    const backup = path.join(root, "home", "bundle-backups", must(fs.readdirSync(path.join(root, "home", "bundle-backups"))[0]));
    expect(fs.readFileSync(path.join(backup, "files", "README.md"), "utf8")).toBe("edited installed documentation");
    expect(result.body.warnings.join("\n")).toContain(backup);
    expect(fs.readFileSync(path.join(project, "README.md"), "utf8")).toBe("my project");
  });

  it.each(["/api/bundles/install", "/api/up"])("round 3: %s keeps the seats' project intact when it is selected as target", async route => {
    const target = path.join(root, "installed"), project = path.join(root, "project");
    fs.mkdirSync(project);
    for (const name of ["README.md", "CULTURE.md", "rig.yaml"]) fs.writeFileSync(path.join(project, name), `my project ${name}`);
    const first = await install(route, await bundle("workshop"), target, false, project);
    expect(first.status).toBe(201);
    expect(setup.rigRepo.getRig(first.body.rigId)?.nodes[0]?.cwd).toBe(project);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(first.body.rigId);
    const result = await install(route, await bundle("workshop", "2.0.0"), project, false, project);
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.body.errors.join("\n")).toContain("Nothing was written");
    for (const name of ["README.md", "CULTURE.md", "rig.yaml"]) expect(fs.readFileSync(path.join(project, name), "utf8")).toBe(`my project ${name}`);
    expect(fs.existsSync(path.join(root, "home", "bundle-backups"))).toBe(false);
    expect(setup.rigRepo.findUnarchivedRigsByName("workshop").map(rig => rig.id)).toEqual([first.body.rigId]);
  });

  it("round 2: first-install parent file conflicts before any target write", () => {
    const source = path.join(root, "source"), target = path.join(root, "target");
    fs.mkdirSync(path.join(source, "agents"), { recursive: true }); fs.mkdirSync(target);
    fs.writeFileSync(path.join(source, "README.md"), "offered");
    fs.writeFileSync(path.join(source, "agents", "a"), "offered");
    fs.writeFileSync(path.join(target, "agents"), "local file");
    expect(materializePodBundle(source, target)).toEqual({ ok: false, conflicts: ["agents"] });
    expect(fs.existsSync(path.join(target, "README.md"))).toBe(false);
    expect(fs.readFileSync(path.join(target, "agents"), "utf8")).toBe("local file");
  });

  it("copies all edited originals before removing any when preservation fails", () => {
    const source = path.join(root, "source"), target = path.join(root, "target");
    fs.mkdirSync(source); fs.mkdirSync(target);
    for (const name of ["a", "b"]) {
      fs.writeFileSync(path.join(source, name), "offered");
      fs.writeFileSync(path.join(target, name), "local");
    }
    const copy = fs.cpSync;
    vi.spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
      if (String(from).endsWith("/b")) throw new Error("fixture backup unavailable");
      copy(from, to, options);
    });
    expect(() => materializePodBundle(source, target, true)).toThrow(/Originals were kept; partial backup/);
    for (const name of ["a", "b"]) expect(fs.readFileSync(path.join(target, name), "utf8")).toBe("local");
  });

  it("keeps linked originals and external contents while replacing a stopped team's file", () => {
    const source = path.join(root, "source"), target = path.join(root, "target"), external = path.join(root, "external");
    fs.mkdirSync(source); fs.mkdirSync(target);
    fs.writeFileSync(external, "external edits");
    fs.writeFileSync(path.join(source, "file"), "offered");
    fs.symlinkSync(external, path.join(target, "file"));
    const result = materializePodBundle(source, target, true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected materialization");
    expect(fs.readlinkSync(path.join(must(result.backupPath), "files", "file"))).toBe(external);
    expect(fs.readFileSync(external, "utf8")).toBe("external edits");
    expect(fs.readFileSync(path.join(target, "file"), "utf8")).toBe("offered");
  });

  it("keeps an instance nested in the target while preserving edited bundle files", () => {
    const source = path.join(root, "source"), target = path.join(root, "target");
    fs.mkdirSync(source); fs.mkdirSync(path.join(target, "home"), { recursive: true });
    vi.stubEnv("OPENRIG_HOME", path.join(target, "home"));
    fs.writeFileSync(path.join(target, "home", "state"), "instance state");
    fs.writeFileSync(path.join(target, "data"), "local edits");
    fs.writeFileSync(path.join(source, "data"), "offered");
    const result = materializePodBundle(source, target, true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected materialization");
    expect(fs.readFileSync(path.join(target, "home", "state"), "utf8")).toBe("instance state");
    expect(fs.readFileSync(path.join(must(result.backupPath), "files", "data"), "utf8")).toBe("local edits");
    expect(fs.readFileSync(path.join(target, "data"), "utf8")).toBe("offered");
  });
});
