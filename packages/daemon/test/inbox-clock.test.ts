import { describe, expect, it } from "vitest";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { parseInstant } from "../src/domain/time-values.js";
import { FakeInboxEntries } from "./helpers/fake-inbox-entries.js";

const clock = { now: () => parseInstant("2001-02-03T04:05:06.000Z") };
const input = { destinationSession: "owner@rig", senderSession: "sender@rig", body: "work" };

describe("inbox clock", () => {
  it("uses the supplied time for the inbox identity", () => {
    const entry = new InboxHandler(new FakeInboxEntries(), clock).drop(input);
    expect(entry.inboxId).toMatch(/^inbox-20010203040506-[a-f0-9]{8}$/);
  });

  it("uses the supplied time for the persisted drop", () => {
    const entry = new InboxHandler(new FakeInboxEntries(), clock).drop(input);
    expect(entry.tsDropped).toBe("2001-02-03T04:05:06.000Z");
  });
});
