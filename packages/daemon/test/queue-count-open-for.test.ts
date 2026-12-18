import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-ja6y: QueueRepository.countOpenFor, "does this seat own open work", the one definition the idle-seat alert reads. A seat is not idle while a
// queue row addressed to it is pending (not yet claimed), in progress (claimed) or blocked (parked, still owned). A settled row is not work.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ACTIVE_QUEUE_STATES, QUEUE_STATES } from "../src/domain/queue-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

describe("QueueRepository.countOpenFor", () => {
  let db: Database.Database;
  let queue: ComposedQueueRepository;

  beforeEach(() => {
    db = createFullTestDb();
    queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => { db.close(); });

  const file = async (destinationSession: string) => (await queue.create({ sourceSession: "exec-cos@openrig", destinationSession, body: "a unit", tags: ["unit"] })).qitemId;
  const setState = (qitemId: string, state: string) => db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(state, qitemId);

  it("is zero for a seat nothing is addressed to", () => {
    expect(queue.countOpenFor("build-impl4@openrig")).toBe(0);
  });

  it.each(ACTIVE_QUEUE_STATES.map((state) => [state]))("a %s row is open work", async (state) => {
    const id = await file("build-impl4@openrig");
    setState(id, state);
    expect(queue.countOpenFor("build-impl4@openrig")).toBe(1);
  });

  it("a settled row is not work, whichever way it settled", async () => {
    for (const state of QUEUE_STATES.filter((s) => !(ACTIVE_QUEUE_STATES as readonly string[]).includes(s))) {
      const id = await file("build-impl4@openrig");
      setState(id, state);
    }
    expect(queue.countOpenFor("build-impl4@openrig")).toBe(0);
  });

  it("counts the seat's own rows only, by its exact session name", async () => {
    await file("build-impl5@openrig");
    await file("build-impl4@openrig-other");
    await file("x-build-impl4@openrig");
    expect(queue.countOpenFor("build-impl4@openrig")).toBe(0);
    await file("build-impl4@openrig");
    await file("build-impl4@openrig");
    expect(queue.countOpenFor("build-impl4@openrig")).toBe(2);
  });

  it("a row the seat sent is not work addressed to it", async () => {
    await queue.create({ sourceSession: "build-impl4@openrig", destinationSession: "exec-cos@openrig", body: "done", tags: ["report"] });
    expect(queue.countOpenFor("build-impl4@openrig")).toBe(0);
  });
});
