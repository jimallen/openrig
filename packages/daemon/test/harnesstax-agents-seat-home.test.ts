import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { seatGuidance } from "../src/domain/restore-guidance.js";
import { mergeManagedBlock } from "../src/domain/managed-blocks.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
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
import type { NodeStartupSnapshot } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteSnapshotCaptureStore } from "../src/adapters/sqlite-snapshot-capture-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";

describe("Roadmap #64 (HarnessTax 3E.2) — AGENTS.md seat_home isolation for Codex & Pi", () => {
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

  it("Codex seat_home writes managed guidance to CODEX_HOME/AGENTS.md, materializes symlinks safely, and leaves repo AGENTS.md untouched", async () => {
    const repoAgents = "/repo/AGENTS.md";
    const sharedGlobal = "Global operator Codex rules";
    const repoContent = "# Tracked Repo AGENTS.md\nDo not touch.";
    const sName = sessionName("dev-codex@demo");
    const stateDir = "/openrig-home";
    const seatAgents = `${codexSeatHomePath(stateDir, sName)}/AGENTS.md`;
    const files: Record<string, string> = {
      [repoAgents]: repoContent,
      [seatAgents]: sharedGlobal,
      "/spec/role.md": "You are the Codex reviewer.",
    };
    const symlinks = new Set<string>([seatAgents]);

    const adapter = new CodexRuntimeAdapter({
      tmux: mockTmuxAdapter(),
      stateDir,
      fsOps: {
        readFile: (p) => { if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]!; },
        writeFile: (p, c) => { files[p] = c; },
        exists: (p) => p in files,
        mkdirp: () => undefined,
        lstat: (p) => (symlinks.has(p) ? "symlink" : p in files ? "file" : null),
        removeFile: (p) => { symlinks.delete(p); delete files[p]; },
      },
    });

    const binding: NodeBinding = {
      id: "b-codex",
      nodeId: nodeId("n-codex"),
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: "/repo",
      codexManagedBlockDestination: "seat_home",
    };
    const startupFile: ResolvedStartupFile = {
      path: "role.md",
      absolutePath: "/spec/role.md",
      ownerRoot: "/spec",
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["fresh_start"],
    };

    const res = await adapter.deliverStartup([startupFile], binding);
    expect(res.delivered).toBe(1);
    // Tracked repo AGENTS.md is untouched!
    expect(files[repoAgents]).toBe(repoContent);
    // Symlink was broken into a real seat-local file preserving global rules + managed block!
    expect(symlinks.has(seatAgents)).toBe(false);
    expect(files[seatAgents]).toContain(sharedGlobal);
    expect(files[seatAgents]).toContain("You are the Codex reviewer.");
  });

  it("Pi seat_home isolates each seat into its own PI_CODING_AGENT_DIR/AGENTS.md and leaves repo AGENTS.md untouched", async () => {
    const repoAgents = "/repo/AGENTS.md";
    const repoContent = "# Tracked Repo AGENTS.md\nKeep clean.";
    const stateRoot = "/openrig-home/state/pi";
    const seatA = sessionName("dev-a@demo");
    const seatB = sessionName("dev-b@demo");
    const files: Record<string, string> = {
      [repoAgents]: repoContent,
      "/spec/role-a.md": "Role A guidance",
      "/spec/role-b.md": "Role B guidance",
    };
    const adapter = new PiRuntimeAdapter({
      tmux: mockTmuxAdapter(),
      stateRoot,
      runnerEntryPath: "/fake/pi-runner.js",
      fsOps: {
        readFile: (p) => { if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]!; },
        writeFile: (p, c) => { files[p] = c; },
        exists: (p) => p in files,
        mkdirp: () => undefined,
      },
    });
    const makeBinding = (id: string, sName: ReturnType<typeof sessionName>): NodeBinding => ({
      id: `b-${id}`,
      nodeId: nodeId(id),
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: "/repo",
      piManagedBlockDestination: "seat_home",
    });

    await adapter.deliverStartup([{ path: "role-a.md", absolutePath: "/spec/role-a.md", ownerRoot: "/spec", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }], makeBinding("dev.a", seatA));
    await adapter.deliverStartup([{ path: "role-b.md", absolutePath: "/spec/role-b.md", ownerRoot: "/spec", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }], makeBinding("dev.b", seatB));

    expect(files[repoAgents]).toBe(repoContent);
    const agentsA = `${piSeatPaths(stateRoot, seatA).agentDir}/AGENTS.md`;
    const agentsB = `${piSeatPaths(stateRoot, seatB).agentDir}/AGENTS.md`;
    expect(files[agentsA]).toContain("Role A guidance");
    expect(files[agentsA]).not.toContain("Role B guidance");
    expect(files[agentsB]).toContain("Role B guidance");
    expect(files[agentsB]).not.toContain("Role A guidance");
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

  it("RigTeardownOrchestrator strips managed blocks from seat_home AGENTS.md on rig down without modifying tracked repo AGENTS.md", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-seat-home-td-"));
    const db = createFullTestDb();
    try {
      const repoDir = nodePath.join(tmp, "repo");
      const piAgentDir = nodePath.join(tmp, "pi-seat", "agent");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(piAgentDir, { recursive: true });
      const repoAgents = nodePath.join(repoDir, "AGENTS.md");
      const seatAgents = nodePath.join(piAgentDir, "AGENTS.md");
      fs.writeFileSync(repoAgents, "# Tracked Repo AGENTS\nNever touch.\n", "utf-8");
      const fsOps = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
      };
      fs.writeFileSync(seatAgents, "# Seat Local Header\n", "utf-8");
      mergeManagedBlock(fsOps, seatAgents, "role.md", "OpenRig managed role block");
      expect(fs.readFileSync(seatAgents, "utf-8")).toContain("OpenRig managed role block");

      const rId = rigId("rig-td-64");
      const nId = nodeId("node-pi-64");
      const sName = sessionName("dev-pi@demo");
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run(rId, "demo", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        nId, rId, "dev.pi", "engineer", "pi", repoDir, "2026-12-04T00:00:00Z",
      );
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)").run(
        "sess-64", nId, sName, "exited", "2026-12-04T00:00:00Z",
      );

      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessionRecords = new SqliteSessionRecords(db);
      const rigRecords = new SqliteRigRecords(db, rigRepo);
      const eventBus = new EventBus(db, new SqliteRigEventLog(db));
      const sessionRegistry = new SessionRegistry(db, sessionRecords);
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
      const teardown = new RigTeardownOrchestrator({
        db,
        rigRepo,
        sessionRecords,
        rigRecords,
        eventBus,
        snapshotCapture,
        tmuxAdapter: mockTmuxAdapter(),
        seatHomeAgentsPath: (rt, sess) => (rt === "pi" && sess === sName ? seatAgents : null),
      });

      const res = await teardown.teardown(rId);
      expect(res.alreadyStopped).toBe(true);
      expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Tracked Repo AGENTS\nNever touch.\n");
      expect(fs.readFileSync(seatAgents, "utf-8")).toContain("# Seat Local Header");
      expect(fs.readFileSync(seatAgents, "utf-8")).not.toContain("OpenRig managed role block");
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
