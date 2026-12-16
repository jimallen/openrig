import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
function fixture() { const db = createDb(); opened.push(db); return { db, transitions: new SqliteQueueTransitions(db) }; }
describe("Queue transition archive presence", () => {
  it("keeps archive presence checks behind QueueTransitions", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain('detectTable(this.db, "queue_transitions_archive")');
    expect(source.match(/this\.transitionLog\.archivePresent\(\)/g)).toHaveLength(2);
  });
  it("observes archive creation and removal after adapter construction", () => {
    const { db, transitions } = fixture();
    expect(transitions.archivePresent()).toBe(false);
    db.exec("CREATE TABLE queue_transitions_archive (qitem_id TEXT)");
    expect(transitions.archivePresent()).toBe(true);
    db.exec("DROP TABLE queue_transitions_archive");
    expect(transitions.archivePresent()).toBe(false);
  });
  it("treats a failed or closed lookup as absent", () => {
    const { db, transitions } = fixture();
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("lookup failed"); });
    expect(transitions.archivePresent()).toBe(false); prepare.mockRestore();
    db.close(); expect(transitions.archivePresent()).toBe(false);
  });
});
