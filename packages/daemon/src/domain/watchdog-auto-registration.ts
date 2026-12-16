import { parseSessionName, validateSessionName, type SessionName } from "./session-name.js";
import type { SettingsStore } from "./user-settings/ports.js";
import type {
  WatchdogJob,
  WatchdogJobsRepository,
} from "./watchdog-jobs-repository.js";
import { isInactiveSessionStatus } from "./session-status.js";
import type { NodeId } from "./node-id.js";
import type { WatchdogRegistrationFacts } from "./watchdog-registration-facts.js";

const POLICY = "idle-gate-qitem";
const REGISTRAR = "daemon@kernel";

export class WatchdogAutoRegistrationError extends Error {
  public readonly code: "target_mismatch" | "missing";
  public readonly details: Record<string, unknown>;
  constructor(
    code: "target_mismatch" | "missing",
    message: string,
    details: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.code = code;
    this.details = details;
    this.name = "WatchdogAutoRegistrationError";
  }
}

export interface WatchdogAutoRegistrationDeps {
  facts: WatchdogRegistrationFacts;
  jobsRepo: WatchdogJobsRepository;
  settingsStore: SettingsStore;
  warn?: (message: string) => void;
}

export function formatWatchdogRegistrationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const details = typeof error === "object" && error !== null && "details" in error
    ? (error as { details?: unknown }).details
    : undefined;
  return details === undefined ? message : `${message}; details=${JSON.stringify(details)}`;
}

/**
 * W2c's one structural seam: every canonical seat mint ensures its role-bound
 * idle-gate job, while startup only audits existing live-like seats. Core seat
 * creation remains fail-isolated from this additive supervision layer.
 */
export class WatchdogAutoRegistration {
  private readonly deps: WatchdogAutoRegistrationDeps;
  private readonly warn: (message: string) => void;

  constructor(deps: WatchdogAutoRegistrationDeps) {
    this.deps = deps;
    this.warn = deps.warn ?? ((message) => { console.warn(message); });
  }

  /** Named exclusions: flat legacy and noncanonical/external seats cannot own qitems. */
  isEligibleSessionName(sessionName: SessionName): boolean {
    return validateSessionName(sessionName) && parseSessionName(sessionName).kind === "canonical";
  }

  /**
   * A discovered handover may legitimately claim a noncanonical tmux name.
   * It is not eligible for a new role job, but the retired canonical target
   * must stop being deliverable. Terminal history lets a later canonical
   * occupant create a fresh active job; an operator-stopped row stays stopped.
   */
  reconcileHandover(nodeId: NodeId, sessionName: SessionName): WatchdogJob | null {
    const rigName = this.deps.facts.rigNameOfSeat(nodeId);
    if (rigName === null) {
      throw new WatchdogAutoRegistrationError(
        "target_mismatch",
        `watchdog handover topology missing for node_id="${nodeId}" session="${sessionName}"`,
        { nodeId, sessionName, actualRig: rigName },
      );
    }
    const job = this.deps.jobsRepo.findAutoRegistration(
      POLICY,
      sessionName,
      null,
      this.canonicalAliases(nodeId, rigName, sessionName),
    );
    if (!job || job.state === "stopped") return job;
    this.deps.jobsRepo.markTerminal(job.jobId, "handover_noncanonical_successor");
    return this.deps.jobsRepo.getByIdOrThrow(job.jobId);
  }

  /**
   * B6 founder ruling — auto-registration is NOT default-on. A NEW job is created only when the
   * fleet opted in (`auto_register: "all"`) or this seat is named in `opt_in_sessions`. A seat that
   * ALREADY HAS a job keeps being maintained regardless: existing registered jobs survive the
   * default flip, and their alias refresh must not silently stop.
   */
  private autoRegisterAllowed(sessionName: SessionName): boolean {
    // Trimmed at the enforcement seam: the validator accepts whitespace-padded enum values
    // (it validates the trimmed raw), so the gate must compare the same normalization — an
    // accepted " all " silently behaving as "off" is a config that lies.
    const mode = String(this.deps.settingsStore.resolveOne("policies.idle_gate_qitem.auto_register").value ?? "off").trim();
    if (mode === "all") return true;
    const optIn = String(this.deps.settingsStore.resolveOne("policies.idle_gate_qitem.opt_in_sessions").value ?? "");
    return optIn.split(",").map((s) => s.trim()).filter(Boolean).includes(sessionName);
  }

  ensure(nodeId: NodeId, sessionName: SessionName): WatchdogJob | null {
    const topology = this.resolveTopology(nodeId, sessionName);
    if (topology === null) return null;
    if (!this.autoRegisterAllowed(sessionName)) {
      const existing = this.deps.jobsRepo.findAutoRegistration(
        POLICY,
        sessionName,
        null,
        this.canonicalAliases(nodeId, topology, sessionName),
      );
      if (!existing) return null; // fresh seat, not opted in — no job, by ruling
    }
    const cadence = this.resolveCadence();
    return this.deps.jobsRepo.ensureAutoRegistration(
      {
        policy: POLICY,
        specYaml: this.generatedSpec(sessionName, cadence.scan, cadence.activeWake),
        targetSession: sessionName,
        intervalSeconds: cadence.scan,
        scanIntervalSeconds: cadence.scan,
        activeWakeIntervalSeconds: cadence.activeWake,
        registeredBySession: REGISTRAR,
        targetGenerationUuid: null,
      },
      this.canonicalAliases(nodeId, topology, sessionName),
    );
  }

  assertCoverage(nodeId: NodeId, sessionName: SessionName): WatchdogJob | null {
    const topology = this.resolveTopology(nodeId, sessionName);
    if (topology === null) return null;
    const job = this.deps.jobsRepo.findAutoRegistration(
      POLICY,
      sessionName,
      null,
      this.canonicalAliases(nodeId, topology, sessionName),
    );
    if (!job || job.targetSession !== sessionName) {
      // B6 — no job on a seat that is not opted in is the RULED default, not a
      // coverage failure; only an opted-in seat (or a stale-targeted job) pages.
      if (!job && !this.autoRegisterAllowed(sessionName)) return null;
      throw new WatchdogAutoRegistrationError(
        "missing",
        `watchdog auto-registration missing for node_id="${nodeId}" session="${sessionName}"`,
        {
          nodeId,
          sessionName,
          policy: POLICY,
          staleTargetSession: job?.targetSession ?? null,
          staleJobId: job?.jobId ?? null,
          staleState: job?.state ?? null,
        },
      );
    }
    return job;
  }

  /** Audit every latest live-like seat at startup; never create or delete rows. */
  assertLiveSeatCoverage(): void {
    const rows = this.deps.facts.coverageCandidates();
    const seen: Set<string> = new Set();
    for (const row of rows) {
      if (seen.has(row.nodeId)) continue;
      seen.add(row.nodeId);
      if (isInactiveSessionStatus(row.status)) continue;
      if (!this.isEligibleSessionName(row.sessionName)) continue;
      try {
        // B6 — assertCoverage is gate-aware: a non-opted seat with no job returns
        // null (the ruled default) instead of warning at every startup audit.
        this.assertCoverage(row.nodeId, row.sessionName);
      } catch (error) {
        this.warn(
          `[watchdog-auto-registration] startup coverage FAILED for node_id="${row.nodeId}" ` +
          `session="${row.sessionName}": ${formatWatchdogRegistrationError(error)}`,
        );
      }
    }
  }

  private resolveTopology(nodeId: NodeId, sessionName: SessionName): string | null {
    if (!validateSessionName(sessionName)) return null;
    const parsed = parseSessionName(sessionName);
    if (parsed.kind !== "canonical") return null;
    const rigName = this.deps.facts.rigNameOfSeat(nodeId);
    if (rigName === null || rigName !== parsed.rig) {
      throw new WatchdogAutoRegistrationError(
        "target_mismatch",
        `canonical seat topology mismatch for node_id="${nodeId}" session="${sessionName}"`,
        { nodeId, sessionName, parsedRig: parsed.rig, actualRig: rigName },
      );
    }
    return rigName;
  }

  private canonicalAliases(nodeId: NodeId, rigName: string, currentSession: string): string[] {
    const names = this.deps.facts.aliasCandidates(nodeId);
    return [...new Set([...names, currentSession])].filter((candidate) => {
      if (!validateSessionName(candidate)) return false;
      const parsed = parseSessionName(candidate);
      return parsed.kind === "canonical" && parsed.rig === rigName;
    });
  }

  private resolveCadence(): { scan: number; activeWake: number } {
    return {
      scan: this.deps.settingsStore.resolveOne("policies.idle_gate_qitem.scan_interval_seconds").value as number,
      activeWake: this.deps.settingsStore.resolveOne("policies.idle_gate_qitem.active_wake_interval_seconds").value as number,
    };
  }

  private generatedSpec(sessionName: SessionName, scan: number, activeWake: number): string {
    return `policy: ${POLICY}\n` +
      `generated_by: openrig-daemon\n` +
      `target:\n  session: ${sessionName}\n` +
      `interval_seconds: ${String(scan)}\n` +
      `scan_interval_seconds: ${String(scan)}\n` +
      `active_wake_interval_seconds: ${String(activeWake)}\n`;
  }
}
