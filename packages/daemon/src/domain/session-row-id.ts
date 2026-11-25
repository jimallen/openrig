import { monotonicFactory } from "ulid";

/**
 * The one id source for every `sessions` row. A reader takes the latest row of a seat by `ORDER BY created_at DESC, id DESC` and `created_at` has second
 * resolution, so two ids minted in the same millisecond must still rise in minting order. A monotonic factory guarantees that only for the ids IT mints:
 * the SessionRegistry and the SqliteSessionRecords adapter (U12c-6b-3) both insert sessions rows, so they share this one factory instead of owning one each.
 */
export const mintSessionRowId = monotonicFactory();
