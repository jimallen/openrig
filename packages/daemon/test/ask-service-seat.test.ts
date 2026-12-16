import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect, vi } from "vitest";
import { AskService } from "../src/domain/ask-service.js";
import type { PsEntry } from "../src/domain/ps-projection.js";
import type { Rig } from "../src/domain/types.js";
import type { SearchResult, SeatSearchResult, SessionSearchResult } from "../src/domain/history-query.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

function makeDeps(seatResult: SeatSearchResult) {
  return {
    psProjectionService: {
      getEntries: vi.fn((): PsEntry[] => [
        {
          rigId: mintRigId("rig-1"),
          name: "my-rig",
          rigName: "my-rig",
          nodeCount: 2,
          runningCount: 2,
          activeCount: 0,
          hasWorkCount: 0,
          status: "running",
          lifecycleState: "running",
          uptime: "1h",
          latestSnapshot: "5m ago",
          archivedAt: null,
          isArchived: false,
          periodicSnapshotActive: false,
          periodicSnapshotIntervalSeconds: 0,
          autoPeriodicSnapshotCount: 0,
          attentionCount: 0,
        },
      ]),
    },
    rigRepo: {
      findRigById: vi.fn(() => null),
      findUnarchivedRigsByName: vi.fn((): Rig[] => [
        { id: mintRigId("rig-1"), name: "my-rig", createdAt: timeTextOf("2026-01-01T00:00:00Z"), updatedAt: timeTextOf("2026-01-01T00:00:00Z") },
      ]),
    },
    historyQuery: {
      search: vi.fn((): Promise<SearchResult> => Promise.resolve({ backend: "rg", excerpts: [], insufficient: true })),
      searchChat: vi.fn(() => []),
      searchSeat: vi.fn((): Promise<SeatSearchResult> => Promise.resolve(seatResult)),
      searchSession: vi.fn((): Promise<SessionSearchResult> => Promise.resolve({ backend: "none", token: "", found: false, excerpts: [], insufficient: true })),
    },
    transcriptsEnabled: true,
  };
}

describe("AskService — seat-scoped (L1)", () => {
  it("routes to searchSeat (not whole-rig) and returns generation-labeled hits spanning tenures", async () => {
    const deps = makeDeps({
      backend: "read",
      seat: "dev-planner@my-rig",
      generations: 2,
      hits: [
        { generation: 1, text: "gen1 discussed deployment" },
        { generation: 2, text: "gen2 revisited deployment" },
      ],
      insufficient: false,
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "deployment?", { seat: "dev-planner@my-rig" });

    expect(deps.historyQuery.searchSeat).toHaveBeenCalledWith("my-rig", "dev-planner@my-rig", "deployment?");
    expect(deps.historyQuery.search).not.toHaveBeenCalled(); // seat path, not the whole-rig grep
    expect(result.seat).toBeDefined();
    expect(must(result.seat).name).toBe("dev-planner@my-rig");
    expect(must(result.seat).generations).toBe(2);
    expect(must(result.seat).hits.map((h) => h.generation).sort()).toEqual([1, 2]);
    expect(result.insufficient).toBe(false);
    expect(result.evidence.backend).toBe("read");
  });

  it("surfaces honest-degraded as guidance — never a silent empty", async () => {
    const deps = makeDeps({
      backend: "read",
      seat: "dev-guard@my-rig",
      generations: 2,
      hits: [],
      insufficient: true,
      degraded: { reason: "boundary_only", message: "only session-boundary markers — degraded, not absent" },
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "deployment?", { seat: "dev-guard@my-rig" });

    expect(must(must(result.seat).degraded).reason).toBe("boundary_only");
    expect(result.guidance).toContain("boundary");
    expect(result.insufficient).toBe(true);
  });
});
