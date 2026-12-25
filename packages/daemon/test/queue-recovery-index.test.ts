import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { createDb } from "../src/db/connection.js";
// Migration 099: the recovery and dedup lookups read idx_queue_items_recovery_tags instead of scanning
// and parsing every queue row, and still choose exactly the row the unindexed queries chose.
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { findQueueRecovery, recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { createStuckSweepStatus, runStuckSweep } from "../src/domain/queue/queue-stuck-sweep.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const INDEX = "idx_queue_items_recovery_tags";
// The pre-099 statement, kept here as the reference the new one must agree with.
const UNINDEXED = `SELECT qitem_id, state, ts_updated FROM queue_items
  WHERE json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
  ORDER BY CASE WHEN state IN ('pending','in-progress','blocked') THEN 0 ELSE 1 END, ts_updated DESC, qitem_id DESC LIMIT 1`;

describe("recovery and dedup lookups use the partial tag index (migration 099)", () => {
  let db: Database.Database, repo: ComposedQueueRepository;
  const at = "2026-10-09T10:00:00.000Z";
  function row(id: string, state = "done", tags: string | null = "[]", updated = at) {
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
      VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'body')`).run(id, at, updated, state, tags);
  }
  /** The SQL a call prepared that matches `pick`, so the assertion reads the statement actually used. */
  function preparedDuring(pick: (sql: string) => boolean, run: () => unknown): string[] {
    const prepare = db.prepare.bind(db); const seen: string[] = [];
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => { if (pick(sql)) seen.push(sql); return prepare(sql); });
    try { run(); } finally { spy.mockRestore(); }
    return seen;
  }
  const plan = (sql: string, ...args: unknown[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
  // Since migration 150 (workspaces-epw2) the readable recovery lookup searches queue_recovery_links by tag.
  const isRecoveryLookup = (sql: string) => sql.includes("FROM queue_recovery_links l JOIN queue_items q");
  const LINK_SEARCH = "SEARCH l USING PRIMARY KEY (tag=?)";

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("findQueueRecovery's statement searches the link table rather than scanning queue_items", () => {
    row("source", "pending");
    const [sql] = preparedDuring(isRecoveryLookup, () => findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source")));
    expect(sql).toBeDefined();
    expect(plan(must(sql), recoveryTag(mintQitemId("source")))).toContain(LINK_SEARCH);
    expect(plan(must(sql), recoveryTag(mintQitemId("source")))).not.toMatch(/SCAN/);
  });

  it("the projection path (getById of a pending row, and so list and whoami) searches the link table", () => {
    row("source", "pending");
    const seen = preparedDuring(isRecoveryLookup, () => repo.getById(mintQitemId("source")));
    expect(seen.length).toBeGreaterThan(0);
    for (const sql of seen) expect(plan(sql, recoveryTag(mintQitemId("source")))).toContain(LINK_SEARCH);
  });

  it("the stuck sweep's dedup lookup reads the index", async () => {
    row("stuck", "pending");
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = 'stuck'").run(new Date(Date.now() - 3 * 3_600_000).toISOString());
    const prepare = db.prepare.bind(db); const seen: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => { if (sql.includes("tags LIKE ?") && sql.includes("stuck-sweep:%")) seen.push(sql); return prepare(sql); });
    await runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: repo, status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null,
      isRegisteredHost: () => false, unclaimedAgeMinutes: 60, log: () => { return; } });
    vi.restoreAllMocks();
    expect(seen.length).toBeGreaterThan(0);
    expect(plan(must(seen[0]), `%"stuck-sweep:unclaimed-obligation:stuck"%`)).toContain(INDEX);
  });

  it("finds a recovery tag the wake ladder appends to an existing row", () => {
    row("source", "pending"); row("aggregate", "pending", JSON.stringify(["wake-escalation", "wake-escalation:dest"]));
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toBeNull();
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'aggregate'")
      .run(JSON.stringify(["wake-escalation", "wake-escalation:dest", recoveryTag(mintQitemId("source"))]));
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toEqual({ qitemId: "aggregate", state: "pending" });
  });

  it("finds a user-created row carrying the tag, whatever its id", async () => {
    row("source", "pending");
    const created = await repo.create({ sourceSession: "person@r", destinationSession: "worker@r", body: "by hand", tags: ["note", recoveryTag(mintQitemId("source"))], nudge: false });
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toEqual({ qitemId: created.qitemId, state: "pending" });
  });

  it.each([
    ["plain id, verbatim tag", "source", (t: string) => JSON.stringify([t])],
    ["plain id, escaped storage", "source", (t: string) => JSON.stringify([t]).replace("recovery", "\\u0072ecovery")],
    ["plain id, object member", "source", (t: string) => JSON.stringify({ member: t })],
    ["id JSON must escape", "odd'\"\\\n%_ id", (t: string) => JSON.stringify([t])],
  ])("keeps exact decoded membership: %s", (_label, id, encode) => {
    row(id, "pending");
    row("substring", "pending", JSON.stringify([recoveryTag(mintQitemId(id)) + "suffix"]));
    row("malformed", "pending", "{"); row("null-tags", "pending", null);
    row("holder", "blocked", encode(recoveryTag(mintQitemId(id))));
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId(id))).toEqual({ qitemId: "holder", state: "blocked" });
    expect(db.prepare(UNINDEXED).get(recoveryTag(mintQitemId(id)))).toMatchObject({ qitem_id: "holder" });
  });

  it("keeps open-before-closed, then newest, then highest id", () => {
    row("source", "pending");
    const tags = JSON.stringify([recoveryTag(mintQitemId("source"))]);
    row("z-closed-newest", "done", tags, "2026-10-09T12:00:00.000Z");
    row("a-open", "pending", tags, "2026-10-09T10:00:00.000Z");
    row("b-open", "blocked", tags, "2026-10-09T10:00:00.000Z");
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toEqual({ qitemId: "b-open", state: "blocked" });
    db.prepare("UPDATE queue_items SET ts_updated = '2026-10-09T11:00:00.000Z' WHERE qitem_id = 'a-open'").run();
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toEqual({ qitemId: "a-open", state: "pending" });
  });

  it("chooses the same row as the unindexed query across mixed encodings, states and times", () => {
    let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const ids = Array.from({ length: 40 }, (_, i) => (i % 9 === 0 ? `odd"${String(i)}\\` : `qitem-${String(i)}`));
    const encodings = [(t: string[]) => JSON.stringify(t), (t: string[]) => JSON.stringify(t).replace(/recovery/g, "\\u0072ecovery"),
      (t: string[]) => JSON.stringify(Object.fromEntries(t.map((v, i) => [`k${String(i)}`, v]))), () => "{not json", () => null];
    const states = ["pending", "in-progress", "blocked", "done", "canceled"];
    for (let i = 0; i < 400; i++) {
      const tags = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => (rnd() < 0.6 ? recoveryTag(mintQitemId(must(ids[Math.floor(rnd() * ids.length)]))) : `stuck-sweep:k:${String(i)}`));
      const encode = must(encodings[Math.floor(rnd() * encodings.length)]);
      row(`r-${String(i)}`, states[Math.floor(rnd() * states.length)], encode(tags), `2026-10-0${String(1 + Math.floor(rnd() * 8))}T00:00:00.000Z`);
    }
    const [indexed] = preparedDuring(isRecoveryLookup, () => findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId(must(ids[1]))));
    let compared = 0;
    for (const id of [...ids, "absent"]) {
      const reference = db.prepare(UNINDEXED).get(recoveryTag(mintQitemId(id))) as { qitem_id: string; state: string } | undefined;
      // The chosen row, open or closed, is identical; the later transition check is shared code.
      const candidates = db.prepare(must(indexed)).all(recoveryTag(mintQitemId(id)));
      if (reference) expect(candidates).toContainEqual(reference);
      else expect(candidates).toEqual([]);
      expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId(id))).toEqual(
        reference ? { qitemId: reference.qitem_id, state: reference.state } : null,
      );
      compared++;
    }
    expect(compared).toBe(ids.length + 1);
  });
});
