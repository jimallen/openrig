import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// hc cutover B1: `rig reconcile-session` is the operator repair for drift. On an hc host the pane the host reports is the terminal's
// ADDRESS: it belongs in `terminal_address`, the row stays attachment_type 'hc', and `tmux_pane` is never written. These drive the real
// SessionReconciler and SessionRegistry over a fully migrated database; only the seat host is a stand-in.

import { hostOfAdapter } from "./helpers/host-environment.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSessionReconciler } from "../src/adapters/sqlite-session-reconciler-composition.js";
import { registeredPaneOf } from "../src/domain/binding-pane.js";
import { TmuxAdapter, type SessionProbe, type TmuxPane } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { seatId, type SeatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
/** A seat host that answers as hc does: one pane per terminal, whose id is the terminal's address. */
class HcHostStandIn extends TmuxAdapter {
  private readonly panes: () => string[] | Error;
  override readonly hostKind = "hc" as const;
  constructor(panes: () => string[] | Error) {
    super(() => Promise.reject(new Error("hc stand-in: no exec")), undefined, () => Promise.reject(new Error("hc stand-in: no exec")));
    this.panes = panes;
  }
  override hasSession(): Promise<boolean> { return Promise.resolve(true); }
  override probeSession(): Promise<SessionProbe> { return Promise.resolve({ state: "present" }); }
  override listPanes(): Promise<TmuxPane[]> {
    const got = this.panes();
    if (got instanceof Error) return Promise.reject(got);
    return Promise.resolve(got.map((id, index) => ({ id, index, cwd: "/", width: 80, height: 24, active: index === 0 })));
  }
  override getPaneCommand(): Promise<string | null> { return Promise.resolve("zsh"); }
}

describe("SessionReconciler on an hc host writes the terminal address (B1)", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let composedRigRepo: ComposedRigRepository;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    registry = new SessionRegistry(new SqliteSessionRecords(db));
  });
  afterEach(() => { db.close(); });

  const reconciler = (host: TmuxAdapter) => composeSessionReconciler(composedRigRepo, { sessionNames: new SqliteSessionNameLookup(db), seatWriter: new SqliteSeatWriter(db, registry), storage: new SqliteSessionReconcilerStorage(db), sessionRecords: registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: host, host: hostOfAdapter(host) });
  const row = (nodeId: string) => db.prepare("SELECT attachment_type, tmux_pane, terminal_address FROM bindings WHERE node_id = ?")
    .get(nodeId) as { attachment_type: string; tmux_pane: string | null; terminal_address: string | null };

  function seat(): { rigId: string; nodeId: string } {
    const rig = rigRepo.createRig("hc-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", cwd: "/tmp" });
    return { rigId: rig.id, nodeId: node.id };
  }
  const SESSION = "dev-impl@hc-rig";

  it("a respawned terminal (t3 to t9) moves the registered pane to t9 and leaves tmux_pane NULL", async () => {
    const { rigId, nodeId } = seat();
    seedSeatBinding(registry, mintNodeId(nodeId), { attachmentType: "hc", tmuxSession: SESSION, terminalAddress: "t3" });
    const out = await reconciler(new HcHostStandIn(() => ["t9"])).reconcileSession({ sessionName: SESSION, rigId: mintRigId(rigId), logicalId: mintLogicalId("dev.impl") });
    expect(out.ok).toBe(true);
    expect(row(nodeId)).toEqual({ attachment_type: "hc", tmux_pane: null, terminal_address: "t9" });
    expect(registeredPaneOf(registry.getBindingForNode(mintNodeId(nodeId)))).toBe("t9");
  });

  it("a migrated row (hc, no address yet) gains its address", async () => {
    const { rigId, nodeId } = seat();
    seedSeatBinding(registry, mintNodeId(nodeId), { attachmentType: "hc", tmuxSession: SESSION });
    expect(row(nodeId).terminal_address).toBeNull();
    await reconciler(new HcHostStandIn(() => ["t9"])).reconcileSession({ sessionName: SESSION, rigId: mintRigId(rigId), logicalId: mintLogicalId("dev.impl") });
    expect(row(nodeId)).toEqual({ attachment_type: "hc", tmux_pane: null, terminal_address: "t9" });
  });

  it("a node with no binding row yet whose first observation fails is still filed as hc", async () => {
    const { rigId, nodeId } = seat();
    registry.registerSession(mintNodeId(nodeId), mintSessionName(SESSION)); // the daemon's history maps the name to the node; no binding row exists
    expect(registry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
    const out = await reconciler(new HcHostStandIn(() => new Error("core unreachable"))).reconcileSession({ sessionName: SESSION, rigId: mintRigId(rigId), logicalId: mintLogicalId("dev.impl") });
    expect(out.ok).toBe(true);
    expect(row(nodeId)).toEqual({ attachment_type: "hc", tmux_pane: null, terminal_address: null });
  });

  it("workspaces-pocg.10.5.2: a pane that cannot be resolved is recorded as the seat's identity observation, through the SeatWriter, in the reconcile transaction", async () => {
    const { rigId, nodeId } = seat();
    registry.registerSession(mintNodeId(nodeId), mintSessionName(SESSION));
    const out = await reconciler(new HcHostStandIn(() => new Error("core unreachable"))).reconcileSession({ sessionName: SESSION, rigId: mintRigId(rigId), logicalId: mintLogicalId("dev.impl") });
    expect(out.ok).toBe(true);
    expect(db.prepare("SELECT verdict, reason, session_name FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId)).toEqual({ verdict: "tmux_unavailable", reason: "tmux_unavailable", session_name: SESSION });
  });

  it("workspaces-pocg.10.5.2: a pane that resolves records no identity observation", async () => {
    const { rigId, nodeId } = seat();
    seedSeatBinding(registry, mintNodeId(nodeId), { attachmentType: "hc", tmuxSession: SESSION, terminalAddress: "t3" });
    const out = await reconciler(new HcHostStandIn(() => ["t9"])).reconcileSession({ sessionName: SESSION, rigId: mintRigId(rigId), logicalId: mintLogicalId("dev.impl") });
    expect(out.ok).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId)).toEqual({ n: 0 });
  });

  it("workspaces-pocg.10.5.2: a SeatWriter on another connection is refused at construction", () => {
    const other = createDb();
    try {
      expect(() => composeSessionReconciler(composedRigRepo, { sessionNames: new SqliteSessionNameLookup(db), seatWriter: new SqliteSeatWriter(other, new SessionRegistry(new SqliteSessionRecords(other))), storage: new SqliteSessionReconcilerStorage(db), sessionRecords: registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(db)), host: hostOfAdapter(new HcHostStandIn(() => [])) })).toThrow(/seatWriter must share the same db handle/);
    } finally { other.close(); }
  });

  /** A real SqliteSeatWriter that records each identity verdict handed to it, then behaves as the real one (or throws, when told to). */
  class RecordingWriter extends SqliteSeatWriter {
    readonly verdicts: { id: SeatId; identity: SeatIdentity }[] = [];
    failWith: Error | null = null;
    override recordIdentityVerdict(id: SeatId, identity: SeatIdentity): ReturnType<SqliteSeatWriter["recordIdentityVerdict"]> {
      this.verdicts.push({ id, identity });
      if (this.failWith) throw this.failWith;
      return super.recordIdentityVerdict(id, identity);
    }
  }
  const reconcilerWith = (writer: SqliteSeatWriter, host: TmuxAdapter) => composeSessionReconciler(composedRigRepo, { sessionNames: new SqliteSessionNameLookup(db), seatWriter: writer, storage: new SqliteSessionReconcilerStorage(db), sessionRecords: registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: host, host: hostOfAdapter(host) });
  const SEAT_KEY = () => ({ sessionName: SESSION, logicalId: mintLogicalId("dev.impl") });

  it("workspaces-pocg.10.5.2 (N1): the unresolved-pane observation reaches the SeatWriter port, once, under the seat's SeatId and with no node id", async () => {
    const { rigId, nodeId } = seat();
    registry.registerSession(mintNodeId(nodeId), mintSessionName(SESSION));
    const writer = new RecordingWriter(db, registry);
    await reconcilerWith(writer, new HcHostStandIn(() => new Error("core unreachable"))).reconcileSession({ ...SEAT_KEY(), rigId: mintRigId(rigId) });
    expect(writer.verdicts).toHaveLength(1);
    expect(must(writer.verdicts[0]).id).toEqual(seatId(mintRigId(rigId), mintLogicalId("dev.impl")));
    expect(must(writer.verdicts[0]).identity).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable", sessionName: SESSION });
    expect(JSON.stringify(must(writer.verdicts[0]).identity)).not.toContain(nodeId);
  });

  it("workspaces-pocg.10.5.2 (N1 control): a resolved pane hands the writer nothing", async () => {
    const { rigId, nodeId } = seat();
    seedSeatBinding(registry, mintNodeId(nodeId), { attachmentType: "hc", tmuxSession: SESSION, terminalAddress: "t3" });
    const writer = new RecordingWriter(db, registry);
    await reconcilerWith(writer, new HcHostStandIn(() => ["t9"])).reconcileSession({ ...SEAT_KEY(), rigId: mintRigId(rigId) });
    expect(writer.verdicts).toHaveLength(0);
  });

  it("workspaces-pocg.10.5.2 (N2): a writer that throws mid-reconcile leaves nothing behind (binding, sessions, event, identity row)", async () => {
    const { rigId, nodeId } = seat();
    registry.registerSession(mintNodeId(nodeId), mintSessionName(SESSION));
    const snapshot = () => ({
      binding: db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeId) ?? null,
      sessions: db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY id").all(nodeId),
      reconciled: db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.reconciled'").get(),
      verdicts: db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get(),
    });
    const before = snapshot();
    const writer = new RecordingWriter(db, registry);
    writer.failWith = new Error("writer failed mid-reconcile");
    await reconcilerWith(writer, new HcHostStandIn(() => new Error("core unreachable"))).reconcileSession({ ...SEAT_KEY(), rigId: mintRigId(rigId) }).catch(() => undefined);
    expect(writer.verdicts).toHaveLength(1);
    expect(snapshot()).toEqual(before);
  });

  it("control: on a tmux host the pane id still goes in tmux_pane", async () => {
    const { rigId, nodeId } = seat();
    seedSeatBinding(registry, mintNodeId(nodeId), { tmuxSession: SESSION, tmuxPane: "%1" });
    // A tmux-kind stand-in: same answers as the hc one, default hostKind.
    class TmuxStandIn extends TmuxAdapter {
      constructor() { super(() => Promise.reject(new Error("hc stand-in: no exec")), undefined, () => Promise.reject(new Error("hc stand-in: no exec"))); }
      override hasSession(): Promise<boolean> { return Promise.resolve(true); }
      override probeSession(): Promise<SessionProbe> { return Promise.resolve({ state: "present" }); }
      override listPanes(): Promise<TmuxPane[]> { return Promise.resolve([{ id: "%7", index: 0, cwd: "/", width: 80, height: 24, active: true }]); }
      override getPaneCommand(): Promise<string | null> { return Promise.resolve("zsh"); }
    }
    await reconciler(new TmuxStandIn()).reconcileSession({ sessionName: SESSION, rigId: mintRigId(rigId), logicalId: mintLogicalId("dev.impl") });
    expect(row(nodeId)).toEqual({ attachment_type: "tmux", tmux_pane: "%7", terminal_address: null });
  });
});
