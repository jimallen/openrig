import { describe, expect, it } from "vitest";
import { qitemId } from "../src/domain/qitem-id.js";
import { archivableQitems, cutoffIso } from "../src/domain/queue/queue-retention.js";
import { isLiveWorkflowInstanceStatus } from "../src/domain/workflow/workflow-types.js";

// workspaces-pocg.34 F615: the never-archive-on-a-live-frontier rule is decided in the queue domain, on the workflow's own liveness rule,
// not by a status literal in the adapter's SQL.
const AGED: [number, string][] = [[1, "2020-01-01T00:00:00.000Z"]];
const CUTOFF = cutoffIso("2026-07-08T00:00:00.000Z", 30);

function retention(holders: Record<string, string[]>, isLive: (status: string) => boolean) {
  return {
    retentionTransitionCount: () => Object.keys(holders).length,
    retentionCandidates: function* () {
      for (const [id, frontierHolderStatuses] of Object.entries(holders)) yield { qitemId: qitemId(id), trail: AGED, frontierHolderStatuses };
    },
    isLiveWorkflowStatus: isLive,
  };
}

describe("queue retention: the live-frontier invariant (pocg.34 F615)", () => {
  it("never offers a qitem a live workflow instance still holds in its frontier, however old its trail", () => {
    const port = retention({ held: ["completed", "active"], free: [], finished: ["completed"] }, (status) => status === "active");
    expect(archivableQitems(port, ["done"], CUTOFF, 10).map((q) => q.qitemId)).toEqual(["free", "finished"]);
  });

  it("decides liveness by the rule it is given, not by a status list of its own", () => {
    const port = retention({ q: ["paused"] }, (status) => status === "paused");
    expect(archivableQitems(port, ["done"], CUTOFF, 10)).toEqual([]);
  });

  it("the workflow's liveness rule: active and waiting hold a frontier; finished ones and an unrecognised status are kept safe", () => {
    expect(["active", "waiting", "completed", "failed", "aborted", "not-a-status"].map(isLiveWorkflowInstanceStatus))
      .toEqual([true, true, false, false, false, true]);
  });
});
