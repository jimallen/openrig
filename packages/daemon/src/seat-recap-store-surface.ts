// OPR.0.5.3.5 mini-req 7 — the seat-recap-store subpath surface: the CLI's
// recap-write verb (the outgoing occupant's boundary write) consumes the ONE
// store through this export so supersession + the addressability gate have a
// single home. Same pattern as the other subpath surfaces beside it.
//
// workspaces-egy6.1 S3b: the store's functions take their disk shelf as an
// explicit first parameter. This surface is composition-side: it binds them over
// the node adapter as plain functions (no installed default, no setter), so the
// CLI's call sites stay as they were. The daemon's own callers get the shelf from startup.ts.
import { createNodeSeatRecapShelf } from "./adapters/node-seat-recap-shelf.js";
import { systemClock } from "./adapters/system-clock.js";
import { listRecapChain as listChain, writeSeatRecap as writeRecap } from "./domain/context-packs/seat-recap-store.js";
import type { Clock } from "./domain/time-values.js";

export { validateRecapContract, RECAP_FILENAME, RecapWriteError } from "./domain/context-packs/seat-recap-store.js";
export type { RecapChainEntry, RecapContractFinding } from "./domain/context-packs/seat-recap-store.js";

export function writeSeatRecap(opts: { seatDir: string; content: string; clock?: Clock }): void {
  writeRecap(createNodeSeatRecapShelf(), { seatDir: opts.seatDir, content: opts.content, clock: opts.clock ?? systemClock });
}

export function listRecapChain(seatDir: string): ReturnType<typeof listChain> {
  return listChain(createNodeSeatRecapShelf(), seatDir);
}
