import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect, vi } from "vitest";
import { AskService, type AskDeps } from "../src/domain/ask-service.js";
import type { PsEntry } from "../src/domain/ps-projection.js";
import type { Rig } from "../src/domain/types.js";
import type { SearchResult, SeatSearchResult, SessionSearchResult } from "../src/domain/history-query.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

function makeDeps(sessionResult: SessionSearchResult) {
  const search = vi.fn((): Promise<SearchResult> => Promise.resolve({ backend: "rg", excerpts: [], insufficient: true }));
  const searchChat = vi.fn(() => []);
  const searchSeat = vi.fn((): Promise<SeatSearchResult> => Promise.resolve({ backend: "read", seat: "x", generations: 1, hits: [], insufficient: true }));
  const searchSession = vi.fn((): Promise<SessionSearchResult> => Promise.resolve(sessionResult));
  const deps: AskDeps = {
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
      search,
      searchChat,
      searchSeat,
      searchSession,
    },
    transcriptsEnabled: true,
  };
  return { deps, search, searchSeat, searchSession };
}

describe("AskService — session-scoped (L2)", () => {
  it("routes to searchSession (not whole-rig, not seat) and returns content excerpts", async () => {
    const { deps, search, searchSeat, searchSession } = makeDeps({
      backend: "rg",
      token: "abc-123",
      found: true,
      path: "/home/.claude/projects/-p/abc-123.jsonl",
      excerpts: ['{"text":"the SECRET_MARKER"}'],
      insufficient: false,
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "SECRET_MARKER", { session: "abc-123" });

    expect(searchSession).toHaveBeenCalledWith("abc-123", "SECRET_MARKER");
    expect(search).not.toHaveBeenCalled();
    expect(searchSeat).not.toHaveBeenCalled();
    expect(result.session).toBeDefined();
    expect(must(result.session).token).toBe("abc-123");
    expect(must(result.session).found).toBe(true);
    expect(result.evidence.excerpts.some((e) => e.includes("SECRET_MARKER"))).toBe(true);
    expect(result.insufficient).toBe(false);
  });

  it("surfaces session_not_found as guidance — never a silent empty", async () => {
    const { deps } = makeDeps({
      backend: "none",
      token: "bogus",
      found: false,
      excerpts: [],
      insufficient: true,
      degraded: { reason: "session_not_found", message: "No session JSONL found for token 'bogus'. Check the token." },
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "anything", { session: "bogus" });

    expect(must(result.session).found).toBe(false);
    expect(result.guidance).toMatch(/token/i);
    expect(result.insufficient).toBe(true);
  });
});
