// workspaces-vf4pb.2: read-only `rig health` vacuity notice when running Code Mode seats
// on measured harnesses burn tokens over a window with zero real Code Mode invocations:
// - `pi` / `agy`: zero real `openrig_code_exec` invocations in the window
// - `codex`: zero native Codex `exec` cells (and zero `openrig_code_exec` calls) in the window
// `claude-code` (native REPL) is excluded here.
import type { Clock } from "./time-values.js";
import { instantOf } from "./time-values.js";
import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health/ports.js";
import type { UsageSamples } from "./usage-samples.js";
import { computeTopBurn } from "./usage-series.js";
import {
  isMeasuredCodeModeRuntime,
  usesNativeCodexCodeMode,
  type CodeModeExecStore,
  rolloutCoversWindow,
  type CodexNativeExecReader,
  type CodexRolloutCoverage,
  type CodexRolloutCoverageStatus,
  type NativeCodexExecRead,
} from "./code-mode-exec/ports.js";

export const DEFAULT_CODE_MODE_VACUITY_WINDOW_HOURS = 6;

export interface CodeModeVacuitySeat {
  readonly sessionName: string;
  readonly runtime: string | null;
  readonly sessionStatus: string | null;
  readonly sessionCodeMode: boolean;
}

/**
 * Why a seat is listed (review-282 F2): `zero_calls` when every source of its real Code Mode calls covered the window and none
 * was found; `coverage_incomplete` when a Codex seat's rollout read did not cover the window (truncated, unreadable, missing
 * or not read at all), so no call was found but zero calls is not claimed.
 */
export type CodeModeVacuityEvidence = "zero_calls" | "coverage_incomplete";

export interface CodeModeVacuityEntry {
  readonly sessionName: string;
  readonly runtime: string;
  readonly tokensDelta: number;
  readonly windowHours: number;
  readonly evidence: CodeModeVacuityEvidence;
  /** The Codex rollout read status (`unknown`: the seat was not read); `null` for runtimes whose calls are all stored. */
  readonly rolloutCoverage: CodexRolloutCoverageStatus | "unknown" | null;
}

/**
 * Pure domain evaluator: returns every running Code Mode seat on a measured runtime (`codex`, `pi`, `agy`)
 * that burned positive tokens over `[now - windowHours, now]` while recording 0 real Code Mode invocations
 * (`openrig_code_exec` for `pi`/`agy`; native Codex `exec` cells or `openrig_code_exec` for `codex`).
 */
export function evaluateCodeModeVacuity(input: {
  readonly seats: readonly CodeModeVacuitySeat[];
  readonly usageSamples: UsageSamples;
  readonly codeExecStore: Pick<CodeModeExecStore, "listInvocations">;
  readonly codexNativeExec?: NativeCodexExecRead | undefined;
  readonly nowIso: string;
  readonly windowHours?: number | undefined;
}): readonly CodeModeVacuityEntry[] {
  const windowHours = input.windowHours ?? DEFAULT_CODE_MODE_VACUITY_WINDOW_HOURS;
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(nowMs) || !Number.isFinite(windowHours) || windowHours <= 0) return [];

  const eligibleSeats: Map<string, CodeModeVacuitySeat> = new Map();
  for (const seat of input.seats) {
    if (seat.sessionStatus !== "running") continue;
    if (!seat.sessionCodeMode) continue;
    if (!isMeasuredCodeModeRuntime(seat.runtime)) continue;
    eligibleSeats.set(seat.sessionName, seat);
  }
  if (eligibleSeats.size === 0) return [];

  const burn = computeTopBurn(input.usageSamples, { windowHours, nowIso: input.nowIso });
  const burnBySeat: Map<string, number> = new Map();
  for (const row of burn.ranked) {
    if (row.tokensDelta > 0) burnBySeat.set(row.seatSession, row.tokensDelta);
  }
  if (burnBySeat.size === 0) return [];

  const sinceMs = nowMs - windowHours * 3_600_000;
  const callsBySeat: Map<string, number> = new Map();
  for (const inv of input.codeExecStore.listInvocations()) {
    if (!inv.ownerSession) continue;
    const ms = Date.parse(inv.createdAt);
    if (!Number.isFinite(ms) || ms < sinceMs || ms > nowMs) continue;
    callsBySeat.set(inv.ownerSession, (callsBySeat.get(inv.ownerSession) ?? 0) + 1);
  }

  const nativeCellsBySeat: Map<string, number> = new Map();
  for (const cell of input.codexNativeExec?.cells ?? []) {
    if (!cell.ownerSession) continue;
    const ms = Date.parse(cell.createdAt);
    if (!Number.isFinite(ms) || ms < sinceMs || ms > nowMs) continue;
    nativeCellsBySeat.set(cell.ownerSession, (nativeCellsBySeat.get(cell.ownerSession) ?? 0) + 1);
  }

  const rolloutBySeat: Map<string, CodexRolloutCoverage> = new Map();
  for (const entry of input.codexNativeExec?.coverage ?? []) rolloutBySeat.set(entry.ownerSession, entry);
  const sinceIso = new Date(sinceMs).toISOString();

  const vacuous: CodeModeVacuityEntry[] = [];
  for (const [sessionName, seat] of eligibleSeats) {
    const tokensDelta = burnBySeat.get(sessionName) ?? 0;
    if (tokensDelta <= 0) continue;
    const openrigCalls = callsBySeat.get(sessionName) ?? 0;
    const codex = usesNativeCodexCodeMode(seat.runtime);
    const nativeCells = codex ? (nativeCellsBySeat.get(sessionName) ?? 0) : 0;
    if (openrigCalls + nativeCells > 0) continue;
    const rollout = codex ? rolloutBySeat.get(sessionName) : undefined;
    const windowCovered = !codex || (rollout !== undefined && rolloutCoversWindow(rollout, sinceIso));
    vacuous.push({
      sessionName,
      runtime: seat.runtime ?? "unknown",
      tokensDelta,
      windowHours,
      evidence: windowCovered ? "zero_calls" : "coverage_incomplete",
      rolloutCoverage: codex ? (rollout?.status ?? "unknown") : null,
    });
  }
  return vacuous.sort((a, b) => (a.sessionName < b.sessionName ? -1 : a.sessionName > b.sessionName ? 1 : 0));
}

export class CodeModeVacuityHealthSource implements HealthObservationSource {
  private readonly seats: () => readonly CodeModeVacuitySeat[];
  private readonly usageSamples: () => UsageSamples;
  private readonly codeExecStore: Pick<CodeModeExecStore, "listInvocations">;
  private readonly codexNativeExecReader: CodexNativeExecReader | undefined;
  private readonly clock: Clock;
  private readonly windowHours: number;
  readonly name = "code-mode-vacuity";

  constructor(deps: {
    readonly seats: () => readonly CodeModeVacuitySeat[];
    readonly usageSamples: () => UsageSamples;
    readonly codeExecStore: Pick<CodeModeExecStore, "listInvocations">;
    readonly codexNativeExecReader?: CodexNativeExecReader | undefined;
    readonly clock: Clock;
    readonly windowHours?: number | undefined;
  }) {
    this.seats = deps.seats;
    this.usageSamples = deps.usageSamples;
    this.codeExecStore = deps.codeExecStore;
    this.codexNativeExecReader = deps.codexNativeExecReader;
    this.clock = deps.clock;
    this.windowHours = deps.windowHours ?? DEFAULT_CODE_MODE_VACUITY_WINDOW_HOURS;
  }

  read(): readonly HealthDetectorObservation[] {
    return [];
  }

  coverage(): readonly HealthSourceCoverage[] {
    const nowIso = this.clock.now();
    const evaluatedAt = instantOf(new Date(nowIso));
    const vacuous = evaluateCodeModeVacuity({
      seats: this.seats(),
      usageSamples: this.usageSamples(),
      codeExecStore: this.codeExecStore,
      codexNativeExec: this.codexNativeExecReader?.readNativeExec(),
      nowIso,
      windowHours: this.windowHours,
    });
    if (vacuous.length === 0) return [];
    const zero = vacuous.filter((entry) => entry.evidence === "zero_calls");
    const incomplete = vacuous.filter((entry) => entry.evidence === "coverage_incomplete");
    const parts: string[] = [];
    if (zero.length > 0) {
      const details = zero
        .map((entry) => `${entry.sessionName} (${entry.runtime}, ${entry.tokensDelta.toLocaleString()} tokens)`)
        .join(", ");
      parts.push(
        `${String(zero.length)} running Code Mode seat(s) burned tokens over the last ${String(this.windowHours)}h with 0 real ` +
        `Code Mode calls (openrig_code_exec / native Codex exec): ${details}`,
      );
    }
    if (incomplete.length > 0) {
      const details = incomplete
        .map((entry) => `${entry.sessionName} (${entry.runtime}, rollout ${entry.rolloutCoverage ?? "unknown"}, ${entry.tokensDelta.toLocaleString()} tokens)`)
        .join(", ");
      parts.push(
        `coverage incomplete for ${String(incomplete.length)} running Code Mode seat(s) that burned tokens over the last ` +
        `${String(this.windowHours)}h with no real Code Mode call found; the rollout read does not cover the window, so 0 calls is ` +
        `not claimed: ${details}`,
      );
    }
    const reason = `Code Mode vacuity: ${parts.join("; ")}`;
    return [{ source: this.name, evaluatedAt, status: "notice", partial: false, reason }];
  }
}
