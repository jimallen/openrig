import type { RigEvent } from "./rig-event-types.js";
import type { SeatId } from "./seat/ports.js";

/** Persist a failed startup and its recovery evidence as one durable decision. */
export interface StartupFailureRecorder {
  record(seat: SeatId, status: "failed" | "attention_required", event: Extract<RigEvent, { type: "node.startup_failed" }>): void;
}
