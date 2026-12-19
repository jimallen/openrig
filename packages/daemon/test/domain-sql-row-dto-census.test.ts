// workspaces-pocg.31 (Hex T2g): Mechanical AST census pinning that ZERO domain types/ports/services
// under packages/daemon/src/domain/ carry SQL-column (snake_case) row DTO shapes.
// Ratchet retired to 0 and deleted in Slice R4.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { createSqliteInPlaceRestartStore } from "../src/adapters/node-in-place-restart-io.js";
import { sqliteRunningTmuxSeats } from "../src/adapters/sqlite-structural-activity-seats.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { findSessionOwnerOtherThan } from "../src/domain/session-ownership.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { must } from "./helpers/must.js";

const DAEMON_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOMAIN_DIR = join(DAEMON_ROOT, "src", "domain");

const SNAKE_CASE_PROPERTY = /^[a-z0-9]+_[a-z0-9_]+$/;

/**
 * Audited non-SQL external wire / YAML / HTTP / Slack / hook / sidecar-JSON contracts in domain/.
 * Every entry is a verified external format (NOT a SQLite row/column shape). No new entry may be
 * added here to bypass the SQL-row DTO census; any new snake_case property outside this exact map
 * fails the census immediately.
 */
const EXTERNAL_WIRE_SNAKE_CONTRACTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  // Claude statusline sidecar JSON & Codex token-count event payloads
  "context-usage-sources.ts": { SidecarRaw: 13, CodexTokenCountEvent: 6 },
  // Fleet rollup JSON keys (attention_required)
  "crash/crash-cart-conductor.ts": { FleetRollup: 1 },
  // EC-2 wave-map JSON block schema
  "execution-view.ts": { WaveMapData: 2 },
  // Slack Socket Mode & Web API wire payloads
  "gateway/slack/inbound.ts": { SlackEvent: 3, SlackBlockActions: 7, SocketEnvelope: 1 },
  "gateway/slack/manifest.ts": { SlackAppManifest: 11 },
  "gateway/slack/slack-api.ts": { PostChatMessageInput: 1 },
  // Selection manifest YAML/JSON document
  "health/health-context.ts": { SelectionManifestDoc: 2 },
  // Claude sidecar occupant JSON input
  "model-divergence/current-generation-record.ts": { ClaudeOccupantRecordInput: 5 },
  // Policy YAML / JSON rule configuration & evaluation contexts
  "policies/artifact-pool-helpers.ts": { ArtifactPoolSpec: 4, ScannedArtifact: 2 },
  "policies/artifact-pool-ready.ts": { ArtifactPoolReadyContext: 1 },
  "policies/edge-artifact-required.ts": { EdgeArtifactRequiredContext: 2 },
  "policies/workflow-keepalive.ts": { WorkflowKeepaliveContext: 5 },
  // Codex hook state JSON file format
  "provider/codex/codex-seat-home.ts": { HookStateRecord: 1 },
  // Claude statusline JSON payload
  "provider/provider-signals.ts": { ClaudeStatuslineReading: 2 },
  // Queue wait-spec YAML/JSON document
  "queue/queue-wait-backoff.ts": { WaitSpec: 1 },
  // Restore-check HTTP readiness class counts
  "restore-check-service.ts": { ReadinessClassCounts: 3 },
  // Claude sidecar JSON reader callback shapes
  "resume-metadata-refresher.ts": { ResumeMetadataRefresherDeps: 2 },
  "resume-token-capture.ts": { ResumeTokenCaptureDeps: 2 },
  // Rig-mode YAML / operator contract fields
  "rig-mode/rig-mode-defaults.ts": { RecommendedModeDefaults: 7 },
  "rig-mode/rig-mode-types.ts": { OperatorContextModeRecord: 9 },
  // Scope approval audit note JSON fields
  "scope/scope-approve.ts": { ScopeApprovalAuditNotes: 6 },
  // HTTP seat refusal & sidecar reader callback shapes
  "seat-lifecycle-service.ts": { SeatLifecycleDeps: 2, SeatRefusal: 3 },
  // HTTP seat-status & switch-client wire responses
  "seat-status-service.ts": { SeatStatus: 18, SeatStatusResult: 3 },
  "seat-switch-client-service.ts": { SeatSwitchClientSuccess: 1, SeatSwitchClientResult: 3 },
  // Claude sidecar JSON reader callback shape
  "session-reconciler.ts": { SessionReconcilerDeps: 2 },
  // Workflow YAML spec schema
  "workflow/workflow-types.ts": {
    WorkflowGateSpec: 1,
    WorkflowAcceptanceSpec: 1,
    WorkflowGuardedExecSpec: 3,
    WorkflowRoleSpec: 2,
    WorkflowStepSpec: 8,
    WorkflowInvariants: 4,
    WorkflowLoopGuards: 2,
    WorkflowExceptionRoutingSpec: 1,
    WorkflowSpec: 4,
  },
};

function walkDomainTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkDomainTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

export function scanSourceForSnakeCaseTypes(
  fileName: string,
  sourceText: string,
): Record<string, string[]> {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const found: Record<string, string[]> = {};

  function recordMembers(typeName: string, members: ts.NodeArray<ts.TypeElement>): void {
    const snakes: string[] = [];
    for (const m of members) {
      if (ts.isPropertySignature(m)) {
        const raw = m.name.getText(sf).replace(/^["']|["']$/g, "");
        if (SNAKE_CASE_PROPERTY.test(raw)) {
          snakes.push(raw);
        }
      }
      walkNested(typeName, m);
    }
    if (snakes.length > 0) {
      found[typeName] = [...(found[typeName] ?? []), ...snakes];
    }
  }

  function walkNested(typeName: string, node: ts.Node): void {
    ts.forEachChild(node, (child) => {
      if (ts.isTypeLiteralNode(child)) {
        recordMembers(typeName, child.members);
      } else {
        walkNested(typeName, child);
      }
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isInterfaceDeclaration(node)) {
      recordMembers(node.name.text, node.members);
    } else if (ts.isTypeAliasDeclaration(node)) {
      walkNested(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return found;
}

describe("workspaces-pocg.31: domain SQL-column snake_case row DTO census", () => {
  it("positive controls: catches planted *Row DTOs, non-*Row SQL DTOs, and snake_case fields on existing types", () => {
    expect(
      scanSourceForSnakeCaseTypes(
        "planted-row.ts",
        `export interface FooRow { rig_id: string; node_id: string; ok: boolean; }`,
      ),
    ).toEqual({ FooRow: ["rig_id", "node_id"] });

    expect(
      scanSourceForSnakeCaseTypes(
        "planted-record.ts",
        `export type BarRecord = { session_name: string; created_at: string; };`,
      ),
    ).toEqual({ BarRecord: ["session_name", "created_at"] });

    expect(
      scanSourceForSnakeCaseTypes(
        "planted-nested.ts",
        `export interface Wrapper { inner: { rig_id: string; }; }\nexport type Joined = Base & { session_name: string; };`,
      ),
    ).toEqual({ Wrapper: ["rig_id"], Joined: ["session_name"] });

    expect(
      scanSourceForSnakeCaseTypes(
        "clean-domain.ts",
        `export interface CleanSeat { rigId: string; nodeId: string; sessionName: string | null; }`,
      ),
    ).toEqual({});
  });

  it("scans the full domain/ population (>= 700 files) and asserts ZERO SQL-column snake_case DTOs outright", () => {
    const files = walkDomainTsFiles(DOMAIN_DIR);
    expect(files.length).toBeGreaterThanOrEqual(700);

    const observedSqlCounts: Record<string, Record<string, number>> = {};
    const observedWireCounts: Record<string, Record<string, number>> = {};
    for (const full of files) {
      const rel = relative(DOMAIN_DIR, full).split("\\").join("/");
      const found = scanSourceForSnakeCaseTypes(rel, readFileSync(full, "utf8"));
      if (Object.keys(found).length === 0) continue;
      const counts = Object.fromEntries(Object.entries(found).map(([typeName, props]) => [typeName, props.length]));
      if (rel in EXTERNAL_WIRE_SNAKE_CONTRACTS) {
        observedWireCounts[rel] = counts;
      } else {
        observedSqlCounts[rel] = counts;
      }
    }

    // External wire allowlist stays tight and exact: no silent growth or drift.
    expect(observedWireCounts).toEqual(EXTERNAL_WIRE_SNAKE_CONTRACTS);

    // Zero SQL-column DTOs anywhere in domain/ (ratchet deleted in R4).
    expect(observedSqlCounts, "domain/ must carry zero SQL-column snake_case DTOs").toEqual({});
  });

  it("R1 adapter mapping parity: SqliteWhoamiRecords translates SQL columns into pure camelCase domain types", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rig = mintRigId("rig-whoami-r1");
      const nodeA = mintNodeId("node-whoami-a");
      const nodeB = mintNodeId("node-whoami-b");
      const logA = mintLogicalId("lead.a");
      const logB = mintLogicalId("worker.b");
      const sessA = mintSessionName("lead-a@whoami-r1");

      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rig, "whoami-r1");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig, "core");
      db.prepare(
        `INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, pod_id, agent_ref, profile, label, resolved_spec_name, resolved_spec_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(nodeA, rig, logA, "orchestrator", "claude-code", "/tmp/a", "pod-1", "agent/a", "default", "lead", "spec-a", "2.0.0");
      db.prepare(
        `INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(nodeB, rig, logB, "worker", "codex", "/tmp/b");
      db.prepare("INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)").run(
        "edge-1", rig, nodeA, nodeB, "delegates_to",
      );
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, external_session_name) VALUES (?, ?, ?, ?, ?)").run(
        "bind-1", nodeA, "tmux", sessA, null,
      );
      db.prepare(
        "INSERT INTO sessions (id, node_id, session_name, status, resume_token, resume_type, resume_last_probe_status) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("sess-1", nodeA, sessA, "running", "tok-abc", "codex_id", "resumable");

      const records = new SqliteWhoamiRecords(db);
      expect(records.getNodeById(nodeA)).toEqual({
        id: nodeA,
        rigId: rig,
        logicalId: logA,
        role: "orchestrator",
        runtime: "claude-code",
        cwd: "/tmp/a",
        podId: "pod-1",
        agentRef: "agent/a",
        profile: "default",
        label: "lead",
        resolvedSpecName: "spec-a",
        resolvedSpecVersion: "2.0.0",
      });
      expect(records.bindingOf(nodeA)).toEqual({
        attachmentType: "tmux",
        tmuxSession: sessA,
        externalSessionName: null,
      });
      expect(records.listEdgesForRig(rig)).toEqual([
        { sourceId: nodeA, targetId: nodeB, kind: "delegates_to" },
      ]);
      expect(records.getLatestResumeRow(nodeA)).toEqual({
        resumeToken: "tok-abc",
        resumeType: "codex_id",
        resumeLastProbeStatus: "resumable",
      });
    } finally {
      db.close();
    }
  });

  it("R1 adapter mapping parity: OutboxHandler.unsettledGroups returns pure camelCase domain fields", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const handler = new OutboxHandler(db);
      const now = Date.now();
      const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
      handler.record(
        { messageClass: "content", outboxId: "out-r1", senderSession: "s@rig", destinationSession: "a@rig", body: "hi", identityProvenance: "transport:v1" },
        targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, "a@rig"),
      );
      db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(ago(30), "out-r1");
      const groups = handler.unsettledGroups(ago(24 * 7), ago(24));
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({
        prov: "transport:v1",
        state: "pending",
        band: "window",
        n: 1,
        damaged: 0,
      });
      expect(typeof must(groups[0]).firstId).toBe("number");
      expect(typeof must(groups[0]).lastId).toBe("number");
      expect(typeof must(groups[0]).firstSeen).toBe("string");
      expect(typeof must(groups[0]).lastSeen).toBe("string");
      expect("first_id" in must(groups[0])).toBe(false);
      expect("last_id" in must(groups[0])).toBe(false);
      expect("first_seen" in must(groups[0])).toBe(false);
      expect("last_seen" in must(groups[0])).toBe(false);
    } finally {
      db.close();
    }
  });

  it("R2 adapter mapping parity: SqliteRigDirectory, SqliteSeatIdentityRunningSeats, InPlaceRestartStore, and sqliteRunningTmuxSeats return pure camelCase domain types", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rig = mintRigId("rig-r2");
      const nodeA = mintNodeId("node-r2-a");
      const nodeB = mintNodeId("node-r2-b");
      const logA = mintLogicalId("dev.alpha");
      const logB = mintLogicalId("dev.beta");
      const sessA = mintSessionName("dev-alpha@rig-r2");
      const sessB = mintSessionName("dev-beta@rig-r2");

      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rig, "rig-r2");
      db.prepare("INSERT INTO pods (id, rig_id, label, namespace) VALUES (?, ?, ?, ?)").run("pod-r2", rig, "Dev", "dev");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, pod_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        nodeA, rig, logA, "worker", "claude-code", "/tmp/a", "pod-r2",
      );
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd, pod_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        nodeB, rig, logB, "worker", "codex", "/tmp/b", "pod-r2",
      );
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, ?, ?, ?)").run(
        "bind-r2-a", nodeA, "tmux", sessA, "%11",
      );
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, ?, ?, ?)").run(
        "bind-r2-b", nodeB, "tmux", sessB, "%22",
      );
      const rotProc = JSON.stringify({ pid: 42, startedAt: "2026-12-08T00:00:00Z" });
      const launchProc = JSON.stringify({ token: "orig-tok", pid: 42, startedAt: "2026-12-08T00:00:00Z" });
      db.prepare(
        `INSERT INTO sessions (id, node_id, session_name, status, origin, resume_token, resume_provenance, resume_rotated_from, resume_rotated_process, resume_launch_process)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("sess-r2-a", nodeA, sessA, "running", "launched", "rot-tok", "hook", "orig-tok", rotProc, launchProc);
      db.prepare(
        `INSERT INTO sessions (id, node_id, session_name, status, origin)
         VALUES (?, ?, ?, ?, ?)`,
      ).run("sess-r2-b", nodeB, sessB, "running", "claimed");

      const dir = new SqliteRigDirectory(db);
      expect(dir.resolveSeat(rig, nodeA)).toEqual({
        nodeId: nodeA,
        rigId: rig,
        logicalId: logA,
        podId: "pod-r2",
        tmuxSession: sessA,
        latestSessionId: "sess-r2-a",
        latestSessionName: sessA,
        latestSessionStatus: "running",
        latestSessionOrigin: "launched",
      });
      expect(dir.podMembers(rig, "pod-r2")).toEqual([
        { id: nodeA, logicalId: logA, latestSessionName: sessA, latestSessionId: "sess-r2-a" },
        { id: nodeB, logicalId: logB, latestSessionName: sessB, latestSessionId: "sess-r2-b" },
      ]);
      expect(dir.releaseRows(rig)).toEqual([
        { nodeId: nodeA, logicalId: logA, sessionId: "sess-r2-a", sessionName: sessA, sessionOrigin: "launched" },
        { nodeId: nodeB, logicalId: logB, sessionId: "sess-r2-b", sessionName: sessB, sessionOrigin: "claimed" },
      ]);

      const runningSeats = new SqliteSeatIdentityRunningSeats(db).listRunningSeats();
      expect(runningSeats.find((s) => s.nodeId === nodeA)).toEqual({
        nodeId: nodeA,
        rigId: rig,
        logicalId: logA,
        runtime: "claude-code",
        sessionName: sessA,
        tmuxPane: "%11",
        resumeToken: "rot-tok",
        resumeRotation: { token: "orig-tok", process: { pid: 42, startedAt: "2026-12-08T00:00:00Z" } },
      });

      const restartStore = createSqliteInPlaceRestartStore(db);
      expect(restartStore.listCodexPeers(nodeA)).toEqual([
        { id: nodeB, logicalId: logB, tmuxSession: sessB, tmuxPane: "%22" },
      ]);

      const tmuxSeats = sqliteRunningTmuxSeats(db)();
      expect(tmuxSeats).toEqual([
        { sessionName: sessA, runtime: "claude-code" },
        { sessionName: sessB, runtime: "codex" },
      ]);
      expect("session_name" in must(tmuxSeats[0])).toBe(false);
    } finally {
      db.close();
    }
  });

  it("R3 adapter mapping parity: SqliteSessionRecords, SqliteSeatStartupFacts, and SqliteNativeEndpoints return pure camelCase domain types", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rig = mintRigId("rig-r3");
      const nodeA = mintNodeId("node-r3-a");
      const nodeB = mintNodeId("node-r3-b");
      const logA = mintLogicalId("dev.alpha");
      const logB = mintLogicalId("dev.beta");
      const sessA = mintSessionName("dev-alpha@rig-r3");
      const sessOld = mintSessionName("dev-alpha-old@rig-r3");
      const sessB = mintSessionName("dev-beta@rig-r3");

      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rig, "rig-r3");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)").run(
        nodeA, rig, logA, "worker", "claude-code", "/tmp/r3-a",
      );
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)").run(
        nodeB, rig, logB, "worker", "codex", "/tmp/r3-b",
      );
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "bind-r3-a", nodeA, "tmux", sessA, "@1", "%11", "2026-12-08T00:00:00Z",
      );
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "bind-r3-b", nodeB, "tmux", sessB, "@2", "%22", "2026-12-08T00:00:01Z",
      );
      db.prepare(
        `INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, resume_token, startup_completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("sess-r3-a1", nodeA, sessOld, "running", "launched", "ready", "tok-old", "2026-12-08T00:00:00Z", "2026-12-08 00:00:00");
      db.prepare(
        `INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, resume_token, startup_completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("sess-r3-a2", nodeA, sessA, "running", "launched", "failed", "tok-a", "2026-12-08T00:00:02Z", "2026-12-08 00:00:02");
      db.prepare(
        `INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, resume_token, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("sess-r3-b1", nodeB, sessB, "running", "claimed", "ready", "tok-b", "2026-12-08 00:00:03");
      db.prepare(
        `INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, ?, ?, ?)`,
      ).run("ten-r3-a", nodeA, 1, "gen-r3-a", "initial");
      db.prepare(
        `INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)`,
      ).run(rig, nodeA, '{"error":"boom"}');

      const records = new SqliteSessionRecords(db);
      const byName = records.sessionByName(sessA);
      expect(byName).toEqual({ id: "sess-r3-a2", nodeId: nodeA, sessionName: sessA, rigId: rig });
      expect("node_id" in must(byName)).toBe(false);
      expect("session_name" in must(byName)).toBe(false);
      expect("rig_id" in must(byName)).toBe(false);

      const owner = findSessionOwnerOtherThan(records, sessA, nodeB);
      expect(owner).toEqual({ nodeId: nodeA, logicalId: logA, rigName: "rig-r3", rigId: rig });
      expect("node_id" in must(owner)).toBe(false);
      expect("logical_id" in must(owner)).toBe(false);

      const latest = records.latestSessionOf(nodeA);
      expect(latest).toEqual({ id: "sess-r3-a2", sessionName: sessA, status: "running", origin: "launched" });
      expect("session_name" in must(latest)).toBe(false);

      expect(records.sessionsOfSeat(nodeA, "id")).toEqual([
        { id: "sess-r3-a1", sessionName: sessOld, status: "running", origin: "launched" },
        { id: "sess-r3-a2", sessionName: sessA, status: "running", origin: "launched" },
      ]);
      expect(records.liveSessionsOfSeatExcept(nodeA, "sess-r3-a2")).toEqual([
        { id: "sess-r3-a1", sessionName: sessOld, status: "running", origin: "launched" },
      ]);

      const startupFacts = new SqliteSeatStartupFacts(db);
      const candidates = startupFacts.latestSeatSessions(nodeA);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({
        nodeId: nodeA,
        rigArchived: false,
        sessionId: "sess-r3-a2",
        sessionName: sessA,
        runtime: "claude-code",
        resumeToken: "tok-a",
        cwd: "/tmp/r3-a",
        startupStatus: "failed",
        status: "running",
        startupCompletedAt: "2026-12-08T00:00:02Z",
        bindingId: "bind-r3-a",
        bindingAttachmentType: "tmux",
        bindingSession: sessA,
        bindingPane: "%11",
        bindingWindow: "@1",
        bindingUpdatedAt: "2026-12-08T00:00:00Z",
        generationUuid: "gen-r3-a",
      });
      expect("node_id" in must(candidates[0])).toBe(false);
      expect("session_name" in must(candidates[0])).toBe(false);

      const startupRow = startupFacts.latestSessionNamed(sessA);
      expect(startupRow).toEqual({
        id: "sess-r3-a2",
        nodeId: nodeA,
        rigId: rig,
        logicalId: logA,
        runtime: "claude-code",
        resumeToken: "tok-a",
        tmuxPane: "%11",
        startupStatus: "failed",
        status: "running",
        latestErrorPayload: '{"error":"boom"}',
      });
      expect("node_id" in must(startupRow)).toBe(false);
      expect("latest_error_payload" in must(startupRow)).toBe(false);

      const endpoints = new SqliteNativeEndpoints(db);
      endpoints.upsert({
        nodeId: nodeA,
        sessionName: sessA,
        generation: "gen-r3-a",
        socketPath: "/tmp/4242.sock",
        transcriptPath: "/tmp/t.jsonl",
        claudePid: 4242,
        execPath: "/bin/claude",
        claudeVersion: "2.1.400",
        probeResult: "pass",
        nameEnvelope: true,
        registeredAtText: timeTextOf("2026-12-08T00:00:05.000Z"),
      });
      const snap = endpoints.get(nodeA);
      expect(snap).toEqual({
        nodeId: nodeA,
        sessionName: sessA,
        generation: "gen-r3-a",
        socketPath: "/tmp/4242.sock",
        transcriptPath: "/tmp/t.jsonl",
        claudePid: 4242,
        execPath: "/bin/claude",
        claudeVersion: "2.1.400",
        probeResult: "pass",
        nameEnvelope: true,
        registration: { text: "2026-12-08T00:00:05.000Z", at: "2026-12-08T00:00:05.000Z" },
      });
      expect("node_id" in must(snap)).toBe(false);
      expect("socket_path" in must(snap)).toBe(false);
      expect("name_envelope" in must(snap)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("R4 adapter mapping parity: SqliteBootstrapRecords and SqlitePsProjectionFacts return pure camelCase domain types", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rig = mintRigId("rig-r4");
      const node = mintNodeId("node-r4");
      const log = mintLogicalId("dev.alpha");

      db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run(rig, "rig-r4", "2026-12-08 01:00:00");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)").run(
        node, rig, log, "worker", "claude-code", "/tmp/r4",
      );
      db.prepare(
        "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, 'auto-periodic', 'complete', '{}', ?)",
      ).run("snap-r4", rig, "2026-12-08 01:05:00");

      db.prepare(
        `INSERT INTO bootstrap_runs (id, source_kind, source_ref, status, rig_id, created_at, applied_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run("boot-r4", "local", "spec.yaml", "completed", rig, "2026-12-08T01:00:00.000Z", "2026-12-08T01:02:00.000Z");
      db.prepare(
        `INSERT INTO bootstrap_actions (id, bootstrap_id, seq, action_kind, subject_type, subject_name, provider, command_preview, status, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "act-r4", "boot-r4", 1, "runtime_check", "runtime", "claude-code", "anthropic", "claude --version", "completed", '{"ok":true}', "2026-12-08T01:01:00.000Z",
      );

      const bootRecords = new SqliteBootstrapRecords(db);
      const run = bootRecords.findRun("boot-r4");
      expect(run).toEqual({
        id: "boot-r4",
        sourceKind: "local",
        sourceRef: "spec.yaml",
        status: "completed",
        rigId: rig,
        createdAt: "2026-12-08T01:00:00.000Z",
        appliedAt: "2026-12-08T01:02:00.000Z",
      });
      expect("source_kind" in must(run)).toBe(false);
      expect("rig_id" in must(run)).toBe(false);
      expect("created_at" in must(run)).toBe(false);
      expect(bootRecords.listRuns()).toEqual([run]);

      const action = bootRecords.findAction("act-r4");
      expect(action).toEqual({
        id: "act-r4",
        bootstrapId: "boot-r4",
        seq: 1,
        actionKind: "runtime_check",
        subjectType: "runtime",
        subjectName: "claude-code",
        provider: "anthropic",
        commandPreview: "claude --version",
        status: "completed",
        detailJson: '{"ok":true}',
        createdAt: "2026-12-08T01:01:00.000Z",
      });
      expect("bootstrap_id" in must(action)).toBe(false);
      expect("action_kind" in must(action)).toBe(false);
      expect("detail_json" in must(action)).toBe(false);
      expect(bootRecords.listRunActions("boot-r4")).toEqual([action]);

      const psFacts = new SqlitePsProjectionFacts(db);
      const summaries = psFacts.listRigSummaries({ includeArchived: true });
      expect(summaries).toEqual([
        {
          rigId: rig,
          name: "rig-r4",
          archivedAt: { at: "2026-12-08T01:00:00.000Z", text: "2026-12-08 01:00:00" },
          nodeCount: 1,
          latestSnapshotAt: { at: "2026-12-08T01:05:00.000Z", text: "2026-12-08 01:05:00" },
          autoPeriodicCount: 1,
        },
      ]);
      expect("rig_id" in must(summaries[0])).toBe(false);
      expect("node_count" in must(summaries[0])).toBe(false);
      expect("auto_periodic_count" in must(summaries[0])).toBe(false);
    } finally {
      db.close();
    }
  });
});
