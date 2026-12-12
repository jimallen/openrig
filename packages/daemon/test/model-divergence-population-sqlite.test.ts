import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteModelDivergencePopulationReader } from "../src/adapters/sqlite-model-divergence-population-reader.js";
import { ModelDivergencePopulation } from "../src/domain/model-divergence/population.js";

// The pre-move startup SQL, kept as a parity oracle for the rule migration.
const pinnedSql = `
  SELECT n.id AS nodeId, r.id AS rigId, r.name AS rigName, n.runtime AS runtime, n.model AS pinnedModel,
         (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id AND s.status = 'running'
          ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS sessionName
    FROM nodes n JOIN rigs r ON r.id = n.rig_id
   WHERE n.model IS NOT NULL AND n.model <> ''`;
const orchSql = `
  SELECT s.session_name AS sessionName
    FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
   WHERE r.name = ? AND s.status = 'running' AND n.logical_id LIKE 'orch.%'`;

describe("model-divergence population reader parity with the original SQL", () => {
  it("preserves every measured selection and both output orders across mixed seats and sessions", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT, runtime TEXT, model TEXT);
        CREATE TABLE sessions(id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT, created_at TEXT);
        CREATE INDEX idx_sessions_node_created_id ON sessions(node_id, created_at DESC, id DESC);`);
      db.prepare("INSERT INTO rigs VALUES (?, ?)").run("r1", "demo");
      db.prepare("INSERT INTO rigs VALUES (?, ?)").run("r2", "other");
      const addSeat = db.prepare("INSERT INTO nodes VALUES (?, ?, ?, ?, ?)");
      for (const [id, rig, logical, pin] of [
        ["n1", "r1", "orch.one", "gpt"], ["n2", "r1", "ORCH.two", ""], ["n3", "r1", "build.three", " "],
        ["n4", "r1", "orch.four", null], ["n5", "r2", "orch.five", "gpt"], ["n6", "r1", "orch.six", "gpt"],
      ]) addSeat.run(id, rig, logical, "codex", pin);
      const addSession = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)");
      for (const row of [
        ["s1", "n2", "two", "running", "2026-01-01"],
        ["s2", "n1", "one-old", "running", "2026-01-01"],
        ["s3", "n1", "one-idle", "idle", "2026-01-03"],
        ["s4", "n3", "three", "running", "2026-01-01"],
        ["s5", "n1", "one-new", "running", "2026-01-02"],
        ["s6", "n4", "four", "unknown", "2026-01-01"],
        ["s7", "n5", "five", "running", "2026-01-01"],
        ["s8", "n6", "six", "exited", "2026-01-01"],
      ]) addSession.run(...row);
      const legacy = db.prepare(pinnedSql).all().filter((row): row is { nodeId: string; rigId: string; rigName: string; runtime: string | null; pinnedModel: string; sessionName: string } =>
        typeof row === "object" && row !== null && "sessionName" in row && row.sessionName !== null);
      const oldOrch = db.prepare(orchSql).all("demo").map((row) => {
        if (typeof row !== "object" || row === null || !("sessionName" in row)) throw new Error("missing sessionName");
        return row.sessionName;
      });
      const reader = new SqliteModelDivergencePopulationReader(db, () => "gen");
      const facts = reader.readRunningSessions();
      expect(facts.seats).toHaveLength(6);
      expect(facts.sessions.map((entry) => entry.status)).toEqual(["running", "running", "running", "running", "running"]);
      const actual = new ModelDivergencePopulation(reader);
      expect(actual.pinnedSeats()).toEqual(legacy.map((row) => ({ ...row, generation: "gen" })));
      expect(actual.orchestratorSeats("demo")).toEqual(oldOrch);
    } finally { db.close(); }
  });
  it("keeps seat and session facts in one snapshot when another connection changes a session", () => {
    const dir = mkdtempSync(join(tmpdir(), "divergence-snapshot-"));
    const db = new Database(join(dir, "state.db"));
    const writer = new Database(join(dir, "state.db"));
    try {
      db.pragma("journal_mode = WAL");
      db.exec(`CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT, runtime TEXT, model TEXT);
        CREATE TABLE sessions(id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT, created_at TEXT);
        INSERT INTO rigs VALUES ('r', 'demo');
        INSERT INTO nodes VALUES ('n', 'r', 'orch.lead', 'codex', 'gpt');
        INSERT INTO sessions VALUES ('s', 'n', 'seat', 'running', '2026-01-01');`);
      const prepare = db.prepare.bind(db);
      let changed = false;
      const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (!changed && sql.includes("FROM sessions s JOIN nodes")) {
          changed = true;
          writer.prepare("UPDATE sessions SET status = 'idle' WHERE id = 's'").run();
        }
        return prepare(sql);
      });
      try {
        const facts = new SqliteModelDivergencePopulationReader(db, () => null).readRunningSessions();
        expect(changed).toBe(true);
        expect(facts.sessions.map((session) => session.status)).toEqual(["running"]);
      } finally { spy.mockRestore(); }
      expect(db.prepare("SELECT status FROM sessions WHERE id = 's'").get()).toEqual({ status: "idle" });
    } finally {
      writer.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
