import { SEAT_LOGICAL_SEPARATOR, SEAT_NAME_SEPARATOR, SEAT_RIG_SEPARATOR } from "../domain/session-name.js";

/** SQL equivalent of composeSeatName; arguments are trusted SQL expressions authored by the adapter. */
export function composeSeatNameSql(logicalIdExpression: string, rigNameExpression: string): string {
  return `replace(${logicalIdExpression}, '${SEAT_LOGICAL_SEPARATOR}', '${SEAT_NAME_SEPARATOR}') || '${SEAT_RIG_SEPARATOR}' || ${rigNameExpression}`;
}

/** SQL equivalent of canonicalSeatNameOf; arguments are trusted SQL expressions. */
export function canonicalSeatNameSql(logicalIdExpression: string, rigNameExpression: string): string {
  const dot = `instr(${logicalIdExpression}, '${SEAT_LOGICAL_SEPARATOR}')`;
  return `(CASE WHEN ${dot} = 0 THEN ${logicalIdExpression} || '${SEAT_RIG_SEPARATOR}' || ${rigNameExpression}
    WHEN ${dot} > 1 AND ${dot} < length(${logicalIdExpression})
      THEN substr(${logicalIdExpression}, 1, ${dot} - 1) || '${SEAT_NAME_SEPARATOR}' || substr(${logicalIdExpression}, ${dot} + 1) || '${SEAT_RIG_SEPARATOR}' || ${rigNameExpression}
    ELSE NULL END)`;
}
