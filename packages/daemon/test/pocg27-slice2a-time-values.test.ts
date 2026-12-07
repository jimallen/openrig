import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { computeClosureRequiredAt } from "../src/domain/hot-potato-enforcer.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { seatInputPoint } from "../src/domain/seat-messaging/input-point.js";
import { InvalidTimeValueError, instantOf, parseInstant } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readPortMethod(relPath: string, interfaceName: string, methodName: string): {
  params: Record<string, string>;
  returnType: string;
} {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: { params: Record<string, string>; returnType: string } | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name) && member.name.text === methodName) {
          const params: Record<string, string> = {};
          for (const p of member.parameters) {
            if (ts.isIdentifier(p.name) && p.type) params[p.name.text] = p.type.getText(sf);
          }
          found = { params, returnType: member.type ? member.type.getText(sf) : "" };
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${methodName} not found in ${relPath}`);
  return found;
}

describe("workspaces-pocg.27 Slice 2a: QueueItems & RigEventLog time value objects", () => {
  it("pins all 7 port time parameters and return types to Instant / StoredTime", () => {
    const queueItems = "../src/domain/queue-items.ts";
    expect(readPortMethod(queueItems, "QueueItems", "retargetBlocker").params["updatedAt"]).toBe("Instant");
    expect(readPortMethod(queueItems, "QueueItems", "resumeBlockedItem").params["updatedAt"]).toBe("Instant");
    expect(readPortMethod(queueItems, "QueueItems", "recordHandoff").params["updatedAt"]).toBe("Instant");
    expect(readPortMethod(queueItems, "QueueItems", "recordClaim").params["closureRequiredAt"]).toBe("Instant | null");
    expect(readPortMethod(queueItems, "QueueItems", "nodeHandoverAt").returnType).toBe("StoredTime | null");

    const rigEventLog = "../src/domain/rig-event-log.ts";
    expect(readPortMethod(rigEventLog, "RigEventLog", "hasAgentBoundarySince").params["since"]).toBe("Instant");
    expect(readPortMethod(rigEventLog, "RigEventLog", "hasAgentActivityOfKindsSince").params["since"]).toBe("Instant");
  });

  it("negative controls: parseInstant and instantOf reject missing, unparseable, non-canonical, and invalid times", () => {
    for (const bad of ["", "not-a-date", "2026-05-04T10:04:00Z", "2026-05-04 10:04:00", "2026-05-04T12:04:00+02:00"]) {
      expect(() => parseInstant(bad), bad).toThrow(InvalidTimeValueError);
    }
    expect(() => instantOf(new Date(Number.NaN))).toThrow(InvalidTimeValueError);
  });

  it("SqliteQueueItems.nodeHandoverAt returns StoredTime | null across null, canonical, non-canonical, and damaged rows", () => {
    const db = createDb();
    opened.push(db);
    db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, handover_at TEXT);`);
    const insert = db.prepare("INSERT INTO nodes (id, handover_at) VALUES (?, ?)");
    insert.run("n-null", null);
    insert.run("n-canon", "2026-05-04T10:04:00.250Z");
    insert.run("n-noms", "2026-05-04T10:04:00Z");
    insert.run("n-sqlite", "2026-05-04 10:04:00");
    insert.run("n-empty", "");
    insert.run("n-bad", "not-a-date");
    insert.run("n-offset", "2026-05-04T12:04:00+02:00");

    const items = new SqliteQueueItems(db);
    expect(items.nodeHandoverAt(nodeId("n-missing"))).toBeNull();
    expect(items.nodeHandoverAt(nodeId("n-null"))).toBeNull();
    expect(items.nodeHandoverAt(nodeId("n-canon"))).toEqual({
      at: parseInstant("2026-05-04T10:04:00.250Z"),
      text: "2026-05-04T10:04:00.250Z",
    });
    expect(items.nodeHandoverAt(nodeId("n-noms"))).toEqual({
      at: parseInstant("2026-05-04T10:04:00.000Z"),
      text: "2026-05-04T10:04:00Z",
    });
    expect(items.nodeHandoverAt(nodeId("n-sqlite"))).toEqual({
      at: parseInstant("2026-05-04T10:04:00.000Z"),
      text: "2026-05-04 10:04:00",
    });
    expect(items.nodeHandoverAt(nodeId("n-empty"))).toEqual({ at: null, text: "" });
    expect(items.nodeHandoverAt(nodeId("n-bad"))).toEqual({ at: null, text: "not-a-date" });
    expect(items.nodeHandoverAt(nodeId("n-offset"))).toEqual({ at: null, text: "2026-05-04T12:04:00+02:00" });
  });

  it("computeClosureRequiredAt returns byte-identical canonical Instant and throws InvalidTimeValueError on invalid claimedAt", () => {
    const claimed = parseInstant("2026-05-04T10:00:00.250Z");
    expect(computeClosureRequiredAt(claimed, "fast")).toBe("2026-05-04T10:30:00.250Z");
    expect(computeClosureRequiredAt(claimed, null)).toBeNull();
    expect(computeClosureRequiredAt(claimed, "unknown-tier")).toBeNull();

    let caught: unknown;
    try {
      computeClosureRequiredAt("not-a-date", "fast");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InvalidTimeValueError);
    if (caught instanceof InvalidTimeValueError) {
      expect(caught.code).toBe("invalid_time_value");
    }
  });

  it("SqliteQueueItems write ports persist canonical Instants byte-identically", () => {
    const db = createDb();
    opened.push(db);
    db.exec(`CREATE TABLE queue_items (
      qitem_id TEXT, state TEXT, ts_updated TEXT, claimed_at TEXT, closure_required_at TEXT,
      blocked_on TEXT, handed_off_to TEXT, closure_reason TEXT, closure_target TEXT
    );
    INSERT INTO queue_items (qitem_id, state, ts_updated, blocked_on) VALUES
      ('q-claim', 'pending', '2026-05-04T09:00:00.000Z', NULL),
      ('q-handoff', 'pending', '2026-05-04T09:00:00.000Z', NULL),
      ('q-retarget', 'blocked', '2026-05-04T09:00:00.000Z', 'q-old'),
      ('q-resume', 'blocked', '2026-05-04T09:00:00.000Z', 'q-old');`);
    const items = new SqliteQueueItems(db);
    const tClaim = parseInstant("2026-05-04T10:00:00.123Z");
    const tDeadline = parseInstant("2026-05-04T10:30:00.123Z");
    const tHandoff = parseInstant("2026-05-04T10:05:00.456Z");
    const tRetarget = parseInstant("2026-05-04T10:06:00.789Z");
    const tResume = parseInstant("2026-05-04T10:07:00.321Z");

    items.recordClaim(qitemId("q-claim"), tClaim, tDeadline, () => null);
    items.recordHandoff(qitemId("q-handoff"), "handed-off", tHandoff, "dest@rig", "dest@rig");
    items.retargetBlocker(qitemId("q-retarget"), qitemId("q-next"), tRetarget);
    items.resumeBlockedItem(qitemId("q-resume"), tResume);

    expect(db.prepare("SELECT ts_updated, claimed_at, closure_required_at FROM queue_items WHERE qitem_id = 'q-claim'").get())
      .toEqual({ ts_updated: tClaim, claimed_at: tClaim, closure_required_at: tDeadline });
    expect(db.prepare("SELECT state, ts_updated, handed_off_to, closure_target FROM queue_items WHERE qitem_id = 'q-handoff'").get())
      .toEqual({ state: "handed-off", ts_updated: tHandoff, handed_off_to: "dest@rig", closure_target: "dest@rig" });
    expect(db.prepare("SELECT blocked_on, ts_updated FROM queue_items WHERE qitem_id = 'q-retarget'").get())
      .toEqual({ blocked_on: "q-next", ts_updated: tRetarget });
    expect(db.prepare("SELECT state, blocked_on, ts_updated FROM queue_items WHERE qitem_id = 'q-resume'").get())
      .toEqual({ state: "pending", blocked_on: null, ts_updated: tResume });
  });

  it("SqliteRigEventLog and seatInputPoint preserve canonical Instant boundary queries and fail closed to unknown on NaN sinceMs", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("qa-s2a");
    const node = rigs.addNode(rig.id, logicalId("worker"), { runtime: "claude-code" });
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'agent.activity', ?, ?)")
      .run(rig.id, node.id, JSON.stringify({ activity: { rawEvent: "Stop", state: "idle", eventAt: "2026-05-04T10:05:00.000Z" } }), "2026-05-04T10:05:00.000Z");

    const log = new SqliteRigEventLog(db);
    expect(log.hasAgentBoundarySince(node.id, parseInstant("2026-05-04T10:04:59.999Z"))).toBe(true);
    expect(log.hasAgentBoundarySince(node.id, parseInstant("2026-05-04T10:05:00.000Z"))).toBe(false);
    expect(log.hasAgentActivityOfKindsSince(node.id, ["Stop"], parseInstant("2026-05-04T10:04:59.999Z"))).toBe(true);
    expect(log.hasAgentActivityOfKindsSince(node.id, ["Stop"], parseInstant("2026-05-04T10:05:00.000Z"))).toBe(false);

    expect(seatInputPoint(log, node.id, Date.parse("2026-05-04T10:04:59.999Z"))).toBe("passed");
    expect(seatInputPoint(log, node.id, Number.NaN)).toBe("unknown");
    expect(seatInputPoint(log, node.id, Number.POSITIVE_INFINITY)).toBe("unknown");
  });
});
