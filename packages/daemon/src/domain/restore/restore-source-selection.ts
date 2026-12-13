/** The outcome of selecting a restore source before any capture or restore effect. */
export type RehydrateSource<Snapshot, Selection> =
  | { kind: "snapshot"; snapshot: Snapshot; selection: Selection; stale: false }
  | { kind: "current"; stale: boolean }
  | { kind: "unavailable"; stale: boolean; blockers: string[] };

/** A current-occupant snapshot wins; otherwise current state must be eligible. */
export function selectRehydrateSource<Snapshot, Selection>(
  automatic: { ok: true; snapshot: Snapshot; selection: Selection } | { ok: false },
  facts: { matchesCurrent: (snapshot: Snapshot) => boolean; currentEligibility: () => { ok: boolean; blockers: string[] } },
): RehydrateSource<Snapshot, Selection> {
  if (automatic.ok && automatic.snapshot && facts.matchesCurrent(automatic.snapshot)) {
    return { kind: "snapshot", snapshot: automatic.snapshot, selection: automatic.selection, stale: false };
  }
  const stale = automatic.ok && Boolean(automatic.snapshot);
  const eligibility = facts.currentEligibility();
  return eligibility.ok ? { kind: "current", stale } : { kind: "unavailable", stale, blockers: eligibility.blockers };
}
