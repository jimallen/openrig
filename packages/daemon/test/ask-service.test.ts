import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect, vi } from "vitest";
import { AskService, type AskDeps } from "../src/domain/ask-service.js";
import type { PsEntry } from "../src/domain/ps-projection.js";
import type { Rig } from "../src/domain/types.js";
import type { SearchResult, SeatSearchResult, SessionSearchResult } from "../src/domain/history-query.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

function makeHistoryQuery(overrides?: Partial<AskDeps["historyQuery"]>): AskDeps["historyQuery"] {
  return {
    search: vi.fn((): Promise<SearchResult> => Promise.resolve({
      backend: "rg",
      excerpts: ["deployment started", "deployment finished"],
      insufficient: false,
    })),
    searchChat: vi.fn(() => []),
    searchSeat: vi.fn((): Promise<SeatSearchResult> => Promise.resolve({ backend: "read", seat: "x", generations: 0, hits: [], insufficient: true })),
    searchSession: vi.fn((): Promise<SessionSearchResult> => Promise.resolve({ backend: "none", token: "", found: false, excerpts: [], insufficient: true })),
    ...overrides,
  };
}

function makeDeps(overrides?: Partial<AskDeps>): AskDeps {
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
          uptime: "1h 30m",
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
    historyQuery: makeHistoryQuery(),
    transcriptsEnabled: true,
    ...overrides,
  };
}

describe("AskService", () => {
  it("assembles evidence pack with question, topology, and excerpts", async () => {
    const deps = makeDeps();
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "what about deployment?");

    expect(result.question).toBe("what about deployment?");
    expect(result.rig).toBeDefined();
    expect(must(result.rig).name).toBe("my-rig");
    expect(must(result.rig).status).toBe("running");
    expect(result.evidence.excerpts).toEqual(["deployment started", "deployment finished"]);
    expect(result.evidence.backend).toBe("rg");
    expect(result.insufficient).toBe(false);
  });

  it("returns guidance when rig is not found", async () => {
    const deps = makeDeps({
      rigRepo: {
        findRigById: vi.fn(() => null),
        findUnarchivedRigsByName: vi.fn(() => []),
      },
      psProjectionService: {
        getEntries: vi.fn(() => []),
      },
    });
    const svc = new AskService(deps);
    const result = await svc.ask("nonexistent", "any question");

    expect(result.rig).toBeNull();
    expect(result.guidance).toContain("not found");
  });

  it("returns guidance when rig is ambiguous", async () => {
    const deps = makeDeps({
      rigRepo: {
        findRigById: vi.fn(() => null),
        findUnarchivedRigsByName: vi.fn(() => [
          { id: mintRigId("rig-1"), name: "my-rig", createdAt: timeTextOf("2026-01-01"), updatedAt: timeTextOf("2026-01-01") },
          { id: mintRigId("rig-2"), name: "my-rig", createdAt: timeTextOf("2026-01-02"), updatedAt: timeTextOf("2026-01-02") },
        ]),
      },
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "any question");

    expect(result.guidance).toContain("ambiguous");
  });

  it("returns guidance when transcripts are disabled", async () => {
    const deps = makeDeps({ transcriptsEnabled: false });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "any question");

    expect(result.insufficient).toBe(true);
    expect(result.guidance).toContain("disabled");
  });

  it("surfaces insufficient flag from history query", async () => {
    const deps = makeDeps({
      historyQuery: makeHistoryQuery({
        search: vi.fn((): Promise<SearchResult> => Promise.resolve({
          backend: "rg",
          excerpts: [],
          insufficient: true,
        })),
        searchChat: vi.fn(() => []),
      }),
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "what is the");

    expect(result.insufficient).toBe(true);
  });

  it("merges chat evidence into result via shared history-query seam", async () => {
    const deps = makeDeps({
      historyQuery: makeHistoryQuery({
        search: vi.fn((): Promise<SearchResult> => Promise.resolve({
          backend: "rg",
          excerpts: ["some transcript match"],
          insufficient: false,
        })),
        searchChat: vi.fn(() => [
          { sender: "alice", body: "deployment started in chat", createdAt: "2026-01-01T00:00:00Z" },
        ]),
      }),
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "what about deployment?");

    expect(result.evidence.chatExcerpts).toBeDefined();
    expect(must(result.evidence.chatExcerpts).length).toBe(1);
    expect(must(result.evidence.chatExcerpts)[0]).toContain("[alice] deployment started in chat");
    // When chat has evidence, insufficient should be false even if transcript has results
    expect(result.insufficient).toBe(false);
  });

  it("chat evidence prevents insufficient when transcripts have no matches", async () => {
    const deps = makeDeps({
      historyQuery: makeHistoryQuery({
        search: vi.fn((): Promise<SearchResult> => Promise.resolve({
          backend: "rg",
          excerpts: [],
          insufficient: true,
        })),
        searchChat: vi.fn(() => [
          { sender: "bob", body: "deployment completed", createdAt: "2026-01-01T00:00:00Z" },
        ]),
      }),
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "what about deployment?");

    expect(result.insufficient).toBe(false);
    expect(must(result.evidence.chatExcerpts).length).toBe(1);
  });

  it("handles no transcript directory", async () => {
    const deps = makeDeps({
      historyQuery: makeHistoryQuery({
        search: vi.fn((): Promise<SearchResult> => Promise.resolve({
          backend: "rg",
          excerpts: [],
          insufficient: true,
          noTranscriptDir: true,
        })),
        searchChat: vi.fn(() => []),
      }),
    });
    const svc = new AskService(deps);
    const result = await svc.ask("my-rig", "deployment question");

    expect(result.insufficient).toBe(true);
    expect(result.guidance).toContain("transcript");
  });

  it("answers peer questions from structured whoami context without transcript search", async () => {
    const searchSpy = vi.fn((): Promise<SearchResult> => Promise.resolve({
      backend: "rg",
      excerpts: [],
      insufficient: true,
    }));
    const deps = makeDeps({
      historyQuery: makeHistoryQuery({
        search: searchSpy,
        searchChat: vi.fn(() => []),
      }),
      whoamiService: {
        resolve: vi.fn(() => ({
          resolvedBy: "session_name" as const,
          identity: {
            rigId: mintRigId("rig-1"),
            rigName: "my-rig",
            nodeId: mintNodeId("node-1"),
            logicalId: mintLogicalId("dev.impl"),
            attachmentType: "tmux" as const,
            podId: "pod-dev",
            podNamespace: "dev",
            podLabel: "Development",
            memberId: "impl",
            memberLabel: "Implementer",
            sessionName: "dev-impl@my-rig",
            runtime: "claude-code",
            cwd: "/tmp",
            agentRef: null,
            profile: null,
            resolvedSpecName: null,
            resolvedSpecVersion: null,
          },
          peers: [
            {
              logicalId: mintLogicalId("dev.qa"),
              sessionName: "dev-qa@my-rig",
              runtime: "codex",
              podId: "pod-dev",
              podNamespace: "dev",
              memberId: "qa",
              reachable: false,
            },
            {
              logicalId: mintLogicalId("dev.rev"),
              sessionName: "dev-rev@my-rig",
              runtime: "claude-code",
              podId: "pod-dev",
              podNamespace: "dev",
              memberId: "rev",
              reachable: true,
            },
          ],
          peersNote: "",
          edges: { outgoing: [], incoming: [] },
          transcript: { enabled: true, path: null, tailCommand: null, grepCommand: null },
          commands: { sendExamples: [], captureExamples: [] },
        })),
      },
    });
    const svc = new AskService(deps);

    const result = await svc.ask("my-rig", "who are my peers?", { sessionName: mintSessionName("dev-impl@my-rig") });

    expect(result.evidence.backend).toBe("structured");
    expect(result.evidence.excerpts[0]).toContain("dev.qa");
    expect(result.evidence.excerpts[0]).toContain("dev-qa@my-rig");
    expect(result.evidence.excerpts[0]).toContain("reachable=false");
    expect(result.evidence.excerpts[1]).toContain("dev.rev");
    expect(result.evidence.excerpts[1]).toContain("reachable=true");
    expect(result.evidence.excerpts.join("\n")).not.toContain("dev.impl");
    expect(result.insufficient).toBe(false);
    expect(searchSpy).not.toHaveBeenCalled();
  });

  it("returns insufficient guidance for peer questions when current identity is unknown", async () => {
    const searchSpy = vi.fn((): Promise<SearchResult> => Promise.resolve({
      backend: "rg",
      excerpts: [],
      insufficient: true,
    }));
    const deps = makeDeps({
      historyQuery: makeHistoryQuery({
        search: searchSpy,
        searchChat: vi.fn(() => []),
      }),
      rigRepo: {
        findRigById: vi.fn(() => null),
        findUnarchivedRigsByName: vi.fn((): Rig[] => [
          { id: mintRigId("rig-1"), name: "my-rig", createdAt: timeTextOf("2026-01-01T00:00:00Z"), updatedAt: timeTextOf("2026-01-01T00:00:00Z") },
        ]),
      },
      whoamiService: {
        resolve: vi.fn(() => null),
      },
    });
    const svc = new AskService(deps);

    const result = await svc.ask("my-rig", "who are my peers?");

    expect(result.insufficient).toBe(true);
    expect(result.evidence.excerpts).toEqual([]);
    expect(result.guidance).toContain("identity");
    expect(searchSpy).not.toHaveBeenCalled();
  });

  describe("workspaces-pocg.42 (F606): canonical rig resolution via resolveRigReference", () => {
    function makeRealRepo() {
      const db = createDb();
      migrate(db, ALL_MIGRATIONS);
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      return { db, rigRepo };
    }

    it("resolves a live rig by name even when an archived rig shares the same name", async () => {
      const { db, rigRepo } = makeRealRepo();
      try {
        const archived = rigRepo.createRig("r");
        expect(rigRepo.archiveRig(archived.id)).toBe(true);
        const live = rigRepo.createRig("r");
        const searchSpy = vi.fn((): Promise<SearchResult> => Promise.resolve({
          backend: "rg",
          excerpts: ["deployment started", "deployment finished"],
          insufficient: false,
        }));
        const searchChatSpy = vi.fn(() => []);
        const historyQuery = makeHistoryQuery({ search: searchSpy, searchChat: searchChatSpy });
        const svc = new AskService({
          psProjectionService: {
            getEntries: () => [
              {
                rigId: live.id,
                name: "r",
                rigName: "r",
                nodeCount: 1,
                runningCount: 1,
                activeCount: 0,
                hasWorkCount: 0,
                status: "running",
                lifecycleState: "running",
                uptime: "10m",
                latestSnapshot: null,
                archivedAt: null,
                isArchived: false,
                periodicSnapshotActive: false,
                periodicSnapshotIntervalSeconds: 0,
                autoPeriodicSnapshotCount: 0,
                attentionCount: 0,
              },
            ],
          },
          rigRepo,
          historyQuery,
          transcriptsEnabled: true,
        });

        const result = await svc.ask("r", "what about deployment?");
        expect(result.rig).not.toBeNull();
        expect(result.rig?.name).toBe("r");
        expect(result.rig?.status).toBe("running");
        expect(result.insufficient).toBe(false);
        expect(searchSpy).toHaveBeenCalledWith("r", "what about deployment?");
        expect(searchChatSpy).toHaveBeenCalledWith(live.id, "what about deployment?");
      } finally {
        db.close();
      }
    });

    it("resolves a live rig by exact rig id and searches transcripts under its canonical name", async () => {
      const { db, rigRepo } = makeRealRepo();
      try {
        const live = rigRepo.createRig("r");
        const searchSpy = vi.fn((): Promise<SearchResult> => Promise.resolve({
          backend: "rg",
          excerpts: ["deployment started", "deployment finished"],
          insufficient: false,
        }));
        const searchChatSpy = vi.fn(() => []);
        const historyQuery = makeHistoryQuery({ search: searchSpy, searchChat: searchChatSpy });
        const svc = new AskService({
          psProjectionService: {
            getEntries: () => [
              {
                rigId: live.id,
                name: "r",
                rigName: "r",
                nodeCount: 1,
                runningCount: 1,
                activeCount: 0,
                hasWorkCount: 0,
                status: "running",
                lifecycleState: "running",
                uptime: "10m",
                latestSnapshot: null,
                archivedAt: null,
                isArchived: false,
                periodicSnapshotActive: false,
                periodicSnapshotIntervalSeconds: 0,
                autoPeriodicSnapshotCount: 0,
                attentionCount: 0,
              },
            ],
          },
          rigRepo,
          historyQuery,
          transcriptsEnabled: true,
        });

        const result = await svc.ask(live.id, "what about deployment?");
        expect(result.rig).not.toBeNull();
        expect(result.rig?.name).toBe("r");
        expect(result.rig?.status).toBe("running");
        expect(result.insufficient).toBe(false);
        expect(searchSpy).toHaveBeenCalledWith("r", "what about deployment?");
        expect(searchChatSpy).toHaveBeenCalledWith(live.id, "what about deployment?");
      } finally {
        db.close();
      }
    });

    it("treats archived-only rigs (by name or id) as not found and two live same-named rigs as ambiguous", async () => {
      const { db, rigRepo } = makeRealRepo();
      try {
        const archived = rigRepo.createRig("archived-only");
        expect(rigRepo.archiveRig(archived.id)).toBe(true);
        const dup1 = rigRepo.createRig("dup");
        const dup2 = rigRepo.createRig("dup");
        expect(dup1.id).not.toBe(dup2.id);

        const svc = new AskService({
          psProjectionService: { getEntries: () => [] },
          rigRepo,
          historyQuery: makeHistoryQuery(),
          transcriptsEnabled: true,
        });

        const byArchivedName = await svc.ask("archived-only", "any?");
        expect(byArchivedName.rig).toBeNull();
        expect(byArchivedName.guidance).toContain("not found");

        const byArchivedId = await svc.ask(archived.id, "any?");
        expect(byArchivedId.rig).toBeNull();
        expect(byArchivedId.guidance).toContain("not found");

        const byDupName = await svc.ask("dup", "any?");
        expect(byDupName.rig).toBeNull();
        expect(byDupName.guidance).toContain("ambiguous");

        const byDupId = await svc.ask(dup2.id, "any?");
        expect(byDupId.rig?.name).toBe("dup");
        expect(byDupId.insufficient).toBe(false);
      } finally {
        db.close();
      }
    });
  });
});
