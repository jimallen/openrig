import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
// workspaces-mo3k (sl1 regression, P1): nodes.continuity_outcome was written only by the handover service (fork -> 'forked') and the
// lifecycle service ('fresh'/'failed'), never by restore or launch. A seat forked by a handover and later restored onto its own id
// then still read 'forked', and sl1's fork-only rule refused that id, because its previous row on the same node holds it.
// CoS ruling (option A): every harness launch that is not a fork rewrites nodes.continuity_outcome to the value the startup
// orchestrator computes (resumed / fresh / rebuilt), so 'forked' means the CURRENT occupant was forked. The column is cleared when
// the launch begins, so a launch that fails leaves no stale stamp (node-inventory then derives the label from the restore, as for a
// node that never had one). A fork launch, and a startup that launches nothing (adoption, continuing a started launch), leave it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";

import { StartupOrchestrator, type StartupInput } from "../src/domain/startup-orchestrator.js";
import type { HarnessLaunchResult, NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { recordHookResumeIdentity } from "./helpers/hook-identity.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
const T0 = "Wed Oct 28 08:00:00 2026";
const PANE: NativeProcessRow[] = [
  { pid: 100, ppid: 1, pgid: 100, tpgid: 102, executableName: "zsh", command: "-zsh", startedAt: T0 },
  { pid: 102, ppid: 100, pgid: 102, tpgid: 102, executableName: "claude", command: "claude --resume tok", startedAt: T0 },
];
const PARENT = "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001";
const OWN = "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e002";

let db: Database.Database;
beforeEach(() => { db = createFullTestDb(); });
afterEach(() => { db.close(); });

function adapter(launch: (opts: Parameters<RuntimeAdapter["launchHarness"]>[1]) => HarnessLaunchResult): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn((_binding: NodeBinding, opts: Parameters<RuntimeAdapter["launchHarness"]>[1]) => Promise.resolve(launch(opts))),
  };
}
const resumes = adapter((opts) => ({ ok: true, ...(opts.resumeToken ? { resumeToken: opts.resumeToken, resumeType: "claude_id" } : {}) }));

/** A seat forked by a handover: the parent's row holds PARENT, the fork's occupant recorded OWN; now the fork's row has ended and a
 *  new occupant's row is registered for the next launch. The node reads 'forked', as the handover service leaves it. */
function forkedThenEnded() {
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const rig = rigRepo.createRig("mo3k");
  const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code" });
  const parent = registry.registerSession(node.id, mintSessionName("impl@mo3k"));
  updateResumeToken(registry, parent.id, "claude_id", PARENT, "hook");
  forceSessionStatus(registry, parent.id, "superseded");
  const fork = registry.registerSession(node.id, mintSessionName("impl@mo3k"));
  updateResumeToken(registry, fork.id, "claude_id", OWN, "hook");
  forceSessionStatus(registry, fork.id, "exited");
  db.prepare("UPDATE nodes SET continuity_outcome = 'forked' WHERE id = ?").run(node.id);
  const next = registry.registerSession(node.id, mintSessionName("impl@mo3k"));
  forceSessionStatus(registry, next.id, "running");
  const orchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
    guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(db)),
    tmuxAdapter: tmuxStub({
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      hasSession: vi.fn(() => Promise.resolve(true)),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      getPanePid: vi.fn(() => Promise.resolve(100)),
      capturePaneContent: vi.fn(() => Promise.resolve("❯ \n")),
    }),
    sleep: () => Promise.resolve(),
    listProcesses: () => Promise.resolve(PANE),
  });
  const input = (overrides: Partial<StartupInput>): StartupInput => ({
    rigId: rig.id, nodeId: node.id, sessionId: next.id,
    binding: { id: "b1", nodeId: node.id, tmuxSession: mintSessionName("impl@mo3k"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "." },
    adapter: resumes, plan: { runtime: "claude-code", cwd: ".", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
    resolvedStartupFiles: [], startupActions: [], isRestore: true, ...overrides,
  });
  const continuity = () => (db.prepare("SELECT continuity_outcome FROM nodes WHERE id = ?").get(node.id) as { continuity_outcome: string | null }).continuity_outcome;
  return { rig, node, registry, orchestrator, input, continuity, nextId: next.id };
}

describe("workspaces-mo3k: a launch that is not a fork rewrites the node's continuity outcome", () => {
  it("a seat forked earlier, restored onto its own id: the node reads 'resumed', and the occupant's hook records its own id", async () => {
    const f = forkedThenEnded();
    const result = await f.orchestrator.startNode(f.input({ resumeToken: OWN }));
    expect(result.ok).toBe(true);
    expect(f.continuity()).toBe("resumed");
    // The restored occupant's SessionStart hook (no generation named: an adopted-style post) records the id it resumed.
    f.registry.clearResumeToken(f.nextId);
    expect(recordHookResumeIdentity(f.registry.sessionRecords, { sessionId: f.nextId, nodeId: f.node.id, runtime: "claude-code", type: "claude_id", token: OWN, generation: null })).toBe(true);
  });

  // workspaces-b1js (verify-qa2's mo3k nit): the occupant's first hook can land before launchHarness returns, so the previous
  // occupant's 'forked' must already be cleared then; the row above posts its hook only after startNode returns.
  it("a seat forked earlier, restored onto its own id: its hook before the launch returns records that id", async () => {
    const f = forkedThenEnded();
    let during: string | null | undefined;
    let hookWritten: boolean | undefined;
    const restores = adapter((opts) => {
      during = f.continuity();
      hookWritten = recordHookResumeIdentity(f.registry.sessionRecords, { sessionId: f.nextId, nodeId: f.node.id, runtime: "claude-code", type: "claude_id", token: OWN,
        generation: f.registry.currentOccupantTenure(f.node.id)?.generationUuid ?? null });
      return { ok: true, ...(opts.resumeToken ? { resumeToken: opts.resumeToken, resumeType: "claude_id" } : {}) };
    });
    expect(await f.orchestrator.startNode(f.input({ adapter: restores, resumeToken: OWN }))).toMatchObject({ ok: true, continuityOutcome: "resumed" });
    expect(during, "the fork's 'forked' is gone before the harness starts").toBeNull();
    expect(hookWritten).toBe(true);
    expect((db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(f.nextId) as { resume_token: string | null }).resume_token).toBe(OWN);
    expect(f.continuity()).toBe("resumed");
  });

  it("a launch rewrites only its own node: another forked seat in the rig keeps 'forked'", async () => {
    const f = forkedThenEnded();
    const other = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(f.rig.id, mintLogicalId("other"), { runtime: "claude-code" });
    db.prepare("UPDATE nodes SET continuity_outcome = 'forked' WHERE id = ?").run(other.id);
    expect((await f.orchestrator.startNode(f.input({ resumeToken: OWN }))).ok).toBe(true);
    expect(db.prepare("SELECT continuity_outcome FROM nodes WHERE id = ?").get(other.id)).toEqual({ continuity_outcome: "forked" });
  });

  it("a fresh launch reads 'fresh'", async () => {
    const f = forkedThenEnded();
    expect((await f.orchestrator.startNode(f.input({}))).ok).toBe(true);
    expect(f.continuity()).toBe("fresh");
  });

  it("a rebuild reads 'rebuilt'", async () => {
    const f = forkedThenEnded();
    const rebuildArtifacts = [{ path: "/fixture/rebuild.md", absolutePath: "/fixture/rebuild.md", ownerRoot: "/fixture", deliveryHint: "send_text" as const, required: false, appliesOn: ["restore" as const] }];
    expect((await f.orchestrator.startNode(f.input({ rebuildArtifacts }))).ok).toBe(true);
    expect(f.continuity()).toBe("rebuilt");
  });

  it("a resume that falls back to a fresh start reads 'fresh'", async () => {
    const f = forkedThenEnded();
    let calls = 0;
    const fallsBack = adapter((opts) => (calls++ === 0 && opts.resumeToken ? { ok: false, error: "stale", recovery: "retry_fresh" } : { ok: true }));
    expect((await f.orchestrator.startNode(f.input({ adapter: fallsBack, resumeToken: OWN }))).ok).toBe(true);
    expect(f.continuity()).toBe("fresh");
  });

  it("a launch that fails leaves no stamp: the column is cleared, and the inventory label comes from the restore", async () => {
    const f = forkedThenEnded();
    const fails = adapter(() => ({ ok: false, error: "fixture: launch failed" }));
    expect((await f.orchestrator.startNode(f.input({ adapter: fails, resumeToken: OWN }))).ok).toBe(false);
    expect(f.continuity()).toBeNull();
    expect(inventoryOver(db).ofRig(f.rig.id).find((n) => n.nodeId === f.node.id)?.continuityOutcome).not.toBe("forked");
  });

  it("a fork launch on a seat that already reads 'forked' keeps it", async () => {
    const f = forkedThenEnded();
    const forks = adapter(() => ({ ok: true, resumeToken: "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e003", resumeType: "claude_id" }));
    expect((await f.orchestrator.startNode(f.input({ adapter: forks, forkSource: { kind: "native_id", value: OWN } }))).ok).toBe(true);
    expect(f.continuity()).toBe("forked");
  });

  it("a startup that launches nothing (adoption) leaves the column alone", async () => {
    const f = forkedThenEnded();
    expect((await f.orchestrator.startNode(f.input({ skipHarnessLaunch: true }))).ok).toBe(true);
    expect(f.continuity()).toBe("forked");
  });
});

/** A seat's FIRST fork (a session_source fork or an agent image, through RigSpecInstantiator): the fork's node has never read
 *  'forked'. Its parent's row holds PARENT, on another node (a new member forked from a running one) or on the fork's own node. */
function firstFork(parentOn: "another node" | "the fork's node") {
  const f = forkedThenEnded();
  db.prepare("UPDATE nodes SET continuity_outcome = NULL WHERE id = ?").run(f.node.id);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const target = parentOn === "the fork's node" ? f.node : rigRepo.addNode(f.rig.id, mintLogicalId("forked-member"), { runtime: "claude-code" });
  const row = parentOn === "the fork's node" ? f.nextId : f.registry.registerSession(target.id, mintSessionName("forked-member@mo3k")).id;
  forceSessionStatus(f.registry, row, "running");
  const continuity = () => (db.prepare("SELECT continuity_outcome FROM nodes WHERE id = ?").get(target.id) as { continuity_outcome: string | null }).continuity_outcome;
  expect(continuity(), "premise: the fork's node has never read 'forked'").toBeNull();
  const input = (overrides: Partial<StartupInput>) => f.input({ nodeId: target.id, sessionId: row, forkSource: { kind: "native_id", value: PARENT }, ...overrides,
    binding: { id: "b2", nodeId: target.id, tmuxSession: mintSessionName("forked-member@mo3k"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "." } });
  const token = () => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(row) as { resume_token: string | null }).resume_token;
  return { ...f, target, row, continuity, input, token };
}

describe("workspaces-mo3k (verify-qa2 F1): a fork launch records 'forked' before the harness starts", () => {
  for (const parentOn of ["another node", "the fork's node"] as const) {
    it(`a first fork whose parent's id is held on ${parentOn}: its hook before the launch returns does not take that id`, async () => {
      const f = firstFork(parentOn);
      let during: string | null | undefined;
      let hookWritten: boolean | undefined;
      const forks = adapter(() => {
        during = f.continuity();
        hookWritten = recordHookResumeIdentity(f.registry.sessionRecords, { sessionId: f.row, nodeId: f.target.id, runtime: "claude-code", type: "claude_id", token: PARENT,
          generation: f.registry.currentOccupantTenure(f.target.id)?.generationUuid ?? null });
        return { ok: true };
      });
      expect(await f.orchestrator.startNode(f.input({ adapter: forks }))).toMatchObject({ ok: true, continuityOutcome: "forked" });
      expect(f.token(), "the fork's row never holds its parent's id").toBeNull();
      expect(hookWritten).toBe(false);
      expect(during).toBe("forked");
      expect(f.continuity()).toBe("forked");
    });
  }

  it("a fork launch that fails keeps 'forked': the forked process may still run and post its hook", async () => {
    const f = firstFork("another node");
    const fails = adapter(() => ({ ok: false, error: "fixture: launch failed" }));
    expect((await f.orchestrator.startNode(f.input({ adapter: fails }))).ok).toBe(false);
    expect(f.continuity()).toBe("forked");
  });

  it("a fork whose marker cannot be written is not launched", async () => {
    const f = firstFork("another node");
    let launches = 0;
    const forks = adapter(() => { launches++; return { ok: true }; });
    const unwritable = vi.spyOn(RigRepository.prototype, "recordNodeContinuityOutcome").mockImplementation(() => { throw new Error("fixture: nodes unwritable"); });
    let result: Awaited<ReturnType<StartupOrchestrator["startNode"]>>;
    try {
      result = await f.orchestrator.startNode(f.input({ adapter: forks }));
    } finally {
      unwritable.mockRestore();
    }
    expect(result.ok).toBe(false);
    expect(launches, "the harness never starts").toBe(0);
  });
});
