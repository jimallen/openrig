import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteChatMessages } from "../src/adapters/sqlite-chat-messages.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MissionControlAuditBrowse } from "../src/domain/mission-control/audit-browse.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { timeTextOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readInterfaceProp(relPath: string, interfaceName: string, propName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === propName && member.type) {
          found = member.type.getText(sf);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${propName} not found in ${relPath}`);
  return found;
}

function countIdentifierCalls(relPath: string, calleeName: string): number {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === calleeName) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

describe("workspaces-pocg.27 Slice 6: Query Bounds (Chat, Stream, Audit Browse)", () => {
  it("pins all 5 Slice 6 query-bound fields to TimeText and verifies route boundary minting", () => {
    expect(readInterfaceProp("../src/domain/chat-repository.ts", "HistoryOptions", "since")).toBe("TimeText | undefined");
    expect(readInterfaceProp("../src/domain/stream-store.ts", "StreamListOptions", "since")).toBe("TimeText | undefined");
    expect(readInterfaceProp("../src/domain/stream-store.ts", "StreamListOptions", "until")).toBe("TimeText | undefined");
    expect(readInterfaceProp("../src/domain/mission-control/audit-browse.ts", "AuditQueryInput", "since")).toBe("TimeText | undefined");
    expect(readInterfaceProp("../src/domain/mission-control/audit-browse.ts", "AuditQueryInput", "until")).toBe("TimeText | undefined");

    expect(countIdentifierCalls("../src/routes/chat.ts", "timeTextOf")).toBeGreaterThanOrEqual(1);
    expect(countIdentifierCalls("../src/routes/stream.ts", "timeTextOf")).toBeGreaterThanOrEqual(2);
    expect(countIdentifierCalls("../src/routes/mission-control.ts", "timeTextOf")).toBeGreaterThanOrEqual(2);
  });

  it("SqliteChatMessages.history preserves julianday filtering across canonical ISO, no-ms, UTC offset, SQLite UTC, empty, and unparseable since", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig1')").run();
    const chat = new SqliteChatMessages(db);
    const rid = mintRigId("rig-1");

    const m1 = chat.send(rid, "alice", "early");
    const m2 = chat.send(rid, "alice", "late");
    db.prepare("UPDATE chat_messages SET created_at = ? WHERE id = ?").run("2026-09-30 10:00:00", m1.id);
    db.prepare("UPDATE chat_messages SET created_at = ? WHERE id = ?").run("2026-09-30 12:00:00", m2.id);

    expect(chat.history(rid, { since: timeTextOf("2026-09-30T11:00:00.000Z") }).map((m) => m.body)).toEqual(["late"]);
    expect(chat.history(rid, { since: timeTextOf("2026-09-30T11:00:00Z") }).map((m) => m.body)).toEqual(["late"]);
    expect(chat.history(rid, { since: timeTextOf("2026-09-30T13:00:00+02:00") }).map((m) => m.body)).toEqual(["late"]);
    expect(chat.history(rid, { since: timeTextOf("2026-09-30 11:00:00") }).map((m) => m.body)).toEqual(["late"]);
    expect(chat.history(rid, { since: timeTextOf("") }).map((m) => m.body)).toEqual(["early", "late"]);
    expect(chat.history(rid, { since: timeTextOf("not-a-date") }).map((m) => m.body)).toEqual([]);
  });

  it("StreamStore.list preserves exact since/until filtering across canonical ISO, empty, and raw non-canonical text bounds", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const store = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);

    store.emit({ streamItemId: "s-1", sourceSession: "a@rig", body: "one" });
    store.emit({ streamItemId: "s-2", sourceSession: "a@rig", body: "two" });
    store.emit({ streamItemId: "s-3", sourceSession: "a@rig", body: "three" });
    db.prepare("UPDATE stream_items SET ts_emitted = ? WHERE stream_item_id = ?").run("2026-08-03T09:00:00.000Z", "s-1");
    db.prepare("UPDATE stream_items SET ts_emitted = ? WHERE stream_item_id = ?").run("2026-08-03T10:00:00.000Z", "s-2");
    db.prepare("UPDATE stream_items SET ts_emitted = ? WHERE stream_item_id = ?").run("2026-08-03T11:00:00.000Z", "s-3");

    expect(store.list({ since: timeTextOf("2026-08-03T09:30:00.000Z"), until: timeTextOf("2026-08-03T10:30:00.000Z") }).map((i) => i.streamItemId)).toEqual(["s-2"]);
    expect(store.list({ since: timeTextOf(""), until: timeTextOf("") }).map((i) => i.streamItemId)).toEqual(["s-1", "s-2", "s-3"]);
    expect(store.list({ since: timeTextOf("2026-08-03T09:30"), until: timeTextOf("2026-08-03T10:30") }).map((i) => i.streamItemId)).toEqual(["s-2"]);
  });

  it("MissionControlAuditBrowse.query preserves exact since/until filtering across canonical ISO, empty, and non-canonical bounds", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const audit = new MissionControlAuditBrowse(new SqliteMissionControlAuditSearch(db));

    const seedQueue = db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, '2026-05-04T00:00:00.000Z', '2026-05-04T00:00:00.000Z', 's@rig', 'd@rig', 'pending', 'x')",
    );
    seedQueue.run("q-1");
    seedQueue.run("q-2");
    seedQueue.run("q-3");

    const insert = db.prepare(
      `INSERT INTO mission_control_actions (action_id, qitem_id, action_verb, actor_session, acted_at)
       VALUES (?, ?, 'approve', 'op@rig', ?)`,
    );
    insert.run("a-1", "q-1", "2026-05-04T03:00:00.000Z");
    insert.run("a-2", "q-2", "2026-05-04T03:01:00.000Z");
    insert.run("a-3", "q-3", "2026-05-04T03:02:00.000Z");

    expect(audit.query({ since: timeTextOf("2026-05-04T03:01:00.000Z"), until: timeTextOf("2026-05-04T03:01:30.000Z") }).rows.map((r) => r.actionId)).toEqual(["a-2"]);
    expect(audit.query({ since: timeTextOf(""), until: timeTextOf("") }).rows.map((r) => r.actionId)).toEqual(["a-3", "a-2", "a-1"]);
    expect(audit.query({ since: timeTextOf("2026-05-04T03:01"), until: timeTextOf("2026-05-04T03:02") }).rows.map((r) => r.actionId)).toEqual(["a-2"]);
  });
});
