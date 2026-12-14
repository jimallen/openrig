/**
 * workspaces-q0ygw.1.7.3 (U7c): Deterministic fake `PairedArmDriver` backed by recorded fixtures
 * (zero model spend, CI-runnable end-to-end with the real U7b `TaskTokenLedger` adapters).
 */

import type { TaskTokenWindow } from "./eval-ledger.js";
import type { PairedAcceptanceVerdict, PairedGraphFacts } from "./eval-paired-report.js";
import type { PairedArmDriver, PairedArmExecutionRequest, PairedArmExecutionResult } from "./eval-paired-runner.js";
import type { PairedEvalArmId, PairedEvalRuntime } from "./eval-paired-schema.js";

export interface FakePairedArmFixture {
  readonly sessionName: string;
  readonly occupantGeneration?: string;
  readonly window: TaskTokenWindow;
  readonly wallClockMs: number;
  readonly acceptance: PairedAcceptanceVerdict;
  readonly graphFacts?: PairedGraphFacts | null;
  readonly error?: string | null;
}

/**
 * Lookup key for `FakePairedArmDriver`: `<caseId>:<runtime>:rep<n>:<arm>` (specific repetition)
 * or fallback `<caseId>:<runtime>:<arm>` (shared across repetitions).
 */
export function fakePairedArmKey(
  caseId: string,
  runtime: PairedEvalRuntime,
  arm: PairedEvalArmId,
  repetition?: number,
): string {
  return repetition !== undefined ? `${caseId}:${runtime}:rep${String(repetition)}:${arm}` : `${caseId}:${runtime}:${arm}`;
}

export class FakePairedArmDriver implements PairedArmDriver {
  readonly name = "fake-paired";
  private readonly fixtures: Readonly<Record<string, FakePairedArmFixture>>;
  readonly executedOrder: {
    caseId: string;
    runtime: PairedEvalRuntime;
    repetition: number;
    arm: PairedEvalArmId;
    orderIndex: 0 | 1;
    includeEdgSkill: boolean;
    pinnedModel: string;
  }[] = [];

  constructor(fixtures: Readonly<Record<string, FakePairedArmFixture>>) {
    this.fixtures = fixtures;
  }

  executeArm(request: PairedArmExecutionRequest): Promise<PairedArmExecutionResult> {
    this.executedOrder.push({
      caseId: request.caseId,
      runtime: request.runtime,
      repetition: request.repetition,
      arm: request.arm.id,
      orderIndex: request.orderIndex,
      includeEdgSkill: request.arm.includeEdgSkill,
      pinnedModel: request.pinnedModel,
    });

    const exactKey = fakePairedArmKey(request.caseId, request.runtime, request.arm.id, request.repetition);
    const sharedKey = fakePairedArmKey(request.caseId, request.runtime, request.arm.id);
    const fixture = this.fixtures[exactKey] ?? this.fixtures[sharedKey];
    if (!fixture) {
      return Promise.resolve({
        seat: { runtime: request.runtime, sessionName: `missing-${request.caseId}-${request.arm.id}` },
        window: { startIso: "2026-12-14T00:00:00.000Z", endIso: "2026-12-14T00:00:00.000Z" },
        wallClockMs: 0,
        acceptance: { pass: false, exitCode: null, summary: `FakePairedArmDriver: no fixture for "${exactKey}" or "${sharedKey}"` },
        graphFacts: null,
        error: `FakePairedArmDriver: no fixture for "${exactKey}" or "${sharedKey}"`,
      });
    }

    return Promise.resolve({
      seat: {
        runtime: request.runtime,
        sessionName: fixture.sessionName,
        ...(fixture.occupantGeneration !== undefined ? { occupantGeneration: fixture.occupantGeneration } : {}),
      },
      window: fixture.window,
      wallClockMs: fixture.wallClockMs,
      acceptance: fixture.acceptance,
      graphFacts: request.arm.id === "edg_on" ? (fixture.graphFacts ?? null) : null,
      error: fixture.error ?? null,
    });
  }
}
