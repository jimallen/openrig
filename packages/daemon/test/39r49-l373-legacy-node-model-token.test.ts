// 39r49 L373: a legacy flat-node rig spec whose node `model` is not a single argv token must be refused at spec load,
// because the model is later placed on a seat's launch command line (a spaced or "-"-leading value would add or swap flags).
import { describe, expect, it } from "vitest";
import { LegacyRigSpecSchema } from "../src/domain/rigspec-schema.js";

function legacySpecWithModel(model: string) {
  return {
    schema_version: 1,
    name: "legacy-model",
    version: "1.0",
    nodes: [{ id: "impl", runtime: "claude-code", role: "impl", model }],
    edges: [],
  };
}

describe("39r49 L373: legacy node model must be a single token", () => {
  it("refuses a legacy node model containing whitespace and names the node", () => {
    const result = LegacyRigSpecSchema.validate(legacySpecWithModel("opus --dangerously-skip-permissions"));
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("nodes.impl.model: must be a single token without whitespace");
  });

  it("refuses a legacy node model with a leading dash", () => {
    const result = LegacyRigSpecSchema.validate(legacySpecWithModel("--model-evil"));
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("nodes.impl.model: must be a single token");
  });

  it("still accepts a legacy node with a single-token model", () => {
    const result = LegacyRigSpecSchema.validate(legacySpecWithModel("claude-opus-5"));
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });
});
