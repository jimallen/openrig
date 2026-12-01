import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("../src/domain/rig-lifecycle-service.ts", import.meta.url)), "utf8");

describe("rig lifecycle session reads", () => {
  it("asks SessionRecords instead of reading session rows or invoking the SQL name resolver", () => {
    expect(source.match(/\b(?:from|join)\s+sessions\b/gi) ?? []).toEqual([]);
    expect(source).not.toContain("findLatestSessionNameMatch");
  });
});
