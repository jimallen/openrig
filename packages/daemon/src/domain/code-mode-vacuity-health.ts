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
  type CodexNativeExecReader,
  type NativeCodexExecCell,
} from "./code-mode-exec/ports.js";

export const DEFAULT_CODE_MODE_VACUITY_WINDOW_HOURS = 6;

export interface CodeModeVacuitySeat {
  readonly sessionName: string;
  readonly runtime: string | null;
  readonly sessionStatus: string | null;
  readonly sessionCodeMode: boolean;
}

export interface CodeModeVacuityEntry {
  readonly sessionName: string;
  readonly runtime: string;
  readonly tokensDelta: number;
  readonly windowHours: number;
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
  readonly codexNativeExecCells?: readonly NativeCodexExecCell[] | undefined;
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
  for (const cell of input.codexNativeExecCells ?? []) {
    if (!cell.ownerSession) continue;
    const ms = Date.parse(cell.createdAt);
    if (!Number.isFinite(ms) || ms < sinceMs || ms > nowMs) continue;
    nativeCellsBySeat.set(cell.ownerSession, (nativeCellsBySeat.get(cell.ownerSession) ?? 0) + 1);
  }

  const vacuous: CodeModeVacuityEntry[] = [];
  for (const [sessionName, seat] of eligibleSeats) {
    const tokensDelta = burnBySeat.get(sessionName) ?? 0;
    if (tokensDelta <= 0) continue;
    const openrigCalls = callsBySeat.get(sessionName) ?? 0;
    const nativeCells = usesNativeCodexCodeMode(seat.runtime) ? (nativeCellsBySeat.get(sessionName) ?? 0) : 0;
    if (openrigCalls + nativeCells > 0) continue;
    vacuous.push({
      sessionName,
      runtime: seat.runtime ?? "unknown",
      tokensDelta,
      windowHours,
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
    let vacuous: readonly CodeModeVacuityEntry[];
    try {
      vacuous = evaluateCodeModeVacuity({
        seats: this.seats(),
        usageSamples: this.usageSamples(),
        codeExecStore: this.codeExecStore,
        codexNativeExecCells: this.codexNativeExecReader?.listNativeExecCells(),
        nowIso,
        windowHours: this.windowHours,
      });
    } catch (error) {
      // Minimal test fixtures that omit migration 062_usage_samples have no usage_samples table.
      if (error instanceof Error && /no such table:\s*usage_samples/i.test(error.message)) return [];
      throw error;
    }
    if (vacuous.length === 0) return [];
    const details = vacuous
      .map((entry) => `${entry.sessionName} (${entry.runtime}, ${entry.tokensDelta.toLocaleString()} tokens)`)
      .join(", ");
    const reason =
      `Code Mode vacuity: ${String(vacuous.length)} running Code Mode seat(s) burned tokens over the last ` +
      `${String(this.windowHours)}h with 0 real Code Mode calls (openrig_code_exec / native Codex exec): ${details}`;
    return [{ source: this.name, evaluatedAt, status: "notice", partial: false, reason }];
  }
}
