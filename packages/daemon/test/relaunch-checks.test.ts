import { systemClock } from "../src/adapters/system-clock.js";
import { must } from "./helpers/must.js";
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
import { testLifecycleDeps, type TestLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// workspaces-o9o.8: `rig seat launch --fresh --stop` checks, before it stops anything, what operators checked by hand (openrig-23, Jim's go
// 2026-11-16): (a) a lease a seat's own work holds (a UI test host, say), (b) processes the seat's agent is still running, other than MCP
// servers, language servers and caffeinate, and (c) the seat's handover file, whose time is when the old occupant last wrote down what it
// knew. A stop under (a) or (b) leaves the lease held for every other seat, or orphans writing into the worktree. A held check refuses the
// launch unless the operator names it with --despite; a check it cannot read only warns, so a broken seat can still be recovered.
//
// The real SeatLifecycleService.launchFresh runs here, as in relaunch-message-race.test.ts: tmux is a fake that stops and starts sessions in
// memory, the process table and the seat's leases and folder are fakes of their ports.
import { inventoryOver } from "./helpers/seat-inventory.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { MessageHandOff } from "../src/domain/seat-messaging/hand-off.js";
import type { MessageAcceptInput } from "../src/domain/seat-messaging/message-store.js";
import type { RelaunchCheckPort, SeatLeaseObservation } from "../src/domain/relaunch-checks.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const SEAT = "dev-impl@checks-rig";
const PANE_PID = 4242;
const STARTED = "Sat Jan  1 12:00:00 2000";

function row(pid: number, ppid: number, executableName: string, command: string): NativeProcessRow {
  return { pid, ppid, pgid: PANE_PID, tpgid: PANE_PID, executableName, command, startedAt: STARTED };
}

const AGENT = row(PANE_PID, 1, "claude", "claude --session-id fresh-native-uuid");

describe("o9o.8: rig seat launch --fresh --stop checks the seat's leases, its agent's children and its handover file", () => {
  let db: Database.Database;
  let alive: Set<string>;
  let tmux: TmuxAdapter;
  let killSessionMock: Mock<TmuxAdapter["killSession"]>;
  let createSessionMock: Mock<TmuxAdapter["createSession"]>;
  let getPanePidMock: Mock<TmuxAdapter["getPanePid"]>;
  let service: SeatLifecycleService;
  let seatDir: string;
  let processes: NativeProcessRow[];
  let leases: SeatLeaseObservation[] | Error;
  let accepted: MessageAcceptInput[];
  let folderError: Error | null;
  let nodeId: string;
  let rigId: string;
  let deps: TestLifecycleDeps;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    seatDir = fs.mkdtempSync(nodePath.join(fs.realpathSync(os.tmpdir()), "o9o8-seat-"));
    alive = new Set();
    processes = [AGENT];
    leases = [];
    accepted = [];
    folderError = null;
    createSessionMock = vi.fn<TmuxAdapter["createSession"]>((name: string) => { alive.add(name); return Promise.resolve({ ok: true as const }); });
    killSessionMock = vi.fn<TmuxAdapter["killSession"]>((name: string): Promise<TmuxResult> => { alive.delete(name); return Promise.resolve({ ok: true }); });
    getPanePidMock = vi.fn<TmuxAdapter["getPanePid"]>((): Promise<number | null> => Promise.resolve(PANE_PID));
    tmux = Object.assign(mockTmuxAdapter(), {
      createSession: createSessionMock,
      killSession: killSessionMock,
      probeSession: vi.fn((name: string) => Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const })),
      hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
      startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true })),
      listSessions: vi.fn(() => Promise.resolve([...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn((name: string) => Promise.resolve(alive.has(name) ? [{ id: "%1", index: 0, cwd: seatDir, width: 80, height: 24, active: true }] : [])),
      getPanePid: getPanePidMock,
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const handOff: Pick<MessageHandOff, "takes" | "accept" | "handOverFromRetiringOccupant" | "holdContentLane" | "countHandOverSince"> = {
      takes: () => true,
      accept: (input) => { accepted.push(input); return { kind: "accepted", id: input.id }; },
      handOverFromRetiringOccupant: () => ({ carried: [], reissued: [], notHandedOver: [] }),
      countHandOverSince: () => 0,
      holdContentLane: () => () => undefined,
    };
    tmux.messageHandOff = handOff as MessageHandOff;
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness: () => Promise.resolve({ ok: true, resumeToken: "fresh-native-uuid", resumeType: "claude_session_id" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    const relaunchChecks: RelaunchCheckPort = {
      leases: () => (leases instanceof Error ? Promise.reject(leases) : Promise.resolve(leases)),
      folderFiles: (dir: string) => { if (folderError) throw folderError; return fs.readdirSync(dir).map((name) => ({ name, modifiedAt: fs.statSync(nodePath.join(dir, name)).mtime.toISOString() })); },
    };
    deps = {
      ...seatPersistence(db), ...testSeatStartupPorts(db),
      host: fixedHostEnvironment(),
      inventory: inventoryOver(db), rigRepo, seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux,
      listProcesses: () => Promise.resolve(processes),
      nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) }),
      runtimeAdapters: { "claude-code": adapter, pi: { ...adapter, runtime: "pi" } },
      relaunchChecks,
    };
    service = new SeatLifecycleService(testLifecycleDeps(deps));

    const rig = rigRepo.createRig("checks-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: seatDir, model: "claude-current" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
    alive.add(SEAT);
    // The retiring occupant's tenure began at 08:30Z on the 16th; a handover written before that is an earlier tenure's.
    const tenure = sessionRegistry.mintOccupantTenure(node.id, "fresh");
    db.prepare("UPDATE occupant_tenures SET boot_at = '2026-11-16 08:30:00' WHERE id = ?").run(tenure.id);
    nodeId = node.id;
    rigId = rig.id;
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
  });
  afterEach(() => { db.close(); fs.rmSync(seatDir, { recursive: true, force: true }); });

  const relaunch = (extra: { despite?: ("lease" | "children")[]; handOverSince?: string } = {}) =>
    service.launchFresh({ seatRef: SEAT, fresh: true, stop: true, reason: "relaunch checks", ...extra });
  /** workspaces-ulss: a handover file sets the since-time only when written within a day of the launch, which runs on the real clock. */
  const hoursAgo = (hours: number): string => new Date(Math.floor(Date.now() / 1000) * 1000 - hours * 3_600_000).toISOString();
  const writeHandover = (name: string, iso: string): string => {
    const path = nodePath.join(seatDir, name);
    fs.writeFileSync(path, "what I knew\n");
    fs.utimesSync(path, new Date(iso), new Date(iso));
    return path;
  };

  // (a) leases
  it("lease: a live lease on the seat refuses the launch before the old occupant is stopped, naming holder and pid", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, reason: "UI tests on the shared host", liveness: "alive" }];
    const result = await relaunch();
    expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
    expect(result.ok ? "" : result.message).toContain("ui-test-host");
    expect(result.ok ? "" : result.message).toContain("9001");
    expect(killSessionMock).not.toHaveBeenCalled();
    expect(alive.has(SEAT)).toBe(true);
  });

  it("lease: a lease whose holder process is gone is stale; the launch goes ahead and names it", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "gone" }];
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.lease).toMatchObject({ verdict: "clear", stale: [{ holder: "ui-test-host", pid: 9001 }] });
  });

  it("lease: --despite lease goes ahead with the lease held, and the launch event records it", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    const result = await relaunch({ despite: ["lease"] });
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.lease).toMatchObject({ verdict: "held", overridden: true });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched'").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ despite: ["lease"] });
  });

  it("lease: --despite children does not cover a held lease", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    const result = await relaunch({ despite: ["children"] });
    expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
    expect(killSessionMock).not.toHaveBeenCalled();
  });

  it("lease: unreadable leases warn and do not refuse", async () => {
    leases = new Error("EACCES");
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.lease).toMatchObject({ verdict: "unknown" });
    expect(result.ok && result.warnings?.join("\n")).toContain("lease");
  });

  // (b) the agent's children
  it("children: a build the agent is running refuses the launch before the old occupant is stopped, naming its pid", async () => {
    processes = [AGENT, row(5001, PANE_PID, "zsh", "/bin/zsh -c npm test"), row(5002, 5001, "node", "node vitest run")];
    const result = await relaunch();
    expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
    expect(result.ok ? "" : result.message).toContain("5001");
    expect(killSessionMock).not.toHaveBeenCalled();
  });

  it("children: caffeinate, an MCP server and a language server are expected and do not refuse", async () => {
    processes = [AGENT,
      row(5001, PANE_PID, "caffeinate", "caffeinate -i"),
      row(5002, PANE_PID, "node", "node /opt/servers/context7-mcp/dist/index.js"),
      row(5003, PANE_PID, "node", "node /usr/lib/node_modules/typescript-language-server/lib/cli.mjs --stdio")];
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.children).toMatchObject({
      verdict: "clear", ignored: [{ pid: 5001, kind: "caffeinate" }, { pid: 5002, kind: "mcp_server" }, { pid: 5003, kind: "language_server" }],
    });
  });

  it("children: --despite children goes ahead", async () => {
    processes = [AGENT, row(5001, PANE_PID, "zsh", "/bin/zsh -c npm test")];
    const result = await relaunch({ despite: ["children"] });
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.children).toMatchObject({ verdict: "held", overridden: true });
  });

  it("children: a pane pid that cannot be read warns and does not refuse", async () => {
    getPanePidMock.mockResolvedValueOnce(null);  // the check's read only; the launch's own identity check reads it again
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.children).toMatchObject({ verdict: "unknown" });
  });

  it("children: a process outside the seat's pane is not the seat's", async () => {
    processes = [AGENT, row(6001, 1, "zsh", "/bin/zsh -c npm test")];
    const result = await relaunch();
    expect(result.ok).toBe(true);
  });

  // (c) the handover file's time
  it("handover: the newest HANDOVER*.md in the seat's folder sets the since-time when it is earlier than the launch, and is named", async () => {
    writeHandover("HANDOVER-older.md", hoursAgo(5));
    const newestAt = hoursAgo(3);
    const newest = writeHandover("HANDOVER-newer-notes.md", newestAt);
    writeHandover("NOTES.md", hoursAgo(2));
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.handOver).toMatchObject({ since: newestAt, sinceSource: "handover_file", handoverFile: newest });
  });

  it("handover: an operator's --hand-over-since earlier than the handover file wins", async () => {
    writeHandover("HANDOVER.md", "2026-11-16T09:00:00.000Z");
    const result = await relaunch({ handOverSince: "2026-11-16T08:00:00Z" });
    expect(result.ok && result.handOver).toMatchObject({ since: "2026-11-16T08:00:00.000Z", sinceSource: "hand_over_since" });
  });

  // workspaces-o9o.94 (release 5 on stu): an operator's --hand-over-since LATER than the seat's handover file lost to the file,
  // which re-delivered 144 two-day-old messages to a fresh seat. An explicit time wins in both directions; the file only sets
  // the default, and the result names it and its time so the CLI can say it was not used.
  it("handover: an operator's --hand-over-since LATER than the handover file wins, and the file and its time are named", async () => {
    const path = writeHandover("HANDOVER.md", "2026-11-16T09:00:00.000Z");
    const asked: string[] = [];
    const handOff = must(tmux.messageHandOff);
    handOff.handOverFromRetiringOccupant = ((_seat: string, since: string) => { asked.push(since); return { carried: [], reissued: [], notHandedOver: [] }; });
    const result = await relaunch({ handOverSince: "2026-11-16T09:30:00Z" });
    expect(result.ok).toBe(true);
    expect(result.ok && result.handOver).toMatchObject({
      since: "2026-11-16T09:30:00.000Z", sinceSource: "hand_over_since", handoverFile: path, handoverFileWrittenAt: "2026-11-16T09:00:00.000Z",
    });
    expect(asked).toEqual(["2026-11-16T09:30:00.000Z"]);
  });

  // (d) the fresh occupant is handed its predecessor's handover path
  it("handover: the fresh occupant is told where its predecessor's handover is, bound to its own generation", async () => {
    const path = writeHandover("HANDOVER.md", "2026-11-16T09:00:00.000Z");
    const result = await relaunch();
    expect(result.ok).toBe(true);
    const pointer = accepted.filter((message) => message.body.includes(path));
    expect(pointer).toHaveLength(1);
    expect(pointer[0]).toMatchObject({ seat: SEAT, occupantGeneration: result.ok ? result.generation : "none" });
  });

  it("handover: no handover file, no pointer message", async () => {
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(accepted.filter((message) => message.body.includes("handover"))).toEqual([]);
  });

  // verify-qa FAIL attempt 1 (o9o.8), one row per finding.
  it("finding 1: a build whose arguments mention mcp is the agent's work, not an MCP server", async () => {
    processes = [AGENT, row(5001, PANE_PID, "node", "node ./scripts/build --suite mcp-smoke")];
    const result = await relaunch();
    expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
    expect(result.ok ? "" : result.message).toContain("5001");
  });

  it("finding 2: on a Pi seat, OpenRig's runner and the pi it spawns are the agent, not its work", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(nodeId);
    db.prepare("UPDATE node_startup_context SET runtime = 'pi' WHERE node_id = ?").run(nodeId);
    processes = [row(PANE_PID, 1, "node", "node /usr/lib/node_modules/@openrig/cli/daemon/dist/adapters/pi-runner.js --session-name dev-impl@checks-rig"),
      row(5001, PANE_PID, "pi", "pi")];
    const plan = await service.planFresh({ seatRef: SEAT, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, relaunchChecks: { children: { verdict: "clear" } } });
  });

  it("finding 3: a lease whose holder cannot be told apart from a reused pid warns and does not refuse", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "unknown" }];
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.lease).toMatchObject({ verdict: "unknown" });
    expect(result.ok && result.warnings?.join("\n")).toContain("ui-test-host (pid 9001)");
  });

  it("finding 4: a handover written before the retiring occupant's tenure began is an earlier tenure's: not used, named in a warning", async () => {
    const old = writeHandover("HANDOVER.md", "2026-11-16T08:00:00.000Z");
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.handOver).toMatchObject({ sinceSource: "launch_began" });
    expect(result.ok && result.handOver?.handoverFile).toBeUndefined();
    expect(accepted.filter((message) => message.body.includes(old))).toEqual([]);
    expect(result.ok && result.warnings?.join("\n")).toContain(`${old} was not used`);
  });

  it("finding 4: with no recorded tenure the handover cannot be shown to be the retiring occupant's: not used, named in a warning", async () => {
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    const file = writeHandover("HANDOVER.md", "2026-11-16T09:00:00.000Z");
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.handOver).toMatchObject({ sinceSource: "launch_began" });
    expect(result.ok && result.warnings?.join("\n")).toContain(`${file} was not used`);
  });

  it("finding 5: a seat folder that cannot be read warns, and the launch goes on without a handover", async () => {
    folderError = Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" });
    const result = await relaunch();
    expect(result.ok).toBe(true);
    expect(result.ok && result.handOver).toMatchObject({ sinceSource: "launch_began" });
    expect(result.ok && result.warnings?.join("\n")).toContain("could not be looked for");
  });

  it("finding 6: the process table is read only through the service's process-lister port", async () => {
    const withoutLister = { ...deps };
    Reflect.deleteProperty(withoutLister, "listProcesses");
    const unwired = new SeatLifecycleService(testLifecycleDeps(withoutLister));
    const plan = await unwired.planFresh({ seatRef: SEAT, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, relaunchChecks: { children: { verdict: "unknown", cause: "this daemon has no process lister wired" } } });
  });

  // workspaces-o9o.71: the TUI's explicit fresh action launches a seat whose pane it observed stopped (launchFresh stop:false). Nothing is
  // stopped there, but a lease the seat's work still holds is still held: the lease check runs on every fresh launch. The children check
  // needs a live agent, so with no pane it does not apply (and says so, without a warning).
  const freshOfStoppedPane = (extra: { despite?: ("lease" | "children")[] } = {}) =>
    service.launchFresh({ seatRef: SEAT, fresh: true, stop: false, reason: "TUI explicit fresh consent", ...extra });

  it("o9o.71: a fresh launch of a seat whose pane is gone refuses under a live lease, before anything is cleaned or started", async () => {
    alive.delete(SEAT);
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    const result = await freshOfStoppedPane();
    expect(result).toMatchObject({ ok: false, code: "relaunch_check_held" });
    expect(result.ok ? "" : result.message).toContain("ui-test-host (pid 9001)");
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it("o9o.71: with no live lease the stopped-pane fresh launch goes ahead; the children check does not apply and warns nothing", async () => {
    alive.delete(SEAT);
    const result = await freshOfStoppedPane();
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks).toMatchObject({ lease: { verdict: "clear" }, children: { verdict: "not_applicable" } });
    expect(result.ok && (result.warnings ?? []).join("\n")).not.toContain("Relaunch check children");
  });

  it("o9o.71: --despite lease launches the stopped-pane seat anyway", async () => {
    alive.delete(SEAT);
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    const result = await freshOfStoppedPane({ despite: ["lease"] });
    expect(result.ok).toBe(true);
    expect(result.ok && result.relaunchChecks?.lease).toMatchObject({ verdict: "held", overridden: true });
  });

  it("o9o.71: --plan of a seat whose pane is gone shows a live lease as a blocker", async () => {
    alive.delete(SEAT);
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    const plan = await service.planFresh({ seatRef: SEAT, fresh: true });
    expect(plan).toMatchObject({ ok: true, launchable: false, relaunchChecks: { lease: { verdict: "held" }, children: { verdict: "not_applicable" } } });
    expect(plan.ok && plan.blockers.map((b) => b.code)).toContain("relaunch_check_held");
  });

  // workspaces-o9o.64: the seat's spec overrides the defaults, read at launch through the trusted read of the rig's recorded spec source.
  /** The rig records a spec source declaring this seat with `relaunch` under the member; the service is the daemon's (trust anchored).
   *  Its launches replay the stored startup files (`--startup-from stored`): where startup files come from is not what these rows test. */
  function withSeatSpec(relaunch: string): { service: SeatLifecycleService; specPath: string; cleanup: () => void } {
    const trust = mcpTrustFixture("o9o64");
    fs.mkdirSync(nodePath.join(trust.dir, "spec"));
    fs.chmodSync(nodePath.join(trust.dir, "spec"), 0o755);
    const specPath = nodePath.join(trust.dir, "spec", "rig.yaml");
    fs.writeFileSync(specPath, `version: "0.2"\nname: checks-rig\npods:\n  - id: dev\n    label: Dev\n    members:\n      - id: impl\n        runtime: claude-code\n`
      + `        agent_ref: local:agents/impl\n        profile: default\n        cwd: .\n${relaunch}`);
    deps.rigRepo.setRigSpecSource(mintRigId(rigId), specPath);
    const seatService = new SeatLifecycleService(testLifecycleDeps({ ...testSeatStartupPorts(db), ...deps, mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: trust.io, specRoots: () => [nodePath.join(trust.dir, "spec")] } }));
    return { service: seatService, specPath, cleanup: () => { fs.rmSync(trust.dir, { recursive: true, force: true }); } };
  }

  it("o9o.64 SV1: the seat's ignore_children clears a process the defaults would hold", async () => {
    const seat = withSeatSpec("        relaunch_checks:\n          ignore_children: [sccache]\n");
    try {
      processes = [AGENT, row(5001, PANE_PID, "sccache", "sccache --start-server")];
      const plan = await seat.service.planFresh({ seatRef: SEAT, fresh: true, stop: true, startupFrom: "stored" });
      expect(plan).toMatchObject({ ok: true, relaunchChecks: { settings: "spec", children: { verdict: "clear", ignored: [{ pid: 5001, kind: "seat_spec" }] } } });
    } finally { seat.cleanup(); }
  });

  // workspaces-egy6.1.1 slice 2d: a recorded source is also trusted in the shared-docs rigs folder the host names (exactly <root>/<name>/rig.yaml), so the folder the
  // service is handed decides it. The spec here sits only there: no spec root names it.
  function seatSpecInRigsFolder(trustedRigsRoot: (dir: string) => string): { service: SeatLifecycleService; cleanup: () => void } {
    const trust = mcpTrustFixture("egy611d");
    const rigsRoot = nodePath.join(trust.dir, "rigs");
    fs.mkdirSync(nodePath.join(rigsRoot, "checks-rig"), { recursive: true });
    fs.chmodSync(rigsRoot, 0o755);
    fs.chmodSync(nodePath.join(rigsRoot, "checks-rig"), 0o755);
    const specPath = nodePath.join(rigsRoot, "checks-rig", "rig.yaml");
    fs.writeFileSync(specPath, `version: "0.2"\nname: checks-rig\npods:\n  - id: dev\n    label: Dev\n    members:\n      - id: impl\n        runtime: claude-code\n`
      + `        agent_ref: local:agents/impl\n        profile: default\n        cwd: .\n        relaunch_checks:\n          ignore_children: [sccache]\n`);
    deps.rigRepo.setRigSpecSource(mintRigId(rigId), specPath);
    const seatService = new SeatLifecycleService(testLifecycleDeps({ ...testSeatStartupPorts(db), ...deps, mcpTrust: { exactDepthRoot: () => trustedRigsRoot(trust.dir), io: trust.io, specRoots: () => [] } }));
    return { service: seatService, cleanup: () => { fs.rmSync(trust.dir, { recursive: true, force: true }); } };
  }

  it("egy6.1.1 2d: a recorded source in the rigs folder the host names is trusted, and the seat's own settings apply", async () => {
    const seat = seatSpecInRigsFolder((dir) => nodePath.join(dir, "rigs"));
    try {
      processes = [AGENT, row(5001, PANE_PID, "sccache", "sccache --start-server")];
      const plan = await seat.service.planFresh({ seatRef: SEAT, fresh: true, stop: true, startupFrom: "stored" });
      expect(plan).toMatchObject({ ok: true, relaunchChecks: { settings: "spec", children: { verdict: "clear" } } });
    } finally { seat.cleanup(); }
  });

  it("egy6.1.1 2d: the same source is not trusted when the host names another rigs folder (control for the row above)", async () => {
    const seat = seatSpecInRigsFolder((dir) => nodePath.join(dir, "elsewhere"));
    try {
      processes = [AGENT, row(5001, PANE_PID, "sccache", "sccache --start-server")];
      const plan = await seat.service.planFresh({ seatRef: SEAT, fresh: true, stop: true, startupFrom: "stored" });
      expect(plan).toMatchObject({ ok: true });
      expect(plan.ok && plan.relaunchChecks?.settings).not.toBe("spec");
    } finally { seat.cleanup(); }
  });

  // workspaces-o9o.93: a handover's successor replaces the live occupant, so it asks the same judgement through judgeReplacement.
  it("o9o.93: judgeReplacement judges the live occupant's children with the seat's own settings", async () => {
    const seat = withSeatSpec("        relaunch_checks:\n          ignore_children: [sccache]\n");
    try {
      processes = [AGENT, row(5001, PANE_PID, "sccache", "sccache --start-server")];
      expect(await seat.service.judgeReplacement({ seatRef: SEAT, despite: [] })).toMatchObject({
        checks: { settings: "spec", children: { verdict: "clear", ignored: [{ pid: 5001, kind: "seat_spec" }] } },
      });
      processes = [AGENT, row(5002, PANE_PID, "node", "node build.js")];
      expect(await seat.service.judgeReplacement({ seatRef: SEAT, despite: [] })).toMatchObject({ checks: { children: { verdict: "held" } } });
    } finally { seat.cleanup(); }
  });

  it("o9o.93: judgeReplacement takes the operator's despite", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    expect(await service.judgeReplacement({ seatRef: SEAT, despite: [] })).toMatchObject({ checks: { lease: { verdict: "held", overridden: false } } });
    expect(await service.judgeReplacement({ seatRef: SEAT, despite: ["lease"] })).toMatchObject({ checks: { lease: { verdict: "held", overridden: true } } });
  });

  it("o9o.93: judgeReplacement of a seat it cannot find says so, and a daemon with no checks wired judges nothing", async () => {
    expect(await service.judgeReplacement({ seatRef: "nobody@nowhere", despite: [] })).toMatchObject({ checks: null, warnings: [expect.stringContaining("not run")] });
    const unwired = new SeatLifecycleService(testLifecycleDeps({ ...testSeatStartupPorts(db), ...deps, relaunchChecks: undefined }));
    expect(await unwired.judgeReplacement({ seatRef: SEAT, despite: [] })).toBeNull();
  });

  it("o9o.64 SV2: the seat's handover_file names its handover; HANDOVER.md is then not it", async () => {
    const seat = withSeatSpec("        relaunch_checks:\n          handover_file: \"NOTES-*.md\"\n");
    try {
      writeHandover("HANDOVER.md", hoursAgo(2));
      const notes = writeHandover("NOTES-tuesday.md", hoursAgo(3));
      const result = await seat.service.launchFresh({ seatRef: SEAT, fresh: true, stop: true, reason: "relaunch checks", startupFrom: "stored" });
      expect(result.ok && result.handOver).toMatchObject({ sinceSource: "handover_file", handoverFile: notes });
    } finally { seat.cleanup(); }
  });

  it("o9o.64 SV3: a recorded spec source that cannot be read gives the defaults, with a warning naming why", async () => {
    const seat = withSeatSpec("        relaunch_checks:\n          ignore_children: [sccache]\n");
    try {
      fs.rmSync(seat.specPath);
      processes = [AGENT, row(5001, PANE_PID, "sccache", "sccache --start-server")];
      const plan = await seat.service.planFresh({ seatRef: SEAT, fresh: true, stop: true, startupFrom: "stored" });
      expect(plan).toMatchObject({ ok: true, relaunchChecks: { settings: "defaults", children: { verdict: "held" } } });
      expect(plan.ok && plan.warnings.join("\n")).toContain("relaunch_checks");
    } finally { seat.cleanup(); }
  });

  it("o9o.64 SV4: with no spec source recorded the defaults apply, and nothing warns about it", async () => {
    const plan = await service.planFresh({ seatRef: SEAT, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, relaunchChecks: { settings: "defaults" } });
    expect(plan.ok && plan.warnings.join("\n")).not.toContain("relaunch_checks");
  });

  it("plan: --plan shows every check's verdict and a held check as a blocker", async () => {
    leases = [{ holder: "ui-test-host", pid: 9001, liveness: "alive" }];
    processes = [AGENT, row(5001, PANE_PID, "zsh", "/bin/zsh -c npm test")];
    const plan = await service.planFresh({ seatRef: SEAT, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, launchable: false, relaunchChecks: { lease: { verdict: "held" }, children: { verdict: "held" } } });
    expect(plan.ok && plan.blockers.map((b) => b.code)).toContain("relaunch_check_held");
  });
});
