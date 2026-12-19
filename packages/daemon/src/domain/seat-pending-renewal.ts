// A seat's requested future handover. The durable claim is the at-most-once boundary: an interrupted claim is unknown, never retried.
import type { AgentActivity } from "./agent-activity.js";
import { pickLatestByOrdering, type ActivityHistoryProvenance } from "./agent-activity-store.js";
import { endsTheSeat, type IdleSeatFacts } from "./idle-seat-alert.js";
import { parseHandoverSource } from "./seat-handover-planner.js";
import { blockingChecks, type RelaunchChecks } from "./relaunch-checks.js";
import type { Clock } from "./time-values.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";

/** A renewal observes only a ready, running occupant that was not intentionally stopped. */
export function renewalSeatIsRunning(seat: Pick<NodeInventoryEntry, "sessionStatus" | "startupStatus" | "intentionallyStopped">): boolean {
  return seat.sessionStatus === "running" && seat.startupStatus === "ready" && seat.intentionallyStopped !== true;
}

/** Only agy provides the sidecar used as renewal self-report evidence. */
export function renewalNeedsSelfReport(runtime: string | null): boolean {
  return runtime === "agy";
}

/** Preserve the distinction between an unregistered runtime and a registered one without a reader. */
export async function renewalBackgroundJobs(runtime: string | null, registered: boolean, read: () => Promise<number | null>): Promise<{ jobs: number | null; backgroundEvidence: RenewalBackgroundEvidence }> {
  if (!registered) return { jobs: null, backgroundEvidence: "failed" };
  if (runtime !== "claude-code") return { jobs: null, backgroundEvidence: "unsupported" };
  try {
    const jobs = await read();
    return { jobs, backgroundEvidence: jobs === null ? "failed" : "observed" };
  } catch { return { jobs: null, backgroundEvidence: "failed" }; }
}

export function renewalRelaunchHold(checks: RelaunchChecks | null | undefined): string | null {
  if (!checks) return "Relaunch checks unavailable";
  const blocked = blockingChecks(checks);
  return blocked.length ? `Relaunch held: ${blocked.join(", ")}` : null;
}

export function renewalHandoverOutcome(result: { ok: true } | { ok: false; code: string; message: string }, deferred: boolean): { ok: true } | { ok: false; deferred: boolean; message?: string } {
  return result.ok ? { ok: true } : { ok: false, deferred: deferred || result.code === "relaunch_check_held", ...(deferred ? {} : { message: result.message }) };
}

export interface PendingRenewal {
  readonly id: string;
  readonly seat: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly source: string;
  readonly reason: string;
  readonly requestedBy: string;
  readonly state: string;
}

export interface PendingRenewalStore {
  create(row: PendingRenewal): void;
  list(seat?: string): PendingRenewal[];
  pending(): PendingRenewal[];
  cancel(id: string): boolean;
  claim(id: string, now: string): boolean;
  expireDue(now: string): void;
  defer(id: string, detail: string): void;
  failPending(id: string, detail: string): void;
  finish(id: string, state: "completed" | "failed", detail?: string | null): void;
}

/**
 * workspaces-1kzs3 (F522): canonical seat-ref resolution for reading pending renewals.
 * Resolves the seat reference through SeatStatusService BEFORE reading raw renewal rows, so
 * ambiguous references and rig-id precedence are never bypassed by raw string lookup; only
 * `seat_not_found` falls back to historical/orphaned rows keyed by `seatRef`.
 */
export function resolveSeatRenewals<TErr extends { readonly ok: false; readonly code: string }>(
  seatRef: string,
  ports: {
    getStatus(ref: string): { readonly ok: true; readonly status: { readonly current_occupant: string | null } } | TErr;
    list(seat: string): PendingRenewal[];
  },
): { readonly ok: true; readonly rows: PendingRenewal[] } | { readonly ok: false; readonly refusal: TErr } {
  const status = ports.getStatus(seatRef);
  if (!status.ok) {
    if (status.code === "seat_ambiguous" || status.code === "seat_ref_required") {
      return { ok: false, refusal: status };
    }
    return { ok: true, rows: ports.list(seatRef) };
  }
  const rows = status.status.current_occupant ? ports.list(status.status.current_occupant) : [];
  return { ok: true, rows };
}

/** Request admission is owned here; the persistence port stores only a validated request. */
export async function requestPendingRenewal(input: {
  seatRef: string; reason: string | null; source: string | null; operator: string | null; requestedBy: string | null;
  dryRun: boolean; despite: readonly string[]; withinMs: unknown;
}, ports: {
  preflight(input: { seatRef: string; reason: string | null; source: string; operator: string | null; dryRun: true }): Promise<
    | { ok: true; plan: { currentOccupant: string | null; currentStatus: { sessionStatus: string | null }; reason: string; operator: string | null } }
    | { ok: true; result: unknown }
    | { ok: false; code: string; message: string }
  >;
  create: ((row: PendingRenewal) => void) | null;
  readonly clock: Clock;
  newId(): string;
}): Promise<{ ok: true; renewal: PendingRenewal } | { ok: false; code: string; message: string }> {
  if (input.dryRun || input.despite.length > 0) return { ok: false, code: "invalid_deferred_options", message: "A deferred handover cannot use --dry-run or --despite." };
  const maxWithinMs = 24 * 60 * 60 * 1000;
  const withinMs = input.withinMs ?? maxWithinMs;
  if (typeof withinMs !== "number" || !Number.isSafeInteger(withinMs) || withinMs <= 0 || withinMs > maxWithinMs) {
    return { ok: false, code: "invalid_within", message: "The renewal lifetime must be positive and at most 24 hours." };
  }
  const parsed = parseHandoverSource(input.source, "deferred");
  if (!parsed.ok) return parsed;
  const plan = await ports.preflight({ seatRef: input.seatRef, reason: input.reason, source: parsed.source.raw, operator: input.operator, dryRun: true });
  if (!plan.ok) return plan;
  if (!("plan" in plan) || !plan.plan.currentOccupant || plan.plan.currentStatus.sessionStatus !== "running") return { ok: false, code: "seat_not_running", message: "A deferred handover needs a running seat." };
  if (!plan.plan.reason.trim()) return { ok: false, code: "missing_reason", message: "Missing required option: --reason <reason>" };
  if (!ports.create) return { ok: false, code: "renewal_unavailable", message: "Deferred handover is unavailable." };
  const requestedAt = ports.clock.now();
  const trimmedRequestedBy = input.requestedBy?.trim();
  const trimmedOperator = plan.plan.operator?.trim();
  const renewal: PendingRenewal = { id: ports.newId(), seat: plan.plan.currentOccupant, requestedAt,
    expiresAt: new Date(Date.parse(requestedAt) + withinMs).toISOString(), source: parsed.source.raw, reason: plan.plan.reason,
    requestedBy: (trimmedRequestedBy !== undefined && trimmedRequestedBy.length > 0 ? trimmedRequestedBy : undefined) ?? (trimmedOperator !== undefined && trimmedOperator.length > 0 ? trimmedOperator : undefined) ?? "operator", state: "pending" };
  ports.create(renewal);
  return { ok: true, renewal };
}

/** Unsupported is distinct from a failed observation: only the former can use two consecutive confirmed idle sweeps. */
export type RenewalBackgroundEvidence = "observed" | "unsupported" | "failed";
/** Self-report sidecar agreement for agy (`status.json`) where present. */
export type RenewalSelfReport = "absent" | "idle" | "busy" | "error" | "unreadable";
export interface RenewalObservation {
  readonly facts: IdleSeatFacts;
  readonly backgroundEvidence: RenewalBackgroundEvidence;
  /** Occupant-generation provenance of `facts.history` (from `AgentActivityStore.historyProvenance`).
   *  Omitted / undefined fails closed on the relaxed agy no-idle-spell path. */
  readonly historyProvenance?: ActivityHistoryProvenance;
  /** Self-report agreement for agy (`status.json` sidecar) where present. */
  readonly selfReport?: RenewalSelfReport;
}
export interface PendingRenewalPorts {
  pending(): readonly PendingRenewal[];
  readonly clock: Clock;
  expireDue(now: string): void;
  observe(row: PendingRenewal): Promise<RenewalObservation | null>;
  hold(row: PendingRenewal): Promise<string | null>;
  /** Compare-and-set pending to claimed, durably; cancellation competes with this operation. */
  claim(id: string, now: string): boolean;
  /** Existing handover, holding its lifecycle lease, invokes beforeCutover immediately before terminating the retiree. */
  handover(row: PendingRenewal, beforeCutover: () => Promise<boolean>): Promise<{ readonly ok: boolean; readonly deferred?: boolean; readonly message?: string }>;
  defer(id: string, detail: string): void;
  failPending(id: string, detail: string): void;
  finish(id: string, state: "completed" | "failed", detail?: string | null): void;
}

type HistoryBoundary = "idle" | "busy" | "needs_input" | "exited" | "none";
interface HistoryBoundaryRow {
  readonly activity: AgentActivity;
  readonly kind: Exclude<HistoryBoundary, "none">;
}

/**
 * What the seat's current-generation recorded hook history says about its turn boundary (workspaces-van9c):
 * - `"idle"`: latest hook ended a turn (`Stop` / `idle_prompt`), matching `idleSpellStart !== null`.
 * - `"busy"` / `"needs_input"` / `"exited"`: latest hook contradicts idle (open turn, waiting prompt, or exit,
 *   even after the live 5-minute freshness window has expired).
 * - `"none"`: no turn-lifecycle hook recorded in this generation yet (empty, or only `SessionStart` / unknown hooks).
 */
function historyBoundary(newestFirst: readonly (AgentActivity | null | undefined)[]): HistoryBoundary {
  const rows: HistoryBoundaryRow[] = [];
  for (const activity of newestFirst) {
    if (activity?.evidenceSource !== "runtime_hook") continue;
    const at = Date.parse(activity.eventAt ?? activity.sampledAt);
    if (!Number.isFinite(at)) continue;
    if (activity.state === "unknown") continue;
    if (endsTheSeat(activity)) {
      rows.push({ activity, kind: "exited" });
    } else if (activity.state === "idle") {
      rows.push({ activity, kind: "idle" });
    } else if (activity.state === "needs_input") {
      rows.push({ activity, kind: "needs_input" });
    } else {
      rows.push({ activity, kind: "busy" });
    }
  }
  const latest = pickLatestByOrdering(rows);
  return latest ? latest.kind : "none";
}

function provenanceWaitReason(provenance: Exclude<ActivityHistoryProvenance, "resolved">): string {
  switch (provenance) {
    case "unresolvable": return "occupant activity history provenance is unresolvable";
    case "unverifiable": return "occupant activity history provenance is unverifiable";
    case "generation_mismatch": return "occupant activity history provenance is generation_mismatch (no hooks from current occupant)";
    case "resolver_error": return "occupant activity history provenance could not be resolved (resolver_error)";
  }
}

function selfReportWaitReason(report: Exclude<RenewalSelfReport, "absent" | "idle">): string {
  switch (report) {
    case "busy": return "agy self-report says the seat is busy";
    case "error": return "agy self-report says the seat is in error";
    case "unreadable": return "agy self-report sidecar is unreadable";
  }
}

function evaluateRenewalObservation(observation: RenewalObservation | null): { readonly waitReason: string | null; readonly hasIdleSpell: boolean } {
  if (observation === null) return { waitReason: "the seat was not found running", hasIdleSpell: false };
  const { facts, backgroundEvidence, historyProvenance, selfReport } = observation;
  if (!facts.seat.running) return { waitReason: "the seat is not running", hasIdleSpell: false };
  if (facts.liveState === "working") return { waitReason: "the seat is working", hasIdleSpell: false };
  if (facts.liveState === "needs_input") return { waitReason: "the seat needs input (waiting on a person)", hasIdleSpell: false };
  if (facts.liveState !== "idle") return { waitReason: "the seat's live state is unknown", hasIdleSpell: false };
  if (backgroundEvidence === "failed") return { waitReason: "background jobs could not be read", hasIdleSpell: false };
  if (facts.backgroundJobs !== null && facts.backgroundJobs > 0) {
    return { waitReason: `${String(facts.backgroundJobs)} background job${facts.backgroundJobs === 1 ? "" : "s"} running`, hasIdleSpell: false };
  }
  // F1: fail closed whenever occupant-generation provenance of hook history is degraded.
  if (historyProvenance !== undefined && historyProvenance !== "resolved") {
    return { waitReason: provenanceWaitReason(historyProvenance), hasIdleSpell: false };
  }
  // F2: for agy seats, self-report (status.json) must agree it is idle whenever present.
  if (facts.seat.runtime === "agy" && selfReport !== undefined && selfReport !== "absent" && selfReport !== "idle") {
    return { waitReason: selfReportWaitReason(selfReport), hasIdleSpell: false };
  }
  const boundary = historyBoundary(facts.history);
  if (boundary === "idle") return { waitReason: null, hasIdleSpell: true };
  if (boundary === "busy") return { waitReason: "an open turn is on record (no idle spell on record yet)", hasIdleSpell: false };
  if (boundary === "needs_input") return { waitReason: "a prompt is still open on record (waiting on a person)", hasIdleSpell: false };
  if (boundary === "exited") return { waitReason: "the seat's latest recorded hook reported exit (no idle spell on record yet)", hasIdleSpell: false };
  // boundary === "none": relaxed no-idle-spell path is strictly for agy seats with resolved provenance.
  // Non-agy runtimes (claude-code, codex, pi, ...) keep the exact base refusal.
  if (facts.seat.runtime !== "agy" || historyProvenance !== "resolved") {
    return { waitReason: "no idle spell on record yet", hasIdleSpell: false };
  }
  return { waitReason: null, hasIdleSpell: false };
}

/**
 * Why a seat is not at an idle boundary for a handover, or null when it is (workspaces-exp7, workspaces-van9c).
 * A handover "when idle" means between turns: the seat runs, its live state is idle, no background job of its own runs,
 * history provenance is not degraded, and for non-agy runtimes an idle spell is on record. For agy seats with resolved
 * occupant-generation provenance and no turn hooks yet (`historyBoundary === "none"`), `status.json` self-report must
 * also agree idle where present and `PendingRenewalSweep` requires two consecutive confirmed idle sweeps before executing.
 * It deliberately does not ask the idle alert's questions (open queue work, an orchestrator, a threshold).
 */
export function renewalWaitReason(observation: RenewalObservation | null): string | null {
  return evaluateRenewalObservation(observation).waitReason;
}

/** The detail a waiting request carries: when the sweep last looked, and what it saw. Expiry keeps it. */
export function waitingDetail(checkedAt: string, reason: string): string {
  return `Waiting (last check ${checkedAt}): ${reason}`;
}

export class PendingRenewalSweep {
  private readonly ports: PendingRenewalPorts;
  private readonly consecutiveIdle: Set<string> = new Set();
  private running = false;
  constructor(ports: PendingRenewalPorts) {
    this.ports = ports;
  }

  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.ports.expireDue(this.ports.clock.now());
      for (const row of this.ports.pending()) {
        const first = await this.ports.observe(row);
        const firstEval = evaluateRenewalObservation(first);
        if (firstEval.waitReason !== null || first === null) {
          this.consecutiveIdle.delete(row.id);
          this.ports.defer(row.id, waitingDetail(this.ports.clock.now(), firstEval.waitReason ?? "the seat was not found running"));
          continue;
        }
        const noIdleSpell = !firstEval.hasIdleSpell;
        if ((first.backgroundEvidence === "unsupported" || noIdleSpell) && !this.consecutiveIdle.has(row.id)) {
          this.consecutiveIdle.add(row.id);
          const secondSweepReason = first.backgroundEvidence === "unsupported"
            ? (first.facts.seat.runtime === null
              ? "idle once; waiting for a second idle sweep (background jobs cannot be observed because the runtime is not recorded)"
              : `idle once; waiting for a second idle sweep (${first.facts.seat.runtime} background jobs cannot be observed)`)
            : "idle once; waiting for a second idle sweep (no idle spell on record yet)";
          this.ports.defer(row.id, waitingDetail(this.ports.clock.now(), secondSweepReason));
          continue;
        }
        const claimState = { claimed: false };
        try {
          const result = await this.ports.handover(row, async () => {
            try {
              const inside = await this.ports.observe(row);
              const insideEval = evaluateRenewalObservation(inside);
              const insideNoIdleSpell = inside === null || !insideEval.hasIdleSpell;
              if (insideEval.waitReason !== null || inside?.backgroundEvidence !== first.backgroundEvidence || (insideNoIdleSpell && !noIdleSpell)) {
                this.consecutiveIdle.delete(row.id);
                const finalReason = insideEval.waitReason
                  ?? (inside === null ? "the seat was not found running"
                    : insideNoIdleSpell && !noIdleSpell ? "no idle spell on record yet"
                    : "background evidence changed");
                this.ports.defer(row.id, waitingDetail(this.ports.clock.now(), `final check: ${finalReason}`));
                return false;
              }
              const held = await this.ports.hold(row);
              if (held) { this.ports.defer(row.id, held); return false; }
              const checkedAt = this.ports.clock.now();
              this.ports.expireDue(checkedAt);
              claimState.claimed = this.ports.claim(row.id, checkedAt);
              if (claimState.claimed) this.consecutiveIdle.delete(row.id);
              return claimState.claimed;
            } catch (error) {
              this.consecutiveIdle.delete(row.id);
              this.ports.defer(row.id, `Final check unavailable: ${error instanceof Error ? error.message : String(error)}`);
              return false;
            }
          });
          if (claimState.claimed) this.ports.finish(row.id, result.ok ? "completed" : "failed", result.ok ? null : result.message ?? "Handover failed.");
          else if (!result.ok && result.message) {
            if (result.deferred) this.ports.defer(row.id, result.message);
            else this.ports.failPending(row.id, result.message);
          }
        } catch (error) {
          if (claimState.claimed) this.ports.finish(row.id, "failed", error instanceof Error ? error.message : String(error));
          else this.ports.failPending(row.id, error instanceof Error ? error.message : String(error));
        }
      }
    } finally { this.running = false; }
  }
}
