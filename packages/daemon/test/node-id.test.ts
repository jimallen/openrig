// workspaces-pocg.7: the NodeId brand and where it is minted. A node's id is a ULID the repository generates (addNode), so the brand is born there, at a
// route's request id, at a stored row, and nowhere else; nodeId() checks no shape (like MessageId, QitemId, LogicalId and RigId) and keeps its input exactly.
import { describe, expect, it } from "vitest";
import { nodeId } from "../src/domain/node-id.js";

describe("NodeId", () => {
  it("nodeId keeps the text of the id it brands, whatever its shape", () => {
    expect(nodeId("01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe("01JABCDEFGHJKMNPQRSTVWXYZ0");
    expect(nodeId("a node by name")).toBe("a node by name");
  });

  it("nodeId keeps its input exactly: no trimming, no case change (an id with surrounding space stays as it is)", () => {
    expect(nodeId("  Node-A1  ")).toBe("  Node-A1  ");
    expect(nodeId("")).toBe("");
  });
});
