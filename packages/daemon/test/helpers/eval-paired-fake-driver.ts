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
 * Lookup key for `FakePairedArmDriver`:
 * - When `codeMode === true`: `<caseId>:<runtime>:code_mode_on:rep<n>:<arm>` or `<caseId>:<runtime>:code_mode_on:<arm>`.
 * - When `codeMode === false` or omitted: `<caseId>:<runtime>:rep<n>:<arm>` or `<caseId>:<runtime>:<arm>`
 *   (and `FakePairedArmDriver.executeArm` also checks explicit `code_mode_off` keys before legacy keys).
 */
export function fakePairedArmKey(
  caseId: string,
  runtime: PairedEvalRuntime,
  arm: PairedEvalArmId,
  repetition?: number,
  codeMode?: boolean,
): string {
  const cmSeg = codeMode === true ? ":code_mode_on" : "";
  return repetition !== undefined
    ? `${caseId}:${runtime}${cmSeg}:rep${String(repetition)}:${arm}`
    : `${caseId}:${runtime}${cmSeg}:${arm}`;
}

export class FakePairedArmDriver implements PairedArmDriver {
  readonly name = "fake-paired";
  private readonly fixtures: Readonly<Record<string, FakePairedArmFixture>>;
  readonly executedOrder: {
    caseId: string;
    runtime: PairedEvalRuntime;
    codeMode: boolean;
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
    const codeMode = request.codeMode === true;
    this.executedOrder.push({
      caseId: request.caseId,
      runtime: request.runtime,
      codeMode,
      repetition: request.repetition,
      arm: request.arm.id,
      orderIndex: request.orderIndex,
      includeEdgSkill: request.arm.includeEdgSkill,
      pinnedModel: request.pinnedModel,
    });

    let exactKey: string;
    let sharedKey: string;
    let fixture: FakePairedArmFixture | undefined;
    if (codeMode) {
      // Never silently fall back to legacy/off fixtures when codeMode is enabled.
      exactKey = fakePairedArmKey(request.caseId, request.runtime, request.arm.id, request.repetition, true);
      sharedKey = fakePairedArmKey(request.caseId, request.runtime, request.arm.id, undefined, true);
      fixture = this.fixtures[exactKey] ?? this.fixtures[sharedKey];
    } else {
      const explicitExact = `${request.caseId}:${request.runtime}:code_mode_off:rep${String(request.repetition)}:${request.arm.id}`;
      const explicitShared = `${request.caseId}:${request.runtime}:code_mode_off:${request.arm.id}`;
      exactKey = fakePairedArmKey(request.caseId, request.runtime, request.arm.id, request.repetition, false);
      sharedKey = fakePairedArmKey(request.caseId, request.runtime, request.arm.id, undefined, false);
      fixture = this.fixtures[explicitExact] ?? this.fixtures[exactKey] ?? this.fixtures[explicitShared] ?? this.fixtures[sharedKey];
    }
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
