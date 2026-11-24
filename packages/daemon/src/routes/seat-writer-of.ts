// The seat context's writer a route hands on (workspaces-pocg.10.5.6): createApp puts the one SeatWriter on the context; an app built without it has nothing to write seat state through.
import type { SeatWriter } from "../domain/seat/seat-writer.js";

export function seatWriterOf(c: { get: (key: never) => unknown }): SeatWriter {
  const writer = c.get("seatWriter" as never) as SeatWriter | undefined;
  if (!writer) throw new Error("seatWriter is not wired into this app");
  return writer;
}
