import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { expect, it, vi } from "vitest";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { seatId } from "../src/domain/seat/seat.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { LatestSeatSessionSnapshot } from "../src/domain/seat-startup-facts.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";
import type { RigEventLog } from "../src/domain/rig-event-log.js";
import { instantOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

it("marks startup completion with the injected wall clock", async () => {
  const markStartup = vi.fn<SeatWriter["markStartup"]>(() => ({ kind: "done" }));
  const seat = seatId(rigId("rig-c5"), logicalId("dev.impl"));
  const candidate: LatestSeatSessionSnapshot = {
    nodeId: nodeId("node-c5"), rigId: seat.rig, rigArchived: false, logicalId: seat.logicalId,
    sessionId: "sess-c5", sessionName: sessionName("dev-impl@rig-c5"), runtime: "claude-code",
    resumeToken: null, cwd: "/tmp", startupStatus: "failed", status: "running",
    startupCompletedAt: null, bindingId: "b-c5", bindingAttachmentType: "tmux",
    bindingSession: "dev-impl@rig-c5", bindingPane: "%1", bindingWindow: "0",
    bindingUpdatedAt: null, generationUuid: null, startupEventSeq: null,
  };
  const usage = {
    availability: "unknown" as const, reason: "no_data" as const, source: null,
    usedPercentage: null, remainingPercentage: null, contextWindowSize: null,
    totalInputTokens: null, totalOutputTokens: null, currentUsage: null,
    transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: false,
  };
  const monitor = new ContextMonitor(
    { runImmediateTransaction: (run) => { run(); } },
    stubOf<ContextUsageStore>({ readAndNormalize: () => usage }),
    stubOf<SeatWriter>({ markStartup }),
    stubOf<RigEventLog>({ nodeEventsNewestFirst: () => [] }),
    { latestSeatSessions: () => [candidate], latestSessionNamed: () => undefined },
    { now: () => instantOf(new Date("2001-02-03T04:05:06.000Z")) },
    nodeLoopYield,
    { ensureContextCollector: () => { return; }, checkReady: () => Promise.resolve({ ready: true }) },
  );

  await monitor.pollOnce();
  expect(markStartup).toHaveBeenCalledWith(seat, "ready", expect.objectContaining({
    completedAt: "2001-02-03T04:05:06.000Z", onlyFrom: ["failed", "attention_required"],
  }));
});
