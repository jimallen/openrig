import { describe, expect, it } from "vitest";
import { object } from "../src/domain/health/health-policy.js";

describe("health object shape", () => {
  it("retains declared keys, including present undefined values", () => {
    const value = { schema: "v1", optional: undefined };
    const result = object(value, ["schema", "optional"]);
    expect(result).toBe(value);
    expect(result.schema).toBe("v1");
    expect(result.optional).toBeUndefined();
  });

  it("rejects missing and extra keys", () => {
    expect(() => object({}, ["schema"])).toThrow("Expected exactly: schema");
    expect(() => object({ schema: "v1", extra: true }, ["schema"]))
      .toThrow("Expected exactly: schema");
  });
});
