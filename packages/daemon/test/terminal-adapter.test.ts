import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect } from "vitest";
import { TerminalAdapter } from "../src/adapters/terminal-adapter.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const MOCK_BINDING: NodeBinding = {
  id: "bind-1",
  nodeId: mintNodeId("node-1"),
  tmuxSession: mintSessionName("infra-server@test-rig"),
  tmuxWindow: null,
  tmuxPane: null,
  updatedAt: timeTextOf(""),
  cwd: "/project",
};

describe("TerminalAdapter", () => {
  const adapter = new TerminalAdapter();

  // Test 1
  it("project returns empty success", async () => {
    const result = await adapter.project(
      { entries: [], diagnostics: [], conflicts: [], noOps: [], startup: { files: [], actions: [] }, runtime: "terminal", cwd: "/project" },
      MOCK_BINDING,
    );
    expect(result).toEqual({ projected: [], skipped: [], failed: [] });
  });

  // Test 2
  it("deliverStartup returns empty success", async () => {
    const result = await adapter.deliverStartup([], MOCK_BINDING);
    expect(result).toEqual({ delivered: 0, failed: [] });
  });

  // Test 3
  it("checkReady returns { ready: true } immediately", async () => {
    const result = await adapter.checkReady(MOCK_BINDING);
    expect(result).toEqual({ ready: true });
  });

  it("runtime is 'terminal'", () => {
    expect(adapter.runtime).toBe("terminal");
  });

  it("listInstalled returns empty array", async () => {
    const result = await adapter.listInstalled(MOCK_BINDING);
    expect(result).toEqual([]);
  });

  // NS-T04
  it("launchHarness is no-op returning ok", async () => {
    const result = await adapter.launchHarness(MOCK_BINDING, { name: mintSessionName("infra-server@test-rig") });
    expect(result).toEqual({ ok: true });
  });
});
