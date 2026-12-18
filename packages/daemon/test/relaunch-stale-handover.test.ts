import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { FarSeatDirectory } from "../src/domain/seat-messaging/far-daemon.js";
import { instantOf } from "../src/domain/time-values.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// workspaces-ulss: a fresh launch re-delivered 75 messages, four days of them, because the seat's HANDOVER.md had been written early in
// an occupant's tenure (reported by exec-cos@eztrack, stu, 2026-11-21: "taken since 2026-11-17T21:45:38Z, when
// .workspaces/build-ux2/HANDOVER.md was last written"; the launch failed and 61 were still queued ahead of current work). A tenure lasts
// through compaction and a same-session relaunch, so a file from days ago still counts as the retiring occupant's own, and the default
// hand-over window (the earlier of the launch start and that file, o9o.8) reached back days. Decision (CoS 2026-11-22, A): a handover
// file written more than a day before the launch no longer widens the window by itself; the launch carries from when it began and names
// the file, how many messages it would have carried, and the command that carries them.
//
// The real SeatLifecycleService.launchFresh runs here with the real MessageStore, MessagePump and PumpHandOff, as
// relaunch-message-race.test.ts wires them; tmux and the gate are fakes, the seat's folder is a real temporary one.
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { carryOriginOf } from "../src/domain/seat-messaging/message-store.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { messageId, type GateLookup, type LastHop, type LastHopResult, type MessageId, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { HANDOVER_FILE_REACH_MS, handoverFileBeyondReach, type RelaunchCheckPort } from "../src/domain/relaunch-checks.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const SEAT = "build-ux2@ulss-rig";
const HOUR = 60 * 60_000;

/** A gate as every real one is: a record is of one (id, nonce), written by whichever occupant took the text. */
class RecordingGate implements SeatGate {
  private readonly store: MessageStore;
  readonly version = 3;
  private readonly records: Map<string, string> = new Map();
  constructor(store: MessageStore) {
    this.store = store;
  }
  take(id: string, atIso: string): void { this.records.set(`${id}:${this.store.nonceOf(messageId(id)) ?? "null"}`, atIso); }
  lookup(_seat: string, id: MessageId): Promise<GateLookup> {
    const at = this.records.get(`${id}:${this.store.nonceOf(id) ?? "null"}`);
    return Promise.resolve(at === undefined ? { kind: "not_seen" } : { kind: "seen", record: gateRecordAt(id, at, this.store.nonceOf(id)) });
  }
}
/** The last hop: every attempt lands. */
const landingHop: LastHop = { attempt: (): Promise<LastHopResult> => Promise.resolve({ kind: "sent" }) };

// verify-sec nit (2026-11-22): the boundary itself, on fixed times, since the launch rows run on the real clock and cannot sit on it.
describe("workspaces-ulss: the day boundary is strict: exactly a day before the launch still reaches", () => {
  it("written exactly 24 h before: within reach; one millisecond earlier: beyond it", () => {
    const launch = "2026-11-18T00:00:00.000Z";
    expect(HANDOVER_FILE_REACH_MS).toBe(24 * HOUR);
    expect(handoverFileBeyondReach("2026-11-17T00:00:00.000Z", launch)).toBe(false);
    expect(handoverFileBeyondReach("2026-11-16T23:59:59.999Z", launch)).toBe(true);
    expect(handoverFileBeyondReach("2026-11-17T00:00:00.001Z", launch)).toBe(false);
  });
});

describe("workspaces-ulss: a handover file written more than a day before a fresh launch does not widen what the launch re-delivers", () => {
  let db: Database.Database;
  let service: SeatLifecycleService;
  let store: MessageStore;
  let gate: RecordingGate;
  let pump: MessagePump;
  let seatDir: string;
  let launchOk: boolean;
  let now: number;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    seatDir = fs.mkdtempSync(nodePath.join(fs.realpathSync(os.tmpdir()), "ulss-seat-"));
    launchOk = false;
    now = Date.now();
    const alive: Set<string> = new Set();
    const ok = { ok: true as const };
    const tmux: TmuxAdapter = Object.assign(mockTmuxAdapter(), {
      createSession: vi.fn((name: string) => { alive.add(name); return Promise.resolve(ok); }),
      killSession: vi.fn((name: string): Promise<TmuxResult> => { alive.delete(name); return Promise.resolve(ok); }),
      probeSession: vi.fn((name: string) => Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const })),
      hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
      startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve(ok)),
      listSessions: vi.fn(() => Promise.resolve([...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn((name: string) => Promise.resolve(alive.has(name) ? [{ id: "%1", index: 0, cwd: seatDir, width: 80, height: 24, active: true }] : [])),
      getPanePid: vi.fn(() => Promise.resolve(4242)),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      sendText: vi.fn(() => Promise.resolve(ok)),
      sendKeys: vi.fn(() => Promise.resolve(ok)),
      setSessionOption: vi.fn(() => Promise.resolve(ok)),
    });
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness: () => Promise.resolve(launchOk
        ? { ok: true, resumeToken: "fresh-native-uuid", resumeType: "claude_session_id" }
        : { ok: false, error: "the harness did not start" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    const relaunchChecks: RelaunchCheckPort = {
      leases: () => Promise.resolve([]),
      folderFiles: (dir: string) => fs.readdirSync(dir).map((name) => ({ name, modifiedAt: fs.statSync(nodePath.join(dir, name)).mtime.toISOString() })),
    };
    service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux,
      listProcesses: () => Promise.resolve([{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "claude", command: "claude", startedAt: "Sat Jan  1 12:00:00 2000" }]),
      nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve() }),
      runtimeAdapters: { "claude-code": adapter },
      relaunchChecks,
    }));
    const rig = rigRepo.createRig("ulss-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("build.ux2"), { runtime: "claude-code", cwd: seatDir, model: "claude-current" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
    alive.add(SEAT);
    // The occupant has held the seat for five days: compactions and same-session relaunches keep one tenure.
    const boot = new Date(now - 5 * 24 * HOUR).toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ?").run(boot, node.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);

    store = new MessageStore(db);
    gate = new RecordingGate(store);
    const hop = landingHop;
    pump = new MessagePump({
      store, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "returned" as const, qitemId: mintQitemId("q") }) },
      clock: { now: () => instantOf(new Date(now)) }, log: () => undefined, ports: { gateFor: () => gate, hopFor: () => hop },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
    tmux.messageHandOff = new PumpHandOff(store, pump, { gateFor: () => gate, hopFor: () => hop });
  });
  afterEach(() => { pump.stop(); db.close(); fs.rmSync(seatDir, { recursive: true, force: true }); });

  it("the fixture gate can record and find a missing-nonce message", async () => {
    const id = messageId("missing-nonce");
    expect(store.nonceOf(id)).toBeNull();
    expect(await gate.lookup(SEAT, id)).toEqual({ kind: "not_seen" });
    gate.take(id, "2026-11-15T23:06:08.000Z");
    expect(await gate.lookup(SEAT, id)).toMatchObject({ kind: "seen", record: { id, nonce: null } });
  });

  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const writeHandover = (msAgo: number): { path: string; writtenAt: string } => {
    const path = nodePath.join(seatDir, "HANDOVER.md");
    fs.writeFileSync(path, "what I knew then\n");
    fs.utimesSync(path, new Date(now - msAgo), new Date(now - msAgo));
    return { path, writtenAt: fs.statSync(path).mtime.toISOString() };
  };
  /** The occupant took `count` messages, one every `everyMs`, starting `firstMsAgo` before now. */
  const taken = async (prefix: string, count: number, firstMsAgo: number, everyMs: number, messageClass?: "lifecycle") => {
    for (let i = 0; i < count; i += 1) {
      const id = `${prefix}-${String(i)}`;
      store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: i % 2 ? "exec-cos@ulss-rig" : "build-impl@ulss-rig", body: `body ${id}`, ...(messageClass ? { messageClass } : {}) }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      await pump.tick();
      gate.take(id, iso(firstMsAgo - i * everyMs));
      await pump.tick();
    }
  };
  const openCarries = () => (db.prepare("SELECT outbox_id AS id FROM outbox_entries WHERE destination_session = ? AND message_state NOT IN ('received', 'undeliverable')")
    .all(SEAT) as { id: string }[]).filter((row) => carryOriginOf(row.id) !== null).map((row) => carryOriginOf(row.id));
  const relaunch = (handOverSince?: string) => service.launchFresh({ seatRef: SEAT, fresh: true, stop: true, reason: "ulss", ...(handOverSince ? { handOverSince } : {}) });

  it("the reported case: a HANDOVER.md four days old and a launch that fails re-deliver nothing older than the launch, and name what they left", async () => {
    const file = writeHandover(4 * 24 * HOUR);
    await taken("before", 2, 4 * 24 * HOUR + HOUR, 60_000);                 // taken before the file was written: never in its window
    await taken("m", 75, 4 * 24 * HOUR - 15 * 60_000, 75 * 60_000);         // 75 over the four days since
    await taken("lc", 1, 2 * HOUR, 0, "lifecycle");                          // lifecycle text is never carried, so never counted

    const launched = await relaunch();

    expect(launched.ok).toBe(false);
    expect(openCarries()).toEqual([]);
    expect(launched.handOver).toMatchObject({ sinceSource: "launch_began", carried: [], handoverFile: file.path, handoverFileWrittenAt: file.writtenAt });
    expect(launched.handOver?.staleHandoverFile).toEqual({
      path: file.path, writtenAt: file.writtenAt, wouldCarry: 75,
      command: `rig seat launch 'build.ux2@ulss-rig' --fresh --stop --hand-over-since ${file.writtenAt} --reason "<why>"`,
    });
    // `since` is when this launch began, not the file's time.
    expect(Date.parse(must(launched.handOver).since)).toBeGreaterThanOrEqual(now);
  });

  it("the command it names carries them: run after a launch that succeeded, it re-delivers exactly what the file's window holds", async () => {
    const file = writeHandover(4 * 24 * HOUR);
    await taken("before", 2, 4 * 24 * HOUR + HOUR, 60_000);
    await taken("m", 75, 4 * 24 * HOUR - 15 * 60_000, 75 * 60_000);
    launchOk = true;

    const first = await relaunch();
    expect(first.ok && first.handOver).toMatchObject({ sinceSource: "launch_began", carried: [] });
    expect(first.ok && first.handOver?.staleHandoverFile?.wouldCarry).toBe(75);

    const second = await relaunch(file.writtenAt);
    expect(second.ok && second.handOver).toMatchObject({ sinceSource: "hand_over_since", since: file.writtenAt });
    expect(second.ok && second.handOver?.carried.map((c) => c.original).sort()).toEqual(Array.from({ length: 75 }, (_, i) => `m-${String(i)}`).sort());
    expect(second.ok && second.handOver?.staleHandoverFile).toBeUndefined();
  });

  it("a handover file written less than a day before the launch still widens the window, as o9o.8 decided", async () => {
    const file = writeHandover(23 * HOUR);
    await taken("before", 1, 23 * HOUR + HOUR, 0);
    await taken("m", 3, 22 * HOUR, HOUR);

    const launched = await relaunch();

    expect(launched.handOver).toMatchObject({ sinceSource: "handover_file", since: file.writtenAt });
    expect(launched.handOver?.staleHandoverFile).toBeUndefined();
    expect(launched.handOver?.carried.map((c) => c.original).sort()).toEqual(["m-0", "m-1", "m-2"]);
    expect(openCarries().sort()).toEqual(["m-0", "m-1", "m-2"]);
  });

  it("the other side of the day: written 25 hours before, it is named and not used", async () => {
    const file = writeHandover(25 * HOUR);
    await taken("m", 3, 24 * HOUR + 30 * 60_000, HOUR);

    const launched = await relaunch();

    expect(launched.handOver).toMatchObject({ sinceSource: "launch_began", carried: [] });
    expect(launched.handOver?.staleHandoverFile).toMatchObject({ path: file.path, writtenAt: file.writtenAt, wouldCarry: 3 });
  });

  it("an operator's --hand-over-since four days back is used as given: the operator chose it", async () => {
    const file = writeHandover(4 * 24 * HOUR);
    await taken("m", 5, 4 * 24 * HOUR - HOUR, 10 * HOUR);

    const launched = await relaunch(file.writtenAt);

    expect(launched.handOver).toMatchObject({ sinceSource: "hand_over_since", since: file.writtenAt });
    expect(launched.handOver?.carried).toHaveLength(5);
    expect(launched.handOver?.staleHandoverFile).toBeUndefined();
  });

  it("no handover file: nothing named, nothing carried from before the launch", async () => {
    await taken("m", 5, 4 * 24 * HOUR - HOUR, 10 * HOUR);

    const launched = await relaunch();

    expect(launched.handOver).toMatchObject({ sinceSource: "launch_began", carried: [] });
    expect(launched.handOver?.staleHandoverFile).toBeUndefined();
    expect(launched.handOver?.handoverFile).toBeUndefined();
  });

  // workspaces-39r49 (L499, 865n): seat-lifecycle-service handover pointer declares messageClass "content".
  it("handover pointer written on fresh relaunch records messageClass content", async () => {
    launchOk = true;
    writeHandover(HOUR);
    const launched = await relaunch();
    expect(launched.ok).toBe(true);
    const rows = db.prepare("SELECT class FROM outbox_entries WHERE outbox_id LIKE 'handover-pointer-%'").all() as { class: string | null }[];
    expect(rows).toEqual([{ class: "content" }]);
  });
});
