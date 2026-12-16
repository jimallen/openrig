// workspaces-rang: this host's terminal core (hc) as the seat context's SeatTerminals. One `terminal.list` (live terminals) per read, bounded in time;
// a seat's terminal is the one named hcTerminalName(seat) AND labelled openrig.seat=<seat>, the pair the seat host writes at launch (hc-host.ts) and
// hc-lifecycle.ts checks, so a terminal that only shares the name is not taken for the seat. Opening a connection never starts a core. Any failure
// (no core, a refused core, a timeout, an answer without a terminal list) is UNKNOWN, never "no terminals": that would make every seat unknown
// anyway, but a reason says why.
import type { HcClient, HcTerminal } from "./hc-client.js";
import { SEAT_LABEL, hcTerminalName } from "./hc-seat.js";
import type { PlacementSeat, SeatTerminals, SeatTerminalsReading } from "../domain/seat-placement/seat-placement.js";

export const SEAT_TERMINALS_TIMEOUT_MS = 5_000;

export function hcSeatTerminals(client: Pick<HcClient, "call"> | undefined, timeoutMs: number = SEAT_TERMINALS_TIMEOUT_MS): SeatTerminals {
  return {
    async addresses(seats: readonly PlacementSeat[]): Promise<SeatTerminalsReading> {
      if (!client) return { kind: "unknown", reason: "this daemon runs no hc terminal core" };
      let listed: unknown;
      try {
        listed = await client.call<{ terminals: HcTerminal[] }>("terminal.list", {}, { timeoutMs });
      } catch (err) {
        return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
      }
      const terminals = (listed as { terminals?: unknown } | null)?.terminals;
      if (!Array.isArray(terminals)) return { kind: "unknown", reason: "the hc core's terminal list is unreadable" };
      const byName: Map<string, { labels?: Record<string, unknown>; address?: unknown }> = new Map();
      for (const raw of terminals as unknown[]) {
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as { name?: unknown; labels?: unknown; address?: unknown };
        if (typeof entry.name !== "string") continue;
        byName.set(entry.name, {
          ...(entry.labels && typeof entry.labels === "object" ? { labels: entry.labels as Record<string, unknown> } : {}),
          address: entry.address,
        });
      }
      const addressOf: Map<string, string> = new Map();
      for (const seat of seats) {
        const t = byName.get(hcTerminalName(seat.sessionName));
        if (t && t.labels?.[SEAT_LABEL] === seat.sessionName && typeof t.address === "string" && t.address !== "") addressOf.set(seat.sessionName, t.address);
      }
      return { kind: "read", addressOf };
    },
  };
}
