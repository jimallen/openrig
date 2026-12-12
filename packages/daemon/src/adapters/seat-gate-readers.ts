// Seat Messaging, stage S2: the daemon's read of the Pi and OMP gate, the `SeatGate` port over seat-gate.log. Read only: the runner owns
// the log.
//
// A forged marker leaves a `seen` line under its own nonce, so an id can have several lines and only the row's nonce says which is real.
// The port's `lookup` takes no nonce, so the row's nonce comes in through `nonceOf`: a seat confirms an id only under that nonce.

import fs from "node:fs";
import { storedInstantOrNull } from "../domain/sqlite-time.js";
import type { GateLookup, MessageId, SeatGate } from "../domain/seat-messaging/ports.js";
import { piSeatPaths } from "./pi-runner-protocol.js";
import { SEAT_GATE_VERSION } from "./seat-gate-marker.js";
import { gateLogRecord, seatGateLogPath } from "./seat-gate-store.js";

export interface PiSeatGateDeps {
  /** The Pi or OMP state root the seat's runner was launched with. */
  stateRoot: string;
  /** The nonce the message's row holds; null when it has none yet, which can confirm nothing. */
  nonceOf: (id: MessageId) => string | null;
}

export function piSeatGate(deps: PiSeatGateDeps): SeatGate {
  return {
    family: "pi",
    version: SEAT_GATE_VERSION,
    lookup: (seat: string, id: MessageId): Promise<GateLookup> => {
      try {
        let text: string;
        try {
          text = fs.readFileSync(seatGateLogPath(piSeatPaths(deps.stateRoot, seat).seatRoot), "utf8");
        } catch (err) {
          // No log yet: nothing has been marked at this seat, so nothing has arrived. Unavailable here would be a deadlock, because the first
          // marked block is what writes a log from an older runner, and the pump sends nothing while a gate cannot be read.
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return Promise.resolve({ kind: "not_seen" });
          return Promise.resolve({ kind: "unavailable", cause: (err as NodeJS.ErrnoException).code ?? "unreadable" });
        }
        const nonce = deps.nonceOf(id);
        const record = nonce === null ? null : gateLogRecord(text, { id, nonce });
        return Promise.resolve(record === null ? { kind: "not_seen" } : { kind: "seen", record: { id, recordedAt: storedInstantOrNull(record.at), recordedAtText: record.at, nonce } });
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}
