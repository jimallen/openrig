import { SEAT_LOGICAL_SEPARATOR, SEAT_NAME_SEPARATOR, SEAT_RIG_SEPARATOR } from "../domain/session-name.js";

/** SQL equivalent of composeSeatName; arguments are trusted SQL expressions authored by the adapter. */
export function composeSeatNameSql(logicalIdExpression: string, rigNameExpression: string): string {
  return `replace(${logicalIdExpression}, '${SEAT_LOGICAL_SEPARATOR}', '${SEAT_NAME_SEPARATOR}') || '${SEAT_RIG_SEPARATOR}' || ${rigNameExpression}`;
}
