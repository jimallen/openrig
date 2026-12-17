/** Facts supplied by the target-rig port for a fork. */
export interface ForkTargetRig {
  name: string;
  seats: ReadonlySet<string>;
}

export type ForkTargetDecision =
  | { kind: "unavailable" }
  | { kind: "not_found" }
  | { kind: "conflict"; target: ForkTargetRig }
  | { kind: "ready"; target: ForkTargetRig };

export function decideForkImageTarget(target: ForkTargetRig | null | undefined, logicalId: string): ForkTargetDecision {
  if (target === undefined) return { kind: "unavailable" };
  if (target === null) return { kind: "not_found" };
  if (target.seats.has(logicalId)) return { kind: "conflict", target };
  return { kind: "ready", target };
}

export interface ForkImageNames {
  name: string;
  version: string;
}

export function chooseForkImageNames(member: string, name: string | undefined, version: string | undefined): ForkImageNames {
  const trimmedName = name?.trim();
  const trimmedVersion = version?.trim();
  return {
    name: trimmedName !== undefined && trimmedName.length > 0 ? trimmedName : `fork-${member}`,
    version: trimmedVersion !== undefined && trimmedVersion.length > 0 ? trimmedVersion : "1",
  };
}

export type ForkConvergenceOutcome = { ok: true } | { ok: false; code: string };
export type ForkTargetLookup = (rigId: string) => ForkTargetRig | null | undefined;
export interface ForkImageRetentionInput {
  installed: { dir: string } | undefined;
  outcome: ForkConvergenceOutcome | undefined;
  rigId: string;
  logicalId: string;
}
export type ForkImageRetention = { kind: "retain" } | { kind: "discard" } | { kind: "unknown"; error: unknown };

/** A conflict belongs to another seat; only retain our image for our own seat. */
export function decideForkImageRetention(input: ForkImageRetentionInput, lookup: ForkTargetLookup | undefined): ForkImageRetention {
  if (input.installed === undefined) return { kind: "discard" };
  if (input.outcome?.ok === true) return { kind: "retain" };
  if (input.outcome?.code === "member_conflict") return { kind: "discard" };
  try {
    return lookup?.(input.rigId)?.seats.has(input.logicalId) === true ? { kind: "retain" } : { kind: "discard" };
  } catch (error) {
    return { kind: "unknown", error };
  }
}
