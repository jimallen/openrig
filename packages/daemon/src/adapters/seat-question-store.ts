import type Database from "better-sqlite3";
import { questionKeyOf, turnEndAbandons, type SeatQuestionRepository, type SeatQuestionRow, type SeatQuestionState } from "../domain/seat-question-policy.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { storedTimeOf, type Instant } from "../domain/time-values.js";

// OF-278 — the SQLite side of the record of questions seats put to the human (migration 128). Every move is a compare-and-set on `state`.

interface Row {
  id: string; rig_id: RigId; node_id: NodeId; session_name: SessionName; generation: string | null; state: string; tool_input: string;
  asked_at: string; due_at: string | null; settled_at: string | null; logged_at: string | null; noted_at: string | null; answers: string | null; note: string | null;
}

const storedOrNull = (text: string | null) => text === null ? null : storedTimeOf(text);

function toRow(r: Row): SeatQuestionRow {
  const parse = (text: string | null): unknown => { try { return text === null ? null : JSON.parse(text); } catch { return null; } };
  return {
    id: r.id, rigId: r.rig_id, nodeId: r.node_id, sessionName: r.session_name, generation: r.generation, state: r.state as SeatQuestionState,
    toolInput: parse(r.tool_input), askedAt: storedTimeOf(r.asked_at), dueAt: storedOrNull(r.due_at), settledAt: storedOrNull(r.settled_at),
    loggedAt: storedOrNull(r.logged_at), notedAt: storedOrNull(r.noted_at),
    answers: parse(r.answers) as Record<string, string> | null, note: r.note,
  };
}

/** Every move is a compare-and-set on `state`, so the database, not memory, says what became of a question. */
export class SqliteSeatQuestionStore implements SeatQuestionRepository {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  get(id: string): SeatQuestionRow | null {
    const row = this.db.prepare("SELECT * FROM seat_questions WHERE id = ?").get(id) as Row | undefined;
    return row ? toRow(row) : null;
  }

  insert(row: { id: string; rigId: RigId; nodeId: NodeId; sessionName: SessionName; generation: string | null; state: "waiting" | "held"; toolInput: unknown; askedAt: Instant; dueAt: Instant | null; note: string | null }): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO seat_questions (id, rig_id, node_id, session_name, generation, state, tool_input, asked_at, due_at, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.rigId, row.nodeId, row.sessionName, row.generation, row.state, JSON.stringify(row.toolInput), row.askedAt, row.dueAt, row.note).changes === 1;
  }

  /** waiting -> answered_auto, once. The single writer of the answer: a second caller gets false and answers nothing. */
  claimAutoAnswer(id: string, atIso: Instant, answers: Record<string, string>): boolean {
    return this.db.prepare("UPDATE seat_questions SET state = 'answered_auto', settled_at = ?, answers = ? WHERE id = ? AND state = 'waiting'")
      .run(atIso, JSON.stringify(answers), id).changes === 1;
  }

  /** Moves a question that is still open to `to`. Returns whether it moved. */
  settle(id: string, from: SeatQuestionState[], to: SeatQuestionState, atIso: Instant, note?: string): boolean {
    const marks = from.map(() => "?").join(", ");
    return this.db.prepare(`UPDATE seat_questions SET state = ?, settled_at = ?, note = coalesce(?, note) WHERE id = ? AND state IN (${marks})`)
      .run(to, atIso, note ?? null, id, ...from).changes === 1;
  }

  /** The seat moved on: its open questions settle by what happened. The end of an AskUserQuestion call answers its own question (a human's
   *  answer unless the daemon sent one): with a `questionKey`, the one open question whose questions have that digest, so a late end of an
   *  earlier question never settles a newer one (workspaces-o9o.56); without one (a relay copy from before), every open question.
   *  When more than one open question has that digest (the same question asked again while the first is open), the ends can land in either
   *  order and the digest cannot say whose this is: it settles none of them, and the waiting ones are held as ambiguous, so none is
   *  auto-answered or confirmed by a guess (review of 00eb2e90d). Any other end of the turn abandons what waited, as `turnEndAbandons` decides
   *  (a seat that asks from code keeps its questions across a turn's end, workspaces-0k8). SELECT then CAS per row. */
  settleFromActivity(nodeId: NodeId, rawEvent: string | null, rawSubtype: string | null, atIso: Instant, questionKey: string | null = null): number {
    const answered = (rawEvent === "PostToolUse" || rawEvent === "PostToolUseFailure") && rawSubtype === "AskUserQuestion";
    const ended = turnEndAbandons(rawEvent, () => this.asksFromCode(nodeId));
    if (!answered && !ended) return 0;
    const open = this.db.prepare("SELECT id, state, tool_input FROM seat_questions WHERE node_id = ? AND state IN ('waiting', 'held', 'answered_auto') ORDER BY asked_at, rowid")
      .all(nodeId) as Array<{ id: string; state: SeatQuestionState; tool_input: string }>;
    const own = (q: { tool_input: string }): boolean => { try { return questionKeyOf(JSON.parse(q.tool_input)) === questionKey; } catch { return false; } };
    const matching = answered && questionKey !== null ? open.filter(own) : null;
    if (matching && matching.length > 1) {
      const note = `ambiguous: an AskUserQuestion end matched ${matching.length} identical open questions; none is answered by it`;
      let held = 0;
      for (const q of matching) if (q.state === "waiting" && this.settle(q.id, ["waiting"], "held", atIso, note)) held += 1;
      return held;
    }
    const settling = matching ?? open;
    let moved = 0;
    for (const q of settling) {
      const to: SeatQuestionState = q.state === "answered_auto" ? "confirmed_auto" : answered ? "answered_human" : "abandoned";
      if (this.settle(q.id, [q.state], to, atIso)) moved += 1;
    }
    return moved;
  }

  /** Open questions with no answer from anyone: held ones, and waiting ones. SELECT only. */
  openUnanswered(): SeatQuestionRow[] {
    return (this.db.prepare("SELECT * FROM seat_questions WHERE state IN ('waiting', 'held') ORDER BY asked_at").all() as Row[]).map(toRow);
  }

  /** Records that an auto-answer's event and note are written. */
  markLogged(id: string, atIso: Instant): boolean {
    return this.db.prepare("UPDATE seat_questions SET logged_at = ? WHERE id = ? AND state IN ('answered_auto', 'confirmed_auto') AND logged_at IS NULL").run(atIso, id).changes === 1;
  }

  /** Records that an auto-answer's note to the human is filed. */
  markNoted(id: string, atIso: Instant): boolean {
    return this.db.prepare("UPDATE seat_questions SET noted_at = ? WHERE id = ? AND state IN ('answered_auto', 'confirmed_auto') AND noted_at IS NULL").run(atIso, id).changes === 1;
  }

  /** Questions the daemon answered since `sinceIso` (sent, or sent and seen to land). SELECT only. */
  autoAnsweredSince(sinceIso: Instant): Array<{ id: string; sessionName: SessionName; state: SeatQuestionState; logged: boolean; noted: boolean }> {
    return (this.db.prepare("SELECT id, session_name, state, logged_at IS NOT NULL AS logged, noted_at IS NOT NULL AS noted FROM seat_questions WHERE state IN ('answered_auto', 'confirmed_auto') AND settled_at >= ? ORDER BY settled_at").all(sinceIso) as Array<{ id: string; session_name: SessionName; state: string; logged: number; noted: number }>)
      .map((r) => ({ id: r.id, sessionName: r.session_name, state: r.state as SeatQuestionState, logged: r.logged === 1, noted: r.noted === 1 }));
  }

  /** workspaces-0k8: the seat's newest session runs in Code Mode (sessions.code_mode = 1, migration 133; the same newest row the node
   *  inventory reads). No session, or one not launched in Code Mode, is false: questions settle as they did before Code Mode. */
  asksFromCode(nodeId: NodeId): boolean {
    const row = this.db.prepare("SELECT code_mode AS v FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeId) as { v: number | null } | undefined;
    return row?.v === 1;
  }

  /** The rig's stored wait: null is the default, 0 is off. */
  rigWaitMinutes(rigId: RigId): number | null {
    const row = this.db.prepare("SELECT question_auto_answer_minutes AS m FROM rigs WHERE id = ?").get(rigId) as { m: number | null } | undefined;
    return row?.m ?? null;
  }
}

