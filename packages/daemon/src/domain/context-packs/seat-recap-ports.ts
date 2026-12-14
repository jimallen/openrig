// workspaces-egy6.1 S3b (HEX-001): the seat's authored recap reaches the disk only through this port, in the recap store's own words.
// A node adapter (adapters/node-seat-recap-shelf.ts) implements it; the composition root hands it to the daemon's callers and the CLI surface binds it.
// What the names are (RECAP.md, the superseded chain directory, the RECAP-<stamp>[-N].md grammar) and the addressability gate stay in the domain; the shelf never composes a name.

/** Maximum archive names tried during a single recap publication. */
export const MAX_RECAP_ARCHIVE_ATTEMPTS = 1000;

/** No archive name was available within the publication's collision limit. */
export class RecapArchiveCollisionError extends Error {
  constructor(seatDir: string) {
    super(`Could not archive the current recap in ${seatDir}: ${String(MAX_RECAP_ARCHIVE_ATTEMPTS)} archive names collided.`);
    this.name = "RecapArchiveCollisionError";
  }
}

/** Where a seat's recap lives and what its archive files are called; every name comes from the domain. */
export interface RecapLayout {
  /** The seat's current recap file name. */
  readonly currentName: string;
  /** The directory (inside the seat directory) that holds superseded recaps. */
  readonly chainDirName: string;
  /** The name of the archive file for the given collision attempt (1 for the bare name, 2+ after a collision). */
  readonly archiveNameFor: (attempt: number) => string;
}

export interface SeatRecapShelf {
  /** Whether the seat holds a current recap. */
  hasCurrent(seatDir: string, currentName: string): boolean;
  /** The names in the superseded chain directory, in listing order; none when there is no chain or it cannot be listed. */
  chainFileNames(seatDir: string, chainDirName: string): string[];
  /**
   * Publish `content` as the seat's current recap.
   *
   * INVARIANT (publish-complete-or-leave-as-was): the complete new bytes are published and the previous recap is archived byte-for-byte first,
   * or the seat is left exactly as it was. A failed attempt never supersedes the current recap, never replaces an existing archive on a name
   * collision (the attempt number advances instead), and leaves none of its own staging or archive files behind. Exhaustion raises
   * RecapArchiveCollisionError; other failures are the disk's own error.
   */
  publishCurrent(seatDir: string, content: string, layout: RecapLayout): void;
}

/** The compaction seam's restore-pending markers, one text file per seat. */
export interface RestorePendingMarkerSource {
  /** The marker's text, or null when there is none. */
  read(markerPath: string): string | null;
}
