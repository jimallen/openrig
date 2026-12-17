import { requirePresent } from "./helpers/require-present.js";
/**
 * workspaces-q0ygw.1.8: delivery-mode refusal and EDG uptake reporting in the paired cost evaluation.
 *
 *   (2) each arm records how its prompt reached the seat; a pair whose two arms differ is refused from every measured column and
 *       counted, a pair with an unverified arm is flagged.
 *   (3) the report gives EDG uptake per arm, the effect as-assigned (every valid pair) and as-treated (pairs whose EDG ON arm
 *       ran a graph), and reads a negative control's uptake as specificity, from the case's declared `edgRole`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadPairedEvalCasesFromDir } from "./helpers/eval-cases.js";
import type { TaskTokenMeasurement } from "./helpers/eval-ledger.js";
import {
  renderPairedMarkdownReport,
  summarizePairedCell,
  uptakeReading,
  type PairedArmOutcome,
  type PairedEvalReport,
  type PairedGraphFacts,
  type PairedPromptDelivery,
  type PairedRepetitionOutcome,
} from "./helpers/eval-paired-report.js";
import { runPairedEvals, type PairedArmDriver } from "./helpers/eval-paired-runner.js";
import { validatePairedEvalCase, type PairedEvalCase } from "./helpers/eval-paired-schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAIRED_CASES_DIR = path.resolve(HERE, "..", "..", "test-system", "evals", "cases", "paired");

const AFTER: PairedPromptDelivery = { mode: "after_startup_turn", signal: "turn_end_hook" };
const UNVERIFIED: PairedPromptDelivery = { mode: "unverified", reason: "startup_turn_end_not_observed" };

function tokens(base: number): TaskTokenMeasurement {
  return {
    uncachedInputTokens: base,
    outputTokensIncludingReasoning: base / 10,
    cacheReadTokens: base * 10,
    cacheWriteTokens: base / 2,
    costTotalUsd: null,
    turns: 3,
    source: "test",
    model: "m",
    warnings: [],
  };
}

function graph(runs: number): PairedGraphFacts {
  return { graphRuns: runs, certifiedBypasses: runs, guardMissHalts: 0, graphResumes: 0 };
}

function arm(o: {
  readonly id: "edg_off" | "edg_on";
  readonly base: number;
  readonly pass: boolean;
  readonly graphFacts?: PairedGraphFacts | null;
  readonly delivery?: PairedPromptDelivery;
  readonly error?: string;
}): PairedArmOutcome {
  return {
    arm: o.id,
    orderIndex: o.id === "edg_off" ? 0 : 1,
    wallClockMs: 1_000,
    acceptance: { pass: o.pass, exitCode: o.pass ? 0 : 1, summary: o.pass ? "ok" : "fail" },
    tokens: tokens(o.base),
    graphFacts: o.graphFacts ?? null,
    error: o.error ?? null,
    ...(o.delivery !== undefined ? { delivery: o.delivery } : {}),
  };
}

function pair(repetition: number, edgOff: PairedArmOutcome, edgOn: PairedArmOutcome, caseId = "c-target"): PairedRepetitionOutcome {
  return { caseId, runtime: "claude-code", pinnedModel: "m", repetition, firstArm: "edg_off", edgOff, edgOn };
}

const META = { caseId: "c-target", caseName: "Target", taskKind: "green_chain", runtime: "claude-code" as const, pinnedModel: "m" };

/** p1 treated + clean, p2 untreated + clean, p3 treated + delivery mismatch, p4 errored. */
function targetPairs(): PairedRepetitionOutcome[] {
  return [
    pair(1, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 600, pass: true, graphFacts: graph(1), delivery: AFTER })),
    pair(2, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 900, pass: false, graphFacts: graph(0), delivery: AFTER })),
    pair(3, arm({ id: "edg_off", base: 1_000, pass: false, delivery: AFTER }), arm({ id: "edg_on", base: 400, pass: true, graphFacts: graph(2), delivery: UNVERIFIED })),
    pair(4, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 100, pass: true, graphFacts: graph(1), delivery: AFTER, error: "boom" })),
  ];
}

describe("workspaces-q0ygw.1.8 (2): a pair whose arms received their prompts in different modes is refused from the measured columns", () => {
  it("refuses the mismatched pair from every measured column and counts it; a clean pair stays; an errored pair stays excluded", () => {
    const cell = summarizePairedCell({ ...META, edgRole: "target" }, targetPairs());
    expect(cell.validPairs).toBe(3);
    expect(cell.erroredPairs).toBe(1);
    expect(cell.deliveryMismatchedPairs).toBe(1);
    expect(cell.deliveryUnverifiedPairs).toBe(1);
    for (const col of [cell.uncachedInputTokens, cell.outputTokensIncludingReasoning, cell.cacheReadTokens, cell.cacheWriteTokens, cell.turns, cell.wallClockMs]) {
      expect(col.includedPairs).toBe(2);
      expect(col.excludedPairs).toBe(2);
    }
    expect(cell.uncachedInputTokens.perPairDiffs).toEqual([-400, -100]);
    expect(cell.uncachedInputTokens.medianPairedDiff).toBe(-250);
    // Pass rates are capability, not the window: the mismatched pair still counts there.
    expect([cell.passOff, cell.passOn]).toEqual([2, 2]);
  });

  it("an arm with no delivery record reads as unverified: against a verified arm it is a mismatch, against another unrecorded arm it is flagged only", () => {
    const halfRecorded = summarizePairedCell(META, [
      pair(1, arm({ id: "edg_off", base: 1_000, pass: true }), arm({ id: "edg_on", base: 500, pass: true, delivery: AFTER })),
    ]);
    expect(halfRecorded.deliveryMismatchedPairs).toBe(1);
    expect(halfRecorded.uncachedInputTokens.includedPairs).toBe(0);

    const unrecorded = summarizePairedCell(META, [
      pair(1, arm({ id: "edg_off", base: 1_000, pass: true }), arm({ id: "edg_on", base: 500, pass: true })),
    ]);
    expect(unrecorded.deliveryMismatchedPairs).toBe(0);
    expect(unrecorded.deliveryUnverifiedPairs).toBe(1);
    expect(unrecorded.uncachedInputTokens.perPairDiffs).toEqual([-500]);
  });

  it("two verified arms whose signals differ (turn_end_hook vs running_then_idle) are the same mode, not a mismatch", () => {
    const cell = summarizePairedCell(META, [
      pair(1, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 700, pass: true, delivery: { mode: "after_startup_turn", signal: "running_then_idle" } })),
    ]);
    expect(cell.deliveryMismatchedPairs).toBe(0);
    expect(cell.deliveryUnverifiedPairs).toBe(0);
    expect(cell.uncachedInputTokens.perPairDiffs).toEqual([-300]);
  });
});

describe("workspaces-q0ygw.1.8 (3): uptake per arm, as-assigned and as-treated, with negative controls read as specificity", () => {
  it("counts uptake over the valid pairs' EDG ON arms and restricts as-treated to the pairs whose ON arm ran a graph", () => {
    const cell = summarizePairedCell({ ...META, edgRole: "target" }, targetPairs());
    expect(cell.edgUptake).toEqual({ onArms: 3, onArmsWithGraph: 2, onArmsNotObserved: 0 });
    // As-treated: p1 and p3 (p2 ran no graph, p4 errored).
    expect(cell.asTreated.pairs).toBe(2);
    expect([cell.asTreated.passOff, cell.asTreated.passOn]).toEqual([1, 2]);
    expect(cell.asTreated.regret).toBe(-0.5);
    // p3's token columns are refused (delivery mismatch), so as-treated tokens rest on p1 alone.
    expect(cell.asTreated.uncachedInputTokens.perPairDiffs).toEqual([-400]);
    expect(cell.asTreated.uncachedInputTokens.excludedPairs).toBe(1);
    expect(cell.asTreated.cacheReadTokens.medianPairedDiff).toBe(-4_000);
  });

  it("an ON arm with no graph facts is not observed: neither a use nor a non-use", () => {
    const cell = summarizePairedCell({ ...META, edgRole: "negative_control" }, [
      pair(1, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 900, pass: true, graphFacts: graph(0), delivery: AFTER })),
      pair(2, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 900, pass: true, graphFacts: null, delivery: AFTER })),
      pair(3, arm({ id: "edg_off", base: 1_000, pass: true, delivery: AFTER }), arm({ id: "edg_on", base: 900, pass: true, graphFacts: graph(1), delivery: AFTER })),
    ]);
    expect(cell.edgUptake).toEqual({ onArms: 3, onArmsWithGraph: 1, onArmsNotObserved: 1 });
    expect(uptakeReading(cell)).toBe("specificity 1/2 (no graph where none is wanted), 1 not observed");
  });

  it("reads a target as uptake, a negative control as specificity, and an undeclared role with no reading", () => {
    const u = { onArms: 3, onArmsWithGraph: 1, onArmsNotObserved: 0 };
    expect(uptakeReading({ edgRole: "target", edgUptake: u })).toBe("uptake 1/3");
    expect(uptakeReading({ edgRole: "negative_control", edgUptake: u })).toBe("specificity 2/3 (no graph where none is wanted)");
    expect(uptakeReading({ edgRole: null, edgUptake: u })).toBe("role undeclared: 1/3 ran a graph");
  });

  it("renders the uptake section and one per-arm line per pair, naming refused and errored pairs", () => {
    const pairs = targetPairs();
    const report: PairedEvalReport = {
      schemaVersion: 1,
      driver: "test",
      generatedAtIso: "2026-12-16T06:00:00.000Z",
      excludedRuntimes: [],
      budgets: [],
      cells: [summarizePairedCell({ ...META, edgRole: "target" }, pairs)],
      pairs,
      warnings: [],
    };
    const md = renderPairedMarkdownReport(report);
    expect(md).toContain("## EDG Uptake: as-assigned vs as-treated (workspaces-q0ygw.1.8)");
    expect(md).toContain("| `c-target` | `claude-code` | `target` | uptake 2/3 | 2/3 / 2/3 | 1/2 / 2/2 | -250 / -25 / -2,500 / -125 | -400 / -40 / -4,000 / -200 | 1 / 1 |");
    expect(md).toContain("- `c-target` `claude-code` rep 1: edg_off delivery after_startup_turn (turn_end_hook); edg_on graphs 1 (bypasses 1, halts 0, resumes 0), delivery after_startup_turn (turn_end_hook)");
    expect(md).toContain("rep 3: edg_off delivery after_startup_turn (turn_end_hook); edg_on graphs 2 (bypasses 2, halts 0, resumes 0), delivery unverified (startup_turn_end_not_observed) [delivery mismatch: measured columns refused]");
    expect(md).toContain("rep 4: edg_off delivery after_startup_turn (turn_end_hook); edg_on graphs 1 (bypasses 1, halts 0, resumes 0), delivery after_startup_turn (turn_end_hook) [errored pair: excluded]");
  });
});

describe("workspaces-q0ygw.1.8: delivery and role flow from the driver and the case into the report", () => {
  const baseCase: PairedEvalCase = {
    kind: "paired",
    id: "flow",
    name: "Flow",
    prompt: "p",
    fixtureRepo: "repo",
    runtimes: ["claude-code"],
    repetitions: 1,
    arms: [{ id: "edg_off", includeEdgSkill: false }, { id: "edg_on", includeEdgSkill: true }],
    acceptance: { argv: ["true"], timeoutMs: 1_000, expectExitCode: 0, expectFiles: [] },
    edgRole: "negative_control",
  };

  it("carries each arm's delivery onto its outcome, records a driver error as unverified, and labels the cell with the case's role", async () => {
    const driver: PairedArmDriver = {
      name: "flow",
      executeArm(req) {
        if (req.arm.id === "edg_on") return Promise.reject(new Error("seat exploded"));
        return Promise.resolve({
          seat: { runtime: req.runtime, sessionName: "s" },
          window: { startIso: "2026-12-16T06:00:00.000Z", endIso: "2026-12-16T06:01:00.000Z" },
          wallClockMs: 10,
          acceptance: { pass: true, exitCode: 0, summary: "ok" },
          graphFacts: null,
          error: null,
          delivery: { mode: "after_startup_turn", signal: "running_then_idle" },
        });
      },
    };
    const report = await runPairedEvals({
      cases: [baseCase],
      driver,
      ledger: { measure: () => Promise.resolve(tokens(1_000)) },
      pinnedModels: { "claude-code": "m" },
    });
    expect(report.pairs).toHaveLength(1);
    expect(requirePresent(report.pairs[0]).edgOff.delivery).toEqual({ mode: "after_startup_turn", signal: "running_then_idle" });
    expect(requirePresent(report.pairs[0]).edgOn.delivery).toEqual({ mode: "unverified", reason: "driver_error" });
    expect(report.cells.map((c) => c.edgRole)).toEqual(["negative_control"]);
  });

  it("refuses an unknown edgRole and passes a declared one through", () => {
    const raw = { ...baseCase, arms: [...baseCase.arms], acceptance: { ...baseCase.acceptance } };
    const bad = validatePairedEvalCase({ ...raw, edgRole: "positive" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.map((e) => e.code)).toEqual(["EDG_ROLE_INVALID"]);
    const good = validatePairedEvalCase(raw);
    expect(good.ok && good.case.edgRole).toBe("negative_control");
    const undeclared: Record<string, unknown> = { ...raw };
    delete undeclared["edgRole"];
    const none = validatePairedEvalCase(undeclared);
    expect(none.ok && none.case.edgRole === undefined).toBe(true);
  });

  it("every shipped EDG case declares its role, and the role agrees with the case's own name", () => {
    const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
    expect(loaded.errors).toEqual([]);
    const docs = parseYaml(readFileSync(path.join(PAIRED_CASES_DIR, "edg-tasks.yaml"), "utf8")) as unknown[];
    expect(loaded.cases).toHaveLength(docs.length);
    expect(loaded.cases.length).toBeGreaterThan(0);
    for (const c of loaded.cases) {
      expect(c.edgRole, c.id).toBeDefined();
      expect(c.edgRole === "negative_control", c.id).toBe(c.name.includes("(negative control)"));
    }
  });
});
