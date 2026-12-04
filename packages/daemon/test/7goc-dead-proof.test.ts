import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { MessageLedger } from "../src/domain/seat-messaging/message-ledger.js";

it("does not expose the dead outbox beginAttempt API", () => {
  expect("beginAttempt" in OutboxHandler.prototype).toBe(false);
});
it("does not expose the dead ledger beginAttempt API", () => {
  expect("beginAttempt" in MessageLedger.prototype).toBe(false);
});
it("does not expose the dead single-row claim API", () => {
  expect("claimAttempt" in MessageStore.prototype).toBe(false);
});
it("does not retain the first-direct proof module", () => {
  expect(existsSync(fileURLToPath(new URL("../src/domain/seat-messaging/delivery-attribution.ts", import.meta.url)))).toBe(false);
});
