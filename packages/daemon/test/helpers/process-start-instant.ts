import { instantOfProcessStartStamp, processStartInstantOrNull, processStartStampOf, type ProcessStartInstant } from "../../src/domain/process-start-stamp.js";

/** A fixture's ProcessStartInstant (workspaces-43k2.99): epoch ms, finite, or the fixture is wrong and this throws. */
export function processStartInstant(epochMs: number): ProcessStartInstant {
  const instant = processStartInstantOrNull(epochMs);
  if (instant === null) throw new Error(`fixture start ${String(epochMs)} is not an instant`);
  return instant;
}

/** A fixture's ProcessStartInstant from a start written in the stored stamp layout ("Sun Dec  6 21:00:00 2026", local time). */
export function processStartInstantOfText(text: string): ProcessStartInstant {
  const instant = instantOfProcessStartStamp(text);
  if (instant === null) throw new Error(`fixture start ${JSON.stringify(text)} is not in the stamp layout`);
  return instant;
}

/** The text ps prints for a start at epoch ms (C locale, local time, the day padded), which is also the stored stamp layout. */
export function psStartText(epochMs: number): string {
  return processStartStampOf(processStartInstant(epochMs));
}
