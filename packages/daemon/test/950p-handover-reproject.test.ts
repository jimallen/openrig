import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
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
import { fixedHostEnvironment } from "./helpers/host-environment.js";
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

const RIG_YAML = (agentRef: string, managedBlockLine = "", runtime = "claude-code") => `version: "0.2"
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
      target: CLAUDE.md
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

function makePrivateFixture(opts: { managedBlockLine?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vas-950p-")));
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
  fs.writeFileSync(specPath, RIG_YAML("local:agents/cos-v1", opts.managedBlockLine));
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
      paneCmd = "claude";
      return Promise.resolve({ ok: true as const });
    }),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
  });

  // Real ClaudeCodeAdapter writing real CLAUDE.md files on disk, with stubbed tmux + instant readiness.
  let tokenCounter = 1;
  const claudeAdapter = new ClaudeCodeAdapter({
    tmux,
    fsOps: {
      exists: (p) => fs.existsSync(p),
      readFile: (p) => fs.readFileSync(p, "utf8"),
      writeFile: (p, c) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, c, "utf8");
      },
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      copyFile: (src, dest) => { fs.copyFileSync(src, dest); },
      chmod: (p, mode) => { fs.chmodSync(p, mode); },
      listFiles: (dir) => {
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
      homedir: root,
    },
    sessionIdFactory: () => `00000000-0000-4000-8000-00000000000${String(tokenCounter++)}`,
    sleep: () => Promise.resolve(),
    listProcesses: () => Promise.resolve([]),
  });
  vi.spyOn(claudeAdapter, "checkReady").mockResolvedValue({ ready: true });

  const host = fixedHostEnvironment();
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
    adapters: { "claude-code": claudeAdapter },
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

  const { app } = createTestApp(db, {
    appDeps: {
      sessionRegistry,
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      launchGenerations,
      nodeLauncher,
      startupOrchestrator,
      podInstantiator,
      runtimeAdapters: { "claude-code": claudeAdapter },
    },
  });

  return {
    root, specDir, specPath, culturePath, seatDir, db, rigRepo, sessionRecords, podInstantiator, app, claudeAdapter, tmux, signalPaneProcess, respawnPane,
    setTrustedRoots: (next: string[]) => { trustedRoots = next; },
  };
}

describe("workspaces-950p: rig handover re-projects CLAUDE.md identically to launch --fresh", () => {
  it.each(["rebuild", "fresh", "fork"] as const)(
    "handover --source %s re-projects CLAUDE.md after CULTURE.md sync and apply-spec agent_ref change",
    async (sourceMode) => {
      const f = makePrivateFixture();
      try {
        const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
          cwdOverride: f.seatDir,
          specSourcePath: f.specPath,
        });
        expect(up.ok, JSON.stringify(up)).toBe(true);
        if (!up.ok) throw new Error("expected instantiate ok");
        const claudeMdPath = path.join(f.seatDir, "CLAUDE.md");
        const initialClaudeMd = fs.readFileSync(claudeMdPath, "utf8");
        expect(initialClaudeMd).toContain("CULTURE-V1-MARKER");
        expect(initialClaudeMd).toContain("ROLE-V1-MARKER");
        expect(initialClaudeMd).toContain("DOCTRINE-V1-MARKER");
        const skillPath = path.join(f.seatDir, ".claude", "skills", "team-skill", "SKILL.md");
        expect(fs.readFileSync(skillPath, "utf8")).toContain("SKILL-V1-MARKER");

        // Update CULTURE.md + rig.yaml agent_ref + node.agentRef (matching rig seat apply-spec).
        fs.writeFileSync(f.culturePath, "# CULTURE-V2-MARKER\nUpdated team culture.\n");
        fs.writeFileSync(f.specPath, RIG_YAML("local:agents/cos-v2"));
        const rig = must(f.rigRepo.getRig(up.result.rigId));
        const node = must(rig.nodes.find((n) => n.logicalId === logicalId("exec.cos")));
        f.db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run("local:agents/cos-v2", node.id);

        const sourceArg = sourceMode === "fork"
          ? `fork:${must(f.sessionRecords.latestSessionOf(node.id)).sessionName}`
          : sourceMode;
        const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: sourceArg,
            reason: `test-950p-${sourceMode}`,
            operator: "op@test",
          }),
        });
        expect(res.status, await res.clone().text()).toBe(200);

        const updatedClaudeMd = fs.readFileSync(claudeMdPath, "utf8");
        expect(updatedClaudeMd).toContain("CULTURE-V2-MARKER");
        expect(updatedClaudeMd).toContain("ROLE-V2-MARKER");
        expect(updatedClaudeMd).toContain("DOCTRINE-V2-MARKER");
        expect(updatedClaudeMd).not.toContain("CULTURE-V1-MARKER");
        expect(updatedClaudeMd).not.toContain("ROLE-V1-MARKER");
        expect(updatedClaudeMd).not.toContain("DOCTRINE-V1-MARKER");
        // F1: S04 skills re-projected on handover (projectRereadSkills).
        const updatedSkill = fs.readFileSync(skillPath, "utf8");
        expect(updatedSkill).toContain("SKILL-V2-MARKER");
        expect(updatedSkill).not.toContain("SKILL-V1-MARKER");

        // Refreshed startup context provenance persisted to node_startup_context.
        const saved = readStoredStartupContext(new SqliteSeatStartupRecords(f.db), node.id, f.seatDir);
        expect(saved.ok).toBe(true);
        if (saved.ok) {
          expect(saved.context.resolvedStartupFiles.some((sf) => sf.absolutePath.includes("cos-v2"))).toBe(true);
        }
      } finally {
        f.db.close();
      }
    },
  );

  it("produces byte-for-byte identical CLAUDE.md between handover --source rebuild and seat launch --fresh --stop", async () => {
    const fHandover = makePrivateFixture();
    const fFresh = makePrivateFixture();
    try {
      for (const f of [fHandover, fFresh]) {
        const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
          cwdOverride: f.seatDir,
          specSourcePath: f.specPath,
        });
        expect(up.ok, JSON.stringify(up)).toBe(true);
        if (!up.ok) throw new Error("expected instantiate ok");
        fs.writeFileSync(f.culturePath, "# CULTURE-PARITY-V2\nUpdated team culture.\n");
        fs.writeFileSync(f.specPath, RIG_YAML("local:agents/cos-v2"));
        const rig = must(f.rigRepo.getRig(up.result.rigId));
        const node = must(rig.nodes.find((n) => n.logicalId === logicalId("exec.cos")));
        f.db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run("local:agents/cos-v2", node.id);
      }

      const hRes = await fHandover.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "parity-handover", operator: "op@test" }),
      });
      expect(hRes.status, await hRes.clone().text()).toBe(200);

      const fRes = await fFresh.app.request("/api/seat/launch/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fresh: true, stop: true, reason: "parity-fresh", operator: "op@test" }),
      });
      expect(fRes.status, await fRes.clone().text()).toBe(200);

      // Normalize the unique per-tempdir root prefix so the two independent fixtures compare byte-for-byte.
      const normalize = (text: string, root: string) => text.split(root).join("<ROOT>");
      const handoverMd = normalize(fs.readFileSync(path.join(fHandover.seatDir, "CLAUDE.md"), "utf8"), fHandover.root);
      const freshMd = normalize(fs.readFileSync(path.join(fFresh.seatDir, "CLAUDE.md"), "utf8"), fFresh.root);
      expect(handoverMd).toBe(freshMd);
      expect(handoverMd).toContain("CULTURE-PARITY-V2");
      expect(handoverMd).toContain("ROLE-V2-MARKER");
      expect(handoverMd).toContain("DOCTRINE-V2-MARKER");
    } finally {
      fHandover.db.close();
      fFresh.db.close();
    }
  });

  it("respects custom managed_blocks.claude-code destination on handover", async () => {
    const f = makePrivateFixture({
      managedBlockLine: 'managed_blocks:\n  claude-code: "CLAUDE.local.md"\n',
    });
    try {
      const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
        cwdOverride: f.seatDir,
        specSourcePath: f.specPath,
      });
      expect(up.ok, JSON.stringify(up)).toBe(true);
      if (!up.ok) throw new Error("expected instantiate ok");
      const customPath = path.join(f.seatDir, "CLAUDE.local.md");
      expect(fs.existsSync(customPath)).toBe(true);
      expect(fs.existsSync(path.join(f.seatDir, "CLAUDE.md"))).toBe(false);

      fs.writeFileSync(f.culturePath, "# CULTURE-LOCAL-V2\nUpdated local culture.\n");
      const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "custom-managed-block", operator: "op@test" }),
      });
      expect(res.status, await res.clone().text()).toBe(200);

      const updated = fs.readFileSync(customPath, "utf8");
      expect(updated).toContain("CULTURE-LOCAL-V2");
      expect(updated).not.toContain("CULTURE-V1-MARKER");
      expect(fs.existsSync(path.join(f.seatDir, "CLAUDE.md"))).toBe(false);
    } finally {
      f.db.close();
    }
  });

  it("re-projects updated CULTURE.md on handover even when the rig records no spec_source (stored fallback)", async () => {
    const f = makePrivateFixture();
    try {
      const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
        cwdOverride: f.seatDir,
      });
      expect(up.ok, JSON.stringify(up)).toBe(true);
      if (!up.ok) throw new Error("expected instantiate ok");

      // Edit CULTURE.md in place (no recorded spec_source -> resolveFreshSeatStartup replays stored plan, which references CULTURE.md on disk).
      fs.writeFileSync(f.culturePath, "# CULTURE-STORED-V2\nUpdated in place.\n");
      const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "stored-fallback", operator: "op@test" }),
      });
      expect(res.status, await res.clone().text()).toBe(200);

      const updated = fs.readFileSync(path.join(f.seatDir, "CLAUDE.md"), "utf8");
      expect(updated).toContain("CULTURE-STORED-V2");
      expect(updated).not.toContain("CULTURE-V1-MARKER");
    } finally {
      f.db.close();
    }
  });

  it("fails closed with 409 before touching the live retiree when the recorded spec_source is missing", async () => {
    const f = makePrivateFixture();
    try {
      const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
        cwdOverride: f.seatDir,
        specSourcePath: f.specPath,
      });
      expect(up.ok, JSON.stringify(up)).toBe(true);
      if (!up.ok) throw new Error("expected instantiate ok");
      const claudeMdPath = path.join(f.seatDir, "CLAUDE.md");
      const beforeMd = fs.readFileSync(claudeMdPath, "utf8");

      // Remove the recorded rig.yaml so re-read fails closed before any termination.
      fs.unlinkSync(f.specPath);
      const signalCallsBefore = f.signalPaneProcess.mock.calls.length;
      const respawnCallsBefore = f.respawnPane.mock.calls.length;

      // N1: dry-run reports the same refusal as the real handover.
      const dryRes = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "missing-spec-dry", operator: "op@test", dryRun: true }),
      });
      expect(dryRes.status, await dryRes.clone().text()).toBe(409);
      expect(await dryRes.json()).toMatchObject({ ok: false, code: "startup_source_unavailable" });

      const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "missing-spec", operator: "op@test" }),
      });
      expect(res.status, await res.clone().text()).toBe(409);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ ok: false, code: "startup_source_unavailable" });

      // Retiree was untouched and CLAUDE.md was not modified.
      expect(f.signalPaneProcess.mock.calls.length).toBe(signalCallsBefore);
      expect(f.respawnPane.mock.calls.length).toBe(respawnCallsBefore);
      expect(fs.readFileSync(claudeMdPath, "utf8")).toBe(beforeMd);
    } finally {
      f.db.close();
    }
  });

  it("F2 + N1: fails closed with 409 (dry-run and real) before touching retiree on non-cutover startup_source_changed (agent_ref drift)", async () => {
    const f = makePrivateFixture();
    try {
      const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
        cwdOverride: f.seatDir,
        specSourcePath: f.specPath,
      });
      expect(up.ok, JSON.stringify(up)).toBe(true);
      if (!up.ok) throw new Error("expected instantiate ok");
      const claudeMdPath = path.join(f.seatDir, "CLAUDE.md");
      const beforeMd = fs.readFileSync(claudeMdPath, "utf8");

      // Change rig.yaml agent_ref WITHOUT running apply-spec (node.agent_ref stays cos-v1).
      fs.writeFileSync(f.specPath, RIG_YAML("local:agents/cos-v2"));
      const signalCallsBefore = f.signalPaneProcess.mock.calls.length;
      const respawnCallsBefore = f.respawnPane.mock.calls.length;

      const dryRes = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "drift-dry", operator: "op@test", dryRun: true }),
      });
      expect(dryRes.status, await dryRes.clone().text()).toBe(409);
      expect(await dryRes.json()).toMatchObject({ ok: false, code: "startup_source_changed" });

      const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "drift-real", operator: "op@test" }),
      });
      expect(res.status, await res.clone().text()).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, code: "startup_source_changed" });

      expect(f.signalPaneProcess.mock.calls.length).toBe(signalCallsBefore);
      expect(f.respawnPane.mock.calls.length).toBe(respawnCallsBefore);
      expect(fs.readFileSync(claudeMdPath, "utf8")).toBe(beforeMd);
    } finally {
      f.db.close();
    }
  });

  it("F2 + N1 + N2: fails closed with 409 (dry-run and real) before touching retiree on startup_source_untrusted and names --startup-from stored", async () => {
    const f = makePrivateFixture();
    try {
      const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
        cwdOverride: f.seatDir,
        specSourcePath: f.specPath,
      });
      expect(up.ok, JSON.stringify(up)).toBe(true);
      if (!up.ok) throw new Error("expected instantiate ok");
      const claudeMdPath = path.join(f.seatDir, "CLAUDE.md");
      const beforeMd = fs.readFileSync(claudeMdPath, "utf8");

      // Move trusted spec roots away so the recorded spec_source is now untrusted.
      f.setTrustedRoots([path.join(f.root, "other-trusted-root")]);
      const signalCallsBefore = f.signalPaneProcess.mock.calls.length;
      const respawnCallsBefore = f.respawnPane.mock.calls.length;

      const dryRes = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "untrusted-dry", operator: "op@test", dryRun: true }),
      });
      expect(dryRes.status, await dryRes.clone().text()).toBe(409);
      const dryBody: unknown = await dryRes.json();
      expect(dryBody).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(JSON.stringify(dryBody)).toContain("--startup-from stored");

      const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "untrusted-real", operator: "op@test" }),
      });
      expect(res.status, await res.clone().text()).toBe(409);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(JSON.stringify(body)).toContain("--startup-from stored");

      expect(f.signalPaneProcess.mock.calls.length).toBe(signalCallsBefore);
      expect(f.respawnPane.mock.calls.length).toBe(respawnCallsBefore);
      expect(fs.readFileSync(claudeMdPath, "utf8")).toBe(beforeMd);
    } finally {
      f.db.close();
    }
  });

  it("CoS ruling (census row 6): runtime cutover falls back to stored startup with a named warning on both dry-run and real handover", async () => {
    const f = makePrivateFixture();
    try {
      const up = await f.podInstantiator.instantiate(fs.readFileSync(f.specPath, "utf8"), f.specDir, {
        cwdOverride: f.seatDir,
        specSourcePath: f.specPath,
      });
      expect(up.ok, JSON.stringify(up)).toBe(true);
      if (!up.ok) throw new Error("expected instantiate ok");

      // Simulate a runtime cutover: node runs claude-code while rig.yaml declares pi (apply-spec cannot repair runtime).
      fs.writeFileSync(f.specPath, RIG_YAML("local:agents/cos-v1", "", "pi"));
      fs.writeFileSync(f.culturePath, "# CULTURE-CUTOVER-INPLACE\nUpdated culture.\n");

      const dryRes = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "cutover-dry", operator: "op@test", dryRun: true }),
      });
      expect(dryRes.status, await dryRes.clone().text()).toBe(200);
      const dryJson: unknown = await dryRes.json();
      expect(dryJson).toMatchObject({ ok: true });
      expect(JSON.stringify(dryJson)).toContain("Spec source was not used for handover because this seat runs on a different runtime");

      const res = await f.app.request("/api/seat/handover/exec-cos@proj-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "rebuild", reason: "cutover-real", operator: "op@test" }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ ok: true });
      expect(JSON.stringify(body)).toContain("Spec source was not used for handover because this seat runs on a different runtime");

      // Stored startup still projected in-place CULTURE.md on the fallback path.
      const updatedMd = fs.readFileSync(path.join(f.seatDir, "CLAUDE.md"), "utf8");
      expect(updatedMd).toContain("CULTURE-CUTOVER-INPLACE");
    } finally {
      f.db.close();
    }
  });
});
