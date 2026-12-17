import { systemClock } from "../src/adapters/system-clock.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { restoreMissingGuidance, seatGuidance } from "../src/domain/restore-guidance.js";
import { nodeGeneratedFileHygieneFiles } from "../src/adapters/node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { mergeManagedBlock } from "../src/domain/managed-blocks.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { rigId } from "../src/domain/rig-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import { guardedReadOpsFrom } from "../src/adapters/node-guarded-read-ops.js";
import type { NodeStartupSnapshot } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteSnapshotCaptureStore } from "../src/adapters/sqlite-snapshot-capture-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { nodeSeatHomeAgentsFsOps } from "../src/adapters/node-seat-home-files.js";
import { createSeatHomeManagedBlockFsOps } from "../src/domain/seat-home-agents.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import { createDaemon } from "../src/startup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import type { ArgvExecFn } from "../src/adapters/tmux.js";
import { must } from "./helpers/must.js";

const realFsOps = {
  readFile: (p: string) => fs.readFileSync(p, "utf-8"),
  writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
  exists: (p: string) => fs.existsSync(p),
  mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
};

function makeRealTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix)));
}

function makeBinding(id: string, sName: ReturnType<typeof sessionName>, cwd: string, extra: Partial<NodeBinding> = {}): NodeBinding {
  return {
    id: `b-${id}`,
    nodeId: nodeId(id),
    tmuxSession: sName,
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
    cwd,
    ...extra,
  };
}

function makeGuidanceFile(ownerRoot: string, filename: string, content: string): ResolvedStartupFile {
  const absolutePath = nodePath.join(ownerRoot, filename);
  fs.mkdirSync(ownerRoot, { recursive: true });
  fs.writeFileSync(absolutePath, content, "utf-8");
  return {
    path: filename,
    absolutePath,
    ownerRoot,
    deliveryHint: "guidance_merge",
    required: true,
    appliesOn: ["fresh_start"],
  };
}

describe("Roadmap #64 (HarnessTax 3E.2 / U6) — AGENTS.md seat_home isolation for Codex & Pi", () => {
  it("schema accepts codex and pi seat_home / AGENTS.md and rejects AGENTS.override.md and unknown runtimes", () => {
    const base = {
      version: "0.2",
      name: "demo",
      pods: [{ id: "dev", label: "Dev", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "." }], edges: [] }],
      edges: [],
    };
    expect(RigSpecSchema.validate({ ...base, managed_blocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" } }).valid).toBe(true);
    expect(RigSpecSchema.validate({ ...base, managed_blocks: { codex: "AGENTS.md", pi: "AGENTS.md" } }).valid).toBe(true);
    const overrideErr = RigSpecSchema.validate({ ...base, managed_blocks: { codex: "AGENTS.override.md" } });
    expect(overrideErr.valid).toBe(false);
    expect(overrideErr.errors.join("\n")).toContain("AGENTS.md, seat_home");
    const unknownRuntime = RigSpecSchema.validate({ ...base, managed_blocks: { omp: "seat_home" } });
    expect(unknownRuntime.valid).toBe(false);
  });

  it("persists and reads codex and pi managed_block destinations via migration 144", () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rId = rigId("rig-64");
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run(rId, "demo", "2026-12-04T00:00:00Z");
      expect(repo.getRigManagedBlockDestination(rId, "codex")).toBeNull();
      expect(repo.getRigManagedBlockDestination(rId, "pi")).toBeNull();
      repo.setRigManagedBlockDestination(rId, "codex", "seat_home");
      repo.setRigManagedBlockDestination(rId, "pi", "seat_home");
      expect(repo.getRigManagedBlockDestination(rId, "codex")).toBe("seat_home");
      expect(repo.getRigManagedBlockDestination(rId, "pi")).toBe("seat_home");
    } finally {
      db.close();
    }
  });

  it("F1 (Codex leaf symlink): atomically replaces leaf symlink with seat-owned regular file without mutating shared target or repo AGENTS.md", async () => {
    const tmp = makeRealTempDir("openrig-u6-codex-leaf-");
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const stateDir = nodePath.join(tmp, "state");
      const sharedDir = nodePath.join(tmp, "shared");
      const specDir = nodePath.join(tmp, "spec");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });

      const repoAgents = nodePath.join(repoDir, "AGENTS.md");
      const sharedAgents = nodePath.join(sharedDir, "AGENTS.md");
      fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS.md\nDo not touch.\n", "utf-8");
      fs.writeFileSync(sharedAgents, "Global operator Codex rules\n", "utf-8");

      const sName = sessionName("dev-codex@demo");
      const seatHome = codexSeatHomePath(stateDir, sName);
      fs.mkdirSync(seatHome, { recursive: true });
      const seatAgents = nodePath.join(seatHome, "AGENTS.md");
      fs.symlinkSync(sharedAgents, seatAgents);

      const adapter = new CodexRuntimeAdapter({ tmux: mockTmuxAdapter(), stateDir, fsOps: realFsOps });
      const startupFile = makeGuidanceFile(specDir, "role.md", "You are the Codex reviewer.");
      const res = await adapter.deliverStartup([startupFile], makeBinding("n-codex", sName, repoDir, { codexManagedBlockDestination: "seat_home" }));

      expect(res.delivered).toBe(1);
      expect(res.failed).toHaveLength(0);
      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS.md\nDo not touch.\n");
      expect(fs.readFileSync(sharedAgents, "utf-8")).toBe("Global operator Codex rules\n");
      expect(fs.lstatSync(seatAgents).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(seatAgents).isFile()).toBe(true);
      const seatText = fs.readFileSync(seatAgents, "utf-8");
      expect(seatText).toContain("Global operator Codex rules");
      expect(seatText).toContain("You are the Codex reviewer.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F1 (Codex ancestor symlink): refuses to write through a symlinked seat-home directory", async () => {
    const tmp = makeRealTempDir("openrig-u6-codex-anc-");
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const stateDir = nodePath.join(tmp, "state");
      const outsideDir = nodePath.join(tmp, "outside");
      const specDir = nodePath.join(tmp, "spec");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const sName = sessionName("dev-codex-anc@demo");
      const seatHome = codexSeatHomePath(stateDir, sName);
      fs.mkdirSync(nodePath.dirname(seatHome), { recursive: true });
      fs.symlinkSync(outsideDir, seatHome);

      const adapter = new CodexRuntimeAdapter({ tmux: mockTmuxAdapter(), stateDir, fsOps: realFsOps });
      const startupFile = makeGuidanceFile(specDir, "role.md", "Should never escape.");
      const res = await adapter.deliverStartup([startupFile], makeBinding("n-codex-anc", sName, repoDir, { codexManagedBlockDestination: "seat_home" }));

      expect(res.delivered).toBe(0);
      expect(res.failed.length).toBeGreaterThan(0);
      expect(res.failed[0]?.error).toMatch(/symlinked directory/i);
      expect(fs.existsSync(nodePath.join(outsideDir, "AGENTS.md"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F1 (Pi leaf symlink): atomically replaces leaf symlink with seat-owned regular file without mutating shared target or repo AGENTS.md", async () => {
    const tmp = makeRealTempDir("openrig-u6-pi-leaf-");
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const stateRoot = nodePath.join(tmp, "state", "pi");
      const sharedDir = nodePath.join(tmp, "shared");
      const specDir = nodePath.join(tmp, "spec");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });

      const repoAgents = nodePath.join(repoDir, "AGENTS.md");
      const sharedAgents = nodePath.join(sharedDir, "AGENTS.md");
      fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS.md\nKeep clean.\n", "utf-8");
      fs.writeFileSync(sharedAgents, "Global operator Pi rules\n", "utf-8");

      const sName = sessionName("dev-pi-leaf@demo");
      const agentDir = piSeatPaths(stateRoot, sName).agentDir;
      fs.mkdirSync(agentDir, { recursive: true });
      const seatAgents = nodePath.join(agentDir, "AGENTS.md");
      fs.symlinkSync(sharedAgents, seatAgents);

      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux: mockTmuxAdapter(),
        stateRoot,
        runnerEntryPath: "/fake/pi-runner.js",
        fsOps: realFsOps,
      });
      const startupFile = makeGuidanceFile(specDir, "role.md", "You are the Pi architect.");
      const res = await adapter.deliverStartup([startupFile], makeBinding("n-pi-leaf", sName, repoDir, { piManagedBlockDestination: "seat_home" }));

      expect(res.delivered).toBe(1);
      expect(res.failed).toHaveLength(0);
      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS.md\nKeep clean.\n");
      expect(fs.readFileSync(sharedAgents, "utf-8")).toBe("Global operator Pi rules\n");
      expect(fs.lstatSync(seatAgents).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(seatAgents).isFile()).toBe(true);
      const seatText = fs.readFileSync(seatAgents, "utf-8");
      expect(seatText).toContain("Global operator Pi rules");
      expect(seatText).toContain("You are the Pi architect.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F1 (Pi ancestor symlink): refuses to write through a symlinked agent dir or seat root", async () => {
    const tmp = makeRealTempDir("openrig-u6-pi-anc-");
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const stateRoot = nodePath.join(tmp, "state", "pi");
      const outsideDir = nodePath.join(tmp, "outside");
      const specDir = nodePath.join(tmp, "spec");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const sName = sessionName("dev-pi-anc@demo");
      const paths = piSeatPaths(stateRoot, sName);
      fs.mkdirSync(paths.seatRoot, { recursive: true });
      fs.symlinkSync(outsideDir, paths.agentDir);

      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux: mockTmuxAdapter(),
        stateRoot,
        runnerEntryPath: "/fake/pi-runner.js",
        fsOps: realFsOps,
      });
      const startupFile = makeGuidanceFile(specDir, "role.md", "Must not escape Pi seat home.");
      const res = await adapter.deliverStartup([startupFile], makeBinding("n-pi-anc", sName, repoDir, { piManagedBlockDestination: "seat_home" }));

      expect(res.delivered).toBe(0);
      expect(res.failed.length).toBeGreaterThan(0);
      expect(res.failed[0]?.error).toMatch(/symlinked directory/i);
      expect(fs.existsSync(nodePath.join(outsideDir, "AGENTS.md"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Pi seat_home isolates each seat into its own PI_CODING_AGENT_DIR/AGENTS.md and leaves repo AGENTS.md untouched", async () => {
    const tmp = makeRealTempDir("openrig-u6-pi-iso-");
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const stateRoot = nodePath.join(tmp, "state", "pi");
      const specDir = nodePath.join(tmp, "spec");
      fs.mkdirSync(repoDir, { recursive: true });
      const repoAgents = nodePath.join(repoDir, "AGENTS.md");
      fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS.md\nKeep clean.\n", "utf-8");

      const seatA = sessionName("dev-a@demo");
      const seatB = sessionName("dev-b@demo");
      const adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux: mockTmuxAdapter(),
        stateRoot,
        runnerEntryPath: "/fake/pi-runner.js",
        fsOps: realFsOps,
      });

      await adapter.deliverStartup([makeGuidanceFile(specDir, "role-a.md", "Role A guidance")], makeBinding("dev.a", seatA, repoDir, { piManagedBlockDestination: "seat_home" }));
      await adapter.deliverStartup([makeGuidanceFile(specDir, "role-b.md", "Role B guidance")], makeBinding("dev.b", seatB, repoDir, { piManagedBlockDestination: "seat_home" }));

      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS.md\nKeep clean.\n");
      const agentsA = nodePath.join(piSeatPaths(stateRoot, seatA).agentDir, "AGENTS.md");
      const agentsB = nodePath.join(piSeatPaths(stateRoot, seatB).agentDir, "AGENTS.md");
      expect(fs.readFileSync(agentsA, "utf-8")).toContain("Role A guidance");
      expect(fs.readFileSync(agentsA, "utf-8")).not.toContain("Role B guidance");
      expect(fs.readFileSync(agentsB, "utf-8")).toContain("Role B guidance");
      expect(fs.readFileSync(agentsB, "utf-8")).not.toContain("Role A guidance");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("seatGuidance resolves seatHomeAgentsPath for both Codex and Pi restores", () => {
    const guardedRead: GuardedReadOps = {
      realpath: (p) => p,
      openNoFollow: () => { throw new Error("unused"); },
      fstat: () => { throw new Error("unused"); },
      read: () => 0,
      close: () => undefined,
      pathIdentity: () => { throw new Error("unused"); },
    };
    const startupCtx: NodeStartupSnapshot = {
      runtime: "pi",
      resolvedStartupFiles: [],
      startupActions: [],
      projectionEntries: [],
    };
    const piRes = seatGuidance(
      startupCtx,
      "/repo",
      null,
      () => false,
      () => "",
      guardedRead,
      "/openrig-home/state/pi/dev-a@demo/agent/AGENTS.md",
    );
    expect(piRes?.targetPath).toBe("/openrig-home/state/pi/dev-a@demo/agent/AGENTS.md");
  });

  it("F2 (legacy-rig teardown regression pin): legacy rig NEVER strips through symlinked CODEX_HOME/AGENTS.md -> shared ~/.codex/AGENTS.md", async () => {
    const tmp = makeRealTempDir("openrig-u6-td-legacy-");
    const db = createFullTestDb();
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const sharedDir = nodePath.join(tmp, "shared-codex");
      const codexSeatDir = nodePath.join(tmp, "codex-homes", "dev-codex@legacy");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });
      fs.mkdirSync(codexSeatDir, { recursive: true });

      const rawFs = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
      };
      // Shared ~/.codex/AGENTS.md contains a foreign managed block that legacy teardown must NEVER touch!
      const sharedAgents = nodePath.join(sharedDir, "AGENTS.md");
      fs.writeFileSync(sharedAgents, "# Shared Operator Rules\n", "utf-8");
      mergeManagedBlock(rawFs, sharedAgents, "foreign.md", "Foreign managed block in shared ~/.codex/AGENTS.md");
      const sharedBefore = fs.readFileSync(sharedAgents, "utf-8");

      const seatAgentsLink = nodePath.join(codexSeatDir, "AGENTS.md");
      fs.symlinkSync(sharedAgents, seatAgentsLink);

      // Repo AGENTS.md has this legacy rig's block (which SHOULD be stripped)
      const repoAgents = nodePath.join(repoDir, "AGENTS.md");
      fs.writeFileSync(repoAgents, "# Repo Rules\n", "utf-8");
      mergeManagedBlock(rawFs, repoAgents, "role.md", "Legacy rig block in repo");

      const rId = rigId("rig-td-legacy");
      const nId = nodeId("node-codex-legacy");
      const sName = sessionName("dev-codex@legacy");
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run(rId, "legacy", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        nId, rId, "dev.codex", "engineer", "codex", repoDir, "2026-12-04T00:00:00Z",
      );
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)").run(
        "sess-legacy", nId, sName, "exited", "2026-12-04T00:00:00Z",
      );

      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      // Destination stays null (legacy) — NOT seat_home!
      expect(rigRepo.getRigManagedBlockDestination(rId, "codex")).toBeNull();
      const sessionRecords = new SqliteSessionRecords(db);
      const rigRecords = new SqliteRigRecords(db, composedRigRepo);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const snapshotCapture = new SnapshotCapture({
        store: new SqliteSnapshotCaptureStore(db),
        podRepo: new SqlitePodRepository(db),
        rigRepo,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo: new SqliteSnapshotRepository(db),
        checkpointStore: new SqliteCheckpointStore(db),
        continuityStates: new SqliteContinuityStates(db),
      });
      const teardown = new RigTeardownOrchestrator({ platform: process.platform,
        storage: new SqliteRigTeardownStorage(db),
        files: nodeRigTeardownFiles,
        rigRepo,
        sessionRecords,
        rigRecords,
        eventBus,
        snapshotCapture,
        tmuxAdapter: mockTmuxAdapter(),
        seatHomeAgentsPath: (rt, sess) => (rt === "codex" && sess === sName ? seatAgentsLink : null),
        seatHomeFs: nodeSeatHomeAgentsFsOps,
      });

      const res = await teardown.teardown(rId);
      expect(res.alreadyStopped).toBe(true);
      // Shared file and symlink are 100% untouched!
      expect(fs.lstatSync(seatAgentsLink).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(sharedAgents, "utf-8")).toBe(sharedBefore);
      // Repo AGENTS.md had its legacy block stripped cleanly
      expect(fs.readFileSync(repoAgents, "utf-8")).toContain("# Repo Rules");
      expect(fs.readFileSync(repoAgents, "utf-8")).not.toContain("Legacy rig block in repo");
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F2 (seat_home teardown): strips managed blocks from seat-owned regular file, refuses leaf/ancestor symlinks, leaves repo AGENTS.md untouched", async () => {
    const tmp = makeRealTempDir("openrig-u6-td-seathome-");
    const db = createFullTestDb();
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const piAgentDir = nodePath.join(tmp, "pi-seat", "agent");
      const sharedDir = nodePath.join(tmp, "shared-pi");
      const linkedSeatDir = nodePath.join(tmp, "pi-seat-linked", "agent");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(piAgentDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });
      fs.mkdirSync(linkedSeatDir, { recursive: true });

      const repoAgents = nodePath.join(repoDir, "AGENTS.md");
      const seatAgents = nodePath.join(piAgentDir, "AGENTS.md");
      const sharedAgents = nodePath.join(sharedDir, "AGENTS.md");
      const linkedSeatAgents = nodePath.join(linkedSeatDir, "AGENTS.md");
      fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS\nNever touch.\n", "utf-8");

      const rawFs = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
      };
      fs.writeFileSync(seatAgents, "# Seat Local Header\n", "utf-8");
      mergeManagedBlock(rawFs, seatAgents, "role.md", "OpenRig managed role block");
      fs.writeFileSync(sharedAgents, "# Shared Pi Header\n", "utf-8");
      mergeManagedBlock(rawFs, sharedAgents, "shared.md", "Foreign block must survive");
      const sharedBefore = fs.readFileSync(sharedAgents, "utf-8");
      fs.symlinkSync(sharedAgents, linkedSeatAgents);

      const rId = rigId("rig-td-64");
      const nRegular = nodeId("node-pi-regular");
      const nSymlink = nodeId("node-pi-symlink");
      const sRegular = sessionName("dev-pi@demo");
      const sSymlink = sessionName("dev-pi-link@demo");
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run(rId, "demo", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        nRegular, rId, "dev.pi", "engineer", "pi", repoDir, "2026-12-04T00:00:00Z",
      );
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        nSymlink, rId, "dev.pi-link", "engineer", "pi", repoDir, "2026-12-04T00:00:00Z",
      );
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)").run(
        "sess-64-a", nRegular, sRegular, "exited", "2026-12-04T00:00:00Z",
      );
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)").run(
        "sess-64-b", nSymlink, sSymlink, "exited", "2026-12-04T00:00:00Z",
      );

      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      rigRepo.setRigManagedBlockDestination(rId, "pi", "seat_home");
      const sessionRecords = new SqliteSessionRecords(db);
      const rigRecords = new SqliteRigRecords(db, composedRigRepo);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const snapshotCapture = new SnapshotCapture({
        store: new SqliteSnapshotCaptureStore(db),
        podRepo: new SqlitePodRepository(db),
        rigRepo,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo: new SqliteSnapshotRepository(db),
        checkpointStore: new SqliteCheckpointStore(db),
        continuityStates: new SqliteContinuityStates(db),
      });
      const teardown = new RigTeardownOrchestrator({ platform: process.platform,
        storage: new SqliteRigTeardownStorage(db),
        files: nodeRigTeardownFiles,
        rigRepo,
        sessionRecords,
        rigRecords,
        eventBus,
        snapshotCapture,
        tmuxAdapter: mockTmuxAdapter(),
        seatHomeAgentsPath: (rt, sess) => {
          if (rt !== "pi") return null;
          if (sess === sRegular) return seatAgents;
          if (sess === sSymlink) return linkedSeatAgents;
          return null;
        },
        seatHomeFs: nodeSeatHomeAgentsFsOps,
      });

      const res = await teardown.teardown(rId);
      expect(res.alreadyStopped).toBe(true);
      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS\nNever touch.\n");
      expect(fs.readFileSync(seatAgents, "utf-8")).toContain("# Seat Local Header");
      expect(fs.readFileSync(seatAgents, "utf-8")).not.toContain("OpenRig managed role block");
      // Symlinked leaf was NOT stripped and shared target was NOT mutated!
      expect(fs.lstatSync(linkedSeatAgents).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(sharedAgents, "utf-8")).toBe(sharedBefore);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F3 (restore guidance repair): replaces leaf symlink atomically without mutating shared target and refuses symlinked ancestors", () => {
    const tmp = makeRealTempDir("openrig-u6-restore-");
    try {
      const specDir = nodePath.join(tmp, "spec");
      const sharedDir = nodePath.join(tmp, "shared");
      const outsideDir = nodePath.join(tmp, "outside");
      const leafSeatDir = nodePath.join(tmp, "state", "seat-leaf", "agent");
      const ancSeatRoot = nodePath.join(tmp, "state", "seat-anc");
      fs.mkdirSync(specDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(leafSeatDir, { recursive: true });
      fs.mkdirSync(ancSeatRoot, { recursive: true });

      const roleSrc = nodePath.join(specDir, "role.md");
      fs.writeFileSync(roleSrc, "Restored role guidance", "utf-8");

      const sharedAgents = nodePath.join(sharedDir, "AGENTS.md");
      fs.writeFileSync(sharedAgents, "Shared global rules\n", "utf-8");
      const leafSeatAgents = nodePath.join(leafSeatDir, "AGENTS.md");
      fs.symlinkSync(sharedAgents, leafSeatAgents);

      const baseFs = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
        mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
      };
      const guardedRead = guardedReadOpsFrom(fs);

      // 1. Leaf symlink case: replaced atomically with regular seat-owned file, shared untouched
      const leafRepair = restoreMissingGuidance(
        { targetPath: leafSeatAgents, items: [{ blockId: "role.md", sourcePath: roleSrc }] },
        createSeatHomeManagedBlockFsOps(nodeSeatHomeAgentsFsOps, leafSeatAgents, baseFs),
        guardedRead,
        UNAVAILABLE_WORKSPACE_REPOSITORY,
        nodeGeneratedFileHygieneFiles,
        nodeMonotonicClock,
      );
      expect(leafRepair.restored).toEqual(["role.md"]);
      expect(leafRepair.gaps).toHaveLength(0);
      expect(fs.readFileSync(sharedAgents, "utf-8")).toBe("Shared global rules\n");
      expect(fs.lstatSync(leafSeatAgents).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(leafSeatAgents, "utf-8")).toContain("Shared global rules");
      expect(fs.readFileSync(leafSeatAgents, "utf-8")).toContain("Restored role guidance");

      // 2. Ancestor symlink case: refused with gap, outside directory untouched
      const ancAgentDir = nodePath.join(ancSeatRoot, "agent");
      fs.symlinkSync(outsideDir, ancAgentDir);
      const ancSeatAgents = nodePath.join(ancAgentDir, "AGENTS.md");
      const ancRepair = restoreMissingGuidance(
        { targetPath: ancSeatAgents, items: [{ blockId: "role.md", sourcePath: roleSrc }] },
        createSeatHomeManagedBlockFsOps(nodeSeatHomeAgentsFsOps, ancSeatAgents, baseFs),
        guardedRead,
        UNAVAILABLE_WORKSPACE_REPOSITORY,
        nodeGeneratedFileHygieneFiles,
        nodeMonotonicClock,
      );
      expect(ancRepair.restored).toHaveLength(0);
      expect(ancRepair.gaps.join("\n")).toMatch(/symlinked directory/i);
      expect(fs.existsSync(nodePath.join(outsideDir, "AGENTS.md"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F5 (startup.ts wiring pin): production createDaemon wires seatHomeAgentsPath and seatHomeFs into RigTeardownOrchestrator", async () => {
    const tmp = makeRealTempDir("openrig-u6-startup-");
    const dbFile = nodePath.join(tmp, "daemon.db");
    const repoDir = nodePath.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const repoAgents = nodePath.join(repoDir, "AGENTS.md");
    fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS\nNever touch.\n", "utf-8");

    const rId = rigId("rig-u6-wired");
    const nId = nodeId("node-u6-wired");
    const sName = sessionName(`dev-pi-u6-${String(process.pid)}@wired`);
    const piStateDir = nodePath.join(OPENRIG_HOME, "state", "pi");
    const seatAgents = nodePath.join(piSeatPaths(piStateDir, sName).agentDir, "AGENTS.md");
    fs.mkdirSync(nodePath.dirname(seatAgents), { recursive: true });
    fs.writeFileSync(seatAgents, "# Seat Local Header\n", "utf-8");
    mergeManagedBlock(
      {
        exists: (p) => fs.existsSync(p),
        readFile: (p) => fs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
      },
      seatAgents,
      "role.md",
      "Wired teardown managed block",
    );
    expect(fs.readFileSync(seatAgents, "utf-8")).toContain("Wired teardown managed block");

    const seeded = createDb(dbFile);
    migrate(seeded, ALL_MIGRATIONS);
    seeded.prepare("INSERT INTO rigs (id, name, pi_managed_block_destination) VALUES (?, 'u6-wired', 'seat_home')").run(rId);
    seeded.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, 'dev.pi', 'engineer', 'pi', ?)").run(nId, rId, repoDir);
    seeded.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('s-u6', ?, ?, 'exited', '2026-12-04 10:00:00')").run(nId, sName);
    seeded.close();

    const argvExec: ArgvExecFn = () => Promise.resolve("");
    const daemon = await createDaemon({ dbPath: dbFile, argvExec });
    try {
      const res = await daemon.deps.teardownOrchestrator.teardown(rId);
      expect(res.alreadyStopped).toBe(true);
      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS\nNever touch.\n");
      expect(fs.readFileSync(seatAgents, "utf-8")).toContain("# Seat Local Header");
      expect(fs.readFileSync(seatAgents, "utf-8")).not.toContain("Wired teardown managed block");
    } finally {
      daemon.hcCoreWatch?.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      if (fs.existsSync(seatAgents)) fs.unlinkSync(seatAgents);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("F3 + F5b (RestoreOrchestrator + startup.ts wiring pin): createDaemon wires seatHomeAgentsPath and seatHomeFs into RestoreOrchestrator so symlinked seat_home AGENTS.md is repaired atomically without mutating shared target", async () => {
    const tmp = makeRealTempDir("openrig-u6-restore-wired-");
    const dbFile = nodePath.join(tmp, "daemon.db");
    const repoDir = nodePath.join(tmp, "repo");
    const specDir = nodePath.join(tmp, "spec");
    const sharedDir = nodePath.join(tmp, "shared");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(specDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const repoAgents = nodePath.join(repoDir, "AGENTS.md");
    fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS\nNever touch.\n", "utf-8");
    const roleSrc = nodePath.join(specDir, "role.md");
    fs.writeFileSync(roleSrc, "Restored via RestoreOrchestrator", "utf-8");
    const sharedAgents = nodePath.join(sharedDir, "AGENTS.md");
    fs.writeFileSync(sharedAgents, "# Shared Global Rules\n", "utf-8");

    const rId = rigId(`rig-u6-rw-${String(process.pid)}`);
    const rigName = `u6-rw-${String(process.pid)}`;
    const nId = nodeId("node-u6-restore-wired");
    const sName = sessionName(`dev-pi@${rigName}`);
    const piStateDir = nodePath.join(OPENRIG_HOME, "state", "pi");
    const paths = piSeatPaths(piStateDir, sName);
    const seatAgents = nodePath.join(paths.agentDir, "AGENTS.md");
    const sessionFile = nodePath.join(paths.sessionsDir, "wired-restore.jsonl");
    fs.mkdirSync(paths.agentDir, { recursive: true });
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"u6-wired-1"}\n', "utf-8");
    if (fs.existsSync(seatAgents)) fs.unlinkSync(seatAgents);
    fs.symlinkSync(sharedAgents, seatAgents);

    const seeded = createDb(dbFile);
    migrate(seeded, ALL_MIGRATIONS);
    seeded.prepare("INSERT INTO rigs (id, name, pi_managed_block_destination) VALUES (?, ?, 'seat_home')").run(rId, rigName);
    seeded.prepare("INSERT INTO pods (id, rig_id, label) VALUES ('pod-dev', ?, 'dev')").run(rId);
    seeded.prepare("INSERT INTO nodes (id, rig_id, pod_id, logical_id, role, runtime, cwd) VALUES (?, ?, 'pod-dev', 'dev.pi', 'engineer', 'pi', ?)").run(nId, rId, repoDir);
    seeded.prepare("INSERT INTO sessions (id, node_id, session_name, status, restore_policy, resume_type, resume_token, resume_provenance, created_at) VALUES ('s-u6r', ?, ?, 'running', 'resume_if_possible', 'pi_session_file', ?, 'hook', '2026-12-04 10:00:00')").run(nId, sName, sessionFile);
    seeded.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'pi')").run(
      nId,
      JSON.stringify([{
        path: "role.md",
        absolutePath: roleSrc,
        ownerRoot: specDir,
        deliveryHint: "guidance_merge",
        required: false,
        appliesOn: ["fresh_start", "restore"],
      }]),
    );
    seeded.close();

    const createdSessions: Set<string> = new Set();
    const argvExec: ArgvExecFn = (argv) => {
      const sub = argv[1];
      if (sub === "has-session") {
        const target = argv[3] ?? "";
        if (createdSessions.has(target)) return Promise.resolve("");
        return Promise.reject(new Error("can't find session"));
      }
      if (sub === "new-session") {
        const idx = argv.indexOf("-s");
        if (idx >= 0 && argv[idx + 1]) createdSessions.add(must(argv[idx + 1]));
        return Promise.resolve("");
      }
      if (sub === "list-sessions") return Promise.resolve([...createdSessions].join("\n"));
      if (sub === "list-panes") return Promise.resolve(`%1|0|${repoDir}|1|120|40\n`);
      if (sub === "display-message") {
        const fmt = argv[argv.length - 1] ?? "";
        if (fmt.includes("pane_pid")) return Promise.resolve("4242\n");
        if (fmt.includes("pane_current_command")) return Promise.resolve("node\n");
      }
      if (sub === "capture-pane") return Promise.resolve("[pi-runner] READY\n");
      return Promise.resolve("");
    };

    const daemon = await createDaemon({ dbPath: dbFile, argvExec });
    try {
      // Mark running for snapshot capture, then exited before restore (createDaemon's startup reconcile marked the absent session detached).
      daemon.db.prepare("UPDATE sessions SET status = 'running' WHERE id = 's-u6r'").run();
      const snap = daemon.deps.snapshotCapture.captureSnapshot(rId, "manual");
      daemon.db.prepare("UPDATE sessions SET status = 'exited' WHERE id = 's-u6r'").run();
      const restored = await daemon.deps.restoreOrchestrator.orchestrator.restore(snap.id, { adapters: daemon.deps.runtimeAdapters });
      expect(restored.ok, JSON.stringify(restored)).toBe(true);
      if (restored.ok) {
        expect(restored.result.warnings.join("\n")).not.toContain("skipped seat_home AGENTS.md repair");
      }
      expect(fs.lstatSync(seatAgents).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(sharedAgents, "utf-8")).toBe("# Shared Global Rules\n");
      expect(fs.readFileSync(seatAgents, "utf-8")).toContain("# Shared Global Rules");
      expect(fs.readFileSync(seatAgents, "utf-8")).toContain("Restored via RestoreOrchestrator");
      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS\nNever touch.\n");
    } finally {
      daemon.hcCoreWatch?.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      if (fs.existsSync(seatAgents)) fs.unlinkSync(seatAgents);
      if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
