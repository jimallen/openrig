// workspaces-pocg.9.25b2: the seat lifecycle's decisions, driven with values only (no database): how each older row ends, whether a
// permission selection changes, and the fresh-launch event's native id and key order.
import { describe, expect, it } from "vitest";
import { freshLaunchedEvent, permissionSelectionChanged, permissionSelectionEvent } from "../src/domain/seat/seat-lifecycle-decisions.js";
import { planOlderSessionEnds } from "../src/domain/seat-older-session-decisions.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const RIG = mintRigId("rig-1");
const NODE = mintNodeId("node-1");
const row = (id: string) => ({ id, sessionName: mintSessionName(`${id}@rig`) });

describe("planOlderSessionEnds", () => {
  it("a failed kill is reported and left running; a gone kill is stale; a kill or a covered row is stopped; stale rows share one cleaned event", () => {
    const decided = planOlderSessionEnds({
      plan: [
        { row: row("a"), kill: true, covered: false },
        { row: row("b"), kill: true, covered: false },
        { row: row("c"), kill: true, covered: false },
        { row: row("d"), kill: false, covered: true },
        { row: row("e"), kill: false, covered: false },
      ],
      kills: new Map([["a", { ok: false, message: "boom" }], ["b", { ok: true, gone: true }], ["c", { ok: true }]]),
      rigId: RIG, nodeId: NODE, reason: "r", operator: null,
    });
    expect(decided.failed).toEqual([{ name: "a@rig", message: "boom" }]);
    expect(decided.ends.map((e) => [e.sessionId, e.outcome])).toEqual([["b", "stale"], ["c", "stopped"], ["d", "stopped"], ["e", "stale"]]);
    expect(decided.ended).toEqual([
      { sessionId: "b", sessionName: "b@rig", killed: false, staleCleanup: true },
      { sessionId: "c", sessionName: "c@rig", killed: true, staleCleanup: false },
      { sessionId: "d", sessionName: "d@rig", killed: false, staleCleanup: false },
      { sessionId: "e", sessionName: "e@rig", killed: false, staleCleanup: true },
    ]);
    expect(decided.cleaned).toEqual({ type: "session.cleaned", rigId: RIG, nodeId: NODE, sessionName: "b@rig", reason: "r", operator: null,
      actions: { sessionsExited: ["b@rig", "e@rig"], bindingCleared: false } });
  });

  it("with no stale row there is no cleaned event", () => {
    expect(planOlderSessionEnds({ plan: [{ row: row("c"), kill: true, covered: false }], kills: new Map([["c", { ok: true }]]),
      rigId: RIG, nodeId: NODE, reason: "r", operator: null }).cleaned).toBeNull();
  });
});

describe("permissionSelectionChanged", () => {
  it.each([
    [null, null, false],
    [null, { runtime: "codex" as const, mode: "floor" }, true],
    [{ runtime: "codex" as const, mode: "floor" }, { runtime: "codex" as const, mode: "floor" }, false],
    [{ runtime: "codex" as const, mode: "floor" }, { runtime: "codex" as const, mode: "full_bypass" }, true],
    [{ runtime: "codex" as const, mode: "floor" }, { runtime: "claude-code" as const, mode: "floor" }, true],
    [{ runtime: "codex" as const, mode: "floor" }, null, true],
  ])("from %j to %j: %s", (from, to, changed) => {
    expect(permissionSelectionChanged(from, to)).toBe(changed);
  });
});

describe("permissionSelectionEvent", () => {
  it("records the previous and requested modes as an audited future-launch selection", () => {
    const from = { runtime: "codex" as const, mode: "floor" };
    const to = { runtime: "codex" as const, mode: "full_bypass" };
    expect(permissionSelectionEvent({ rigId: RIG, nodeId: NODE, from, to, actor: "operator", reason: "change" })).toEqual({
      type: "node.permissions_changed", rigId: RIG, nodeId: NODE, from, to, actor: "operator", reason: "change",
      source: "seat_selection", effect: "future_launches_only",
    });
  });
});

describe("freshLaunchedEvent", () => {
  const base = { type: "seat.fresh_launched" as const, rigId: RIG, nodeId: NODE, logicalId: mintLogicalId("dev.impl"), sessionName: "s@rig", sessionId: "s1",
    supersededSessionIds: [], retiringGeneration: null, newGeneration: "g", model: null, effort: null, startupPolicyHash: "h", startupSource: "spec" as const,
    reason: "r", operator: null, status: "ready" as const };

  it("carries the stored native id trimmed, after newGeneration and before the rest (the stored payload's key order)", () => {
    const event = freshLaunchedEvent(base, "  id-1  ");
    expect(event.nativeSessionId).toBe("id-1");
    expect("nativeSessionIdReason" in event).toBe(false);
    expect(Object.keys(event)).toEqual(["type", "rigId", "nodeId", "logicalId", "sessionName", "sessionId", "supersededSessionIds", "retiringGeneration",
      "newGeneration", "nativeSessionId", "model", "effort", "startupPolicyHash", "startupSource", "reason", "operator", "status"]);
  });

  it("a missing or blank native id is none, with the scrape_miss reason right after it", () => {
    for (const stored of [null, "   "]) {
      const event = freshLaunchedEvent(base, stored);
      expect(event.nativeSessionId).toBeNull();
      expect(Object.keys(event).slice(9, 12)).toEqual(["nativeSessionId", "nativeSessionIdReason", "model"]);
      expect(event.nativeSessionIdReason).toBe("scrape_miss");
    }
  });
});
