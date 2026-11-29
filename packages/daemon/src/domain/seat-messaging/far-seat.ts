const FAR_SEAT = /^far:([^:]+):(.+)$/;

/** The local row's destination. Never a seat's own name, and never `member@rig@host`, since a rig can share a host's name. */
export function farSeatName(hostId: string, seat: string): string {
  return `far:${hostId}:${seat}`;
}

export function parseFarSeat(seat: string): { hostId: string; seat: string } | null {
  const match = FAR_SEAT.exec(seat);
  return match ? { hostId: match[1]!, seat: match[2]! } : null;
}

