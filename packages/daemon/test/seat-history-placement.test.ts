import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("the SQLite seat directory reads seat history through its SQLite facts adapter", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/adapters/sqlite-seat-directory-repository.ts", import.meta.url)), "utf8");
  expect(source).not.toContain('from "../domain/seat-messaging/seat-history.js"');
  expect(source).toContain('from "./sqlite-seat-history-facts.js"');
});
