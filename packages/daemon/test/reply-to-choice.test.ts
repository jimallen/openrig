// workspaces-pocg.14 (verify-screen nit on the qitemId fix): a fallback that names no queue item prints an empty id in its choice note and in
// the verify line, never the word "null". The fix made the id nullable; these two texts were equal by reading and pinned by nothing.
import { describe, expect, it } from "vitest";
import { describeReplyToFallback, formatReplyToChoice, parseReplyToChoice, type ReplyToFallback } from "../src/domain/reply-to-choice.js";
import { qitemId } from "../src/domain/qitem-id.js";

describe("a reply-to fallback with no queue item id (workspaces-pocg.14)", () => {
  const none: ReplyToFallback = { kind: "fallback", reason: "root-missing", qitemId: null };

  it("the choice note carries an empty qitem field, not the word null", () => {
    expect(formatReplyToChoice(none)).toBe("slack-reply-to-choice kind=fallback reason=root-missing qitem=");
    expect(formatReplyToChoice({ ...none, channel: "C0X" })).toBe("slack-reply-to-choice kind=fallback reason=root-missing qitem= channel=C0X");
  });

  it("the verify line names an empty item, not the word null", () => {
    expect(describeReplyToFallback(none)).toBe("root-missing (qitem )");
  });

  it("with an id the same two texts name it (the control for the two rows above)", () => {
    const some: ReplyToFallback = { kind: "fallback", reason: "chain-too-long", qitemId: qitemId("qitem-20261123-aaaa") };
    expect(formatReplyToChoice(some)).toBe("slack-reply-to-choice kind=fallback reason=chain-too-long qitem=qitem-20261123-aaaa");
    expect(describeReplyToFallback(some)).toBe("chain-too-long (qitem qitem-20261123-aaaa)");
  });

  it("a note written with no id is not read back as a choice (the empty field parses to nothing)", () => {
    expect(parseReplyToChoice(formatReplyToChoice(none))).toBeNull();
  });
});
