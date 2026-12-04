import { expect, it } from "vitest";
import { currentConversationOfRows, type SeatRow } from "../src/domain/seat-messaging/seat-occupant.js";
import { nodeId } from "../src/domain/node-id.js";

it("selects the sole live seat conversation without persistence", () => {
  const row: SeatRow = { nodeId: nodeId("seat-1"), rig: "rig", archivedAt: null, occupant: "generation", conversation: "conversation" };
  const archived = { ...row, nodeId: nodeId("seat-2"), archivedAt: "2026-01-01" };
  expect(currentConversationOfRows([])).toBeNull();
  expect(currentConversationOfRows([archived])).toBeNull();
  expect(currentConversationOfRows([row, archived])).toBe("conversation");
  expect(currentConversationOfRows([row, { ...row, nodeId: nodeId("seat-3") }])).toBeNull();
  expect(currentConversationOfRows([{ ...row, conversation: null }])).toBeNull();
});
