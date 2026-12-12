import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ReplacementReturnItem, ReplacementReturnMember, ReplacementReturns } from "../domain/seat-messaging/replacement-returns.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

type CohortIdentity = readonly ["node", string] | readonly ["legacy", string, string | null];
interface OpenCohort { cohort_key: string; sender: string; seal: number }

function identityOf(member: ReplacementReturnMember): CohortIdentity {
  return member.target.kind === "node" ? ["node", member.target.nodeId] : ["legacy", member.seat, member.generation];
}

/** SQLite serializes the settle/enrol/seal transaction across both delivery drivers. */
export class SqliteReplacementReturns implements ReplacementReturns {
  private readonly db: Database.Database;
  constructor(db: Database.Database) { this.db = db; bindSqliteConnection(this, db); }

  settle(member: ReplacementReturnMember, settleRow: () => boolean, createAtSeal: (item: ReplacementReturnItem) => void): void {
    this.db.transaction(() => {
      if (!settleRow()) return;
      const key = JSON.stringify(identityOf(member));
      const existing = this.db.prepare("SELECT cohort_key, sender, seal FROM replacement_returns WHERE cohort_key = ? AND sender = ? AND state = 'open'").get(key, member.sender) as OpenCohort | undefined;
      const next = existing?.seal ?? ((this.db.prepare("SELECT coalesce(max(seal), 0) + 1 AS seal FROM replacement_returns WHERE cohort_key = ? AND sender = ?").get(key, member.sender) as { seal: number }).seal);
      if (!existing) this.db.prepare("INSERT INTO replacement_returns(cohort_key, sender, seal, state) VALUES (?, ?, ?, 'open')").run(key, member.sender, next);
      this.db.prepare("INSERT OR IGNORE INTO replacement_return_members(message_id, cohort_key, sender, seal, verdict) VALUES (?, ?, ?, ?, ?)").run(member.id, key, member.sender, next, member.verdict);
      this.sealIfReady({ cohort_key: key, sender: member.sender, seal: next }, createAtSeal);
    })();
  }

  sweep(createAtSeal: (item: ReplacementReturnItem) => void): void {
    this.db.transaction(() => {
      this.sealOpenCohorts(createAtSeal);
    })();
  }

  settleWithoutReturn(id: ReplacementReturnMember["id"], settleRow: () => boolean, createAtSeal: (item: ReplacementReturnItem) => void): boolean {
    return this.db.transaction(() => {
      if (!settleRow()) return false;
      this.sealForMessage(id, createAtSeal);
      return true;
    })();
  }

  sealForMessage(id: string, createAtSeal: (item: ReplacementReturnItem) => void): void {
    const row = this.db.prepare(`SELECT sender_session AS sender, destination_session AS seat, target_node_id AS node, target_node_recorded AS recorded,
      occupant_generation AS generation FROM outbox_entries WHERE outbox_id = ?`).get(id) as
      { sender: string; seat: string; node: string | null; recorded: number; generation: string | null } | undefined;
    if (!row) return;
    const identity: CohortIdentity = row.recorded !== 1 || row.node === null ? ["legacy", row.seat, row.generation] : ["node", row.node];
    const cohort = this.db.prepare("SELECT cohort_key, sender, seal FROM replacement_returns WHERE cohort_key = ? AND sender = ? AND state = 'open'")
      .get(JSON.stringify(identity), row.sender) as OpenCohort | undefined;
    if (cohort) this.sealIfReady(cohort, createAtSeal);
  }

  private sealOpenCohorts(createAtSeal: (item: ReplacementReturnItem) => void): void {
    const open = this.db.prepare("SELECT cohort_key, sender, seal FROM replacement_returns WHERE state = 'open' ORDER BY cohort_key, sender, seal").all() as OpenCohort[];
    for (const cohort of open) this.sealIfReady(cohort, createAtSeal);
  }

  private sealIfReady(cohort: OpenCohort, createAtSeal: (item: ReplacementReturnItem) => void): void {
    const identity: unknown = JSON.parse(cohort.cohort_key);
    if (!Array.isArray(identity)) throw new Error("Invalid retired target cohort identity");
    let pending: unknown;
    if (identity.length === 2 && identity[0] === "node" && typeof identity[1] === "string") {
      pending = this.db.prepare("SELECT 1 FROM outbox_entries WHERE sender_session = ? AND target_node_id = ? AND target_node_recorded = 1 AND retired_at IS NULL AND ((message_state IN ('accepted', 'attempting') OR message_state IS NULL) AND delivery_state IN ('pending', 'sending', 'retained')) LIMIT 1").get(cohort.sender, identity[1]);
    } else if (identity.length === 3 && identity[0] === "legacy" && typeof identity[1] === "string" && (identity[2] === null || typeof identity[2] === "string")) {
      pending = this.db.prepare("SELECT 1 FROM outbox_entries WHERE sender_session = ? AND destination_session = ? AND occupant_generation IS ? AND (target_node_id IS NULL OR target_node_recorded <> 1) AND retired_at IS NULL AND ((message_state IN ('accepted', 'attempting') OR message_state IS NULL) AND delivery_state IN ('pending', 'sending', 'retained')) LIMIT 1").get(cohort.sender, identity[1], identity[2]);
    } else throw new Error("Invalid retired target cohort identity");
    if (pending !== undefined) return;
    const members = this.db.prepare(`SELECT m.message_id AS id, m.verdict, o.body, o.destination_session AS seat
      FROM replacement_return_members m JOIN outbox_entries o ON o.outbox_id = m.message_id
      WHERE m.cohort_key = ? AND m.sender = ? AND m.seal = ? ORDER BY o.rowid`).all(cohort.cohort_key, cohort.sender, cohort.seal) as Array<{ id: string; verdict: "absent" | "unknown"; body: string; seat: string }>;
    if (members.length === 0) throw new Error("Cannot seal an empty replacement return");
    const qitemId = `qitem-returned-cohort-${createHash("sha256").update(`${cohort.cohort_key}\0${cohort.sender}\0${cohort.seal}`).digest("hex")}`;
    createAtSeal({ qitemId, sender: cohort.sender, seat: members[0]!.seat,
      absent: members.filter((row) => row.verdict === "absent"), unknown: members.filter((row) => row.verdict === "unknown") });
    this.db.prepare(`UPDATE outbox_entries SET ack_detail = ? WHERE outbox_id IN
      (SELECT message_id FROM replacement_return_members WHERE cohort_key = ? AND sender = ? AND seal = ?)`)
      .run(qitemId, cohort.cohort_key, cohort.sender, cohort.seal);
    this.db.prepare("UPDATE replacement_returns SET state = 'sealed', qitem_id = ? WHERE cohort_key = ? AND sender = ? AND seal = ? AND state = 'open'").run(qitemId, cohort.cohort_key, cohort.sender, cohort.seal);
  }
}
