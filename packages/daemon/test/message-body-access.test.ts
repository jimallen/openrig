import { describe, it, expect } from "vitest";
import { mayReadMessageBodiesOf, messageBodiesForReader } from "../src/domain/message-body-access.js";
import { must } from "./helpers/must.js";

// workspaces-4lga: the domain rule behind the outbox and inbox listings (message-body-reader.test.ts drives the routes).
describe("workspaces-4lga: a message listing's bodies go only to the seat it is about", () => {
  it.each([
    ["the exact seat", "owner@r", true],
    ["a seat of the same rig", "peer@r", false],
    ["the operator seat", "operator@kernel", false],
    ["a caller that names no seat", undefined, false],
    ["an empty name", "", false],
    ["the seat's name with another host", "owner@r@elsewhere", false],
  ] as const)("%s: %s", (_label, reader, allowed) => {
    expect(mayReadMessageBodiesOf(reader, "owner@r")).toBe(allowed);
  });

  it("withholds every body from another reader, keeps every other field, and marks each row with the seat that sees it", () => {
    const rows = [{ id: "a", body: "first", tags: ["x"] }, { id: "b", body: "second", tags: null }];
    const seen = messageBodiesForReader(rows, "peer@r", "owner@r");
    expect(seen).toEqual([
      { id: "a", tags: ["x"], bodyWithheld: { shownOnlyTo: "owner@r" } },
      { id: "b", tags: null, bodyWithheld: { shownOnlyTo: "owner@r" } },
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/first|second/);
    expect(must(rows[0]).body).toBe("first"); // the stored rows are not changed
  });

  it("gives the seat its rows unchanged, with no marker", () => {
    const rows = [{ id: "a", body: "first" }];
    expect(messageBodiesForReader(rows, "owner@r", "owner@r")).toEqual(rows);
  });
});
