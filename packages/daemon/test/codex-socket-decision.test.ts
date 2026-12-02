import { describe, expect, it } from "vitest";
import { decideCodexSocketAttempt, conversationId, turnId } from "../src/domain/seat-messaging/codex-seat-server.js";
import { codexSeatHomePath, codexSeatSocketPath } from "../src/domain/provider/codex/codex-seat-home.js";
import { join } from "node:path";

const conversation = { id: conversationId("thread-1"), runningTurn: turnId("turn-1"), queued: [] as string[], atInputPoint: false };
const marker = "[openrig-msg m1:0123456789abcdef]";

describe("Codex socket delivery decision", () => {
  it("places each socket under its seat's existing Codex home", () => {
    expect(codexSeatSocketPath("/private/rig", "dev@rig")).toBe(join(codexSeatHomePath("/private/rig", "dev@rig"), "run", "app.sock"));
  });
  it("never writes when the marker is in the queue or rollout", () => {
    expect(decideCodexSocketAttempt({ conversation: { ...conversation, queued: [`text\n${marker}`] }, marker, inRollout: false, urgency: "routine" }).kind).toBe("already_there");
    expect(decideCodexSocketAttempt({ conversation, marker, inRollout: true, urgency: "urgent" }).kind).toBe("already_there");
  });
  it("does not mistake a marker quoted inside queued text for its delivery marker", () => {
    expect(decideCodexSocketAttempt({ conversation: { ...conversation, queued: [`quote\n${marker}\nmore text`] }, marker, inRollout: false, urgency: "routine" }).kind).toBe("enqueue");
  });
  it("enqueues ordinary messages even when busy and urgent ones when idle", () => {
    expect(decideCodexSocketAttempt({ conversation, marker, inRollout: false, urgency: "routine" }).kind).toBe("enqueue");
    expect(decideCodexSocketAttempt({ conversation: { ...conversation, runningTurn: null }, marker, inRollout: false, urgency: "urgent" }).kind).toBe("enqueue");
  });
  it("steers urgent messages into the running turn", () => {
    expect(decideCodexSocketAttempt({ conversation, marker, inRollout: false, urgency: "urgent" })).toEqual({ kind: "steer", turn: conversation.runningTurn });
  });
  it("falls back when the conversation or rollout cannot be read", () => {
    expect(decideCodexSocketAttempt({ conversation: null, marker, inRollout: false, urgency: "routine" }).kind).toBe("fallback");
    expect(decideCodexSocketAttempt({ conversation, marker, inRollout: null, urgency: "routine" }).kind).toBe("fallback");
  });
  it("holds an in-flight steer until the marker is recorded", () => {
    expect(decideCodexSocketAttempt({ conversation: null, marker, inRollout: false, urgency: "urgent", steerPending: true }).kind).toBe("wait");
    expect(decideCodexSocketAttempt({ conversation: null, marker, inRollout: true, urgency: "urgent", steerPending: true }).kind).toBe("already_there");
  });
});
