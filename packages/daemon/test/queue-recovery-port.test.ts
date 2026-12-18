import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { createHash } from "node:crypto";
import { composeQueueRecoveryOwnsWake as queueRecoveryOwnsWake, composeReadWakeLadderBackstop as readWakeLadderBackstop } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { findQueueRecovery, recoveryId } from "../src/domain/queue/queue-recovery.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { qitemId } from "../src/domain/qitem-id.js";

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => { databases.splice(0).forEach(db => db.close()); });
describe("Queue recovery item reads", () => {
  it("returns exact readable and damaged candidates and preserves failed and retained attempt times", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const insert = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body,last_nudge_result,last_nudge_attempt) VALUES (?, '2026-01-01T00:00:00Z', ?, 'a@r', 'b@r', ?, ?, 'body', ?, ?)`);
    insert.run("source", "bad time", "pending", "[]", "failed:offline", "2026-01-01 01:02:03");
    insert.run("readable", "2026-01-02T00:00:00Z", "blocked", JSON.stringify(["recovery-for:source"]), null, null);
    insert.run("damaged", "bad time", "pending", '["recovery-for:source",', null, null);
    insert.run("other", "2026-01-02T00:00:00Z", "pending", JSON.stringify(["recovery-for:source-extra"]), null, null);
    const items = new SqliteQueueItems(db);
    expect(items.recoveryCandidatesOf("recovery-for:source", true)).toEqual([{ qitemId: "readable", state: "blocked", updatedAt: { text: "2026-01-02T00:00:00Z", at: "2026-01-02T00:00:00.000Z" } }]);
    expect(items.recoveryCandidatesOf("recovery-for:source", false)).toEqual([{ qitemId: "damaged", state: "pending", updatedAt: { text: "bad time", at: null } }]);
    // The port answers for any tag: one outside migration 150's `recovery-for:` links keeps the exact membership read.
    insert.run("noted", "2026-01-03T00:00:00Z", "pending", JSON.stringify(["note:source"]), null, null);
    expect(items.recoveryCandidatesOf("note:source", true).map(c => c.qitemId)).toEqual(["noted"]);
    expect(items.failedWakeAttemptOf(qitemId("source"))).toEqual({ text: "2026-01-01 01:02:03", at: "2026-01-01T01:02:03.000Z" });
    db.prepare("UPDATE queue_items SET last_nudge_result='retained:typing' WHERE qitem_id='source'").run();
    expect(items.failedWakeAttemptOf(qitemId("source"))?.text).toBe("2026-01-01 01:02:03");
    db.prepare("UPDATE queue_items SET last_nudge_result='delivered' WHERE qitem_id='source'").run();
    expect(items.failedWakeAttemptOf(qitemId("source"))).toBeNull();
    db.exec("DROP TABLE queue_items");
    expect(() => items.recoveryCandidatesOf("recovery-for:source", true)).toThrow();
    expect(() => items.failedWakeAttemptOf(qitemId("source"))).toThrow();
  });
  it("uses injected recovery facts, reads damaged rows lazily, and hashes raw failed-attempt text", () => {
    const source = qitemId("source");
    const calls: boolean[] = [];
    const items = {
      recoveryCandidatesOf: (_tag: string, readable: boolean) => {
        calls.push(readable);
        return readable ? [{ qitemId: qitemId("injected"), state: "pending", updatedAt: storedTimeOf("2026-01-02T00:00:00Z") }] : [];
      },
      failedWakeAttemptOf: () => storedTimeOf("2026-01-01 01:02:03"),
    };
    const transitions = { lastMeaningfulOf: () => null };
    expect(findQueueRecovery(items, transitions, source)).toEqual({ qitemId: "injected", state: "pending" });
    expect(calls).toEqual([true]);
    const digest = createHash("sha256").update(JSON.stringify([source, null, "2026-01-01 01:02:03"])).digest("hex").slice(0, 16);
    expect(recoveryId(items, transitions, source)).toBe(`qitem-recovery-${digest}`);
  });

  it("refuses recovery ports on a different wake-ladder connection", () => {
    const db = createDb(), other = createDb(); databases.push(db, other);
    migrate(db, ALL_MIGRATIONS); migrate(other, ALL_MIGRATIONS);
    const history = sqliteQueuePorts(db).transitions, items = sqliteQueuePorts(other).items;
    expect(() => queueRecoveryOwnsWake(db, history, items, null)).toThrow("must share the wake ladder database connection");
    expect(() => readWakeLadderBackstop(db, new Date(), history, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), qitemId("source"))).toThrow("must share the wake ladder database connection");
  });

});
