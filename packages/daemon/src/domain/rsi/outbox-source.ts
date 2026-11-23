import { OutboxHandler, type OutboxUnsettledQuestions } from "../outbox-handler.js";
import type Database from "better-sqlite3";
import { RSI_OUTBOX_UNSETTLED } from "./detector-ids.js";
import { namedRows } from "../named-rows.js";
import {
  RsiFindingSource, hoursBefore, partitionText, sortedParts,
  type RsiFindingSourceDeps, type SourceContext, type SourceResult,
} from "./finding-builder.js";

/**
 * D8: outbox state never settles. Rev1 names the symptom (10,302 `transport:v1` rows `pending`)
 * but no threshold, so the narrowest reading is used (listed in the PR report): per
 * `identity_provenance`, at least 10 un-retired rows dispatched in the trailing 7 days are still
 * `pending` more than 24 h after dispatch. A retired row was deliberately taken out of play and
 * is not judged at all. Neither is a manual audit row (`POST /outbox/record`, daemon-stamped with
 * OUTBOX_ORIGIN_MANUAL_RECORD_TAG): it records an event and has no delivery to settle (OF-77).
 *
 * The 7-day lower bound (Jim's decision) lets the detector go quiet once the send path is fixed:
 * the outbox has no retention, so legacy `pending` rows would otherwise fire forever. Rows older
 * than the bound are reported as context (`legacy`), never counted.
 *
 * One grouped statement over the table (index outbox_entries.delivery_state is not needed: the
 * table is small and the cost is a single pass).
 */
export const OUTBOX_UNSETTLED_MIN_AGE_HOURS = 24;
export const OUTBOX_UNSETTLED_LOOKBACK_HOURS = 24 * 7;
export const OUTBOX_UNSETTLED_MIN_ROWS = 10;

interface Provenance { hits: number; legacyPending: number; firstId: number; lastId: number; firstSeen: string; lastSeen: string }

export class OutboxUnsettledSource extends RsiFindingSource {
  readonly name = "rsi-outbox-unsettled";
  readonly detectors = [RSI_OUTBOX_UNSETTLED];
  private cached: { db: Database.Database; questions: OutboxUnsettledQuestions } | undefined;

  /** The questions over the read's own (read-only) connection. TRANSITIONAL: the default is the outbox's SQLite implementation, built here until
   *  workspaces-pocg.17 moves that class to adapters/ and the composition root hands it in. */
  constructor(deps: RsiFindingSourceDeps, private readonly questionsOf: (db: Database.Database) => OutboxUnsettledQuestions = (db) => new OutboxHandler(db)) {
    super(deps);
  }

  private outboxQuestions(db: Database.Database): OutboxUnsettledQuestions {
    if (this.cached?.db !== db) this.cached = { db, questions: this.questionsOf(db) };
    return this.cached.questions;
  }

  protected query({ db, now, limit }: SourceContext): SourceResult {
    const stale = hoursBefore(now, OUTBOX_UNSETTLED_MIN_AGE_HOURS).toISOString();
    const lookback = hoursBefore(now, OUTBOX_UNSETTLED_LOOKBACK_HOURS).toISOString();
    const rows = this.outboxQuestions(db).unsettledGroups(lookback, stale);

    // OF-168: a row whose tags are not JSON is counted above as an ordinary row (the read treats its tags as empty), though it may be a
    // manual record that the read leaves out. The direction is an over-count; the coverage row names how many, so it is not silent.
    // The ids are fetched only when the grouped read counted any, so a clean read stays ONE statement.
    const damagedCount = rows.reduce((sum, row) => sum + row.damaged, 0);
    const unreadableTags = damagedCount === 0 ? [] : this.outboxQuestions(db).unreadableTagRows();
    const note = damagedCount > 0
      ? `${damagedCount} un-retired outbox row(s) (${namedRows(unreadableTags, damagedCount)}) have tags that are not readable JSON and were counted as ordinary rows; any that is a manual record would be left out if its tags could be read. Repair or remove the rows.`
      : undefined;

    const provenances = new Map<string, Provenance>();
    const states = new Map<string, number>();
    for (const row of rows) {
      states.set(row.state, (states.get(row.state) ?? 0) + row.n);
      const p = provenances.get(row.prov) ?? { hits: 0, legacyPending: 0, firstId: Infinity, lastId: -Infinity, firstSeen: "", lastSeen: "" };
      if (row.state === "pending" && row.band === "window") {
        p.hits += row.n;
        p.firstId = Math.min(p.firstId, row.first_id);
        p.lastId = Math.max(p.lastId, row.last_id);
        if (p.firstSeen === "" || row.first_seen < p.firstSeen) p.firstSeen = row.first_seen;
        if (row.last_seen > p.lastSeen) p.lastSeen = row.last_seen;
      }
      if (row.state === "pending" && row.band === "legacy") p.legacyPending += row.n;
      provenances.set(row.prov, p);
    }
    const firing = [...provenances.entries()].filter(([, p]) => p.hits >= OUTBOX_UNSETTLED_MIN_ROWS)
      .sort(([ka, a], [kb, b]) => b.hits - a.hits || (ka < kb ? -1 : ka > kb ? 1 : 0));
    const quiet = provenances.size - firing.length;
    const stateParts = sortedParts(states);

    return {
      total: firing.length, unit: "identity provenances", order: "stale pending rows desc, provenance",
      ...(note !== undefined ? { note } : {}),
      findings: firing.slice(0, limit).map(([prov, p]) => ({
        detectorId: RSI_OUTBOX_UNSETTLED, className: "outbox-pending-never-settles", subjectKey: `provenance:${prov}`,
        scope: { type: "instance", instanceId: this.deps.instanceId },
        count: p.hits, controlTotal: quiet, population: provenances.size,
        firstSeq: p.firstId, lastSeq: p.lastId, firstSeen: p.firstSeen, lastSeen: p.lastSeen,
        summary: `${p.hits} outbox rows from ${prov} dispatched in the last ${OUTBOX_UNSETTLED_LOOKBACK_HOURS / 24} days are still pending more than ${OUTBOX_UNSETTLED_MIN_AGE_HOURS} h after dispatch.`,
        threshold: `at least ${OUTBOX_UNSETTLED_MIN_ROWS} un-retired outbox rows of one identity_provenance, dispatched within ${OUTBOX_UNSETTLED_LOOKBACK_HOURS / 24} days, are pending more than ${OUTBOX_UNSETTLED_MIN_AGE_HOURS} h after ts_dispatched`,
        explanation: `${firing.length} provenance(s) fire and ${quiet} do not, out of ${provenances.size}. ${p.legacyPending} older pending row(s) of this provenance are outside the window and not counted. Un-retired outbox entries by delivery state: ${partitionText(stateParts)}. Fix lands in OpenRig code (a send path that never settles its row).`,
        suggestedInspection: `Inspect the send path that writes ${prov} outbox rows and whether it ever calls markDelivered or markFailed.`,
      })),
    };
  }
}
