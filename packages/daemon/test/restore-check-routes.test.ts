import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import type { Hono } from "hono";
import { createFullTestDb, createTestApp, mockTmuxAdapterProbing } from "./helpers/test-app.js";
import { createApp } from "../src/server.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import {
  RestoreCheckService,
} from "../src/domain/restore-check-service.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { must } from "./helpers/must.js";

interface RestoreCheckJson {
  verdict: string;
  readiness: { status: string; reason?: string; [k: string]: unknown };
  continuity: { status: string; evidence?: string; unprovenCapabilities: string[]; [k: string]: unknown };
  rigs: Record<string, unknown>[];
  hostInfra: { status?: string; [k: string]: unknown };
  counts: { green: number; yellow: number; red: number };
  checks: { check: string; status: string; evidence: string; remediation: string; remediationSafe: boolean }[];
  repairPacket: { step: number; command: string; rationale: string; safe: boolean; blocking: boolean }[];
  recovery: { status: string; summary?: string; actions: { command: string; reason?: string; [k: string]: unknown }[]; blocked: unknown[]; unknown: unknown[] };
}


const VALID_HOST_INFRA_DECLARATION = JSON.stringify({
  schemaVersion: 1,
  daemonBootstrap: {
    declared: true,
    mechanism: "launchd",
    evidence: "com.openrig.daemon",
  },
  supportingInfra: [
    {
      id: "supervisor-wake",
      declared: true,
      required: true,
      evidence: "kernel rig infra seat or host launch agent",
    },
  ],
});

function v2HostInfraDeclaration(overrides?: {
  daemonEvidencePaths?: string[];
  supportingInfraEvidencePaths?: string[];
}): string {
  return JSON.stringify({
    schemaVersion: 2,
    daemonBootstrap: {
      declared: true,
      mechanism: "launchd",
      evidence: "com.openrig.daemon",
      evidencePaths: overrides?.daemonEvidencePaths ?? ["${OPENRIG_HOME}/daemon/launchd.plist"],
    },
    supportingInfra: [
      {
        id: "supervisor-wake",
        declared: true,
        required: true,
        evidence: "kernel rig infra seat or host launch agent",
        evidencePaths: overrides?.supportingInfraEvidencePaths ?? ["${OPENRIG_HOME}/supervisor-wake/README.md"],
      },
    ],
  });
}

type SnapshotPayload = Parameters<SnapshotRepository["createSnapshot"]>[2];
function minimalSnapshotData(rigId: string, rigName: string): SnapshotPayload {
  return stubOf<SnapshotPayload>({
    rig: stubOf<SnapshotPayload["rig"]>({
      id: mintRigId(rigId),
      name: rigName,
      createdAt: timeTextOf("2026-04-23T00:00:00.000Z"),
      updatedAt: timeTextOf("2026-04-23T00:00:00.000Z"),
    }),
    nodes: [],
    edges: [],
    sessions: [],
    checkpoints: {},
  });
}

function insertStartupContextRow(db: Database.Database, nodeId: string, options?: {
  projectionEntriesJson?: string;
  resolvedFilesJson?: string;
  startupActionsJson?: string;
  runtime?: string;
}) {
  db.prepare(
    "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run(
    nodeId,
    options?.projectionEntriesJson ?? "[]",
    options?.resolvedFilesJson ?? "[]",
    options?.startupActionsJson ?? "[]",
    options?.runtime ?? "claude-code",
  );
}

describe("Restore check routes", () => {
  let db: Database.Database;
  let app: Hono;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let snapshotRepo: SnapshotRepository;
  let openRigHome: string;
  let originalOpenRigHome: string | undefined;

  it("restore parity requires its startup ports and app composition reads its own store", async () => {
    const ports = testSeatStartupPorts(db);
    const compose = (given: { startupStore?: typeof ports.startupStore }) =>
      createRestoreCheckService(rigRepo, new SqliteSessionRecords(db), inventoryOver(db), snapshotRepo, new SqliteRigEventLog(db), undefined, { runtimeAdapters: {}, ...given });
    expect(() => compose({})).toThrow("required for restore parity");
    expect(() => compose({ startupStore: ports.startupStore })).toThrow("continuity states are required");
    expect(() => compose(ports)).not.toThrow();
    const rig = rigRepo.createRig("startup-composition");
    const node = rigRepo.addNode(rig.id, mintLogicalId("seat"), { runtime: "claude-code" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    const setup = createTestApp(db, { wireRuntimeAdapters: true });
    const read = vi.spyOn(setup.restoreOrchestrator.startupRecords, "ownSnapshot");
    const response = await setup.app.request(`/api/rigs/${rig.id}/launch-plan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ freshLogicalIds: ["seat"] }) });
    expect(response.status).toBe(200);
    expect(read).toHaveReturnedWith({ projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" });
  });

  beforeEach(() => {
    originalOpenRigHome = process.env["OPENRIG_HOME"];
    openRigHome = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-route-openrig-home-"));
    process.env["OPENRIG_HOME"] = openRigHome;

    db = createFullTestDb();
    const setup = createTestApp(db, { tmux: mockTmuxAdapterProbing("absent") });
    app = createApp(setup.appDependencies);
    rigRepo = setup.rigRepo;
    sessionRegistry = setup.sessionRegistry;
    snapshotRepo = setup.snapshotRepo;
  });

  afterEach(() => {
    db.close();
    if (originalOpenRigHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = originalOpenRigHome;
    fs.rmSync(openRigHome, { recursive: true, force: true });
  });

  // These fixtures isolate other diagnostics from snapshot-availability/occupant failures.
  function seedCurrentSnapshot(rigId: string) {
    const rig = must(rigRepo.getRig(mintRigId(rigId)));
    const sessions = sessionRegistry.getSessionsForRig(mintRigId(rigId));
    return snapshotRepo.createSnapshot(mintRigId(rigId), "auto-pre-down", {
      rig: rig.rig, nodes: rig.nodes, edges: rig.edges, sessions, checkpoints: {},
      activeSessionIdByNode: Object.fromEntries(sessions.map((s) => [s.nodeId, s.id])),
    });
  }

  it("uses the inventory entry's node id when the projections disagree", () => {
    const rig = rigRepo.createRig("node-map-split");
    const local = rigRepo.addNode(rig.id, mintLogicalId("seat"), { runtime: "claude-code" });
    const otherRig = rigRepo.createRig("node-map-other");
    const projected = rigRepo.addNode(otherRig.id, mintLogicalId("seat"), { runtime: "claude-code" });
    sessionRegistry.registerSession(local.id, mintSessionName("seat@node-map-split"));
    insertStartupContextRow(db, projected.id);
    const inventory = inventoryOver(db);
    const original = inventory.ofRig.bind(inventory);
    vi.spyOn(inventory, "ofRig").mockImplementation((rigId) => original(rigId).map((entry) => ({ ...entry, nodeId: projected.id })));
    const service = createRestoreCheckService(rigRepo, new SqliteSessionRecords(db), inventory, snapshotRepo, new SqliteRigEventLog(db), undefined, testSeatStartupPorts(db));
    const result = service.check({ rig: "node-map-split", noQueue: true, noHooks: true });
    const startup = result.checks.find((check) => check.check.endsWith(".startup-context"));
    expect(startup?.evidence).toContain(projected.id);
    expect(startup?.status).toBe("green");
  });

  it("uses restore's ranked snapshot and reports missing service inputs in compact output", async () => {
    const rig = rigRepo.createRig("service-rig");
    const selected = snapshotRepo.createSnapshot(rig.id, "auto-pre-down", minimalSnapshotData(rig.id, rig.name));
    snapshotRepo.createSnapshot(rig.id, "manual", minimalSnapshotData(rig.id, rig.name));
    rigRepo.setServicesRecord(rig.id, {
      kind: "compose", specJson: "{}", rigRoot: path.join(openRigHome, "missing-service"),
      composeFile: path.join(openRigHome, "missing-compose.yaml"),
    });
    const before = db.prepare("SELECT COUNT(*) AS n FROM snapshots").get();
    const response = await app.request("/api/restore-check?rig=service-rig&compact=1&noQueue=true&noHooks=true");
    const body = (await response.json()) as RestoreCheckJson;
    const check = must(body.checks.find((c: { check: string }) => c.check === "rig.service-rig.restore-preconditions"));
    expect(response.status).toBe(200);
    expect(check.status).toBe("red");
    expect(check.evidence).toContain(`Snapshot ${selected.id}`);
    expect(check.evidence).toContain("service_rig_root_missing");
    expect(check.evidence).toContain("service_compose_file_missing");
    expect(body.recovery.status).toBe("blocked");
    expect(db.prepare("SELECT COUNT(*) AS n FROM snapshots").get()).toEqual(before);
  });

  it("reports eligible current-state recovery for an older-occupant snapshot without capture", async () => {
    const rig = rigRepo.createRig("changed-occupant");
    const node = rigRepo.addNode(rig.id, mintLogicalId("seat"), { runtime: "terminal" });
    sessionRegistry.registerSession(node.id, mintSessionName("seat@changed-occupant"));
    insertStartupContextRow(db, node.id, { runtime: "terminal" });
    snapshotRepo.createSnapshot(rig.id, "auto-pre-down", minimalSnapshotData(rig.id, rig.name));
    const before = db.prepare("SELECT COUNT(*) AS n FROM snapshots").get();
    const body = (await (await app.request("/api/restore-check?rig=changed-occupant&noQueue=true&noHooks=true")).json()) as RestoreCheckJson;
    expect(body.recovery.status).toBe("actionable");
    const input = must(body.checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions")));
    expect(input.status).toBe("yellow");
    expect(input.evidence).toContain("older occupant");
    expect(must(body.recovery.actions[0]).command).toBe("rig up --existing changed-occupant");
    expect(db.prepare("SELECT COUNT(*) AS n FROM snapshots").get()).toEqual(before);
  });

  it("isolates a real factory snapshot read error to its rig", () => {
    const broken = rigRepo.createRig("broken-read");
    const good = rigRepo.createRig("good-read");
    snapshotRepo.createSnapshot(good.id, "manual", minimalSnapshotData(good.id, good.name));
    const original = snapshotRepo.selectRestoreUsable.bind(snapshotRepo);
    const selection = vi.spyOn(snapshotRepo, "selectRestoreUsable").mockImplementation((id) => {
      if (id === broken.id) throw new Error("fixture snapshot read failure");
      return original(id);
    });
    try {
      const result = createRestoreCheckService(rigRepo, new SqliteSessionRecords(db), inventoryOver(db), snapshotRepo, new SqliteRigEventLog(db), undefined, testSeatStartupPorts(db)).check({ noQueue: true, noHooks: true });
      expect(result.rigs.find((r) => r.rigId === broken.id)?.status).toBe("unknown");
      expect(result.checks.find((c) => c.check === "rig.good-read.restore-preconditions")?.status).toBe("green");
      expect(result.recovery.unknown[0]?.reason).toContain("fixture snapshot read failure");
    } finally {
      selection.mockRestore();
    }
  });

  it("does not add snapshot selection to a running-ready composed status poll", async () => {
    const rig = rigRepo.createRig("ready-poll");
    const node = rigRepo.addNode(rig.id, mintLogicalId("seat"), { runtime: "terminal" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("seat@ready-poll"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    insertStartupContextRow(db, node.id, { runtime: "terminal" });
    seedCurrentSnapshot(rig.id);
    // OF-29: "running-ready" now needs tmux to agree with the DB, so this rig's
    // seat is live in the tmux double (default double: session absent).
    const liveTmux = mockTmuxAdapterProbing("present");
    const liveSetup = createTestApp(db, { tmux: liveTmux });
    const liveApp = createApp(liveSetup.appDependencies);
    const selection = vi.spyOn(liveSetup.snapshotRepo, "selectRestoreUsable");
    try {
      expect((await liveApp.request(`/api/rigs/${rig.id}/status`)).status).toBe(200);
      expect(selection).not.toHaveBeenCalled();
      await liveApp.request("/api/restore-check?rig=ready-poll&noQueue=true&noHooks=true");
      expect(selection).toHaveBeenCalledTimes(1);
    } finally {
      selection.mockRestore();
    }
  });

  // workspaces-o9o.46: with no OPENRIG_SHARED_DOCS_ROOT the tree is <OPENRIG_HOME>/shared-docs (this test's home, read when the
  // route resolves it), no longer the account's ~/.openrig/shared-docs.
  it.each(["configured", "default"])("resolves the spec root and probes the SQLite queue store for %s shared-docs", async (layout) => {
    const home = path.join(openRigHome, "isolated-home");
    const sharedDocs = layout === "configured"
      ? path.join(openRigHome, "custom shared-docs")
      : path.join(openRigHome, "shared-docs");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", layout === "configured" ? `  ${sharedDocs}  ` : "");
    try {
      const rig = rigRepo.createRig("test-rig");
      rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const rigRoot = path.join(sharedDocs, "rigs", "test-rig");
      fs.mkdirSync(rigRoot, { recursive: true });
      fs.writeFileSync(path.join(rigRoot, "rig.yaml"), "name: test-rig\n");

      const res = await app.request("/api/restore-check?noHooks=true");
      expect(res.status).toBe(200);
      const body = (await res.json()) as RestoreCheckJson;
      expect(body.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ check: "rig.test-rig.spec-present", status: "green", evidence: `Spec present at ${path.join(rigRoot, "rig.yaml")}` }),
        expect.objectContaining({
          check: "seat.dev.impl.queue-store", status: "green",
          evidence: "Daemon SQLite queue_items store is queryable; an empty queue is valid",
        }),
      ]));
    } finally {
      vi.unstubAllEnvs();
      if (layout === "default") fs.rmSync(path.join(sharedDocs, "rigs", "test-rig"), { recursive: true, force: true });
    }
  });

  it("reports a rig launched from a spec outside the shared-docs root as not checked, not red (#130)", async () => {
    const sharedDocs = path.join(openRigHome, "empty shared-docs");
    fs.mkdirSync(sharedDocs, { recursive: true });
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", sharedDocs);
    try {
      const rig = rigRepo.createRig("outside-rig");
      seedCurrentSnapshot(rig.id);

      const res = await app.request("/api/restore-check?rig=outside-rig&noQueue=true&noHooks=true");
      expect(res.status).toBe(200);
      const body = (await res.json()) as RestoreCheckJson;
      const spec = must(body.checks.find((c: { check: string }) => c.check === "rig.outside-rig.spec-present"));
      expect(spec).toEqual(expect.objectContaining({ status: "yellow", remediationSafe: true }));
      expect(spec.evidence).toContain("Not checked: no launch spec location could be established");
      expect(spec.evidence).toContain(path.join(sharedDocs, "rigs", "outside-rig", "rig.yaml"));
      expect(body.counts.red).toBe(0);
      expect(body.verdict).toBe("restorable_with_caveats");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("GET /api/restore-check returns JSON with verdict + checks + repairPacket", async () => {
    rigRepo.createRig("test-rig");

    const res = await app.request("/api/restore-check");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    expect(body.verdict).toBeDefined();
    expect(["restorable", "restorable_with_caveats", "not_restorable", "unknown"]).toContain(body.verdict);
    expect(body.readiness).toBeDefined();
    expect(["ready", "ready_with_caveats", "not_ready", "unknown"]).toContain(body.readiness.status);
    expect(body.continuity).toBeDefined();
    expect(body.rigs).toBeInstanceOf(Array);
    expect(body.hostInfra).toBeDefined();
    expect(body.counts).toBeDefined();
    expect(body.checks).toBeInstanceOf(Array);
    // repairPacket is null when restorable, array when caveats/blockers exist
    if (body.verdict === "restorable") {
      expect(body.repairPacket).toBeNull();
    } else {
      expect(body.repairPacket).toBeInstanceOf(Array);
    }

    // Every check has required fields
    for (const check of body.checks) {
      expect(typeof check.check).toBe("string");
      expect(["green", "yellow", "red"]).toContain(check.status);
      expect(typeof check.evidence).toBe("string");
      expect(typeof check.remediation).toBe("string");
    }
  });

  it("GET /api/restore-check?rig=test-rig filters to named rig", async () => {
    rigRepo.createRig("rig-a");
    rigRepo.createRig("rig-b");

    const res = await app.request("/api/restore-check?rig=rig-a");
    const body = (await res.json()) as RestoreCheckJson;

    const rigChecks = body.checks.filter((c: { check: string }) => c.check.includes("rig."));
    expect(rigChecks.every((c: { check: string }) => !c.check.includes("rig-b"))).toBe(true);
  });

  it("GET /api/restore-check?rig=unknown returns not_restorable with red check", async () => {
    rigRepo.createRig("real-rig");

    const res = await app.request("/api/restore-check?rig=nonexistent");
    const body = (await res.json()) as RestoreCheckJson;

    expect(body.verdict).toBe("not_restorable");
    const notFound = must(body.checks.find((c: { check: string }) => c.check.includes("nonexistent")));
    expect(notFound).toBeDefined();
    expect(notFound.status).toBe("red");
  });

  it("GET /api/restore-check?noQueue=true skips queue checks", async () => {
    const rig = rigRepo.createRig("test-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });

    const res = await app.request("/api/restore-check?noQueue=true");
    const body = (await res.json()) as RestoreCheckJson;

    const queueChecks = body.checks.filter((c: { check: string }) => c.check.includes("queue-store"));
    expect(queueChecks).toHaveLength(0);
  });

  it("GET /api/restore-check?noHooks=true skips hook checks", async () => {
    const rig = rigRepo.createRig("test-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });

    const res = await app.request("/api/restore-check?noHooks=true");
    const body = (await res.json()) as RestoreCheckJson;

    const hookChecks = body.checks.filter((c: { check: string }) => c.check.includes("hooks"));
    expect(hookChecks).toHaveLength(0);
  });

  it("GET /api/restore-check recognizes the selected Claude activity-hook delivery", async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-route-hook-cwd-"));
    const settingsDir = path.join(projectDir, ".claude");
    const settingsPath = path.join(settingsDir, "settings.local.json");
    // beforeEach changes the environment; delivery and this reader must retain the daemon root.
    expect(openRigHome).not.toBe(OPENRIG_HOME);
    const relayPath = path.join(OPENRIG_HOME, "state", "claude-activity-hooks", "activity-relay.cjs");
    const previousRelay = fs.existsSync(relayPath) ? fs.readFileSync(relayPath) : null;
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.mkdirSync(path.dirname(relayPath), { recursive: true });
    fs.writeFileSync(relayPath, "// test relay\n");
    const manifestPath = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/claude.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const relayEvents = Object.entries(manifest.hooks)
      .filter(([, groups]) => groups.some((group) => group.hooks.some((hook) => hook.command.includes("activity-relay.cjs"))))
      .map(([event]) => event);
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: Object.fromEntries(relayEvents.map((event) => [
      event, [{ hooks: [{ type: "command", command: `node '${relayPath}'` }] }],
    ])) }));
    const rig = rigRepo.createRig("hooked-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: projectDir });
    insertStartupContextRow(db, node.id, {
      projectionEntriesJson: JSON.stringify([{
        category: "runtime_resource", effectiveId: "shared:claude_activity_hooks",
        sourceSpec: "shared", sourcePath: "/source/activity-hooks", resourcePath: "hooks",
        absolutePath: "/source/activity-hooks", resourceType: "claude_activity_hooks",
      }]),
    });

    try {
      const res = await app.request("/api/restore-check?rig=hooked-rig");
      const body = (await res.json()) as RestoreCheckJson;
      const hook = must(body.checks.find((c: { check: string }) => c.check.includes(".hooks")));

      expect(res.status).toBe(200);
      expect(hook).toEqual(expect.objectContaining({
        status: "green",
        remediation: "",
      }));
      expect(hook.evidence).toContain(settingsPath);
      expect(hook.evidence).toContain("hook execution is not verified");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      if (previousRelay) fs.writeFileSync(relayPath, previousRelay);
      else fs.rmSync(relayPath, { force: true });
    }
  });

  it("GET /api/restore-check returns actionable recovery for a snapshot-backed stopped rig", async () => {
    const rig = rigRepo.createRig("recoverable-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@recoverable-rig"));
    forceSessionStatus(sessionRegistry, session.id, "stopped");
    forceStartupStatus(sessionRegistry, session.id, "failed");
    // The seat's session captured its resume token: a resumable seat WITHOUT one is stopped by restore for a decision
    // (OF-40), and the check says so; this row is about a seat restore can resume.
    updateResumeToken(sessionRegistry, session.id, "claude_session_id", "native-uuid");
    insertStartupContextRow(db, node.id);
    seedCurrentSnapshot(rig.id);

    const res = await app.request("/api/restore-check?rig=recoverable-rig&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    expect(body.recovery).toEqual({
      status: "actionable",
      summary: expect.stringContaining("1 rig can be recovered") as unknown,
      actions: [
        expect.objectContaining({
          scope: "rig",
          rigId: rig.id,
          rigName: "recoverable-rig",
          command: "rig up --existing recoverable-rig",
          safe: false,
          blocking: true,
        }),
      ],
      blocked: [],
      unknown: [],
    });
  });

  it("GET /api/restore-check blocks recovery when a stopped snapshot-backed rig is missing startup context", async () => {
    const rig = rigRepo.createRig("recoverable-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@recoverable-rig"));
    forceSessionStatus(sessionRegistry, session.id, "stopped");
    forceStartupStatus(sessionRegistry, session.id, "failed");
    seedCurrentSnapshot(rig.id);

    const res = await app.request("/api/restore-check?rig=recoverable-rig&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const startup = must(body.checks.find((c: { check: string }) => c.check === "seat.dev-impl@recoverable-rig.startup-context"));

    expect(startup).toEqual(expect.objectContaining({
      status: "red",
    }));
    expect(startup.evidence).toContain("startup context");
    expect(body.recovery).toEqual({
      status: "blocked",
      summary: expect.stringContaining("1 rig blocked") as unknown,
      actions: [],
      blocked: [
        expect.objectContaining({
          scope: "rig",
          rigId: rig.id,
          rigName: "recoverable-rig",
          reason: expect.stringContaining("startup context") as unknown,
        }),
      ],
      unknown: [],
    });
  });

  it("GET /api/restore-check returns structured JSON for malformed startup-context rows", async () => {
    const rig = rigRepo.createRig("malformed-startup-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@malformed-startup-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    insertStartupContextRow(db, node.id, {
      resolvedFilesJson: "{",
    });
    seedCurrentSnapshot(rig.id);

    const res = await app.request("/api/restore-check?rig=malformed-startup-rig&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const startup = must(body.checks.find((c: { check: string }) => c.check === "seat.dev-impl@malformed-startup-rig.startup-context"));

    expect(startup).toEqual(expect.objectContaining({
      status: "yellow",
      remediationSafe: false,
    }));
    expect(startup.evidence).toContain("JSON");
    expect(startup.evidence).toContain("resolved_files_json");
    expect(body.readiness.reason).not.toBe("unknown_probe_state");
    expect(body.checks.some((c: { check: string }) => c.check === "probe.error")).toBe(false);
  });

  it.each([
    [null],
    [{ category: "runtime_resource", resourceType: "claude_activity_hooks" }],
  ])("GET /api/restore-check preserves malformed selection members as hook caveats: %j", async (member) => {
    const rig = rigRepo.createRig("malformed-selection-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@malformed-selection-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    insertStartupContextRow(db, node.id, { projectionEntriesJson: JSON.stringify([member]) });
    const res = await app.request("/api/restore-check?rig=malformed-selection-rig&noQueue=true");
    expect(res.status).toBe(200);
    const body = (await res.json()) as RestoreCheckJson;
    const hook = must(body.checks.find((c: { check: string }) => c.check === "seat.dev-impl@malformed-selection-rig.hooks"));
    expect(hook.status).toBe("yellow");
    expect(hook.evidence).not.toContain("not selected");
    expect(must(body.checks.find((c: { check: string }) => c.check.endsWith(".startup-context"))).evidence).toContain("projection_entries_json");
  });

  it("GET /api/restore-check does not false-green malformed startup_actions_json", async () => {
    const rig = rigRepo.createRig("malformed-startup-actions-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@malformed-startup-actions-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    insertStartupContextRow(db, node.id, {
      startupActionsJson: "{",
    });
    seedCurrentSnapshot(rig.id);

    const res = await app.request("/api/restore-check?rig=malformed-startup-actions-rig&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const startup = must(body.checks.find((c: { check: string }) => c.check === "seat.dev-impl@malformed-startup-actions-rig.startup-context"));

    expect(startup).toBeDefined();
    expect(startup.status).not.toBe("green");
    expect(startup).toEqual(expect.objectContaining({
      status: "yellow",
      remediationSafe: false,
    }));
    expect(startup.evidence).toContain("startup_actions_json");
    expect(body.readiness.reason).not.toBe("unknown_probe_state");
    expect(body.checks.some((c: { check: string }) => c.check === "probe.error")).toBe(false);
  });

  it("daemon.reachable is green inside daemon route (self-proof)", async () => {
    rigRepo.createRig("test-rig");

    const res = await app.request("/api/restore-check");
    const body = (await res.json()) as RestoreCheckJson;

    const daemon = must(body.checks.find((c: { check: string }) => c.check === "daemon.reachable"));
    expect(daemon).toBeDefined();
    expect(daemon.status).toBe("green");
    expect(daemon.evidence).toContain("Daemon running");
  });

  it("GET /api/restore-check returns non-null repairPacket with blocking field for broken fixture", async () => {
    // Create a rig with a node and no persisted startup context, producing a
    // non-null repairPacket without treating an uninspected hook selection as ready.
    const rig = rigRepo.createRig("broken-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });

    const res = await app.request("/api/restore-check?rig=broken-rig");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    expect(body.readiness).toBeDefined();
    expect(body.readiness.status).not.toBe("ready");
    expect(body.rigs).toBeInstanceOf(Array);
    expect(body.rigs[0]).toEqual(expect.objectContaining({
      rigId: rig.id,
      rigName: "broken-rig",
      expectedNodes: 1,
      runningReadyNodes: expect.any(Number) as unknown,
      blockedNodes: expect.any(Number) as unknown,
      caveatNodes: expect.any(Number) as unknown,
      blockingChecks: expect.any(Array) as unknown,
      caveatChecks: expect.any(Array) as unknown,
    }));
    expect(body.hostInfra).toEqual(expect.objectContaining({
      status: "not_declared",
    }));
    // Missing startup context remains a non-blocking caveat.
    expect(body.repairPacket).toBeInstanceOf(Array);
    expect(body.repairPacket.length).toBeGreaterThan(0);

    // Each repair step has the required fields including blocking
    for (const step of body.repairPacket) {
      expect(typeof step.step).toBe("number");
      expect(typeof step.command).toBe("string");
      expect(typeof step.rationale).toBe("string");
      expect(typeof step.safe).toBe("boolean");
      expect(typeof step.blocking).toBe("boolean");
    }

    // Hook selection is unavailable, so its repair remains non-blocking.
    const hookStep = body.repairPacket.find((s: { rationale: string }) => s.rationale.includes("Hook"));
    if (hookStep) {
      expect(hookStep.blocking).toBe(false);
    }
  });

  it("GET /api/restore-check surfaces declared host-infra state from OPENRIG_HOME", async () => {
    fs.writeFileSync(path.join(openRigHome, "host-infra.json"), VALID_HOST_INFRA_DECLARATION);
    rigRepo.createRig("declared-rig");

    const res = await app.request("/api/restore-check?rig=declared-rig");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const check = must(body.checks.find((entry: { check: string }) => entry.check === "host.bootstrap-autostart.declaration"));
    expect(check).toEqual(expect.objectContaining({
      status: "green",
    }));
    expect(check.evidence).toContain(path.join(openRigHome, "host-infra.json"));
    expect(check.evidence).toContain("declared, not verified");
    expect(body.hostInfra).toEqual(expect.objectContaining({
      status: "declared",
      evidence: expect.stringContaining("declared, not verified") as unknown,
    }));
  });

  it("GET /api/restore-check surfaces schemaVersion 2 evidence paths present", async () => {
    const daemonPath = path.join(openRigHome, "daemon", "launchd.plist");
    const supportPath = path.join(openRigHome, "supervisor-wake", "README.md");
    fs.mkdirSync(path.dirname(daemonPath), { recursive: true });
    fs.mkdirSync(path.dirname(supportPath), { recursive: true });
    fs.writeFileSync(path.join(openRigHome, "host-infra.json"), v2HostInfraDeclaration());
    fs.writeFileSync(daemonPath, "daemon evidence");
    fs.writeFileSync(supportPath, "support evidence");
    rigRepo.createRig("declared-rig");

    const res = await app.request("/api/restore-check?rig=declared-rig");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const check = must(body.checks.find((entry: { check: string }) => entry.check === "host.bootstrap-autostart.declaration"));
    expect(check).toEqual(expect.objectContaining({
      status: "green",
    }));
    expect(check.evidence).toContain("declared, evidence paths present, not autostart verified");
    expect(check.evidence).toContain(daemonPath);
    expect(check.evidence).toContain(supportPath);
    expect(body.hostInfra).toEqual(expect.objectContaining({
      status: "declared",
      evidence: expect.stringContaining("not autostart verified") as unknown,
    }));
  });

  it("GET /api/restore-check surfaces schemaVersion 2 missing evidence path as caveat", async () => {
    const daemonPath = path.join(openRigHome, "daemon", "launchd.plist");
    const supportPath = path.join(openRigHome, "supervisor-wake", "README.md");
    fs.mkdirSync(path.dirname(daemonPath), { recursive: true });
    fs.writeFileSync(path.join(openRigHome, "host-infra.json"), v2HostInfraDeclaration());
    fs.writeFileSync(daemonPath, "daemon evidence");
    rigRepo.createRig("declared-rig");

    const res = await app.request("/api/restore-check?rig=declared-rig&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const check = must(body.checks.find((entry: { check: string }) => entry.check === "host.bootstrap-autostart.declaration"));
    expect(check).toEqual(expect.objectContaining({
      status: "yellow",
    }));
    expect(check.evidence).toContain(supportPath);
    expect(body.hostInfra.status).toBe("declared");
    expect(body.repairPacket.some((step: { command: string; safe: boolean; blocking: boolean }) => (
      step.command.includes(supportPath) && step.safe === false && step.blocking === false
    ))).toBe(true);
  });

  it("GET /api/restore-check?rig=nonexistent preserves missing host-infra state", async () => {
    rigRepo.createRig("real-rig");

    const res = await app.request("/api/restore-check?rig=nonexistent&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const check = must(body.checks.find((entry: { check: string }) => entry.check === "host.bootstrap-autostart.declaration"));
    expect(body.verdict).toBe("not_restorable");
    expect(check).toEqual(expect.objectContaining({
      status: "yellow",
      evidence: expect.stringContaining(path.join(openRigHome, "host-infra.json")) as unknown,
    }));
    expect(body.hostInfra).toEqual(expect.objectContaining({
      status: "not_declared",
      evidence: check.evidence,
    }));
  });

  it("GET /api/restore-check?rig=nonexistent preserves declared host-infra state", async () => {
    fs.writeFileSync(path.join(openRigHome, "host-infra.json"), VALID_HOST_INFRA_DECLARATION);
    rigRepo.createRig("real-rig");

    const res = await app.request("/api/restore-check?rig=nonexistent&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);

    const body = (await res.json()) as RestoreCheckJson;
    const check = must(body.checks.find((entry: { check: string }) => entry.check === "host.bootstrap-autostart.declaration"));
    expect(body.verdict).toBe("not_restorable");
    expect(check).toEqual(expect.objectContaining({
      status: "green",
      evidence: expect.stringContaining(path.join(openRigHome, "host-infra.json")) as unknown,
    }));
    expect(body.hostInfra).toEqual(expect.objectContaining({
      status: "declared",
      evidence: check.evidence,
    }));
  });

  it("GET /api/restore-check route catch returns actionable repairPacket", async () => {
    const spy = vi.spyOn(RestoreCheckService.prototype, "check").mockImplementationOnce(() => {
      throw new Error("route boom");
    });

    try {
      const res = await app.request("/api/restore-check");
      expect(res.status).toBe(500);

      const body = (await res.json()) as RestoreCheckJson;
      expect(body.verdict).toBe("unknown");
      expect(body.readiness.status).toBe("unknown");
      expect(body.readiness.reason).toBe("unknown_probe_state");
      expect(body.recovery).toEqual({
        status: "unknown",
        summary: expect.stringContaining("could not be inspected") as unknown,
        actions: [],
        blocked: [],
        unknown: [
          expect.objectContaining({
            scope: "host",
            reason: expect.stringContaining("route boom") as unknown,
          }),
        ],
      });
      expect(body.checks[0]).toEqual(expect.objectContaining({
        check: "probe.error",
        status: "red",
        remediation: "Check daemon logs with: rig daemon logs",
      }));
      expect(must(body.checks[0]).evidence).toContain("route boom");
      expect(body.repairPacket).toEqual([{
        step: 1,
        command: "Check daemon logs with: rig daemon logs",
        rationale: expect.stringContaining("route boom") as unknown,
        safe: true,
        blocking: true,
      }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("GET /api/restore-check?rig=nonexistent returns repairPacket with blocking:true entry", async () => {
    rigRepo.createRig("real-rig");

    const res = await app.request("/api/restore-check?rig=nonexistent");
    const body = (await res.json()) as RestoreCheckJson;

    expect(body.verdict).toBe("not_restorable");
    expect(body.repairPacket).toBeInstanceOf(Array);
    const blocker = must(body.repairPacket.find((s: { blocking: boolean }) => s.blocking));
    expect(blocker).toBeDefined();
    expect(blocker.command).toContain("rig ps");
  });

  // --- H62 absence proofs ---

  it("GET /api/restore-check response has no fullyBack or assertion fields", async () => {
    rigRepo.createRig("test-rig");

    const res = await app.request("/api/restore-check");
    const body = (await res.json()) as RestoreCheckJson;

    expect("fullyBack" in body).toBe(false);
    expect("assertion" in body).toBe(false);
    expect(body.readiness).toBeDefined();
    expect(body.continuity).toBeDefined();
  });

  it("route 500 fallback emits readiness + continuity with no legacy fields", async () => {
    const spy = vi.spyOn(RestoreCheckService.prototype, "check").mockImplementationOnce(() => {
      throw new Error("fallback test");
    });

    try {
      const res = await app.request("/api/restore-check");
      expect(res.status).toBe(500);
      const body = (await res.json()) as RestoreCheckJson;

      expect("fullyBack" in body).toBe(false);
      expect("assertion" in body).toBe(false);
      expect(body.readiness).toBeDefined();
      expect(body.readiness.status).toBe("unknown");
      expect(body.continuity).toBeDefined();
      expect(body.continuity.status).toBe("not_proven");
      expect(body.continuity.unprovenCapabilities).toBeInstanceOf(Array);
      expect(body.continuity.unprovenCapabilities.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("continuity is always not_proven in route responses", async () => {
    rigRepo.createRig("test-rig");

    const res = await app.request("/api/restore-check");
    const body = (await res.json()) as RestoreCheckJson;

    expect(body.continuity.status).toBe("not_proven");
    expect(body.continuity.evidence).toBeTruthy();
    expect(body.continuity.unprovenCapabilities).toContain("provider_session_resume");
  });

  // OPR.0.4.0.29 — compact vs --ready (ready=1) at the PRODUCTION route (finding 3:
  // exercise restoreCheckRoutes, not a duplicate test-only path).
  it("?compact=1 drops green checks (token win); ?compact=1&ready=1 keeps the ready detail", async () => {
    rigRepo.createRig("test-rig");

    const compact = (await (await app.request("/api/restore-check?compact=1")).json()) as RestoreCheckJson;
    // Green checks (e.g. daemon.reachable) are dropped in compact mode.
    expect(compact.checks.some((c: { check: string }) => c.check === "daemon.reachable")).toBe(false);

    const compactReady = (await (await app.request("/api/restore-check?compact=1&ready=1")).json()) as RestoreCheckJson;
    // --ready (ready=1) keeps the ready-seat (green) detail while staying compact,
    // NOT dropping to the full firehose (FR-2 corrective).
    expect(compactReady.checks.some((c: { check: string }) => c.check === "daemon.reachable")).toBe(true);
    expect(compactReady.checks.length).toBeGreaterThan(compact.checks.length);
  });
});
