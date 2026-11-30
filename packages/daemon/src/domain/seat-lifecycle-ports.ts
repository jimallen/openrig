// The outbound ports SeatLifecycleService reads and acts through (workspaces-pocg.9.25b1). Each is anchored on the seat: the SeatReader
// answers the seat's own questions, and the two narrow ports carry the lifecycle's two db-bound helpers (the pane identity check after a fresh
// launch, and the Codex in-place restart) without a database reaching the service. The adapter (adapters/sqlite-seat-lifecycle-ports.ts)
// binds the helpers to its connection; their own internals are other units' debt.
import type { SeatReader } from "./seat/seat-reader.js";
import type { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import type { CodexInPlaceRestart, InPlaceRestartDeps } from "./seat-restart-in-place.js";

/** The pane identity check after a fresh launch: rebinds the seat to the pane it launched in and verifies who runs there. */
export interface SeatPaneIdentity {
  rebindAndVerify(input: Omit<Parameters<typeof rebindAndVerifyPaneIdentity>[0], "db">): ReturnType<typeof rebindAndVerifyPaneIdentity>;
}

/** Builds the Codex in-place restart for one request, over the store the seat lives in. */
export interface SeatInPlaceRestart {
  restarter(deps: Omit<InPlaceRestartDeps, "db">): CodexInPlaceRestart;
}

export interface SeatLifecyclePorts {
  readonly seats: SeatReader;
  readonly paneIdentity: SeatPaneIdentity;
  readonly inPlaceRestart: SeatInPlaceRestart;
  /** TRANSITIONAL (until U12d, as SessionRecords.sharesConnectionWith): whether these ports read the store the service writes. */
  sharesConnectionWith(handle: object): boolean;
}
