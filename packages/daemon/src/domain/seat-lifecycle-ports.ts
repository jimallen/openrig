// The outbound ports SeatLifecycleService reads and acts through (workspaces-pocg.9.25b1, b2). Each is anchored on the seat: the SeatReader
// answers the seat's own questions, the SeatWriter in the store runs the lifecycle's audited commands, and the narrow ports carry the
// lifecycle's db-bound helpers (the pane identity check after a fresh launch, the Codex in-place restart, and the startup-context write after a
// successful startup) without a database reaching the service. The adapter (adapters/sqlite-seat-lifecycle-ports.ts) binds them to its
// connection and refuses collaborators on another one at composition (b5j3 PR5: the owning adapter holds the guards).
import type { SeatReader } from "./seat/seat-reader.js";
import type { SeatWriter } from "./seat/seat-writer.js";
import type { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import type { CodexInPlaceRestart, InPlaceRestartDeps } from "./seat-restart-in-place.js";
import type { writeStartupContext } from "./startup-orchestrator.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRecords } from "./session-records.js";
import type { EventBus } from "./event-bus.js";

/** The pane identity check after a fresh launch: rebinds the seat to the pane it launched in and verifies who runs there. */
export interface SeatPaneIdentity {
  rebindAndVerify(input: Omit<Parameters<typeof rebindAndVerifyPaneIdentity>[0], "db">): ReturnType<typeof rebindAndVerifyPaneIdentity>;
}

/** Builds the Codex in-place restart for one request, over the store the seat lives in. */
export interface SeatInPlaceRestart {
  restarter(deps: Omit<InPlaceRestartDeps, "db">): CodexInPlaceRestart;
}

/** Records what a successful startup delivered, after it, and outside the fresh launch's commit (as the base: not made atomic with it). */
export interface SeatStartupContextWriter {
  record(input: Parameters<typeof writeStartupContext>[1]): void;
}

export interface SeatLifecyclePorts {
  readonly seats: SeatReader;
  readonly paneIdentity: SeatPaneIdentity;
  readonly inPlaceRestart: SeatInPlaceRestart;
  readonly startupContext: SeatStartupContextWriter;
}

/** One checked lifecycle store. Its collaborators cannot be replaced after construction. */
export abstract class SeatLifecycleStore {
  declare private readonly lifecycleStoreBrand: void;
  abstract readonly ports: SeatLifecyclePorts;
  abstract readonly rigRepo: RigRepository;
  abstract readonly sessionRecords: SessionRecords;
  abstract readonly eventBus: EventBus;
  abstract readonly seatWriter: SeatWriter;
}
