import { describe, expect, it } from "vitest";
import {
  admitSteeredWake,
  admitReplaceKeySender,
  admitCallerOutboxId,
  admitRemoteEnvelope,
  farSendFallback,
  admitFarTarget,
  isMessageWithinByteLimit,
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

  it("a legacy far daemon without acceptance keeps the at-most-once fallback", async () => {
    const decision = await admitFarTarget("stu", "reader@rig", {
      boundTarget: () => Promise.resolve({ kind: "legacy" }),
      capability: () => Promise.resolve("legacy"),
      seatAnswer: () => Promise.reject(new Error("must not probe a legacy daemon's seat")),
    });
    expect(decision).toEqual({ kind: "legacy", reason: "stu has no accept route (far_unbound)", unbound: true });
  });

  it("a capable far daemon with a legacy bound-target answer may take the seat without a node binding", async () => {
    const decision = await admitFarTarget("stu", "reader@rig", {
      boundTarget: () => Promise.resolve({ kind: "legacy" }),
      capability: () => Promise.resolve("capable"),
      seatAnswer: () => Promise.resolve({ kind: "takes", seat: "reader@rig" }),
    });
    expect(decision).toEqual({ kind: "unbound", seat: "reader@rig" });
  });

  it("enforces the literal 1 MiB (1048576 byte) message size cap (workspaces-39r49 L888)", () => {
    expect(isMessageWithinByteLimit("a".repeat(1_048_576))).toBe(true);
    expect(isMessageWithinByteLimit("a".repeat(1_048_577))).toBe(false);
  });
});
