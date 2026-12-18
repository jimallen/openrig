import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.9.54 (S11): AST/source census pinning ZERO SQLite driver error codes or SQLite constraint
// message strings inside packages/daemon/src/domain/**, plus shared SqliteQueueItems/fake QueueItemDuplicateIdError
// contract and full QueueRepository.create() path & error/event/nudge-order pins.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems, isSqliteQitemPrimaryKeyConflict } from "../src/adapters/sqlite-queue-items.js";
import { sqliteQueuePorts, composeQueueRepositoryFromPorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import {
  QueueItemDuplicateIdError,
  type HandoffSuccessorWrite,
  type QueueItemCreation,
} from "../src/domain/queue-items.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { qitemId as mintQitemId, type QitemId } from "../src/domain/qitem-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { instantOf } from "../src/domain/time-values.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOMAIN_DIR = path.resolve(HERE, "../src/domain");

function collectDomainFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectDomainFiles(full));
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

const SQLITE_ERROR_CODE = /\bSQLITE_[A-Z0-9_]+\b/;
const SQLITE_CONSTRAINT_MSG = /\b(?:UNIQUE|FOREIGN KEY|CHECK|NOT NULL)\s+constraint failed\b/;

function scanSourceForSqliteErrorLeaks(rel: string, src: string): string[] {
  const hits: string[] = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node)
      || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isRegularExpressionLiteral(node)
    ) {
      const text = node.getText(sf);
      if (SQLITE_ERROR_CODE.test(text) || SQLITE_CONSTRAINT_MSG.test(text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${rel}:${String(line)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

const openDbs: Database.Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) {
    if (db.open) db.close();
  }
});

function createQueueDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  return db;
}

interface DuplicateInsertContract {
  insertCreatedItem(item: QueueItemCreation): void;
  insertHandoffSuccessor(successor: HandoffSuccessorWrite): void;
}

class InMemoryDuplicateInsertItems implements DuplicateInsertContract {
  private readonly ids: Set<QitemId> = new Set();

  insertCreatedItem(item: QueueItemCreation): void {
    if (this.ids.has(item.id)) throw new QueueItemDuplicateIdError(item.id);
    this.ids.add(item.id);
  }

  insertHandoffSuccessor(successor: HandoffSuccessorWrite): void {
    if (this.ids.has(successor.id)) throw new QueueItemDuplicateIdError(successor.id);
    this.ids.add(successor.id);
  }
}

describe("workspaces-pocg.9.54 (S11): no SQLite driver error leaks in domain", () => {
  it("positive control: detects SQLITE_* error code literals and SQLite constraint message regex/strings", () => {
    const planted = `
      export function leak(err: { code?: string; message: string }): boolean {
        if (err.code === "SQLITE_CONSTRAINT_PRIMARYKEY") return true;
        return /UNIQUE constraint failed: queue_items\\.qitem_id/.test(err.message);
      }
    `;
    expect(scanSourceForSqliteErrorLeaks("synthetic.ts", planted)).toEqual([
      "synthetic.ts:3",
      "synthetic.ts:4",
    ]);
    const clean = `
      export function ok(err: unknown): boolean {
        return err instanceof QueueItemDuplicateIdError;
      }
    `;
    expect(scanSourceForSqliteErrorLeaks("clean.ts", clean)).toEqual([]);
  });

  it("no domain file inspects SQLite driver error codes or SQLite constraint messages", () => {
    const files = collectDomainFiles(DOMAIN_DIR);
    expect(files.length).toBeGreaterThanOrEqual(700);
    const hits = files.flatMap((file) =>
      scanSourceForSqliteErrorLeaks(path.relative(DOMAIN_DIR, file), fs.readFileSync(file, "utf8")),
    );
    expect(hits).toEqual([]);
  });
});

describe.each([
  { name: "InMemoryDuplicateInsertItems", make: (): DuplicateInsertContract => new InMemoryDuplicateInsertItems() },
  { name: "SqliteQueueItems", make: (): DuplicateInsertContract => new SqliteQueueItems(createQueueDb()) },
])("QueueItems duplicate-id contract ($name)", ({ make }) => {
  const at = instantOf(new Date("2026-12-07T02:00:00.000Z"));

  it("translates duplicate insertCreatedItem and insertHandoffSuccessor ids into QueueItemDuplicateIdError", () => {
    const items = make();
    const createdId = mintQitemId("qitem-dup-created");
    const created: QueueItemCreation = {
      id: createdId,
      at,
      source: "src@rig-a",
      destination: "dst@rig-b",
      priority: "routine",
      tier: null,
      tags: null,
      expiresAt: null,
      chain: null,
      handedOffFrom: null,
      body: "hello",
      targetRepo: null,
      destinationTarget: targetNode.unrecorded("test"),
    };
    items.insertCreatedItem(created);

    let caughtCreated: unknown;
    try {
      items.insertCreatedItem(created);
    } catch (err) {
      caughtCreated = err;
    }
    expect(caughtCreated).toBeInstanceOf(QueueItemDuplicateIdError);
    if (caughtCreated instanceof QueueItemDuplicateIdError) {
      expect(caughtCreated.name).toBe("QueueItemDuplicateIdError");
      expect(caughtCreated.qitemId).toBe(createdId);
    }

    const successorId = mintQitemId("qitem-dup-successor");
    const successor: HandoffSuccessorWrite = {
      id: successorId,
      at,
      source: "src@rig-a",
      destination: "dst@rig-b",
      priority: "routine",
      tier: null,
      tags: null,
      handedOffFrom: createdId,
      chain: JSON.stringify([createdId]),
      body: "successor",
      targetRepo: null,
      destinationTarget: targetNode.unrecorded("test"),
    };
    items.insertHandoffSuccessor(successor);

    let caughtSuccessor: unknown;
    try {
      items.insertHandoffSuccessor(successor);
    } catch (err) {
      caughtSuccessor = err;
    }
    expect(caughtSuccessor).toBeInstanceOf(QueueItemDuplicateIdError);
    if (caughtSuccessor instanceof QueueItemDuplicateIdError) {
      expect(caughtSuccessor.name).toBe("QueueItemDuplicateIdError");
      expect(caughtSuccessor.qitemId).toBe(successorId);
    }
  });
});

describe("SqliteQueueItems adapter error translation boundary", () => {
  const at = instantOf(new Date("2026-12-07T02:00:00.000Z"));

  it("preserves SQLite cause on QueueItemDuplicateIdError and propagates non-PK errors unchanged", () => {
    const db = createQueueDb();
    const items = new SqliteQueueItems(db);
    const id = mintQitemId("qitem-sqlite-cause");
    const row: QueueItemCreation = {
      id,
      at,
      source: "src@rig-a",
      destination: "dst@rig-b",
      priority: "routine",
      tier: null,
      tags: null,
      expiresAt: null,
      chain: null,
      handedOffFrom: null,
      body: "body",
      targetRepo: null,
      destinationTarget: targetNode.unrecorded("test"),
    };
    items.insertCreatedItem(row);

    let dupErr: unknown;
    try {
      items.insertCreatedItem(row);
    } catch (err) {
      dupErr = err;
    }
    expect(dupErr).toBeInstanceOf(QueueItemDuplicateIdError);
    if (dupErr instanceof QueueItemDuplicateIdError) {
      expect(isSqliteQitemPrimaryKeyConflict(dupErr.cause)).toBe(true);
    }

    // Non-PK SQLite errors (dropped table, closed connection) must NOT be translated into QueueItemDuplicateIdError.
    db.exec("DROP TABLE queue_items");
    let dropErr: unknown;
    try {
      items.insertCreatedItem({ ...row, id: mintQitemId("qitem-after-drop") });
    } catch (err) {
      dropErr = err;
    }
    expect(dropErr).toBeInstanceOf(Error);
    expect(dropErr).not.toBeInstanceOf(QueueItemDuplicateIdError);

    let dropHandoffErr: unknown;
    try {
      items.insertHandoffSuccessor({
        id: mintQitemId("qitem-handoff-after-drop"),
        at,
        source: "src@rig-a",
        destination: "dst@rig-b",
        priority: "routine",
        tier: null,
        tags: null,
        handedOffFrom: id,
        chain: JSON.stringify([id]),
        body: "handoff",
        targetRepo: null,
        destinationTarget: targetNode.unrecorded("test"),
      });
    } catch (err) {
      dropHandoffErr = err;
    }
    expect(dropHandoffErr).toBeInstanceOf(Error);
    expect(dropHandoffErr).not.toBeInstanceOf(QueueItemDuplicateIdError);

    db.close();
    let closedErr: unknown;
    try {
      items.insertCreatedItem({ ...row, id: mintQitemId("qitem-after-close") });
    } catch (err) {
      closedErr = err;
    }
    expect(closedErr).toBeInstanceOf(Error);
    expect(closedErr).not.toBeInstanceOf(QueueItemDuplicateIdError);
  });

  it("real-SQLite negative controls: UNIQUE on another column, NOT NULL, FOREIGN KEY, and CHECK propagate unchanged (never QueueItemDuplicateIdError)", () => {
    // 1. UNIQUE index on another column (queue_items.body) -> SQLITE_CONSTRAINT_UNIQUE, NOT qitem_id duplicate.
    const uniqueDb = createQueueDb();
    uniqueDb.exec("CREATE UNIQUE INDEX idx_test_unique_body ON queue_items(body)");
    const uniqueItems = new SqliteQueueItems(uniqueDb);
    const baseRow: QueueItemCreation = {
      id: mintQitemId("qitem-other-col-1"),
      at,
      source: "src@rig-a",
      destination: "dst@rig-b",
      priority: "routine",
      tier: null,
      tags: null,
      expiresAt: null,
      chain: null,
      handedOffFrom: null,
      body: "shared-body-value",
      targetRepo: null,
      destinationTarget: targetNode.unrecorded("test"),
    };
    uniqueItems.insertCreatedItem(baseRow);
    let otherColUniqueErr: unknown;
    try {
      uniqueItems.insertCreatedItem({ ...baseRow, id: mintQitemId("qitem-other-col-2") });
    } catch (err) {
      otherColUniqueErr = err;
    }
    expect(otherColUniqueErr).toBeInstanceOf(Error);
    expect(otherColUniqueErr).not.toBeInstanceOf(QueueItemDuplicateIdError);
    if (otherColUniqueErr instanceof Error) {
      expect(Reflect.get(otherColUniqueErr, "code")).toBe("SQLITE_CONSTRAINT_UNIQUE");
      expect(otherColUniqueErr.message).toContain("queue_items.body");
    }

    // 2. NOT NULL constraint failure -> SQLITE_CONSTRAINT_NOTNULL propagates unchanged.
    const notNullDb = createQueueDb();
    notNullDb.exec(`
      CREATE TRIGGER trg_test_notnull_guard BEFORE INSERT ON queue_items
      BEGIN
        INSERT INTO rigs (id, name) VALUES (NULL, NULL);
      END;
    `);
    const notNullItems = new SqliteQueueItems(notNullDb);
    let notNullErr: unknown;
    try {
      notNullItems.insertCreatedItem({ ...baseRow, id: mintQitemId("qitem-notnull") });
    } catch (err) {
      notNullErr = err;
    }
    expect(notNullErr).toBeInstanceOf(Error);
    expect(notNullErr).not.toBeInstanceOf(QueueItemDuplicateIdError);
    if (notNullErr instanceof Error) {
      expect(Reflect.get(notNullErr, "code")).toBe("SQLITE_CONSTRAINT_NOTNULL");
    }

    // 3. FOREIGN KEY constraint failure -> SQLITE_CONSTRAINT_FOREIGNKEY propagates unchanged.
    const fkDb = createQueueDb();
    fkDb.pragma("foreign_keys = ON");
    fkDb.exec(`
      CREATE TABLE test_fk_parent (k TEXT PRIMARY KEY);
      CREATE TABLE test_fk_child (k TEXT NOT NULL REFERENCES test_fk_parent(k));
      CREATE TRIGGER trg_test_fk_guard BEFORE INSERT ON queue_items
      BEGIN
        INSERT INTO test_fk_child (k) VALUES ('missing-parent');
      END;
    `);
    const fkItems = new SqliteQueueItems(fkDb);
    let fkErr: unknown;
    try {
      fkItems.insertCreatedItem({ ...baseRow, id: mintQitemId("qitem-fk") });
    } catch (err) {
      fkErr = err;
    }
    expect(fkErr).toBeInstanceOf(Error);
    expect(fkErr).not.toBeInstanceOf(QueueItemDuplicateIdError);
    if (fkErr instanceof Error) {
      expect(Reflect.get(fkErr, "code")).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
    }

    // 4. CHECK constraint failure -> SQLITE_CONSTRAINT_CHECK propagates unchanged.
    const checkDb = createQueueDb();
    checkDb.exec(`
      CREATE TABLE test_check_guard (v INTEGER CHECK(v > 0));
      CREATE TRIGGER trg_test_check_guard BEFORE INSERT ON queue_items
      BEGIN
        INSERT INTO test_check_guard (v) VALUES (-1);
      END;
    `);
    const checkItems = new SqliteQueueItems(checkDb);
    let checkErr: unknown;
    try {
      checkItems.insertCreatedItem({ ...baseRow, id: mintQitemId("qitem-check") });
    } catch (err) {
      checkErr = err;
    }
    expect(checkErr).toBeInstanceOf(Error);
    expect(checkErr).not.toBeInstanceOf(QueueItemDuplicateIdError);
    if (checkErr instanceof Error) {
      expect(Reflect.get(checkErr, "code")).toBe("SQLITE_CONSTRAINT_CHECK");
    }
  });
});

describe("QueueRepository.create() paths, idempotency, reuse, and error/event/nudge ordering", () => {
  it("pins local create, idempotent retry, differing-body warning, destination/source reuse errors, and non-PK propagation", async () => {
    const db = createQueueDb();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const events: string[] = [];
    const order: string[] = [];
    bus.subscribe((event) => {
      events.push(event.type);
      order.push(`event:${event.type}`);
    });
    const send = vi.fn(() => {
      order.push("nudge");
      return Promise.resolve({ ok: true, sent: true });
    });
    const ports = sqliteQueuePorts(db);
    const repo = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      transport: { send },
    });

    const explicitId = mintQitemId("qitem-s11-create");
    const first = await repo.create({
      qitemId: explicitId,
      sourceSession: "orch@rig-a",
      destinationSession: "dev@rig-b",
      body: "original body",
      nudge: true,
    });
    expect(first.qitemId).toBe(explicitId);
    expect(first.createWarning).toBeUndefined();
    expect(events).toEqual(["queue.created"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["event:queue.created", "nudge"]);

    // 1. Exact idempotent retry: returns existing row, zero extra events, zero extra nudges.
    const sameRetry = await repo.create({
      qitemId: explicitId,
      sourceSession: "orch@rig-a",
      destinationSession: "dev@rig-b",
      body: "original body",
      nudge: true,
    });
    expect(sameRetry.qitemId).toBe(explicitId);
    expect(sameRetry.createWarning).toBeUndefined();
    expect(events).toEqual(["queue.created"]);
    expect(send).toHaveBeenCalledTimes(1);

    // 2. Same identity, differing body: returns existing row with qitem_body_not_saved warning, no mutation/event/nudge.
    const diffBody = await repo.create({
      qitemId: explicitId,
      sourceSession: "orch@rig-a",
      destinationSession: "dev@rig-b",
      body: "mutated body",
      nudge: true,
    });
    expect(diffBody.body).toBe("original body");
    expect(diffBody.createWarning?.code).toBe("qitem_body_not_saved");
    expect(events).toEqual(["queue.created"]);
    expect(send).toHaveBeenCalledTimes(1);

    // 3a. Same qitemId, differing destinationSession -> QueueRepositoryError('qitem_id_reuse'), no event/nudge.
    let destReuseErr: unknown;
    try {
      await repo.create({
        qitemId: explicitId,
        sourceSession: "orch@rig-a",
        destinationSession: "other@rig-z",
        body: "original body",
        nudge: true,
      });
    } catch (err) {
      destReuseErr = err;
    }
    expect(destReuseErr).toBeInstanceOf(QueueRepositoryError);
    if (destReuseErr instanceof QueueRepositoryError) {
      expect(destReuseErr.code).toBe("qitem_id_reuse");
      expect(destReuseErr.meta).toEqual({
        qitemId: explicitId,
        existingDestination: "dev@rig-b",
        existingSource: "orch@rig-a",
      });
    }
    expect(events).toEqual(["queue.created"]);
    expect(send).toHaveBeenCalledTimes(1);

    // 3b. Same qitemId, differing sourceSession -> QueueRepositoryError('qitem_id_reuse'), no event/nudge.
    await expect(
      repo.create({
        qitemId: explicitId,
        sourceSession: "impostor@rig-x",
        destinationSession: "dev@rig-b",
        body: "original body",
        nudge: true,
      }),
    ).rejects.toMatchObject({
      code: "qitem_id_reuse",
      meta: {
        qitemId: explicitId,
        existingDestination: "dev@rig-b",
        existingSource: "orch@rig-a",
      },
    });
    expect(events).toEqual(["queue.created"]);
    expect(send).toHaveBeenCalledTimes(1);

    // 4. Non-PK error from QueueItems.insertCreatedItem propagates verbatim with zero event/nudge —
    // even when the requested qitemId already exists in the store (must never misclassify a transient error as duplicate-id).
    const transientError = new Error("disk busy");
    vi.spyOn(ports.items, "insertCreatedItem").mockImplementationOnce(() => {
      throw transientError;
    });
    await expect(
      repo.create({
        qitemId: explicitId,
        sourceSession: "orch@rig-a",
        destinationSession: "dev@rig-b",
        body: "original body",
        nudge: true,
      }),
    ).rejects.toBe(transientError);
    expect(events).toEqual(["queue.created"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("handles QueueItemDuplicateIdError purely from the port contract without any SQLite error code", async () => {
    const db = createQueueDb();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const ports = sqliteQueuePorts(db);
    const repo = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const id = mintQitemId("qitem-s11-pure-port");
    await repo.create({
      qitemId: id,
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-b",
      body: "v1",
      nudge: false,
    });

    // Simulate a non-SQLite adapter throwing QueueItemDuplicateIdError directly (no `.code`, no SQLite message).
    vi.spyOn(ports.items, "insertCreatedItem").mockImplementationOnce(() => {
      throw new QueueItemDuplicateIdError(id);
    });
    const absorbed = await repo.create({
      qitemId: id,
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-b",
      body: "v1",
      nudge: false,
    });
    expect(absorbed.qitemId).toBe(id);
    expect(absorbed.createWarning).toBeUndefined();
  });
});
