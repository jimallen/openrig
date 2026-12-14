import { randomUUID } from "node:crypto";
import { SEAT_MESSAGE_ID_PREFIX } from "../outbox-handler.js";

// The ids Seat Messaging mints for a message. Kept apart from the modules that read `ports.ts` at load, so the context's ports can
// publish them without a load cycle (workspaces-43k2.37).

/** Decision 39: startup and handover text carry a daemon-only id, so a restart still knows it (`pastesWhole` reads these prefixes). */
export const STARTUP_TEXT_PREFIX: string = `${SEAT_MESSAGE_ID_PREFIX}startup-`;
export const HANDOVER_TEXT_PREFIX: string = `${SEAT_MESSAGE_ID_PREFIX}handover-`;

/** A new message's id, when its caller named none. */
export function mintMessageId(): string {
  return `${SEAT_MESSAGE_ID_PREFIX}${randomUUID()}`;
}

export function startupTextId(occupantGeneration: string, startupAttemptId: string, sendOrder: number): string {
  return `${STARTUP_TEXT_PREFIX}${occupantGeneration}-${startupAttemptId}-${String(sendOrder)}`;
}

export function handoverTextId(successor: string, kind: string): string {
  return `${HANDOVER_TEXT_PREFIX}${successor}-${kind}`;
}
