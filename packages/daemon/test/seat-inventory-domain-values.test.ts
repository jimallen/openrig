import { readFileSync } from "node:fs";
import { seatAttachCommand } from "../src/adapters/tmux-server.js";
import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatInventoryService } from "../src/domain/node-inventory.js";
import { rigId } from "../src/domain/rig-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

function fixture() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.exec(`
    INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('rig-1', 'demo', '2020-01-01 00:00:00', '2020-01-01 00:00:00');
    INSERT INTO nodes (id, rig_id, logical_id, role, runtime, model, cwd, created_at)
      VALUES ('n1', 'rig-1', 'dev.one', 'worker', 'codex', 'model-a', '/project', '2020-01-01 00:00:01'),
             ('n2', 'rig-1', 'dev.two', 'worker', 'terminal', NULL, '/project/two', '2020-01-01 00:00:02');
    INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at, resume_token)
      VALUES ('s1', 'n1', 'dev-one@demo', 'running', 'ready', '2020-01-01 00:00:03', 'resume-a');
    INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane, terminal_address, updated_at)
      VALUES ('b1', 'n1', 'hc', 'dev-one@demo', NULL, 't7', '2020-01-01 00:00:04');
    INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES ('e1', 'rig-1', 'n1', 'n2', 'reviews');
    INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('rig-1', 'n1', 'node.held', '{"reason":"wait"}', '2020-01-01 00:00:05');
    INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime)
      VALUES ('n1', '[]', '[]', '[]', 'codex');
  `);
  const facts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
  return { db, facts, inventory: new SeatInventoryService({ attachCommand: seatAttachCommand, facts }) };
}

it("seatRows answers domain-shaped values with no column names", () => {
  const { db, facts } = fixture();
  try {
    const rows = facts.seatRows({ rig: rigId("rig-1") });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ nodeId: "n1", rigId: "rig-1", logicalId: "dev.one" });
    expect(Object.keys(must(rows[0])).filter((key) => key.includes("_"))).toEqual([]);
  } finally { db.close(); }
});

it("the other fact families expose named seat values rather than SQLite columns", () => {
  const { db, facts } = fixture();
  try {
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, NULL, 'restore.started', '{}', '2020-01-01 00:00:06')").run("rig-1");
    db.prepare("UPDATE sessions SET intentionally_stopped = 1, code_mode = 1 WHERE id = 's1'").run();
    const seat = must(facts.seatRows({ rig: rigId("rig-1") })[0]);
    expect(seat).toMatchObject({ nodeId: "n1", sessionName: "dev-one@demo", bindingTerminalAddress: "t7", intentionallyStopped: true, sessionCodeMode: true });
    expect(facts.restoreEvents(rigId("rig-1"))[0]).toMatchObject({ rigId: "rig-1", nodeId: null, type: "restore.started" });
    expect(facts.startupContext(nodeId("n1"))).toMatchObject({ nodeId: "n1", projectionEntriesJson: "[]", resolvedFilesJson: "[]", startupActionsJson: "[]" });
    expect(facts.seatRecordColumns(nodeId("n1"))).toMatchObject({ packageRefs: null, sessionSourceJson: null });
    expect(facts.recentEvents(nodeId("n1"), 20)[0]).toMatchObject({ rigId: "rig-1", nodeId: "n1", createdAt: { text: "2020-01-01 00:00:05" } });
    expect(facts.edgesOf(rigId("rig-1"), nodeId("n1"))[0]).toEqual({ kind: "reviews", sourceId: "n1", targetId: "n2", srcLogical: "dev.one", tgtLogical: "dev.two" });
    for (const value of [seat, facts.restoreEvents()[0], facts.startupContext(nodeId("n1")), facts.seatRecordColumns(nodeId("n1")), facts.recentEvents(nodeId("n1"), 20)[0], facts.edgesOf(rigId("rig-1"), nodeId("n1"))[0]]) {
      expect(Object.keys(must(value)).filter((key) => key.includes("_"))).toEqual([]);
    }
  } finally { db.close(); }
});

it("the public inventory list and detail remain byte-identical to the base fixture", () => {
  const { db, inventory } = fixture();
  try {
    const list = inventory.ofRig(rigId("rig-1"));
    const detail = inventory.detail(rigId("rig-1"), logicalId("dev.one"));
    expect(list.map((seat) => seat.personaRelease)).toEqual(list.map(() => ({ state: "unknown", reason: "persona release assessment unavailable" })));
    expect(detail?.personaRelease).toEqual({ state: "unknown", reason: "persona release assessment unavailable" });
    expect(list.map((seat) => seat.conversationSize)).toEqual(list.map(() => ({ state: "unknown", reason: "not measured" })));
    expect(detail?.conversationSize).toEqual({ state: "unknown", reason: "not measured" });
    // workspaces-vf4pb.1: dev.one is a running codex seat with no declaration (default-on) whose session recorded no Code Mode: drifted.
    // dev.two has no running session: not applicable. The no-drift value is pinned in its own test below.
    const drifted = { state: "drifted", declared: true, launched: false, declarationSource: "default", reason: "Code Mode drift: seat expects Code Mode ON (default), but live session launched WITHOUT Code Mode" };
    expect(list.map((seat) => seat.codeModeDrift)).toEqual([drifted, { state: "not_applicable", reason: "seat is not running" }]);
    expect(detail?.codeModeDrift).toEqual(drifted);
    // The added fields have their own assertions; all pre-existing bytes remain pinned.
    const stripPersona = (seat: object) => Object.fromEntries(Object.entries(seat).filter(([key]) => key !== "personaRelease" && key !== "conversationSize" && key !== "codeModeDrift"));
    const actual = JSON.stringify({ list: list.map(stripPersona), detail: detail ? stripPersona(detail) : detail });
    expect(actual).toBe(readFileSync("test/fixtures/seat-inventory-0kpl-base.json", "utf8").trimEnd());
  } finally { db.close(); }
});

it("workspaces-vf4pb.1: a running seat whose session launched in its declared Code Mode reads aligned in the list and the detail", () => {
  const { db, inventory } = fixture();
  try {
    db.prepare("UPDATE sessions SET code_mode = 1 WHERE id = 's1'").run();
    const aligned = { state: "aligned", declared: true, launched: true, declarationSource: "default" };
    expect(must(inventory.ofRig(rigId("rig-1"))[0]).codeModeDrift).toEqual(aligned);
    expect(inventory.detail(rigId("rig-1"), logicalId("dev.one"))?.codeModeDrift).toEqual(aligned);
    db.prepare("UPDATE nodes SET code_mode = 0 WHERE id = 'n1'").run();
    db.prepare("UPDATE sessions SET code_mode = NULL WHERE id = 's1'").run();
    expect(must(inventory.ofRig(rigId("rig-1"))[0]).codeModeDrift).toEqual({ state: "aligned", declared: false, launched: false, declarationSource: "explicit" });
  } finally { db.close(); }
});

it("preserves unreadable stored timestamps in inventory output", () => {
  const { db, facts, inventory } = fixture();
  try {
    db.prepare("UPDATE nodes SET handover_at = 'damaged-handover' WHERE id = 'n1'").run();
    db.prepare("UPDATE events SET created_at = 'damaged-event' WHERE node_id = 'n1'").run();
    expect(must(facts.seatRows({ rig: rigId("rig-1") })[0]).handoverAt).toEqual({ at: null, text: "damaged-handover" });
    expect(must(facts.recentEvents(nodeId("n1"), 20)[0]).createdAt).toEqual({ at: null, text: "damaged-event" });
    const detail = inventory.detail(rigId("rig-1"), logicalId("dev.one"));
    expect(JSON.stringify(detail)).toContain('"handoverAt":"damaged-handover"');
    expect(JSON.stringify(detail)).toContain('"createdAt":"damaged-event"');
  } finally { db.close(); }
});

it("refuses an unsafe stored event sequence in inventory facts", () => {
  const { db, facts } = fixture();
  try {
    db.prepare("INSERT INTO events(seq,rig_id,node_id,type,payload) VALUES (?, 'rig-1', 'n1', 'node.held', '{}')").run(9007199254740993n);
    expect(() => facts.latestHeldEvent(nodeId("n1"))).toThrow("stored_numeric_unavailable");
    expect(() => facts.recentEvents(nodeId("n1"), 20)).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});
