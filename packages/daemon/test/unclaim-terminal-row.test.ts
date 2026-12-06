import { composeRigLifecycleService } from "../src/adapters/sqlite-rig-lifecycle-composition.js";
// workspaces-pocg.6 (build-arch D1, traced to a live caller): `rig unclaim <session>` finds an adopted row by id or name with no status
// filter (RigLifecycleService.unclaimSession), then wrote `detached` onto whatever row it found. So unclaiming a row that is already
// superseded or exited rewrote that history to detached. A terminal row is final: the status write is an explicit no-op and the rest of
// the unclaim (the seat's tmux options, the binding, the discovery claim, the event) proceeds as before.
//
// Deployed entrypoint: routes/sessions.ts POST /api/sessions/:sessionRef/unclaim -> RigLifecycleService.unclaimSession. Nothing here
// touches a real tmux: the harness tmux is an in-memory table of live session names. Rows are put in their state by SQL.
import { afterEach, describe, expect, it } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";

const ADOPTED = "dev-adopted@team";

describe("rig unclaim of an adopted row that is already terminal (pocg.6)", () => {
  let h: RestoreHarness;
  afterEach(() => h?.cleanup());

  function lifecycle(): RigLifecycleService {
    const eventBus = new EventBus(new SqliteRigEventLog(h.db));
    return composeRigLifecycleService({ sessionRecords: new SqliteSessionRecords(h.db), host: fixedHostEnvironment(),
      db: h.db, rigRepo: h.rigRepo, rigRecords: new SqliteRigRecords(h.db, h.composedRigRepo), rigDirectory: new SqliteRigDirectory(h.db), discoveryRepo: new SqliteDiscoveryRepository(h.db),
      eventBus, queueRepo: new QueueRepository(eventBus, sqliteQueuePorts(h.db)), tmuxAdapter: h.tmux,
    });
  }
  const row = (id: string) => h.db.prepare("SELECT status, intentionally_stopped AS intent FROM sessions WHERE id = ?").get(id) as { status: string; intent: number };

  /** A launched seat plus an OLDER adopted row under ADOPTED in `status` (with the stop intent given), and a claimed discovery record for it. */
  async function seatWithOlderAdoptedRow(status: string, intent = 0) {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    const older = h.sessionRegistry.registerSession(mintNodeId(seat.nodeId), mintSessionName(ADOPTED));
    h.db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00', origin = 'claimed', status = ?, intentionally_stopped = ? WHERE id = ?").run(status, intent, older.id);
    const repo = new SqliteDiscoveryRepository(h.db);
    const record = repo.upsertDiscoveredSession({ tmuxSession: mintSessionName(ADOPTED), tmuxPane: "%9", tmuxWindow: "0", runtimeHint: "claude-code", confidence: "high", cwd: "/project" });
    repo.markClaimed(record.id, seat.nodeId);
    return { seat, olderId: older.id, recordId: record.id };
  }

  it.each(["superseded", "exited"])("a %s adopted row keeps its status: unclaim still frees its discovery record and answers ok", async (status) => {
    const { olderId, recordId } = await seatWithOlderAdoptedRow(status);
    const out = await lifecycle().unclaimSession(olderId);
    expect(out).toMatchObject({ ok: true, sessionId: olderId });
    expect(row(olderId).status, "the history is not rewritten").toBe(status);
    const rec = h.db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(recordId);
    expect(rec, "the discovery claim is released as before").toEqual({ status: "active", claimed_node_id: null });
  });

  it("an exited row that was stopped on purpose keeps its stop intent through an unclaim", async () => {
    const { olderId } = await seatWithOlderAdoptedRow("exited", 1);
    expect(await lifecycle().unclaimSession(olderId)).toMatchObject({ ok: true });
    expect(row(olderId)).toEqual({ status: "exited", intent: 1 });
  });

  it("control: a live adopted row is still ended as detached", async () => {
    const { olderId } = await seatWithOlderAdoptedRow("running");
    expect(await lifecycle().unclaimSession(olderId)).toMatchObject({ ok: true });
    expect(row(olderId).status).toBe("detached");
  });

  it("control: an already detached row stays detached", async () => {
    const { olderId } = await seatWithOlderAdoptedRow("detached");
    expect(await lifecycle().unclaimSession(olderId)).toMatchObject({ ok: true });
    expect(row(olderId).status).toBe("detached");
  });
});
