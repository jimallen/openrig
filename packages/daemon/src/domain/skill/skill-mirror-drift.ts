/** Result of checking whether mirrored skills in a source checkout have drifted from canonical specs. */
export type MirrorDriftSafeResult =
  | { ok: true; skipped: false; stale: boolean; changes: string[] }
  // Not a source checkout (an installed package): the check has nothing to compare and is skipped.
  | { ok: true; skipped: true; reason: string }
  | { ok: false; reason: string };
