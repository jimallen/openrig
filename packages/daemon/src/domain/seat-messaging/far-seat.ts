/** A legacy source row cannot be rebound safely after the remote reports it absent. */
export const UNBOUND_REMOTE_CLOSED_REASON = "The original remote node was not recorded; delivery could not be confirmed.";

const FAR_SEAT = /^far:([^:]+):(.+)$/;

/** The local row's destination. Never a seat's own name, and never `member@rig@host`, since a rig can share a host's name. */
export function farSeatName(hostId: string, seat: string): string {
  return `far:${hostId}:${seat}`;
}

export function parseFarSeat(seat: string): { hostId: string; seat: string } | null {
  const match = FAR_SEAT.exec(seat);
  const hostId = match?.[1];
  const targetSeat = match?.[2];
  return hostId !== undefined && targetSeat !== undefined ? { hostId, seat: targetSeat } : null;
}

