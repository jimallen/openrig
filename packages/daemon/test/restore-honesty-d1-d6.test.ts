import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OPR.0.5.7.1 — RESTORE HONESTY, narrowed repair child D1+D6a (amended SPEC
// post-stamp sha256 a2fbcd795fa9bb215917027fc09d76628fd0308da480fd7ba803a0120b14ed61,
// A1 independently re-stamped; desk ruling qitem-20260829080039-c47a571e).
//
// D1 FOUR-WAY OCCUPANT TRUTH: the ONLY case where legacy inference may run is
// the WHOLE activeSessionIdByNode field being absent (a pre-convention
// snapshot). A PRESENT map with a null value, a MISSING node key, or a
// DANGLING id each fails LOUDLY with zero resume and zero replacement
// occupant — never newest-row-wins, never silently legacy. The fixture
// premise is EXPLICIT: every snapshot rewrite states its relation mode;
// nothing is cloned accidentally from capture.
//
// D6a UNCONDITIONAL ZERO REPLAY: an exact resume cannot replay startup or
// onboarding content, and replay-ONLY validation cannot block the resume
// (the incident's own discriminator: continuity never needed the replay
// container). A deliberate fresh launch still validates its replay inputs in
// full. The former replay opt-in surface is REMOVED WHOLE — the absence pin
// below proves no encoding of it survives in this child's source or tests.

import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter, ResumeResult } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { Snapshot } from "../src/domain/snapshot-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { must } from "./helpers/must.js";

// Hand-authored ULIDs where lexical order is the trap: OLD sorts before NEW,
// so "latest = max id" (the retired defect) would pick NEW.
const ULID_OLD = "01ARZ3NDEKTSV4RRFFQ69G5AAA";
const ULID_MID = "01ARZ3NDEKTSV4RRFFQ69G5MMM";
const ULID_NEW = "01ARZ3NDEKTSV4RRFFQ69G5ZZZ";
const ULID_GONE = "01ARZ3NDEKTSV4RRFFQ69G5XXX"; // named by a dangling relation

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
  });
}

function mockClaudeResume(result?: ResumeResult) {
  const resume = vi.fn(() => Promise.resolve(result ?? { ok: true as const }));
  const adapter = stubOf<ClaudeResumeAdapter>({
    canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
    resume,
  });
  return Object.assign(adapter, { resumeSpy: resume });
}

function mockCodexResume(): CodexResumeAdapter {
  return stubOf<CodexResumeAdapter>({
    canResume: vi.fn(() => false),
    resume: vi.fn(() => Promise.resolve({ ok: true as const })),
  });
}

/** Content-channel spy adapter: `project` carries projection entries,
 *  `deliverStartup` carries startup files/actions. */
function spyRuntimeAdapter() {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn<(plan?: { entries?: unknown[] }, binding?: unknown) => Promise<{ projected: never[]; skipped: never[]; failed: never[] }>>(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn<(...args: unknown[]) => Promise<{ delivered: number; failed: never[] }>>(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "t", resumeType: "claude_id" })),
  };
}

/** The relation mode a fixture DECLARES — no state is ever cloned by accident
 *  from capture (the hidden-premise defect the repair ruling named). */
type RelationMode =
  | { mode: "field-absent" }
  | { mode: "explicit-null" }
  | { mode: "missing-node-key" }
  | { mode: "explicit-id"; id: string }
  | { mode: "dangling-id"; id: string };

describe("OPR.0.5.7.1 repair child — D1 four-way occupant truth + D6a unconditional zero replay", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let checkpointStore: CheckpointStore;
  let snapshotCapture: SnapshotCapture;

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    checkpointStore = new SqliteCheckpointStore(db);
    snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  });

  afterEach(() => {
    db.close();
  });

  function createOrchestrator(opts?: { claude?: ClaudeResumeAdapter; tmux?: TmuxAdapter }) {
    const tmux = opts?.tmux ?? mockTmux();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    return composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
      db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: opts?.claude ?? mockClaudeResume(),
      codexResume: mockCodexResume(),
    })).orchestrator;
  }

  function seedSnapshot(opts?: { startupContext?: { entries: unknown[]; files: unknown[]; actions: unknown[] } }): { snap: Snapshot; nodeId: string } {
    const rig = rigRepo.createRig("r77");
    const node = rigRepo.addNode(rig.id, mintLogicalId("seat"), { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("r77-seat"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-seed", "resume_if_possible", sess.id);
    if (opts?.startupContext) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, JSON.stringify(opts.startupContext.entries), JSON.stringify(opts.startupContext.files), JSON.stringify(opts.startupContext.actions), "claude-code");
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, sess.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    return { snap, nodeId: node.id };
  }

  /** Rewrite the snapshot's session rows AND its relation state, both stated
   *  explicitly by the caller. */
  function rewriteSnapshot(
    snap: Snapshot,
    nodeId: string,
    rows: { id: string; status: string; token: string }[],
    relation: RelationMode,
  ): Snapshot {
    const data = JSON.parse(JSON.stringify(snap.data)) as {
      sessions: (Record<string, unknown> & { nodeId: string })[];
      activeOccupantsByNode?: unknown;
      activeSessionIdByNode?: Record<string, string | null>;
    };
    const template = data.sessions.find((s) => s.nodeId === nodeId);
    data.sessions = rows.map((r) => ({
      ...template,
      nodeId,
      id: r.id,
      status: r.status,
      resumeType: "claude_name",
      resumeToken: r.token,
      restorePolicy: "resume_if_possible",
    }));
    // This suite pins compatibility with the predecessor relation field. A
    // freshly captured snapshot also carries the new tri-state relation, so
    // remove it before expressing each legacy relation premise below.
    delete data.activeOccupantsByNode;
    switch (relation.mode) {
      case "field-absent":
        delete data.activeSessionIdByNode;
        break;
      case "explicit-null":
        data.activeSessionIdByNode = { [nodeId]: null };
        break;
      case "missing-node-key":
        data.activeSessionIdByNode = { "some-other-node": null };
        break;
      case "explicit-id":
      case "dangling-id":
        data.activeSessionIdByNode = { [nodeId]: relation.id };
        break;
    }
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);
    const updated = snapshotRepo.getSnapshot(snap.id);
    if (!updated) throw new Error("expected updated snapshot");
    return updated;
  }

  const resumeTokenArg = (claude: ReturnType<typeof mockClaudeResume>, call = 0): unknown =>
    (claude.resumeSpy.mock.calls[call] as unknown[] | undefined)?.[2];

  function expectLoudUnrecoverable(
    result: Awaited<ReturnType<RestoreOrchestrator["restore"]>>,
    claude: ReturnType<typeof mockClaudeResume>,
    naming?: string[],
  ) {
    expect(result.ok).toBe(true);
    if (result.ok) {
      const seat = result.result.nodes.find((n) => n.logicalId === "seat");
      expect(seat?.status).toBe("failed");
      const err = seat && "error" in seat ? String(seat.error) : "";
      expect(err.length).toBeGreaterThan(0);
      for (const term of naming ?? []) expect(err).toContain(term);
    }
    // Zero resume, zero replacement occupant: the seat's sessions are exactly
    // as the (stopped) prior state left them — nothing launched.
    expect(claude.resumeSpy).not.toHaveBeenCalled();
  }

  // ------------------------------------------------------------------ D1 ---

  it("D1-legacy-single: WHOLE field absent + a single row — legacy inference resolves it", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "unknown", token: "tok-active" },
    ], { mode: "field-absent" });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expect(result.ok).toBe(true);
    expect(resumeTokenArg(claude)).toBe("tok-active");
  });

  it("D1-legacy-uniquely-running: field absent + several rows — the uniquely-running row wins, never the newest ULID", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "exited", token: "tok-oldest" },
      { id: ULID_MID, status: "running", token: "tok-active" },
      { id: ULID_NEW, status: "superseded", token: "tok-stale" },
    ], { mode: "field-absent" });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expect(result.ok).toBe(true);
    expect(resumeTokenArg(claude)).toBe("tok-active");
  });

  it("D1-legacy-ambiguous: field absent + two running rows — loud unrecoverable, zero resume, zero replacement", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-a" },
      { id: ULID_NEW, status: "running", token: "tok-b" },
    ], { mode: "field-absent" });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expectLoudUnrecoverable(result, claude, [ULID_OLD, ULID_NEW]);
  });

  it("D1-explicit-hit: a valid explicit relation is consumed directly, no status inference", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "detached", token: "tok-active" },
      { id: ULID_NEW, status: "detached", token: "tok-stale" },
    ], { mode: "explicit-id", id: ULID_OLD });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expect(result.ok).toBe(true);
    expect(resumeTokenArg(claude)).toBe("tok-active");
  });

  it("D1-present-null: PRESENT map + explicit null with historical rows — loud unrecoverable, never silently legacy", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-a" },
      { id: ULID_NEW, status: "superseded", token: "tok-b" },
    ], { mode: "explicit-null" });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expectLoudUnrecoverable(result, claude);
  });

  it("D1-missing-key: PRESENT map missing this node's key — loud unrecoverable, never silently legacy", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-a" },
    ], { mode: "missing-node-key" });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expectLoudUnrecoverable(result, claude);
  });

  it("D1-dangling: a non-null relation naming no snapshot row — loud unrecoverable NAMING the offending relation", async () => {
    const { snap, nodeId } = seedSnapshot();
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-a" },
    ], { mode: "dangling-id", id: ULID_GONE });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude }).restore(fixed.id);
    expectLoudUnrecoverable(result, claude, [ULID_GONE]);
  });

  it("D1-absence-pin: the max-ULID reduce stays gone from the production source (second encoding)", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, "../src/domain/restore-orchestrator.ts"), "utf8");
    const hits = source.match(/s\.id > latest\.id \? s : latest/g) ?? [];
    expect(hits).toHaveLength(0);
  });

  it("D1-roundtrip: capture + JSON persistence preserves a valid explicit relation AND an explicit null", () => {
    // (a) exactly one RUNNING session row: capture records it as the occupant.
    // (Desk ruling on 0ecd79a3: registerSession's default 'unknown' is a
    // fixture premise, not an occupant — capture semantics stay
    // exactly-one-running, so the fixture states the occupancy explicitly.)
    const rigA = rigRepo.createRig("rt-a");
    const nodeA = rigRepo.addNode(rigA.id, mintLogicalId("seat"), { role: "worker", runtime: "claude-code" });
    const sessA = sessionRegistry.registerSession(nodeA.id, mintSessionName("r78-seat"));
    forceSessionStatus(sessionRegistry, sessA.id, "running");
    const snapA = snapshotCapture.captureSnapshot(rigA.id, "manual");
    const rawA = db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapA.id) as { data: string };
    expect((JSON.parse(rawA.data) as { activeSessionIdByNode: Record<string, string | null> }).activeSessionIdByNode[nodeA.id]).toBe(sessA.id);

    // (b) several rows, none uniquely running: capture records an EXPLICIT
    // null (ambiguous at source, recorded honestly) and JSON keeps it.
    const rigB = rigRepo.createRig("rt-b");
    const nodeB = rigRepo.addNode(rigB.id, mintLogicalId("seat"), { role: "worker", runtime: "claude-code" });
    const s1 = sessionRegistry.registerSession(nodeB.id, mintSessionName("r79-seat"));
    const s2 = sessionRegistry.registerSession(nodeB.id, mintSessionName("r79-seat-v2"));
    forceSessionStatus(sessionRegistry, s1.id, "running");
    forceSessionStatus(sessionRegistry, s2.id, "running");
    const snapB = snapshotCapture.captureSnapshot(rigB.id, "manual");
    const rawB = db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapB.id) as { data: string };
    const mapB = (JSON.parse(rawB.data) as { activeSessionIdByNode: Record<string, string | null> }).activeSessionIdByNode;
    expect(Object.prototype.hasOwnProperty.call(mapB, nodeB.id)).toBe(true);
    expect(mapB[nodeB.id]).toBeNull();
  });

  // ----------------------------------------------------------------- D6a ---

  const GHOST_CONTEXT = {
    entries: [{
      absolutePath: "/tmp/never-read/CLAUDE.md",
      relativePath: "CLAUDE.md",
      category: "memory",
      mergeStrategy: "managed_block",
      content: "STARTUP-GHOST-BLOCK",
    }],
    files: [{ path: "required-onboarding.md", absolutePath: "/tmp/never-read/required-onboarding.md", required: true, appliesOn: ["restore"] }],
    actions: [{ type: "send_text", text: "STARTUP-GHOST-PROMPT", idempotent: true }],
  };

  it("D6a-resume-unblocked: exact resume + MISSING required replay-only file SUCCEEDS and delivers zero content", async () => {
    const { snap, nodeId } = seedSnapshot({ startupContext: GHOST_CONTEXT });
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-active" },
    ], { mode: "explicit-id", id: ULID_OLD });
    const claude = mockClaudeResume();
    const adapter = spyRuntimeAdapter();
    const result = await createOrchestrator({ claude }).restore(fixed.id, {
      adapters: { "claude-code": adapter },
      // The required replay file does not exist. Replay-only validation must
      // not block the resume: continuity never needed the replay container.
      fsOps: { exists: (p) => !p.includes("never-read") },
    });
    expect(result.ok).toBe(true);
    expect(claude.resumeSpy).toHaveBeenCalledTimes(1);
    expect(resumeTokenArg(claude)).toBe("tok-active");
    const projectedEntries = adapter.project.mock.calls[0]?.[0]?.entries ?? [];
    expect(projectedEntries).toHaveLength(0);
    const delivered = adapter.deliverStartup.mock.calls.flatMap((c) => JSON.stringify(c[0] ?? ""));
    expect(delivered.join("")).not.toContain("STARTUP-GHOST");
  });

  // OF-32 stage 3: a seat started fresh takes its startup files from the same decision `rig seat launch --fresh` makes
  // (here: this rig records no spec source, so the seat's own saved context, read with the same strict reader). That
  // decision is made, and its required files checked, per seat before the launch, so a missing file now refuses the
  // seat (no session started) instead of blocking the whole restore.
  const SAVED_FRESH_CONTEXT = {
    entries: [{ category: "guidance", effectiveId: "ghost-role", sourceSpec: "agent", sourcePath: "/tmp/never-read",
      resourcePath: "role.md", absolutePath: "/tmp/never-read/role.md", mergeStrategy: "managed_block" }],
    files: [{ path: "required-onboarding.md", absolutePath: "/tmp/never-read/required-onboarding.md", ownerRoot: "/tmp/never-read",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] }],
    actions: [{ type: "send_text", value: "STARTUP-GHOST-PROMPT", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true }],
  };

  it("D6a-fresh-still-validates: a deliberate fresh launch with the same missing required file still fails, before its launch", async () => {
    const { snap, nodeId } = seedSnapshot({ startupContext: SAVED_FRESH_CONTEXT });
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-active" },
    ], { mode: "explicit-id", id: ULID_OLD });
    const adapter = spyRuntimeAdapter();
    const result = await createOrchestrator().restore(fixed.id, {
      adapters: { "claude-code": adapter },
      fsOps: { exists: (p) => !p.includes("never-read") },
      freshLogicalIds: [mintLogicalId("seat")],
    });
    // Deliberate fresh CONSUMES the replay inputs, so their validation stands: the seat is refused and nothing ran.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ logicalId: "seat", status: "failed",
      error: expect.stringContaining("/tmp/never-read/required-onboarding.md") as unknown })]);
    expect(must(result.result.nodes[0]).error).toContain("No session was started");
    expect(adapter.project).not.toHaveBeenCalled();
    expect(adapter.deliverStartup).not.toHaveBeenCalled();
  });

  it("D6a-zero-content-pin: exact resume with intact startup context still delivers ZERO content (launch leg intact)", async () => {
    const { snap, nodeId } = seedSnapshot({ startupContext: GHOST_CONTEXT });
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-active" },
    ], { mode: "explicit-id", id: ULID_OLD });
    const claude = mockClaudeResume();
    const adapter = spyRuntimeAdapter();
    const result = await createOrchestrator({ claude }).restore(fixed.id, {
      adapters: { "claude-code": adapter },
    });
    expect(result.ok).toBe(true);
    expect(claude.resumeSpy).toHaveBeenCalledTimes(1);
    const projectedEntries = adapter.project.mock.calls[0]?.[0]?.entries ?? [];
    expect(projectedEntries).toHaveLength(0);
  });

  it("D6a-fresh-replay-floor: a deliberate fresh launch keeps its startup replay when inputs exist", async () => {
    const { snap, nodeId } = seedSnapshot({ startupContext: SAVED_FRESH_CONTEXT });
    const fixed = rewriteSnapshot(snap, nodeId, [
      { id: ULID_OLD, status: "running", token: "tok-active" },
    ], { mode: "explicit-id", id: ULID_OLD });
    const adapter = spyRuntimeAdapter();
    const result = await createOrchestrator().restore(fixed.id, {
      adapters: { "claude-code": adapter },
      freshLogicalIds: [mintLogicalId("seat")],
      // every replay input exists on this path
    });
    expect(result.ok).toBe(true);
    const projectedEntries = adapter.project.mock.calls[0]?.[0]?.entries ?? [];
    expect(projectedEntries.length).toBeGreaterThan(0);
  });

  // -------------------------------------------------- opt-in surface gone ---

  it("D6a-optin-absence-pin: no encoding of the removed replay opt-in survives in this child's source or tests", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // The identifier is constructed, never spelled contiguously here.
    const camel = ["startup", "Replay", "Opt", "In"].join("");
    const snake = ["startup", "replay", "opt", "in"].join("_");
    const kebab = ["startup", "replay", "opt", "in"].join("-");
    const needle = new RegExp(`${camel}|${snake}|${kebab}`, "i");
    const surfaces = [
      "../src/domain/restore-orchestrator.ts",
      "../src/domain/snapshot-capture.ts",
      "../src/domain/types.ts",
      "./restore-honesty-d1-d6.test.ts",
      "./restore-orchestrator.test.ts",
    ];
    for (const rel of surfaces) {
      const bytes = fs.readFileSync(path.join(here, rel), "utf8");
      const hit = needle.exec(bytes);
      expect(hit, `${rel} must carry no encoding of the removed opt-in surface (found: ${hit?.[0] ?? "none"})`).toBeNull();
    }
  });

  // workspaces-39r49 L600 (R5): K1 split RigSpec, rig events, and node inventory out of types.ts; pin the split type files too.
  it("D6a-optin-absence-pin-split-types: no encoding of the removed replay opt-in survives in the split domain type files", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const camel = ["startup", "Replay", "Opt", "In"].join("");
    const snake = ["startup", "replay", "opt", "in"].join("_");
    const kebab = ["startup", "replay", "opt", "in"].join("-");
    const needle = new RegExp(`${camel}|${snake}|${kebab}`, "i");
    const splitSurfaces = [
      "../src/domain/rigspec-types.ts",
      "../src/domain/rig-event-types.ts",
      "../src/domain/node-inventory-types.ts",
    ];
    for (const rel of splitSurfaces) {
      const bytes = fs.readFileSync(path.join(here, rel), "utf8");
      const hit = needle.exec(bytes);
      expect(hit, `${rel} must carry no encoding of the removed opt-in surface (found: ${hit?.[0] ?? "none"})`).toBeNull();
    }
  });
});
