// workspaces-5rq6: a released adopted session's name (OF-68 F9) stays held against another seat's kill after the releasing seat's row is
// superseded, by every OpenRig move that supersedes a parked row: node launch, `rig seat launch --fresh`, handover, restore and claimed-seat
// reconcile (each a SqliteSeatWriter call; the callers are named per row). Before, only a detached row held its name, so each of those moves
// handed the person's session name back as killable. The hold yields to a newer row of the same name (tmux names are unique: the person's
// session ended or was adopted again), so a seat can still kill its own live session.
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { findSessionOwnerOtherThan } from "../src/domain/session-ownership.js";
import type { OwnerLookup } from "../src/domain/session-records.js";
import { seatId } from "../src/domain/seat/seat.js";
import { createFullTestDb } from "./helpers/test-app.js";

const RIG = rigId("RIG1");
const DEV = seatId(RIG, logicalId("dev.impl"));
const N_DEV = nodeId("N-DEV");
const N_QA = nodeId("N-QA");
// A name a launch could also take (it passes registerSession's validation), so the newer-row guards can launch onto it.
const PERSON = sessionName("person-shell@home");
const KILL: OwnerLookup = { countReleased: true, ignoreArchived: true };

interface World {
  readonly db: Database.Database;
  readonly records: SqliteSessionRecords;
  readonly writer: SqliteSeatWriter;
  readonly adoptedId: string;
  statusOf(id: string): string;
}

let open: Database.Database | undefined;
afterEach(() => { open?.close(); open = undefined; });

/** dev.impl adopted the person's session and released it (unclaim: the row is detached); dev.qa is another seat of the rig. */
function released(): World {
  const db = (open = createDb());
  const records = new SqliteSessionRecords(db);
  const writer = new SqliteSeatWriter(db, new SessionRegistry(records));
  const adopted = writer.registerOccupant(DEV, { kind: "claimed", sessionName: PERSON, options: { kind: "adopt", origin: "claimed" } });
  if (adopted.kind !== "registered") throw new Error(`fixture: the adoption was not registered (${adopted.kind})`);
  expect(writer.detachSessionRow(DEV, adopted.session.id)).toEqual({ kind: "done" });
  const statusOf = (id: string): string => (db.prepare("SELECT status FROM sessions WHERE id = ?").get(id) as { status: string }).status;
  return { db, records, writer, adoptedId: adopted.session.id, statusOf };
}

function createDb(): Database.Database {
  const db = createFullTestDb();
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, 'dev.impl')").run(N_DEV, RIG);
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, 'dev.qa')").run(N_QA, RIG);
  return db;
}

/** Each OpenRig move that retires the releasing seat's parked row, as its production caller makes it. */
const SUPERSEDING_MOVES: readonly (readonly [string, (w: World) => void])[] = [
  ["node launch (sqlite-node-launcher-storage.ts registerOccupant launched)", (w) => {
    expect(w.writer.registerOccupant(DEV, { kind: "launched", sessionName: sessionName("dev-impl@r1"), options: {} }).kind).toBe("registered");
  }],
  ["rig seat launch --fresh (seat-lifecycle-service.ts supersedeForFreshLaunch, alsoSupersede)", (w) => {
    expect(w.writer.supersedeForFreshLaunch(DEV, { alsoSupersede: [] }).kind).toBe("done");
  }],
  ["handover (sqlite-seat-handover-transitions.ts: supersede, then the successor registered claimed)", (w) => {
    expect(w.writer.supersedeForFreshLaunch(DEV).kind).toBe("done");
    expect(w.writer.registerOccupant(DEV, { kind: "claimed", sessionName: sessionName("dev-impl-next@r1"), options: { kind: "handover", origin: "launched" } }).kind)
      .toBe("registered");
  }],
  ["restore (restore-orchestrator.ts clearStaleState: supersede, clear the binding)", (w) => {
    expect(w.writer.supersedeForFreshLaunch(DEV, { clearBinding: true }).kind).toBe("done");
  }],
  ["claimed-seat reconcile (SqliteSeatWriter.reconcileClaimedSeat)", (w) => {
    expect(w.writer.reconcileClaimedSeat(DEV, {
      sessionName: sessionName("dev-impl-claimed@r1"),
      binding: { attachmentKind: "tmux", tmuxSession: "dev-impl-claimed@r1", tmuxWindow: null, tmuxPane: null },
    }).kind).toBe("reconciled");
  }],
];

describe("workspaces-5rq6: a released adopted session's name after its seat's row is superseded", () => {
  it("control: while parked (detached) the name is held against another seat, and never against its own seat", () => {
    const w = released();
    expect(w.statusOf(w.adoptedId)).toBe("detached");
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_QA, KILL)?.nodeId).toBe(N_DEV);
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_DEV, KILL)).toBeNull();
  });

  it.each(SUPERSEDING_MOVES)("%s: the row is superseded and its name is still held against another seat's kill", (_move, supersede) => {
    const w = released();
    supersede(w);
    expect(w.statusOf(w.adoptedId)).toBe("superseded");
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_QA, KILL)?.nodeId).toBe(N_DEV);
  });

  it.each(SUPERSEDING_MOVES)("%s: every lookup answers exactly as it did for the parked row (each ownerOtherThan caller's answer)", (_move, supersede) => {
    const w = released();
    const lookups: readonly (OwnerLookup | undefined)[] = [
      undefined, { ignoreArchived: true }, { ignoreArchived: false }, KILL, { countReleased: true, ignoreArchived: false },
      { ...KILL, excludeNodeIds: [N_DEV] },
    ];
    const ask = (): unknown[] => [N_QA, N_DEV].flatMap((asker: NodeId) => lookups.map((opts) => findSessionOwnerOtherThan(w.records, PERSON, asker, opts)?.nodeId ?? null));
    const parked = ask();
    supersede(w);
    expect(ask()).toEqual(parked);
  });

  it("over-hold guard: a newer row of the name (the person's session ended; another seat launched its own) is not held off its seat", () => {
    const w = released();
    expect(w.writer.supersedeForFreshLaunch(DEV).kind).toBe("done");
    const own = w.records.registerSession(N_QA, PERSON);
    expect(w.records.transition(own.id, "running").ok).toBe(true);
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_QA, KILL)).toBeNull();
  });

  it("over-hold guard: a superseded row OpenRig launched holds nothing, and without countReleased a superseded adopted row holds nothing", () => {
    const w = released();
    expect(w.writer.supersedeForFreshLaunch(DEV).kind).toBe("done");
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_QA, { ignoreArchived: true })).toBeNull();
    w.db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(w.adoptedId);
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_QA, KILL)).toBeNull();
  });

  it("unchanged: a parked (detached) released row holds its name even beside a newer row, as before", () => {
    const w = released();
    const newer = w.records.registerSession(N_QA, PERSON);
    expect(w.records.transition(newer.id, "running").ok).toBe(true);
    expect(findSessionOwnerOtherThan(w.records, PERSON, N_QA, KILL)?.nodeId).toBe(N_DEV);
  });
});
