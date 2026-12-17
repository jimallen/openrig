import { describe, expect, it } from "vitest";
import { makePendingDigestMemberships } from "../src/domain/gateway/digest-memberships.js";

function keysFor(pending: unknown): readonly string[] {
  return makePendingDigestMemberships("/home/seat", {
    read: () => JSON.stringify({ pending }),
    write: () => { return; },
  }).pendingNotificationKeys();
}

describe("Gateway pending digest membership read", () => {
  it("returns only direct and member notification keys on pending digest decisions", () => {
    expect(keysFor([
      { decisionId: "other:1", payload: { notificationKey: "outside" } },
      { decisionId: "digest:one", payload: { notificationKey: "one" } },
      { decisionId: "digest:two", payload: { memberReceipts: [{ notificationKey: "two" }, { notificationKey: "three" }] } },
      { decisionId: "digest:empty", payload: null },
    ])).toEqual(["one", "two", "three"]);
  });

  it("keeps the prefix when a malformed member or a non-iterable receipt list stops the old scan", () => {
    const before = { decisionId: "digest:first", payload: { notificationKey: "one" } };
    const after = { decisionId: "digest:last", payload: { notificationKey: "later" } };
    expect(keysFor([before, { decisionId: "digest:bad", payload: { memberReceipts: [{ notificationKey: "two" }, null] } }, after]))
      .toEqual(["one", "two"]);
    expect(keysFor([before, { decisionId: "digest:bad", payload: { notificationKey: "two", memberReceipts: 7 } }, after]))
      .toEqual(["one", "two"]);
    expect(keysFor([before, { decisionId: null, payload: {} }, after])).toEqual(["one"]);
  });

  it("ignores non-string keys and continues past an iterable string receipt list", () => {
    expect(keysFor([
      { decisionId: "digest:first", payload: { notificationKey: 7, memberReceipts: "not-an-array" } },
      { decisionId: "digest:last", payload: { memberReceipts: [{ notificationKey: false }, { notificationKey: "kept" }] } },
    ])).toEqual(["kept"]);
  });

  it("reads the current durable buffer on every call", () => {
    let body = JSON.stringify({ pending: [{ decisionId: "digest:first", payload: { notificationKey: "one" } }] });
    const reader = makePendingDigestMemberships("/home/seat", { read: () => body, write: () => { return; } });
    expect(reader.pendingNotificationKeys()).toEqual(["one"]);
    body = JSON.stringify({ pending: [{ decisionId: "digest:next", payload: { notificationKey: "two" } }] });
    expect(reader.pendingNotificationKeys()).toEqual(["two"]);
  });

  it("returns an empty read for absent, corrupt, or unreadable buffer data", () => {
    for (const read of [() => undefined, () => "not json", () => { throw new Error("unreadable"); }]) {
      expect(makePendingDigestMemberships("/home/seat", { read, write: () => { return; } }).pendingNotificationKeys()).toEqual([]);
    }
  });
});
