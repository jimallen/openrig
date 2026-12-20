import { nodeResumeMetadataFiles } from "../src/adapters/node-resume-metadata-files.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { claudeConversationFilePath, claudeProjectSlug } from "../src/adapters/node-resume-metadata-files.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
import { usableSnapshot } from "./helpers/usable-snapshot.js";
import { psStartText } from "./helpers/process-start-instant.js";
const oldId = "11111111-1111-4111-8111-111111111111";
const newId = "22222222-2222-4222-8222-222222222222";
// A start the process table dated, as the domain stamps it (workspaces-43k2.99): the same instant as 2020-01-01T01:00:00Z.
const startedAt = psStartText(Date.parse("2020-01-01T01:00:00Z"));

describe("Claude current conversation at shutdown", () => {
  let db: ReturnType<typeof createDb>;
  let root: string;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let capture: SnapshotCapture;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-clear-resume-"));
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    capture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry: registry, sessionRecords: registry.sessionRecords, eventBus, snapshotRepo, checkpointStore: new SqliteCheckpointStore(db), continuityStates: new SqliteContinuityStates(db) });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function fixture(provenance: "scrape" | "operator" | "hook" = "scrape", configDir = path.join(root, ".claude"), seatHome?: string) {
    const rig = rigRepo.createRig("clear-test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", cwd: root });
    const name = "worker@clear-test";
    const session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    updateResumeToken(registry, session.id, "claude_id", oldId, provenance);
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "bash", command: "bash", startedAt },
      { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "claude", command: `claude --session-id ${oldId} --name ${name}`, startedAt },
    ];
    const listClaudeProcesses = vi.fn(() => Promise.resolve(rows));
    const probe = vi.fn(() => Promise.resolve("resumable" as const)); // Old history still exists after /clear.
    const tmux = stubOf<TmuxAdapter>({
      getPanePid: vi.fn(() => Promise.resolve(900)),
      killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, host: fixedHostEnvironment(),
      sessionRecords: registry.sessionRecords, tmuxAdapter: tmux, homeDir: root,
      claudeConfigDir: configDir, listClaudeProcesses, probeClaudeResume: probe,
      ...(seatHome ? { seatClaudeConfigDir: (s: { sessionId: string }) => (s.sessionId === session.id ? seatHome : null) } : {}),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    const file = path.join(seatHome ?? configDir, "sessions", "901.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ name, sessionId: newId }));
    // Deterministic current-process timestamp, independent of the test machine's date.
    fs.utimesSync(file, new Date("2020-01-01T02:00:00Z"), new Date("2020-01-01T02:00:00Z"));
    const teardown = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture: capture, tmuxAdapter: tmux, resumeMetadataRefresher: refresher });
    return { rig, session, name, rows, file, tmux, probe, listClaudeProcesses, refresher, teardown };
  }

  it("captures the post-clear conversation in the actual auto-pre-down snapshot", async () => {
    const f = fixture();
    // Another seat has the same name; a name scan must not select its old conversation.
    fs.writeFileSync(path.join(path.dirname(f.file), "899.json"), JSON.stringify({ name: f.name, sessionId: oldId }));
    const result = await f.teardown.teardown(f.rig.id);
    expect(result.errors).toEqual([]);
    expect(result.sessionsKilled).toBe(1);
    const snap = usableSnapshot(snapshotRepo.getSnapshot(must(result.snapshotId)));
    expect(snap.kind).toBe("auto-pre-down");
    expect(snap.data.sessions.find(s => s.id === f.session.id)?.resumeToken).toBe(newId);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("uses the selected provider config directory for the live PID", async () => {
    const f = fixture("scrape", path.join(root, "custom-config"));
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
  });

  it("reads a seat's own Claude home, not the daemon's selection, for the live PID", async () => {
    const f = fixture("scrape", path.join(root, "daemon-config"), path.join(root, "seat-home"));
    // The daemon's selection holds a stale record for the same pid: it must not be the one read.
    fs.mkdirSync(path.join(root, "daemon-config", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(root, "daemon-config", "sessions", "901.json"), JSON.stringify({ name: f.name, sessionId: oldId }));
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
  });

  it("preserves the same conversation when no clear occurred", async () => {
    const f = fixture();
    fs.writeFileSync(f.file, JSON.stringify({ name: f.name, sessionId: oldId }));
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
  });

  it("preserves null provenance when the current token is unchanged", async () => {
    const f = fixture();
    db.prepare("UPDATE sessions SET resume_provenance = NULL WHERE id = ?").run(f.session.id);
    fs.writeFileSync(f.file, JSON.stringify({ name: f.name, sessionId: oldId }));
    await f.teardown.teardown(f.rig.id);
    const session = must(registry.getSessionsForRig(f.rig.id)[0]);
    expect(session.resumeToken).toBe(oldId);
    expect(session.resumeProvenance).toBeNull();
    expect(session.resumeLastProbeStatus).toBe("resumable");
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("keeps an archived namesake's own conversation in the pre-down snapshot", async () => {
    const f = fixture();
    rigRepo.archiveRig(f.rig.id);
    const live = rigRepo.createRig("clear-test");
    const liveNode = rigRepo.addNode(live.id, mintLogicalId("worker"), { runtime: "claude-code", cwd: root });
    const liveSession = registry.registerSession(liveNode.id, mintSessionName(f.name));
    forceSessionStatus(registry, liveSession.id, "running");
    seedSeatBinding(registry, liveNode.id, { tmuxSession: f.name, tmuxPane: "%2" });
    updateResumeToken(registry, liveSession.id, "claude_id", newId, "scrape");
    // The name and PID file now belong to the live rig, not the archived row.
    must(f.rows[1]).command = `claude --session-id ${newId} --name ${f.name}`;
    const result = await f.teardown.teardown(f.rig.id);
    const snap = usableSnapshot(snapshotRepo.getSnapshot(must(result.snapshotId)));
    expect(result.errors).toEqual([]);
    expect(Reflect.get(f.tmux, "killSession")).not.toHaveBeenCalled();
    expect(registry.getSessionsForRig(live.id)[0]).toMatchObject({ resumeToken: newId, status: "running" });
    expect(snap.data.sessions.find(s => s.id === f.session.id)?.resumeToken).toBe(oldId);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
    expect(f.listClaudeProcesses).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });

  it.each(["missing", "malformed", "wrong-name", "invalid-id", "old-file", "changed-process", "ambiguous-process", "background-process"])("keeps existing shutdown behavior on %s evidence", async (kind) => {
    const f = fixture();
    if (kind === "missing") fs.unlinkSync(f.file);
    if (kind === "malformed") fs.writeFileSync(f.file, "{");
    if (kind === "wrong-name") fs.writeFileSync(f.file, JSON.stringify({ name: "different-seat", sessionId: newId }));
    if (kind === "invalid-id") fs.writeFileSync(f.file, JSON.stringify({ name: f.name, sessionId: [newId] }));
    if (kind === "old-file") fs.utimesSync(f.file, new Date(0), new Date(0));
    if (kind === "changed-process") f.listClaudeProcesses.mockResolvedValueOnce(f.rows).mockResolvedValue([]);
    if (kind === "ambiguous-process") f.rows.push({ ...must(f.rows[1]), pid: 902 });
    if (kind === "background-process") must(f.rows[1]).pgid = 902;
    const result = await f.teardown.teardown(f.rig.id);
    expect(result.errors).toEqual([]);
    expect(result.sessionsKilled).toBe(1);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
    expect(f.probe).toHaveBeenCalledWith(f.name, oldId, root, null);
  });

  it.each(["operator", "hook"] as const)("does not replace a protected %s token", async (provenance) => {
    const f = fixture(provenance);
    await f.teardown.teardown(f.rig.id);
    const session = must(registry.getSessionsForRig(f.rig.id)[0]);
    expect(session.resumeToken).toBe(oldId);
    expect(session.resumeProvenance).toBe(provenance);
  });

  it("does not add process reads or change tokens on periodic fill-null refresh", async () => {
    const f = fixture();
    await f.refresher.refresh([{ sessionId: f.session.id, sessionName: mintSessionName(f.name), runtime: "claude-code", resumeType: "claude_id", resumeToken: oldId }], { fillNullOnly: true });
    expect(f.listClaudeProcesses).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
  });
});

describe("the resumability check of a seat on its own Claude home", () => {
  it("looks for the conversation JSONL in the seat's home (including homes with spaces) without spawning tmux", () => {
    const repoSlug = must(claudeProjectSlug("/repo/work"));
    expect(claudeConversationFilePath("/Users/jim/.claude-cel", "/repo/work", oldId))
      .toBe(`/Users/jim/.claude-cel/projects/${repoSlug}/${oldId}.jsonl`);
    expect(claudeConversationFilePath("/home/a b", "/repo/work", oldId))
      .toBe(`/home/a b/projects/${repoSlug}/${oldId}.jsonl`);
  });
});
