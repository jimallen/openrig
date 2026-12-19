import { systemClock } from "../src/adapters/system-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// OF-190: a coalesced wake group is written in the order its rows were staged, not in outbox-id string order.
// The tmux resend of a failed-over native group (claude-native-inbox groupFallbacks) is rebuilt from the rows and can only
// reproduce the write when the write itself follows staging order (nothing else about the order is stored).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { type QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

describe("OF-190: a coalesced wake group is sent in staging order", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let outbox: OutboxHandler;
  let texts: string[];
  let actors: (string | undefined)[];
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    outbox = new OutboxHandler(db);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
    texts = [];
    actors = [];
    const transport: QueueNudgeTransport = { send(_session, text, opts) { texts.push(text); actors.push(opts?.actorSession); return Promise.resolve({ ok: true, verified: true }); } };
    repo.attachTransport(transport);
  });
  afterEach(() => db.close());

  async function stage(ids: string[]) {
    const target = await repo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "owner@rig", body: "target" });
    // The ids are chosen so that string order (k10 < k2 < k3) differs from staging order (k2, k3, k10).
    for (const id of ids) {
      const wakeId = `wake-intent-${id}`;
      outbox.record({ messageClass: "content", outboxId: wakeId, daemonIdAuthority: daemonOutboxIdAuthority(wakeId), senderSession: "planner@rig", destinationSession: "owner@rig", body: id, tags: ["queue:return:c1"], auditPointer: target.qitemId }, targetNodeAtAdmission(testOutboxPorts(outbox.db).seatDirectory, "owner@rig"));
    }
  }

  it("the drain writes the group in staging order: k2, k3, k10 (not k2, k10, k3)", async () => {
    await stage(["k2", "k3", "k10"]);
    await repo.drainPendingWakeIntents();
    expect(texts).toEqual(["k2\nk3\nk10"]);
  });

  it("a direct delivery that starts from a later-staged row still writes the whole group in staging order", async () => {
    await stage(["k2", "k3", "k10"]);
    // The earliest row has another sender: the delivery is still addressed as the row that started it (k3's sender).
    db.prepare("UPDATE outbox_entries SET sender_session = 'earlier@rig' WHERE outbox_id = 'wake-intent-k2'").run();
    await repo["deliverWakeIntent"]("wake-intent-k3");
    expect(texts).toEqual(["k2\nk3\nk10"]);
    expect(actors).toEqual(["planner@rig"]);
  });
});
