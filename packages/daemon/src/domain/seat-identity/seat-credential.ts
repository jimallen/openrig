// workspaces-8en0 (kzjz option 2): the per-seat launch credential, the seat-identity context's value object.
//
// The daemon mints one at every seat process it starts (handoffs/workspaces-8en0.md §3, §5) and gives it to that process in its environment
// (OPENRIG_SEAT_CREDENTIAL), through the launch channels that never put a value in an argv or a label. The seat's CLI sends it back in
// X-OpenRig-Seat-Credential, and the daemon maps it to the seat (seat-credentials.ts). It proves "this request came from the process the
// daemon launched for this seat's current tenure", against mistakes: a mistyped, stale or copied OPENRIG_SESSION_NAME, and a paired host.
// It does not stop code running as the daemon's own user, which can read another process's environment (kzjz threat line, Jim 2026-11-28).
//
// The value is a fixed prefix and 32 random bytes, base64url: the prefix lets redaction (transcript-redaction.ts) and outside secret
// scanners recognise a pasted value. The value object never prints it: toString and toJSON give the redacted form.

/** The environment name the launch channels carry. It holds none of KEY, SECRET or TOKEN, so Codex's shell-environment default excludes
 *  (`*KEY*`, `*SECRET*`, `*TOKEN*`) cannot strip it from the seat's tool shells. */
export const SEAT_CREDENTIAL_ENV = "OPENRIG_SEAT_CREDENTIAL";
/** The request header the CLI sends it in, to its own daemon only (cli client.ts). */
export const SEAT_CREDENTIAL_HEADER = "x-openrig-seat-credential";
export const SEAT_CREDENTIAL_PREFIX = "orseat1_";
/** 32 bytes as unpadded base64url. */
const SEAT_CREDENTIAL_BODY_LENGTH = 43;
const SEAT_CREDENTIAL_SHAPE = /^orseat1_[A-Za-z0-9_-]{43}$/;

export class SeatCredential {
  private readonly value: string;
  private constructor(value: string) {
    this.value = value;
  }

  /** From the random source's output (43 base64url characters). Throws on any other shape: a source that returns the wrong length is a bug. */
  static fromRandom(body: string): SeatCredential {
    if (body.length !== SEAT_CREDENTIAL_BODY_LENGTH || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error("seat credential source returned a malformed value");
    return new SeatCredential(`${SEAT_CREDENTIAL_PREFIX}${body}`);
  }

  /** A presented value, or null when it is not a seat credential at all (wrong prefix, length or alphabet): such a value names no seat and is
   *  never looked up. */
  static parse(presented: string | null | undefined): SeatCredential | null {
    const value = presented?.trim();
    return value && SEAT_CREDENTIAL_SHAPE.test(value) ? new SeatCredential(value) : null;
  }

  /** The value itself, for the one place that needs it: the launch environment of the seat it was minted for, and the store's digest. */
  reveal(): string {
    return this.value;
  }

  toString(): string {
    return `${SEAT_CREDENTIAL_PREFIX}…redacted`;
  }

  toJSON(): string {
    return this.toString();
  }
}
