// workspaces-pocg.7: the SessionName brand and where it is minted. A session's name is built by the derivations in domain/session-name.ts or read from a stored
// row, so the brand is born there and nowhere else; sessionName() checks no shape (like MessageId, QitemId, LogicalId, RigId and NodeId) and keeps its input exactly.
import { describe, expect, it } from "vitest";
import { sessionName } from "../src/domain/session-name.js";

describe("SessionName", () => {
  it("sessionName keeps the text of the name it brands, whatever its shape", () => {
    expect(sessionName("dev-impl@team")).toBe("dev-impl@team");
    expect(sessionName("r01-worker")).toBe("r01-worker");
    expect(sessionName("a claimed tmux session")).toBe("a claimed tmux session");
  });

  it("sessionName keeps its input exactly: no trimming, no case change (a name with surrounding space stays as it is)", () => {
    expect(sessionName("  Dev-Impl@Team  ")).toBe("  Dev-Impl@Team  ");
    expect(sessionName("")).toBe("");
  });
});
