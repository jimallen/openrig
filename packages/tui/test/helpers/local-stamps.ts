// workspaces-9fa: a CLI line as the TUI shows it: the same fields, each served ISO time in the TUI's one local form.
import { localTime } from "../../src/time.js";

const ISO_STAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;

export function withLocalStamps(line: string, timeZone: string): string {
  return line.replace(ISO_STAMP, (stamp) => localTime(stamp, timeZone));
}

/** A served value as the TUI draws it: a value that is wholly a time, local; anything else, including the daemon's own sentences
 *  with a time inside them (levelReason, freshnessReason), as served. */
export function localIfStamp(value: string, timeZone: string): string {
  return new RegExp(`^${ISO_STAMP.source}$`).test(value) ? localTime(value, timeZone) : value;
}
