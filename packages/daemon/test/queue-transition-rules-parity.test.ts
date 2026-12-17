import { createDb } from "../src/db/connection.js";
// workspaces-m0u9 (DDD re-review F001): the queue's progress rule and grace-start rule are the domain's predicates
// (isMeaningfulStep, isReturnToPending in queue-waiting.ts); the SQLite adapter answers them in SQL. This file binds the two: over every
// transition sequence of up to four steps, from a working seat and a bookkeeping actor, each query returns the newest step its rule
// accepts, or null when none does.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { BOOKKEEPING_ACTORS, CLAIM_ADOPTED_NOTE_PREFIX, CLAIM_TRANSITION_NOTE, isClaimStep, isMeaningfulStep, isReturnToPending, type TransitionStep } from "../src/domain/queue/queue-waiting.js";
import { must } from "./helpers/must.js";

const STATES = ["pending", "blocked", "in-progress"];
const ACTORS = ["owner@rig", must(BOOKKEEPING_ACTORS[2])];
const STEPS = STATES.flatMap((state) => ACTORS.map((actorSession) => ({ state, actorSession })));

function sequences(max: number): { state: string; actorSession: string }[][] {
  const out: { state: string; actorSession: string }[][] = [];
  let level: { state: string; actorSession: string }[][] = [[]];
  for (let n = 1; n <= max; n += 1) {
    level = level.flatMap((seq) => STEPS.map((s) => [...seq, s]));
    out.push(...level);
  }
  return out;
}

describe("workspaces-m0u9: the adapter's transition queries answer the domain's rules", () => {
  const db = createDb();
  const cases = sequences(4);
  const expected: { id: string; last: number; meaningful: number | null; returned: string | null }[] = [];
  beforeAll(() => {
    migrate(db, ALL_MIGRATIONS);
    const insert = db.prepare("INSERT INTO queue_transitions(transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, ?, ?, NULL)");
    let next = 1;
    cases.forEach((seq, n) => {
      const id = `qitem-parity-${String(n)}`;
      let previousState: string | null = null;
      let meaningful: number | null = null;
      let returned: string | null = null;
      seq.forEach((s, k) => {
        const ts = `2026-11-26T${String(k).padStart(2, "0")}:00:00.000Z`;
        insert.run(next, id, ts, s.state, s.actorSession);
        const step: TransitionStep = { actorSession: s.actorSession, state: s.state, previousState };
        if (isMeaningfulStep(step)) meaningful = next;
        if (isReturnToPending(step)) returned = ts;
        previousState = s.state;
        next += 1;
      });
      expected.push({ id, last: next - 1, meaningful, returned });
    });
  });
  afterAll(() => { db.close(); });

  it("covers every sequence of up to four steps, with each rule both accepting and refusing", () => {
    expect(cases.length).toBe(6 + 36 + 216 + 1296);
    expect(expected.some((e) => e.returned !== null) && expected.some((e) => e.returned === null)).toBe(true);
    expect(expected.some((e) => e.meaningful === null)).toBe(false);
    expect(expected.some((e) => e.meaningful !== e.last)).toBe(true);
  });

  it("lastMeaningfulOf is the newest step isMeaningfulStep accepts", () => {
    const transitions = sqliteQueuePorts(db).transitions;
    const mismatches = expected.filter((e) => (transitions.lastMeaningfulOf(qitemId(e.id))?.id ?? null) !== e.meaningful);
    expect(mismatches).toEqual([]);
  });

  it("lastReturnToPendingOf is the newest step isReturnToPending accepts, and null when none does", () => {
    const transitions = sqliteQueuePorts(db).transitions;
    const mismatches = expected.filter((e) => (transitions.lastReturnToPendingOf(qitemId(e.id))?.text ?? null) !== e.returned);
    expect(mismatches).toEqual([]);
  });

  it("isClaimTransition matches the domain isClaimStep predicate across claim, adopted-claim, and progress notes", () => {
    const transitions = sqliteQueuePorts(db).transitions;
    const insert = db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, ?, ?)");
    const id = qitemId("qitem-claim-parity");
    const steps: { state: string; previousState: string | null; note: string | null }[] = [
      { state: "pending", previousState: null, note: "created" },
      { state: "in-progress", previousState: "pending", note: CLAIM_TRANSITION_NOTE },
      { state: "in-progress", previousState: "in-progress", note: CLAIM_TRANSITION_NOTE },
      { state: "in-progress", previousState: "in-progress", note: "working on review" },
      { state: "blocked", previousState: "in-progress", note: "waiting" },
      { state: "in-progress", previousState: "blocked", note: `${CLAIM_ADOPTED_NOTE_PREFIX}prior-seat` },
      { state: "in-progress", previousState: "in-progress", note: `${CLAIM_ADOPTED_NOTE_PREFIX}prior-seat` },
    ];
    for (let i = 0; i < steps.length; i += 1) {
      const s = must(steps[i]);
      const ts = `2026-11-27T00:0${String(i)}:00.000Z`;
      const rowId = Number(insert.run(id, ts, s.state, "owner@rig", s.note).lastInsertRowid);
      expect(transitions.isClaimTransition(id, rowId), `step ${String(i)} (${s.state}, ${String(s.note)})`)
        .toBe(isClaimStep({ actorSession: "owner@rig", state: s.state, previousState: s.previousState, transitionNote: s.note }));
    }
    expect(transitions.isClaimTransition(id, 999_999)).toBe(false);
  });
});
