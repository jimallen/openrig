import { c5ClockFromIso } from "./helpers/c5-real-clocks.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { SqliteTelemetryHistoryFacts, TELEMETRY_PAGE_SQL } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTransitionsArchiveSchema } from "../src/db/migrations/054_queue_transitions_archive.js";
import { occupantTenuresSchema } from "../src/db/migrations/060_occupant_tenures.js";
import { archiveIdentityProvenanceSchema } from "../src/db/migrations/082_archive_identity_provenance.js";
import { readTelemetryPage, TELEMETRY_LIMITS, type TelemetryHistoryFacts } from "../src/domain/finite-telemetry.js";
import { QUEUE_TRANSITION_TELEMETRY_SQL, SqliteQueueTransitionTelemetry } from "../src/adapters/sqlite-queue-telemetry.js";
import { telemetryRoutes } from "../src/routes/telemetry.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { must } from "./helpers/must.js";
const source = { hostId: "host-test", bootEpoch: "boot-test" };
const time = "2026-10-04T09:00:00.000Z";
const databases: Database.Database[] = [];
function fixture() {
    const db = new Database(":memory:");
    databases.push(db);
    db.pragma("foreign_keys = ON");
    db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('node-a'); INSERT INTO nodes VALUES ('node-b')");
    for (const schema of [eventsSchema, queueTransitionsSchema, queueTransitionsArchiveSchema, occupantTenuresSchema])
        db.exec(schema.sql);
    db.exec("ALTER TABLE queue_transitions ADD COLUMN identity_provenance TEXT");
    db.exec(archiveIdentityProvenanceSchema.sql);
    return db;
}
function events(db: Database.Database, count: number, start = 1, step = 1) {
    const insert = db.prepare("INSERT INTO events(seq, rig_id, node_id, type, payload, created_at) VALUES (?, 'rig-a', 'node-a', 'node.started', 'private payload', '2026-10-04 09:00:00')");
    db.transaction(() => { for (let i = 0; i < count; i++)
        insert.run(BigInt(start + i * step)); })();
}
function transitions(db: Database.Database, count: number) {
    const insert = db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, transition_note, actor_session) VALUES ('q-a', ?, 'pending', 'private note', 'seat@rig')");
    db.transaction(() => { for (let i = 0; i < count; i++)
        insert.run(time); })();
}
function archive(db: Database.Database, above: number, through: number) {
    db.transaction(() => {
        db.prepare(`INSERT INTO queue_transitions_archive
      (transition_id,qitem_id,ts,state,transition_note,actor_session,closure_reason,closure_target,identity_provenance,archived_at)
      SELECT transition_id,qitem_id,ts,state,transition_note,actor_session,closure_reason,closure_target,identity_provenance,?
      FROM queue_transitions WHERE transition_id > ? AND transition_id <= ?`).run(time, above, through);
        db.prepare("DELETE FROM queue_transitions WHERE transition_id > ? AND transition_id <= ?").run(above, through);
    })();
}
function tenures(db: Database.Database, count: number, node = "node-a") {
    const insert = db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind,boot_at) VALUES (?,?,?,?,'fresh',?)");
    db.transaction(() => { for (let i = 1; i <= count; i++)
        insert.run(`${node}-${String(i)}`, node, i, `uuid-${node}-${String(i)}`, time); })();
}
function app(db: Database.Database) {
    return new Hono().route("/api/telemetry", telemetryRoutes({ history: (queue) => new SqliteTelemetryHistoryFacts(db, queue), usageSamples: () => new SqliteUsageSamples(db), piUsage: () => new SqlitePiUsage(db), queueTransitions: () => new SqliteQueueTransitionTelemetry(db), source, clock: c5ClockFromIso(() => time) }));
}
afterEach(() => { for (const db of databases.splice(0))
    db.close(); });
describe("finite telemetry history", () => {
    it("runs history reads inside the facts adapter's snapshot", () => {
        const db = fixture();
        const facts = new SqliteTelemetryHistoryFacts(db);
        expect(facts.inSnapshot(() => db.inTransaction)).toBe(true);
        expect(db.inTransaction).toBe(false);
        const snapshot = vi.spyOn(facts, "inSnapshot");
        readTelemetryPage(facts, source, "events", { start: "retained" }, time);
        expect(snapshot).toHaveBeenCalledTimes(1);
    });
    it("telemetry facts match the complete base rows and ordering for both streams", () => {
        const db = fixture();
        events(db, 3);
        tenures(db, 3);
        tenures(db, 2, "node-b");
        db.prepare("UPDATE events SET rig_id = 'rig-b', node_id = 'node-b', type = 'node.failed', created_at = '2025-02-03T04:05:06Z' WHERE seq = 2").run();
        db.prepare("UPDATE events SET rig_id = 'rig-c', type = 'node.ready', created_at = '2025-03-04T05:06:07Z' WHERE seq = 3").run();
        db.prepare("UPDATE occupant_tenures SET native_session_id_at_boot = 'native-' || generation_ordinal WHERE node_id = 'node-a'").run();
        const oldField = (column: string, alias: string, cap = 256) => `CASE WHEN typeof(${column}) = 'text' AND octet_length(${column}) <= ${String(cap)} THEN ${column} END AS ${alias},
    CASE WHEN ${column} IS NULL THEN NULL WHEN typeof(${column}) != 'text' THEN 'invalid_type'
      WHEN octet_length(${column}) > ${String(cap)} THEN 'oversized_field' END AS _gap_${alias}`;
        const oldEvents = `SELECT CAST(seq AS TEXT) AS _id, ${[oldField("rig_id", "rigId"), oldField("node_id", "nodeId"), oldField("type", "type", 128), oldField("created_at", "originalTimestamp", 128)].join(",")} FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`;
        const oldTenures = `SELECT CAST(generation_ordinal AS TEXT) AS _id, ${[oldField("node_id", "nodeId"), oldField("generation_uuid", "generationUuid"), oldField("kind", "kind", 128), oldField("native_session_id_at_boot", "nativeSessionIdAtBoot"), oldField("boot_at", "originalTimestamp", 128)].join(",")} FROM occupant_tenures WHERE node_id = ? AND generation_ordinal < ? AND generation_ordinal <= ? ORDER BY generation_ordinal DESC LIMIT ?`;
        const facts = new SqliteTelemetryHistoryFacts(db);
        const oldBounds = (table: string, key: string, node?: string) => {
            const where = node === undefined ? "" : "WHERE node_id = ?";
            const args = node === undefined ? [] : [node, node];
            return db.prepare(`SELECT
    (SELECT CAST(${key} AS TEXT) FROM ${table} ${where} ORDER BY ${key} LIMIT 1) AS low,
    COALESCE((SELECT CAST(${key} AS TEXT) FROM ${table} ${where} ORDER BY ${key} DESC LIMIT 1), '0') AS high`).get(...args);
        };
        // Each bound excludes a real seeded row in at least one case, and empty pages
        // prove the endpoints. Compare every returned field and its serialized order.
        for (const [after, through, limit, count] of [
            [0n, 3n, 3, 3], [1n, 3n, 3, 2], [0n, 2n, 3, 2],
            [0n, 3n, 2, 2], [3n, 3n, 3, 0], [4n, 3n, 3, 0],
        ] as const) {
            const expected = db.prepare(oldEvents).all(after, through, limit);
            const actual = facts.eventPage(after, through, limit);
            expect(expected).toHaveLength(count);
            expect(actual).toEqual(expected);
            expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        }
        for (const [node, after, through, limit, count] of [
            ["node-a", 4n, 3n, 3, 3], ["node-a", 3n, 3n, 3, 2],
            ["node-a", 1n, 3n, 3, 0], ["node-a", 5n, 2n, 3, 2],
            ["node-a", 4n, 3n, 2, 2], ["node-b", 4n, 3n, 3, 2],
        ] as const) {
            const expected = db.prepare(oldTenures).all(node, after, through, limit);
            const actual = facts.tenurePage(node, after, through, limit, true);
            expect(expected).toHaveLength(count);
            expect(actual).toEqual(expected);
            expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        }
        for (const [node, through, limit, count] of [
            ["node-a", 3n, 3, 3], ["node-a", 2n, 3, 2],
            ["node-a", 3n, 2, 2], ["node-a", 0n, 3, 0], ["node-b", 3n, 3, 2],
        ] as const) {
            const expected = db.prepare(oldTenures.replace("generation_ordinal < ? AND ", "")).all(node, through, limit);
            const actual = facts.tenurePage(node, 0n, through, limit, false);
            expect(expected).toHaveLength(count);
            expect(actual).toEqual(expected);
            expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        }
        expect(facts.bounds("events")).toEqual(oldBounds("events", "seq"));
        expect(facts.bounds("tenures", "node-a")).toEqual(oldBounds("occupant_tenures", "generation_ordinal", "node-a"));
    });
    it("starts at the high watermark, then reads one new window with decimal IDs intact", () => {
        const db = fixture();
        events(db, 1);
        const checkpoint = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", {}, time);
        expect(checkpoint.rows).toEqual([]);
        expect(checkpoint.coverage.gaps).toEqual([{ code: "historical_events_not_read", through: "1" }]);
        db.prepare("INSERT INTO events(seq,type,payload) VALUES (?, 'node.stopped', 'private')").run(9007199254740993n);
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(checkpoint.page.nextCursor) }, time);
        expect(must(next.rows[0])["seq"]).toBe("9007199254740993");
        expect(next.page.lastScanned).toBe("9007199254740993");
        expect(next.source.sequenceSpaceId).toBeNull();
        expect(next.coverage.historyCompleteness).toBe("unknown");
    });
    it("bounds a large sparse source before filtering and advances on no matches", () => {
        const db = fixture();
        events(db, 5000, 1, 3);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { start: "retained", nodeId: "node-b" }, time);
        expect(first.rows).toEqual([]);
        expect(first.page).toMatchObject({ fetched: 128, scanned: 128, filtered: 128, lastScanned: "382", through: "14998", hasMore: true });
        expect(first.coverage.gapDetailsTruncated).toBe(true);
        expect(first.coverage.gaps).toHaveLength(32);
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(first.page.nextCursor), nodeId: "node-b" }, time);
        expect(next.page).toMatchObject({ fetched: 128, scanned: 128, lastScanned: "766", through: "14998" });
    });
    it("keeps a fixed window under new writes and opens the next only when complete", () => {
        const db = fixture();
        events(db, 3);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { start: "retained", limit: "2" }, time);
        events(db, 1, 4);
        const second = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(first.page.nextCursor) }, time);
        expect(second.rows.map(row => row["seq"])).toEqual(["3"]);
        expect(second.page).toMatchObject({ through: "3", retainedHighWatermark: "4", hasMore: false });
        const third = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(second.page.nextCursor) }, time);
        expect(third.rows.map(row => row["seq"])).toEqual(["4"]);
    });
    it("names boot changes and watermark regressions without advancing the old checkpoint", () => {
        const db = fixture();
        events(db, 3);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { start: "retained", limit: "1" }, time);
        const reboot = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), { ...source, bootEpoch: "boot-new" }, "events", { cursor: must(first.page.nextCursor) }, time);
        expect(reboot.rows).toEqual([]);
        expect(reboot.page).toMatchObject({ lastScanned: "1", through: "3", nextCursor: null });
        expect(reboot.page.restartCursor).toEqual(expect.any(String));
        expect(reboot.coverage).toMatchObject({ status: "unavailable", gaps: [{ code: "boot_boundary_history_unverified" }] });
        db.exec("DELETE FROM events WHERE seq > 1");
        const regressed = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(first.page.nextCursor) }, time);
        expect(must(regressed.coverage.gaps[0]).code).toBe("watermark_regression_history_unverified");
        expect(regressed.rows).toEqual([]);
    });
    it("does not loop or cross the fixed watermark when the old window disappears", () => {
        const db = fixture();
        events(db, 4);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { start: "retained", limit: "1" }, time);
        db.exec("DELETE FROM events");
        events(db, 1, 10);
        const lost = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(first.page.nextCursor) }, time);
        expect(lost.page).toMatchObject({ lastScanned: "4", through: "4", scanned: 0, hasMore: false });
        expect(lost.coverage.gaps).toContainEqual({ code: "before_retained_floor", from: "2", through: "4" });
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { cursor: must(lost.page.nextCursor) }, time);
        expect(next.rows.map(row => row["seq"])).toEqual(["10"]);
    });
    it("merges active/archive IDs across a move without replaying or losing records", () => {
        const db = fixture();
        transitions(db, 300);
        archive(db, 0, 100);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { start: "retained" }, time);
        expect(first.rows.map(row => row["transitionId"])).toEqual(Array.from({ length: 128 }, (_, i) => String(i + 1)));
        expect(first.page.fetched).toBe(228);
        archive(db, 100, 250);
        const second = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { cursor: must(first.page.nextCursor) }, time);
        expect(second.rows.map(row => row["transitionId"])).toEqual(Array.from({ length: 128 }, (_, i) => String(i + 129)));
        expect(second.page.fetched).toBeLessThanOrEqual(256);
        const third = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { cursor: must(second.page.nextCursor) }, time);
        expect(third.rows.map(row => row["transitionId"])).toEqual(Array.from({ length: 44 }, (_, i) => String(i + 257)));
        expect(third.page.hasMore).toBe(false);
        expect(first.rows[0]).toMatchObject({ qitemId: "q-a", state: "pending", actorSession: "seat@rig", identityProvenance: null, closureTarget: null });
    });
    it("deduplicates equal projections and withholds conflicting IDs with a named gap", () => {
        const db = fixture();
        transitions(db, 2);
        db.prepare(`INSERT INTO queue_transitions_archive
      (transition_id,qitem_id,ts,state,transition_note,actor_session,archived_at)
      SELECT transition_id,qitem_id,ts,state,'different private note',actor_session,? FROM queue_transitions`).run(time);
        db.exec("UPDATE queue_transitions_archive SET state = 'done' WHERE transition_id = 2");
        const page = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { start: "retained" }, time);
        expect(page.page).toMatchObject({ fetched: 4, scanned: 2, withheld: 1, returned: 1, lastScanned: "2" });
        expect(page.coverage.gaps).toContainEqual({ code: "conflicting_transition_id", id: "2" });
    });
    it("uses source caps before qitem filtering, including repeated same-state records", () => {
        const db = fixture();
        transitions(db, 300);
        const page = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { start: "retained", qitemId: "unmatched" }, time);
        expect(page.rows).toEqual([]);
        expect(page.page).toMatchObject({ scanned: 128, filtered: 128, lastScanned: "128", hasMore: true });
    });
    it("does not select payloads/notes and nulls oversized metadata before materializing it", async () => {
        const db = fixture();
        events(db, 1);
        transitions(db, 1);
        const secret = "SYNTHETIC_PRIVATE_BODY_".repeat(50000);
        db.prepare("UPDATE events SET payload = ?, node_id = ?, type = ?").run(secret, "n".repeat(257), "é".repeat(65));
        db.prepare("UPDATE queue_transitions SET transition_note = ?, actor_session = ?").run(secret, "a".repeat(513));
        const response = await app(db).request("/api/telemetry/v1/events?start=retained");
        const body = (await response.json()) as {
            rows: Record<string, unknown>[];
            coverage: { gaps: Record<string, unknown>[] };
        };
        expect(response.status).toBe(200);
        expect(body.rows[0]).toMatchObject({ nodeId: null, type: null, createdAt: time });
        expect(body.coverage.gaps).toContainEqual({ code: "oversized_field", id: "1", field: "nodeId" });
        const transition = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { start: "retained" }, time);
        expect(must(transition.rows[0])["actorSession"]).toBeNull();
        expect(JSON.stringify([body, transition])).not.toContain("SYNTHETIC_PRIVATE");
        for (const sql of [...Object.values(TELEMETRY_PAGE_SQL), ...Object.values(QUEUE_TRANSITION_TELEMETRY_SQL)])
            expect(sql).not.toMatch(/\b(payload|transition_note|SELECT\s+\*)\b/i);
        expect(db.prepare("SELECT octet_length('é') AS bytes").get()).toEqual({ bytes: 2 });
    });
    it("stops at the response cap without advancing over the unreturned next record", () => {
        const db = fixture();
        transitions(db, 128);
        db.prepare("UPDATE queue_transitions SET actor_session = ?").run("\u0001".repeat(450));
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { start: "retained" }, time);
        expect(first.page.capReason).toBe("response_byte_limit");
        expect(first.rows.length).toBeGreaterThan(1);
        expect(first.rows.length).toBeLessThan(128);
        expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(TELEMETRY_LIMITS.responseBytes);
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { cursor: must(first.page.nextCursor) }, time);
        expect(BigInt(must(must(next.rows[0])["transitionId"]))).toBe(BigInt(first.page.lastScanned) + 1n);
        db.prepare("UPDATE queue_transitions SET closure_target = ?").run("\u0002".repeat(450));
        const withheld = readTelemetryPage(new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(db)), source, "queue-transitions", { start: "retained" }, time);
        expect(withheld.rows).toEqual([]);
        expect(withheld.page).toMatchObject({ scanned: 128, withheld: 128, lastScanned: "128", hasMore: false });
        expect(must(withheld.coverage.gaps[0]).code).toBe("record_byte_limit");
    });
    it("the queue-transitions stream refuses when its port is unwired or built over another connection, before reading anything", () => {
        const db = fixture();
        transitions(db, 1);
        expect(() => readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "queue-transitions", { start: "retained" }, time)).toThrow("telemetry_queue_source_unavailable");
        expect(() => new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(fixture()))).toThrow("telemetry_queue_source_unavailable");
    });
    it("over the route, an unwired queue stream answers 503 while events still answer", async () => {
        const db = fixture();
        events(db, 1);
        const unwired = new Hono().route("/api/telemetry", telemetryRoutes({ history: () => new SqliteTelemetryHistoryFacts(db), usageSamples: () => new SqliteUsageSamples(db), piUsage: () => new SqlitePiUsage(db), source, clock: c5ClockFromIso(() => time) }));
        expect((await unwired.request("/api/telemetry/v1/queue-transitions?start=retained")).status).toBe(503);
        expect((await unwired.request("/api/telemetry/v1/events?start=retained")).status).toBe(200);
        transitions(db, 2);
        const wired = await app(db).request("/api/telemetry/v1/queue-transitions?start=retained");
        expect(wired.status).toBe(200);
        const body: unknown = await wired.json();
        expect(body).toMatchObject({ rows: [{ transitionId: "1" }, { transitionId: "2" }] });
    });
    it("returns newest 32 tenures, retaining null native binding and one fixed descending window", () => {
        const db = fixture();
        tenures(db, 35);
        tenures(db, 40, "node-b");
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a" }, time);
        expect(first.rows).toHaveLength(32);
        expect(first.rows[0]).toMatchObject({ nodeId: "node-a", generationOrdinal: "35", generationUuid: "uuid-node-a-35", nativeSessionIdAtBoot: null, bootAt: time });
        expect(first.page).toMatchObject({ through: "35", lastScanned: "4", hasMore: true });
        db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('new','node-a',36,'new-uuid','handover')").run();
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a", cursor: must(first.page.nextCursor) }, time);
        expect(next.rows.map(row => row["generationOrdinal"])).toEqual(["3", "2", "1"]);
        expect(next.page.nextCursor).toBeNull();
        db.exec("DELETE FROM nodes WHERE id = 'node-a'");
        const empty = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a" }, time);
        expect(empty.rows).toEqual([]);
        expect(must(empty.coverage.gaps[0]).code).toBe("tenure_history_unavailable");
    });
    it.each([0, 2, 3])("retains the observed tenure floor when %i oldest ordinals disappear", (removed) => {
        const db = fixture();
        tenures(db, 35);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a" }, time);
        expect(first.coverage.retainedMinimum).toBe("1");
        expect(first.page.lastScanned).toBe("4");
        db.prepare("DELETE FROM occupant_tenures WHERE generation_ordinal <= ?").run(removed);
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a", cursor: must(first.page.nextCursor) }, time);
        expect(next.rows.map(row => row["generationOrdinal"])).toEqual([3, 2, 1].filter(n => n > removed).map(String));
        expect(next.page.hasMore).toBe(false);
        if (removed) {
            expect(next.coverage.status).toBe("partial");
            expect(next.coverage.gaps).toContainEqual({ code: "tenure_floor_history_unavailable", from: "1", through: String(removed) });
        } else expect(next.coverage.gapCount).toBe(0);
    });
    it("does not invent lost tenure history below the first observed retained floor", () => {
        const db = fixture();
        tenures(db, 35);
        db.exec("DELETE FROM occupant_tenures WHERE generation_ordinal < 3");
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a" }, time);
        expect(first.coverage.retainedMinimum).toBe("3");
        const next = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "tenures", { nodeId: "node-a", cursor: must(first.page.nextCursor) }, time);
        expect(next.rows.map(row => row["generationOrdinal"])).toEqual(["3"]);
        expect(next.coverage.gapCount).toBe(0);
        expect(next.coverage.historyCompleteness).toBe("unknown");
    });
    it("matches the collector metadata contract without deriving semantic state from event kind", async () => {
        const db = fixture();
        events(db, 1);
        tenures(db, 1);
        const eventResponse = await app(db).request("/api/telemetry/v1/events?start=retained");
        const tenureResponse = await app(db).request("/api/telemetry/v1/nodes/node-a/tenures");
        const eventPayload = (await eventResponse.json()) as {
            rows: { seq: string; rigId: string; nodeId: string; type: string; createdAt: string }[];
        };
        const tenurePayload = (await tenureResponse.json()) as {
            rows: { nodeId: string; generationOrdinal: string; generationUuid: string; kind: string; nativeSessionIdAtBoot: string | null; bootAt: string }[];
        };
        const event = must(eventPayload.rows[0]);
        const tenure = must(tenurePayload.rows[0]);
        // The consumer's snake_case mapping; no current-node/name/native join and no payload read.
        expect({ seq: event.seq, rig_id: event.rigId, node_id: event.nodeId, type: event.type, created_at: event.createdAt, state: "unknown" })
            .toEqual({ seq: "1", rig_id: "rig-a", node_id: "node-a", type: "node.started", created_at: time, state: "unknown" });
        expect({ node_id: tenure.nodeId, generation_ordinal: tenure.generationOrdinal, generation_uuid: tenure.generationUuid, kind: tenure.kind, native_session_id_at_boot: tenure.nativeSessionIdAtBoot, boot_at: tenure.bootAt })
            .toEqual({ node_id: "node-a", generation_ordinal: "1", generation_uuid: "uuid-node-a-1", kind: "fresh", native_session_id_at_boot: null, boot_at: time });
    });
    it("uses indexed key ranges for the actual page SQL, without temp sorting or filter scans", () => {
        const db = fixture();
        events(db, 5000, 1, 7);
        transitions(db, 5000);
        archive(db, 0, 2500);
        tenures(db, 200);
        const queries = [
            [TELEMETRY_PAGE_SQL.events, [0n, 999999n, 128], /SEARCH events USING INTEGER PRIMARY KEY/],
            [QUEUE_TRANSITION_TELEMETRY_SQL.active, [0n, 999999n, 128], /SEARCH queue_transitions USING INTEGER PRIMARY KEY/],
            [QUEUE_TRANSITION_TELEMETRY_SQL.archive, [0n, 999999n, 128], /SEARCH queue_transitions_archive USING INTEGER PRIMARY KEY/],
            [TELEMETRY_PAGE_SQL.tenures, ["node-a", 201n, 200n, 128], /SEARCH occupant_tenures USING INDEX sqlite_autoindex_occupant_tenures_3/],
        ] as const;
        for (const [sql, args, expected] of queries) {
            const details = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as {
                detail: string;
            }[]).map(row => row.detail).join("\n");
            expect(details).toMatch(expected);
            expect(details).not.toMatch(/TEMP B-TREE|SCAN /);
        }
    });
    it("returns named input and source errors instead of an empty successful page", async () => {
        const db = fixture();
        events(db, 2);
        const first = readTelemetryPage(new SqliteTelemetryHistoryFacts(db), source, "events", { start: "retained", limit: "1" }, time);
        if (first.page.nextCursor === null) throw new Error("expected a cursor for the remaining event");
        for (const query of ["cursor=bad", "limit=129", "limit=0", "limit=1.5", "start=all", `cursor=${first.page.nextCursor}&nodeId=other`, "cursor=" + "a".repeat(2049)]) {
            const response = await app(db).request(`/api/telemetry/v1/events?${query}`);
            expect(response.status).toBe(400);
            expect(((await response.json()) as { code: string }).code).toBe("telemetry_invalid_request");
        }
        db.exec("DROP TABLE events");
        const broken = await app(db).request("/api/telemetry/v1/events");
        expect(broken.status).toBe(503);
        expect(await broken.json()).toEqual({ code: "telemetry_read_unavailable", error: "Telemetry history could not be read.", coverage: { status: "unavailable", historyCompleteness: "unknown" } });
    });
    it("S17 AST census & pure in-memory queueTransitions: domain/finite-telemetry.ts carries zero sharesQueueSnapshot and reads queue-transitions through TelemetryHistoryFacts.queueTransitions", () => {
        const domainPath = resolve(import.meta.dirname, "../src/domain/finite-telemetry.ts");
        const sf = ts.createSourceFile(domainPath, readFileSync(domainPath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const identifiers: Set<string> = new Set();
        const visit = (node: ts.Node): void => {
            if (ts.isIdentifier(node)) identifiers.add(node.text);
            ts.forEachChild(node, visit);
        };
        visit(sf);
        expect(identifiers.has("sharesQueueSnapshot")).toBe(false);

        const memoryFacts: TelemetryHistoryFacts = {
            inSnapshot: <T>(read: () => T) => read(),
            bounds: () => ({ low: null, high: "0" }),
            eventPage: () => [],
            tenurePage: () => [],
            queueTransitions: {
                bounds: (table) => (table === "active" ? { low: "1", high: "1" } : { low: null, high: "0" }),
                page: (table) => (table === "active" ? [{
                    _id: "1",
                    qitemId: "q-mem",
                    state: "pending",
                    actorSession: "seat@rig",
                    closureReason: null,
                    closureTarget: null,
                    identityProvenance: null,
                    originalTimestamp: time,
                }] : []),
            },
        };
        const page = readTelemetryPage(memoryFacts, source, "queue-transitions", { start: "retained" }, time);
        expect(page.rows).toHaveLength(1);
        expect(page.rows[0]).toMatchObject({ transitionId: "1", qitemId: "q-mem", state: "pending" });

        // Adapter refuses mismatched SQLite handle AND unknown non-SQLite instance at construction with verbatim error text.
        const db = fixture();
        const other = fixture();
        expect(() => new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(other))).toThrow("telemetry_queue_source_unavailable");
        expect(() => new SqliteTelemetryHistoryFacts(db, memoryFacts.queueTransitions)).toThrow("telemetry_queue_source_unavailable");
    });
});
