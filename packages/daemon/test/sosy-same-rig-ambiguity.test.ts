import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { WhoamiService, WhoamiAmbiguousError } from "../src/domain/whoami-service.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { renderSessionNameAmbiguity } from "../src/domain/session-name-lookup.js";
import { logicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteTranscriptSessions } from "../src/adapters/sqlite-transcript-sessions.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatHistoryFacts } from "../src/adapters/sqlite-seat-history-facts.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";

describe("session name ambiguity counts seats within one rig", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let registry: SessionRegistry;
  let records: SqliteSessionRecords;
  let lookup: SqliteSessionNameLookup;
  const name = "a-b-c@sosy";

  beforeEach(() => {
    db = createFullTestDb();
    rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    records = new SqliteSessionRecords(db);
    registry = new SessionRegistry(records);
    lookup = new SqliteSessionNameLookup(db);
    const rig = rigs.createRig("sosy");
    const one = rigs.addNode(rig.id, logicalId("a.b.c"), { runtime: "codex" });
    const two = rigs.addNode(rig.id, logicalId("a-b.c"), { runtime: "codex" });
    const insert = db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)");
    insert.run("s1", one.id, name, "2026-01-01T00:00:00.000Z");
    insert.run("s2", two.id, name, "2026-01-02T00:00:00.000Z");
  });
  afterEach(() => db.close());

  function transport() {
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), seatHistory: new SqliteSeatHistoryFacts(db), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo: rigs, sessionRecords: records, tmuxAdapter: new TmuxAdapter(() => Promise.resolve("")) });
  }
  function whoami() {
    const transcripts = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/sosy-fixture", enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
    return new WhoamiService({ sessionNames: lookup, env: {}, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo: rigs, sessionRegistry: registry, transcriptStore: transcripts, seatReader: new SqliteSeatReader(db) });
  }

  it("refuses a name shared by two nodes in one rig in transport", async () => {
    expect(await transport().resolveSessions({ session: name })).toMatchObject({ ok: false, code: "ambiguous" });
  });
  it("refuses a name shared by two nodes in one rig in whoami", () => {
    expect(() => whoami().resolve({ sessionName: name })).toThrow(WhoamiAmbiguousError);
  });
  it("refuses a name shared by two nodes in one rig for transcripts", () => {
    expect(new SqliteTranscriptSessions(db, rigs).resolve(name)).toMatchObject({ status: 409 });
  });
  it("renders ambiguity without advising that a single rig is two rigs", () => {
    const rows = lookup.matches(name);
    const message = renderSessionNameAmbiguity(name, rows, lookup.rigFacts(rows));
    expect(message).toContain("ambiguous");
    expect(message).not.toContain("Rig names may be identical");
  });
  it("keeps the newest session when multiple rows belong to one node", async () => {
    db.prepare("DELETE FROM sessions WHERE id = 's2'").run();
    const node = db.prepare("SELECT node_id FROM sessions WHERE id = 's1'").get();
    if (!node || typeof node !== "object" || !("node_id" in node) || typeof node.node_id !== "string") throw new Error("fixture node missing");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('s3', ?, ?, 'running', '2026-02-01T00:00:00.000Z')").run(node.node_id, name);
    expect(lookup.matches(name).map((row) => row.id)).toEqual(["s3", "s1"]);
    expect(await transport().resolveSessions({ session: name })).toMatchObject({ ok: true });
  });
});
