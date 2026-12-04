// Pure domain port and decider for proving a live Pi seat's resume identity
// during full-restore reconciliation (Roadmap #41).
//
// Domain core: zero infrastructure or adapter imports. The Pi adapter reads
// runner-state.json + session-file existence and hands this core-owned value
// through the PiSeatIdentityReader port wired at startup.ts.

export interface PiSeatLiveIdentity {
  readonly ready: boolean;
  readonly alive: boolean;
  readonly exited: boolean;
  readonly sessionFile: string | null;
  readonly sessionFileExists: boolean;
  readonly launchId: string | null;
}

export type PiSeatIdentityReader = (sessionName: string) => PiSeatLiveIdentity | null;

/**
 * Authoritative domain proof: does a Pi seat's runner sidecar positively prove
 * it is alive, ready, un-exited, and serving the exact recorded session file?
 */
export function piLiveIdentityMatchesResume(
  live: PiSeatLiveIdentity | null,
  expectedSessionFile: string | null,
): boolean {
  if (!live || !expectedSessionFile) return false;
  return (
    live.ready
    && live.alive
    && !live.exited
    && live.sessionFileExists
    && live.sessionFile === expectedSessionFile
  );
}
