import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
// workspaces-pocg.4 (build-arch D3): the queue's terminal state set is owned ONCE, by queue-repository
// (TERMINAL_QUEUE_STATES / isTerminalState). The two mission-control sites that need "is this terminal" (the write
// contract's already-terminal guard, the read layer's recent-ships filter) used to re-type {done, handed-off}, so a
// terminal state added to the owner would have been mutable and missing from recent-ships. These rows give the owner a
// third member that neither site spells out ("canceled", standing in for a future state) and require both to follow it.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { TERMINAL_QUEUE_STATES } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlReadLayer } from "../src/domain/mission-control/mission-control-read-layer.js";
import {
  MissionControlWriteContract,
  MissionControlWriteContractError,
} from "../src/domain/mission-control/mission-control-write-contract.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

// The owner gains a terminal member. Everything else in the module is the real one.
vi.mock("../src/domain/queue-repository.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/queue-repository.js")>();
  return {
    ...actual,
    TERMINAL_QUEUE_STATES: [...actual.TERMINAL_QUEUE_STATES, "canceled"],
    isTerminalState: (state: string) => actual.isTerminalState(state) || state === "canceled",
  };
});

describe("mission control follows the queue's terminal-state set (workspaces-pocg.4, D3)", () => {
  let db: Database.Database;
  let queueRepo: ComposedQueueRepository;
  let writeContract: MissionControlWriteContract;
  let readLayer: MissionControlReadLayer;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema,
      missionControlActionsSchema, rigArchiveSchema, queueItemSummarySchema, queueItemEvidenceRefSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo: queueRepo });
    readLayer = new MissionControlReadLayer({ clock: clockReading(() => new Date()),
      queueRepo,
      viewProjector: composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock }),
      streamStore: new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus),
      fleetCliCapability: composeMissionControlFleetCliCapability({ clock: clockReading(() => new Date()), queueItems: new SqliteQueueItems(db), db, eventBus: bus, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)) }),
      defaultOperatorSession: "human-operator@kernel",
    });
  });

  afterEach(() => db.close());

  async function seedIn(state: string): Promise<string> {
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "dst@rig",
      body: `work in ${state}`,
      tier: "human-gate",
      summary: "terminal-set fixture",
      evidenceRef: "proof/test-evidence.md",
    });
    if (state !== "pending") db.prepare(`UPDATE queue_items SET state = ? WHERE qitem_id = ?`).run(state, created.qitemId);
    return created.qitemId;
  }

  async function approveCode(qitemId: string): Promise<string | null> {
    try {
      await writeContract.act({ verb: "approve", qitemId: mintQitemId(qitemId), actorSession: "human@r" });
      return null;
    } catch (err) {
      return err instanceof MissionControlWriteContractError ? err.code : `other: ${(err as Error).message}`;
    }
  }

  it("the fixture's terminal set is the owner's two members plus the one this file adds", () => {
    expect([...TERMINAL_QUEUE_STATES]).toEqual(["done", "handed-off", "canceled"]);
  });

  it("the write guard refuses a mutation on every state of the owner's terminal set", async () => {
    for (const state of TERMINAL_QUEUE_STATES) {
      const qitemId = await seedIn(state);
      expect(await approveCode(qitemId), `state ${state}`).toBe("qitem_already_terminal");
    }
  });

  it("control: a pending item is mutable, and a state outside the terminal set is not refused as terminal", async () => {
    expect(await approveCode(await seedIn("pending"))).toBeNull();
    expect(await approveCode(await seedIn("failed"))).not.toBe("qitem_already_terminal");
  });

  it("recent-ships lists an item in every state of the owner's terminal set", async () => {
    const terminal: Set<string> = new Set();
    for (const state of TERMINAL_QUEUE_STATES) terminal.add(await seedIn(state));
    const result = await readLayer.readView("recent-ships");
    const listed = new Set(result.rows.map((r) => r.qitemId));
    for (const id of terminal) expect(listed.has(id), `qitem ${id}`).toBe(true);
    expect(result.rows).toHaveLength(terminal.size);
  });

  it("control: pending and in-progress items are not recent ships", async () => {
    const pending = await seedIn("pending");
    const active = await seedIn("in-progress");
    const result = await readLayer.readView("recent-ships");
    const listed = new Set(result.rows.map((r) => r.qitemId));
    expect(listed.has(pending)).toBe(false);
    expect(listed.has(active)).toBe(false);
  });
});
