// workspaces-pocg.7: the LogicalId brand and where it is minted. A seat's logical id is `<pod>.<member>`; qualifyLogicalId() builds it from its two
// parts (the one place the pod.member grammar is written), and logicalId() brands one that already exists as text (a stored row, a request).
// Like MessageId and QitemId it checks no shape on the second: a flat rig's logical id has no pod.
import { describe, expect, it } from "vitest";
import { logicalId, qualifyLogicalId } from "../src/domain/logical-id.js";

describe("LogicalId", () => {
  it("qualifyLogicalId joins the pod and the member with a dot, and nothing else", () => {
    expect(qualifyLogicalId("dev", "impl")).toBe("dev.impl");
    expect(qualifyLogicalId("a-b", "c_d")).toBe("a-b.c_d");
  });

  it("logicalId keeps the text of the id it brands, whatever its shape", () => {
    expect(logicalId("dev.impl")).toBe("dev.impl");
    expect(logicalId("flat-node")).toBe("flat-node");
  });

  it("logicalId keeps its input exactly: no trimming, no case change (an id with surrounding space stays as it is)", () => {
    expect(logicalId("  Dev.Impl  ")).toBe("  Dev.Impl  ");
    expect(logicalId("")).toBe("");
  });
});
