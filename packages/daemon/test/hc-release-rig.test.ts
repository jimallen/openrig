import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// hc cutover W32: `rig release` is not a leftover of the removed adoption commands. Its input is a seat whose latest session row is
// origin 'claimed', and `rig reconcile-session` (which still ships and works on hc, see hc-reconcile-binding.test.ts) is what makes one.
// These drive the real SessionReconciler, SessionRegistry and RigLifecycleService over a fully migrated database; only the seat host is a
// stand-in that answers as hc does (one pane per terminal, the terminal's address as its id) and records what the daemon asks of it.
//
// Deployed entrypoint: routes/rigs.ts POST /api/rigs/:id/release (`rig release`) -> RigLifecycleService.releaseRig -> unclaimSession,
// which clears the seat's `@rigged_*` identity through the host's setSessionOption (labels on an hc terminal, hc-identity.ts).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionReconciler } from "../src/domain/session-reconciler.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { TmuxAdapter, type SessionProbe, type TmuxPane, type TmuxResult } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { hostOfAdapter } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
function refuse(): never { throw new Error("hc stand-in: no exec"); }

/** A seat host that answers as hc does, and records the options it is asked to set and the sessions it is asked to kill. */
class HcHostStandIn extends TmuxAdapter {
  private readonly setResult: TmuxResult;
  override readonly hostKind = "hc" as const;
  readonly options: { session: string; key: string; value: string }[] = [];
  readonly kills: string[] = [];
  constructor(setResult: TmuxResult = { ok: true }) {
    super(() => Promise.resolve(refuse()), undefined, () => Promise.resolve(refuse()));
    this.setResult = setResult;
  }
  override hasSession(): Promise<boolean> { return Promise.resolve(true); }
  override probeSession(): Promise<SessionProbe> { return Promise.resolve({ state: "present" }); }
  override listPanes(): Promise<TmuxPane[]> { return Promise.resolve([{ id: "t9", index: 0, cwd: "/", width: 80, height: 24, active: true }]); }
  override getPaneCommand(): Promise<string | null> { return Promise.resolve("zsh"); }
  override setSessionOption(session: string, key: string, value: string): Promise<TmuxResult> {
    this.options.push({ session, key, value });
    return Promise.resolve(this.setResult);
  }
  override killSession(session: string): Promise<TmuxResult> { this.kills.push(session); return Promise.resolve({ ok: true }); }
}

describe("rig release of a seat that reconcile-session claimed on an hc host (W32)", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let eventBus: EventBus;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });
  afterEach(() => { db.close(); });

  const SESSION = "dev-impl@hc-rig";
  const RIGGED = ["@rigged_node_id", "@rigged_session_name", "@rigged_rig_id", "@rigged_rig_name", "@rigged_logical_id"];

  const lifecycle = (host: TmuxAdapter) => composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db),
    db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), discoveryRepo: new SqliteDiscoveryRepository(db), eventBus,
    queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock }), tmuxAdapter: host, host: hostOfAdapter(host),
  });

  /** A seat re-bound by the real reconciler: its latest row is a claimed session and its binding names the hc terminal. */
  async function claimedSeat(host: TmuxAdapter): Promise<{ rigId: string; nodeId: string }> {
    const rig = rigRepo.createRig("hc-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", cwd: "/tmp" });
    seedSeatBinding(registry, node.id, { attachmentType: "hc", tmuxSession: SESSION, terminalAddress: "t3" });
    const reconciler = new SessionReconciler({ sessionNames: new SqliteSessionNameLookup(db), seatWriter: new SqliteSeatWriter(db, registry), storage: new SqliteSessionReconcilerStorage(db), rigRepo, sessionRecords: registry.sessionRecords, eventBus, tmuxAdapter: host, host: hostOfAdapter(host), clock: systemClock });
    const out = await reconciler.reconcileSession({ sessionName: SESSION, rigId: rig.id, logicalId: mintLogicalId("dev.impl") });
    expect(out.ok).toBe(true);
    return { rigId: rig.id, nodeId: node.id };
  }
  const latestSession = (nodeId: string) => db.prepare("SELECT origin, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(nodeId) as { origin: string; status: string };

  it("reconcile-session is what makes the claimed row release acts on", async () => {
    const host = new HcHostStandIn();
    const { nodeId } = await claimedSeat(host);
    expect(latestSession(nodeId)).toEqual({ origin: "claimed", status: "running" });
  });

  it("detaches the claimed row, clears the five @rigged_* labels on the seat's terminal, drops the binding and kills nothing", async () => {
    const host = new HcHostStandIn();
    const { rigId, nodeId } = await claimedSeat(host);
    host.options.length = 0; // what the reconciler set on the way in is not what release is asked about

    const out = await lifecycle(host).releaseRig(mintRigId(rigId));

    expect(out).toMatchObject({ ok: true, status: "ok", deleted: false });
    expect(out.ok && out.released.map((r) => r.sessionName)).toEqual([SESSION]);
    expect(latestSession(nodeId)).toEqual({ origin: "claimed", status: "detached" });
    expect(registry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
    expect(host.options).toEqual(RIGGED.map((key) => ({ session: SESSION, key, value: "" })));
    expect(host.kills).toEqual([]);
  });

  it("a refused label clear does not stop the release: the clear is best effort and the row is still detached", async () => {
    const host = new HcHostStandIn({ ok: false, code: "transport_unavailable", message: "hc core unavailable" });
    const { rigId, nodeId } = await claimedSeat(host);

    const out = await lifecycle(host).releaseRig(mintRigId(rigId));

    expect(out).toMatchObject({ ok: true, status: "ok" });
    expect(latestSession(nodeId).status).toBe("detached");
    expect(host.kills).toEqual([]);
  });

  it("refuses a rig whose seat was launched by OpenRig, and detaches nothing", async () => {
    const host = new HcHostStandIn();
    const rig = rigRepo.createRig("launched-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", cwd: "/tmp" });
    registry.registerSession(node.id, mintSessionName("dev-impl@launched-rig"));

    const out = await lifecycle(host).releaseRig(rig.id);

    expect(out).toMatchObject({ ok: false, code: "contains_launched_nodes", launchedLogicalIds: ["dev.impl"] });
    expect(host.options).toEqual([]);
    expect(latestSession(node.id).origin).toBe("launched");
  });
});
