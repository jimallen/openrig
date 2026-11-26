import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { resolveLaunchCwd } from "../src/domain/cwd-resolution.js";
import { resolveNodeConfig, type ResolutionContext } from "../src/domain/profile-resolver.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionLifecycle } from "../src/domain/seat-terminal.js";
import { RigSpecPreflight, rigPreflight } from "../src/domain/rigspec-preflight.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import type { RigSpecPodMember } from "../src/domain/types.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";

/**
 * workspaces-ilu0, group C (HEX-005): the domain's cwd resolution asks the host for the environment its `$VAR` references name. It reads no
 * `process.env` of its own. The host adapter answers the process environment, once, where the daemon is composed; a test host answers whatever it is given.
 *
 * Every row sets the PROCESS environment to a value that differs from the HOST's, so a read of the wrong one shows.
 */
const VAR = "OPENRIG_ILU0_CWD_PROBE";
afterEach(() => { vi.unstubAllEnvs(); });

describe("the node host adapter answers the process environment", () => {
  it("at each call, not once at creation", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    vi.stubEnv(VAR, "first");
    expect(host.environment()[VAR]).toBe("first");
    vi.stubEnv(VAR, "second");
    expect(host.environment()[VAR]).toBe("second");
  });
  it("an unset variable is undefined", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    expect(host.environment()["OPENRIG_ILU0_NEVER_SET"]).toBeUndefined();
  });
});

describe("a $VAR in an authored cwd names the host's environment, whatever the process environment says", () => {
  let root = "";
  let hostTarget = "";
  beforeAll(() => {
    root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), "ilu0-cwd-")));
    hostTarget = nodePath.join(root, "from-host");
    mkdirSync(nodePath.join(hostTarget, "app"), { recursive: true });
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const host = () => fixedHostEnvironment({ homeDir: "/h", environment: { [VAR]: hostTarget } });

  it("resolveLaunchCwd expands from the host", () => {
    vi.stubEnv(VAR, "/process/only");
    expect(resolveLaunchCwd(`$${VAR}/app`, root, host())).toBe(nodePath.join(hostTarget, "app"));
  });
  it("resolveLaunchCwd: a variable the host does not name is left as written, even when the process environment names it", () => {
    vi.stubEnv(VAR, hostTarget);
    const bare = fixedHostEnvironment({ homeDir: "/h", environment: {} });
    expect(resolveLaunchCwd(`$${VAR}/app`, root, bare)).toBe(nodePath.join(root, `$${VAR}/app`));
  });
  it("resolveLaunchCwd: a leading ~ is the host's home", () => {
    expect(resolveLaunchCwd("~/openrig-ilu0-absent", root, fixedHostEnvironment({ homeDir: "/the/host/home" }))).toBe("/the/host/home/openrig-ilu0-absent");
  });

  it("profile resolution expands from the context's environment", () => {
    vi.stubEnv(VAR, "/process/only");
    const member: RigSpecPodMember = { id: "impl", agentRef: "local:agents/test", profile: "default", runtime: "claude-code", cwd: `$${VAR}/app` };
    const pod = { id: "dev", label: "Dev", members: [member], edges: [] };
    const ctx: ResolutionContext = {
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pluginHome: "/fixture/home/.openrig",
      baseSpec: {
        spec: {
          version: "1.0.0", name: "test-agent", imports: [], startup: { files: [], actions: [] },
          resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
          profiles: { default: { uses: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] } } },
        },
        sourcePath: nodePath.join(root, "agent"), hash: "h",
      },
      importedSpecs: [], collisions: [], profileName: "default", specRoot: root, member, pod,
      rig: { version: "0.2", name: "test-rig", pods: [pod], edges: [] },
      homedir: root, env: { [VAR]: hostTarget },
    };
    const result = resolveNodeConfig(ctx);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.config.cwd).toBe(nodePath.join(hostTarget, "app"));
  });

  async function preflightErrors(h: ReturnType<typeof fixedHostEnvironment>, cwd: string): Promise<string[]> {
    const db = createDb();
    migrate(db, [coreSchema, bindingsSessionsSchema, nodeSpecFieldsSchema, rigArchiveSchema]);
    try {
      const ok = () => Promise.resolve({ ok: true as const });
      const tmuxAdapter: SessionLifecycle = {
        createSession: ok, createProbeSession: ok, probeSession: () => Promise.resolve({ state: "absent" as const }), hasSession: () => Promise.resolve(false),
        killSession: ok, respawnPane: ok, finishLaunchBinding: () => undefined, startServer: ok, listSessions: () => Promise.resolve([]),
        setRemainOnExit: ok, signalPaneProcess: ok, signalPid: ok,
      };
      const pf = new RigSpecPreflight({ host: h, rigRepo: new RigRepository(db), tmuxAdapter, exec: () => Promise.resolve("") });
      const result = await pf.check({ schemaVersion: 1, name: "r98", version: "1.0.0", nodes: [{ id: "worker", runtime: "claude-code", cwd }], edges: [] });
      return result.errors.filter((e) => e.includes("cwd"));
    } finally { db.close(); }
  }
  it("preflight judges the cwd the host's environment names", async () => {
    vi.stubEnv(VAR, "/process/only/nowhere");
    expect(await preflightErrors(host(), `$${VAR}/app`)).toEqual([]);
  });
  it("preflight: a variable only the process names is not the host's, so the cwd is reported as written", async () => {
    vi.stubEnv(VAR, hostTarget);
    const bare = fixedHostEnvironment({ homeDir: "/h", environment: {} });
    expect(await preflightErrors(bare, `$${VAR}/app`)).toEqual([`cwd '$${VAR}/app' does not exist for node 'worker'`]);
  });

  it("preflight's profile resolution judges the cwd the host's environment names, for a seat that runs an agent", async () => {
    const demo = nodePath.resolve(import.meta.dirname, "../../../demo");
    const yaml = readFileSync(nodePath.join(demo, "rig.yaml"), "utf-8").replace(/cwd: \.$/gm, `cwd: $${VAR}/app`);
    const fsOps = lexicalAgentFs({ readFile: (p: string) => readFileSync(p, "utf-8"), exists: (p: string) => existsSync(p) });
    const run = (environment: Record<string, string>) => rigPreflight({
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO, host: fixedHostEnvironment({ environment }), catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS, rigSpecYaml: yaml, rigRoot: demo, fsOps,
    });
    vi.stubEnv(VAR, "/process/only/nowhere");
    const named = (await run({ [VAR]: hostTarget })).errors.filter((e: string) => e.includes("cwd"));
    const unnamed = (await run({})).errors.filter((e: string) => e.includes("cwd"));
    expect(named).toEqual([]);
    expect(unnamed.length).toBeGreaterThan(0);
  });
});
