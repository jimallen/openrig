// workspaces-qfjq.3: Pi surge seat env_passthrough inheritance via apply-spec, and explicit
// BR-3-validated `rig seat set-env-passthrough` for runtime-switched Pi seats (e.g. verify-qa2@eztrack).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { allowedSeatEnvPassthroughNames, checkSeatEnvPassthroughAllowed, diffRetainedPiEnvPassthrough, validateSeatEnvPassthroughNames } from "../src/domain/seat/seat-spec-apply.js";
import { PI_ENV_PASSTHROUGH_MAX } from "../src/domain/runner-vocabulary.js";
import { must } from "./helpers/must.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("workspaces-qfjq.3: Pi surge env_passthrough inheritance and runtime-switched set-env-passthrough", () => {
  let db: Database.Database;
  let root: string;
  let trustIo: PathJudgeIo;
  let specDir: string;
  let specPath: string;
  let tmuxCalls: string[];

  const stubAdapter = (runtime: "pi" | "agy" | "claude-code" | "codex"): RuntimeAdapter => ({
    runtime,
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
    launchHarness: () => Promise.resolve({ ok: true }),
    checkReady: () => Promise.resolve({ ready: true }),
  });

  function writeSpec(opts: { implRuntime?: string; implEnv?: string[]; implLinkModels?: boolean; qaRuntime?: string } = {}): void {
    const implRuntime = opts.implRuntime ?? "pi";
    const qaRuntime = opts.qaRuntime ?? "agy";
    for (const role of ["engineer", "qa-engineer"]) {
      const agentDir = join(specDir, "agents", role);
      mkdirSync(join(agentDir, "guidance"), { recursive: true });
      writeFileSync(
        join(agentDir, "agent.yaml"),
        `name: ${role}\nversion: "1.0.0"\nprofiles:\n  default:\n    uses: {}\nstartup:\n  files:\n    - path: guidance/role.md\n      delivery_hint: guidance_merge\n      required: true\n  actions: []\n`,
      );
      writeFileSync(join(agentDir, "guidance", "role.md"), `# ${role}\n`);
    }
    const envBlock = opts.implEnv && opts.implEnv.length > 0
      ? `        env_passthrough: [${opts.implEnv.join(", ")}]\n`
      : "";
    const piBlock = opts.implLinkModels
      ? "        pi:\n          link_operator_models: true\n"
      : "";
    writeFileSync(
      specPath,
      `version: "0.2"\nname: eztrack\npods:\n  - id: build\n    label: Build\n    members:\n      - id: impl\n        runtime: ${implRuntime}\n        agent_ref: local:agents/engineer\n        profile: default\n        cwd: .\n${envBlock}${piBlock}  - id: verify\n    label: Verify\n    members:\n      - id: qa\n        runtime: ${qaRuntime}\n        agent_ref: local:agents/qa-engineer\n        profile: default\n        cwd: .\n`,
    );
  }

  function makeApp() {
    const strictTmux = new TmuxAdapter((cmd) => {
      tmuxCalls.push(cmd);
      return Promise.reject(new Error(`seat command touched tmux: ${cmd}`));
    });
    return createTestApp(db, {
      tmux: strictTmux,
      adapters: {
        pi: stubAdapter("pi"),
        agy: stubAdapter("agy"),
        "claude-code": stubAdapter("claude-code"),
        codex: stubAdapter("codex"),
      },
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

  function readEvents(type: string): Record<string, unknown>[] {
    const rows: unknown[] = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type);
    return rows.map((row) => {
      if (!isRecord(row) || typeof row["payload"] !== "string") throw new Error("Expected event payload string");
      const parsed: unknown = JSON.parse(row["payload"]);
      if (!isRecord(parsed)) throw new Error("Expected JSON object payload");
      return parsed;
    });
  }

  async function postJson(
    app: ReturnType<typeof makeApp>["app"],
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await res.json();
    if (!isRecord(parsed)) throw new Error("Expected JSON object response");
    return { status: res.status, json: parsed };
  }

  beforeEach(() => {
    db = createFullTestDb();
    ({ dir: root, io: trustIo } = mcpTrustFixture("qfjq3-pi-surge"));
    specDir = join(root, "spec");
    specPath = join(specDir, "rig.yaml");
    tmuxCalls = [];
    writeSpec({ implRuntime: "pi", implEnv: ["TYPESAFE_API_KEY"], implLinkModels: false, qaRuntime: "agy" });
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves env-passthrough refusal order before seat lookup or spec reads", async () => {
    const setup = makeApp();
    const url = `/api/seat/set-env-passthrough/${encodeURIComponent("missing@eztrack")}`;
    const noActor = await postJson(setup.app, url, { envPassthrough: ["PATH"] });
    expect(noActor.json).toMatchObject({ ok: false, code: "missing_actor" });
    const noReason = await postJson(setup.app, url, { operator: "operator", envPassthrough: ["PATH"] });
    expect(noReason.json).toMatchObject({ ok: false, code: "missing_reason" });
    const badPath = await postJson(setup.app, url, { operator: "operator", reason: "test", specFile: "relative.yaml", envPassthrough: ["PATH"] });
    expect(badPath.json).toMatchObject({ ok: false, code: "env_passthrough_invalid_spec_file" });
    const badName = await postJson(setup.app, url, { operator: "operator", reason: "test", envPassthrough: ["PATH"] });
    expect(badName.json).toMatchObject({ ok: false, code: "invalid_env_passthrough" });
    const missingSeat = await postJson(setup.app, url, { operator: "operator", reason: "test", envPassthrough: ["SAFE_NAME"] });
    expect(missingSeat.json).toMatchObject({ ok: false, code: "seat_not_found" });
  });

  it("Pi surge seat (build-impl3@eztrack) inherits env_passthrough via apply-spec without overwriting per-seat Pi fields", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("eztrack");
    setup.rigRepo.setRigSpecSource(rig.id, specPath);
    const cwd = join(root, "ws-build-impl3");
    mkdirSync(cwd, { recursive: true });
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl3"), {
      runtime: "pi",
      cwd,
      agentRef: "local:agents/engineer",
      profile: "default",
      piLinkOperatorModels: true,
    });
    const seatRef = "build-impl3@eztrack";
    setup.sessionRegistry.registerSession(node.id, mintSessionName(seatRef));

    // Dry run: shows env_passthrough diff, writes nothing.
    const dry = await postJson(setup.app, `/api/seat/apply-spec/${encodeURIComponent(seatRef)}`, { yes: false });
    expect(dry.status).toBe(200);
    expect(dry.json).toMatchObject({
      ok: true,
      dryRun: true,
      written: false,
      changed: true,
      surgeOf: "build.impl",
      envAdded: ["TYPESAFE_API_KEY"],
      envRemoved: [],
      fields: [{ field: "env_passthrough", retained: [], spec: ["TYPESAFE_API_KEY"], changed: true }],
    });
    expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual([]);

    // Apply: writes env_passthrough, leaves surge seat's own pi.link_operator_models=true intact.
    const applied = await postJson(setup.app, `/api/seat/apply-spec/${encodeURIComponent(seatRef)}`, {
      yes: true,
      operator: "exec-cos@eztrack",
      reason: "qfjq.3 surge inherit",
    });
    expect(applied.status).toBe(200);
    expect(applied.json).toMatchObject({
      ok: true,
      written: true,
      changed: true,
      surgeOf: "build.impl",
      envAdded: ["TYPESAFE_API_KEY"],
      envRemoved: [],
    });
    expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual(["TYPESAFE_API_KEY"]);
    expect(setup.rigRepo.getNodeLinkOperatorModels(node.id)).toBe(true);
    expect(readEvents("node.spec_fields_applied")).toEqual([
      expect.objectContaining({
        logicalId: "build.impl3",
        surgeOf: "build.impl",
        fields: ["env_passthrough"],
        envAdded: ["TYPESAFE_API_KEY"],
        envRemoved: [],
      }),
    ]);
    expect(tmuxCalls).toEqual([]);

    // Withdrawing env_passthrough from base member clears it on the surge seat too (never retains undeclared names).
    writeSpec({ implRuntime: "pi", implEnv: [], implLinkModels: false, qaRuntime: "agy" });
    const cleared = await postJson(setup.app, `/api/seat/apply-spec/${encodeURIComponent(seatRef)}`, {
      yes: true,
      operator: "exec-cos@eztrack",
      reason: "base withdrew env_passthrough",
    });
    expect(cleared.status).toBe(200);
    expect(cleared.json).toMatchObject({ ok: true, written: true, changed: true, envAdded: [], envRemoved: ["TYPESAFE_API_KEY"] });
    expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual([]);
  });

  it("Pi surge seat whose base member declares no env_passthrough stays empty (no undeclared names)", async () => {
    writeSpec({ implRuntime: "pi", implEnv: [], qaRuntime: "agy" });
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("eztrack");
    setup.rigRepo.setRigSpecSource(rig.id, specPath);
    const cwd = join(root, "ws-build-impl2");
    mkdirSync(cwd, { recursive: true });
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl2"), {
      runtime: "pi",
      cwd,
      agentRef: "local:agents/engineer",
      profile: "default",
    });
    const seatRef = "build-impl2@eztrack";
    setup.sessionRegistry.registerSession(node.id, mintSessionName(seatRef));

    const res = await postJson(setup.app, `/api/seat/apply-spec/${encodeURIComponent(seatRef)}`, {
      yes: true,
      operator: "exec-cos@eztrack",
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, written: false, changed: false, surgeOf: "build.impl", envAdded: [], envRemoved: [] });
    expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual([]);
    expect(readEvents("node.spec_fields_applied")).toEqual([]);
  });

  it("runtime-switched Pi seat (verify-qa2@eztrack vs agy spec) keeps apply-spec refusal with guidance, and adopts env_passthrough via set-env-passthrough", async () => {
    const sentinel = "ts_live_NEVER_LOG_OR_PERSIST_VALUE_98765";
    const prior = process.env["TYPESAFE_API_KEY"];
    process.env["TYPESAFE_API_KEY"] = sentinel;
    try {
      const setup = makeApp();
      const rig = setup.rigRepo.createRig("eztrack");
      setup.rigRepo.setRigSpecSource(rig.id, specPath);
      const cwd = join(root, "ws-verify-qa2");
      mkdirSync(cwd, { recursive: true });
      const node = setup.rigRepo.addNode(rig.id, mintLogicalId("verify.qa2"), {
        runtime: "pi",
        cwd,
        agentRef: "local:agents/qa-engineer",
        profile: "default",
      });
      const seatRef = "verify-qa2@eztrack";
      setup.sessionRegistry.registerSession(node.id, mintSessionName(seatRef));

      // apply-spec still refuses runtime mismatch and points to set-env-passthrough.
      const mismatch = await postJson(setup.app, `/api/seat/apply-spec/${encodeURIComponent(seatRef)}`, {
        yes: true,
        operator: "exec-cos@eztrack",
      });
      expect(mismatch.status).toBe(409);
      expect(mismatch.json).toMatchObject({ ok: false, code: "apply_spec_runtime_mismatch" });
      expect(String(mismatch.json["message"])).toContain("rig seat set-env-passthrough");

      // set-env-passthrough writes TYPESAFE_API_KEY atomically, names only, never values, never touches tmux.
      const setRes = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent(seatRef)}`, {
        envPassthrough: ["TYPESAFE_API_KEY"],
        reason: "qfjq.3 enable Jev on Pi reviewer",
        operator: "exec-cos@eztrack",
      });
      expect(setRes.status).toBe(200);
      expect(setRes.json).toMatchObject({
        ok: true,
        from: [],
        to: ["TYPESAFE_API_KEY"],
        added: ["TYPESAFE_API_KEY"],
        removed: [],
        changed: true,
      });
      expect(JSON.stringify(setRes.json)).not.toContain(sentinel);
      expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual(["TYPESAFE_API_KEY"]);
      const events = readEvents("node.env_passthrough_changed");
      expect(events).toEqual([
        expect.objectContaining({
          logicalId: "verify.qa2",
          from: [],
          to: ["TYPESAFE_API_KEY"],
          added: ["TYPESAFE_API_KEY"],
          removed: [],
          reason: "qfjq.3 enable Jev on Pi reviewer",
          actor: "exec-cos@eztrack",
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain(sentinel);
      const rawRow = db.prepare("SELECT env_passthrough FROM nodes WHERE id = ?").get(node.id) as { env_passthrough: string | null };
      expect(rawRow.env_passthrough).toBe('["TYPESAFE_API_KEY"]');
      expect(rawRow.env_passthrough).not.toContain(sentinel);

      // Idempotent repeat writes no second event.
      const repeat = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent(seatRef)}`, {
        envPassthrough: ["TYPESAFE_API_KEY"],
        reason: "repeat",
        operator: "exec-cos@eztrack",
      });
      expect(repeat.status).toBe(200);
      expect(repeat.json).toMatchObject({ ok: true, changed: false });
      expect(readEvents("node.env_passthrough_changed")).toHaveLength(1);

      // --clear removes all names (NULL in DB).
      const cleared = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent(seatRef)}`, {
        clear: true,
        reason: "clear env passthrough",
        operator: "exec-cos@eztrack",
      });
      expect(cleared.status).toBe(200);
      expect(cleared.json).toMatchObject({ ok: true, from: ["TYPESAFE_API_KEY"], to: [], removed: ["TYPESAFE_API_KEY"], changed: true });
      expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual([]);
      const clearedRow = db.prepare("SELECT env_passthrough FROM nodes WHERE id = ?").get(node.id) as { env_passthrough: string | null };
      expect(clearedRow.env_passthrough).toBeNull();
      expect(tmuxCalls).toEqual([]);
    } finally {
      if (prior === undefined) delete process.env["TYPESAFE_API_KEY"];
      else process.env["TYPESAFE_API_KEY"] = prior;
    }
  });

  it("set-env-passthrough enforces BR-3 refusal list, non-Pi runtime refusal, and audit requirements (fail closed)", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("eztrack");
    const piCwd = join(root, "ws-pi");
    const agyCwd = join(root, "ws-agy");
    mkdirSync(piCwd, { recursive: true });
    mkdirSync(agyCwd, { recursive: true });
    const piNode = setup.rigRepo.addNode(rig.id, mintLogicalId("verify.qa2"), { runtime: "pi", cwd: piCwd });
    const agyNode = setup.rigRepo.addNode(rig.id, mintLogicalId("verify.qa"), { runtime: "agy", cwd: agyCwd });
    setup.sessionRegistry.registerSession(piNode.id, mintSessionName("verify-qa2@eztrack"));
    setup.sessionRegistry.registerSession(agyNode.id, mintSessionName("verify-qa@eztrack"));

    // Non-Pi runtime refused (HTTP 409).
    const nonPi = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa@eztrack")}`, {
      envPassthrough: ["TYPESAFE_API_KEY"],
      reason: "should fail on agy",
      operator: "exec-cos@eztrack",
    });
    expect(nonPi.status).toBe(409);
    expect(nonPi.json).toMatchObject({ ok: false, code: "env_passthrough_unsupported_runtime" });

    // Every BR-3 refused class rejected (HTTP 400, zero writes, zero events).
    for (const badName of [
      "PATH",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "OPENRIG_SESSION_NAME",
      "RIGGED_NODE_ID",
      "PI_CODING_AGENT_DIR",
      "NODE_OPTIONS",
      "PYTHONPATH",
      "TYPESAFE_API_KEY=ts_live_secret",
      "lowercase_var",
      "",
    ]) {
      const res = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
        envPassthrough: [badName],
        reason: "br3 refusal probe",
        operator: "exec-cos@eztrack",
      });
      expect(res.status, `expected 400 for ${badName}`).toBe(400);
      expect(res.json).toMatchObject({ ok: false, code: "invalid_env_passthrough" });
    }

    // Conflict (clear + env), duplicate, empty without clear, > max, missing reason, missing actor.
    const conflict = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
      envPassthrough: ["TYPESAFE_API_KEY"],
      clear: true,
      reason: "conflict",
      operator: "exec-cos@eztrack",
    });
    expect(conflict.status).toBe(400);
    expect(conflict.json).toMatchObject({ ok: false, code: "env_passthrough_conflict" });

    const dup = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
      envPassthrough: ["TYPESAFE_API_KEY", "TYPESAFE_API_KEY"],
      reason: "dup",
      operator: "exec-cos@eztrack",
    });
    expect(dup.status).toBe(400);
    expect(dup.json).toMatchObject({ ok: false, code: "invalid_env_passthrough" });

    const tooMany = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
      envPassthrough: Array.from({ length: PI_ENV_PASSTHROUGH_MAX + 1 }, (_, i) => `VAR_${String(i)}`),
      reason: "too many",
      operator: "exec-cos@eztrack",
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json).toMatchObject({ ok: false, code: "invalid_env_passthrough" });

    const noReason = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
      envPassthrough: ["TYPESAFE_API_KEY"],
      reason: "   ",
      operator: "exec-cos@eztrack",
    });
    expect(noReason.status).toBe(400);
    expect(noReason.json).toMatchObject({ ok: false, code: "missing_reason" });

    const noActor = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
      envPassthrough: ["TYPESAFE_API_KEY"],
      reason: "missing actor",
    });
    expect(noActor.status).toBe(400);
    expect(noActor.json).toMatchObject({ ok: false, code: "missing_actor" });

    expect(setup.rigRepo.getNodeEnvPassthrough(piNode.id)).toEqual([]);
    expect(readEvents("node.env_passthrough_changed")).toEqual([]);
  });

  it("pins pure domain helpers diffRetainedPiEnvPassthrough and validateSeatEnvPassthroughNames", () => {
    expect(diffRetainedPiEnvPassthrough([], ["TYPESAFE_API_KEY"])).toEqual({
      field: "env_passthrough",
      retained: [],
      spec: ["TYPESAFE_API_KEY"],
      changed: true,
    });
    expect(diffRetainedPiEnvPassthrough(["TYPESAFE_API_KEY"], ["TYPESAFE_API_KEY"]).changed).toBe(false);
    expect(validateSeatEnvPassthroughNames(["TYPESAFE_API_KEY"], { clear: false })).toEqual({ ok: true, names: ["TYPESAFE_API_KEY"] });
    expect(validateSeatEnvPassthroughNames([], { clear: true })).toEqual({ ok: true, names: [] });
    expect(validateSeatEnvPassthroughNames([], { clear: false }).ok).toBe(false);
    expect(validateSeatEnvPassthroughNames(["PATH"], { clear: false }).ok).toBe(false);
    const mockSpec = {
      pods: [
        { id: "build", label: "B", edges: [], members: [
          { id: "impl", runtime: "pi" as const, envPassthrough: ["TYPESAFE_API_KEY"] },
          { id: "other", runtime: "pi" as const, envPassthrough: ["CUSTOM_ONLY"] },
        ] },
        { id: "verify", label: "V", edges: [], members: [
          { id: "qa", runtime: "agy" as const },
        ] },
      ],
    };
    expect(allowedSeatEnvPassthroughNames(mockSpec, must(must(mockSpec.pods[0]).members[0]))).toEqual({
      scope: "member",
      names: ["TYPESAFE_API_KEY"],
    });
    expect(allowedSeatEnvPassthroughNames(mockSpec, must(must(mockSpec.pods[1]).members[0]))).toEqual({
      scope: "rig_pi_union",
      names: ["CUSTOM_ONLY", "TYPESAFE_API_KEY"],
    });
    expect(checkSeatEnvPassthroughAllowed(["TYPESAFE_API_KEY"], ["TYPESAFE_API_KEY"])).toEqual({ ok: true });
    expect(checkSeatEnvPassthroughAllowed(["TYPESAFE_API_KEY", "OPENAI_API_KEY"], ["TYPESAFE_API_KEY"])).toEqual({
      ok: false,
      disallowed: ["OPENAI_API_KEY"],
    });
  });

  it("F1: set-env-passthrough bounds Pi-member seats to their own member's list and runtime-switched seats to the rig's Pi-member union (never values)", async () => {
    const sentinel = "ts_live_NEVER_IN_REFUSAL_MSG_12345";
    const prior = process.env["OPENAI_API_KEY"];
    process.env["OPENAI_API_KEY"] = sentinel;
    try {
      // Spec has two Pi members with distinct lists (build.impl: TYPESAFE_API_KEY, build.extra: EXTRA_FLAG) and agy verify.qa.
      for (const role of ["engineer", "qa-engineer"]) {
        const agentDir = join(specDir, "agents", role);
        mkdirSync(join(agentDir, "guidance"), { recursive: true });
        writeFileSync(
          join(agentDir, "agent.yaml"),
          `name: ${role}\nversion: "1.0.0"\nprofiles:\n  default:\n    uses: {}\nstartup:\n  files:\n    - path: guidance/role.md\n      delivery_hint: guidance_merge\n      required: true\n  actions: []\n`,
        );
        writeFileSync(join(agentDir, "guidance", "role.md"), `# ${role}\n`);
      }
      writeFileSync(
        specPath,
        `version: "0.2"\nname: eztrack\npods:\n  - id: build\n    label: Build\n    members:\n      - id: impl\n        runtime: pi\n        agent_ref: local:agents/engineer\n        profile: default\n        cwd: .\n        env_passthrough: [TYPESAFE_API_KEY]\n      - id: extra\n        runtime: pi\n        agent_ref: local:agents/engineer\n        profile: default\n        cwd: .\n        env_passthrough: [EXTRA_FLAG]\n  - id: verify\n    label: Verify\n    members:\n      - id: qa\n        runtime: agy\n        agent_ref: local:agents/qa-engineer\n        profile: default\n        cwd: .\n`,
      );

      const setup = makeApp();
      const rig = setup.rigRepo.createRig("eztrack");
      setup.rigRepo.setRigSpecSource(rig.id, specPath);
      const cwdBase = join(root, "ws-f1-impl");
      const cwdSurge = join(root, "ws-f1-impl3");
      const cwdSwitched = join(root, "ws-f1-qa2");
      for (const d of [cwdBase, cwdSurge, cwdSwitched]) mkdirSync(d, { recursive: true });

      const baseNode = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi", cwd: cwdBase, agentRef: "local:agents/engineer", profile: "default" });
      const surgeNode = setup.rigRepo.addNode(rig.id, mintLogicalId("build.impl3"), { runtime: "pi", cwd: cwdSurge, agentRef: "local:agents/engineer", profile: "default" });
      const switchedNode = setup.rigRepo.addNode(rig.id, mintLogicalId("verify.qa2"), { runtime: "pi", cwd: cwdSwitched, agentRef: "local:agents/qa-engineer", profile: "default" });
      setup.sessionRegistry.registerSession(baseNode.id, mintSessionName("build-impl@eztrack"));
      setup.sessionRegistry.registerSession(surgeNode.id, mintSessionName("build-impl3@eztrack"));
      setup.sessionRegistry.registerSession(switchedNode.id, mintSessionName("verify-qa2@eztrack"));

      // Base Pi seat & surge Pi seat: refused both undeclared OPENAI_API_KEY and sibling Pi member's EXTRA_FLAG.
      for (const seatRef of ["build-impl@eztrack", "build-impl3@eztrack"]) {
        for (const bad of [["TYPESAFE_API_KEY", "OPENAI_API_KEY"], ["EXTRA_FLAG"]]) {
          const refused = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent(seatRef)}`, {
            envPassthrough: bad,
            reason: "should refuse undeclared",
            operator: "exec-cos@eztrack",
          });
          expect(refused.status, `${seatRef} with ${bad.join(",")}`).toBe(409);
          expect(refused.json).toMatchObject({ ok: false, code: "env_passthrough_undeclared" });
          expect(String(refused.json["message"])).toContain("[TYPESAFE_API_KEY]");
          expect(JSON.stringify(refused.json)).not.toContain(sentinel);
        }
      }
      expect(setup.rigRepo.getNodeEnvPassthrough(baseNode.id)).toEqual([]);
      expect(setup.rigRepo.getNodeEnvPassthrough(surgeNode.id)).toEqual([]);

      // Runtime-switched Pi seat (verify-qa2@eztrack): refused OPENAI_API_KEY (lists union [EXTRA_FLAG, TYPESAFE_API_KEY]),
      // accepted subset of the rig's Pi-member union ([TYPESAFE_API_KEY, EXTRA_FLAG]).
      const switchedRefused = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
        envPassthrough: ["TYPESAFE_API_KEY", "OPENAI_API_KEY"],
        reason: "should refuse outside rig pi union",
        operator: "exec-cos@eztrack",
      });
      expect(switchedRefused.status).toBe(409);
      expect(switchedRefused.json).toMatchObject({ ok: false, code: "env_passthrough_undeclared" });
      expect(String(switchedRefused.json["message"])).toContain("[EXTRA_FLAG, TYPESAFE_API_KEY]");
      expect(JSON.stringify(switchedRefused.json)).not.toContain(sentinel);
      expect(setup.rigRepo.getNodeEnvPassthrough(switchedNode.id)).toEqual([]);

      const switchedOk = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("verify-qa2@eztrack")}`, {
        envPassthrough: ["TYPESAFE_API_KEY", "EXTRA_FLAG"],
        reason: "within rig pi union",
        operator: "exec-cos@eztrack",
      });
      expect(switchedOk.status).toBe(200);
      expect(setup.rigRepo.getNodeEnvPassthrough(switchedNode.id)).toEqual(["TYPESAFE_API_KEY", "EXTRA_FLAG"]);

      // Unrecorded spec source fails closed when setting non-empty names.
      const noSpecRig = setup.rigRepo.createRig("nospec");
      const noSpecCwd = join(root, "ws-nospec");
      mkdirSync(noSpecCwd, { recursive: true });
      const noSpecNode = setup.rigRepo.addNode(noSpecRig.id, mintLogicalId("build.impl"), { runtime: "pi", cwd: noSpecCwd });
      setup.sessionRegistry.registerSession(noSpecNode.id, mintSessionName("build-impl@nospec"));
      const noSpecRes = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent("build-impl@nospec")}`, {
        envPassthrough: ["TYPESAFE_API_KEY"],
        reason: "no spec recorded",
        operator: "exec-cos@nospec",
      });
      expect(noSpecRes.status).toBe(409);
      expect(noSpecRes.json).toMatchObject({ ok: false, code: "env_passthrough_spec_unavailable" });
      expect(setup.rigRepo.getNodeEnvPassthrough(noSpecNode.id)).toEqual([]);
    } finally {
      if (prior === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prior;
    }
  });
});
