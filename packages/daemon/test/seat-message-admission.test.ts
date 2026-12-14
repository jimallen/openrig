import { describe, expect, it } from "vitest";
import {
  admitSteeredWake,
  admitReplaceKeySender,
  admitCallerOutboxId,
  admitRemoteEnvelope,
  farSendFallback,
} from "../src/domain/seat-messaging/message-admission.js";

describe("seat messaging admission", () => {
  it("a steer needs a wake and a boolean request", () => {
    expect(admitSteeredWake({ steer: "yes", nudge: true })).toBe("invalid_steer_type");
    expect(admitSteeredWake({ steer: true, nudge: false })).toBe("steer_without_wake");
    expect(admitSteeredWake({ steer: true, nudge: true })).toBeNull();
  });

  it("a replace key needs a sender with a seat identity", () => {
    expect(admitReplaceKeySender({ hasKey: true, sender: null })).toBe("sender_required");
    expect(admitReplaceKeySender({ hasKey: true, sender: "writer@rig" })).toBeNull();
    expect(admitReplaceKeySender({ hasKey: false, sender: null })).toBeNull();
  });

  it("a caller cannot claim daemon outbox namespaces", () => {
    expect(admitCallerOutboxId("wake-intent-x")).toBe("reserved");
    expect(admitCallerOutboxId("guard-x")).toBe("reserved");
    expect(admitCallerOutboxId("seat-msg-x")).toBe("reserved");
    expect(admitCallerOutboxId("seat-msg-x", "remote")).toBeNull();
    expect(admitCallerOutboxId("wake-intent-x", "remote")).toBe("reserved");
    expect(admitCallerOutboxId("user-x")).toBeNull();
  });

  it("a remote message carries content or nudge from its stated host", () => {
    expect(admitRemoteEnvelope({ messageClass: "command", originHost: "sparky", originSender: "a@rig@sparky" })).toBe("invalid_class");
    expect(admitRemoteEnvelope({ messageClass: "content", originHost: "sparky", originSender: "a@rig@stu" })).toBe("invalid_origin_sender");
    expect(admitRemoteEnvelope({ messageClass: "nudge", originHost: "sparky", originSender: "unknown" })).toBeNull();
  });

  it("a far send falls back without committing when the pump is unavailable", () => {
    expect(farSendFallback({ pumpAvailable: false, textPumpable: true })).toBe("pump_off");
    expect(farSendFallback({ pumpAvailable: true, textPumpable: false })).toBe("text_unpumpable");
    expect(farSendFallback({ pumpAvailable: true, textPumpable: true })).toBeNull();
  });
});
