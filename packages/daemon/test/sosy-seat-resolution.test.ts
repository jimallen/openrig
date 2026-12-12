import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { resolveStoredSeatName } from "../src/adapters/sqlite-seat-name-resolver.js";
import { currentConversationOfSeat } from "../src/adapters/sqlite-seat-occupants.js";

describe("multi-dot seat names in a private database", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r', 'sosy')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n1', 'r', 'a.b.c', 'codex')").run();
  });
  afterEach(() => db.close());
  const directory = () => new DbSeatDirectory(db, new SqliteSessionRecords(db));

  it("resolves the recorded name and each unique derived name", () => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', 'n1', 'legacy-address', 'exited')").run();
    expect(directory().fate("legacy-address")).toMatchObject({ kind: "live", nodeId: "n1" });
    expect(directory().fate("a-b.c@sosy")).toMatchObject({ kind: "live", nodeId: "n1" });
    expect(directory().fate("a-b-c@sosy")).toMatchObject({ kind: "live", nodeId: "n1" });
  });

  it("keeps an unbound recorded name even when its rig suffix differs", () => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', 'n1', 'claimed@elsewhere', 'exited')").run();
    expect(directory().fate("claimed@elsewhere")).toMatchObject({ kind: "live", nodeId: "n1" });
  });

  it("chooses a live derived match before an archived exact match", () => {
    db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES ('old', 'sosy', '2026-01-01 00:00:00')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('old-node', 'old', 'a-b.c', 'codex')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('old-session', 'old-node', 'a-b-c@sosy', 'exited')").run();
    expect(directory().fate("a-b-c@sosy")).toMatchObject({ kind: "live", nodeId: "n1" });
  });

  it("prefers an exact bound name to another live node's derived alias", () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n2', 'r', 'a-b.c', 'codex')").run();
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES ('b1', 'n1', 'a-b-c@sosy', 'hc')").run();
    expect(directory().fate("a-b-c@sosy")).toMatchObject({ kind: "live", nodeId: "n1" });
  });

  it("the delivery guard selects the exact binding over an unbound derived alias", () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n2', 'r', 'a-b.c', 'codex')").run();
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES ('b1', 'n1', 'a-b-c@sosy', 'hc')").run();
    const name = "a-b-c@sosy";
    expect(resolveGuardTarget(db, name, resolveStoredSeatName(db, name))).toMatchObject({ nodeId: "n1" });
  });

  it("leaves a derived collision explicit", () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n2', 'r', 'a-b.c', 'codex')").run();
    expect(directory().fate("a-b-c@sosy")).toEqual({ kind: "ambiguous" });
  });

  it("a bound seat answers its binding and not a different derived or old session name", () => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('old', 'n1', 'old-address', 'exited')").run();
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES ('b1', 'n1', 'custom@sosy', 'hc')").run();
    expect(directory().fate("custom@sosy")).toMatchObject({ kind: "live", nodeId: "n1" });
    expect(directory().fate("a-b.c@sosy").kind).toBe("gone");
    expect(directory().fate("a-b-c@sosy").kind).toBe("gone");
    expect(directory().fate("old-address").kind).toBe("gone");
  });

  it("preserves direct node and logical-id guard keys when another seat recorded the same text", () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n2', 'r', 'other', 'codex')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('other-session', 'n2', 'n1', 'exited')").run();
    for (const key of ["n1", "a.b.c"]) {
      expect(resolveGuardTarget(db, key, resolveStoredSeatName(db, key))).toMatchObject({ nodeId: "n1" });
    }
  });

  it("attributes a conversation only when the derived name selects one live node", () => {
    db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, conversation_uuid) VALUES ('t1', 'n1', 1, 'generation-one', 'fresh', 'conversation-one')").run();
    expect(currentConversationOfSeat(db, "a-b.c@sosy")).toBe("conversation-one");
    expect(currentConversationOfSeat(db, "a-b-c@sosy")).toBe("conversation-one");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n2', 'r', 'a-b.c', 'codex')").run();
    expect(currentConversationOfSeat(db, "a-b-c@sosy")).toBeNull();
  });
});
