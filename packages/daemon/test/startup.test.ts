import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
import { timeTextOf } from "../src/domain/time-values.js";
import * as invalidatorPorts from "../src/adapters/occupant-invalidator-ports.js";
import type { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import { Writable } from "node:stream";
import { timestampDaemonOutput } from "../src/adapters/daemon-log-timestamps.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { collectAllowlistedProviderAuthEnv, createDaemon } from "../src/startup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { StreamStore } from "../src/domain/stream-store.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { DEFAULT_SYSTEM_WORLD_MANIFEST } from "../src/domain/system-world.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import type { TerminalServiceDeps } from "../src/domain/terminal/terminal-service.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
/** A tmux exec fake that answers new-session with a pane id and keeps what every `source-file` script said at the
 *  moment tmux was told to read it (the daemon removes the file afterwards). Credentials reach a launched seat
 *  through that script, never through the new-session command line (OF-46). */
function credentialCapturingTmux() {
  const scripts: string[] = [];
  const tmuxExec = vi.fn<ExecFn>((cmd: string) => {
    if (cmd.startsWith("tmux source-file ")) scripts.push(fs.readFileSync(cmd.slice("tmux source-file ".length).replace(/^'|'$/g, ""), "utf8"));
    return Promise.resolve(cmd.includes("tmux new-session") ? "%1\n" : "");
  });
  return { tmuxExec, credentials: () => scripts.join("\n") };
}

function saveEnv(...names: string[]): Record<string, string | undefined> {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  restoreDaemonFixtureEnvironment(new Map(Object.entries(saved)));
}

function seedDbWithStaleSessions(dbPath: string, rigs: { rigName: string; logicalId: string; sessionName: string }[]) {
  const db = createDb(dbPath);
  migrate(db, [coreSchema, bindingsSessionsSchema, eventsSchema, nodeSpecFieldsSchema, checkpointsSchema, agentspecRebootSchema]);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));

  for (const r of rigs) {
    const rig = rigRepo.createRig(r.rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId(r.logicalId));
    const session = sessionRegistry.registerSession(node.id, mintSessionName(r.sessionName));
    // Seed the old schema directly; createDaemon must apply newer migrations.
    db.prepare("UPDATE sessions SET status = 'running', last_seen_at = datetime('now') WHERE id = ?").run(session.id);
  }

  db.close();
}

/** OF-177: one ARCHIVED rig whose seat's row still reads `running` (the cel-track shape), plus one live rig. */
function seedArchivedZombie(dbPath: string) {
  const db = createDb(dbPath);
  migrate(db, [coreSchema, bindingsSessionsSchema, eventsSchema, nodeSpecFieldsSchema, checkpointsSchema, agentspecRebootSchema, rigArchiveSchema]);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  for (const [rigName, sessionName] of [["cel-track", "exec-cos@cel-track"], ["live-rig", "dev@live-rig"]] as const) {
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId("seat"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    db.prepare("UPDATE sessions SET status = 'running', last_seen_at = datetime('now') WHERE id = ?").run(session.id);
    if (rigName === "cel-track") rigRepo.archiveRig(rig.id);
  }
  db.close();
}

function statusesBySession(db: { prepare: (sql: string) => { all: () => unknown[] } }): Record<string, string> {
  const rows = db.prepare("SELECT session_name AS n, status AS s FROM sessions").all() as { n: string; s: string }[];
  return Object.fromEntries(rows.map((r) => [r.n, r.s]));
}

describe("createDaemon startup composition", () => {
  function requiredOpenrigHome(value: string | undefined): string {
    if (value === undefined) throw new Error("daemon OPENRIG_HOME missing");
    return value;
  }

  it("refuses a missing daemon OPENRIG_HOME in the launch fixture", () => {
    expect(() => requiredOpenrigHome(undefined)).toThrow("daemon OPENRIG_HOME missing");
    expect(requiredOpenrigHome("/fixture")).toBe("/fixture");
  });
  // V0.3.1 slice 05 kernel-rig-as-default — startup tests construct
  // the daemon without booting the kernel rig. The kernel-boot path
  // is exercised separately in kernel-boot.test.ts (unit) +
  // kernel-rig-spec-validate-census.test.ts (variant gate); these tests
  // assert the surrounding daemon-composition contract, so the
  // OPENRIG_NO_KERNEL=1 escape hatch keeps them fast + deterministic
  // regardless of the host's runtime-auth state.
  beforeAll(() => {
    process.env["OPENRIG_NO_KERNEL"] = "1";
  });
  afterAll(() => {
    delete process.env["OPENRIG_NO_KERNEL"];
  });

  it.each(["rig", "pod"] as const)("terminal %s view selects an exact rig id before another rig's name", async (view) => {
    const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(daemon.db));
      const selected = repo.createRig("selected");
      const lookalike = repo.createRig(selected.id);
      const pods = new SqlitePodRepository(daemon.db);
      const selectedPod = pods.createPod(selected.id, "dev", "Dev");
      const otherPod = pods.createPod(lookalike.id, "dev", "Dev");
      repo.addNode(selected.id, mintLogicalId("dev.selected"), { podId: selectedPod.id });
      repo.addNode(lookalike.id, mintLogicalId("dev.other"), { podId: otherPod.id });
      const terminal = must(daemon.deps.terminalService);
      const ports = Reflect.get(terminal, "deps") as TerminalServiceDeps;
      const rows = view === "rig" ? await ports.listRigSeats(selected.id) : await ports.listPodSeats(selected.id, "dev");
      expect(rows?.map((row) => row.logicalId)).toEqual(["dev.selected"]);
      if (view === "rig") {
        if (!ports.listRigSeatsBatch) throw new Error("Expected listRigSeatsBatch");
        const batch = await ports.listRigSeatsBatch([selected.id]);
        expect(batch.get(selected.id)?.map((row) => row.logicalId)).toEqual(["dev.selected"]);
      }
      repo.createRig("duplicate");
      repo.createRig("duplicate");
      const ambiguous = view === "rig" ? await ports.listRigSeats("duplicate") : await ports.listPodSeats("duplicate", "dev");
      expect(ambiguous).toBeNull();
      if (view === "rig") {
        if (!ports.listRigSeatsBatch) throw new Error("Expected listRigSeatsBatch");
        const batch = await ports.listRigSeatsBatch(["duplicate"]);
        expect(batch.has("duplicate")).toBe(false);
      }
    } finally { daemon.db.close(); }
  }, 30000);

  it("createDaemon runs no cmux command at startup (cmux was removed; positive control: tmuxExec saw other commands)", async () => {
    const seen: string[] = [];
    const tmuxExec: ExecFn = (cmd) => { seen.push(cmd); return Promise.resolve(""); };

    const { db } = await createDaemon({ tmuxExec });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((cmd) => /cmux/i.test(cmd))).toEqual([]);

    db.close();
  });

  // Slice 51-01 stub-runtime — STEP 2 (Registry-B composition, RED-first): the PRODUCTION runtime-adapter
  // registry assembled by createDaemon must register the "stub" adapter, so a runtime:stub seat resolves at
  // the exposed AppDeps.runtimeAdapters map (NOT only via a test-injected instantiator map). RED now:
  // startup.ts:898 runtimeAdapters = {claude-code, codex, pi, terminal} — no stub; goes green when the stub
  // adapter is constructed + registered (step 4). Drives the REAL createDaemon composition, not a mock.
  it("STEP2: createDaemon registers the stub adapter in the production runtimeAdapters registry [RED until startup.ts:898 adds stub]", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");
    const { db, deps } = await createDaemon({ tmuxExec });
    try {
      expect(deps.runtimeAdapters, "AppDeps.runtimeAdapters exposed").toBeDefined();
      expect(must(deps.runtimeAdapters)["stub"], "production runtimeAdapters registry must register the stub adapter").toBeDefined();
    } finally {
      db.close();
    }
  }, 30000); // createDaemon full composition can exceed the 5s default on a cold start

  // OF-32 stage 3: a seat restored fresh re-reads its rig's spec through the production instantiator, the same reader
  // `rig seat launch --fresh` uses. Without this wiring a recorded rig's fresh seats are refused (launch_unavailable).
  it("wires the production restore orchestrator to the instantiator's spec re-read", async () => {
    const { db, deps } = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const instantiator = deps.podInstantiator;
      const read = vi.spyOn(instantiator, "readSeatStartupFromSpec").mockResolvedValue({ kind: "unrecorded" });
      const reader = Reflect.get(deps.restoreOrchestrator.orchestrator, "seatStartupSource") as { readSeatStartupFromSpec: (input: unknown) => Promise<unknown> } | null;
      const input = { rigId: "r", nodeId: "n", adapter: {}, sessionName: "dev-impl@r" };
      await expect(reader?.readSeatStartupFromSpec(input)).resolves.toEqual({ kind: "unrecorded" });
      expect(read).toHaveBeenCalledWith(input);
    } finally {
      db.close();
    }
  }, 30000);

  it("wires staged replacement into the production Claude collector adapter", async () => {
    const { db, deps } = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "startup-collector-wiring-"));
    const copy = vi.spyOn(fs, "copyFileSync");
    const rename = vi.spyOn(fs, "renameSync");
    try {
      const adapter = must(deps.runtimeAdapters)["claude-code"] as ClaudeCodeAdapter;
      adapter.ensureContextCollector({ cwd });
      adapter.ensureContextCollector({ cwd });
      const dest = path.join(cwd, ".openrig/context-collector.cjs");
      expect(rename.mock.calls.filter((call) => call[1] === dest)).toHaveLength(2);
      expect(rename).toHaveBeenCalledWith(expect.any(String), dest);
      // workspaces-o9o.182: the settings.local.json write is a staged replacement too (rewriteGuardedFile), once per provision (that
      // writer has always rewritten its file): those are the only other renames.
      const settings = path.join(cwd, ".claude", "settings.local.json");
      expect(rename.mock.calls.filter((call) => call[1] !== dest).map((call) => call[1])).toEqual([settings, settings]);
      expect(copy).toHaveBeenCalledTimes(2);
      expect(copy.mock.calls.every(call => call[1] !== dest && call[2] === fs.constants.COPYFILE_EXCL)).toBe(true);
      expect(fs.readFileSync(dest, "utf8")).toBe(fs.readFileSync(must(copy.mock.calls[0])[0], "utf8"));
    } finally {
      copy.mockRestore(); rename.mockRestore(); db.close(); fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 30000);

  // GHOST-STAGE (e/Class-B) seam-coexist pin: dev-driver's fold added the invalidateRetiringOccupant
  // CALL at SeatHandoverService.commit() but no concrete invalidator was ever wired, so in production
  // the call was a silent no-op. This asserts createDaemon now constructs + injects a real
  // OccupantInvalidator — so the re-key invalidation actually FIRES (the service-level call-fires is
  // pinned separately in seat-handover-service.test.ts). Never lose a live call while deduping.
  it("wires a concrete OccupantInvalidator so the seat-handover re-key invalidation FIRES in production", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");
    const queuePort = vi.spyOn(invalidatorPorts, "occupantInvalidatorQueue");
    const { db, deps } = await createDaemon({ tmuxExec });
    try {
      expect(queuePort).toHaveBeenCalledOnce();
      expect(deps.occupantInvalidator, "AppDeps.occupantInvalidator must be constructed + injected").toBeDefined();
      expect(typeof must(deps.occupantInvalidator).invalidateRetiringOccupant).toBe("function");
      expect(invalidatorPorts.sqliteConnectionForOccupantInvalidator(must(deps.occupantInvalidator)).sharesConnectionWith(db)).toBe(true);
      expect(invalidatorPorts.sqliteConnectionForOccupantInvalidator(must(deps.occupantInvalidator)).sharesConnectionWith({})).toBe(false);
    } finally {
      queuePort.mockRestore();
      db.close();
    }
  }, 30000);

  // Slice 51-01 stub-runtime — STEP 3 (first PRODUCTION dispatch proof, RED-first): the assembled
  // PodRigInstantiator's PRIVATE adapters map (startup.ts:710 — a SEPARATE literal from the :898
  // runtimeAdapters map STEP2 checks) must DISPATCH a runtime:stub seat to the stub adapter so its
  // project() lifecycle method is REACHED. Drives the REAL createDaemon composition + the production
  // instantiate() entry (NOT a test-injected adapters map; NOT error-string absence). RED now:
  // adapters[:710] = {claude-code,codex,pi,terminal}, no stub → instantiate hits "No adapter for
  // runtime stub" (rigspec-instantiator.ts:1669) and startNode/project (:130) are never reached.
  // GREEN when step 4 registers the stub adapter at :710. The 30s timeout is HARNESS BUDGET (cold
  // createDaemon compose), not product readiness.
  it("STEP3: the assembled instantiator dispatches runtime:stub → the stub adapter's project() is REACHED [RED until startup.ts:710 adds stub]", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");

    // REAL fs: the assembled instantiator uses fs.readFileSync (startup.ts:709), so agent_ref must
    // resolve to a real file at <rigRoot>/agents/impl/agent.yaml.
    const rigRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-stub-dispatch-"));
    fs.mkdirSync(path.join(rigRoot, "agents", "impl"), { recursive: true });
    fs.writeFileSync(
      path.join(rigRoot, "agents", "impl", "agent.yaml"),
      `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`,
    );

    // A real selected World is required before dispatch. Supply the shipped
    // selector privately instead of relying on the operator's installation.
    const worldPath = path.join(rigRoot, "world.yaml");
    fs.writeFileSync(worldPath, DEFAULT_SYSTEM_WORLD_MANIFEST);
    const saved = saveEnv("OPENRIG_CONTEXT_SYSTEM_WORLD");
    process.env["OPENRIG_CONTEXT_SYSTEM_WORLD"] = worldPath;
    let db: ReturnType<typeof createDb> | undefined;
    try {
      const daemon = await createDaemon({ tmuxExec });
      db = daemon.db;
      const { deps } = daemon;
      // Reach the PRODUCTION instantiator's private adapters map (startup.ts:710).
      const podDeps = Reflect.get(deps.podInstantiator, "deps") as { adapters: Record<string, RuntimeAdapter> };
      const adapters = podDeps.adapters;

      const stub = adapters["stub"];
      // RED-now guard: pre-step-4 the production instantiator adapters map has no stub adapter.
      expect(stub, "production instantiator adapters map (startup.ts:710) must register the stub adapter").toBeDefined();

      // Observe the NAMED lifecycle method on the REAL production adapter (spy calls through).
      const projectSpy = vi.spyOn(must(stub), "project");

      const specYaml = RigSpecCodec.serialize({
        version: "0.2",
        name: "stub-dispatch-rig",
        pods: [{
          id: "dev",
          label: "Dev",
          members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "stub", cwd: "." }],
          edges: [],
        }],
        edges: [],
      });

      const result = await deps.podInstantiator.instantiate(specYaml, rigRoot);

      // Load-bearing assertion: dispatch reached the stub adapter's project() (startup-orchestrator.ts:130).
      expect(projectSpy, `instantiate must dispatch project() to the production stub adapter: ${JSON.stringify(result)}`).toHaveBeenCalled();
    } finally {
      restoreEnv(saved);
      db?.close();
      fs.rmSync(rigRoot, { recursive: true, force: true });
    }
  }, 30000); // harness budget (cold createDaemon compose), not product readiness

  // workspaces-06u5: the daemon holds no token; an old environment variable is ignored and no token file is made.
  it("holds no terminal token and mints no token file, even with the old environment variable set", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-terminal-auth-"));
    const priorHome = process.env["OPENRIG_HOME"];
    const priorToken = process.env["OPENRIG_TERMINAL_BEARER_TOKEN"];
    process.env["OPENRIG_HOME"] = tmpDir;
    process.env["OPENRIG_TERMINAL_BEARER_TOKEN"] = "an-old-environment-token";
    const tmuxExec: ExecFn = () => Promise.resolve("");

    try {
      const { db, deps } = await createDaemon({ tmuxExec });

      expect(deps).not.toHaveProperty("terminalBearerToken");
      expect(deps).not.toHaveProperty("missionControlBearerToken");
      expect(fs.existsSync(path.join(tmpDir, "terminal-token"))).toBe(false);

      db.close();
    } finally {
      if (priorHome === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = priorHome;
      if (priorToken === undefined) delete process.env["OPENRIG_TERMINAL_BEARER_TOKEN"];
      else process.env["OPENRIG_TERMINAL_BEARER_TOKEN"] = priorToken;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("createDaemon app: GET /api/rigs/:rigId/sessions returns 200 (session routes mounted)", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");

    const { app, db, deps } = await createDaemon({ tmuxExec });

    // Seed a rig so the sessions endpoint has something to query
    const rig = deps.rigRepo.createRig("r01");

    const res = await app.request(`/api/rigs/${rig.id}/sessions`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);

    db.close();
  });

  it("the composed node route reports unknown persona provenance for an old seat", async () => {
    const daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const rig = daemon.deps.rigRepo.createRig("persona-test");
      daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "codex" });
      const response = await daemon.app.request(`/api/rigs/${rig.id}/nodes`);
      expect(response.status).toBe(200);
      const body = await response.json() as { logicalId: string; personaRelease: { state: string } }[];
      expect(body.find(entry => entry.logicalId === "dev.worker")?.personaRelease.state).toBe("unknown");
      const health = await daemon.app.request("/api/health");
      expect(health.status).toBe(200);
      const healthBody = await health.json() as { coverage: { source: string; reason?: string }[] };
      expect(healthBody.coverage.find(row => row.source === "seat-persona-release")?.reason).toContain("dev.worker@persona-test");
    } finally { daemon.db.close(); }
  });

  // workspaces-vf4pb.1 (M8): the Code Mode drift source must be wired into the REAL composition, not only test-app.ts. A running
  // codex seat with no declaration (default-on) whose session recorded no Code Mode is drift; its aligned sibling is not.
  it("the composed health reports Code Mode drift for a running seat whose session launched without its default-on Code Mode", async () => {
    const daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const rig = daemon.deps.rigRepo.createRig("drift-test");
      const drifted = daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.drifted"), { runtime: "codex" });
      const aligned = daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.aligned"), { runtime: "codex" });
      const insert = daemon.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, code_mode) VALUES (?, ?, ?, 'running', 'ready', ?)");
      insert.run("s-drifted", drifted.id, "dev-drifted@drift-test", null);
      insert.run("s-aligned", aligned.id, "dev-aligned@drift-test", 1);
      const response = await daemon.app.request("/api/health?limit=50");
      expect(response.status).toBe(200);
      const body = await response.json() as { records?: { detector?: string; scope?: { seatId?: string } }[] };
      const drift = (body.records ?? []).filter(record => record.detector === "seat.code-mode-drift");
      expect(drift.map(record => record.scope?.seatId)).toEqual([drifted.id]);
    } finally { daemon.db.close(); }
  });

  it("composes the Pi conversation size into inventory and health", async () => {
    const fixtureHome = process.env["OPENRIG_HOME"];
    const realTmp = fs.realpathSync(os.tmpdir());
    if (!fixtureHome || !fs.realpathSync(fixtureHome).startsWith(path.join(realTmp, ".openrig-test-fixture-home-")) || !fs.existsSync(path.join(fixtureHome, ".openrig-fixture"))) throw new Error("private fixture home required");
    const priorThreshold = process.env["OPENRIG_HEALTH_CONVERSATION_SIZE_LARGE_BYTES"];
    process.env["OPENRIG_HEALTH_CONVERSATION_SIZE_LARGE_BYTES"] = "4";
    const dir = fs.mkdtempSync(path.join(fixtureHome, "conversation-size-"));
    const priorCodexHome = process.env["CODEX_HOME"];
    process.env["CODEX_HOME"] = dir;
    const name = "dev-size@conversation-fixture";
    const sidecar = path.join(fixtureHome, "state", "pi", name, "runner-state.json");
    const record = path.join(dir, "record.jsonl");
    fs.writeFileSync(record, "12345");
    const codexHome = codexSeatHomePath(fixtureHome, "dev-codex@conversation-fixture");
    fs.mkdirSync(codexHome, { recursive: true });
    const codexDb = createDb(path.join(codexHome, "state_5.sqlite"));
    codexDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
    codexDb.prepare("INSERT INTO threads (id, rollout_path) VALUES (?, ?)").run("private-thread", record);
    codexDb.close();
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(sidecar, JSON.stringify({ ready: true, updatedAt: "2031-02-03T00:00:00.000Z", sessionFile: record }));
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
      const rig = daemon.deps.rigRepo.createRig("conversation-fixture");
      const node = daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.size"), { runtime: "pi" });
      const piSession = daemon.deps.sessionRegistry.registerSession(node.id, mintSessionName(name));
      daemon.db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'scrape' WHERE id = ?").run(record, piSession.id);
      const response = await daemon.app.request(`/api/rigs/${rig.id}/nodes`);
      const nodes = await response.json() as { conversationSize: unknown }[];
      expect(nodes[0]?.conversationSize).toEqual({ state: "known", bytes: 5 });
      const health = await daemon.app.request("/api/health");
      const body = await health.json() as { coverage: { source: string; reason?: string }[] };
      expect(body.coverage.find(row => row.source === "seat-conversation-size")?.reason).toContain("dev.size@conversation-fixture: 5 bytes (large)");
      const oldRig = daemon.deps.rigRepo.createRig("old-conversation-fixture");
      const oldNode = daemon.deps.rigRepo.addNode(oldRig.id, mintLogicalId("dev.old"), { runtime: "pi" });
      daemon.deps.sessionRegistry.registerSession(oldNode.id, mintSessionName(name));
      expect(daemon.deps.rigRepo.archiveRig(oldRig.id)).toBe(true);
      const oldResponse = await daemon.app.request(`/api/rigs/${oldRig.id}/nodes`);
      const oldSeats = await oldResponse.json() as { conversationSize: unknown }[];
      expect(oldSeats[0]?.conversationSize).toEqual({ state: "unknown", reason: "no record path" });
      const claude = daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.claude"), { runtime: "claude-code" });
      const claudeName = mintSessionName("dev-claude@conversation-fixture");
      const claudeSession = daemon.deps.sessionRegistry.registerSession(claude.id, claudeName);
      forceSessionStatus(daemon.deps.sessionRegistry, claudeSession.id, "running");
      const generation = daemon.deps.sessionRegistry.sessionRecords.currentTenureOf(claude.id)?.generationUuid;
      expect(generation).toBeTruthy();
      daemon.db.prepare("INSERT INTO seat_native_endpoints (node_id, session_name, generation, transcript_path, registered_at) VALUES (?, ?, ?, ?, ?)").run(claude.id, claudeName, generation, record, "2031-02-03T00:00:00.000Z");
      const readClaude = async () => {
        const res = await must(daemon).app.request(`/api/rigs/${rig.id}/nodes`);
        return (await res.json() as { logicalId: string; conversationSize: unknown }[]).find(entry => entry.logicalId === "dev.claude")?.conversationSize;
      };
      expect(await readClaude()).toEqual({ state: "known", bytes: 5 });
      daemon.db.prepare("UPDATE seat_native_endpoints SET generation = 'old-generation' WHERE node_id = ?").run(claude.id);
      expect(await readClaude()).toEqual({ state: "unknown", reason: "no record path" });
      daemon.db.prepare("UPDATE seat_native_endpoints SET generation = ? WHERE node_id = ?").run(generation, claude.id);
      expect(await readClaude()).toEqual({ state: "known", bytes: 5 });
      const codex = daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.codex"), { runtime: "codex" });
      const codexSession = daemon.deps.sessionRegistry.registerSession(codex.id, mintSessionName("dev-codex@conversation-fixture"));
      daemon.db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("private-thread", codexSession.id);
      const codexResponse = await daemon.app.request(`/api/rigs/${rig.id}/nodes`);
      const codexSeats = await codexResponse.json() as { logicalId: string; conversationSize: unknown }[];
      expect(codexSeats.find(entry => entry.logicalId === "dev.codex")?.conversationSize).toEqual({ state: "known", bytes: 5 });
      const oldRuntimeRig = daemon.deps.rigRepo.createRig("old-runtime-conversation");
      const oldClaude = daemon.deps.rigRepo.addNode(oldRuntimeRig.id, mintLogicalId("dev.oldclaude"), { runtime: "claude-code" });
      const oldCodex = daemon.deps.rigRepo.addNode(oldRuntimeRig.id, mintLogicalId("dev.oldcodex"), { runtime: "codex" });
      daemon.deps.sessionRegistry.registerSession(oldClaude.id, claudeName);
      daemon.deps.sessionRegistry.registerSession(oldCodex.id, mintSessionName("dev-codex@conversation-fixture"));
      expect(daemon.deps.rigRepo.archiveRig(oldRuntimeRig.id)).toBe(true);
      const oldRuntimeResponse = await daemon.app.request(`/api/rigs/${oldRuntimeRig.id}/nodes`);
      const oldRuntimeSeats = await oldRuntimeResponse.json() as { logicalId: string; conversationSize: unknown }[];
      for (const logicalId of ["dev.oldclaude", "dev.oldcodex"]) {
        expect(oldRuntimeSeats.find(entry => entry.logicalId === logicalId)?.conversationSize).toEqual({ state: "unknown", reason: "no record path" });
      }
    } finally {
      try { daemon?.db.close(); } finally {
        if (priorThreshold === undefined) delete process.env["OPENRIG_HEALTH_CONVERSATION_SIZE_LARGE_BYTES"];
        else process.env["OPENRIG_HEALTH_CONVERSATION_SIZE_LARGE_BYTES"] = priorThreshold;
        if (priorCodexHome === undefined) delete process.env["CODEX_HOME"];
        else process.env["CODEX_HOME"] = priorCodexHome;
      }
      // The suite's private fixture-home cleanup owns the sidecar directory.
      fs.writeFileSync(sidecar, "{}");
      for (const file of [record, path.join(dir, "config.toml"), path.join(dir, "state_5.sqlite"), path.join(dir, "state_5.sqlite-wal"), path.join(dir, "state_5.sqlite-shm")]) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      }
      fs.rmdirSync(dir);
    }
  });

  it("the composed node route and health use the current release for a recorded persona", async () => {
    const fixtureHome = process.env["OPENRIG_HOME"];
    const realTmp = fs.realpathSync(os.tmpdir());
    if (!fixtureHome || !fs.realpathSync(fixtureHome).startsWith(path.join(realTmp, ".openrig-test-fixture-home-")) || !fs.existsSync(path.join(fixtureHome, ".openrig-fixture")) || os.homedir() !== `${fixtureHome}-user-home`) throw new Error("private fixture home required");
    const releases = path.join(os.homedir(), ".agents-release");
    const a = path.join(releases, "release-a"), b = path.join(releases, "release-b"), current = path.join(releases, "current");
    fs.mkdirSync(a, { recursive: true }); fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(a, "role.md"), "old role"); fs.writeFileSync(path.join(b, "role.md"), "new role"); fs.symlinkSync(a, current);
    const daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    try {
      const rig = daemon.deps.rigRepo.createRig("persona-live-fixture");
      const node = daemon.deps.rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "codex" });
      const session = daemon.deps.sessionRegistry.registerSession(node.id, mintSessionName("dev-worker@persona-live-fixture"));
      seedSeatBinding(daemon.deps.sessionRegistry, node.id, { tmuxSession: session.sessionName });
      const generation = daemon.db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1").get(node.id) as { generation_uuid: string };
      const writer = new SqlitePersonaLaunchWriter(daemon.db, () => "nonce-test");
      writer.beginOccupant(node.id, session.id);
      writer.recordDelivered(node.id, "nonce-test", { occupantGeneration: generation.generation_uuid, roleRealpath: path.join(a, "role.md"), releaseId: "release-a", relativePath: "role.md", digest: createHash("sha256").update("old role").digest("hex") });
      const readNode = async () => {
        const response = await daemon.app.request(`/api/rigs/${rig.id}/nodes`);
        return (await response.json() as { personaRelease: { state: string } }[])[0]?.personaRelease.state;
      };
      expect(await readNode()).toBe("current");
      fs.unlinkSync(current); fs.symlinkSync(b, current);
      expect(await readNode()).toBe("drifted");
      const health = await daemon.app.request("/api/health");
      const body = await health.json() as { coverage: { source: string; reason?: string }[] };
      expect(body.coverage.find(row => row.source === "seat-persona-release")?.reason).toContain("dev.worker@persona-live-fixture");
    } finally { daemon.db.close(); fs.rmSync(releases, { recursive: true, force: true }); }
  });

  it("createDaemon queue validation accepts first-class human seats without a materialized kernel rig", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");

    const { db, deps } = await createDaemon({ tmuxExec });

    const canonical = await must(deps.queueRepo).create({
      sourceSession: "dev-qa@implementation-pair",
      destinationSession: "human-operator@kernel",
      body: "human gate smoke",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
      nudge: false,
    });
    const generic = await must(deps.queueRepo).create({
      sourceSession: "dev-qa@implementation-pair",
      destinationSession: "human@host",
      body: "human host smoke",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
      nudge: false,
    });

    expect(canonical.destinationSession).toBe("human-operator@kernel");
    expect(generic.destinationSession).toBe("human@host");
    await expect(
      must(deps.queueRepo).create({
        sourceSession: "dev-qa@implementation-pair",
        destinationSession: "driver@phantom-rig",
        body: "must still reject phantom rigs",
        nudge: false,
      }),
    ).rejects.toThrow(/unknown rig/);

    db.close();
  });

  it("queue admission advises on missing local seats while preserving destinations", async () => {
    const daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    const { app, db, deps } = daemon;
    try {
      const source = deps.rigRepo.createRig("membership-source");
      deps.rigRepo.addNode(source.id, mintLogicalId("sender.ba"));
      const target = deps.rigRepo.createRig("membership-target");
      deps.rigRepo.addNode(target.id, mintLogicalId("product.ba"));
      const stopped = deps.rigRepo.addNode(target.id, mintLogicalId("product.stopped"));
      const session = deps.sessionRegistry.registerSession(stopped.id, mintSessionName("product-stopped@membership-target"));
      forceSessionStatus(deps.sessionRegistry, session.id, "exited");
      deps.rigRepo.addNode(target.id, mintLogicalId("product.member.dot"));
      deps.rigRepo.addNode(target.id, mintLogicalId("flat"));
      const adopted = deps.rigRepo.addNode(target.id, mintLogicalId("product.adopted"));
      deps.sessionRegistry.registerSession(adopted.id, mintSessionName("adopted-alias@membership-target"));
      const sender = "sender-ba@membership-source";
      const post = (url: string, body: Record<string, unknown>) => app.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender },
        body: JSON.stringify({ nudge: false, ...body }),
      });
      const create = (destinationSession: string) => post("/api/queue/create", {
        destinationSession, body: "queue membership fixture",
      });
      const counts = () => ({
        items: (db.prepare("SELECT COUNT(*) count FROM queue_items").get() as { count: number }).count,
        transitions: (db.prepare("SELECT COUNT(*) count FROM queue_transitions").get() as { count: number }).count,
      });

      for (const destination of ["product-ba@unknown", "bare-seat"]) {
        const before = counts();
        const response = await create(destination);
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error?: unknown }).error).toBe("unknown_destination_rig");
        expect(counts()).toEqual(before);
      }
      for (const destination of ["product-ba@membership-target", "product-stopped@membership-target",
        "product-member.dot@membership-target", "flat@membership-target", "adopted-alias@membership-target"]) {
        const response = await create(destination);
        expect(response.status, destination).toBe(201);
        expect(((await response.json()) as { advisories?: unknown }).advisories, destination).toBeUndefined();
      }
      const membershipReads = vi.spyOn(db, "prepare");
      for (const destination of ["product-ba@membership-target", "product-stopped@membership-target",
        "product-member.dot@membership-target", "flat@membership-target", "adopted-alias@membership-target"]) {
        expect(must(deps.queueRepo).destinationAdvisory(destination)).toBeNull();
      }
      const membershipSql = membershipReads.mock.calls.map(([query]) => query).join("\n");
      membershipReads.mockRestore();
      expect(membershipSql).not.toMatch(/\b(?:snapshots|events|node_startup_context)\b/);
      expect(membershipSql).not.toContain("SELECT n.logical_id, s.session_name");
      db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES (?, ?, ?, ?, ?)")
        .run("advisory-unrelated-snapshot", target.id, "manual", "complete", JSON.stringify({ sessions: { unexpected: true } }));
      const withSnapshot = await create("product-ba@membership-target");
      expect(withSnapshot.status).toBe(201);
      expect(((await withSnapshot.json()) as { advisories?: unknown }).advisories).toBeUndefined();
      const dotted = "product.ba@membership-target";
      expect(resolveGuardTarget(db, dotted)).toBeNull();
      expect(resolveGuardTarget(db, "product-ba@membership-target")).not.toBeNull();
      const dottedResponse = await create(dotted);
      expect(dottedResponse.status).toBe(201);
      interface QueueAdvisory { code: string; destinationSession?: string; availableDestinations: string[]; message: string }
      type QitemIdArg = Parameters<NonNullable<typeof deps.queueRepo>["getById"]>[0];
      const dottedResult = (await dottedResponse.json()) as { qitemId: QitemIdArg; destinationSession: string; advisories: QueueAdvisory[] };
      expect(dottedResult.destinationSession).toBe(dotted);
      expect(must(dottedResult.advisories[0]).availableDestinations).toContain("product-ba@membership-target");
      expect(must(dottedResult.advisories[0]).message).toContain("matches no session address");
      expect(must(deps.queueRepo).getById(dottedResult.qitemId)?.destinationSession).toBe(dotted);
      const dottedAlias = deps.rigRepo.addNode(target.id, mintLogicalId("pod.adopted-dot"));
      deps.sessionRegistry.registerSession(dottedAlias.id, mintSessionName("adopted.dot@membership-target"));
      const aliasResponse = await create("adopted.dot@membership-target");
      expect(aliasResponse.status).toBe(201);
      expect(((await aliasResponse.json()) as { advisories?: unknown }).advisories).toBeUndefined();
      const typo = "prodcut-ba@membership-target";
      const response = await create(typo);
      expect(response.status).toBe(201);
      const accepted = (await response.json()) as { qitemId: QitemIdArg; destinationSession: string; advisories: QueueAdvisory[] };
      expect(accepted.destinationSession).toBe(typo);
      expect(accepted.advisories[0]).toMatchObject({ code: "unmatched_destination_seat", destinationSession: typo });
      expect(must(accepted.advisories[0]).availableDestinations).toContain("product-ba@membership-target");
      expect(must(accepted.advisories[0]).message).toContain("does not guarantee pickup or delivery");
      expect(must(deps.queueRepo).getById(accepted.qitemId)?.destinationSession).toBe(typo);
      const transactional = db.transaction(() => must(deps.queueRepo).createWithinTransaction({
        sourceSession: sender, destinationSession: typo,
        body: "transaction membership fixture", nudge: false,
      }))();
      expect(transactional.destinationSession).toBe(typo);

      for (const verb of ["handoff", "handoff-and-complete"]) {
        const original = await create(sender);
        expect(original.status).toBe(201);
        const { qitemId } = await original.json() as { qitemId: string };
        const row = () => db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);
        const accepted = await post(`/api/queue/${qitemId}/${verb}`, { toSession: typo });
        expect(accepted.status).toBe(201);
        const result = (await accepted.json()) as { created: { qitemId: QitemIdArg; destinationSession: string }; advisories: QueueAdvisory[] };
        expect(result.created.destinationSession).toBe(typo);
        expect(must(result.advisories[0]).code).toBe("unmatched_destination_seat");
        expect(must(deps.queueRepo).getById(result.created.qitemId)?.destinationSession).toBe(typo);
        expect((row() as { state: string }).state).toBe(verb === "handoff" ? "handed-off" : "done");
      }
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      deps.seatActivityService?.stop();
      db.close();
    }
  }, 30000);

  it("createDaemon app: GET /api/adapters/cmux/status returns 404 (cmux was removed, the adapter route is gone)", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");

    const { app, db } = await createDaemon({ tmuxExec });

    const res = await app.request("/api/adapters/cmux/status");
    expect(res.status).toBe(404);

    db.close();
  });

  it("passes daemon CLI reachability env and PATH into launched tmux sessions", async () => {
    const shimHome = fs.mkdtempSync(path.join(os.tmpdir(), "shim-home-"));  // workspaces-42t: mkdtemp, not a guessable name
    vi.stubEnv("PATH", "/proof/openrig/bin:/usr/bin:/bin");
    vi.stubEnv("OPENRIG_PORT", "17433");
    vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
    vi.stubEnv("OPENRIG_HOME", shimHome);
    const tmuxExec = vi.fn<ExecFn>(() => Promise.resolve(""));

    try {
      const { db, deps } = await createDaemon({ tmuxExec });
      const rig = deps.rigRepo.createRig("path-env-rig");
      deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });

      const result = await deps.nodeLauncher.launchNode(rig.id, mintLogicalId("worker"));

      expect(result.ok).toBe(true);
      const newSessionCmd = tmuxExec.mock.calls
        .map((call) => call[0])
        .find((cmd) => cmd.includes("tmux new-session"));
      expect(newSessionCmd).toBeDefined();
      // The shim prefix rides on the DAEMON-PROJECTED home, not the stubbed env
      const projectedHome = deps.nodeLauncher["sessionEnv"]["OPENRIG_HOME"] ?? path.join(os.homedir(), ".openrig");
      expect(newSessionCmd).toContain(`-e 'PATH=${projectedHome}/rig-bin:/proof/openrig/bin:/usr/bin:/bin'`);
      expect(newSessionCmd).toContain("-e 'OPENRIG_PORT=17433'");
      expect(newSessionCmd).toContain("-e 'OPENRIG_HOST=127.0.0.1'");
      expect(newSessionCmd).toContain("-e 'OPENRIG_URL=http://127.0.0.1:17433'");

      db.close();
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(shimHome, { recursive: true, force: true });
    }
  });

  it("GAP-7 projects the daemon HOME and default absolute CODEX_HOME into the production launch env", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-gap7-default-"));
    const daemonHome = path.join(root, "daemon-home");
    fs.mkdirSync(daemonHome, { recursive: true });
    const saved = saveEnv("HOME", "CODEX_HOME", "PATH", "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST", "OPENAI_API_KEY");
    process.env["HOME"] = daemonHome;
    delete process.env["CODEX_HOME"];
    process.env["PATH"] = "/proof/openrig/bin:/usr/bin:/bin";
    process.env["OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST"] = "OPENAI_API_KEY";
    process.env["OPENAI_API_KEY"] = "gap7-openai-key";
    const { tmuxExec, credentials } = credentialCapturingTmux();
    let result: Awaited<ReturnType<typeof createDaemon>> | undefined;

    try {
      result = await createDaemon({
        tmuxExec,
      });
      expect(result.deps.sessionEnv).toMatchObject({
        HOME: daemonHome,
        CODEX_HOME: path.join(daemonHome, ".codex"),
        PATH: "/proof/openrig/bin:/usr/bin:/bin",
        OPENAI_API_KEY: "gap7-openai-key",
      });

      const rig = result.deps.rigRepo.createRig("gap7-default");
      result.deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });
      expect((await result.deps.nodeLauncher.launchNode(rig.id, mintLogicalId("worker"))).ok).toBe(true);
      const command = tmuxExec.mock.calls.map((call) => call[0]).find((line) => line.includes("tmux new-session"));
      expect(command).toContain(`-e 'HOME=${daemonHome}'`);
      // Codex seats override the projected shared CODEX_HOME with a per-seat
      // home under the daemon-projected OPENRIG_HOME — that override IS the
      // identity fix (a shared home freezes the first launcher's env into
      // the shared app-server).
      const openrigHome = requiredOpenrigHome(result.deps.sessionEnv?.["OPENRIG_HOME"]);
      const seatHome = path.join(
        openrigHome,
        "codex-seats",
        "r00-gap7-default-worker",
      );
      expect(command).toContain(`-e 'CODEX_HOME=${seatHome}'`);
      // PATH carries the worktree-placement shim first (daemon-projected OPENRIG_HOME root)
      expect(command).toContain(`-e 'PATH=${openrigHome}/rig-bin:/proof/openrig/bin:/usr/bin:/bin'`);
      // The provider key reaches the seat through the credential file, never the command line.
      expect(command).not.toContain("gap7-openai-key");
      expect(credentials()).toContain("OPENAI_API_KEY 'gap7-openai-key'");
    } finally {
      result?.db.close();
      restoreEnv(saved);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("GAP-7 shares one custom absolute CODEX_HOME between production session env and adapter config writes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-gap7-custom-"));
    const daemonHome = path.join(root, "daemon-home");
    // OF-183: a daemon that is not the host's installed one writes only a config it can prove private, so the custom
    // CODEX_HOME sits inside the daemon's private HOME.
    const codexHome = path.join(daemonHome, "daemon-codex");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const saved = saveEnv("HOME", "CODEX_HOME");
    process.env["HOME"] = daemonHome;
    process.env["CODEX_HOME"] = codexHome;
    let result: Awaited<ReturnType<typeof createDaemon>> | undefined;

    try {
      result = await createDaemon({
        tmuxExec: () => Promise.resolve(""),
      });
      expect(result.deps.sessionEnv).toMatchObject({ HOME: daemonHome, CODEX_HOME: codexHome });
      const adapter = result.deps.runtimeAdapters?.["codex"];
      expect(adapter).toBeDefined();
      await must(adapter).deliverStartup([], {
        id: "gap7-binding", nodeId: mintNodeId("gap7-node"), tmuxSession: mintSessionName("gap7-session"),
        tmuxWindow: null, tmuxPane: null,
        updatedAt: timeTextOf(""), cwd: workspace,
      });
      const configPath = path.join(codexHome, "config.toml");
      expect(fs.readFileSync(configPath, "utf8")).toContain(`[projects."${workspace}"]`);
      expect(fs.existsSync(path.join(daemonHome, ".codex", "config.toml"))).toBe(false);
    } finally {
      result?.db.close();
      restoreEnv(saved);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // OF-183: createDaemon is the production composition. A checkout build (this test runs from one) is not the host's
  // installed daemon, so a Codex home it cannot prove private is left byte-identical by start-up and by a seat launch.
  it("OF-183 a daemon that is not the host's installed one leaves a Codex home it cannot prove private byte-identical", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-of183-"));
    const daemonHome = path.join(root, "daemon-home");
    const sharedCodex = path.join(root, "shared-codex");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(daemonHome, { recursive: true });
    fs.mkdirSync(sharedCodex, { recursive: true });
    const config = path.join(sharedCodex, "config.toml");
    fs.writeFileSync(config, "# a live seat's config\nmodel = \"fixture\"\n");
    const before = fs.readFileSync(config);
    const saved = saveEnv("HOME", "CODEX_HOME", "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED");
    process.env["HOME"] = daemonHome;
    process.env["CODEX_HOME"] = sharedCodex;
    process.env["OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED"] = "true";
    let result: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      result = await createDaemon({
        tmuxExec: () => Promise.resolve(""),
      });
      await must(must(result.deps.runtimeAdapters)["codex"]).deliverStartup([], {
        id: "of183-binding", nodeId: mintNodeId("of183-node"), tmuxSession: mintSessionName("of183-session"),
        tmuxWindow: null, tmuxPane: null,
        updatedAt: timeTextOf(""), cwd: workspace,
      });
      expect(fs.readFileSync(config).equals(before)).toBe(true);
    } finally {
      result?.db.close();
      restoreEnv(saved);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // OF-187: the start-up line states the judgement; its code root and OPENRIG_HOME are what createDaemon really passed.
  it("OF-187 createDaemon logs the Codex config write judgement with its real code root and OPENRIG_HOME", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-of187-"));
    const saved = saveEnv("HOME", "CODEX_HOME");
    process.env["HOME"] = path.join(root, "daemon-home");
    fs.mkdirSync(process.env["HOME"], { recursive: true });
    delete process.env["CODEX_HOME"];
    const log = vi.spyOn(console, "log").mockImplementation(() => { return; });
    let result: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      result = await createDaemon({
        tmuxExec: () => Promise.resolve(""),
      });
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[openrig] codex config write policy:"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("not the installed daemon");
      expect(lines[0]).toContain(`code root ${path.resolve(import.meta.dirname, "..")},`);
      expect(lines[0]).toContain(`OPENRIG_HOME ${OPENRIG_HOME},`);
    } finally {
      log.mockRestore();
      result?.db.close();
      restoreEnv(saved);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("GAP-7 rejects relative CODEX_HOME during composition before any tmux session launch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-gap7-relative-"));
    const saved = saveEnv("HOME", "CODEX_HOME");
    process.env["HOME"] = path.join(root, "daemon-home");
    process.env["CODEX_HOME"] = "relative-codex-home";
    const tmuxExec = vi.fn<ExecFn>(() => Promise.resolve(""));
    let result: Awaited<ReturnType<typeof createDaemon>> | undefined;
    let thrown: unknown;

    try {
      try {
        result = await createDaemon({
          tmuxExec,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/CODEX_HOME.*absolute/i);
      expect(tmuxExec.mock.calls.some((call) => call[0].includes("tmux new-session"))).toBe(false);
    } finally {
      result?.db.close();
      restoreEnv(saved);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // OPR.0.4.3.28 Blocker 2 — the self-provisioned OPENRIG_URL must honor an
  // explicit daemon bind host (the daemon binds only that host), not a hardcoded
  // loopback that a tailnet/hostname-bound daemon is not listening on.
  it("self-provisions OPENRIG_URL from an explicit bind host into launched tmux sessions", async () => {
    vi.stubEnv("OPENRIG_PORT", "17433");
    vi.stubEnv("OPENRIG_HOST", "100.64.0.5");
    vi.stubEnv("OPENRIG_URL", ""); // NOT operator-supplied → daemon derives it
    vi.stubEnv("OPENRIG_ACTIVITY_HOOK_TOKEN", "");
    const tmuxExec = vi.fn<ExecFn>(() => Promise.resolve(""));
    try {
      const { db, deps } = await createDaemon({ tmuxExec });
      const rig = deps.rigRepo.createRig("url-derive-rig");
      deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });
      const result = await deps.nodeLauncher.launchNode(rig.id, mintLogicalId("worker"));
      expect(result.ok).toBe(true);
      const newSessionCmd = tmuxExec.mock.calls
        .map((call) => call[0])
        .find((cmd) => cmd.includes("tmux new-session"));
      expect(newSessionCmd).toBeDefined();
      expect(newSessionCmd).toContain("-e 'OPENRIG_URL=http://100.64.0.5:17433'");
      db.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes only explicitly allowlisted provider auth env into launched tmux sessions", async () => {
    vi.stubEnv("OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST", "ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,OPENAI_API_KEY,BOGUS_TOKEN,OPENAI_API_KEY_EXTRA,openai_api_key");
    vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-test-key");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "claude-oauth-test-token");
    vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
    vi.stubEnv("BOGUS_TOKEN", "must-not-leak");
    vi.stubEnv("OPENAI_API_KEY_EXTRA", "synthetic-extra");
    vi.stubEnv("openai_api_key", "synthetic-lower");
    const { tmuxExec, credentials } = credentialCapturingTmux();

    try {
      const { db, deps } = await createDaemon({ tmuxExec });
      const rig = deps.rigRepo.createRig("provider-auth-env-rig");
      deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

      const result = await deps.nodeLauncher.launchNode(rig.id, mintLogicalId("worker"));

      expect(result.ok).toBe(true);
      const newSessionCmd = tmuxExec.mock.calls
        .map((call) => call[0])
        .find((cmd) => cmd.includes("tmux new-session"));
      expect(newSessionCmd).toBeDefined();
      for (const key of ["anthropic-test-key", "claude-oauth-test-token", "openai-test-key"]) expect(newSessionCmd).not.toContain(key);
      expect(credentials()).toContain("ANTHROPIC_API_KEY 'anthropic-test-key'");
      expect(credentials()).toContain("CLAUDE_CODE_OAUTH_TOKEN 'claude-oauth-test-token'");
      expect(credentials()).toContain("OPENAI_API_KEY 'openai-test-key'");
      expect(newSessionCmd).not.toContain("BOGUS_TOKEN");
      expect(credentials()).not.toContain("BOGUS_TOKEN");
      expect(credentials()).not.toContain("OPENAI_API_KEY_EXTRA");
      expect(credentials()).not.toContain("openai_api_key");

      db.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("forwards the Codex Bedrock bearer token into a launched session only when the operator names it (#194)", async () => {
    const launchCommand = async (allowlist: string) => {
      vi.stubEnv("OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST", allowlist);
      vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "synthetic-bedrock-token");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-unrelated-secret");
      const { tmuxExec, credentials } = credentialCapturingTmux();
      const { db, deps } = await createDaemon({ tmuxExec });
      try {
        const rig = deps.rigRepo.createRig("bedrock-forwarding-rig");
        deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });
        expect((await deps.nodeLauncher.launchNode(rig.id, mintLogicalId("worker"))).ok).toBe(true);
        // Everything tmux was told: the new-session line plus what the credential file said.
        return [tmuxExec.mock.calls.map((call) => call[0]).find((cmd) => cmd.includes("tmux new-session")) ?? "", credentials()].join("\n");
      } finally {
        db.close();
      }
    };

    try {
      const optedIn = await launchCommand("AWS_BEARER_TOKEN_BEDROCK,AWS_SECRET_ACCESS_KEY");
      expect(optedIn).toContain("AWS_BEARER_TOKEN_BEDROCK 'synthetic-bedrock-token'");
      expect(optedIn).not.toContain("-e 'AWS_BEARER_TOKEN_BEDROCK");
      expect(optedIn).not.toContain("AWS_SECRET_ACCESS_KEY");

      const notNamed = await launchCommand("OPENAI_API_KEY");
      expect(notNamed).toContain("tmux new-session");
      expect(notNamed).not.toContain("AWS_BEARER_TOKEN_BEDROCK");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("OF-46 / 06u5 D3: an activity-hook token left in the daemon's environment reaches no seat; the seat credential goes by the credential file", async () => {
    const token = "synthetic-of46-" + "hook-token-7d21";
    vi.stubEnv("OPENRIG_ACTIVITY_HOOK_TOKEN", token);
    const { tmuxExec, credentials } = credentialCapturingTmux();
    try {
      const { db, deps } = await createDaemon({ tmuxExec });
      const rig = deps.rigRepo.createRig("of46-hook-token-rig");
      deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
      expect((await deps.nodeLauncher.launchNode(rig.id, mintLogicalId("worker"))).ok).toBe(true);
      const everyTmuxCommand = tmuxExec.mock.calls.map((call) => call[0]);
      expect(everyTmuxCommand.some((cmd) => cmd.includes("tmux new-session"))).toBe(true);
      // Positive control: the capture sees the one launch credential, delivered through the credential file.
      expect(credentials()).toContain("OPENRIG_SEAT_CREDENTIAL");
      expect(everyTmuxCommand.filter((cmd) => cmd.includes(token) || cmd.includes("OPENRIG_ACTIVITY_HOOK_TOKEN"))).toEqual([]);
      expect(credentials()).not.toContain(token);
      expect(credentials()).not.toContain("OPENRIG_ACTIVITY_HOOK_TOKEN");
      db.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("collectAllowlistedProviderAuthEnv ignores empty, invalid, and unknown names", () => {
    expect(collectAllowlistedProviderAuthEnv(
      "ANTHROPIC_API_KEY, nope, ../BAD, OPENAI_API_KEY, BOGUS_TOKEN, CLAUDE_CODE_OAUTH_TOKEN",
      {
        ANTHROPIC_API_KEY: "anthropic-test-key",
        OPENAI_API_KEY: "",
        BOGUS_TOKEN: "must-not-leak",
        CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-test-token",
      },
    )).toEqual({
      ANTHROPIC_API_KEY: "anthropic-test-key",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-test-token",
    });
  });

  it("collectAllowlistedProviderAuthEnv forwards ANTHROPIC_BASE_URL only when named", () => {
    const env = {
      ANTHROPIC_API_KEY: "gateway-test-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:11434",
    };
    expect(collectAllowlistedProviderAuthEnv("ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL", env)).toEqual({
      ANTHROPIC_API_KEY: "gateway-test-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:11434",
    });
    expect(collectAllowlistedProviderAuthEnv("ANTHROPIC_API_KEY", env)).toEqual({
      ANTHROPIC_API_KEY: "gateway-test-key",
    });
  });

  it("startup reconciles stale session: status=detached + event row in DB", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");

    seedDbWithStaleSessions(dbPath, [
      { rigName: "r01", logicalId: "dev1-impl", sessionName: "r01-dev1-impl" },
    ]);

    // tmux reports no sessions (session is gone):
    // list-sessions returns empty; has-session throws (session not found)
    const tmuxExec: ExecFn = (cmd: string) => {
      if (cmd.includes("has-session")) return Promise.reject(new Error("session not found"));
      return Promise.resolve("");
    };

    const { db } = await createDaemon({ dbPath, tmuxExec });

    // After createDaemon returns, session should be detached
    const sessions = db.prepare("SELECT status FROM sessions").all() as { status: string }[];
    expect(sessions).toHaveLength(1);
    expect(must(sessions[0]).status).toBe("detached");

    // Event row should exist
    const events = db.prepare("SELECT type FROM events WHERE type = 'session.detached'").all();
    expect(events).toHaveLength(1);

    db.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it("startup reconciles multiple rigs: all stale sessions detached", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");

    seedDbWithStaleSessions(dbPath, [
      { rigName: "r01", logicalId: "dev1-impl", sessionName: "r01-dev1-impl" },
      { rigName: "r02", logicalId: "dev2-impl", sessionName: "r02-dev2-impl" },
    ]);

    const tmuxExec: ExecFn = (cmd: string) => {
      if (cmd.includes("has-session")) return Promise.reject(new Error("session not found"));
      return Promise.resolve("");
    };

    const { db } = await createDaemon({ dbPath, tmuxExec });

    // Both sessions should be detached
    const sessions = db.prepare("SELECT status FROM sessions ORDER BY session_name").all() as { status: string }[];
    expect(sessions).toHaveLength(2);
    expect(must(sessions[0]).status).toBe("detached");
    expect(must(sessions[1]).status).toBe("detached");

    // Both events should exist
    const events = db.prepare("SELECT type FROM events WHERE type = 'session.detached'").all();
    expect(events).toHaveLength(2);

    db.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  // OF-177: the boot reconcile iterated listRigs(), which hides archived rigs, so a rig archived with a
  // `running` row kept it for ever (it showed as a running seat and was polled for cost).
  it("OF-177 startup ends the running row of an ARCHIVED rig whose tmux session is gone, and counts it in the summary", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    seedArchivedZombie(dbPath);
    const tmuxExec: ExecFn = (cmd: string) => {
      if (cmd.includes("has-session")) return Promise.reject(new Error("can't find session: gone"));
      return Promise.resolve("");
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => { return; });
    try {
      const { db } = await createDaemon({ dbPath, tmuxExec });
      expect(statusesBySession(db)).toEqual({ "exec-cos@cel-track": "detached", "dev@live-rig": "detached" });
      const summary = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).find((l) => l.startsWith("startup reconcile:"));
      expect(summary).toMatch(/detached=2\b/);
      db.close();
    } finally {
      logSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("OF-177 startup leaves every running row alone when tmux reads fail with something other than absence", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    seedArchivedZombie(dbPath);
    const tmuxExec: ExecFn = (cmd: string) => {
      if (cmd.includes("has-session")) return Promise.reject(new Error("tmux: unexpected failure"));
      return Promise.resolve("");
    };
    try {
      const { db } = await createDaemon({ dbPath, tmuxExec });
      expect(statusesBySession(db)).toEqual({ "exec-cos@cel-track": "running", "dev@live-rig": "running" });
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("OF-177 startup leaves an archived rig's row running while the terminal server is unreachable", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    seedArchivedZombie(dbPath);
    const tmuxExec: ExecFn = (cmd: string) => {
      if (cmd.includes("has-session")) return Promise.reject(new Error("error connecting to /private/tmp/tmux-501/default (No such file or directory)"));
      return Promise.resolve("");
    };
    try {
      const { db } = await createDaemon({ dbPath, tmuxExec });
      // The live rig keeps the long-standing boot choice (transport absence is detachable); the archived rig does not.
      expect(statusesBySession(db)).toEqual({ "exec-cos@cel-track": "running", "dev@live-rig": "detached" });
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("startup reconcile with empty DB runs without error", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");

    const { db } = await createDaemon({ tmuxExec });

    // No sessions, no events, no errors
    const sessions = db.prepare("SELECT * FROM sessions").all();
    expect(sessions).toHaveLength(0);

    db.close();
  });

  it("logs timestamped startup phase boundaries in order", async () => {
    let output = "";
    const stdout = new Writable({ write(chunk: Buffer, _encoding, done) { output += chunk.toString(); done(); } });
    const stderr = new Writable({ write(_chunk: Buffer, _encoding, done) { done(); } });
    timestampDaemonOutput(stdout, stderr, systemClock);
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => { if (typeof line === "string" && line.startsWith("[startup] ")) stdout.write(`${line}\n`); });
    try {
      const { db } = await createDaemon({ tmuxExec: () => Promise.resolve("") });
      const lines = output.trimEnd().split("\n");
      const phases = lines.map((line) => {
        const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[startup\] (.+)$/.exec(line);
        expect(match).not.toBeNull();
        expect(Number.isFinite(Date.parse(match?.[1] ?? ""))).toBe(true);
        return must(match)[2];
      });
      expect(phases).toEqual(expect.arrayContaining(["create begin", "reconcile begin", "reconcile end", "transcript resume complete", "context pack assembly", "files context assembly", "spec roots assembly", "runtime map assembly", "watchdog assembly", "context monitor assembly", "app creation begin", "create complete"]));
      expect(phases.indexOf("reconcile begin")).toBeLessThan(phases.indexOf("reconcile end"));
      expect(phases.indexOf("reconcile end")).toBeLessThan(phases.indexOf("transcript resume complete"));
      expect(phases.indexOf("watchdog assembly")).toBeLessThan(phases.indexOf("create complete"));
      db.close();
    } finally { log.mockRestore(); }
  });

  // L1 cold-start tmux truth repair: startup must surface a compact reconcile
  // summary so silent reconciliation drift is visible in daemon output.
  it("startup logs compact reconcile summary line", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const dbPath = path.join(tmpDir, "test.sqlite");

    seedDbWithStaleSessions(dbPath, [
      { rigName: "r01", logicalId: "dev1-impl", sessionName: "r01-dev1-impl" },
    ]);

    const tmuxExec: ExecFn = (cmd: string) => {
      if (cmd.includes("has-session")) return Promise.reject(new Error("session not found"));
      return Promise.resolve("");
    };

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => { return; });
    try {
      const { db } = await createDaemon({ dbPath, tmuxExec });

      const calls = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      const summary = calls.find((line) => line.startsWith("startup reconcile:"));
      expect(summary).toBeDefined();
      expect(summary).toMatch(/rigs=1\b/);
      expect(summary).toMatch(/checked=1\b/);
      expect(summary).toMatch(/detached=1\b/);
      expect(summary).toMatch(/errors=0\b/);

      db.close();
    } finally {
      logSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not let a throwing setDegradedHandler registration abort createDaemon", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");
    const recorder = {
      setDegradedHandler() {
        throw new Error("registration boom");
      },
      snapshot: () => ({ healthy: true }),
    };
    const { db, eventLoopMonitor } = await createDaemon({
      tmuxExec,
      slowOpRecorder: stubOf<NonNullable<NonNullable<Parameters<typeof createDaemon>[0]>["slowOpRecorder"]>>(recorder),
    });
    eventLoopMonitor.stop();
    db.close();
  });

  it("isolates a throwing degradation callback body (streamStore.emit) from later work", async () => {
    const tmuxExec: ExecFn = () => Promise.resolve("");
    const originalEmit = must(Object.getOwnPropertyDescriptor(StreamStore.prototype, "emit")).value as typeof StreamStore.prototype.emit;
    const spy = vi
      .spyOn(StreamStore.prototype, "emit")
      .mockImplementation(function (this: StreamStore, item: Parameters<StreamStore["emit"]>[0]) {
        if (typeof item.body === "string" && item.body.includes("slow-operation instrumentation degraded")) {
          throw new Error("emit boom");
        }
        return originalEmit.call(this, item);
      });
    let captured: ((snapshot: { reason: string; site: string }) => void) | undefined;
    const recorder = {
      setDegradedHandler(handler: (snapshot: { reason: string; site: string }) => void) {
        captured = handler;
      },
      snapshot: () => ({ healthy: true }),
    };
    try {
      const { db, eventLoopMonitor } = await createDaemon({
        tmuxExec,
        slowOpRecorder: stubOf<NonNullable<NonNullable<Parameters<typeof createDaemon>[0]>["slowOpRecorder"]>>(recorder),
      });
      expect(captured).toBeTypeOf("function");
      // A later degradation fires the supplied callback; a throwing emit inside
      // its body must be swallowed, never escaping into wrapped work.
      expect(() => { must(captured)({ reason: "recorder_worker_failed", site: "recorder.worker" }); }).not.toThrow();
      eventLoopMonitor.stop();
      db.close();
    } finally {
      spy.mockRestore();
    }
  });
});
