import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("activity startup uses the composition root's inventory facts", () => {
  const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(startup).toContain("Object.assign(deps, { seatInventoryFacts })");
  expect(index).toContain("deps.seatActivityService?.start(deps.seatInventoryFacts)");
  expect(index).not.toContain("new SqliteSeatInventoryFacts(");
});

it("activity sampling holds no SQLite or seat SQL", () => {
  const source = readFileSync(new URL("../src/domain/seat-activity-service.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/from\s+["']better-sqlite3["']/);
  expect(source).not.toMatch(/SELECT\s+s\.session_name/);
});

it("the sampling adapter preserves the complete former query rows", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { SqliteSeatInventoryFacts } = await import("../src/adapters/sqlite-seat-inventory-facts.js");
  const { SqliteSeatReader } = await import("../src/adapters/sqlite-seat-reader.js");
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE nodes (id TEXT PRIMARY KEY, runtime TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT);
      CREATE TABLE bindings (node_id TEXT, attachment_type TEXT);
      INSERT INTO nodes VALUES ('n1','claude-code'),('n2','codex'),('n3',NULL),('n4','terminal'),('n5','codex'),('n6','codex');
      INSERT INTO sessions VALUES
        ('01','n1','old@r','running'),('02','n1','new@r','running'),
        ('03','n2','hc@r','running'),('04','n3','ext@r','running'),
        ('05','n4','stopped@r','exited'),('06','n5',NULL,'running'),
        ('07','n6','old-still-running@r','running'),('08','n6','new-stopped@r','exited');
      INSERT INTO bindings VALUES ('n2','hc'),('n3','external_cli'),('n4','tmux');
    `);
    const old = db.prepare(`
      SELECT s.session_name as sessionName, n.id as nodeId, n.runtime as runtime,
        COALESCE(b.attachment_type, 'tmux') as attachmentType
      FROM nodes n JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.status = 'running' AND s.session_name IS NOT NULL
    `).all();
    const rows = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)).activitySamplingSeats();
    expect(rows).toEqual(old);
    expect(rows).toEqual([
      { nodeId: "n1", sessionName: "new@r", runtime: "claude-code", attachmentType: "tmux" },
      { nodeId: "n2", sessionName: "hc@r", runtime: "codex", attachmentType: "hc" },
      { nodeId: "n3", sessionName: "ext@r", runtime: null, attachmentType: "external_cli" },
    ]);
  } finally { db.close(); }
});
