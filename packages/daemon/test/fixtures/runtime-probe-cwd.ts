// A child-only cwd mutation: never change the test runner or daemon cwd.
import { getDaemonVersion } from "../../src/adapters/node-daemon-version.js";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { execPreflightCommand } from "../../src/adapters/preflight-exec.js";
import { execCommand } from "../../src/adapters/tmux-exec.js";
import { RigSpecPreflight, rigPreflight } from "../../src/domain/rigspec-preflight.js";
import { nodeCwdFs } from "../../src/adapters/node-cwd-fs.js";
import { rigspecImportRoutes } from "../../src/routes/rigspec.js";
import { BootstrapOrchestrator } from "../../src/domain/bootstrap-orchestrator.js";
import { bootstrapRoutes } from "../../src/routes/bootstrap.js";
import { lexicalAgentFs } from "../helpers/lexical-agent-fs.js";
import { NODE_CATALOG_GIT_READS } from "../../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../../src/adapters/skill-catalog-tree-reads.js";
import type { HostEnvironment } from "../../src/domain/host-environment.js";
import { fixedHostEnvironment } from "../helpers/host-environment.js";
import { createNodePreflightExec } from "../../src/adapters/node-preflight-exec.js";
import { createNodeWorkspaceRepository } from "../../src/adapters/node-workspace-repository.js";
import { NODE_PATH_JUDGE_IO } from "../helpers/node-path-judge-io.js";
import { refusingSeatInventory } from "../helpers/seat-inventory.js";
import { setContextValue } from "../helpers/context.js";
import { stubOf } from "../helpers/tmux-stub.js";
import { bootstrapOrchestratorDeps, refusingBundleInstallFacts } from "../helpers/bootstrap-orchestrator-deps.js";
import type { LegacyRigSpec } from "../../src/domain/legacy-rigspec-types.js";
import { nodeRuntimeProbeExec } from "../../src/adapters/node-runtime-probe-failure.js";
import { nodeBootstrapSpecFile } from "../../src/adapters/node-bootstrap-spec-file.js";

const [root, mode, runtime] = process.argv.slice(2) as [string, string, string];
const work = path.join(root, "working");
fs.mkdirSync(work);
process.chdir(work);
if (mode === "deleted-cached") process.cwd(); // Node may cache getcwd until chdir.
if (mode === "deleted" || mode === "deleted-cached") fs.rmdirSync(work);
process.env["PATH"] = mode === "relative" ? "../bin" : path.join(root, mode === "missing" ? "empty-bin" : "bin");
const rigRoot = path.join(root, "rig");
const yaml = `version: "0.2"
name: probe
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: ${runtime}
        cwd: ${path.join(root, "seat")}
    edges: []
edges: []
`;
const fsOps = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
// The production startup executor, through the same core used by rig up.
const core = await rigPreflight({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: yaml, rigRoot, fsOps: lexicalAgentFs(fsOps), probeExec: nodeRuntimeProbeExec(execPreflightCommand) });
// The production synchronous executor, through the real route.
const app: Hono<{ Variables: { hostEnvironment: HostEnvironment } }> = new Hono();
app.use("*", async (c, next) => {
  setContextValue(c, "podInstantiator", { resolveSkillsRoot: () => undefined, catalogJudge: () => ({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS }) });
  c.set("hostEnvironment", fixedHostEnvironment());
  await next();
});
app.route("/api/rigs/import", rigspecImportRoutes);
const response = await app.request("/api/rigs/import/preflight", {
  method: "POST", headers: { "X-Rig-Root": rigRoot }, body: yaml,
});
// The legacy caller uses the same production preflight executor.
type PreflightDeps = ConstructorParameters<typeof RigSpecPreflight>[0];
const legacy = new RigSpecPreflight({ host: fixedHostEnvironment(), cwdFs: nodeCwdFs,
  rigRepo: stubOf<PreflightDeps["rigRepo"]>({ listRigs: () => [] }), tmuxAdapter: stubOf<PreflightDeps["tmuxAdapter"]>({ hasSession: () => Promise.resolve(false), probeSession: () => Promise.resolve({ state: "absent" as const }) }),
  probeExec: nodeRuntimeProbeExec(execPreflightCommand),
});
const legacyResult = await legacy.check(stubOf<LegacyRigSpec>({
  name: "probe", schemaVersion: 1,
  nodes: [{ id: "impl", runtime, cwd: path.join(root, "seat") }], edges: [],
}));
// Exercise bootstrap's own synchronous preflight executor through its real
// route/orchestrator. Only its persistence collaborators are inert fixtures.
const sourceRef = path.join(rigRoot, "rig.yaml");
fs.writeFileSync(sourceRef, yaml);
type BootstrapDeps = ConstructorParameters<typeof BootstrapOrchestrator>[0];
const bootstrap = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
  { bundleInstallFacts: refusingBundleInstallFacts() },
  { specFile: nodeBootstrapSpecFile, runningNameFacts: { countStoredRunningSessions: () => { throw new Error("unexpected running count read"); }, runningSessions: () => { throw new Error("unexpected session read"); }, sessionNames: () => { throw new Error("unexpected session-name read"); } }, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
    host: fixedHostEnvironment(),
    inventory: refusingSeatInventory(), rigRepo: stubOf<BootstrapDeps["rigRepo"]>({}), bootstrapRuns: stubOf<BootstrapDeps["bootstrapRuns"]>({ open: () => stubOf<ReturnType<BootstrapDeps["bootstrapRuns"]["open"]>>({ id: "probe" }), settle: () => true, fail: () => true }),
    runtimeVerifier: stubOf<BootstrapDeps["runtimeVerifier"]>({}), installExecutor: stubOf<BootstrapDeps["installExecutor"]>({}), packageInstallService: stubOf<BootstrapDeps["packageInstallService"]>({}), fsOps: stubOf<BootstrapDeps["fsOps"]>(fsOps),
    podInstantiator: stubOf<NonNullable<BootstrapDeps["podInstantiator"]>>({ resolveSkillsRoot: () => undefined, catalogJudge: () => ({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS }), runtimePorts: () => ({ fsOps: stubOf<ReturnType<NonNullable<BootstrapDeps["podInstantiator"]>["runtimePorts"]>["fsOps"]>(fsOps) }) }),
  },
));
const bootstrapApp = new Hono();
bootstrapApp.use("*", async (c, next) => {
  setContextValue(c, "bootstrapOrchestrator", bootstrap);
  setContextValue(c, "eventBus", { emit: () => { return; } });
  await next();
});
bootstrapApp.route("/api/bootstrap", bootstrapRoutes);
const bootstrapResponse = await bootstrapApp.request("/api/bootstrap/plan", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ sourceRef, cwdOverride: path.join(root, "seat") }),
});
// Non-version commands retain their current-directory semantics in both the
// dedicated and generic executor. Use only a synthetic executable here.
let nonVersion: string | null = null;
let generic: string | null = null;
if (mode === "stable" || mode === "relative") {
  nonVersion = (await execPreflightCommand("codex -p fixture mcp list")).trim();
  generic = (await execCommand("pi --version")).trim();
}
console.log(JSON.stringify({ core, route: await response.json(), status: response.status, nonVersion, generic, work,
  legacy: legacyResult, bootstrap: { status: bootstrapResponse.status, result: await bootstrapResponse.json() } }));
