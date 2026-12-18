import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-gy8r: the open queue rows that represent a seat (sqliteOpenQueueRows, real SQL) and GET /api/seat/representation.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { queueSeatTasks, sqliteOpenQueueRows, type OpenQueueRows } from "../src/adapters/queue-seat-tasks.js";
import { logicalId } from "../src/domain/logical-id.js";
import { seatRepresentationReader, taskRef, type SeatRepresentationReader } from "../src/domain/seat-tasks/seat-tasks.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

describe("sqliteOpenQueueRows (workspaces-gy8r)", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let rows: OpenQueueRows;
  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    rows = sqliteOpenQueueRows(db);
  });
  afterEach(() => db.close());
  const row = (id: string, destination: string, state: string, at: string) =>
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body,priority)
      VALUES (?, ?, ?, 'sender@rig', ?, ?, '[]', 'body', 'routine')`).run(id, at, at, destination, state);

  it("lists the seat's pending, in-progress and blocked rows, oldest first, and nothing closed or addressed elsewhere", () => {
    row("q-done", "build-impl@openrig", "done", "2026-11-30T09:00:00.000Z");
    row("q-blocked", "build-impl@openrig", "blocked", "2026-11-30T10:03:00.000Z");
    row("q-pending", "build-impl@openrig", "pending", "2026-11-30T10:01:00.000Z");
    row("q-progress", "build-impl@openrig", "in-progress", "2026-11-30T10:02:00.000Z");
    row("q-other", "build-qa@openrig", "pending", "2026-11-30T10:00:00.000Z");
    expect(rows.openIdsFor("build-impl@openrig", 20)).toEqual(["q-pending", "q-progress", "q-blocked"]);
    expect(rows.openIdsFor("build-impl@openrig", 1)).toEqual(["q-pending"]);
    expect(rows.openIdsFor("build-ux@openrig", 20)).toEqual([]);
    expect(repo.countOpenFor("build-impl@openrig")).toBe(3);
  });

  it("represents a seat through the queue source, and leaves a seat with only closed rows unrepresented", async () => {
    row("q-pending", "build-impl@openrig", "pending", "2026-11-30T10:01:00.000Z");
    row("q-done", "build-qa@openrig", "done", "2026-11-30T09:00:00.000Z");
    const reader = seatRepresentationReader({
      seats: () => [
        { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig" },
        { rigName: "openrig", logicalId: logicalId("verify.qa"), sessionName: "build-qa@openrig" },
      ],
      sources: () => [queueSeatTasks(rows), { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) }], // an empty tracker: the queue alone never proves a seat unrepresented (workspaces-pr1x)
    });
    expect((await reader.read()).map((r) => r.representation)).toEqual([
      { state: "represented", tasks: [{ source: "queue", ref: "q-pending" }] },
      { state: "unrepresented" },
    ]);
  });
});

describe("GET /api/seat/representation (workspaces-gy8r)", () => {
  const app = (reader?: SeatRepresentationReader) => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    return createApp({ ...createTestApp(db).appDependencies, ...(reader ? { seatRepresentation: reader } : {}) });
  };

  it("lists each seat with its state, tasks or reasons, and passes ?rig through", async () => {
    const asked: (string | undefined)[] = [];
    const reader: SeatRepresentationReader = {
      read: (rig) => {
        asked.push(rig);
        return Promise.resolve([
          { seat: { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig" }, representation: { state: "represented", tasks: [{ source: "command", ref: must(taskRef("workspaces-gy8r")) }] } },
          { seat: { rigName: "openrig", logicalId: logicalId("verify.qa"), sessionName: "verify-qa@openrig" }, representation: { state: "unknown", reasons: ["command: timed out"] } },
        ]);
      },
    };
    const res = await app(reader).request("/api/seat/representation?rig=openrig");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ seats: [
      { rigName: "openrig", logicalId: "build.impl", sessionName: "build-impl@openrig", state: "represented", tasks: [{ source: "command", ref: "workspaces-gy8r" }] },
      { rigName: "openrig", logicalId: "verify.qa", sessionName: "verify-qa@openrig", state: "unknown", reasons: ["command: timed out"] },
    ] });
    await app(reader).request("/api/seat/representation");
    expect(asked).toEqual(["openrig", undefined]);
  });

  it("answers 503 when the daemon has no reader", async () => {
    const res = await app().request("/api/seat/representation");
    expect(res.status).toBe(503);
  });
});
