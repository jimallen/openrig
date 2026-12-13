import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("the SQLite seat directory reads seat history through its SQLite facts adapter", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/adapters/sqlite-seat-directory-repository.ts", import.meta.url)), "utf8");
  expect(source).not.toContain('from "../domain/seat-messaging/seat-history.js"');
  expect(source).toContain('from "./sqlite-seat-history-facts.js"');
});

it("SessionTransport delegates archived-seat history and no domain event-table holder remains", () => {
  const transport = readFileSync(fileURLToPath(new URL("../src/domain/session-transport.ts", import.meta.url)), "utf8");
  const census = readFileSync(fileURLToPath(new URL("./rig-event-log-census.test.ts", import.meta.url)), "utf8");
  expect(transport).not.toContain('from "./seat-messaging/seat-history.js"');
  expect(transport).toContain("this.seatHistory");
  expect(census).not.toContain('"domain/seat-messaging/seat-history.ts":');
});
