import { expect, it } from "vitest";
import { createDaemon } from "../src/startup.js";

it("startup degradation stream emission inside an envelope refuses and rolls back", async () => {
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
    expect(() => deps.eventBus.withNotifyEnvelope(() => captured!({ reason: "probe", site: "private-probe" })))
      .toThrow(/notify envelope persisted 1 token/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM stream_items WHERE body LIKE ?").get("%private-probe%"))
      .toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'stream.emitted'").get())
      .toEqual({ n: 0 });
  } finally {
    eventLoopMonitor.stop();
    db.close();
  }
});
