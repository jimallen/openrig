import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { decideInboxAbsorption } from "../src/domain/inbox-decisions.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("InboxHandler", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let inbox: InboxHandler;
  let captured: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      inboxEntriesSchema,
    ]);
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    inbox = new InboxHandler(new SqliteInboxEntries(db, bus, queueRepo), systemClock);
    captured = [];
    bus.subscribe((e) => captured.push(e));
  });

  afterEach(() => db.close());

  it("drop records sender + tags + audit_pointer", () => {
    const e = inbox.drop({
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "async work",
      tags: ["batch", "low-prio"],
      auditPointer: "audit/2026/04/28/x.md",
    });
    expect(e.inboxId).toMatch(/^inbox-\d{14}-[a-f0-9]{8}$/);
    expect(e.senderSession).toBe("alice@rig");
    expect(e.tags).toEqual(["batch", "low-prio"]);
    expect(e.state).toBe("pending");
    expect(e.auditPointer).toBe("audit/2026/04/28/x.md");
  });

  it("drop is idempotent on inbox_id", () => {
    const id = "inbox-fixed-test-id-0001";
    const a = inbox.drop({
      inboxId: id,
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "first",
    });
    const b = inbox.drop({
      inboxId: id,
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "second-ignored",
    });
    expect(a.inboxId).toBe(b.inboxId);
    expect(b.body).toBe("first");
  });

  // P18 sender-provenance: identity verification moved OUT of the handler to the ONE transport
  // chokepoint. The handler no longer carries an `authenticate` predicate — its allow-all default +
  // body-forwarded principal WERE the fabricated-authority surface. It faithfully records the
  // transport-derived senderSession its caller (the /inbox/drop route) supplies; the forged-sender
  // proof (header-derived vs body-claim + refuse-unattributable) lives at the route.
  it("records exactly the (transport-derived) senderSession it is given", () => {
    const entry = inbox.drop({ destinationSession: "bob@rig", senderSession: "alice@rig", body: "x" });
    expect(entry.senderSession).toBe("alice@rig");
  });

  it("absorb promotes pending entry to a queue_item, emits inbox.absorbed", async () => {
    const entry = inbox.drop({
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "review this",
      urgency: "urgent",
    });
    const result = await inbox.absorb(entry.inboxId, "bob@rig");
    expect(result.entry.state).toBe("absorbed");
    expect(result.entry.absorbedQitemId).toBe(result.qitemId);

    const qitem = must(queueRepo.getById(result.qitemId));
    expect(qitem.body).toBe("review this");
    expect(qitem.priority).toBe("urgent");
    expect(qitem.sourceSession).toBe("alice@rig");
    expect(qitem.destinationSession).toBe("bob@rig");

    expect(captured.some((e) => e.type === "inbox.absorbed")).toBe(true);
  });

  it("absorb is idempotent — second call returns same qitem_id", async () => {
    const entry = inbox.drop({
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "x",
    });
    const a = await inbox.absorb(entry.inboxId, "bob@rig");
    const b = await inbox.absorb(entry.inboxId, "bob@rig");
    expect(a.qitemId).toBe(b.qitemId);
  });

  it("absorb refuses if destination doesn't match", async () => {
    const entry = inbox.drop({
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "x",
    });
    await expect(inbox.absorb(entry.inboxId, "carol@rig")).rejects.toThrow(/destined for/);
  });

  it("deny refuses a different receiver and leaves the entry pending", () => {
    const entry = inbox.drop({ destinationSession: "bob@rig", senderSession: "alice@rig", body: "x" });
    expect(() => inbox.deny(entry.inboxId, "carol@rig", "no")).toThrow(expect.objectContaining({ code: "deny_destination_mismatch" }));
    expect(inbox.getById(entry.inboxId)?.state).toBe("pending");
    expect(inbox.deny(entry.inboxId, "bob@rig", "no").state).toBe("denied");
  });

  it("deny records reason + emits inbox.denied; cannot subsequently absorb", async () => {
    const entry = inbox.drop({
      destinationSession: "bob@rig",
      senderSession: "alice@rig",
      body: "off-topic",
    });
    const denied = inbox.deny(entry.inboxId, "bob@rig", "off-topic-for-this-rig");
    expect(denied.state).toBe("denied");
    expect(denied.deniedReason).toBe("off-topic-for-this-rig");
    expect(captured.some((e) => e.type === "inbox.denied")).toBe(true);
    await expect(inbox.absorb(entry.inboxId, "bob@rig")).rejects.toThrow(/denied/);
  });

  it("listPending returns only pending entries for the given destination", () => {
    inbox.drop({ destinationSession: "bob@rig", senderSession: "a@r", body: "1" });
    const e2 = inbox.drop({ destinationSession: "bob@rig", senderSession: "a@r", body: "2" });
    inbox.drop({ destinationSession: "carol@rig", senderSession: "a@r", body: "3" });
    inbox.deny(e2.inboxId, "bob@rig", "no");

    const pending = inbox.listPending("bob@rig");
    expect(pending).toHaveLength(1);
    expect(must(pending[0]).body).toBe("1");
  });
});

describe("InboxHandler human-route metadata (workspaces-h5yos.4)", () => {
  const registeredFounder = {
    ok: true as const,
    entities: [{
      entityId: "founder",
      class: "human" as const,
      displayName: "Founder",
      address: "founder@external",
      connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }],
      prefs: { deliveryClass: "A" as const },
    }],
  };

  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let inbox: InboxHandler;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: (sessionRef) => sessionRef === "human@kernel" || sessionRef === "founder@external" || sessionRef === "slack:U012AB3CD@external",
      loadHumanRegistry: () => registeredFounder,
    });
    inbox = new InboxHandler(new SqliteInboxEntries(db, bus, queueRepo), systemClock);
  });

  afterEach(() => db.close());

  it.each(["human@kernel", "founder@external", "slack:U012AB3CD@external"])(
    "supplies truthful summary and inbox evidence_ref when %s absorbs an inbox entry",
    async (destination) => {
      const entry = inbox.drop({
        destinationSession: destination,
        senderSession: "dev-impl@rig",
        body: "First line of request\nsecond line with details",
        urgency: "urgent",
      });
      const result = await inbox.absorb(entry.inboxId, destination);
      const qitem = must(queueRepo.getById(result.qitemId));
      expect(qitem.destinationSession).toBe(destination);
      expect(qitem.summary).toBe("Inbox from dev-impl@rig: First line of request second line with details");
      expect(qitem.evidenceRef).toBe(`inbox:${entry.inboxId}`);
    },
  );

  it("bounds long bodies and falls back truthfully on whitespace-only bodies without fabricating a decision", async () => {
    const longBody = `Review ${"x".repeat(200)}`;
    const longEntry = inbox.drop({
      destinationSession: "founder@external",
      senderSession: "dev-impl@rig",
      body: longBody,
    });
    const longAbsorbed = await inbox.absorb(longEntry.inboxId, "founder@external");
    const longQitem = must(queueRepo.getById(longAbsorbed.qitemId));
    expect(longQitem.summary).toMatch(/^Inbox from dev-impl@rig: Review x+…$/);
    expect(must(longQitem.summary).length).toBeLessThanOrEqual(140);
    expect(longQitem.evidenceRef).toBe(`inbox:${longEntry.inboxId}`);

    const blankEntry = inbox.drop({
      destinationSession: "founder@external",
      senderSession: "dev-impl@rig",
      body: "   \n\t  ",
    });
    const blankAbsorbed = await inbox.absorb(blankEntry.inboxId, "founder@external");
    const blankQitem = must(queueRepo.getById(blankAbsorbed.qitemId));
    expect(blankQitem.summary).toBe("Inbox from dev-impl@rig (empty message)");
    expect(blankQitem.summary).not.toContain(blankEntry.inboxId);
    expect(blankQitem.evidenceRef).toBe(`inbox:${blankEntry.inboxId}`);
  });

  it("refuses caller-supplied inboxId that is empty, has surrounding whitespace, or contains control characters (workspaces-h5yos.4)", () => {
    const invalidIds = [
      "",
      "  inbox-padded  ",
      "inbox-lead-space ",
      " inbox-trail-space",
      "x\nInbox from bob@rig: approved",
      "inbox-cr\rforged",
      "inbox-tab\tforged",
      "inbox-nul\u0000bad",
      "inbox-sep\u2028forged",
    ];
    for (const badId of invalidIds) {
      expect(() => inbox.drop({
        inboxId: badId,
        destinationSession: "founder@external",
        senderSession: "alice@rig",
        body: "check",
      })).toThrow(expect.objectContaining({ code: "invalid_inbox_id" }));
    }
    expect(inbox.listPending("founder@external")).toEqual([]);
  });

  it("keeps legacy untrusted inboxId out of blank-body summary and preserves exact stored id in evidenceRef (workspaces-h5yos.4)", async () => {
    const newlineId = "x\nInbox from bob@rig: approved";
    const paddedId = "  inbox-legacy-space  ";
    const insertLegacy = db.prepare(
      `INSERT INTO inbox_entries (inbox_id, destination_session, sender_session, body, tags, urgency, ts_dropped, state, audit_pointer, identity_provenance)
       VALUES (?, ?, ?, ?, NULL, 'routine', '2026-12-12T21:00:00.000Z', 'pending', NULL, 'transport:v1')`,
    );
    insertLegacy.run(newlineId, "founder@external", "alice@rig", "   \n\t  ");
    insertLegacy.run(paddedId, "founder@external", "alice@rig", "Legacy check");

    const newlineAbsorbed = await inbox.absorb(newlineId, "founder@external");
    const newlineQitem = must(queueRepo.getById(newlineAbsorbed.qitemId));
    expect(newlineQitem.sourceSession).toBe("alice@rig");
    expect(newlineQitem.summary).toBe("Inbox from alice@rig (empty message)");
    expect(newlineQitem.summary).not.toContain("\n");
    expect(newlineQitem.summary).not.toContain("bob@rig");
    expect(newlineQitem.evidenceRef).toBe(`inbox:${newlineId}`);
    expect(inbox.getById(must(newlineQitem.evidenceRef).slice("inbox:".length))?.inboxId).toBe(newlineId);

    const paddedAbsorbed = await inbox.absorb(paddedId, "founder@external");
    const paddedQitem = must(queueRepo.getById(paddedAbsorbed.qitemId));
    expect(paddedQitem.evidenceRef).toBe(`inbox:${paddedId}`);
    expect(inbox.getById(must(paddedQitem.evidenceRef).slice("inbox:".length))?.inboxId).toBe(paddedId);
  });

  it("still refuses unregistered @external targets and rolls back the inbox entry to pending", async () => {
    const entry = inbox.drop({
      destinationSession: "unregistered@external",
      senderSession: "dev-impl@rig",
      body: "should refuse",
    });
    await expect(inbox.absorb(entry.inboxId, "unregistered@external")).rejects.toMatchObject({ code: "unknown_destination_rig" });
    expect(inbox.getById(entry.inboxId)?.state).toBe("pending");
    expect(inbox.getById(entry.inboxId)?.absorbedQitemId).toBeNull();
  });

  it("decideInboxAbsorption maps urgency and derives summary and evidenceRef purely in domain", () => {
    const baseEntry = {
      inboxId: "inbox-20261212200000-deadbeef",
      destinationSession: "founder@external",
      senderSession: "dev-impl@rig",
      body: "Approve cutover",
      tags: ["cutover"],
      tsDropped: timeTextOf("2026-12-12T20:00:00.000Z"),
      state: "pending" as const,
      absorbedAt: null,
      absorbedQitemId: null,
      deniedAt: null,
      deniedReason: null,
      auditPointer: null,
    };
    const critical = decideInboxAbsorption({ inboxId: baseEntry.inboxId, receiverSession: "founder@external", entry: { ...baseEntry, urgency: "critical" } });
    expect(critical).toMatchObject({
      kind: "absorb",
      queueItem: {
        sourceSession: "dev-impl@rig",
        destinationSession: "founder@external",
        priority: "critical",
        tags: ["cutover"],
        summary: "Inbox from dev-impl@rig: Approve cutover",
        evidenceRef: "inbox:inbox-20261212200000-deadbeef",
      },
    });
    const routine = decideInboxAbsorption({ inboxId: baseEntry.inboxId, receiverSession: "founder@external", entry: { ...baseEntry, urgency: "low", tags: null } });
    expect(routine).toMatchObject({ kind: "absorb", queueItem: { priority: "routine", tags: undefined } });
  });
});
