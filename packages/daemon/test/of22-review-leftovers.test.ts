import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
// OF-22 — leftovers from the OF-19 review (archived-rig lookup, live-first).
//
//  - H6: hasTerminalTransport's legacy path for a name that is not `<seat>@<rig>` and that no session row answers.
//  - S1/S2: the two startup.ts wires of the live-first helpers, reached through the seams production startup already
//    has (the model-divergence monitor is a dynamically imported module; the classifier lease manager is on deps).
//  - lease: a relaunch of the classifier seat, measured against the real NodeLauncher.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { terminalTransportFor } from "../src/domain/gateway/destination-resolver.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { ClassifierLeaseManager } from "../src/domain/classifier-lease-manager.js";
import { isSessionNameRunning } from "./helpers/legacy-latest-session-name-match.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createDaemon } from "../src/startup.js";
import { migrate } from "../src/db/migrate.js";
import { classifierLeasesSchema } from "../src/db/migrations/029_classifier_leases.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { leasesOn } from "./helpers/classification-stores.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ModelDivergenceMonitor } from "../src/domain/model-divergence/model-divergence-monitor.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// The monitor's dependency bag is what startup.ts hands the constructor; capture it, run the real class.
type CapturedMonitorDeps = ConstructorParameters<typeof ModelDivergenceMonitor>[0];
const captured = vi.hoisted(() => ({ deps: null as null | CapturedMonitorDeps }));
vi.mock("../src/domain/model-divergence/model-divergence-monitor.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/domain/model-divergence/model-divergence-monitor.js")>();
  class CapturingMonitor extends actual.ModelDivergenceMonitor {
    constructor(deps: ConstructorParameters<typeof actual.ModelDivergenceMonitor>[0]) {
      super(deps);
      captured.deps = deps;
    }
  }
  return { ...actual, ModelDivergenceMonitor: CapturingMonitor };
});

function terminalTransport(db: Database.Database, dest: string): boolean {
  // workspaces-egy6.14: the queue's check is terminalTransportFor over the seat context's port; the SQLite seat reader carries out the read.
  return terminalTransportFor(dest, new SqliteSeatReader(db));
}

describe("hasTerminalTransport: the legacy path for names that are not <seat>@<rig> (OF-22 H6)", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
    // Topology exists, so the empty-database fail-open is not what answers.
    const rig = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("alpha");
    const node = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
    new SessionRegistry(new SqliteSessionRecords(db)).registerSession(node.id, mintSessionName("dev-impl@alpha"));
  });
  afterEach(() => db.close());

  it("a non-canonical name that no session row answers stays on the legacy path (pane-bound is assumed)", () => {
    expect(terminalTransport(db, "legacy-name-nobody-has")).toBe(true);
  });

  it("a non-canonical name answered by a session row with no tmux binding also stays on the legacy path (unlike a canonical external seat)", () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("legacy-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), { role: "worker", runtime: "codex" });
    registry.registerSession(node.id, mintSessionName("r01-dev1-impl"));
    seedSeatBinding(registry, node.id, { attachmentType: "external_cli", externalSessionName: mintSessionName("ext") });
    expect(terminalTransport(db, "r01-dev1-impl")).toBe(true);
  });

  it("a canonical name that nothing answers is not pane-bound (so the row above is the legacy path, not a blanket true)", () => {
    expect(terminalTransport(db, "nobody@nowhere")).toBe(false);
  });
});

describe("startup wiring of the live-first helpers (OF-22 S1/S2)", () => {
  let scratch: string;
  let db: Database.Database;
  let openDb: Database.Database | undefined;
  let deps: Awaited<ReturnType<typeof createDaemon>>["deps"];
  let stopMonitor: (() => void) | undefined;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "of22-wiring-"));
    for (const k of ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"]) saved[k] = process.env[k];
    process.env["OPENRIG_HOME"] = path.join(scratch, "home");
    process.env["OPENRIG_DB"] = path.join(scratch, "wiring.sqlite");
    delete process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_PORT"];
    process.env["OPENRIG_NO_KERNEL"] = "1";
    const result = await createDaemon({
      tmuxExec: () => Promise.resolve(""),
      dbPath: process.env["OPENRIG_DB"],
    });
    openDb = result.db;
    db = openDb;
    deps = result.deps;
    stopMonitor = () => deps.modelDivergenceMonitor?.stop();
  }, 60000);

  afterAll(() => {
    stopMonitor?.();
    openDb?.close();
    restoreDaemonFixtureEnvironment(new Map(Object.entries(saved)));
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /** A recreated rig: the archived predecessor kept a running row, the live seat has stopped. */
  function seatRows(name: string, rigName: string, logicalId: string, live: "running" | "exited") {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const archivedRig = rigRepo.createRig(rigName);
    const archivedNode = rigRepo.addNode(archivedRig.id, mintLogicalId(logicalId), { role: "worker", runtime: "codex" });
    forceSessionStatus(registry, registry.registerSession(archivedNode.id, mintSessionName(name)).id, "running");
    expect(rigRepo.archiveRig(archivedRig.id)).toBe(true);
    const liveRig = rigRepo.createRig(rigName);
    const liveNode = rigRepo.addNode(liveRig.id, mintLogicalId(logicalId), { role: "worker", runtime: "codex" });
    forceSessionStatus(registry, registry.registerSession(liveNode.id, mintSessionName(name)).id, live);
  }

  it("the model-divergence monitor's oversight probe names the seat only while the live-first row is running", () => {
    expect(captured.deps, "startup must construct the model-divergence monitor").not.toBeNull();
    expect(must(captured.deps).resolveOversightSeat()).toBeNull(); // no such seat yet
    seatRows("watch-lead@oversight", "oversight", "watch.lead", "running");
    expect(must(captured.deps).resolveOversightSeat()).toBe("watch-lead@oversight");
    // The live seat stops; the archived predecessor's row is still 'running' and must not vouch for it.
    db.prepare(
      "UPDATE sessions SET status = 'exited' WHERE session_name = 'watch-lead@oversight' AND node_id IN (SELECT n.id FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE r.archived_at IS NULL)",
    ).run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_name = 'watch-lead@oversight' AND status = 'running'").get()).toEqual({ n: 1 });
    expect(must(captured.deps).resolveOversightSeat()).toBeNull();
  });

  it("U12c-6b-1: the effective-model read for a Claude seat joins the binding the session records hold (a recorded binding reaches the identity check, none stops at the binding)", async () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("bindread");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.reader"), { role: "worker", runtime: "claude-code" });
    const name = mintSessionName("dev-reader@bindread");
    const session = registry.registerSession(node.id, name);
    forceSessionStatus(registry, session.id, "running");
    const seat = { nodeId: node.id, rigId: rig.id, rigName: "bindread", runtime: "claude-code", pinnedModel: "claude-fable-5", sessionName: name, generation: "gen-1" };
    const noBinding = await must(captured.deps).readEffectiveModel(seat);
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%9", attachmentType: "tmux" });
    const bound = await must(captured.deps).readEffectiveModel(seat);
    const reasonOf = (read: { ok: true; model: string } | { ok: false; reason: string }): string => (read.ok ? "" : read.reason);
    expect(reasonOf(noBinding)).toContain("no canonical tmux pane binding");
    expect(reasonOf(bound)).toContain("no verified pane identity");
  });

  it("the classifier lease's liveness check is the live-first helper, not the permissive default", () => {
    seatRows("classifier@lease", "lease", "classifier", "exited");
    const manager = must(deps.classifierLeaseManager);
    manager.acquire("classifier@lease");
    // Alive-by-default (no check attached) would answer null; a stale running archived row must not vouch either.
    const expired = manager.evaluateDeadness();
    expect(expired?.state).toBe("expired");
  });
});

describe("classifier lease across a relaunch of the classifier seat (OF-22 lease)", () => {
  let NAME = "";
  let db: Database.Database;
  let registry: SessionRegistry;
  let manager: ClassifierLeaseManager;
  let launcher: NodeLauncher;
  let rigId: string;
  let homes: string;
  let probes: { at: string; running: boolean; anyRowRunning: boolean }[];
  let duringGap: () => void;

  const anyRowRunning = (): boolean =>
    db.prepare("SELECT 1 FROM sessions WHERE session_name = ? AND status = 'running' LIMIT 1").get(NAME) !== undefined;
  const probe = (at: string): void => { probes.push({ at, running: isSessionNameRunning(db, NAME), anyRowRunning: anyRowRunning() }); };

  beforeAll(() => {
    homes = fs.mkdtempSync(path.join(os.tmpdir(), "of22-homes-"));
    fs.mkdirSync(path.join(homes, "codex"), { recursive: true });
    fs.writeFileSync(path.join(homes, "codex", "auth.json"), "{}", { mode: 0o600 }); // o9o.151: as Codex writes its login
    process.env["OPENRIG_HOME"] = path.join(homes, "openrig");
  });
  afterAll(() => {
    delete process.env["OPENRIG_HOME"];
    fs.rmSync(homes, { recursive: true, force: true });
  });

  beforeEach(async () => {
    db = createFullTestDb();
    migrate(db, [classifierLeasesSchema]); // not part of the shared fixture
    probes = [];
    duringGap = () => { return; };
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    manager = new ClassifierLeaseManager(leasesOn(db, eventBus), eventBus, { clock: c5ClockFromDate(() => new Date()) });
    manager.attachIsAlive((session) => isSessionNameRunning(db, session)); // the wire startup.ts makes (pinned above)
    const rig = rigRepo.createRig("alpha");
    rigId = rig.id;
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const tmux = stubOf<TmuxAdapter>({
      createSession: (): Promise<TmuxResult> => { duringGap(); return Promise.resolve({ ok: true }); },
      killSession: () => Promise.resolve({ ok: true as const }),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
      hasSession: () => Promise.resolve(false), sendText: () => Promise.resolve({ ok: true as const }), sendKeys: () => Promise.resolve({ ok: true as const }),
    });
    launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, registry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), sessionEnv: { CODEX_HOME: path.join(homes, "codex") }, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: registry, sessionRecords: registry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    // The classifier seat is up and holds the lease.
    const first = await launcher.launchNode(mintRigId(rigId), mintLogicalId("dev.impl"));
    if (!first.ok) throw new Error("first launch failed");
    NAME = first.sessionName; // whatever name the launcher derives; the relaunch reuses it
    manager.acquire(NAME);
    probe("running, before the stop");
    const row = db.prepare("SELECT id FROM sessions WHERE session_name = ?").get(NAME) as { id: string };
    forceSessionStatus(registry, row.id, "exited"); // the stop that precedes a relaunch ...
    db.prepare("DELETE FROM bindings WHERE node_id = (SELECT node_id FROM sessions WHERE id = ?)").run(row.id); // ... releases the binding
  });
  afterEach(() => db.close());

  async function relaunch(): Promise<void> {
    const result = await launcher.launchNode(mintRigId(rigId), mintLogicalId("dev.impl"));
    if (!result.ok) throw new Error(`relaunch failed: ${JSON.stringify(result)}`);
  }

  const expiredCount = (): number => (db.prepare("SELECT COUNT(*) AS n FROM classifier_leases WHERE state = 'expired'").get() as { n: number }).n;

  it("a deadness tick after the relaunch returns expires nothing: no committed state has the newest live row not yet running", async () => {
    duringGap = () => { probe("inside the relaunch, before its transaction"); };
    await relaunch();
    probe("after the relaunch");

    expect(manager.evaluateDeadness()).toBeNull();
    expect(expiredCount()).toBe(0);
    // The only dead moment is the gap between the stop and the launch's single transaction, as with any-row-running.
    expect(probes.map((p) => [p.at, p.running])).toEqual([
      ["running, before the stop", true],
      ["inside the relaunch, before its transaction", false],
      ["after the relaunch", true],
    ]);
    // The live-first meaning and the old any-row-running meaning agree at every probe of a relaunch: the OF-19 change
    // adds no dead window to this sequence (they differ only when an older row of the name is still running).
    expect(probes.filter((p) => p.running !== p.anyRowRunning)).toHaveLength(0);
  });

  it("a deadness tick inside the stop-to-launch gap does expire the lease: one expiry, the same as before the change", async () => {
    let tickResult: ReturnType<ClassifierLeaseManager["evaluateDeadness"]> = null;
    duringGap = () => { tickResult = manager.evaluateDeadness(); };
    await relaunch();
    expect(tickResult).not.toBeNull();
    expect(expiredCount()).toBe(1);
    // The seat is back, and the next acquire is a fresh lease, not a block.
    expect(manager.evaluateDeadness()).toBeNull();
    expect(manager.acquire(NAME).state).toBe("active");
  });
});
