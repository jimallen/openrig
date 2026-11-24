// workspaces-pocg.9.5 R3b-1: the destination picker's policy (domain, driven through facts) and its SQLite adapter (real store).
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { listDestinations, type DestinationFacts, type TopologySession } from "../src/domain/mission-control/destinations.js";
import { SqliteMissionControlDestinations } from "../src/adapters/sqlite-mission-control-destinations.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const topo = (sessionName: string, rigName: string | null, logical: string | null, status: string | null = "running", runtime: string | null = "codex"): TopologySession => ({
  sessionName: mintSessionName(sessionName), rigName, logicalId: logical === null ? null : mintLogicalId(logical), status, runtime,
});
const facts = (topology: TopologySession[], queueNamed: string[] = []): DestinationFacts => ({ topology, queueNamed: queueNamed.map(mintSessionName) });

describe("listDestinations (the picker's policy, over facts)", () => {
  it("labels a topology seat as logical@rig - session, and as the bare session when the two spell the same", () => {
    expect(listDestinations(facts([topo("dev.impl@rigA", "rigA", "dev.impl"), topo("dev.qa@rigA", "rigA", "dev.qa")]))).toEqual([
      { sessionName: "dev.impl@rigA", label: "dev.impl@rigA", source: "topology", rigName: "rigA", logicalId: "dev.impl", runtime: "codex", status: "running" },
      { sessionName: "dev.qa@rigA", label: "dev.qa@rigA", source: "topology", rigName: "rigA", logicalId: "dev.qa", runtime: "codex", status: "running" },
    ]);
    const labelled = listDestinations(facts([topo("impl-1@rigA", "rigA", "dev.impl")]));
    expect(labelled[0]?.label).toBe("dev.impl@rigA - impl-1@rigA");
  });
  it("a seat with no logical id or no rig name is labelled by its session name alone", () => {
    expect(listDestinations(facts([topo("a@r", null, "x"), topo("b@r", "r", null)])).map((d) => d.label)).toEqual(["a@r", "b@r"]);
  });
  it("the topology entry beats the queue entry for the same name, whichever list names it", () => {
    const out = listDestinations(facts([topo("dev.impl@rigA", "rigA", "dev.impl")], ["dev.impl@rigA"]));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: "topology", rigName: "rigA" });
  });
  it("when the topology names a session twice, the later row wins", () => {
    const out = listDestinations(facts([topo("s@r", "rigA", "first"), topo("s@r", "rigB", "second")]));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ rigName: "rigB", logicalId: "second" });
  });
  it("a queue-only name is offered as itself, source queue", () => {
    expect(listDestinations(facts([], ["human@kernel"]))).toEqual([{ sessionName: "human@kernel", label: "human@kernel", source: "queue" }]);
  });
  it("drops a blank or whitespace-only name and keys on the trimmed one", () => {
    const out = listDestinations(facts([topo("  padded@r  ", "r", null)], ["   ", "padded@r", ""]));
    expect(out.map((d) => d.sessionName)).toEqual(["padded@r"]);
    expect(out[0]?.source).toBe("topology");
  });
  it("always offers the configured operator seat, as a queue entry, unless the topology or the queue already has it", () => {
    expect(listDestinations(facts([]), "human-operator@kernel")).toEqual([{ sessionName: "human-operator@kernel", label: "human-operator@kernel", source: "queue" }]);
    expect(listDestinations(facts([topo("op@kernel", "kernel", null)]), " op@kernel ").map((d) => [d.sessionName, d.source])).toEqual([["op@kernel", "topology"]]);
    expect(listDestinations(facts([], ["op@kernel"]), "op@kernel")).toHaveLength(1);
    expect(listDestinations(facts([]), "   ")).toEqual([]);
    expect(listDestinations(facts([]), null)).toEqual([]);
    expect(listDestinations(facts([]), undefined)).toEqual([]);
  });
  it("sorts topology entries before queue entries, then by label", () => {
    const out = listDestinations(facts([topo("z@r", "r", null), topo("b@r", "r", null)], ["a@q", "m@q"]), "c@op");
    expect(out.map((d) => `${d.source}:${d.sessionName}`)).toEqual(["topology:b@r", "topology:z@r", "queue:a@q", "queue:c@op", "queue:m@q"]);
  });
});

describe("SqliteMissionControlDestinations (the adapter, over a real store)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });
  const seat = (rigName: string, logical: string, session: string | null, status = "running") => {
    const rig = (db.prepare("SELECT id FROM rigs WHERE name = ?").get(rigName) as { id: string } | undefined)?.id
      ?? (() => { db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(`rig-${rigName}`, rigName); return `rig-${rigName}`; })();
    const node = `node-${rigName}-${logical}`;
    db.prepare("INSERT OR IGNORE INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, 'codex')").run(node, rig, logical);
    db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run(node, session, status);
  };
  const queued = (id: string, source: string | null, dest: string | null, handedTo: string | null, handedFrom: string | null) =>
    db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, handed_off_to, handed_off_from) VALUES (?, '2026-01-01', '2026-01-01', ?, ?, 'pending', 'routine', 'b', ?, ?)").run(id, source, dest, handedTo, handedFrom);

  it("answers topology ordered by rig, then logical id, then session (case-insensitive), and skips sessions with a blank name", () => {
    seat("beta", "b.one", "b1@beta");
    seat("Alpha", "z.last", "z@Alpha");
    seat("Alpha", "a.first", "a@Alpha", "exited");
    seat("Alpha", "m.blank", "   ");
    expect(new SqliteMissionControlDestinations(db).read().topology).toEqual([
      { sessionName: "a@Alpha", status: "exited", logicalId: "a.first", runtime: "codex", rigName: "Alpha" },
      { sessionName: "z@Alpha", status: "running", logicalId: "z.last", runtime: "codex", rigName: "Alpha" },
      { sessionName: "b1@beta", status: "running", logicalId: "b.one", runtime: "codex", rigName: "beta" },
    ]);
  });
  it("answers the queue-named sessions: all four columns, trimmed, distinct, case-insensitively ordered, no blanks or nulls", () => {
    queued("q1", "src@r", "dst@r", null, null);
    queued("q2", "  Padded@r  ", "dst@r", "to@r", "from@r");
    queued("q3", "   ", "   ", null, null);
    expect(new SqliteMissionControlDestinations(db).read().queueNamed).toEqual(["dst@r", "from@r", "Padded@r", "src@r", "to@r"]);
  });
  it("answers an empty list for a list whose tables do not exist, never an error", () => {
    const bare = new Database(":memory:");
    expect(new SqliteMissionControlDestinations(bare).read()).toEqual({ topology: [], queueNamed: [] });
    bare.exec("CREATE TABLE queue_items (source_session TEXT, destination_session TEXT, handed_off_to TEXT, handed_off_from TEXT); INSERT INTO queue_items VALUES ('only@q', NULL, NULL, NULL);");
    expect(new SqliteMissionControlDestinations(bare).read()).toEqual({ topology: [], queueNamed: ["only@q"] });
    bare.close();
  });
  it("needs sessions, nodes and rigs all present before it answers topology", () => {
    const partial = new Database(":memory:");
    partial.exec("CREATE TABLE sessions (node_id TEXT, session_name TEXT, status TEXT); CREATE TABLE nodes (id TEXT, rig_id TEXT, logical_id TEXT, runtime TEXT); INSERT INTO sessions VALUES ('n', 's@r', 'running');");
    expect(new SqliteMissionControlDestinations(partial).read().topology).toEqual([]);
    partial.close();
  });
});
