// workspaces-d3a7: applied database schema version value object and outbound read port.
// Pure domain module: zero I/O, zero database imports.

/** Immutable snapshot of the database's applied migration state. */
export interface AppliedSchemaVersion {
  /** Lexicographically latest applied migration name, or null when no migrations are applied. */
  readonly version: string | null;
  /** Total number of applied migrations recorded by the persistence store. */
  readonly appliedCount: number;
}

/** Outbound persistence port for reading the daemon's applied schema version. */
export interface SchemaVersionReader {
  readAppliedSchema(): AppliedSchemaVersion;
}

/**
 * Construct an AppliedSchemaVersion while enforcing its domain invariants:
 * - appliedCount is a non-negative safe integer;
 * - appliedCount === 0 iff version === null;
 * - appliedCount > 0 requires a non-empty migration name.
 */
export function createAppliedSchemaVersion(
  version: string | null,
  appliedCount: number,
): AppliedSchemaVersion {
  if (!Number.isSafeInteger(appliedCount) || appliedCount < 0) {
    throw new RangeError(`AppliedSchemaVersion invariant violated: appliedCount must be a non-negative integer, got ${String(appliedCount)}`);
  }
  if (appliedCount === 0) {
    if (version !== null) {
      throw new RangeError(`AppliedSchemaVersion invariant violated: version must be null when appliedCount is 0, got ${JSON.stringify(version)}`);
    }
    return Object.freeze({ version: null, appliedCount: 0 });
  }
  if (version === null || version.trim().length === 0) {
    throw new RangeError("AppliedSchemaVersion invariant violated: version must be a non-empty migration name when appliedCount > 0");
  }
  return Object.freeze({ version, appliedCount });
}

/**
 * Read the schema version once through the port at daemon boot and serve that
 * immutable snapshot on every subsequent read so /healthz performs zero I/O.
 */
export function snapshotSchemaVersionReader(reader: SchemaVersionReader): SchemaVersionReader {
  const snapshot = reader.readAppliedSchema();
  return {
    readAppliedSchema: () => snapshot,
  };
}
