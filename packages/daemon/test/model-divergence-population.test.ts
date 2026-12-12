import { describe, expect, it, vi } from "vitest";
import { storedTimeOf } from "../src/domain/time-values.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { ModelDivergencePopulation, type DivergenceSeatFact, type DivergenceSessionFact } from "../src/domain/model-divergence/population.js";

const seat: DivergenceSeatFact = { nodeId: nodeId("n"), rigId: rigId("r"), rigName: "demo", logicalId: "orch.lead", runtime: "codex", pinnedModel: "gpt" };
const session = (id: string, status: string, createdAt = "2026-01-01"): DivergenceSessionFact => ({ nodeId: nodeId("n"), id, sessionName: sessionName(`seat-${id}`), status, createdAt: storedTimeOf(createdAt) });

function population(declaration: DivergenceSeatFact, sessions: DivergenceSessionFact[]): ModelDivergencePopulation {
  return new ModelDivergencePopulation({ readRunningSessions: () => ({ seats: [declaration], sessions }), generationOf: () => "generation" });
}

describe("model divergence population — the established SQL rule", () => {
  it("reads running facts once for a snapshot shared by both decisions", () => {
    const readRunningSessions = vi.fn(() => ({ seats: [seat], sessions: [session("001", "running")] }));
    const p = new ModelDivergencePopulation({ readRunningSessions, generationOf: () => "generation" });
    const snapshot = p.snapshot();
    expect(snapshot.pinnedSeats()).toHaveLength(1);
    expect(snapshot.orchestratorSeats("demo")).toEqual(["seat-001"]);
    expect(snapshot.orchestratorSeats("demo")).toEqual(["seat-001"]);
    expect(readRunningSessions).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["running", true], ["idle", false], ["unknown", false], ["detached", false], ["exited", false], ["superseded", false],
  ])("%s is selected for pinned detection and orch only when running", (status, included) => {
    const p = population(seat, [session("001", status)]);
    expect(p.pinnedSeats().map((entry) => entry.sessionName)).toEqual(included ? ["seat-001"] : []);
    expect(p.orchestratorSeats("demo")).toEqual(included ? ["seat-001"] : []);
  });
  it("ignores a seat without a session", () => {
    const p = population(seat, []);
    expect(p.pinnedSeats()).toEqual([]);
    expect(p.orchestratorSeats("demo")).toEqual([]);
  });
  it.each([[null, false], ["", false], [" ", true], ["gpt", true]])("pin %j has detector eligibility %s without changing recipients", (pin, included) => {
    const p = population({ ...seat, pinnedModel: pin }, [session("001", "running")]);
    expect(p.pinnedSeats().length).toBe(included ? 1 : 0);
    expect(p.orchestratorSeats("demo")).toEqual(["seat-001"]);
  });
  it.each([["orch.lead", true], ["Orch.lead", true], ["ORCH.lead", true], ["orchxlead", false], ["xorch.a", false], ["build.impl", false]])("orch LIKE matches %s: %s", (logicalId, included) => {
    const p = population({ ...seat, logicalId }, [session("001", "running")]);
    expect(p.pinnedSeats()).toHaveLength(1);
    expect(p.orchestratorSeats("demo")).toEqual(included ? ["seat-001"] : []);
    expect(p.orchestratorSeats("other")).toEqual([]);
  });
  it("chooses newest running by created time then id, but alerts every running orch row", () => {
    const p = population(seat, [session("001", "running", "2026-01-02"), session("002", "running", "2026-01-01"), session("003", "running", "2026-01-02"), session("004", "idle", "2026-01-03")]);
    expect(p.pinnedSeats()).toMatchObject([{ sessionName: "seat-003", generation: "generation" }]);
    expect(p.orchestratorSeats("demo")).toEqual(["seat-001", "seat-002", "seat-003"]);
  });
  it("orders running rows by creation time before id", () => {
    const p = population(seat, [session("001", "running", "2026-01-02"), session("002", "running", "2026-01-01")]);
    expect(p.pinnedSeats().map((entry) => entry.sessionName)).toEqual(["seat-001"]);
  });
  it("orders non-ASCII times by SQLite's UTF-8 bytes, not locale collation", () => {
    const p = population(seat, [session("001", "running", "z"), session("002", "running", "é")]);
    expect(p.pinnedSeats().map((entry) => entry.sessionName)).toEqual(["seat-002"]);
  });
  it("keeps an older running row over a newer idle row", () => {
    const p = population(seat, [session("001", "running"), session("002", "idle", "2026-01-02")]);
    expect(p.pinnedSeats().map((entry) => entry.sessionName)).toEqual(["seat-001"]);
    expect(p.orchestratorSeats("demo")).toEqual(["seat-001"]);
  });
});
