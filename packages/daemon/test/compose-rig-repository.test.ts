import { describe, expect, it } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";

describe("rig repository composition", () => {
  it("writes through the repository whose connection is checked", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const composed = composeRigRepository(db);
      const rig = composed.repository.createRig("paired-repository");
      expect(db.prepare("SELECT name FROM rigs WHERE id = ?").get(rig.id)).toEqual({ name: "paired-repository" });
      expect(composed.connection.sharesConnectionWith(db)).toBe(true);
      expect(composed.connection.sharesConnectionWith(other)).toBe(false);
    } finally {
      db.close();
      other.close();
    }
  });
});
