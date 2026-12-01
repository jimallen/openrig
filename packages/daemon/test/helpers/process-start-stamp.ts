import { processStartStampOrNull, type ProcessStartStamp } from "../../src/domain/process-start-clock.js";

/** A fixture's ProcessStartStamp (workspaces-pocg.15): the text must be a `ps` lstart start, or the fixture is wrong and this throws. */
export function processStart(text: string): ProcessStartStamp {
  const stamp = processStartStampOrNull(text);
  if (!stamp) throw new Error(`fixture start ${JSON.stringify(text)} is not a ps lstart start`);
  return stamp;
}
