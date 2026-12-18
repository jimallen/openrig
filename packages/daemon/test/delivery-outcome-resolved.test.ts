import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
// A row a human closed by a direct Slack reply read deliveryOutcome=never-posted although its
// ALERT was posted. The close writes a human-decision-resolved owner notification; the Slack outbound lists ACTIVE rows
// only, so that notice is never posted, yet the ledger took it as the current episode and, finding no receipt for it,
// reported never-posted after the post window.
import { describe, it, expect, beforeEach } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { queueTransitionsArchiveSchema } from "../src/db/migrations/054_queue_transitions_archive.js";
import { ownerNotificationLevelsSchema } from "../src/db/migrations/076_owner_notification_levels.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { humanNotificationIntentSchema } from "../src/db/migrations/081_human_notification_intent.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { qitemId as mintQitemId, type QitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { stubOf } from "./helpers/tmux-stub.js";

const FOUNDER = stubOf<HumanFragment>({ entityId: "human-founder", class: "human", displayName: "F", address: "human-founder@external",
  connectorBindings: [stubOf<HumanFragment["connectorBindings"][number]>({ kind: "slack", connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary", handle: "U0F" })], prefs: { deliveryClass: "A" } });

describe("delivery outcome: a resolved notice on a closed row opens no delivery episode", () => {
  let db: ReturnType<typeof createDb>, repo: ComposedQueueRepository;
  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, bindingsSessionsSchema, externalCliAttachmentSchema, eventsSchema, queueItemsSchema,
      queueTransitionsSchema, outboxEntriesSchema, outboxTargetNodeSchema, queueTransitionsArchiveSchema, ownerNotificationLevelsSchema, humanNotificationIntentSchema]);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
      loadHumanRegistry: () => ({ ok: true as const, entities: [FOUNDER] }) });
    repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
  });
  const age = () => db.prepare("UPDATE queue_transitions SET ts = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')").run();
  const latestKey = (id: QitemId) => {
    const notification = repo.transitionLog.latestOwnerNotificationForQitem(id);
    if (notification === null) throw new Error("missing owner notification");
    return `${id}:${String(notification.transitionId)}`;
  };
  it("refuses to build a receipt key without an owner notification", () => {
    expect(() => latestKey(mintQitemId("missing"))).toThrow("missing owner notification");
  });
  async function askHuman() {
    const item = await repo.create({ sourceSession: "lead@rig", destinationSession: "human-founder@external", body: "decide?",
      summary: "decision", evidenceRef: "packages/daemon/test/delivery-outcome-resolved.test.ts", priority: "routine", humanIntent: "decision" });
    const id = item.qitemId;
    expect(repo.transitionLog.latestOwnerNotificationForQitem(id)?.ownerNotificationKind).toBe("human-required");
    return id;
  }
  const posted = (id: QitemId, key: string) => repo.update({ qitemId: id, actorSession: "daemon@kernel",
    transitionNote: `slack-owner-notification-posted notification_key=${key} level=ALERT message_ts=1.2` });
  const directReplyClose = (id: QitemId) => repo.update({ qitemId: id, actorSession: "human-founder@external", state: "done",
    closureReason: "no-follow-on", transitionNote: "direct human reply received", ownerNotificationKind: "human-decision-resolved" });

  it("the reported case: ALERT posted, then the human's direct reply closes the row -> posted (not never-posted)", async () => {
    const id = await askHuman();
    posted(id, latestKey(id));
    directReplyClose(id);
    age();
    expect(repo.transitionLog.latestOwnerNotificationForQitem(mintQitemId(id))?.ownerNotificationKind).toBe("human-decision-resolved");
    expect(repo.deliveryOutcomeFor(mintQitemId(id))?.outcome).toBe("posted");
  });

  it("an ALERT that was never posted still reads never-posted after the human closes the row", async () => {
    const id = await askHuman();
    directReplyClose(id);
    age();
    expect(repo.deliveryOutcomeFor(mintQitemId(id))?.outcome).toBe("never-posted");
  });

  it("reports a missing gateway receipt only after the supplied clock crosses the window", async () => {
    const id = await askHuman();
    db.prepare("UPDATE queue_transitions SET ts = ?").run("2001-02-03T00:00:00.000Z");
    let now = Date.parse("2001-02-03T00:02:00.000Z");
    const fixed = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { monotonicClock: nodeMonotonicClock,
      clock: queueClock(() => now),
      loadHumanRegistry: () => ({ ok: true as const, entities: [FOUNDER] }),
    });
    expect(fixed.deliveryOutcomeFor(id)).toBeNull();
    now += 1;
    expect(fixed.deliveryOutcomeFor(id)?.outcome).toBe("never-posted");
  });

  it("unchanged while the row is active: a resolved notice on an active row is its own episode (posted when delivered)", async () => {
    const id = await askHuman();
    posted(id, latestKey(id));
    repo.update({ qitemId: id, actorSession: "human-founder@external", state: "in-progress", transitionNote: "resolved",
      ownerNotificationKind: "human-decision-resolved" });
    age();
    expect(repo.deliveryOutcomeFor(mintQitemId(id))?.outcome, "no receipt yet for the active resolved notice").toBe("never-posted");
    posted(id, latestKey(id));
    expect(repo.deliveryOutcomeFor(mintQitemId(id))?.outcome).toBe("posted");
  });

  it("notice posted while active, then the agent closes the row: the notice keeps its outcome (posted / transport-failed)", async () => {
    for (const receipt of ["posted", "transport-failed"] as const) {
      const id = await askHuman();
      posted(id, latestKey(id));
      repo.update({ qitemId: id, actorSession: "human-founder@external", state: "in-progress", transitionNote: "resolved",
        ownerNotificationKind: "human-decision-resolved" });
      const resolvedKey = latestKey(id);
      repo.update({ qitemId: mintQitemId(id), actorSession: "daemon@kernel",
        transitionNote: `slack-owner-notification-${receipt} notification_key=${resolvedKey} level=NOTICE${receipt === "posted" ? " message_ts=1.3" : " detail=http-500"}` });
      repo.update({ qitemId: id, actorSession: "lead@rig", state: "done", closureReason: "no-follow-on", transitionNote: "agent closed" });
      age();
      expect(latestKey(id), "the resolved notice is still the latest owner notification").toBe(resolvedKey);
      expect(repo.deliveryOutcomeFor(mintQitemId(id))?.outcome, receipt).toBe(receipt);
    }
  });

  it("an agent's row parked on the human: ALERT posted, then the human's reply closes it -> posted, to that human", async () => {
    const item = await repo.create({ sourceSession: "lead@rig", destinationSession: "dev@rig", body: "build it",
      summary: "work", priority: "routine" });
    const id = item.qitemId;
    repo.update({ qitemId: id, actorSession: "dev@rig", state: "blocked", blockedOn: "human-founder@external", summary: "Choose how to proceed", evidenceRef: "packages/daemon/test/delivery-outcome-resolved.test.ts",
      transitionNote: "needs the owner" });
    expect(repo.transitionLog.latestOwnerNotificationForQitem(mintQitemId(id))?.ownerNotificationKind).toBe("human-required");
    posted(id, latestKey(id));
    directReplyClose(id);
    age();
    expect(repo.deliveryOutcomeFor(mintQitemId(id))?.outcome).toBe("posted");
  });
});
