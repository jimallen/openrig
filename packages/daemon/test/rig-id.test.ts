// workspaces-pocg.7: the RigId brand and where it is minted. A rig's id is a ULID the repository generates (createRig), so the brand is born there, at
// a route's request id, at a stored row, and nowhere else; rigId() checks no shape (like MessageId, QitemId and LogicalId) and keeps its input exactly.
import { describe, expect, it } from "vitest";
import { rigId } from "../src/domain/rig-id.js";

describe("RigId", () => {
  it("rigId keeps the text of the id it brands, whatever its shape", () => {
    expect(rigId("01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe("01JABCDEFGHJKMNPQRSTVWXYZ0");
    expect(rigId("a rig by name")).toBe("a rig by name");
  });

  it("rigId keeps its input exactly: no trimming, no case change (an id with surrounding space stays as it is)", () => {
    expect(rigId("  Rig-A1  ")).toBe("  Rig-A1  ");
    expect(rigId("")).toBe("");
  });
});
