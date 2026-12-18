import { systemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it } from "vitest";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { FakeInboxEntries } from "./helpers/fake-inbox-entries.js";

describe("InboxHandler through an in-memory mailbox", () => {
  it("drops, lists, absorbs and denies entries without a database", async () => {
    const inbox = new InboxHandler(new FakeInboxEntries(), systemClock);
    inbox.drop({ inboxId: "one", destinationSession: "owner@rig", senderSession: "sender@rig", body: "first" });
    inbox.drop({ inboxId: "two", destinationSession: "owner@rig", senderSession: "sender@rig", body: "second" });
    expect(inbox.listPending("owner@rig").map((entry) => entry.inboxId)).toEqual(["one", "two"]);
    expect((await inbox.absorb("one", "owner@rig")).entry.state).toBe("absorbed");
    expect(inbox.deny("two", "owner@rig", "no").state).toBe("denied");
    expect(inbox.listPending("owner@rig")).toEqual([]);
    expect(inbox.getById("one")?.absorbedQitemId).toBe(qitemId("fake-one"));
  });
});
