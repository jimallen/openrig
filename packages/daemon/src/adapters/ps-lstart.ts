// workspaces-43k2.99 (F201, HEX-002): ps's start column, read at the OS boundary. `ps -o lstart=` prints a locale-bound date;
// every ps read here runs in the C locale ("Wed Nov  4 16:48:27 2026", local time, to the second). This is the one reader of
// that text: the ps adapters hand the domain a ProcessStartInstant, never the text.
import { processStartInstantOrNull, type ProcessStartInstant } from "../domain/process-start-stamp.js";

/** The instant a C-locale `ps` lstart names, or null when the text is not one. */
export function parsePsLstart(lstart: string): ProcessStartInstant | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d+)\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})$/.exec(lstart.trim());
  if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined || m[4] === undefined) return null;
  return processStartInstantOrNull(Date.parse(`${m[1]} ${m[2]}, ${m[4]} ${m[3]}`));
}
