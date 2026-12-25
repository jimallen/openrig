// workspaces-43k2.88 (F211): pure domain unit tests for ContextMonitor eligibility
// (zero SQLite) plus boundary pin that SqliteSeatStartupFacts holds no eligibility SQL.
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ContextMonitor, selectEligibleContextSessions } from "../src/domain/context-monitor.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import type { RigEventLog } from "../src/domain/rig-event-log.js";
import { rigId } from "../src/domain/rig-id.js";
import type { LatestSeatSessionSnapshot } from "../src/domain/seat-startup-facts.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import { sessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

function makeSnapshot(overrides: Partial<LatestSeatSessionSnapshot> = {}): LatestSeatSessionSnapshot {
  return {
    nodeId: nodeId("node-elig"),
    rigId: rigId("rig-elig"),
    rigArchived: false,
    logicalId: logicalId("dev.impl"),
    sessionId: "sess-1",
    sessionName: sessionName("dev-impl@rig-elig"),
    runtime: "claude-code",
    resumeToken: null,
    cwd: "/workspace",
    startupStatus: "ready",
    status: "running",
    startupCompletedAt: null,
    bindingId: "bind-1",
    bindingAttachmentType: "tmux",
    bindingSession: "dev-impl@rig-elig",
    bindingPane: "%1",
    bindingWindow: "0",
    bindingUpdatedAt: null,
    generationUuid: null,
    startupEventSeq: null,
    ...overrides,
  };
}

describe("selectEligibleContextSessions (pure domain, F211)", () => {
  it("enforces per-runtime status, resumeToken, and startupStatus eligibility rules", () => {
    const cases: { label: string; snap: LatestSeatSessionSnapshot; admitted: boolean }[] = [
      { label: "claude-code running", snap: makeSnapshot({ runtime: "claude-code", status: "running" }), admitted: true },
      { label: "claude-code exited", snap: makeSnapshot({ runtime: "claude-code", status: "exited" }), admitted: false },
      { label: "claude-code stopped", snap: makeSnapshot({ runtime: "claude-code", status: "stopped" }), admitted: false },
      { label: "stub running", snap: makeSnapshot({ runtime: "stub", status: "running" }), admitted: true },
      { label: "stub exited", snap: makeSnapshot({ runtime: "stub", status: "exited" }), admitted: false },
      { label: "codex exited with resumeToken", snap: makeSnapshot({ runtime: "codex", status: "exited", resumeToken: "tok-1", startupStatus: "ready" }), admitted: true },
      { label: "codex running without token but failed startup", snap: makeSnapshot({ runtime: "codex", status: "running", resumeToken: null, startupStatus: "failed" }), admitted: true },
      { label: "codex exited without token but attention_required", snap: makeSnapshot({ runtime: "codex", status: "exited", resumeToken: null, startupStatus: "attention_required" }), admitted: true },
      { label: "codex running without token and ready startup", snap: makeSnapshot({ runtime: "codex", status: "running", resumeToken: null, startupStatus: "ready" }), admitted: false },
      { label: "codex running without token and pending startup", snap: makeSnapshot({ runtime: "codex", status: "running", resumeToken: null, startupStatus: "pending" }), admitted: false },
      { label: "unknown runtime pi running", snap: makeSnapshot({ runtime: "pi", status: "running" }), admitted: false },
      { label: "null runtime running", snap: makeSnapshot({ runtime: null, status: "running" }), admitted: false },
    ];
    for (const c of cases) {
      const result = selectEligibleContextSessions([c.snap]);
      expect(result.length === 1, c.label).toBe(c.admitted);
    }
  });

  it("enforces archived-rig running override, attachment type default/filter, and session name presence", () => {
    // Archived rig: non-running codex excluded; running claude-code or running codex admitted
    expect(selectEligibleContextSessions([
      makeSnapshot({ runtime: "codex", status: "exited", resumeToken: "tok-1", rigArchived: true }),
    ])).toHaveLength(0);
    expect(selectEligibleContextSessions([
      makeSnapshot({ runtime: "claude-code", status: "running", rigArchived: true }),
    ])).toHaveLength(1);
    expect(selectEligibleContextSessions([
      makeSnapshot({ runtime: "codex", status: "running", resumeToken: "tok-1", rigArchived: true }),
    ])).toHaveLength(1);

    // Missing binding row defaults attachmentType to "tmux"; "hc" admitted; unknown attachment excluded
    const missingBinding = selectEligibleContextSessions([
      makeSnapshot({ bindingId: null, bindingAttachmentType: null, bindingSession: null }),
    ]);
    expect(missingBinding).toHaveLength(1);
    expect(missingBinding[0]?.bindingAttachmentType).toBe("tmux");

    const hcBinding = selectEligibleContextSessions([makeSnapshot({ bindingAttachmentType: "hc" })]);
    expect(hcBinding).toHaveLength(1);
    expect(hcBinding[0]?.bindingAttachmentType).toBe("hc");

    expect(selectEligibleContextSessions([makeSnapshot({ bindingAttachmentType: "ssh" })])).toHaveLength(0);
    expect(selectEligibleContextSessions([makeSnapshot({ sessionName: null, bindingSession: null })])).toHaveLength(0);
  });

  it("ContextMonitor.pollOnce filters raw SeatStartupFacts snapshots in domain without SQLite", async () => {
    const readAndNormalize = vi.fn(() => ({
      availability: "unknown" as const, reason: "no_data" as const, source: null,
      usedPercentage: null, remainingPercentage: null, contextWindowSize: null,
      totalInputTokens: null, totalOutputTokens: null, currentUsage: null,
      transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: false,
    }));
    const readCodexAndNormalize = vi.fn(() => ({
      availability: "unknown" as const, reason: "no_data" as const, source: null,
      usedPercentage: null, remainingPercentage: null, contextWindowSize: null,
      totalInputTokens: null, totalOutputTokens: null, currentUsage: null,
      transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: false,
    }));
    const eligibleClaude = makeSnapshot({ nodeId: nodeId("n-ok"), sessionName: sessionName("ok@r"), runtime: "claude-code", status: "running" });
    const skippedArchivedCodex = makeSnapshot({ nodeId: nodeId("n-arch"), sessionName: sessionName("arch@r"), runtime: "codex", status: "exited", resumeToken: "tok", rigArchived: true });
    const skippedOtherAttach = makeSnapshot({ nodeId: nodeId("n-ssh"), sessionName: sessionName("ssh@r"), runtime: "claude-code", status: "running", bindingAttachmentType: "ssh" });

    const monitor = new ContextMonitor(
      { runImmediateTransaction: (fn) => { fn(); } },
      stubOf<ContextUsageStore>({ readAndNormalize, readCodexAndNormalize }),
      stubOf<SeatWriter>({}),
      stubOf<RigEventLog>({ nodeEventsNewestFirst: () => [] }),
      { latestSeatSessions: () => [eligibleClaude, skippedArchivedCodex, skippedOtherAttach], latestSessionNamed: () => undefined },
      { now: () => instantOf(new Date("2026-01-01T00:00:00.000Z")) },
      nodeLoopYield,
    );

    await monitor.pollOnce();
    expect(readAndNormalize).toHaveBeenCalledTimes(1);
    expect(readAndNormalize).toHaveBeenCalledWith(sessionName("ok@r"));
    expect(readCodexAndNormalize).not.toHaveBeenCalled();
  });

  it("gives the loop its turn after each seat, so a poll never reads two seats in one task (workspaces-bh7w0)", async () => {
    const steps: string[] = [];
    const seats = ["a@r", "b@r", "c@r"].map((name) => makeSnapshot({ nodeId: nodeId(`n-${name}`), sessionName: sessionName(name), runtime: "claude-code", status: "running" }));
    const monitor = new ContextMonitor(
      { runImmediateTransaction: (fn) => { fn(); } },
      stubOf<ContextUsageStore>({ readAndNormalize: (name) => { steps.push(name); throw new Error("no sidecar"); } }),
      stubOf<SeatWriter>({}),
      stubOf<RigEventLog>({ nodeEventsNewestFirst: () => [] }),
      { latestSeatSessions: () => seats, latestSessionNamed: () => undefined },
      { now: () => instantOf(new Date("2026-01-01T00:00:00.000Z")) },
      { yieldToLoop: () => { steps.push("yield"); return Promise.resolve(); } },
    );
    await monitor.pollOnce();
    expect(steps).toEqual(["a@r", "yield", "b@r", "yield", "c@r", "yield"]);
  });

  it("keeps context-monitoring eligibility policy out of SqliteSeatStartupFacts SQL (F211 boundary)", () => {
    const adapterSrc = readFileSync(new URL("../src/adapters/sqlite-seat-startup-facts.ts", import.meta.url), "utf8");
    expect(adapterSrc).not.toContain("'claude-code'");
    expect(adapterSrc).not.toContain("'stub'");
    expect(adapterSrc).not.toContain("'codex'");
    expect(adapterSrc).not.toContain("archived_at IS NULL");
    expect(adapterSrc).not.toContain("IN ('tmux', 'hc')");
    expect(adapterSrc).not.toContain("resume_token IS NOT NULL");
  });
});
