// workspaces-j6qm U2: behavioral verification that every daemon spec reader resolves
// rig.yaml `hosts:` overlays via `resolveRigSpecForHost`, exposes `hostOverlay`, preserves
// runtime-mismatch safety, and fails closed on `spec_host_ambiguous`.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { readDeclaredMcpServer, readTrustedSeatSpec } from "../src/domain/seat-mcp-servers.js";
import { rigPreflight } from "../src/domain/rigspec-preflight.js";
import { resolveRigSpecForHost } from "../src/domain/rigspec-schema.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import type { SpecHostSelector } from "../src/domain/rigspec-host-overlay.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { NodeSettingsFile } from "../src/adapters/node-settings-file.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { startupRevision } from "../src/adapters/sqlite-seat-consent-reader.js";
import { createDaemon } from "../src/startup.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { must } from "./helpers/must.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("workspaces-j6qm.2: daemon spec readers resolve hosts: overlays via resolveRigSpecForHost", () => {
  let db: Database.Database;
  let root: string;
  let trustIo: PathJudgeIo;
  let specDir: string;
  let specPath: string;
  let seatCwd: string;

  const readyAdapter = (runtime: string): RuntimeAdapter => ({
    runtime,
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
    launchHarness: () => Promise.resolve({ ok: true }),
    checkReady: () => Promise.resolve({ ready: true }),
  });

  function writeOverlayRigSpec(extraHostsYaml = ""): void {
    for (const agent of ["operator", "worker"]) {
      const agentDir = join(specDir, "agents", agent);
      mkdirSync(join(agentDir, "guidance"), { recursive: true });
      writeFileSync(
        join(agentDir, "agent.yaml"),
        `name: ${agent}\nversion: "1.0.0"\nprofiles:\n  default:\n    uses: {}\nstartup:\n  files:\n    - path: guidance/role.md\n      delivery_hint: guidance_merge\n      required: true\n  actions: []\n`,
      );
      writeFileSync(join(agentDir, "guidance", "role.md"), `# ${agent} role\n`);
    }
    writeFileSync(
      specPath,
      `version: "0.2"
name: kernel
pods:
  - id: operator
    label: Operator
    members:
      - id: agent
        runtime: agy
        agent_ref: local:agents/operator
        profile: default
        cwd: .
  - id: queue
    label: Queue
    members:
      - id: worker
        runtime: agy
        agent_ref: local:agents/worker
        profile: default
        cwd: .
hosts:
  stu:
    members:
      operator.agent:
        runtime: pi
        model: gemini-app/gemini-neon
        env_passthrough:
          - OPENAI_API_KEY
        pi:
          link_operator_models: true
      queue.worker:
        runtime: pi
        model: gemini-app/gemini-neon
${extraHostsYaml}`,
    );
  }

  function makeApp(selector: () => SpecHostSelector) {
    const strictTmux = new TmuxAdapter(() => Promise.resolve(""));
    return createTestApp(db, {
      tmux: strictTmux,
      adapters: { agy: readyAdapter("agy"), pi: readyAdapter("pi") },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        specHostSelector: selector,
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir],
        },
      },
    });
  }

  beforeEach(() => {
    db = createFullTestDb();
    const fixture = mcpTrustFixture("j6qm-u2");
    root = fixture.dir;
    trustIo = fixture.io;
    specDir = join(root, "rigs", "kernel");
    mkdirSync(specDir, { recursive: true });
    chmodSync(join(root, "rigs"), 0o755);
    chmodSync(specDir, 0o755);
    seatCwd = join(root, "ws-seat");
    mkdirSync(seatCwd, { recursive: true });
    specPath = join(specDir, "rig.yaml");
    writeOverlayRigSpec(`  sparky:
    members:
      operator.agent:
        runtime: agy
`);
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("readTrustedSeatSpec resolves hosts.stu to pi + effective raw member, leaves unmatched host on base agy, and fails closed on ambiguity", () => {
    const stuRead = readTrustedSeatSpec({
      specSource: specPath,
      rigName: "kernel",
      node: { logicalId: mintLogicalId("operator.agent"), cwd: seatCwd },
      purpose: "applying seat fields",
      trustedSpecRoots: [specDir],
      io: trustIo,
      recordedExactDepthRoot: testSharedDocsRigsRoot,
      hostSelector: { hostName: "stu", selfHostId: "host-abc12345" },
    });
    expect(stuRead.ok).toBe(true);
    if (!stuRead.ok) return;
    expect(stuRead.matchedHost).toBe("stu");
    expect(stuRead.member?.runtime).toBe("pi");
    expect(stuRead.member?.model).toBe("gemini-app/gemini-neon");
    expect(stuRead.member?.envPassthrough).toEqual(["OPENAI_API_KEY"]);
    expect(stuRead.member?.piLinkOperatorModels).toBe(true);
    // `raw` must carry the effective host-resolved member so callers like apply-spec and relaunch_checks inspect the overlay.
    const rawPods = stuRead.raw["pods"];
    expect(Array.isArray(rawPods)).toBe(true);
    const firstPod: unknown = Array.isArray(rawPods) ? Array.from<unknown>(rawPods)[0] : undefined;
    const firstMembers = isRecord(firstPod) ? firstPod["members"] : undefined;
    const rawOp: unknown = Array.isArray(firstMembers) ? Array.from<unknown>(firstMembers)[0] : undefined;
    expect(isRecord(rawOp) && rawOp["runtime"]).toBe("pi");
    expect(isRecord(rawOp) && isRecord(rawOp["pi"]) && rawOp["pi"]["link_operator_models"]).toBe(true);

    // readDeclaredMcpServer reads MCP servers declared inside hosts.stu-mcp, and sees undeclared on an unmatched host.
    const mcpSpecPath = join(specDir, "mcp-rig.yaml");
    const trueBin = existsSync("/bin/true") ? "/bin/true" : "/usr/bin/true";
    writeFileSync(
      mcpSpecPath,
      `${readFileSync(specPath, "utf-8")}  stu-mcp:
    members:
      operator.agent:
        runtime: claude-code
        mcp_servers:
          docs:
            command: ${trueBin}
            enabled_tools:
              - search
`,
    );
    const stuMcp = readDeclaredMcpServer({
      specSource: mcpSpecPath,
      rigName: "kernel",
      server: "docs",
      node: { logicalId: mintLogicalId("operator.agent"), runtime: "claude-code", agentRef: "local:agents/operator", profile: "default", cwd: seatCwd },
      clock: { now: () => instantOf(new Date("2026-12-06T23:00:00Z")) },
      trustedSpecRoots: [specDir],
      io: trustIo,
      recordedExactDepthRoot: testSharedDocsRigsRoot,
      hostSelector: { hostName: "stu-mcp", selfHostId: "host-abc12345" },
    });
    expect(stuMcp.ok).toBe(true);

    const unmatchedMcp = readDeclaredMcpServer({
      specSource: mcpSpecPath,
      rigName: "kernel",
      server: "docs",
      node: { logicalId: mintLogicalId("operator.agent"), runtime: "agy", agentRef: "local:agents/operator", profile: "default", cwd: seatCwd },
      clock: { now: () => instantOf(new Date("2026-12-06T23:00:00Z")) },
      trustedSpecRoots: [specDir],
      io: trustIo,
      recordedExactDepthRoot: testSharedDocsRigsRoot,
      hostSelector: { hostName: "localhost", selfHostId: "host-e7df0828" },
    });
    expect(unmatchedMcp.ok).toBe(false);
    if (!unmatchedMcp.ok) {
      expect(unmatchedMcp.code).toBe("mcp_server_undeclared");
    }

    const unmatchedRead = readTrustedSeatSpec({
      specSource: specPath,
      rigName: "kernel",
      node: { logicalId: mintLogicalId("operator.agent"), cwd: seatCwd },
      purpose: "applying seat fields",
      trustedSpecRoots: [specDir],
      io: trustIo,
      recordedExactDepthRoot: testSharedDocsRigsRoot,
      hostSelector: { hostName: "localhost", selfHostId: "host-e7df0828" },
    });
    expect(unmatchedRead.ok).toBe(true);
    if (!unmatchedRead.ok) return;
    expect(unmatchedRead.matchedHost).toBeNull();
    expect(unmatchedRead.member?.runtime).toBe("agy");

    const ambiguousRead = readTrustedSeatSpec({
      specSource: specPath,
      rigName: "kernel",
      node: { logicalId: mintLogicalId("operator.agent"), cwd: seatCwd },
      purpose: "applying seat fields",
      trustedSpecRoots: [specDir],
      io: trustIo,
      recordedExactDepthRoot: testSharedDocsRigsRoot,
      hostSelector: { hostName: "stu", selfHostId: "sparky" },
    });
    expect(ambiguousRead.ok).toBe(false);
    if (ambiguousRead.ok) return;
    expect(ambiguousRead.kind).toBe("host_ambiguous");
    expect(ambiguousRead.message).toContain("stu");
    expect(ambiguousRead.message).toContain("sparky");

    const ambiguousMcp = readDeclaredMcpServer({
      specSource: specPath,
      rigName: "kernel",
      server: "docs",
      node: { logicalId: mintLogicalId("operator.agent"), runtime: "pi", agentRef: "local:agents/operator", profile: "default", cwd: seatCwd },
      clock: { now: () => instantOf(new Date("2026-12-06T23:00:00Z")) },
      trustedSpecRoots: [specDir],
      io: trustIo,
      recordedExactDepthRoot: testSharedDocsRigsRoot,
      hostSelector: { hostName: "stu", selfHostId: "sparky" },
    });
    expect(ambiguousMcp.ok).toBe(false);
    if (ambiguousMcp.ok) return;
    expect(ambiguousMcp.code).toBe("mcp_spec_host_ambiguous");
  });

  it("apply-spec dry-run & write resolve hosts.stu (hostOverlay='stu', clears runtime mismatch), keep mismatch on unmatched host, and refuse ambiguity", async () => {
    const stuApp = makeApp(() => ({ hostName: "stu", selfHostId: "host-abc12345" }));
    const rig = stuApp.rigRepo.createRig("kernel");
    stuApp.rigRepo.setRigSpecSource(rig.id, specPath);
    const node = stuApp.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), {
      runtime: "pi",
      cwd: seatCwd,
      agentRef: "local:agents/operator",
      profile: "default",
    });
    stuApp.sessionRegistry.registerSession(node.id, mintSessionName("operator-agent@kernel"));

    // Dry-run on stu: Pi seat matches hosts.stu (no apply_spec_runtime_mismatch!), reports hostOverlay: "stu", diffs Pi env_passthrough.
    const dryRes = await stuApp.app.request(`/api/seat/apply-spec/${encodeURIComponent("operator-agent@kernel")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ yes: false }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson: unknown = await dryRes.json();
    expect(isRecord(dryJson)).toBe(true);
    if (!isRecord(dryJson)) return;
    expect(dryJson["ok"]).toBe(true);
    expect(dryJson["hostOverlay"]).toBe("stu");
    expect(dryJson["changed"]).toBe(true);
    expect(dryJson["envAdded"]).toEqual(["OPENAI_API_KEY"]);

    // Write on stu: applies Pi env_passthrough cleanly and reports hostOverlay: "stu".
    const writeRes = await stuApp.app.request(`/api/seat/apply-spec/${encodeURIComponent("operator-agent@kernel")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ yes: true, operator: "jim@stu", reason: "sync stu pi overlay" }),
    });
    expect(writeRes.status).toBe(200);
    const writeJson: unknown = await writeRes.json();
    expect(isRecord(writeJson)).toBe(true);
    if (!isRecord(writeJson)) return;
    expect(writeJson["ok"]).toBe(true);
    expect(writeJson["written"]).toBe(true);
    expect(writeJson["hostOverlay"]).toBe("stu");
    expect(stuApp.rigRepo.getNodeEnvPassthrough(node.id)).toEqual(["OPENAI_API_KEY"]);
    expect(stuApp.rigRepo.getNodeLinkOperatorModels(node.id)).toBe(true);

    // Unmatched host (Sparky): same Pi seat is STILL refused with apply_spec_runtime_mismatch (base says agy).
    const sparkyApp = makeApp(() => ({ hostName: "localhost", selfHostId: "host-e7df0828" }));
    const mismatchRes = await sparkyApp.app.request(`/api/seat/apply-spec/${encodeURIComponent("operator-agent@kernel")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ yes: false }),
    });
    expect(mismatchRes.status).toBe(409);
    const mismatchJson: unknown = await mismatchRes.json();
    expect(isRecord(mismatchJson) && mismatchJson["code"]).toBe("apply_spec_runtime_mismatch");

    // Ambiguous host selector fails closed with apply_spec_host_ambiguous (HTTP 409).
    const ambigApp = makeApp(() => ({ hostName: "stu", selfHostId: "sparky" }));
    const ambigRes = await ambigApp.app.request(`/api/seat/apply-spec/${encodeURIComponent("operator-agent@kernel")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ yes: false }),
    });
    expect(ambigRes.status).toBe(409);
    const ambigJson: unknown = await ambigRes.json();
    expect(isRecord(ambigJson) && ambigJson["code"]).toBe("apply_spec_host_ambiguous");
  });

  it("RigSpecSourceService show & set expose hostOverlay, eliminate false runtime warnings on stu, and fail closed on ambiguity", async () => {
    const stuApp = makeApp(() => ({ hostName: "stu", selfHostId: "host-abc12345" }));
    const rig = stuApp.rigRepo.createRig("kernel");
    stuApp.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), {
      runtime: "pi",
      cwd: seatCwd,
      agentRef: "local:agents/operator",
      profile: "default",
    });
    stuApp.rigRepo.addNode(rig.id, mintLogicalId("queue.worker"), {
      runtime: "pi",
      cwd: seatCwd,
      agentRef: "local:agents/worker",
      profile: "default",
    });

    // POST spec-source on stu: zero false runtime warnings + hostOverlay: "stu".
    const setRes = await stuApp.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: specPath, operator: "jim@stu" }),
    });
    expect(setRes.status).toBe(200);
    const setJson: unknown = await setRes.json();
    expect(isRecord(setJson)).toBe(true);
    if (!isRecord(setJson)) return;
    expect(setJson["ok"]).toBe(true);
    expect(setJson["warnings"]).toEqual([]);
    expect(setJson["hostOverlay"]).toBe("stu");

    // GET spec-source show on stu: hostOverlay: "stu", unavailable: null.
    const showStu = await stuApp.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`);
    expect(showStu.status).toBe(200);
    const showStuJson: unknown = await showStu.json();
    expect(isRecord(showStuJson)).toBe(true);
    if (!isRecord(showStuJson)) return;
    expect(showStuJson["hostOverlay"]).toBe("stu");
    expect(showStuJson["unavailable"]).toBeNull();

    // GET spec-source show on unmatched host: hostOverlay: null.
    const sparkyApp = makeApp(() => ({ hostName: "localhost", selfHostId: "host-e7df0828" }));
    const showSparky = await sparkyApp.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`);
    expect(showSparky.status).toBe(200);
    const showSparkyJson: unknown = await showSparky.json();
    expect(isRecord(showSparkyJson)).toBe(true);
    if (!isRecord(showSparkyJson)) return;
    expect(showSparkyJson["hostOverlay"]).toBeNull();

    // Ambiguous selector: show marks unavailable + hostOverlay null; set refuses with spec_host_ambiguous (409).
    const ambigApp = makeApp(() => ({ hostName: "stu", selfHostId: "sparky" }));
    const showAmbig = await ambigApp.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`);
    expect(showAmbig.status).toBe(200);
    const showAmbigJson: unknown = await showAmbig.json();
    expect(isRecord(showAmbigJson)).toBe(true);
    if (!isRecord(showAmbigJson)) return;
    expect(showAmbigJson["hostOverlay"]).toBeNull();
    expect(String(showAmbigJson["unavailable"])).toContain("Ambiguous");

    const setAmbig = await ambigApp.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: specPath, operator: "jim@stu" }),
    });
    expect(setAmbig.status).toBe(409);
    const setAmbigJson: unknown = await setAmbig.json();
    expect(isRecord(setAmbigJson) && setAmbigJson["code"]).toBe("spec_host_ambiguous");
  });

  it("PodRigInstantiator readSeatStartupFromSpec & materialize resolve hosts.stu to pi and fail closed on ambiguity", async () => {
    const stuApp = makeApp(() => ({ hostName: "stu", selfHostId: "host-abc12345" }));
    const yaml = readFileSync(specPath, "utf-8");

    // Materialize on stu creates Pi nodes with model gemini-app/gemini-neon from the base-agy spec.
    const matStu = await stuApp.podInstantiator.materialize(yaml, specDir, { cwdOverride: seatCwd });
    expect(matStu.ok).toBe(true);
    if (!matStu.ok) return;
    const materializedRig = stuApp.rigRepo.getRig(matStu.result.rigId);
    expect(materializedRig).not.toBeNull();
    if (!materializedRig) return;
    const opNode = materializedRig.nodes.find((n) => n.logicalId === "operator.agent");
    expect(opNode?.runtime).toBe("pi");
    expect(opNode?.model).toBe("gemini-app/gemini-neon");
    expect(stuApp.rigRepo.getNodeEnvPassthrough(must(opNode).id)).toEqual(["OPENAI_API_KEY"]);

    // readSeatStartupFromSpec on stu: Pi node matches hosts.stu -> kind: "spec" (no startup_source_changed!).
    stuApp.rigRepo.setRigSpecSource(materializedRig.rig.id, specPath);
    const piAdapter = readyAdapter("pi");
    const stuStartup = await stuApp.podInstantiator.readSeatStartupFromSpec({
      rigId: materializedRig.rig.id,
      nodeId: must(opNode).id,
      adapter: piAdapter,
      sessionName: "operator-agent@kernel",
    });
    expect(stuStartup.kind).toBe("spec");

    // Same Pi node read on unmatched host (Sparky): base says agy -> refused with startup_source_changed!
    const sparkyApp = makeApp(() => ({ hostName: "localhost", selfHostId: "host-e7df0828" }));
    const sparkyStartup = await sparkyApp.podInstantiator.readSeatStartupFromSpec({
      rigId: materializedRig.rig.id,
      nodeId: must(opNode).id,
      adapter: piAdapter,
      sessionName: "operator-agent@kernel",
    });
    expect(sparkyStartup.kind).toBe("refused");
    if (sparkyStartup.kind === "refused") {
      expect(sparkyStartup.code).toBe("startup_source_changed");
    }

    // Ambiguous host selector: fails closed on both readSeatStartupFromSpec and materialize.
    const ambigApp = makeApp(() => ({ hostName: "stu", selfHostId: "sparky" }));
    const ambigStartup = await ambigApp.podInstantiator.readSeatStartupFromSpec({
      rigId: materializedRig.rig.id,
      nodeId: must(opNode).id,
      adapter: piAdapter,
      sessionName: "operator-agent@kernel",
    });
    expect(ambigStartup.kind).toBe("refused");
    if (ambigStartup.kind === "refused") {
      expect(ambigStartup.code).toBe("startup_source_unavailable");
      expect(ambigStartup.message).toContain("Ambiguous");
    }

    const ambigMat = await ambigApp.podInstantiator.materialize(yaml, specDir);
    expect(ambigMat.ok).toBe(false);
    if (!ambigMat.ok) {
      expect(ambigMat.code).toBe("validation_failed");
    }
  });

  it("rigPreflight probes host-resolved runtime (pi on stu, agy on unmatched) and fails closed on ambiguity", async () => {
    const yaml = readFileSync(specPath, "utf-8");
    const probedStu: string[] = [];
    const preStu = await rigPreflight({
      host: fixedHostEnvironment(),
      rigSpecYaml: yaml,
      rigRoot: specDir,
      fsOps: lexicalAgentFs({ readFile: (p) => readFileSync(p, "utf-8"), exists: (p) => existsSync(p) }),
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS,
      hostSelector: { hostName: "stu", selfHostId: "host-abc12345" },
      probeExec: nodeRuntimeProbeExec(() => Promise.resolve("0.1.0")),
      probeSeatRuntime: (runtime) => {
        probedStu.push(runtime);
        return Promise.resolve({ path: `/usr/bin/${runtime}`, output: "0.1.0" });
      },
    });
    expect(preStu.ready).toBe(true);
    expect(probedStu).toEqual(["pi"]);

    const probedSparky: string[] = [];
    const preSparky = await rigPreflight({
      host: fixedHostEnvironment(),
      rigSpecYaml: yaml,
      rigRoot: specDir,
      fsOps: lexicalAgentFs({ readFile: (p) => readFileSync(p, "utf-8"), exists: (p) => existsSync(p) }),
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS,
      hostSelector: { hostName: "localhost", selfHostId: "host-e7df0828" },
      probeExec: nodeRuntimeProbeExec(() => Promise.resolve("0.1.0")),
      probeSeatRuntime: (runtime) => {
        probedSparky.push(runtime);
        return Promise.resolve({ path: `/usr/bin/${runtime}`, output: "0.1.0" });
      },
    });
    expect(preSparky.ready).toBe(true);
    // Base spec declares only agy members; Pi runtime probe is NOT triggered on an unmatched host.
    expect(probedSparky).toEqual([]);

    const preAmbig = await rigPreflight({
      host: fixedHostEnvironment(),
      rigSpecYaml: yaml,
      rigRoot: specDir,
      fsOps: lexicalAgentFs({ readFile: (p) => readFileSync(p, "utf-8"), exists: (p) => existsSync(p) }),
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS,
      hostSelector: { hostName: "stu", selfHostId: "sparky" },
    });
    expect(preAmbig.ready).toBe(false);
    expect(preAmbig.errors.join("\n")).toContain("stu");
    expect(preAmbig.errors.join("\n")).toContain("sparky");
  });

  it("HTTP /api/rigs/import/preflight and BootstrapOrchestrator plan thread hostSelector end-to-end and fail closed on ambiguity", async () => {
    const yaml = readFileSync(specPath, "utf-8");

    // HTTP /api/rigs/import/preflight with ambiguous selector fails closed (ready: false, names both hosts).
    const ambigApp = makeApp(() => ({ hostName: "stu", selfHostId: "sparky" }));
    const preRes = await ambigApp.app.request("/api/rigs/import/preflight", {
      method: "POST",
      headers: { "Content-Type": "text/yaml", "X-Rig-Root": specDir },
      body: yaml,
    });
    expect(preRes.status).toBe(200);
    const preJson: unknown = await preRes.json();
    expect(isRecord(preJson)).toBe(true);
    if (!isRecord(preJson)) return;
    expect(preJson["ready"]).toBe(false);
    expect(JSON.stringify(preJson["errors"])).toContain("stu");
    expect(JSON.stringify(preJson["errors"])).toContain("sparky");

    // BootstrapOrchestrator plan on stu resolves hosts.stu (reports pi members + hostOverlay: "stu").
    const stuApp = makeApp(() => ({ hostName: "stu", selfHostId: "host-abc12345" }));
    const planStu = await stuApp.bootstrapOrchestrator.bootstrap({
      sourceRef: specPath,
      mode: "plan",
      cwdOverride: seatCwd,
    });
    const resolveStage = planStu.stages.find((s) => s.stage === "resolve_spec");
    expect(resolveStage?.status).toBe("ok");
    const detail = resolveStage?.detail;
    expect(isRecord(detail)).toBe(true);
    if (isRecord(detail)) {
      expect(detail["hostOverlay"]).toBe("stu");
      expect(detail["members"]).toEqual([
        { logicalId: "operator.agent", runtime: "pi" },
        { logicalId: "queue.worker", runtime: "pi" },
      ]);
    }

    // BootstrapOrchestrator plan with ambiguous selector fails closed at resolve_spec.
    const planAmbig = await ambigApp.bootstrapOrchestrator.bootstrap({
      sourceRef: specPath,
      mode: "plan",
      cwdOverride: seatCwd,
    });
    expect(planAmbig.status).toBe("failed");
    expect(planAmbig.errors.join("\n")).toContain("stu");
    expect(planAmbig.errors.join("\n")).toContain("sparky");
  });

  it("createApp default specHostSelector reads host.name from real SettingsStore without explicit selector override", async () => {
    const configPath = join(root, "config.json");
    writeFileSync(configPath, JSON.stringify({ host: { name: "stu" } }));
    const settingsStore = new SettingsStore(new NodeSettingsFile(configPath), root, {}, NOOP_DIAGNOSTIC_SINK);
    const strictTmux = new TmuxAdapter(() => Promise.resolve(""));
    const appWithSettings = createTestApp(db, {
      tmux: strictTmux,
      adapters: { agy: readyAdapter("agy"), pi: readyAdapter("pi") },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        settingsStore,
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir],
        },
      },
    });
    const rig = appWithSettings.rigRepo.createRig("kernel");
    appWithSettings.rigRepo.setRigSpecSource(rig.id, specPath);
    const node = appWithSettings.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), {
      runtime: "pi",
      cwd: seatCwd,
      agentRef: "local:agents/operator",
      profile: "default",
    });
    appWithSettings.sessionRegistry.registerSession(node.id, mintSessionName("operator-agent@kernel"));

    const showRes = await appWithSettings.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`);
    expect(showRes.status).toBe(200);
    const showJson: unknown = await showRes.json();
    expect(isRecord(showJson) && showJson["hostOverlay"]).toBe("stu");

    const applyRes = await appWithSettings.app.request(`/api/seat/apply-spec/${encodeURIComponent("operator-agent@kernel")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ yes: false }),
    });
    expect(applyRes.status).toBe(200);
    const applyJson: unknown = await applyRes.json();
    expect(isRecord(applyJson) && applyJson["hostOverlay"]).toBe("stu");
  });

  it("N2: expansion launch applies hosts: overlay through resolveRigSpecForHost (pi launched on stu, base agy on unmatched host, ambiguous refuses)", async () => {
    const launched: { runtime: string; model?: string | undefined }[] = [];
    const trackingAdapter = (runtime: string): RuntimeAdapter => ({
      runtime,
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
      launchHarness: (ctx) => {
        launched.push({ runtime, model: ctx.model });
        return Promise.resolve({ ok: true });
      },
      checkReady: () => Promise.resolve({ ready: true }),
    });

    const strictTmux = new TmuxAdapter(() => Promise.resolve(""));
    const stuApp = createTestApp(db, {
      tmux: strictTmux,
      adapters: { agy: trackingAdapter("agy"), pi: trackingAdapter("pi") },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        specHostSelector: () => ({ hostName: "stu", selfHostId: "host-abc12345" }),
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir],
        },
      },
    });
    const rig = stuApp.rigRepo.createRig("expand-rig");

    const expandHosts = {
      stu: {
        members: {
          "extra.worker": {
            runtime: "pi",
            model: "gemini-app/gemini-neon",
          },
        },
      },
      sparky: {
        members: {
          "extra.worker": {
            runtime: "agy",
          },
        },
      },
    };
    const res = await stuApp.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/expand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rigRoot: specDir,
        task: "workspaces-j6qm.2",
        pod: {
          id: "extra",
          label: "Extra",
          members: [
            {
              id: "worker",
              runtime: "agy",
              agentRef: "local:agents/worker",
              profile: "default",
              cwd: seatCwd,
            },
          ],
          edges: [],
        },
        hosts: expandHosts,
      }),
    });
    expect(res.status).toBe(201);
    const expandedRig = stuApp.rigRepo.getRig(rig.id);
    const expandedNode = expandedRig?.nodes.find((n) => n.logicalId === "extra.worker");
    expect(expandedNode?.runtime).toBe("pi");
    expect(expandedNode?.model).toBe("gemini-app/gemini-neon");
    // Step 5 (launchValidatedSpec) MUST receive the host-resolved spec, launching pi — never raw base agy.
    expect(launched).toEqual([{ runtime: "pi", model: "gemini-app/gemini-neon" }]);

    // Unmatched host with readable host identity keeps base agy.
    const unmatchedLaunched: { runtime: string; model?: string | undefined }[] = [];
    const unmatchedAdapter = (runtime: string): RuntimeAdapter => ({
      runtime,
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
      launchHarness: (ctx) => {
        unmatchedLaunched.push({ runtime, model: ctx.model });
        return Promise.resolve({ ok: true });
      },
      checkReady: () => Promise.resolve({ ready: true }),
    });
    const unmatchedApp = createTestApp(db, {
      tmux: new TmuxAdapter(() => Promise.resolve("")),
      adapters: { agy: unmatchedAdapter("agy"), pi: unmatchedAdapter("pi") },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        specHostSelector: () => ({ hostName: "localhost", selfHostId: "host-e7df0828" }),
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir],
        },
      },
    });
    const unmatchedRig = unmatchedApp.rigRepo.createRig("expand-unmatched");
    const unmatchedRes = await unmatchedApp.app.request(`/api/rigs/${encodeURIComponent(unmatchedRig.id)}/expand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rigRoot: specDir,
        task: "workspaces-j6qm.2",
        pod: {
          id: "extra",
          label: "Extra",
          members: [
            {
              id: "worker",
              runtime: "agy",
              agentRef: "local:agents/worker",
              profile: "default",
              cwd: seatCwd,
            },
          ],
          edges: [],
        },
        hosts: expandHosts,
      }),
    });
    expect(unmatchedRes.status).toBe(201);
    expect(unmatchedLaunched).toEqual([{ runtime: "agy", model: undefined }]);

    // Ambiguous selector fails closed on expansion.
    const ambigApp = makeApp(() => ({ hostName: "stu", selfHostId: "sparky" }));
    const ambigRig = ambigApp.rigRepo.createRig("expand-ambig");
    const ambigRes = await ambigApp.app.request(`/api/rigs/${encodeURIComponent(ambigRig.id)}/expand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rigRoot: specDir,
        task: "workspaces-j6qm.2",
        pod: {
          id: "extra",
          label: "Extra",
          members: [
            {
              id: "worker",
              runtime: "agy",
              agentRef: "local:agents/worker",
              profile: "default",
              cwd: seatCwd,
            },
          ],
          edges: [],
        },
        hosts: expandHosts,
      }),
    });
    expect(ambigRes.status).toBe(400);
    const ambigBody: unknown = await ambigRes.json();
    expect(isRecord(ambigBody) && ambigBody["ok"]).toBe(false);
    expect(JSON.stringify(ambigBody)).toContain("stu");
    expect(JSON.stringify(ambigBody)).toContain("sparky");

    // E1 nit: an overlay that adds mcp_servers to an expansion member must hit the same 400 expansion refusal.
    const mcpOverlayApp = makeApp(() => ({ hostName: "stu", selfHostId: "host-e7df0828" }));
    const mcpOverlayRig = mcpOverlayApp.rigRepo.createRig("expand-mcp-overlay");
    const mcpOverlayRes = await mcpOverlayApp.app.request(`/api/rigs/${encodeURIComponent(mcpOverlayRig.id)}/expand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rigRoot: specDir,
        task: "workspaces-j6qm.2",
        pod: {
          id: "extra",
          label: "Extra",
          members: [
            {
              id: "worker",
              runtime: "codex",
              agentRef: "local:agents/worker",
              profile: "default",
              cwd: seatCwd,
            },
          ],
          edges: [],
        },
        hosts: {
          stu: {
            members: {
              "extra.worker": {
                mcp_servers: {
                  demo: {
                    command: "/usr/bin/env",
                    args: ["echo"],
                    enabled_tools: ["echo"],
                  },
                },
              },
            },
          },
        },
      }),
    });
    expect(mcpOverlayRes.status).toBe(400);
    const mcpOverlayBody: unknown = await mcpOverlayRes.json();
    expect(mcpOverlayBody).toMatchObject({
      code: "validation_failed",
      error: "mcp_servers cannot be added by expansion (member worker): declare the server in the rig's spec file, which rig seat set-mcp reads",
    });
  });

  it("H1: startup.ts createDaemon production specHostSelector uses configured host.name + selfHostId, never os.hostname()", async () => {
    const prevHostNameEnv = process.env["OPENRIG_HOST_NAME"];
    const prevSelfHostId = getSelfHostId();
    const machineHost = os.hostname();
    const configuredHost = machineHost === "j6qm-configured-host" ? "j6qm-configured-host-alt" : "j6qm-configured-host";
    const daemonDbPath = join(root, "h1-daemon.db");
    process.env["OPENRIG_HOST_NAME"] = configuredHost;
    const daemon = await createDaemon({ dbPath: daemonDbPath, tmuxExec: () => Promise.resolve("") });
    try {
      // At boot, selfHostId reconciles to configuredHost. Now switch OPENRIG_HOST_NAME to "stu":
      // startup.ts's selector reads live host.name ("stu") + boot selfHostId (configuredHost).
      process.env["OPENRIG_HOST_NAME"] = "stu";
      const ambigYaml = `version: "0.2"
name: h1-check
pods:
  - id: operator
    label: Operator
    members:
      - id: agent
        runtime: agy
        agent_ref: local:agents/operator
        profile: default
        cwd: .
hosts:
  stu:
    members:
      operator.agent:
        runtime: pi
        model: gemini-app/gemini-neon
  ${configuredHost}:
    members:
      operator.agent:
        runtime: agy
`;
      const res = await daemon.app.request("/api/rigs/import/preflight", {
        method: "POST",
        headers: { "Content-Type": "text/yaml", "X-Rig-Root": specDir },
        body: ambigYaml,
      });
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      expect(isRecord(body)).toBe(true);
      if (!isRecord(body)) return;
      // Production selector saw host.name="stu" AND selfHostId=configuredHost -> ambiguous refusal naming both.
      // A mutant returning os.hostname() for hostName misses "stu" and fails to refuse!
      expect(body["ready"]).toBe(false);
      expect(JSON.stringify(body["errors"])).toContain("stu");
      expect(JSON.stringify(body["errors"])).toContain(configuredHost);
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      if (prevHostNameEnv === undefined) delete process.env["OPENRIG_HOST_NAME"];
      else process.env["OPENRIG_HOST_NAME"] = prevHostNameEnv;
      setSelfHostId(prevSelfHostId);
    }
  });

  it("A4: kernel seat check via POST /api/startup/:rigId/:logicalId refuses ambiguous host overlay and names the ambiguity", async () => {
    const kernelSpecDir = join(root, "kernel-spec");
    mkdirSync(kernelSpecDir, { recursive: true });
    writeFileSync(join(kernelSpecDir, "rig-claude-only.yaml"), readFileSync(specPath, "utf-8"));

    const launched: string[] = [];
    const trackingAdapter = (runtime: string): RuntimeAdapter => ({
      runtime,
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
      launchHarness: () => {
        launched.push(runtime);
        return Promise.resolve({ ok: true });
      },
      checkReady: () => Promise.resolve({ ready: true }),
    });

    const strictTmux = new TmuxAdapter(() => Promise.resolve(""));
    const appSetup = createTestApp(db, {
      tmux: strictTmux,
      adapters: { agy: trackingAdapter("agy"), pi: trackingAdapter("pi") },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        specHostSelector: () => ({ hostName: "stu", selfHostId: "sparky" }),
        kernelSpecRoot: `${kernelSpecDir}/`,
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir, kernelSpecDir],
        },
      },
    });
    const rig = appSetup.rigRepo.createRig("kernel");
    const node = appSetup.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), {
      runtime: "agy",
      cwd: seatCwd,
      agentRef: "local:agents/operator",
      profile: "default",
    });
    appSetup.tmuxAdapter.probeSession = () => Promise.resolve({ state: "absent" as const });

    const res = await appSetup.app.request(`/api/startup/${encodeURIComponent(rig.id)}/operator.agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start", revision: startupRevision(db, node) }),
    });
    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(isRecord(body)).toBe(true);
    if (!isRecord(body)) return;
    expect(body["ok"]).toBe(false);
    expect(body["code"]).toBe("spec_host_ambiguous");
    expect(String(body["message"])).toContain("Ambiguous");
    expect(String(body["message"])).toContain("stu");
    expect(String(body["message"])).toContain("sparky");
    expect(launched).toEqual([]);
  });

  it("Ruling (a): when spec declares hosts: and daemon cannot read its own host identity, resolution fails closed (never falls back to base)", async () => {
    const raw = RigSpecCodec.parse(readFileSync(specPath, "utf-8"));
    expect(isRecord(raw)).toBe(true);
    if (!isRecord(raw)) return;

    // 1. Missing/unreadable host identity (both hostName and selfHostId normalize to null) fails closed.
    const noIdentity = resolveRigSpecForHost(raw, { hostName: "localhost", selfHostId: null });
    expect(noIdentity.ok).toBe(false);
    if (!noIdentity.ok) {
      expect(noIdentity.error).toBe("spec_host_identity_unavailable");
      expect(noIdentity.message).toContain("host identity");
    }
    const emptySelector = resolveRigSpecForHost(raw, {});
    expect(emptySelector.ok).toBe(false);
    if (!emptySelector.ok) {
      expect(emptySelector.error).toBe("spec_host_identity_unavailable");
    }

    // Positive control: an unmatched host WITH a readable host identity still gets the base spec unchanged.
    const unmatched = resolveRigSpecForHost(raw, { hostName: "localhost", selfHostId: "host-e7df0828" });
    expect(unmatched.ok).toBe(true);
    if (unmatched.ok) {
      expect(unmatched.matchedHost).toBeNull();
      expect(must(must(unmatched.spec.pods[0]).members[0]).runtime).toBe("agy");
    }

    // 2. Through HTTP /api/rigs/:id/spec-source, an unreadable/malformed config.json fails loudly (never silently returns base).
    const badConfigPath = join(root, "corrupt-config.json");
    writeFileSync(badConfigPath, "{not valid json");
    const corruptSettings = new SettingsStore(new NodeSettingsFile(badConfigPath), root, {}, NOOP_DIAGNOSTIC_SINK);
    const prevSelfHostId = getSelfHostId();
    setSelfHostId("host-e7df0828");
    try {
      const strictTmux = new TmuxAdapter(() => Promise.resolve(""));
      const appWithCorruptSettings = createTestApp(db, {
        tmux: strictTmux,
        adapters: { agy: readyAdapter("agy"), pi: readyAdapter("pi") },
        wireRuntimeAdapters: true,
        podInstantiatorFsOps: {
          readFile: (p: string) => readFileSync(p, "utf-8"),
          exists: (p: string) => existsSync(p),
        },
        appDeps: {
          settingsStore: corruptSettings,
          mcpTrust: {
            exactDepthRoot: testSharedDocsRigsRoot,
            io: trustIo,
            specRoots: () => [specDir],
          },
        },
      });
      const rig = appWithCorruptSettings.rigRepo.createRig("kernel");
      appWithCorruptSettings.rigRepo.setRigSpecSource(rig.id, specPath);
      const res = await appWithCorruptSettings.app.request(`/api/rigs/${encodeURIComponent(rig.id)}/spec-source`);
      expect(res.status).toBe(500);
    } finally {
      setSelfHostId(prevSelfHostId);
    }
  });
});
