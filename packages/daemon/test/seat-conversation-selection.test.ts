import { describe, expect, it, vi } from "vitest";
import { nodeId } from "../src/domain/node-id.js";
import { currentCodexConversation, selectAgyConversation, selectClaudeConversation, selectCodexConversation, selectPiConversation } from "../src/domain/seat/ports.js";

const node = nodeId("node-1");
const current = { id: "session-1", nodeId: node };
const name = "seat@rig";

describe("selecting the current seat conversation", () => {
  it("requires the current node, launched origin, latest session and token for Codex", () => {
    const sources = { latest: vi.fn(() => current), latestSession: vi.fn(() => ({ id: current.id, origin: "launched" })),
      resumeToken: vi.fn(() => "token"), transcriptPath: vi.fn(() => "/codex") };
    expect(selectCodexConversation(name, node, sources)).toBe("/codex");
    expect(sources.transcriptPath).toHaveBeenCalledWith("token", name);
    expect(selectCodexConversation(name, "other", sources)).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, latest: () => null })).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, latestSession: () => null })).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, latestSession: () => ({ id: "old", origin: "launched" }) })).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, latestSession: () => ({ id: current.id, origin: "claimed" }) })).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, latestSession: () => ({ id: current.id }) })).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, resumeToken: () => null })).toBeNull();
    expect(selectCodexConversation(name, node, { ...sources, resumeToken: () => "" })).toBeNull();
    const latestSession = vi.fn(() => ({ id: current.id, origin: "launched" }));
    expect(selectCodexConversation(name, "other", { ...sources, latestSession })).toBeNull();
    expect(latestSession).not.toHaveBeenCalled();
  });

  it("workspaces-43k2.59 F430: a seat's current Codex conversation is that of its name's current session, on its node, under the same rule", () => {
    const sources = { latest: vi.fn(() => current), latestSession: vi.fn(() => ({ id: current.id, origin: "launched" })),
      resumeToken: vi.fn(() => "token"), transcriptPath: vi.fn(() => "/seat-home/rollout") };
    expect(currentCodexConversation(name, sources)).toBe("/seat-home/rollout");
    // The seat's own name keys the read, so it is made in that seat's home (startup wires codexSeatHomePath).
    expect(sources.transcriptPath).toHaveBeenCalledWith("token", name);
    expect(sources.latestSession).toHaveBeenCalledWith(node);
    expect(currentCodexConversation(name, { ...sources, latest: () => null })).toBeNull();
    // The node's latest session is not the one the name answers for: no answer, never the other session's thread.
    expect(currentCodexConversation(name, { ...sources, latestSession: () => ({ id: "old", origin: "launched" }) })).toBeNull();
    expect(currentCodexConversation(name, { ...sources, latestSession: () => ({ id: current.id, origin: "claimed" }) })).toBeNull();
    expect(currentCodexConversation(name, { ...sources, resumeToken: () => null })).toBeNull();
  });

  it("requires the current node, matching generation and name for Claude", () => {
    const sources = { latest: () => current, endpoint: () => ({ generation: "gen", sessionName: name, transcriptPath: "/claude" }), generation: () => "gen" };
    expect(selectClaudeConversation(name, node, sources)).toBe("/claude");
    expect(selectClaudeConversation(name, "other", sources)).toBeNull();
    expect(selectClaudeConversation(name, node, { ...sources, generation: () => undefined })).toBeNull();
    expect(selectClaudeConversation(name, node, { ...sources, generation: () => "" })).toBeNull();
    expect(selectClaudeConversation(name, node, { ...sources, generation: () => "other" })).toBeNull();
    expect(selectClaudeConversation(name, node, { ...sources, endpoint: () => null })).toBeNull();
    expect(selectClaudeConversation(name, node, { ...sources, endpoint: () => ({ generation: "gen", sessionName: "other", transcriptPath: "/claude" }) })).toBeNull();
  });

  it("requires Pi provenance, the current session, and a matching token", () => {
    const sources = { latest: () => current, sessionFile: vi.fn(() => ({ ok: true as const, sessionFile: "/pi" })),
      resumeEvidence: vi.fn(() => ({ sessionId: current.id, currentProvenance: "scrape" })), resumeToken: vi.fn(() => "/pi") };
    expect(selectPiConversation(name, node, sources)).toBe("/pi");
    for (const provenance of ["hook", "operator"]) {
      expect(selectPiConversation(name, node, { ...sources, resumeEvidence: () => ({ sessionId: current.id, currentProvenance: provenance }) })).toBe("/pi");
    }
    expect(selectPiConversation(name, "other", sources)).toBeNull();
    expect(selectPiConversation(name, node, { ...sources, resumeEvidence: () => null })).toBeNull();
    expect(selectPiConversation(name, node, { ...sources, resumeEvidence: () => ({ sessionId: "old", currentProvenance: "hook" }) })).toBeNull();
    expect(selectPiConversation(name, node, { ...sources, resumeEvidence: () => ({ sessionId: current.id, currentProvenance: "adoption" }) })).toBeNull();
    expect(selectPiConversation(name, node, { ...sources, resumeEvidence: () => ({ sessionId: current.id, currentProvenance: null }) })).toBeNull();
    expect(selectPiConversation(name, node, { ...sources, resumeToken: () => "/other" })).toBeNull();
    const evidence = vi.fn(() => ({ sessionId: current.id, currentProvenance: "hook" }));
    const token = vi.fn(() => "/pi");
    expect(selectPiConversation(name, node, { ...sources, sessionFile: () => ({ ok: false, reason: "missing" }), resumeEvidence: evidence, resumeToken: token })).toBeNull();
    expect(evidence).toHaveBeenCalledOnce();
    expect(token).not.toHaveBeenCalled();
  });

  it("only reads the agy path for the current node", () => {
    const path = vi.fn(() => "/agy");
    expect(selectAgyConversation(name, node, { latest: () => current, transcriptPath: path })).toBe("/agy");
    expect(path).toHaveBeenCalledWith(name);
    path.mockClear();
    expect(selectAgyConversation(name, "other", { latest: () => current, transcriptPath: path })).toBeNull();
    expect(selectAgyConversation(name, node, { latest: () => null, transcriptPath: path })).toBeNull();
    expect(path).not.toHaveBeenCalled();
  });
});
