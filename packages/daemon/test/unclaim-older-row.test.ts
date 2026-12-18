import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
// OF-144: `rig unclaim <session>` on an adopted row that is NOT its seat's latest one. Before the fix it cleared the seat's
// binding, cleared the seat marks of the session that binding named, and released every discovery record the
// node had claimed: all of which belong to the seat's CURRENT occupant, not to the older row named. The advice to run it
// (rig down's warning, rig seat stop/clean/restart refusals, restore-check) points at exactly such rows.
//
// Deployed entrypoint: routes/sessions.ts POST /api/sessions/:sessionRef/unclaim -> RigLifecycleService.unclaimSession.
// Nothing here touches a real tmux: the harness tmux is an in-memory table of live session names.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const ADOPTED = "dev-adopted@team";

describe("rig unclaim of an adopted row that is not its seat's latest (OF-144)", () => {
  let h: RestoreHarness;
  let activeH: RestoreHarness | undefined;
  afterEach(() => { activeH?.cleanup(); activeH = undefined; });

  function lifecycle(): RigLifecycleService {
    const eventBus = new EventBus(new SqliteRigEventLog(h.db));
    return composeRigLifecycleService(h.composedRigRepo, { sessionRecords: new SqliteSessionRecords(h.db), host: fixedHostEnvironment(),
      db: h.db, rigRecords: new SqliteRigRecords(h.db, h.composedRigRepo), rigDirectory: new SqliteRigDirectory(h.db), discoveryRepo: new SqliteDiscoveryRepository(h.db),
      eventBus, queueRepo: composeQueueRepository(h.db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock }), tmuxAdapter: h.tmux,
    });
  }
  /** A discovery record for one tmux session, claimed by the node (as `rig claim` leaves it). */
  function claimedRecord(tmuxSession: string, nodeId: string): string {
    const repo = new SqliteDiscoveryRepository(h.db);
    const record = repo.upsertDiscoveredSession({ tmuxSession: mintSessionName(tmuxSession), tmuxPane: "%9", tmuxWindow: "0", runtimeHint: "claude-code", confidence: "high", cwd: "/project" });
    repo.markClaimed(record.id, mintNodeId(nodeId));
    return record.id;
  }
  function record(id: string): { status: string; claimed_node_id: string | null } {
    return h.db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(id) as { status: string; claimed_node_id: string | null };
  }
  /** A launched seat (its newest row live and bound) plus an OLDER live adopted row under ADOPTED. */
  async function seatWithOlderAdoptedRow() {
    activeH = createRestoreHarness(); h = activeH;
    const seat = await h.launchRig();
    const older = h.sessionRegistry.registerSession(mintNodeId(seat.nodeId), mintSessionName(ADOPTED));
    forceSessionStatus(h.sessionRegistry, older.id, "running");
    h.db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00', origin = 'claimed' WHERE id = ?").run(older.id);
    await h.tmux.createSession(ADOPTED);
    return { seat, olderId: older.id, adoptedRecord: claimedRecord(ADOPTED, seat.nodeId), seatRecord: claimedRecord(seat.sessionName, seat.nodeId) };
  }

  it("ends only that row and frees only that session's discovery record: the seat's live occupant keeps its binding, options and record", async () => {
    const { seat, olderId, adoptedRecord, seatRecord } = await seatWithOlderAdoptedRow();
    const bindingBefore = h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId));
    expect(bindingBefore?.tmuxSession).toBe(seat.sessionName);

    const out = await lifecycle().unclaimSession(olderId);

    expect(out).toMatchObject({ ok: true, sessionId: olderId, sessionName: ADOPTED });
    expect(h.db.prepare("SELECT status FROM sessions WHERE id = ?").get(olderId)).toEqual({ status: "detached" });
    expect(h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId))).toEqual(bindingBefore);
    expect(vi.spyOn(h.tmux, "clearSeatIdentity")).not.toHaveBeenCalled();
    expect(record(adoptedRecord)).toEqual({ status: "active", claimed_node_id: null }); // free to adopt again
    expect(record(seatRecord)).toEqual({ status: "claimed", claimed_node_id: seat.nodeId });
    expect(await h.tmux.hasSession(ADOPTED), "unclaim never ends the person's session").toBe(true);
    expect(await h.tmux.hasSession(seat.sessionName)).toBe(true);
  });

  it("unclaims an older live row through the production lifecycle guard", async () => {
    const { olderId, seat } = await seatWithOlderAdoptedRow();
    h.tmux.deliveryGuard = new SeatDeliveryGuard({
      recoverActivation: () => undefined,
      preference: (nodeId) => ({ nodeId, desired: false, effective: false, pending: false }),
      recordPreferenceChange: () => 1,
      activatePreferenceChange: () => undefined,
    }, (target) => resolveGuardTarget(h.db, target), new NodeDeliveryLeaseScope(), c1SystemClock);
    const binding = h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId));
    expect(await lifecycle().unclaimSession(olderId)).toMatchObject({ ok: true, sessionId: olderId });
    expect(h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId))).toEqual(binding);
  });

  // Review F1: the same tmux session adopted twice on one node. A discovery record is keyed by tmux name, so the older row's
  // record cannot be told apart from the live row's: it stays claimed, and unclaim says so.
  it("an older row whose tmux name a live row of the seat also carries leaves the shared discovery record claimed, and says so", async () => {
    activeH = createRestoreHarness(); h = activeH;
    const seat = await h.launchRig();
    const older = h.sessionRegistry.registerSession(mintNodeId(seat.nodeId), mintSessionName(ADOPTED));
    h.db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00', origin = 'claimed', status = 'detached' WHERE id = ?").run(older.id);
    const again = h.sessionRegistry.registerSession(mintNodeId(seat.nodeId), mintSessionName(ADOPTED)); // adopted again: now the seat's latest, live
    forceSessionStatus(h.sessionRegistry, again.id, "running");
    h.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(again.id);
    const shared = claimedRecord(ADOPTED, seat.nodeId);

    const out = await lifecycle().unclaimSession(older.id);

    expect(out).toMatchObject({ ok: true, sessionId: older.id });
    expect(out.ok && out.warnings).toEqual([`Session '${ADOPTED}' is also held by a live row of this seat, so its discovery record was left claimed for that row; release that row to free it.`]);
    expect(record(shared)).toEqual({ status: "claimed", claimed_node_id: seat.nodeId });
    expect(h.db.prepare("SELECT status FROM sessions WHERE id = ?").get(again.id)).toEqual({ status: "running" });
  });

  // Review F2: "latest" is created_at, then id (ULIDs are monotonic; created_at is per second, so ties are real).
  it("a created_at tie is broken by id: the later-registered row is the latest, so the earlier adopted row is released as an older one", async () => {
    activeH = createRestoreHarness(); h = activeH;
    const seat = await h.launchRig();
    const first = h.db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(seat.nodeId) as { id: string };
    h.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(first.id);
    const later = h.sessionRegistry.registerSession(mintNodeId(seat.nodeId), mintSessionName("dev-impl-later@team"));
    forceSessionStatus(h.sessionRegistry, later.id, "running");
    h.db.prepare("UPDATE sessions SET created_at = '2026-10-27 12:00:00' WHERE node_id = ?").run(seat.nodeId);
    expect(later.id > first.id, "the population: ULIDs order the two rows").toBe(true);
    const bindingBefore = h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId));
    expect(bindingBefore).not.toBeNull();

    expect(await lifecycle().unclaimSession(first.id)).toMatchObject({ ok: true, sessionId: first.id });

    expect(h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId))).toEqual(bindingBefore);
    expect(vi.spyOn(h.tmux, "clearSeatIdentity")).not.toHaveBeenCalled();
  });

  it("control: the seat's LATEST adopted row is released as before: binding cleared, its session's options blanked, the node's records freed", async () => {
    activeH = createRestoreHarness(); h = activeH;
    const seat = await h.launchRig();
    const latest = h.db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(seat.nodeId) as { id: string };
    h.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(latest.id);
    const seatRecord = claimedRecord(seat.sessionName, seat.nodeId);

    const out = await lifecycle().unclaimSession(latest.id);

    expect(out).toMatchObject({ ok: true, sessionId: latest.id });
    expect(h.db.prepare("SELECT status FROM sessions WHERE id = ?").get(latest.id)).toEqual({ status: "detached" });
    expect(h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId))).toBeNull();
    expect(vi.spyOn(h.tmux, "clearSeatIdentity").mock.calls).toEqual([[seat.sessionName]]);
    expect(record(seatRecord)).toEqual({ status: "active", claimed_node_id: null });
  });

  it("rig down's warning for the older adopted row names no command, and releasing it (rig release's engine) once the seat is relaunched leaves the new occupant bound", async () => {
    const { seat, olderId, adoptedRecord } = await seatWithOlderAdoptedRow();
    const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(h.db), storage: new SqliteRigTeardownStorage(h.db), files: nodeRigTeardownFiles, rigRepo: h.rigRepo, rigRecords: new SqliteRigRecords(h.db, h.composedRigRepo), tmuxAdapter: h.tmux, snapshotCapture: h.snapshotCapture, eventBus: new EventBus(new SqliteRigEventLog(h.db)) }).teardown(mintRigId(seat.rigId));
    expect(down.warnings?.join(" ")).toContain("its tmux session was left running");
    expect(down.warnings?.join(" ")).not.toContain("rig unclaim");
    expect(h.db.prepare("SELECT status FROM sessions WHERE id = ?").get(olderId)).toEqual({ status: "detached" });
    // The seat comes back (any relaunch leaves this state: a new newest row, live and bound). The harness cannot resume a
    // conversation, so the relaunch is written as its outcome rather than driven through restore.
    const relaunched = h.sessionRegistry.registerSession(mintNodeId(seat.nodeId), mintSessionName(seat.sessionName));
    forceSessionStatus(h.sessionRegistry, relaunched.id, "running");
    seedSeatBinding(h.sessionRegistry, mintNodeId(seat.nodeId), { tmuxSession: seat.sessionName, tmuxPane: "%2" });
    await h.tmux.createSession(seat.sessionName);
    const relaunchedBinding = h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId));
    expect(relaunchedBinding?.tmuxSession).toBe(seat.sessionName);
    vi.spyOn(h.tmux, "clearSeatIdentity").mockClear();

    expect(await lifecycle().unclaimSession(olderId)).toMatchObject({ ok: true, sessionId: olderId });

    expect(h.sessionRegistry.getBindingForNode(mintNodeId(seat.nodeId))).toEqual(relaunchedBinding);
    expect(vi.spyOn(h.tmux, "clearSeatIdentity")).not.toHaveBeenCalled();
    expect(record(adoptedRecord)).toEqual({ status: "active", claimed_node_id: null });
  });
});
