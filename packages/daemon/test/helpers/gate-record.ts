// workspaces-pocg.15.1: a gate's record of a message's arrival, with the time as the gates mint it (an Instant and the text it came from).
import type { GateRecord, MessageId } from "../../src/domain/seat-messaging/ports.js";
import { parseInstant } from "../../src/domain/time-values.js";

export function gateRecordAt(id: MessageId, at: string, nonce: string | null = null): GateRecord {
  return { id, recordedAt: parseInstant(at), recordedAtText: at, nonce };
}
