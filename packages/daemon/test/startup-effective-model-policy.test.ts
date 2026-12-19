import { describe, expect, it, vi } from "vitest";
import { readCurrentGenerationEffectiveModel } from "../src/domain/model-divergence/current-generation-effective-model.js";
import type { PinnedSeat } from "../src/domain/model-divergence/model-divergence-monitor.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";

const seat: PinnedSeat = {
  nodeId: nodeId("n1"), rigId: rigId("r1"), rigName: "r", sessionName: sessionName("build-impl@r"),
  runtime: "codex", pinnedModel: "model", generation: "g1",
};

function ports() {
  return {
    process: { getPanePid: vi.fn(() => Promise.resolve(null)), listProcesses: vi.fn(() => Promise.resolve([])), readThreadIdByPid: vi.fn(() => undefined) },
    bootAtOf: vi.fn(() => null), generationOf: vi.fn(() => null), bindingOf: vi.fn(() => null),
    paneOf: vi.fn(() => null), identityOf: vi.fn(() => null), sidecarOf: vi.fn(() => null),
    codexPath: vi.fn(() => null), readCodexHeader: vi.fn(() => ({ kind: "unreadable" as const, detail: "absent" })),
    fileExists: vi.fn(() => false), files: { open: vi.fn(() => null) },
  };
}

describe("startup effective-model policy", () => {
  it("refuses an unsupported runtime without reading occupant state", async () => {
    const io = ports();
    expect(await readCurrentGenerationEffectiveModel({ ...seat, runtime: "agy" }, undefined, io))
      .toEqual({ ok: false, reason: "runtime agy has no effective-model reader yet" });
    expect(io.bootAtOf).not.toHaveBeenCalled();
    expect(io.files.open).not.toHaveBeenCalled();
  });

  it("keeps codex and Claude on their separate verified occupant record paths", async () => {
    const codex = ports();
    const codexResult = await readCurrentGenerationEffectiveModel(seat, undefined, codex);
    expect(codexResult.ok).toBe(false);
    expect(codex.bootAtOf).toHaveBeenCalledWith(seat.nodeId);
    expect(codex.sidecarOf).not.toHaveBeenCalled();
    const claude = ports();
    const claudeResult = await readCurrentGenerationEffectiveModel({ ...seat, runtime: "claude-code" }, undefined, claude);
    expect(claudeResult.ok).toBe(false);
    expect(claude.sidecarOf).toHaveBeenCalledWith(seat.sessionName);
    expect(claude.codexPath).not.toHaveBeenCalled();
  });
});
