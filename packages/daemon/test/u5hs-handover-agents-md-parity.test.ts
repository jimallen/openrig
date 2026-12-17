import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agySeatPaths } from "../src/adapters/agy-protocol.js";
import { AgyRuntimeAdapter } from "../src/adapters/agy-runtime-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { readStoredStartupContext } from "../src/domain/seat-startup-source.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { reconcileSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { launchHostOf } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { podRigInstantiatorOverSqlite, type PodRigInstantiator } from "./helpers/pod-instantiator.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { FIXTURE_SPEC_SOURCE_TRUST, PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type NonClaudeRuntime = "codex" | "pi" | "agy";

const RIG_YAML = (agentRef: string, managedBlockLine = "", runtime: string = "claude-code") => `version: "0.2"
name: proj-rig
culture_file: CULTURE.md
${managedBlockLine}pods:
  - id: exec
    label: Exec
    members:
      - id: cos
        agent_ref: "${agentRef}"
        profile: default
        runtime: ${runtime}
        cwd: .
    edges: []
edges: []
`;

const AGENT_YAML = (name: string, version: string, roleFile: string) => `name: ${name}
version: "${version}"
resources:
  plugins:
    - id: core
      source:
        kind: local
        path: plugins/core
  guidance:
    - id: doctrine
      path: guidance/doctrine.md
      target: AGENTS.md
      merge: managed_block
profiles:
  default:
    uses:
      plugins: [core]
      guidance: [doctrine]
startup:
  files:
    - path: ${roleFile}
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

function makePrivateFixture(runtime: NonClaudeRuntime, opts: { managedBlockLine?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "u5hs-")));
  tempDirs.push(root);

  const specDir = path.join(root, "spec");
  const seatDir = path.join(root, "work");
  const catalogDir = path.join(root, "no-catalog");
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(specDir, "agents", "cos-v1", "guidance"), { recursive: true });
  fs.mkdirSync(path.join(specDir, "agents", "cos-v1", "plugins", "core", ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(specDir, "agents", "cos-v1", "plugins", "core", "skills", "team-skill"), { recursive: true });
  fs.mkdirSync(path.join(specDir, "agents", "cos-v2", "guidance"), { recursive: true });
  fs.mkdirSync(path.join(specDir, "agents", "cos-v2", "plugins", "core", ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(specDir, "agents", "cos-v2", "plugins", "core", "skills", "team-skill"), { recursive: true });
  fs.mkdirSync(seatDir, { recursive: true });
  fs.mkdirSync(catalogDir, { recursive: true, mode: 0o700 });

  const specPath = path.join(specDir, "rig.yaml");
  const culturePath = path.join(specDir, "CULTURE.md");
  fs.writeFileSync(specPath, RIG_YAML("local:agents/cos-v1", opts.managedBlockLine, runtime));
  fs.writeFileSync(culturePath, "# CULTURE-V1-MARKER\nInitial team culture.\n");
  fs.writeFileSync(path.join(specDir, "agents", "cos-v1", "agent.yaml"), AGENT_YAML("cos-v1", "1.0.0", "guidance/role.md"));
  fs.writeFileSync(path.join(specDir, "agents", "cos-v1", "guidance", "role.md"), "# ROLE-V1-MARKER\nOriginal persona v1.\n");
  fs.writeFileSync(path.join(specDir, "agents", "cos-v1", "guidance", "doctrine.md"), "# DOCTRINE-V1-MARKER\nOriginal projected guidance v1.\n");
  fs.writeFileSync(path.join(specDir, "agents", "cos-v1", "plugins", "core", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "core", version: "1.0.0" }));
  fs.writeFileSync(path.join(specDir, "agents", "cos-v1", "plugins", "core", "skills", "team-skill", "SKILL.md"), "---\nname: team-skill\ndescription: SKILL-V1-MARKER\n---\n# SKILL-V1-MARKER\n");
  fs.writeFileSync(path.join(specDir, "agents", "cos-v2", "agent.yaml"), AGENT_YAML("cos-v2", "2.0.0", "guidance/role.md"));
  fs.writeFileSync(path.join(specDir, "agents", "cos-v2", "guidance", "role.md"), "# ROLE-V2-MARKER\nUpdated persona v2.\n");
  fs.writeFileSync(path.join(specDir, "agents", "cos-v2", "guidance", "doctrine.md"), "# DOCTRINE-V2-MARKER\nUpdated projected guidance v2.\n");
  fs.writeFileSync(path.join(specDir, "agents", "cos-v2", "plugins", "core", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "core", version: "2.0.0" }));
  fs.writeFileSync(path.join(specDir, "agents", "cos-v2", "plugins", "core", "skills", "team-skill", "SKILL.md"), "---\nname: team-skill\ndescription: SKILL-V2-MARKER\n---\n# SKILL-V2-MARKER\n");

  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db);
  const rigRepo = composedRigRepo.repository;
  const sessionRecords = new SqliteSessionRecords(db);
  const sessionRegistry = new SessionRegistry(sessionRecords);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const launchGenerations = testLaunchGenerations(db);

  const alive: Set<string> = new Set();
  const panes: Map<string, string> = new Map();
  let paneCmd = "sh";
  let nextPane = 1;
  const signalPaneProcess = vi.fn(() => Promise.resolve({ ok: true as const }));
  const respawnPane = vi.fn(() => {
    paneCmd = "sh";
    return Promise.resolve({ ok: true as const });
  });
  const tmux = stubOf<TmuxAdapter>({
    hostKind: "tmux",
    createSession: vi.fn((name: string) => Promise.resolve().then(() => {
      if (alive.has(name)) return { ok: false as const, code: "duplicate_session", message: "duplicate" };
      alive.add(name);
      panes.set(name, `%${String(nextPane++)}`);
      paneCmd = "sh";
      return { ok: true as const };
    })),
    killSession: vi.fn((name: string): Promise<TmuxResult> => {
      alive.delete(name);
      panes.delete(name);
      return Promise.resolve({ ok: true });
    }),
    probeSession: vi.fn((name: string) => Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const })),
    hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
    startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true })),
    listSessions: vi.fn(() => Promise.resolve([...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn((name: string) => {
      const pane = alive.has(name) ? panes.get(name) : undefined;
      return Promise.resolve(pane ? [{ id: pane, index: 0, cwd: seatDir, width: 80, height: 24, active: true }] : []);
    }),
    getPanePid: vi.fn(() => Promise.resolve(4242)),
    getPaneCommand: vi.fn(() => Promise.resolve(paneCmd)),
    capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯ ")),
    getDefaultShell: vi.fn(() => Promise.resolve("/bin/sh")),
    holdPane: vi.fn(() => Promise.resolve({ ok: true as const })),
    signalPaneProcess,
    isPaneDead: vi.fn(() => Promise.resolve(true)),
    respawnPane,
    sendShellCommand: vi.fn(() => {
      paneCmd = runtime;
      return Promise.resolve({ ok: true as const });
    }),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
  });

  // workspaces-u5hs: the seat's REAL runtime adapter, so project() and deliverStartup() write AGENTS.md on disk exactly as they do in
  // production; only the process launch, readiness and the fresh-launch preflight (binaries, accounts) are stubbed.
  const fsOps = {
    exists: (p: string) => fs.existsSync(p),
    readFile: (p: string) => fs.readFileSync(p, "utf8"),
    writeFile: (p: string, c: string) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, c, "utf8");
    },
    mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
    copyFile: (src: string, dest: string) => { fs.copyFileSync(src, dest); },
    chmod: (p: string, mode: number) => { fs.chmodSync(p, mode); },
    listFiles: (dir: string) => {
      const out: string[] = [];
      const walk = (d: string, pre: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(d, e.name), path.join(pre, e.name));
          else out.push(pre ? path.join(pre, e.name) : e.name);
        }
      };
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) walk(dir, "");
      return out;
    },
    readdir: (dir: string) => fs.readdirSync(dir),
    homedir: root,
  };
  const stateRoot = path.join(root, "state");
  const adapter: RuntimeAdapter = runtime === "codex"
    ? new CodexRuntimeAdapter({ tmux, fsOps, stateDir: stateRoot, codexHome: path.join(root, "codex-home"), sleep: () => Promise.resolve(), listProcesses: () => [] })
    : runtime === "pi"
      ? new PiRuntimeAdapter({ clock: systemClock, tmux, fsOps, stateRoot, runnerEntryPath: path.join(root, "pi-runner.js") })
      : new AgyRuntimeAdapter({ clock: systemClock, tmux, fsOps, stateRoot, statusHookPath: path.join(root, "agy-status-hook.sh") });
  let tokenCounter = 1;
  vi.spyOn(adapter, "launchHarness").mockImplementation(() => {
    paneCmd = runtime; // the stubbed launch leaves the runtime in the pane, as a real launch does
    return Promise.resolve({ ok: true, resumeToken: `u5hs-token-${String(tokenCounter++)}` });
  });
  vi.spyOn(adapter, "checkReady").mockResolvedValue({ ready: true });
  if (adapter.preflightFreshLaunch) vi.spyOn(adapter, "preflightFreshLaunch").mockResolvedValue({ ok: true });

  // A Codex seat makes its own CODEX_HOME under the OpenRig home: the launch host answers the run's fixture-scoped one (workspaces-o5hv).
  const host = launchHostOf(tmux);
  const nodeLauncher = composeNodeLauncher(composedRigRepo, {
    cwdFs: nodeCwdFs,
    projectRigFiles: nodeProjectRigFiles,
    seatWriter: new SqliteSeatWriter(db, sessionRegistry),
    launchGenerations,
    host,
    credentialFiles: TMP_CREDENTIAL_FILES,
    codexSeatHomeFs: nodeCodexSeatHomeFs,
    sessionRegistry,
    sessionRecords,
    eventBus,
    tmuxAdapter: tmux,
    db,
  });
  const startupOrchestrator = composeStartupOrchestrator(composedRigRepo, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
    db,
    launchObservations: new SqliteAppliedLaunchObservations(db),
    seatHistory: testSeatHistory(db),
    seatInventoryFacts: testSeatInventoryFacts(db),
    nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry),
    outboxPorts: testOutboxPorts(db),
    host,
    guardedRead: nodeGuardedReadOps,
    startupContext: new SqliteStartupContextWriter(db),
    sessionRecords,
    eventBus,
    tmuxAdapter: tmux,
    sleep: () => Promise.resolve(undefined),
  });
  const agentFsOps = {
    ...guardedAgentRefFsOps,
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
  };
  let trustedRoots = [root];
  const podInstantiator = podRigInstantiatorOverSqlite(withSeatEffortReads(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
    env: process.env,
    host,
    specSourceTrust: {
      ...FIXTURE_SPEC_SOURCE_TRUST,
      roots: () => trustedRoots,
      exactDepthRoot: () => path.join(root, "shared-docs", "rigs"),
      io: PERMISSIVE_JUDGE_IO,
    },
    db,
    inventory: inventoryOver(db),
    composedRigRepo,
    podRepo: new SqlitePodRepository(db),
    sessionRegistry,
    sessionRecords,
    eventBus,
    nodeLauncher,
    startupOrchestrator,
    fsOps: stubOf<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>>(agentFsOps),
    storedStartupContext: (nodeId, cwd) => readStoredStartupContext(new SqliteSeatStartupRecords(db), nodeId, cwd),
    adapters: { [runtime]: adapter },
    tmuxAdapter: tmux,
    onboardingEnabledResolver: () => false,
    skillsRootResolver: () => path.join(root, "no-catalog"),
    skillReconciler: (input) => reconcileSkillLoadout({
      ...input,
      catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS,
      fileOps: NODE_PROJECTION_FILE_OPS,
      clock: systemClock,
    }),
    catalogPathJudgeIo: PERMISSIVE_JUDGE_IO,
    catalogGitReads: NODE_CATALOG_GIT_READS,
    catalogTreeReads: NODE_CATALOG_TREE_READS,
  })));

  // A Codex occupant is proven by its native process under the pane (as codex-runtime-adapter.test.ts does), not by the pane command:
  // the shell the pane started (pid 4242, the stub's pane pid) and the codex in its foreground.
  const started = "Sat Jan  1 12:00:00 2000";
  const codexRows = [
    { pid: 4242, ppid: 1, command: "-sh", pgid: 4242, tpgid: 4243, executableName: "sh", startedAt: started },
    { pid: 4243, ppid: 4242, command: "codex", pgid: 4243, tpgid: 4243, executableName: "codex", startedAt: started },
  ];
  const { app } = createTestApp(db, {
    ...(runtime === "codex" ? { listProcesses: () => Promise.resolve(codexRows) } : {}),
    appDeps: {
      sessionRegistry,
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      launchGenerations,
      nodeLauncher,
      startupOrchestrator,
      podInstantiator,
      runtimeAdapters: { [runtime]: adapter },
    },
  });

  // Where the seat's AGENTS.md is: an agy seat's guidance goes to its own workspace (passed with --add-dir), never the shared cwd;
  // Codex and Pi write <cwd>/AGENTS.md.
  const agentsMdPath = runtime === "agy" ? agySeatPaths(stateRoot, "exec-cos@proj-rig").agentsMdPath : path.join(seatDir, "AGENTS.md");
  return {
    agentsMdPath, root, specDir, specPath, culturePath, seatDir, db, rigRepo, sessionRecords, podInstantiator, app, adapter, tmux, signalPaneProcess, respawnPane,
    setTrustedRoots: (next: string[]) => { trustedRoots = next; },
  };
}
type Fixture = ReturnType<typeof makePrivateFixture>;

async function upThenMoveToV2(f: Fixture, culture: string) {
  const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, { cwdOverride: f.seatDir, specSourcePath: f.specPath });
  expect(up.ok, JSON.stringify(up)).toBe(true);
  if (!up.ok) throw new Error("expected instantiate ok");
  const agentsMd = f.agentsMdPath;
  const initial = fs.readFileSync(agentsMd, "utf8");
  expect(initial).toContain("CULTURE-V1-MARKER");
  expect(initial).toContain("ROLE-V1-MARKER");
  expect(initial).toContain("DOCTRINE-V1-MARKER");
  // CULTURE.md sync + rig.yaml agent_ref + node.agentRef (what rig seat apply-spec does).
  fs.writeFileSync(f.culturePath, culture);
  fs.writeFileSync(f.specPath, RIG_YAML("local:agents/cos-v2", "", RUNTIME_OF.get(f) ?? "codex"));
  const node = must(must(f.rigRepo.getRig(up.result.rigId)).nodes.find((n) => n.logicalId === logicalId("exec.cos")));
  f.db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run("local:agents/cos-v2", node.id);
  return { agentsMd, initial };
}

const RUNTIME_OF: WeakMap<Fixture, NonClaudeRuntime> = new WeakMap();
function fixture(runtime: NonClaudeRuntime): Fixture {
  const f = makePrivateFixture(runtime);
  RUNTIME_OF.set(f, runtime);
  return f;
}

async function post(f: Fixture, route: "handover" | "launch", body: Record<string, unknown>) {
  const res = await f.app.request(`/api/seat/${route}/exec-cos@proj-rig`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operator: "op@test", ...body }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

// workspaces-u5hs (950p review N3): 950p pins CLAUDE.md for Claude seats. These rows pin the AGENTS.md managed block that Codex, Pi and agy
// seats are given: a handover re-projects it from the current spec, byte for byte what `rig seat launch --fresh --stop` writes.
describe("workspaces-u5hs: rig handover re-projects AGENTS.md for non-Claude runtimes identically to launch --fresh", () => {
  it.each(["codex", "pi", "agy"] as const)("%s: handover --source rebuild re-projects AGENTS.md after CULTURE.md sync and an agent_ref change", async (runtime) => {
    const f = fixture(runtime);
    try {
      const { agentsMd } = await upThenMoveToV2(f, "# CULTURE-V2-MARKER\nUpdated team culture.\n");
      await post(f, "handover", { source: "rebuild", reason: `u5hs-${runtime}` });
      const updated = fs.readFileSync(agentsMd, "utf8");
      expect(updated).toContain("CULTURE-V2-MARKER");
      expect(updated).toContain("ROLE-V2-MARKER");
      expect(updated).not.toContain("CULTURE-V1-MARKER");
      expect(updated).not.toContain("ROLE-V1-MARKER");
      // The agent's projected guidance (resources.guidance, merged by the adapter's project()), not only the startup files.
      expect(updated).toContain("DOCTRINE-V2-MARKER");
      expect(updated).not.toContain("DOCTRINE-V1-MARKER");
    } finally {
      f.db.close();
    }
  });

  it.each(["codex", "pi", "agy"] as const)("%s: AGENTS.md after handover --source rebuild is byte-identical to after seat launch --fresh --stop", async (runtime) => {
    const fHandover = fixture(runtime);
    const fFresh = fixture(runtime);
    try {
      const culture = "# CULTURE-PARITY-V2\nUpdated team culture.\n";
      const { agentsMd: handoverPath } = await upThenMoveToV2(fHandover, culture);
      const { agentsMd: freshPath } = await upThenMoveToV2(fFresh, culture);
      await post(fHandover, "handover", { source: "rebuild", reason: "parity-handover" });
      await post(fFresh, "launch", { fresh: true, stop: true, reason: "parity-fresh" });
      // The two fixtures differ only in their temp root.
      const normalize = (text: string, root: string) => text.split(root).join("<ROOT>");
      const handover = normalize(fs.readFileSync(handoverPath, "utf8"), fHandover.root);
      const fresh = normalize(fs.readFileSync(freshPath, "utf8"), fFresh.root);
      expect(handover).toBe(fresh);
      expect(handover).toContain("CULTURE-PARITY-V2");
      expect(handover).toContain("ROLE-V2-MARKER");
    } finally {
      fHandover.db.close();
      fFresh.db.close();
    }
  });
});
