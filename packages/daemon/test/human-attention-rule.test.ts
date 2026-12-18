import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-43k2.13: the human-attention rule has one owner (domain isHumanAttention) and the attention listing runs it in
// SQL. The oracle below is written out by hand, not called, so a change to the rule fails here instead of moving both sides.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QUEUE_STATES } from "../src/domain/queue/queue-states.js";
import { hasLiveHumanGate, isHumanAttention } from "../src/domain/queue-repository.js";

interface Row { id: string; state: string; destinationSession: string; blockedOn: string | null; humanIntent: string | null }

const HUMAN = "human@kernel";
const EXTERNAL = "mike@external"; // a virtual-domain ref: human-class too
const GRID: Row[] = [];
for (const state of QUEUE_STATES) for (const destinationSession of [HUMAN, EXTERNAL, "worker@rig"])
  for (const blockedOn of [null, HUMAN, "other@rig"]) for (const humanIntent of [null, "decision", "update"])
    GRID.push({ id: `qitem-g${String(GRID.length).padStart(3, "0")}`, state, destinationSession, blockedOn, humanIntent });

/** The rule, spelled out: not an update, and addressed to a human-class seat or blocked on one. */
function expected(r: Row): boolean {
  if (r.humanIntent === "update") return false;
  return r.destinationSession !== "worker@rig" || (r.state === "blocked" && r.blockedOn === HUMAN);
}
const ACTIVE = new Set(["pending", "in-progress", "blocked"]);

describe("workspaces-43k2.13: the human-attention rule", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const insert = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body,priority,blocked_on,human_intent)
      VALUES (?, '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:00.000Z', 'sender@rig', ?, ?, '[]', 'b', 'routine', ?, ?)`);
    for (const r of GRID) insert.run(r.id, r.destinationSession, r.state, r.blockedOn, r.humanIntent);
  });
  afterEach(() => db.close());

  it("positive control: the grid covers every state, destination class, blocker and intent", () => {
    expect(GRID).toHaveLength(QUEUE_STATES.length * 27);
    expect(GRID.filter(expected)).toHaveLength(QUEUE_STATES.length * 12 + 2);
  });

  it("the domain rule matches the spelled-out rule on every row", () => {
    expect(GRID.filter((r) => isHumanAttention(r) !== expected(r))).toEqual([]);
  });

  it("the attention listing returns exactly the rows the rule selects, in every state", () => {
    const listed = repo.listAttention({ limit: 10_000, state: [...QUEUE_STATES] }).map((q) => q.qitemId as string).sort();
    expect(listed).toEqual(GRID.filter(expected).map((r) => r.id));
  });

  it("the default attention listing is the rule over the open states only", () => {
    const listed = repo.listAttention({ limit: 10_000 }).map((q) => q.qitemId as string).sort();
    expect(listed).toEqual(GRID.filter((r) => expected(r) && ACTIVE.has(r.state)).map((r) => r.id));
  });

  it("a live human gate is human attention on a row that is still open", () => {
    expect(GRID.filter((r) => hasLiveHumanGate(r) !== (expected(r) && ACTIVE.has(r.state)))).toEqual([]);
  });
});
