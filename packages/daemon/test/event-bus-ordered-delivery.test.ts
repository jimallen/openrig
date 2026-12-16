import { expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { appendEventInTransaction, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

const ev = (viewName: string) => ({ type: "view.changed" as const, viewName, cause: "fixture" });
function setup() {
  const db = createFullTestDb(); const log = new SqliteRigEventLog(db); const bus = new EventBus(log);
  const heard: { seq: number; tx: boolean }[] = []; bus.subscribe(e => heard.push({ seq: e.seq, tx: db.inTransaction }));
  return { db, log, bus, heard, seqs: () => heard.map(h => h.seq) };
}
const tick = () => new Promise<void>(r => setTimeout(r, 0));

it("A1 sf08 RED: earlier committed row heard before a later transactional notify", () => {
  const { db, log, bus, seqs } = setup();
  try { log.append(ev("1")); const two = log.append(ev("2")); bus.notifySubscribers(two);
    const three = db.transaction(() => appendEventInTransaction(db, ev("3")))(); bus.notifySubscribers(three);
    expect(seqs()).toEqual([1, 2, 3]); expect(bus.getNotifyDrainStatus().watermark).toBe(3); } finally { db.close(); }
});
it("A2 notify 1,2,3 after three commits: each heard once", () => {
  const { db, log, bus, seqs } = setup();
  try { const t = [log.append(ev("1")), log.append(ev("2")), log.append(ev("3"))]; for (const x of t) bus.notifySubscribers(x);
    expect(seqs()).toEqual([1, 2, 3]); } finally { db.close(); }
});
it("A3 re-notify of a heard row is not a repeat", () => {
  const { db, log, bus, seqs } = setup();
  try { const one = log.append(ev("1")); const two = log.append(ev("2")); bus.notifySubscribers(two); bus.notifySubscribers(one);
    expect(seqs()).toEqual([1, 2]); } finally { db.close(); }
});
it("A4 R1 residual: standalone emit does not pass an earlier unnotified row", () => {
  const { db, log, bus, seqs } = setup();
  try { log.append(ev("1")); bus.emit(ev("2"));
    const three = db.transaction(() => appendEventInTransaction(db, ev("3")))(); bus.notifySubscribers(three);
    expect(seqs()).toEqual([1, 2, 3]); } finally { db.close(); }
});
it("A5 8s1w: emit inside a plain transaction is heard after commit only", async () => {
  const { db, bus, heard } = setup();
  try { db.transaction(() => { bus.emit(ev("in-tx")); })(); expect(heard).toEqual([]); await tick();
    expect(heard).toEqual([{ seq: 1, tx: false }]); } finally { db.close(); }
});
it("A6 8s1w: emit inside a plain transaction that rolls back is never heard; the reused seq is", async () => {
  const { db, bus, heard } = setup();
  try { expect(() => db.transaction(() => { bus.emit(ev("rolled-back")); throw new Error("rb"); })()).toThrow("rb");
    await tick(); expect(heard).toEqual([]); expect(bus.getNotifyDrainStatus().watermark).toBe(0);
    const later = bus.emit(ev("later")); expect(later.seq).toBe(1); expect(heard).toEqual([{ seq: 1, tx: false }]); } finally { db.close(); }
});
it("A7 notifySubscribers inside a plain transaction is heard after commit only", async () => {
  const { db, bus, heard } = setup();
  try { db.transaction(() => { const t = appendEventInTransaction(db, ev("x")); bus.notifySubscribers(t); })(); expect(heard).toEqual([]); await tick();
    expect(heard).toEqual([{ seq: 1, tx: false }]); } finally { db.close(); }
});

it.each([false, true])("A3 transaction rollback=%s: a queued already-heard row does not repeat", async (rollback) => {
  const { db, bus, seqs } = setup();
  try {
    const one = bus.emit(ev("one"));
    const run = () => { db.transaction(() => {
      bus.notifySubscribers(one);
      if (rollback) throw new Error("rollback");
    })(); };
    if (rollback) expect(run).toThrow("rollback"); else run();
    await tick();
    expect(seqs()).toEqual([1]);
  } finally { db.close(); }
});

it("A8 a row committed inside fan-out is heard after the current event", () => {
  const { db, bus, seqs } = setup();
  try {
    bus.subscribe((event) => {
      if (event.seq === 1) {
        const nested = db.transaction(() => appendEventInTransaction(db, ev("nested")))();
        bus.notifySubscribers(nested);
      }
    });
    bus.emit(ev("outer"));
    expect(seqs()).toEqual([1, 2]);
    expect(bus.getNotifyDrainStatus().watermark).toBe(2);
  } finally { db.close(); }
});

it("A9 a microtask cannot drain an open transaction and the next request drains after commit", async () => {
  const { db, bus, heard } = setup();
  try {
    db.exec("BEGIN");
    const token = bus.emit(ev("held"));
    await Promise.resolve();
    expect(heard).toEqual([]);
    expect(bus.getNotifyDrainStatus().watermark).toBe(0);
    db.exec("COMMIT");
    bus.notifySubscribers(token);
    expect(heard).toEqual([{ seq: 1, tx: false }]);
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
});
