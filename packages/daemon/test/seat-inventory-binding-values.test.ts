import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { nodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) must(opened.pop()).close(); });

function bindingFacts(withTerminal: boolean) {
  const db = createDb();
  opened.push(db);
  db.exec(`CREATE TABLE bindings (id TEXT, node_id TEXT, attachment_type TEXT, tmux_session TEXT, tmux_window TEXT, tmux_pane TEXT, external_session_name TEXT, updated_at TEXT${withTerminal ? ", terminal_address TEXT" : ""})`);
  return { db, facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)) };
}

describe("seat inventory binding values", () => {
  it("returns a seat value with every field, and no database column names", () => {
    const { db, facts } = bindingFacts(true);
    db.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("b1", "n1", "hc", "dev@rig", "w", "%1", "ext@rig", "time", "t7");
    expect(facts.binding(nodeId("n1"))).toEqual({ id: "b1", nodeId: "n1", attachmentType: "hc", tmuxSession: "dev@rig", tmuxWindow: "w", tmuxPane: "%1", terminalAddress: "t7", externalSessionName: "ext@rig", updatedAt: "time" });
    expect(facts.binding(nodeId("missing"))).toBeNull();
  });
  it("normalizes missing pre-121 terminal address and null attachment to domain defaults", () => {
    const { db, facts } = bindingFacts(false);
    db.prepare("INSERT INTO bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("b2", "n2", null, null, null, null, null, "old");
    expect(facts.binding(nodeId("n2"))).toEqual({ id: "b2", nodeId: "n2", attachmentType: "tmux", tmuxSession: null, tmuxWindow: null, tmuxPane: null, terminalAddress: null, externalSessionName: null, updatedAt: "old" });
  });
});
