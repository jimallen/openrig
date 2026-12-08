// workspaces-pocg.8 F5: the PL-007 target_repo rule, decided with a fake of the rig workspaces: no HTTP, no database. It answers with a typed
// decision (no status, no body, no wording); the route's refusal text and statuses are pinned by queue-target-repo-rule.test.ts.
import { describe, it, expect, vi } from "vitest";
import { decideTargetRepo, type SourceWorkspaces } from "../src/domain/queue/queue-target-repo.js";

const workspacesOf = (declared: Record<string, readonly string[] | null>): SourceWorkspaces & { asked: string[] } => {
  const asked: string[] = [];
  return { asked, declaredRepos: (rigName) => { asked.push(rigName); return declared[rigName] ?? null; } };
};

describe("the target_repo rule", () => {
  it("a repo the source rig declares is allowed", () => {
    const w = workspacesOf({ "rig-a": ["repo-ok", "repo-two"] });
    expect(decideTargetRepo({ sourceSession: "orch@rig-a", targetRepo: "repo-two" }, w)).toEqual({ kind: "allowed" });
    expect(w.asked).toEqual(["rig-a"]);
  });

  it("a repo it does not declare is refused, naming the rig and what it does declare", () => {
    const w = workspacesOf({ "rig-a": ["repo-ok", "repo-two"] });
    expect(decideTargetRepo({ sourceSession: "orch@rig-a", targetRepo: "repo-BOGUS" }, w))
      .toEqual({ kind: "unknown_target_repo", targetRepo: "repo-BOGUS", rigName: "rig-a", knownRepos: ["repo-ok", "repo-two"] });
  });

  it("a workspace that declares no repos refuses every name; the comparison is exact", () => {
    expect(decideTargetRepo({ sourceSession: "orch@rig-a", targetRepo: "x" }, workspacesOf({ "rig-a": [] })).kind).toBe("unknown_target_repo");
    const w = workspacesOf({ "rig-a": ["Repo-Ok"] });
    expect(decideTargetRepo({ sourceSession: "orch@rig-a", targetRepo: "repo-ok" }, w).kind).toBe("unknown_target_repo");
    expect(decideTargetRepo({ sourceSession: "orch@rig-a", targetRepo: "Repo-Ok " }, w).kind).toBe("unknown_target_repo");
  });

  it("the rig that governs is the one the SOURCE session names (everything after the first @ of a canonical name)", () => {
    const w = workspacesOf({ "rig-a": ["only-a"], "rig-b": ["only-b"], "rig-a@host": ["only-stamped"] });
    expect(decideTargetRepo({ sourceSession: "orch@rig-b", targetRepo: "only-b" }, w).kind).toBe("allowed");
    expect(decideTargetRepo({ sourceSession: "orch@rig-b", targetRepo: "only-a" }, w).kind).toBe("unknown_target_repo");
    expect(decideTargetRepo({ sourceSession: "orch@rig-a@host", targetRepo: "only-stamped" }, w).kind).toBe("allowed");
    expect(w.asked).toEqual(["rig-b", "rig-b", "rig-a@host"]);
  });

  describe("a source with no declared workspace is not constrained", () => {
    it("a daemon with no workspaces at all", () => {
      expect(decideTargetRepo({ sourceSession: "orch@rig-a", targetRepo: "anything" }, undefined)).toEqual({ kind: "allowed" });
    });
    it("a rig that is unknown, or has no workspace block (the port answers null)", () => {
      const w = workspacesOf({});
      expect(decideTargetRepo({ sourceSession: "orch@rig-unknown", targetRepo: "anything" }, w)).toEqual({ kind: "allowed" });
      expect(w.asked).toEqual(["rig-unknown"]);
    });
    it.each(["plainname", "", "@rig-a", "orch@"])("a source that is not a canonical seat name (%j) never reaches the workspaces", (sourceSession) => {
      const declaredRepos = vi.fn(() => ["repo-ok"] as readonly string[]);
      expect(decideTargetRepo({ sourceSession, targetRepo: "anything" }, { declaredRepos })).toEqual({ kind: "allowed" });
      expect(declaredRepos).not.toHaveBeenCalled();
    });
  });
});
