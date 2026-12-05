import { describe, expect, it, vi } from "vitest";
import { RestoreOrchestrator, type RestoreOrchestratorDeps } from "../src/domain/restore-orchestrator.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

describe("restore's native continuity decision", () => {
  it("only a matching session proves that a fresh-labeled launch continued the saved conversation", () => {
    const saved = new Map([["session", { resumeType: "claude_id", resumeToken: "saved-token" }]]);
    const restoreResume = vi.fn((id: string) => saved.get(id) ?? null);
    const sessionRecords = stubOf<SessionRecords>({ restoreResume });
    const startupStore = stubOf<RestoreOrchestratorDeps["startupStore"]>({});
    const restore = new RestoreOrchestrator(stubOf<RestoreOrchestratorDeps>({ sessionRecords, startupStore }));

    expect(restore["launchedSessionMatchesSnapshotResume"]("session", "claude_id", "saved-token")).toBe(true);
    expect(restore["launchedSessionMatchesSnapshotResume"]("session", "codex_id", "saved-token")).toBe(false);
    expect(restore["launchedSessionMatchesSnapshotResume"]("session", "claude_id", "other-token")).toBe(false);
    expect(restore["launchedSessionMatchesSnapshotResume"]("missing", "claude_id", "saved-token")).toBe(false);
    saved.set("session", { resumeType: "claude_id", resumeToken: "changed-token" });
    expect(restore["launchedSessionMatchesSnapshotResume"]("session", "claude_id", "saved-token")).toBe(false);
    expect(restoreResume).toHaveBeenCalledTimes(5);
  });
});
