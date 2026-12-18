import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import type { QueueItems } from "../src/domain/queue-items.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts, composeQueueRepository, composeQueueRepositoryFromPorts } from "../src/adapters/sqlite-queue-ports.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { must } from "./helpers/must.js";

describe("queue listings on stores with and without target repository", () => {
  it.each([false, true].flatMap(hasTargetRepo => [false, true].map(compact => ({ hasTargetRepo, compact }))))(
    "lists an item (target_repo=$hasTargetRepo compact=$compact)", async ({ hasTargetRepo, compact }) => {
      const db = createDb();
      try {
        migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, ...(hasTargetRepo ? [queueTargetRepoSchema] : [])]);
        const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
        const created = await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "private fixture", targetRepo: "openrig", nudge: false });
        const listed = repo.list({ compact });
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ qitemId: created.qitemId, targetRepo: hasTargetRepo ? "openrig" : null });
      } finally { db.close(); }
    },
  );
});

describe("queue list persistence boundary", () => {
  it.each(["list", "listAttention"])("keeps %s selection out of the repository's SQL helper", async (name) => {
    const { readFileSync } = await import("node:fs");
    const ts = await import("typescript");
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const file = ts.createSourceFile("queue-repository.ts", source, ts.ScriptTarget.Latest, true);
    const methods = file.statements.flatMap((statement) => ts.isClassDeclaration(statement) && statement.name?.text === "QueueRepository" ? [...statement.members] : []);
    const method = methods.find((member) => ts.isMethodDeclaration(member) && member.name.getText(file) === name && member.body);
    expect(method).toBeDefined();
    expect(must(method).getText(file)).not.toMatch(/\bcreatedRows\s*\(|\.db\s*\.prepare\s*\(/);
  });
});

it("ratchets direct QueueRepository database prepares down to zero", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("typescript");
  const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("queue-repository.ts", source, ts.ScriptTarget.Latest, true);
  let prepares = 0;
  const visit = (node: import("typescript").Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
      const target = node.expression.expression;
      if (ts.isPropertyAccessExpression(target) && target.name.text === "db" && target.expression.kind === ts.SyntaxKind.ThisKeyword) prepares++;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(prepares).toBe(0);
});

describe("queue target-repository filtering across stored schema capabilities", () => {
  it.each([false, true].flatMap(indexed => [false, true].flatMap(hasTargetRepo => [false, true].map(compact => ({ indexed, hasTargetRepo, compact }))))) (
    "preserves target selection (indexed=$indexed target_repo=$hasTargetRepo compact=$compact)", async ({ indexed, hasTargetRepo, compact }) => {
      const db = createDb();
      try {
        migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, ...(hasTargetRepo ? [queueTargetRepoSchema] : [])]);
        if (indexed) db.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
        const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
        const selected = await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "selected", targetRepo: "openrig", nudge: false });
        const other = await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "other", targetRepo: "other", nudge: false });
        const listed = repo.list({ compact, targetRepo: "openrig" });
        expect(listed.map((item) => item.qitemId).sort()).toEqual((hasTargetRepo ? [selected.qitemId] : [selected.qitemId, other.qitemId]).sort());
        expect(listed.map((item) => item.targetRepo)).toEqual(hasTargetRepo ? ["openrig"] : [null, null]);
      } finally { db.close(); }
    },
  );
});

describe("queue list projection and baseline", () => {
  it("preserves the base JSON for full, compact, attention and by-ID reads", async () => {
    const { readFileSync } = await import("node:fs");
    const { ALL_MIGRATIONS } = await import("../src/db/all-migrations.js");
    const { qitemId } = await import("../src/domain/qitem-id.js");
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const insert = db.prepare("INSERT INTO queue_items (qitem_id,ts_created,ts_updated,source_session,destination_session,state,body,tags) VALUES (?,?,?,?,?,?,?,?)");
      insert.run("q-damaged", "2020-01-02 03:04:05", "2020-01-02 03:04:05", "source@rig", "human@kernel", "pending", "kept body", "not-json");
      insert.run("q-valid", "2020-01-03 03:04:05", "2020-01-03 03:04:05", "source@rig", "human@kernel", "pending", "kept body", "[]");
      const actual = { full: repo.list(), compact: repo.list({ compact: true }), attention: repo.listAttention(), byId: repo.getById(qitemId("q-valid")) };
      expect(`${JSON.stringify(actual)}\n`).toBe(readFileSync(new URL("./fixtures/queue-list-base-7c8528a47.json", import.meta.url), "utf8"));
    } finally { db.close(); }
  });

  it("does not select or return full-only facts for compact records", async () => {
    const { SqliteQueueItems } = await import("../src/adapters/sqlite-queue-items.js");
    const { vi } = await import("vitest");
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
      const items = new SqliteQueueItems(db);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "private body", nudge: false });
      const prepare = vi.spyOn(db, "prepare");
      const rows = items.createdItems({ activeOnly: false, attention: false, activeFirst: false, limit: 10 }, "compact");
      const selects = prepare.mock.calls.map(([sql]) => sql).filter(sql => /^SELECT .* FROM queue_items /i.test(sql));
      expect(selects).toHaveLength(1);
      expect(selects[0]).not.toMatch(/^SELECT\s+\*/i);
      expect(selects[0]).not.toMatch(/\bbody\b/i);
      expect(rows).toHaveLength(1);
      for (const field of ["body", "evidenceRef", "humanDetail", "chainOfRecord", "replyTo", "humanQuestions", "humanAnswers"]) expect(rows[0]).not.toHaveProperty(field);
      prepare.mockRestore();
    } finally { db.close(); }
  });
});

it.each(["list", "listAttention"] as const)("uses the QueueItems fake for %s selection and by-ID reads", async (site) => {
  const { vi } = await import("vitest");
  const { qitemId } = await import("../src/domain/qitem-id.js");
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    const ports = sqliteQueuePorts(db);
    const seedRepo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const created = await seedRepo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "fake result body", nudge: false });
    db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run("human@kernel", created.qitemId);
    const full = ports.items.itemById(qitemId(created.qitemId));
    expect(full).toBeDefined();
    const createdItems = vi.fn<QueueItems["createdItems"]>(() => [must(full)]);
    const itemById = vi.fn(() => full);
    const real = ports.items;
    ports.items = new Proxy(real, { get(target, property, receiver) {
      if (property === "createdItems") return createdItems;
      if (property === "itemById") return itemById;
      const value: unknown = Reflect.get(target, property, receiver);
      return value;
    } });
    bindSqliteConnection(ports.items, db);
    const repo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const selected = site === "list" ? repo.list() : repo.listAttention();
    expect(selected.map(row => row.body)).toEqual(["fake result body"]);
    expect(repo.getById(qitemId(created.qitemId))?.body).toBe("fake result body");
    expect(createdItems).toHaveBeenCalledTimes(1);
    expect(createdItems.mock.calls[0]?.[0]).toMatchObject({ attention: site === "listAttention" });
    expect(itemById).toHaveBeenCalled();
  } finally { db.close(); }
});

describe("deferred compact readers on a legacy schema", () => {
  it.each(["overdue", "undelivered"] as const)("keeps body out of the %s compact query", async reader => {
    const { vi } = await import("vitest");
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const created = await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "private fixture", nudge: false });
      if (reader === "overdue") db.prepare("UPDATE queue_items SET state = 'in-progress', closure_required_at = '2020-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(created.qitemId);
      else db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:fixture' WHERE qitem_id = ?").run(created.qitemId);
      const prepare = vi.spyOn(db, "prepare");
      const rows = reader === "overdue" ? repo.findOverdue({ compact: true, now: "2021-01-01T00:00:00.000Z" }) : repo.findUndelivered({ compact: true });
      const selects = prepare.mock.calls.map(([sql]) => sql).filter(sql => /^SELECT .* FROM queue_items WHERE /i.test(sql)
        && sql.includes(reader === "overdue" ? "closure_required_at IS NOT NULL" : "last_nudge_result LIKE 'failed:%'"));
      expect(selects).toHaveLength(1);
      expect(selects[0]).not.toMatch(/^SELECT\s+\*/i);
      expect(selects[0]).not.toMatch(/\bbody\b/i);
      expect(rows.map(row => row.qitemId)).toEqual([created.qitemId]);
      expect(rows[0]).not.toHaveProperty("body");
    } finally { db.close(); }
  });
  it.each(["overdue", "undelivered"] as const)("keeps %s rows without target_repo", async (reader) => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const created = await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "private fixture", nudge: false });
      if (reader === "overdue") db.prepare("UPDATE queue_items SET state = 'in-progress', closure_required_at = '2020-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(created.qitemId);
      else db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:fixture' WHERE qitem_id = ?").run(created.qitemId);
      const rows = reader === "overdue" ? repo.findOverdue({ compact: true, now: "2021-01-01T00:00:00.000Z" }) : repo.findUndelivered({ compact: true });
      expect(rows.map(row => row.qitemId)).toEqual([created.qitemId]);
      expect(rows[0]?.targetRepo).toBeNull();
    } finally { db.close(); }
  });
});

describe("creation ordering on indexed and unindexed stores", () => {
  it.each([false, true])("keeps active work before newer completed work (indexed=%s)", (indexed) => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
      if (indexed) db.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const insert = db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, 'source@fixture', 'human@kernel', ?, 'body')");
      insert.run("active-old", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", "pending");
      insert.run("active-new", "2020-01-02T00:00:00.000Z", "2020-01-02T00:00:00.000Z", "blocked");
      insert.run("done-new", "2030-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z", "done");
      expect(repo.list({ asSession: "human@kernel", limit: 3 }).map(row => row.qitemId)).toEqual(["active-new", "active-old", "done-new"]);
      expect(repo.listAttention({ limit: 3 }).map(row => row.qitemId)).toEqual(["active-new", "active-old"]);
    } finally { db.close(); }
  });
});
