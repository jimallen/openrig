import { monotonicFactory } from "ulid";
import type { ULID } from "ulid";

/**
 * The one id source for every `sessions` and `bindings` row. A reader takes the latest row of a seat by `ORDER BY created_at DESC, id DESC` and `created_at` has second
 * resolution, so two ids minted in the same millisecond must still rise in minting order. A monotonic factory guarantees that only for the ids IT mints:
 * the SqliteSessionRecords adapter, the seat writer and the seat handover service all insert these rows (and the SQLite session-name lookup picks a binding by `ORDER BY id DESC`), so they share this one factory instead of owning one each (pocg.9.7.4, U12c-2 O1).
 */
export const mintSessionRowId: ULID = monotonicFactory();
