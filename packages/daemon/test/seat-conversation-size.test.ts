import { describe, expect, it } from "vitest";
import { conversationSizeHealth } from "../src/domain/seat-conversation-size.js";

describe("seat conversation size", () => {
  it("keeps unknown distinct from zero and marks the threshold inclusively", () => {
    expect(conversationSizeHealth({ state: "unknown", reason: "not measured" }, 100)).toEqual({ state: "unknown", reason: "not measured" });
    expect(conversationSizeHealth({ state: "known", bytes: 0 }, 100)).toEqual({ state: "known", bytes: 0, large: false });
    expect(conversationSizeHealth({ state: "known", bytes: 99 }, 100)).toEqual({ state: "known", bytes: 99, large: false });
    expect(conversationSizeHealth({ state: "known", bytes: 100 }, 100)).toEqual({ state: "known", bytes: 100, large: true });
    expect(conversationSizeHealth({ state: "known", bytes: 101 }, 100)).toEqual({ state: "known", bytes: 101, large: true });
  });
});
