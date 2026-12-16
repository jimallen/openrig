import { seatWriteAllowsEvent } from "./seat/ports.js";
// OPR.0.3.4.10 — seat attention reconciler: evidence-gated clear of stuck
// startup_status=attention_required. Managed writer + append-only audit.

import type { SeatStartupFacts } from "./seat-startup-facts.js";
import type { SessionRecords } from "./session-records.js";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { AgentActivityStore } from "./agent-activity-store.js";
import type { SeatIdentityVerdict } from "./seat/ports.js";
import { classifyPaneRuntimeMatch } from "./seat-identity-reconciler.js";
import { registeredPaneOf } from "./binding-pane.js";
import type { SeatIdentityReader } from "./seat/ports.js";
import { identityOfVerdict, seatId, type SeatId, type SeatIdentity } from "./seat/ports.js";
import type { SeatWriter } from "./seat/ports.js";
import type { LogicalId } from "./logical-id.js";
import { verifyClaudePaneProcess, verifyClaudePaneRuntime, verifyCodexPaneProcess, type NativeProcessRow, type NativeProcessLister, type ClaudeResumeRotation, findExactNativeResumeProcess, UNAVAILABLE_NATIVE_LISTER } from "./native-process-lineage.js";
import { isShellForeground } from "./shell-classifier.js";
import type { RigId } from "./rig-id.js";
import type { SeatTerminalSurface } from "./seat-terminal.js";
import type { NodeId } from "./node-id.js";
import { programOfNative } from "./runtime.js";
import { piLiveIdentityMatchesResume, type PiSeatIdentityReader } from "./provider/ports.js";
import { instantOf } from "./time-values.js";

type PaneIdentityTmux = Pick<SeatTerminalSurface, "listPanes" | "getPanePid" | "getPaneCommand">;
type ProcessRow = NativeProcessRow;

export type PaneIdentityReconcileResult =
  | { ok: true; pane: string; pid: number; command: string | null }
  | { ok: false; detail: string; /** The process table could not be read: identity is unknown, not mismatched (o9o.72). */ processTableUnavailable?: true };

export interface SeatRotationStore {
  storedRotation(nodeId: NodeId, expectedToken: string): ClaudeResumeRotation | null;
}

/** Rebind one managed seat to the sole pane currently in its named tmux
 * session and positively identify its declared agent runtime. */
export async function rebindAndVerifyPaneIdentity(input: {
  rotationStore: SeatRotationStore;
  sessionRecords: SessionRecords;
  personaLaunch?: { writer: import("./persona-release-drift.js").PersonaLaunchWriter; sessionId: string };
  /** Where the observed identity is recorded (workspaces-pocg.10.5.6): the seat context's writer, by SeatId. */
  seatWriter: SeatWriter;
  tmux: PaneIdentityTmux;
  /** The seat the verdict is recorded under. The node id below still keys the binding and resume-rotation reads, which go through SessionRegistry and stay node-keyed. */
  seat: SeatId;
  nodeId: NodeId;
  sessionName: string;
  runtime: string | null;
  expectedResumeToken?: string | null;
  requireExactResumeLineage?: boolean;
  /** Exact-resume Claude callers only: a recorded rotation into `expectedResumeToken`, accepted in
   *  the same per-process check (`findExactNativeResumeProcess`). */
  resumeRotation?: ClaudeResumeRotation | null;
  listProcesses?: NativeProcessLister | undefined;
  /** Roadmap #41: live Pi runner sidecar reader port for exact Pi resume identity proof. */
  piIdentityReader?: PiSeatIdentityReader;
  now?: () => Date;
}): Promise<PaneIdentityReconcileResult> {
  const observedAt = instantOf((input.now ?? (() => new Date()))());
  let panes: Awaited<ReturnType<PaneIdentityTmux["listPanes"]>>;
  try {
    panes = await input.tmux.listPanes(input.sessionName);
  } catch (error) {
    return { ok: false, detail: `tmux pane lookup failed: ${(error as Error).message}` };
  }
  if (panes.length !== 1) {
    const registeredPane = registeredPaneOf(input.sessionRecords.bindingOf(input.nodeId));
    input.seatWriter.recordIdentityVerdict(input.seat, identityOfVerdict({
      nodeId: input.nodeId,
      verdict: panes.length === 0 ? "pane_missing" : "mismatch",
      evidenceSource: "tmux_session",
      reason: panes.length === 0 ? "session_missing" : "pane_ambiguous",
      evidence: { registeredPane, observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: input.sessionName,
      observedAt,
    }));
    return {
      ok: false,
      detail: panes.length === 0
        ? `tmux session '${input.sessionName}' has no attachable pane`
        : `tmux session '${input.sessionName}' has ${String(panes.length)} panes; exact seat pane is ambiguous`,
    };
  }

  const pane = panes[0];
  if (pane === undefined) {
    throw new Error(`tmux session '${input.sessionName}' reported 1 pane but pane entry was missing`);
  }
  let pid: number | null;
  let command: string | null;
  try {
    pid = await input.tmux.getPanePid(pane.id);
    command = await input.tmux.getPaneCommand(pane.id);
  } catch (error) {
    return { ok: false, detail: `tmux pane identity lookup failed: ${(error as Error).message}` };
  }
  let runtimeMatch = classifyPaneRuntimeMatch(command, input.runtime);
  const normalizedCommand = command?.trim().toLowerCase() ?? "";
  let lineageMatch: ProcessRow | null = null;
  const expectedResumeToken = input.expectedResumeToken ?? null;
  const strictNativeLineage = input.requireExactResumeLineage === true
    && expectedResumeToken !== null
    && (input.runtime === "claude-code" || input.runtime === "codex");
  const claudeWrapper = pid !== null && input.runtime === "claude-code"
    && runtimeMatch === "mismatch" && isShellForeground(normalizedCommand);
  // A native install may report its version as the pane label. This selects
  // exact process verification; the label itself is never identity evidence.
  const claudeVersionLabel = pid !== null && input.runtime === "claude-code"
    && input.requireExactResumeLineage !== true
    && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(normalizedCommand);
  const claudeProcessProof = claudeWrapper || claudeVersionLabel;
  // workspaces-o9o.67: a process table that could not be read leaves the proof unknown, never "no such process".
  let processTableUnavailable = false;
  const listProcesses: NativeProcessLister = () => Promise.resolve().then(() => (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)())
    .catch((err: unknown) => { processTableUnavailable = true; throw err; });
  if (input.runtime === "codex") {
    // A shell/Node label describes the wrapper, not the native occupant.
    runtimeMatch = "match";
    const native = await verifyCodexPaneProcess({ target: pane.id, tmux: input.tmux,
      listProcesses, expectedToken: expectedResumeToken,
      requireResume: input.requireExactResumeLineage === true });
    const currentPanes = await input.tmux.listPanes(input.sessionName).catch(() => []);
    if (native?.panePid === pid && currentPanes.length === 1 && currentPanes[0]?.id === pane.id) lineageMatch = native.process;
  } else if (claudeProcessProof) {
    // A known token always requires exact proof. Only non-strict, tokenless
    // shell wrappers may use runtime occupancy; this never proves resume continuity.
    runtimeMatch = "match";
    const observation = { target: pane.id, tmux: input.tmux, listProcesses };
    const native = expectedResumeToken !== null
      ? await verifyClaudePaneProcess({ ...observation, expectedToken: expectedResumeToken,
        rotation: input.requireExactResumeLineage ? input.resumeRotation ?? null : input.rotationStore.storedRotation(input.nodeId, expectedResumeToken) })
      : claudeWrapper && !input.requireExactResumeLineage ? await verifyClaudePaneRuntime(observation) : null;
    const currentPanes = await input.tmux.listPanes(input.sessionName).catch(() => []);
    const currentPid = await input.tmux.getPanePid(pane.id).catch(() => null);
    if (native?.panePid === pid && currentPid === pid && currentPanes.length === 1 && currentPanes[0]?.id === pane.id) lineageMatch = native.process;
  } else if (pid !== null && runtimeMatch === "match" && strictNativeLineage) {
    try {
      lineageMatch = findExactNativeResumeProcess(
        // Full rows (process group, OS executable): the strict finder's launcher rules need them.
        await listProcesses(),
        pid,
        input.runtime,
        expectedResumeToken,
        input.resumeRotation,
      );
    } catch {
      // Missing process evidence is ambiguity, never positive identity.
    }
  }
  const piStrictProof = input.runtime === "pi" && input.requireExactResumeLineage === true;
  const piVerified = piStrictProof
    && runtimeMatch === "match"
    && piLiveIdentityMatchesResume(input.piIdentityReader?.(input.sessionName) ?? null, expectedResumeToken);
  const runtimeAmbiguous = input.runtime === "codex" || claudeProcessProof
    ? lineageMatch === null
    : piStrictProof
      ? !piVerified
      : runtimeMatch === "match" && (strictNativeLineage
        ? lineageMatch === null
        : input.runtime === "claude-code" && !normalizedCommand.includes(programOfNative("claude-code")));
  const unavailable = processTableUnavailable && pid !== null && runtimeMatch !== "mismatch" && runtimeAmbiguous;
  const verdict: SeatIdentityVerdict = unavailable ? {
    nodeId: input.nodeId, verdict: "process_table_unavailable", evidenceSource: "pane_process", reason: "process_table_unavailable",
    evidence: { registeredPane: pane.id, observedPid: pid, observedCommand: command, matchedLayer: null },
    sessionName: input.sessionName, observedAt,
  } : {
    nodeId: input.nodeId,
    verdict: pid === null
      ? "pane_missing"
      : runtimeMatch === "mismatch" || runtimeAmbiguous
        ? "mismatch"
        : "verified",
    evidenceSource: "pane_process",
    reason: pid === null
      ? "pane_pid_gone"
      : runtimeMatch === "mismatch"
        ? "process_identity_mismatch"
        : runtimeAmbiguous
          ? "process_identity_ambiguous"
        : null,
    evidence: {
      registeredPane: pane.id,
      observedPid: lineageMatch?.pid ?? pid,
      observedCommand: lineageMatch?.command ?? command,
      matchedLayer: pid === null || runtimeAmbiguous ? null : 1,
    },
    sessionName: input.sessionName,
    observedAt,
  };

  // Persist the replacement pane before the verdict so both records describe
  // the same current binding. A non-green verdict remains applicable and
  // therefore keeps the public topology in attention_required.
  // The pane id the host reports is the terminal address for an hc seat: it belongs in `terminal_address`, never in `tmux_pane`.
  const existingBinding = input.sessionRecords.bindingOf(input.nodeId);
  const isHc = existingBinding?.attachmentType === "hc";
  const bind = () => {
    input.seatWriter.bindTo(input.seat, {
      tmuxSession: input.sessionName,
      tmuxWindow: existingBinding?.tmuxWindow ?? null,
      tmuxPane: isHc ? null : pane.id,
      ...(isHc ? { terminalAddress: pane.id } : {}),
    });
  };
  if (input.personaLaunch) input.personaLaunch.writer.bindOccupant(input.nodeId, input.personaLaunch.sessionId, bind);
  else bind();
  input.seatWriter.recordIdentityVerdict(input.seat, identityOfVerdict(verdict));

  if (verdict.verdict === "pane_missing") {
    return { ok: false, detail: `tmux pane '${pane.id}' has no live process` };
  }
  if (verdict.verdict === "process_table_unavailable") {
    return { ok: false, processTableUnavailable: true, detail: `the process table could not be read, so the occupant of tmux pane '${pane.id}' is unknown (not a mismatch)` };
  }
  if (verdict.verdict === "mismatch") {
    if (runtimeAmbiguous) {
      return {
        ok: false,
        detail: typeof input.runtime === "string"
          ? `tmux pane '${pane.id}' foreground command '${command ?? "unknown"}' does not positively identify runtime '${input.runtime}'`
          : `tmux pane '${pane.id}' foreground command '${command ?? "unknown"}' does not positively identify the expected runtime; no runtime is declared`,
      };
    }
    return {
      ok: false,
      detail: `tmux pane '${pane.id}' foreground command '${command ?? "unknown"}' contradicts runtime '${input.runtime ?? "unknown"}'`,
    };
  }
  if (pid === null) {
    throw new Error(`verified pane identity for '${pane.id}' unexpectedly has no live pid`);
  }
  return { ok: true, pane: pane.id, pid, command };
}

export interface ClearAttentionResult {
  ok: boolean;
  code?: "not_in_attention" | "not_demonstrably_responsive" | "cleared";
  from?: string;
  to?: string;
  clearedBy?: "evidence" | "operator_attestation";
  evidence?: { kind: string; state?: string; reason?: string };
  reason?: string;
  detail?: string;
  previousError?: string | null;
  clearedClasses?: ("startup_status" | "restore_outcome" | "pane_identity")[];
  derivedEvidence?: {
    source: string;
    kind?: string;
    state?: string | undefined;
    reason?: string;
    runtimeCwdVerified?: boolean;
    attemptId?: number;
    tmux?: boolean;
    fgProcess?: string;
    resumeTokenUsed?: boolean;
    paneState?: "usable";
  } | undefined;
}

export type SendVerifyFn = (sessionName: string, text: string, opts?: { verify?: boolean }) => Promise<{ ok: boolean; outcome?: string; verified?: boolean }>;

export type CaptureFn = (sessionName: string, opts?: { lines?: number }) => Promise<{ ok: boolean; sessionName: string; content?: string; error?: string }>;

interface ClearAttentionDeps {
  startupFacts: SeatStartupFacts;
  sessionRegistry: SessionRegistry;
  sessionRecords: SessionRecords;
  eventBus: EventBus;
  agentActivityStore: AgentActivityStore;
  sendVerify?: SendVerifyFn;
  capture?: CaptureFn;
  rotationStore?: SeatRotationStore;
  seatReader: SeatIdentityReader;
  /** Records the identity the pane check observes (workspaces-pocg.10.5.6). Required: a composition root that forgets it fails to compile. */
  seatWriter: SeatWriter;
  tmux?: PaneIdentityTmux;
  listProcesses?: NativeProcessLister | undefined;
  reconcileRestoreOutcome?: (rigId: RigId, nodeId: NodeId) => Promise<
    | {
        ok: true;
        attemptId: number;
        from: "failed" | "attention_required";
        to: "operator_recovered";
        evidence: { tmux: boolean; fgProcess: string; resumeTokenUsed: boolean; paneState: "usable" };
      }
    | { ok: false; code: string; detail: string }
  >;
}

/** OF-136: for `prior_reconciliation_unreadable` the token guidance below is beside the point: the saved reconciliation event is what is damaged. */
const RESTORE_EVENT_RECOVERY_GUIDANCE = "The saved restore.outcome_reconciled event for this node is damaged. Repair that event row, or run a new restore; then rerun rig seat clear-attention <session>.";
const IDENTITY_RECOVERY_GUIDANCE = "--reason cannot bypass this attention class. If the recorded native token needs correction and you know the actual token, use rig seat set-resume-token <session> --token-stdin --reason <explanation>, then rerun rig seat clear-attention <session> to check the live evidence. Setting a token or stopping/relaunching the seat alone does not prove continuity.";

const POSITIVE_STATES = new Set(["running", "idle"]);
interface DerivedAttentionOutcome {
  status: "failed" | "attention_required";
  source: "restore.completed" | "restore.subset_completed";
}

export class SeatAttentionReconciler {
  private deps: ClearAttentionDeps;

  constructor(deps: ClearAttentionDeps) {
    this.deps = deps;
  }

  async clearAttention(
    sessionName: string,
    opts?: { reason?: string },
  ): Promise<ClearAttentionResult> {
    const { sessionRecords, eventBus, agentActivityStore } = this.deps;

    // Resolve session -> node + current startup_status.
    const session = this.findLatestSessionByName(sessionName);
    if (!session) {
      return { ok: false, code: "not_in_attention", detail: `Session '${sessionName}' not found` };
    }

    const startupClassActive = session.startupStatus === "attention_required" || session.startupStatus === "failed";
    const derivedOutcome = this.getDerivedAttentionOutcome(session);
    const identityClassActive = this.getActiveIdentityVerdict(session, sessionName);

    if (!startupClassActive && !derivedOutcome && !identityClassActive) {
      return { ok: false, code: "not_in_attention", detail: `Session startup_status is '${session.startupStatus}', restoreOutcome is not attention/failed, and pane identity is not mismatched/missing — not in attention` };
    }

    const previousError = session.latestError ?? null;

    // Full-restore outcomes belong to one immutable attempt. Generic activity,
    // send verification, and operator attestation cannot prove that lineage;
    // delegate to the restore owner that checks the exact native resume token
    // and appends the attempt-scoped reconciliation event. Subset restores do
    // not have a restore.started receipt and retain their established path.
    if (derivedOutcome?.source === "restore.completed") {
      const reconcile = this.deps.reconcileRestoreOutcome;
      if (!reconcile) {
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class restore_outcome (full restore): strict restore reconciler is unavailable. ${IDENTITY_RECOVERY_GUIDANCE}`,
        };
      }
      const restored = await reconcile(session.rigId, session.nodeId);
      if (!restored.ok) {
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class restore_outcome (full restore): ${restored.code}: ${restored.detail}. ${restored.code === "prior_reconciliation_unreadable" ? RESTORE_EVENT_RECOVERY_GUIDANCE : IDENTITY_RECOVERY_GUIDANCE}`,
        };
      }

      const evidence = { kind: "strict_restore_runtime_truth", state: "operator_recovered" };
      const clearedClasses: ("startup_status" | "restore_outcome" | "pane_identity")[] = ["restore_outcome"];
      if (identityClassActive) clearedClasses.push("pane_identity");
      if (startupClassActive) {
        if (!seatWriteAllowsEvent(this.deps.seatWriter.markStartup(seatId(session.rigId, session.logicalId), "ready", { completedAt: instantOf(new Date()) }), "change")) {
          return { ok: false, code: "not_demonstrably_responsive", detail: "The seat startup state was not changed; attention remains uncleared." };
        }
        eventBus.emit({
          type: "seat.attention_cleared",
          rigId: session.rigId,
          nodeId: session.nodeId,
          sessionName,
          from: session.startupStatus,
          to: "ready",
          clearedBy: "evidence",
          evidence,
          previousError,
        });
        clearedClasses.push("startup_status");
      }
      return {
        ok: true,
        code: "cleared",
        from: session.startupStatus,
        to: "ready",
        clearedBy: "evidence",
        evidence,
        previousError,
        clearedClasses,
        derivedEvidence: {
          source: "restore_runtime_truth",
          attemptId: restored.attemptId,
          ...restored.evidence,
        },
      };
    }

    // A pane-identity class can be cleared only by re-resolving the current
    // session to one concrete live pane. The same proof is strong enough to
    // clear any coexisting historical startup/restore attention class.
    if (identityClassActive) {
      if (!this.deps.rotationStore || !this.deps.tmux) {
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class pane_identity: tmux identity verifier is unavailable. ${IDENTITY_RECOVERY_GUIDANCE}`,
        };
      }
      const identity = await rebindAndVerifyPaneIdentity({
        rotationStore: this.deps.rotationStore,
        sessionRecords,
        seatWriter: this.deps.seatWriter,
        tmux: this.deps.tmux,
        seat: seatId(session.rigId, session.logicalId),
        nodeId: session.nodeId,
        sessionName,
        runtime: session.runtime,
        expectedResumeToken: session.resumeToken,
        listProcesses: this.deps.listProcesses,
      });
      if (!identity.ok) {
        return {
          ok: false,
          code: "not_demonstrably_responsive",
          detail: `Uncleared attention class pane_identity: ${identity.detail}. ${IDENTITY_RECOVERY_GUIDANCE}`,
        };
      }
      return this.performEvidenceClear(
        session,
        sessionName,
        startupClassActive,
        derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
        { kind: "pane_identity_reverified", state: identity.pane },
        previousError,
        true,
      );
    }

    // Operator attestation override (--reason).
    if (opts?.reason) {
      const clearedClasses: ("startup_status" | "restore_outcome" | "pane_identity")[] = [];
      if (startupClassActive) {
        if (!seatWriteAllowsEvent(this.deps.seatWriter.markStartup(seatId(session.rigId, session.logicalId), "ready", { completedAt: instantOf(new Date()) }), "change")) {
          return { ok: false, code: "not_demonstrably_responsive", detail: "The seat startup state was not changed; attention remains uncleared." };
        }
        eventBus.emit({
          type: "seat.attention_cleared",
          rigId: session.rigId,
          nodeId: session.nodeId,
          sessionName,
          from: session.startupStatus,
          to: "ready",
          clearedBy: "operator_attestation",
          reason: opts.reason,
          previousError,
        });
        clearedClasses.push("startup_status");
      }
      if (derivedOutcome?.source === "restore.subset_completed") {
        eventBus.emit({
          type: "restore.outcome_reconciled",
          rigId: session.rigId,
          nodeId: session.nodeId,
          attemptId: 0,
          from: derivedOutcome.status,
          to: "operator_recovered",
          evidence: { source: "operator_attestation", reason: opts.reason, runtimeCwdVerified: false },
        });
        clearedClasses.push("restore_outcome");
      }
      return {
        ok: true,
        code: "cleared",
        from: session.startupStatus,
        to: "ready",
        clearedBy: "operator_attestation",
        reason: opts.reason,
        previousError,
        clearedClasses,
        derivedEvidence: derivedOutcome?.source === "restore.subset_completed"
          ? { source: "operator_attestation", reason: opts.reason, runtimeCwdVerified: false }
          : undefined,
      };
    }

    // Evidence-gated clear.
    const activity = agentActivityStore.getLatestForNode({
      nodeId: session.nodeId,
      sessionName,
    });

    if (activity && activity.stale !== true && POSITIVE_STATES.has(activity.state)) {
      const evidence = { kind: "fresh_activity", state: activity.state, reason: activity.reason };
      return this.performEvidenceClear(
        session,
        sessionName,
        startupClassActive,
        derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
        evidence,
        previousError,
      );
    }

    // Second evidence path: active send-verify round-trip.
    if (this.deps.sendVerify) {
      try {
        const probeText = `# OpenRig attention-clear liveness probe ${String(Date.now())}`;
        const sendResult = await this.deps.sendVerify(sessionName, probeText, { verify: true });
        if (sendResult.ok && (sendResult.outcome === "delivered" || sendResult.verified === true)) {
          const evidence = { kind: "send_verify_roundtrip", state: sendResult.outcome ?? "delivered" };
          return this.performEvidenceClear(
            session,
            sessionName,
            startupClassActive,
            derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
            evidence,
            previousError,
          );
        }

        if (sendResult.ok && sendResult.outcome === "rendered-unconfirmed" && this.deps.capture) {
          try {
            const captureResult = await this.deps.capture(sessionName, { lines: 50 });
            if (captureResult.ok && captureResult.content && captureResult.content.includes(probeText)) {
              const evidence = { kind: "send_verify_capture_confirmed", state: "rendered-unconfirmed" };
              return this.performEvidenceClear(
                session,
                sessionName,
                startupClassActive,
                derivedOutcome?.source === "restore.subset_completed" ? derivedOutcome.status : null,
                evidence,
                previousError,
              );
            }
          } catch { /* Capture failed */ }
        }
      } catch { /* Send failed */ }
    }

    return {
      ok: false,
      code: "not_demonstrably_responsive",
      detail: `Uncleared attention class ${[
        ...(startupClassActive ? ["startup_status"] : []),
        ...(derivedOutcome ? ["restore_outcome (subset restore)"] : []),
      ].join(" and ")}: ${activity
        ? `Latest activity: state='${activity.state}', stale=${String(activity.stale ?? false)}, reason='${activity.reason}' -- not positive evidence; send-verify also not confirmed`
        : "No recent agent activity found; send-verify also not confirmed"}. --reason can acknowledge this attention; acknowledgment does not prove resumed continuity.`,
    };
  }

  private performEvidenceClear(
    session: { id: string; nodeId: NodeId; rigId: RigId; logicalId: LogicalId; startupStatus: string },
    sessionName: string,
    startupClassActive: boolean,
    subsetOutcome: "failed" | "attention_required" | null,
    evidence: { kind: string; state?: string; reason?: string },
    previousError: string | null,
    identityClassCleared = false,
  ): ClearAttentionResult {
    const { seatWriter, eventBus } = this.deps;
    const clearedClasses: ("startup_status" | "restore_outcome" | "pane_identity")[] = [];

    if (identityClassCleared) clearedClasses.push("pane_identity");

    if (startupClassActive) {
      if (!seatWriteAllowsEvent(seatWriter.markStartup(seatId(session.rigId, session.logicalId), "ready", { completedAt: instantOf(new Date()) }), "change")) {
          return { ok: false, code: "not_demonstrably_responsive", detail: "The seat startup state was not changed; attention remains uncleared." };
        }
      eventBus.emit({
        type: "seat.attention_cleared",
        rigId: session.rigId,
        nodeId: session.nodeId,
        sessionName,
        from: session.startupStatus,
        to: "ready",
        clearedBy: "evidence",
        evidence,
        previousError,
      });
      clearedClasses.push("startup_status");
    }

    if (subsetOutcome) {
      eventBus.emit({
        type: "restore.outcome_reconciled",
        rigId: session.rigId,
        nodeId: session.nodeId,
        attemptId: 0,
        from: subsetOutcome,
        to: "operator_recovered",
        evidence: { source: "clear_attention_evidence", kind: evidence.kind, state: evidence.state, runtimeCwdVerified: false },
      });
      clearedClasses.push("restore_outcome");
    }

    return {
      ok: true,
      code: "cleared",
      from: session.startupStatus,
      to: "ready",
      clearedBy: "evidence",
      evidence,
      previousError,
      clearedClasses,
      derivedEvidence: subsetOutcome
        ? { source: "clear_attention_evidence", kind: evidence.kind, state: evidence.state, runtimeCwdVerified: false }
        : undefined,
    };
  }

  private findLatestSessionByName(sessionName: string): {
    id: string;
    nodeId: NodeId;
    rigId: RigId;
    logicalId: LogicalId;
    startupStatus: string;
    sessionStatus: string;
    runtime: string | null;
    resumeToken: string | null;
    bindingPane: string | null;
    latestError: string | null;
  } | null {
    const row = this.deps.startupFacts.latestSessionNamed(sessionName);

    if (!row) return null;

    let latestError: string | null = null;
    if (row.latestErrorPayload) {
      try {
        const parsed = JSON.parse(row.latestErrorPayload) as { error?: unknown; message?: unknown };
        latestError = typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : row.latestErrorPayload;
      } catch {
        latestError = row.latestErrorPayload;
      }
    }

    return {
      id: row.id,
      nodeId: row.nodeId,
      rigId: row.rigId,
      logicalId: row.logicalId,
      startupStatus: row.startupStatus ?? "pending",
      sessionStatus: row.status ?? "unknown",
      runtime: row.runtime,
      resumeToken: row.resumeToken,
      bindingPane: row.tmuxPane,
      latestError,
    };
  }

  private getActiveIdentityVerdict(session: {
    nodeId: NodeId;
    sessionStatus: string;
    bindingPane: string | null;
  }, sessionName: string): SeatIdentity | null {
    if (!this.deps.rotationStore || session.sessionStatus !== "running") return null;
    const verdict = this.deps.seatReader.identityForNode(session.nodeId);
    if (!verdict) return null;
    if (verdict.sessionName !== sessionName) return null;
    if (verdict.evidence.registeredPane !== session.bindingPane) return null;
    return verdict.verdict === "mismatch" || verdict.verdict === "pane_missing" ? verdict : null;
  }

  private getDerivedAttentionOutcome(session: { nodeId: NodeId; rigId: RigId; sessionStatus: string }): DerivedAttentionOutcome | null {
    if (!this.deps.rotationStore) return null;

    const rows = this.deps.eventBus.eventLog.rigEventsNewestFirst(session.rigId, ["restore.completed", "restore.subset_completed", "restore.outcome_reconciled"]);

    let sawLegacyReconciliation = false;
    for (const row of rows) {
      try {
        if (row.type === "restore.outcome_reconciled") {
          const ev = JSON.parse(row.payload) as { nodeId: NodeId; attemptId?: number; to: "operator_recovered" };
          if (ev.nodeId !== session.nodeId) continue;
          // Before restore receipts, both whole and subset clears used the
          // unscoped attemptId 0. It remains terminal for a subset, but cannot
          // settle a whole restore whose exact attempt still needs proof.
          if (ev.attemptId === 0) {
            sawLegacyReconciliation = true;
            continue;
          }
          return null;
        }
        const ev = JSON.parse(row.payload) as { result: { nodes: { nodeId: NodeId; status: string }[] } };
        const n = ev.result.nodes.find((nd) => nd.nodeId === session.nodeId);
        if (!n) continue;
        if (sawLegacyReconciliation && row.type === "restore.subset_completed") return null;
        // Mirror deriveNodeLifecycleState: attention_required regardless of
        // sessionStatus; failed only when sessionStatus=running.
        const source = row.type as DerivedAttentionOutcome["source"];
        if (n.status === "attention_required") return { status: "attention_required", source };
        if (n.status === "failed" && session.sessionStatus === "running") return { status: "failed", source };
        return null;
      } catch { continue; }
    }
    return null;
  }
}
