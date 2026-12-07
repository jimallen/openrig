import { expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { rigId } from "../src/domain/rig-id.js";
import { SqliteSeatHistoryFacts } from "../src/adapters/sqlite-seat-history-facts.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { canonicalSeatNameSql } from "../src/adapters/sqlite-seat-name-sql.js";
import { canonicalSeatNameOf } from "../src/domain/seat-destination.js";

it("keeps removed-seat history for first-dot and all-dot legacy addresses", () => {
  const db = createFullTestDb();
  try {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r', 'sosy')").run();
    const event = db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)");
    event.run("r", "removed", "node.added", JSON.stringify({ logicalId: "a.b.c" }));
    event.run("r", "removed", "node.removed", "{}");
    const history = new SqliteSeatHistoryFacts(db);
    const directory = new DbSeatDirectory(db, new SqliteSessionRecords(db));
    expect(history.rigHadSeat(rigId("r"), "a-b-c@sosy")).toBe(true);
    expect(directory.fate("a-b-c@sosy")).toEqual({ kind: "gone", reason: "seat a-b-c@sosy was removed from rig sosy", removedFromRig: "sosy" });
    expect(history.rigHadSeat(rigId("r"), "a-b.c@sosy")).toBe(true);
    expect(directory.fate("a-b.c@sosy")).toEqual({ kind: "gone", reason: "seat a-b.c@sosy was removed from rig sosy", removedFromRig: "sosy" });
    expect(history.rigHadSeat(rigId("r"), "other-seat@sosy")).toBe(false);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('other', 'different')").run();
    event.run("other", "other-removed", "node.added", JSON.stringify({ logicalId: "a.b.c" }));
    event.run("other", "other-removed", "node.removed", "{}");
    expect(history.rigHadSeat(rigId("other"), "a-b.c@sosy")).toBe(false);
    expect(history.rigHadSeat(rigId("other"), "a-b.c@different")).toBe(true);
  } finally { db.close(); }
});

it("keeps SQL first-dot naming aligned with the domain rule", () => {
  const db = createFullTestDb();
  try {
    const query = db.prepare(`SELECT ${canonicalSeatNameSql(":logical", ":rig")} AS name`);
    for (const logical of ["", "flat", "a.b", "a.b.c", "a-b.c", ".a", "a."]) {
      expect(query.get({ logical, rig: "sosy" })).toEqual({ name: canonicalSeatNameOf(logical, "sosy") });
    }
  } finally { db.close(); }
});
