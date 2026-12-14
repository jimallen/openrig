import type { ClassifierOccupant, ClassifierOccupants } from "./classification-ports.js";

/** A session has one current running classifier occupant only when its tenure is unambiguous. */
export function classifierOccupant(occupants: ClassifierOccupants, session: string): ClassifierOccupant | null {
  const rows = occupants.candidatesFor(session);
  return rows.length === 1 && rows[0]!.generation ? rows[0]! : null;
}

export class ClassifierOccupantChanged extends Error {
  readonly code = "occupant_changed";
  constructor() {
    super("Classifier occupant is unavailable or changed; do not reuse its lease.");
  }
}

/** An old occupant cannot reuse a lease after its session gets a new tenure. */
export function requireCurrentClassifierOccupant(
  occupants: ClassifierOccupants | undefined,
  session: string,
  expectedGeneration: string | undefined,
): void {
  if (expectedGeneration === undefined) return;
  if (!occupants || classifierOccupant(occupants, session)?.generation !== expectedGeneration) {
    throw new ClassifierOccupantChanged();
  }
}
