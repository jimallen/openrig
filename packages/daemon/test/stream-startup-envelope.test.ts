// S28 (workspaces-pocg.9, Path A / U7): replaces the retired W2b startup envelope test
// with the named committed-before-heard & atomic-rollback invariant pin for startup degradation stream emission.
import { expect, it } from "vitest";
import { createDaemon } from "../src/startup.js";
import { must } from "./helpers/must.js";

it("INVARIANT (committed-before-heard & atomic rollback): startup degradation stream emission never notifies before SQLite commit or on rollback", async () => {
  let captured: ((snapshot: { reason: string; site: string }) => void) | undefined;
  const recorder = {
    setDegradedHandler(handler: (snapshot: { reason: string; site: string }) => void) { captured = handler; },
    snapshot: () => ({ healthy: true }),
  };
  const { db, deps, eventLoopMonitor } = await createDaemon({
    tmuxExec: () => Promise.resolve(""),
    slowOpRecorder: recorder,
  });
  try {
    expect(captured).toBeTypeOf("function");
    const heard: { type: string; inTransaction: boolean; streamCount: number }[] = [];
    deps.eventBus.subscribe((event) => {
      const row = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM stream_items WHERE body LIKE '%private-probe%'").get();
      heard.push({ type: event.type, inTransaction: db.inTransaction, streamCount: row?.n ?? 0 });
    });

    // 1. Rolled-back outer transaction: 0 stream_items rows, 0 stream.emitted rows, 0 notifications (kills emit-before-commit).
    expect(() =>
      db.transaction(() => {
        must(captured)({ reason: "probe", site: "private-probe" });
        expect(heard).toEqual([]);
        throw new Error("outer-rollback");
      })(),
    ).toThrow("outer-rollback");
    await Promise.resolve();
    expect(db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM stream_items WHERE body LIKE '%private-probe%'").get())
      .toEqual({ n: 0 });
    expect(db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'stream.emitted'").get())
      .toEqual({ n: 0 });
    expect(heard).toEqual([]);

    // 2. Committed emission: delivers strictly post-commit with db.inTransaction === false and stream row persisted.
    must(captured)({ reason: "probe", site: "private-probe" });
    await Promise.resolve();
    expect(heard).toEqual([{ type: "stream.emitted", inTransaction: false, streamCount: 1 }]);
  } finally {
    eventLoopMonitor.stop();
    db.close();
  }
});
