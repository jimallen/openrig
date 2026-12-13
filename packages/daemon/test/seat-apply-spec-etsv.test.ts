// workspaces-etsv: `rig seat apply-spec` accepts `agy` seats for identity fields (`agent_ref`, `profile`)
// with no runtime-specific retained fields, so drifted `agy` seats can be realigned and pass the launch identity check.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { APPLY_SPEC_IDENTITY_RUNTIMES, hasRetainedSpecFields, isApplySpecIdentityRuntime } from "../src/domain/seat/seat-spec-apply.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("workspaces-etsv: rig seat apply-spec realigns agy seat identity fields (agent_ref, profile)", () => {
  let db: Database.Database;
  let root: string;
  let trustIo: PathJudgeIo;
  let specDir: string;
  let specPath: string;
  let tmuxCalls: string[];

  const agyAdapter: RuntimeAdapter = {
    runtime: "agy",
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
    launchHarness: () => Promise.resolve({ ok: true }),
    checkReady: () => Promise.resolve({ ready: true }),
  };

  function writeAgySpec(runtime = "agy", profile = "default"): void {
    const agentDir = join(specDir, "agents", "engineer");
    mkdirSync(join(agentDir, "guidance"), { recursive: true });
    writeFileSync(
      join(agentDir, "agent.yaml"),
      `name: engineer\nversion: "1.0.0"\nprofiles:\n  ${profile}:\n    uses: {}\nstartup:\n  files:\n    - path: guidance/role.md\n      delivery_hint: guidance_merge\n      required: true\n  actions: []\n`,
    );
    writeFileSync(join(agentDir, "guidance", "role.md"), "# Engineer role\n");
    writeFileSync(
      specPath,
      `version: "0.2"\nname: openrig\npods:\n  - id: build\n    label: Build\n    members:\n      - id: impl\n        runtime: ${runtime}\n        agent_ref: local:agents/engineer\n        profile: ${profile}\n        cwd: .\n`,
    );
  }

  function makeApp() {
    const strictTmux = new TmuxAdapter((cmd) => {
      tmuxCalls.push(cmd);
      return Promise.reject(new Error(`apply-spec touched tmux: ${cmd}`));
    });
    return createTestApp(db, {
      tmux: strictTmux,
      adapters: { agy: agyAdapter },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir],
        },
      },
    });
  }

  function readNodeRow(nodeId: string): Record<string, unknown> {
    const raw: unknown = db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
    if (!isRecord(raw)) throw new Error(`Expected node row for ${nodeId}`);
    return raw;
  }

  function readAppliedEvents(): Array<Record<string, unknown>> {
    const rows: unknown[] = db.prepare("SELECT payload FROM events WHERE type = 'node.spec_fields_applied' ORDER BY seq").all();
    return rows.map((row) => {
      if (!isRecord(row) || typeof row["payload"] !== "string") throw new Error("Expected event payload string");
      const parsed: unknown = JSON.parse(row["payload"]);
      if (!isRecord(parsed)) throw new Error("Expected JSON object payload");
      return parsed;
    });
  }

  async function postApplySpec(
    app: ReturnType<typeof makeApp>["app"],
    seatRef: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await app.request(`/api/seat/apply-spec/${encodeURIComponent(seatRef)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await res.json();
    if (!isRecord(parsed)) throw new Error("Expected JSON object response");
    return { status: res.status, json: parsed };
  }

  beforeEach(() => {
    tmuxCalls = [];
    db = createFullTestDb();
    ({ dir: root, io: trustIo } = mcpTrustFixture("apply-spec-etsv"));
    specDir = join(root, "spec");
    mkdirSync(specDir, { recursive: true });
    chmodSync(specDir, 0o755);
    specPath = join(specDir, "rig.yaml");
    writeAgySpec("agy", "default");
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses invalid spec paths and unsupported runtimes before later apply-spec checks", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("openrig");
    const cwd = join(root, "ws-order");
    mkdirSync(cwd, { recursive: true });
    setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "terminal", cwd });
    const pathFirst = await postApplySpec(setup.app, "missing@openrig", { specFile: "relative.yaml", yes: true });
    expect(pathFirst.json).toMatchObject({ ok: false, code: "apply_spec_invalid_spec_file" });
    const seatFirst = await postApplySpec(setup.app, "missing@openrig", { specFile: specPath, yes: true });
    expect(seatFirst.json).toMatchObject({ ok: false, code: "seat_not_found" });
    const runtimeFirst = await postApplySpec(setup.app, "build-impl@openrig", { yes: true });
    expect(runtimeFirst.json).toMatchObject({ ok: false, code: "apply_spec_unsupported_runtime" });
  });

  it("realigns a drifted agy seat's agent_ref and profile via dry-run and --yes, and then passes readSeatStartupFromSpec", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("openrig");
    setup.rigRepo.setRigSpecSource(rig.id, specPath);
    const cwd = join(root, "ws-build-impl");
    mkdirSync(cwd, { recursive: true });
    const oldAgentRef = "agents-release:agents/engineer";
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl"), {
      runtime: "agy",
      cwd,
      agentRef: oldAgentRef,
      profile: "legacy",
    });
    const seatRef = "build-impl@openrig";
    setup.sessionRegistry.registerSession(node.id, mintSessionName(seatRef));

    // Before apply-spec: the fresh launch identity check refuses the drifted agy seat.
    const beforeStartup = await setup.podInstantiator.readSeatStartupFromSpec({
      rigId: rig.id,
      nodeId: node.id,
      adapter: agyAdapter,
      sessionName: seatRef,
    });
    expect(beforeStartup).toMatchObject({ kind: "refused", code: "startup_source_changed" });

    // Dry run: shows identity diff with no runtime-specific retained fields, writes nothing.
    const beforeRow = readNodeRow(node.id);
    const dry = await postApplySpec(setup.app, seatRef, {});
    expect(dry.status).toBe(200);
    expect(dry.json).toMatchObject({
      ok: true,
      dryRun: true,
      written: false,
      changed: true,
      fields: [],
      identity: [
        { field: "agent_ref", retained: oldAgentRef, spec: "local:agents/engineer", changed: true },
        { field: "profile", retained: "legacy", spec: "default", changed: true },
      ],
    });
    expect(String(dry.json["effect"])).toContain("the seat's agent_ref and profile");
    expect(String(dry.json["effect"])).not.toContain("these four fields");
    expect(readNodeRow(node.id)).toEqual(beforeRow);
    expect(readAppliedEvents()).toEqual([]);

    // --yes without actor is refused and writes nothing.
    const noActor = await postApplySpec(setup.app, seatRef, { yes: true });
    expect(noActor.status).toBe(400);
    expect(noActor.json).toMatchObject({ ok: false, code: "missing_actor" });
    expect(readNodeRow(node.id)).toEqual(beforeRow);

    // --yes with actor writes only agent_ref and profile in one audited transaction.
    const applied = await postApplySpec(setup.app, seatRef, {
      yes: true,
      operator: "verify-ops@openrig",
      reason: "realign agy seat to published spec",
    });
    expect(applied.status).toBe(200);
    expect(applied.json).toMatchObject({
      ok: true,
      dryRun: false,
      written: true,
      changed: true,
      fields: [],
    });

    const afterRow = readNodeRow(node.id);
    expect(afterRow["agent_ref"]).toBe("local:agents/engineer");
    expect(afterRow["profile"]).toBe("default");
    const stripIdentity = (r: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(r).filter(([k]) => k !== "agent_ref" && k !== "profile"));
    expect(stripIdentity(afterRow)).toEqual(stripIdentity(beforeRow));
    expect(readAppliedEvents()).toEqual([
      expect.objectContaining({
        type: "node.spec_fields_applied",
        logicalId: "build.impl",
        fields: [],
        actor: "verify-ops@openrig",
        reason: "realign agy seat to published spec",
        identity: [
          { field: "agent_ref", from: oldAgentRef, to: "local:agents/engineer" },
          { field: "profile", from: "legacy", to: "default" },
        ],
      }),
    ]);

    // Re-applying is an idempotent no-op.
    const noop = await postApplySpec(setup.app, seatRef, {
      yes: true,
      operator: "verify-ops@openrig",
    });
    expect(noop.status).toBe(200);
    expect(noop.json).toMatchObject({ ok: true, dryRun: false, written: false, changed: false });
    expect(readAppliedEvents()).toHaveLength(1);
    expect(tmuxCalls).toEqual([]);

    // After apply-spec: the fresh launch identity check resolves cleanly from the spec.
    const afterStartup = await setup.podInstantiator.readSeatStartupFromSpec({
      rigId: rig.id,
      nodeId: node.id,
      adapter: agyAdapter,
      sessionName: seatRef,
    });
    expect(afterStartup).toMatchObject({ kind: "spec", specSource: specPath });
  });

  it("realigns a surge agy seat (build.impl2 copying build.impl) and passes readSeatStartupFromSpec", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("openrig");
    setup.rigRepo.setRigSpecSource(rig.id, specPath);
    const cwd = join(root, "ws-build-impl2");
    mkdirSync(cwd, { recursive: true });
    const oldAgentRef = "path:/old/release/agents/engineer";
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl2"), {
      runtime: "agy",
      cwd,
      agentRef: oldAgentRef,
      profile: "default",
    });
    const seatRef = "build-impl2@openrig";
    setup.sessionRegistry.registerSession(node.id, mintSessionName(seatRef));

    const beforeStartup = await setup.podInstantiator.readSeatStartupFromSpec({
      rigId: rig.id,
      nodeId: node.id,
      adapter: agyAdapter,
      sessionName: seatRef,
    });
    expect(beforeStartup).toMatchObject({ kind: "refused", code: "startup_source_changed" });

    const applied = await postApplySpec(setup.app, seatRef, {
      yes: true,
      operator: "verify-ops@openrig",
      reason: "realign surge agy seat",
    });
    expect(applied.status).toBe(200);
    expect(applied.json).toMatchObject({
      ok: true,
      written: true,
      changed: true,
      surgeOf: "build.impl",
      fields: [],
    });
    expect(readAppliedEvents()[0]).toMatchObject({
      logicalId: "build.impl2",
      surgeOf: "build.impl",
      fields: [],
      identity: [{ field: "agent_ref", from: oldAgentRef, to: "local:agents/engineer" }],
    });

    const afterStartup = await setup.podInstantiator.readSeatStartupFromSpec({
      rigId: rig.id,
      nodeId: node.id,
      adapter: agyAdapter,
      sessionName: seatRef,
    });
    expect(afterStartup).toMatchObject({ kind: "spec", specSource: specPath });
    expect(tmuxCalls).toEqual([]);
  });

  it("still refuses stub and terminal seats and still refuses runtime mismatch involving agy", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("openrig");
    setup.rigRepo.setRigSpecSource(rig.id, specPath);

    for (const unsupported of ["stub", "terminal"] as const) {
      const cwd = join(root, `ws-${unsupported}`);
      mkdirSync(cwd, { recursive: true });
      const otherRig = setup.rigRepo.createRig(`rig-${unsupported}`);
      setup.rigRepo.setRigSpecSource(otherRig.id, specPath);
      const node = setup.rigRepo.addNode(otherRig.id, mintLogicalId("build.impl"), {
        runtime: unsupported,
        cwd,
        agentRef: "agents-release:agents/engineer",
        profile: "default",
      });
      const ref = `build-impl@rig-${unsupported}`;
      setup.sessionRegistry.registerSession(node.id, mintSessionName(ref));
      const res = await postApplySpec(setup.app, ref, { yes: true, operator: "verify-ops@openrig" });
      expect(res.json).toMatchObject({ ok: false, code: "apply_spec_unsupported_runtime" });
    }

    // agy node against a codex spec member -> apply_spec_runtime_mismatch, nothing written.
    writeAgySpec("codex", "default");
    const cwd = join(root, "ws-mismatch");
    mkdirSync(cwd, { recursive: true });
    const agyNode = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl"), {
      runtime: "agy",
      cwd,
      agentRef: "agents-release:agents/engineer",
      profile: "default",
    });
    const ref = "build-impl@openrig";
    setup.sessionRegistry.registerSession(agyNode.id, mintSessionName(ref));
    const mismatch = await postApplySpec(setup.app, ref, { yes: true, operator: "verify-ops@openrig" });
    expect(mismatch.json).toMatchObject({ ok: false, code: "apply_spec_runtime_mismatch" });
    expect(readNodeRow(agyNode.id)["agent_ref"]).toBe("agents-release:agents/engineer");
    expect(readAppliedEvents()).toEqual([]);
  });

  it("pins APPLY_SPEC_IDENTITY_RUNTIMES and hasRetainedSpecFields pure domain rules", () => {
    expect(APPLY_SPEC_IDENTITY_RUNTIMES).toEqual(["pi", "claude-code", "codex", "agy"]);
    for (const rt of ["pi", "claude-code", "codex", "agy"] as const) {
      expect(isApplySpecIdentityRuntime(rt)).toBe(true);
    }
    for (const rt of ["stub", "terminal", "", null, undefined]) {
      expect(isApplySpecIdentityRuntime(rt)).toBe(false);
    }
    expect(hasRetainedSpecFields("pi")).toBe(true);
    expect(hasRetainedSpecFields("claude-code")).toBe(true);
    expect(hasRetainedSpecFields("codex")).toBe(false);
    expect(hasRetainedSpecFields("agy")).toBe(false);
  });
});
