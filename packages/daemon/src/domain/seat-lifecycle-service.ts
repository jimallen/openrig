import {
  CODE_MODE_SUPPORTED_RUNTIMES,
  claudeCodeModeHomeRequirement,
  codeModeDriverOf,
  resolveCodeModeLaunchPin,
  resolveEffectiveCodeMode,
  type CodeModeDriver,
} from "./provider/ports.js";
import type { StartupReadPorts } from "./seat-startup-records.js";
import type { SeatStartupRecords } from "./seat-startup-records.js";
import type { StartupRigNames } from "./rig-ref.js";
import { readDeclaredMcpServer, readTrustedSeatSpec, type TrustedSeatSpecFailureKind, declarationSha256, type StoredSeatMcpServer } from "./seat-mcp-servers.js";
import type { SpecHostSelectorResolver } from "./rigspec-host-overlay.js";
import { codexHomeOfEnvironment, UNAVAILABLE_HOME_RESOLVER, type ResolveHomeDirByPid } from "./codex-thread-id.js";
import { claudeConfigDirFindings, claudeConfigDirLaunchRefusal, claudeHomeNoModelFinding, daemonHomeForClaudeConfigDir, normalizeClaudeConfigDir } from "./provider/ports.js";
import { validatePiEnvPassthroughMemberField, validatePiRetainedMemberFields } from "./rigspec-schema.js";
import { decideApplySeatSpec, decideSetSeatEnvPassthrough } from "./seat/ports.js";
import { isValidMcpServerName, mcpRuntimeSupport, unsandboxedServerWarning } from "./provider/ports.js";
import type { NativeProcessLister, NativeProcessRow } from "./native-process-lineage.js";
import { blockingChecks, checkWarnings, describeHeld, handoverFileBeyondReach, judgeChildren, judgeLeases, readLeasesOnce, retiringOccupantHandover, seatLeaseName, RELAUNCH_CHECK_NAMES, type RelaunchCheckName, type RelaunchCheckPort, type RelaunchChecks, type SeatLeaseRegistry, relaunchCheckSettingsFrom, DEFAULT_RELAUNCH_CHECK_SETTINGS, type RelaunchCheckSettings } from "./relaunch-checks.js";
import type { RigRepository } from "./rig-repository.js";
import { rigAdviceHandle, seatRefRigs } from "./rig-ref.js";
import { startableSeatRefusal } from "./archived-rig.js";
import type { EventBus } from "./event-bus.js";
import { shellQuote } from "./shell-quote.js";
import type { SessionRecords } from "./session-records.js";
import { findSessionOwnerOtherThan } from "./session-ownership.js";
import type { LatestNodeSession } from "./session-registry.js";
import type { SeatInPlaceRestart, SeatLifecycleStore, SeatPaneIdentity, SeatStartupContextWriter } from "./seat-lifecycle-ports.js";
import type { SeatReader } from "./seat/ports.js";
import type { Clock } from "./time-values.js";
import { planOlderSessionEnds } from "./seat-older-session-decisions.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import type { PersistedEvent } from "./rig-event-types.js";
import { deriveCanonicalFromEntry, type SeatInventory } from "./node-inventory.js";
import { deriveSessionName, parseSessionName, type SessionName } from "./session-name.js";
import type { NodeLauncher } from "./node-launcher.js";
import type { StartupOrchestrator, StartupResult } from "./startup-orchestrator.js";
import { freshSeatLaunchCommand, setOff } from "./active-occupant.js";
import { projectRereadSkills, readStoredStartupContext, resolveFreshSeatStartup, skillsAfterLaunch, type FreshStartupContext, type SeatStartupSpecReader, type StartupFrom } from "./seat-startup-source.js";
import type { RuntimeAdapter } from "./runtime-adapter.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import { seatId } from "./seat/ports.js";
import type { SeatWriter } from "./seat/ports.js";
import { messageId } from "./seat-messaging/ports.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { observeSolePane, type PaneCutoverTiming } from "./terminal/ports.js";
import { validateNativePermissionSelection, unresolvedClaudePermissionModes } from "./native-permission-selection.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import {
  effortPrecedence, emittedEffortFromArgv, readNativeEffort, resolveSeatEffort, unknownLevelWarning,
  type TranscriptTailReader,
  type EffortResolution, type NativeEffortObservation,
} from "./seat-effort.js";
import {
  claudeCommandSessionToken, codexCommandResumeToken, observeClaudePaneRuntime, observeCodexPaneProcess, processArgv, psArgvTokenHasWhitespace,
} from "./native-process-lineage.js";
import nodePath from "node:path";
import type {
  CodexInPlaceRestart, InPlaceCodexLauncher, InPlaceRestartIo, InPlaceRestartRefusal,
  InPlaceRestartReport, InPlaceRestartTarget, InPlaceVerifyResult,
} from "./seat-restart-in-place.js";

/**
 * S5 (OPR.0.5.4.7) — the seat-lifecycle verb surface: set-model, single-seat stop,
 * dead-session clean. One coherent design (KI-5.3-9):
 *
 *   - ONE seat-resolution path shared by all three verbs (the SeatStatusService
 *     findMatches semantics: parseSessionName greedy first-@ rig; canonical-name or
 *     logical-id match; ambiguity returns the match list) — never a per-verb resolver.
 *   - Every mutation is transactional and persists its audit event in the SAME
 *     transaction (node.model_changed / session.stopped / session.cleaned).
 *   - Every refusal names what was actually checked; an indeterminate tmux probe is
 *     a refusal, never a guess (the S1 error bar applied at birth).
 */

const SEAT_LOOKUP_GUIDANCE = "List seats with: rig ps --nodes";
/** An adopted (origin=claimed) session is the person's own, and OpenRig never ends a session it did not start. */
const unclaimGuidance = () => "End the adopted session yourself; OpenRig does not stop a session it did not start";

function isInPlaceCodexLauncher(adapter: RuntimeAdapter | undefined): adapter is RuntimeAdapter & InPlaceCodexLauncher {
  return adapter !== undefined
    && "buildResumeCommand" in adapter && typeof adapter.buildResumeCommand === "function"
    && "verifyResumeInPane" in adapter && typeof adapter.verifyResumeInPane === "function"
    && "sendResumeCommand" in adapter && typeof adapter.sendResumeCommand === "function";
}


/** Read-only, names-only reads of a Claude config home for `set-claude-home`'s findings (wired by the route). */
export interface ClaudeHomeRead { exists: (p: string) => boolean; isDirectory: (p: string) => boolean; readFile: (p: string) => string }

type ApplySeatSpecDecision = ReturnType<typeof decideApplySeatSpec>;
type ApplySeatSpecFacts = Parameters<typeof decideApplySeatSpec>[0]["facts"];
type RetainedFieldDiff = ApplySeatSpecDecision["fields"][number];
type IdentityFieldDiff = ApplySeatSpecDecision["identity"][number];
type RetainedFieldName = RetainedFieldDiff["field"];
type RetainedPiFields = Extract<ApplySeatSpecFacts, { kind: "pi" }>["retained"];

export interface SeatLifecycleDeps {
  clock: Clock;
  /** The seat inventory (U12d-3a): the seats of a rig with their derived state. */
  inventory: SeatInventory;
  /** What `set-claude-home` reads to say what a home lacks. Absent: no findings are reported. */
  claudeHomeRead?: ClaudeHomeRead;
  cwdFs?: import("./cwd-resolution.js").CwdFs;
  /** Per-seat Codex MCP servers: the roots an operator-named spec (--spec) must lie under, and (tests only) the
   *  trust rule's file-system reads. Absent: no --spec file is accepted. */
  mcpTrust?: {
    specRoots?: () => string[]; io: import("./provider/ports.js").PathJudgeIo;
    /** The shared-docs rigs folder a recorded spec source may sit in (exactly <name>/rig.yaml): the host's, named by the composition root. */
    exactDepthRoot: () => string;
    /** workspaces-o9o.91: the running install's daemon folder, whose enclosing git tree does not make its specs untrusted. */
    runningInstall?: () => string | null;
  } | undefined;
  /** Both startup readers must use this instance's store; compose them with sqliteStartupReadPorts. */
  startupStore: StartupReadPorts;
  /** All persistence collaborators are supplied as one checked lifecycle store. */
  store: SeatLifecycleStore;
  tmuxAdapter: SeatTerminal;
  listProcesses?: NativeProcessLister;
  /** Reads a process's HOME (the node adapter's, wired from the composition root); none handed: no home is known. */
  resolveHomeDirByPid?: ResolveHomeDirByPid;
  nodeLauncher?: NodeLauncher;
  startupOrchestrator?: StartupOrchestrator | undefined;
  runtimeAdapters?: Record<string, RuntimeAdapter> | undefined;
  occupantInvalidator?: OccupantInvalidator | undefined;
  activityOracle?: { declareOccupantSwap(nodeId: NodeId, generation: OccupantGeneration): void; getSeatState?(nodeId: NodeId): ArbitratedSeatState | null } | undefined;
  /** workspaces-siv6.5: optional activity-hook reader forwarded into CodexInPlaceRestart. */
  activityStore?: import("./agent-activity-store.js").SeatActivityReadPort | undefined;
  /** Test seams for the in-place restart's OS reads and stop timing; production uses the defaults. */
  inPlaceRestartIo?: Partial<InPlaceRestartIo>;
  /** The host, for the home the in-place restart's default thread-id read falls back to. */
  host: Pick<import("./host-environment.js").HostEnvironment, "homeDir" | "accountHomeDir" | "environment">;
  inPlaceRestartTiming?: Partial<PaneCutoverTiming>;
  inPlaceRestartDaemonStartedAt: Date;
  /** OF-32: re-reads a fresh seat's startup policy from its rig's recorded spec source (PodRigInstantiator). */
  seatStartupSource?: SeatStartupSpecReader | undefined;
  /** Where a session's native transcript is (the context-usage store); without it native effort is NOT VERIFIED. */
  /** workspaces-o9o.8: the seat's leases and folder, read before a fresh launch stops a live occupant. The daemon always wires it (the
   *  seat route's service factory); a service built without it runs no relaunch checks and looks for no handover file. */
  relaunchChecks?: RelaunchCheckPort | undefined;
  /** workspaces-o9o.8: where `rig seat lease` registers a seat's leases. Absent: the verb is unavailable. */
  seatLeases?: SeatLeaseRegistry;
  transcripts?: { readSidecar(sessionName: SessionName): { ok: true; data: { transcript_path?: string | null; session_id?: string | null } } | { ok: false }; readSeatCodexTranscriptPath(threadId: string, sessionName: SessionName): string | null } | undefined;
  /** Reads the trailing bytes of a native transcript for effort verification. */
  readTranscriptTail?: TranscriptTailReader;
  /** workspaces-j6qm: resolves this host's overlay selector (`host.name` + `self_host_identity`). */
  specHostSelector?: SpecHostSelectorResolver | undefined;
}

class ApplySpecNotSaved extends Error {}

/** The kinds of refusal `readTrustedSeatSpec` gives, as apply-spec's codes. */
const APPLY_SPEC_REFUSAL_CODE: Record<TrustedSeatSpecFailureKind, SeatRefusal["code"]> = {
  unrecorded: "apply_spec_source_unrecorded", unavailable: "apply_spec_source_unavailable", file_unavailable: "apply_spec_file_unavailable",
  untrusted: "apply_spec_source_untrusted", file_untrusted: "apply_spec_file_untrusted", rig_mismatch: "apply_spec_rig_mismatch",
  host_ambiguous: "apply_spec_host_ambiguous", host_identity_unavailable: "apply_spec_host_identity_unavailable",
  invalid_skill_sources: "apply_spec_source_unavailable", file_invalid_skill_sources: "apply_spec_file_unavailable",
};

/** The raw (snake_case) member of a parsed spec, for the validator that checks the spec's own spelling. */
/** An ISO 8601 date-time with its zone (`Z` or `±HH:MM`), as a UTC instant; null for anything else. `Date.parse` alone also takes
 *  `11/15/2026` and reads a zoneless time in the daemon's own zone, so the shape and the calendar are checked first (workspaces-o9o.7). */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
export function handOverSinceInstant(text: string): string | null {
  const parts = ISO_INSTANT.exec(text);
  if (!parts) return null;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, offsetHour = 0, offsetMinute = 0] =
    (parts.slice(1) as (string | undefined)[]).map((part) => (part === undefined ? 0 : Number(part)));
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function trimmedOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function rawMemberOf(raw: Record<string, unknown>, podId: string, memberId: string): Record<string, unknown> | undefined {
  const pods = Array.isArray(raw["pods"]) ? (raw["pods"] as Record<string, unknown>[]) : [];
  const pod = pods.find((p) => p["id"] === podId);
  const members = pod && Array.isArray(pod["members"]) ? (pod["members"] as Record<string, unknown>[]) : [];
  return members.find((m) => m["id"] === memberId);
}

interface ResolvedSeat {
  entry: NodeInventoryEntry;
  nodeId: NodeId;
}

export interface SeatRefusal {
  ok: false;
  code:
    | "seat_ref_required"
    | "seat_not_found"
    /** workspaces-43k2.19: a seat to start whose rig is archived (archived-rig.ts). */
    | "rig_archived"
    | "seat_ambiguous"
    // rig seat set-mcp
    | "missing_actor" | "invalid_mcp_server" | "invalid_mcp_state" | "mcp_unsupported_runtime" | "mcp_unavailable"
    | "mcp_spec_source_unrecorded" | "mcp_spec_source_unavailable" | "mcp_spec_source_changed" | "mcp_server_undeclared" | "mcp_server_unusable"
    | "mcp_spec_file_unavailable" | "mcp_spec_rig_mismatch" | "invalid_mcp_spec_file" | "mcp_spec_file_untrusted" | "mcp_spec_source_untrusted" | "mcp_spec_host_ambiguous" | "mcp_spec_host_identity_unavailable"
    // rig seat apply-spec (OF-283)
    | "apply_spec_unsupported_runtime" | "apply_spec_runtime_mismatch" | "apply_spec_seat_undeclared" | "apply_spec_invalid_spec_file"
    | "apply_spec_source_unrecorded" | "apply_spec_source_unavailable" | "apply_spec_source_untrusted"
    | "apply_spec_file_unavailable" | "apply_spec_file_untrusted" | "apply_spec_rig_mismatch" | "apply_spec_host_ambiguous" | "apply_spec_host_identity_unavailable" | "apply_spec_fields_refused" | "apply_spec_not_saved"
    | "apply_spec_code_mode_needs_home" | "code_mode_needs_home"
    // rig seat set-code-mode (workspaces-q0ygw.5)
    | "invalid_code_mode_state" | "code_mode_unsupported_runtime" | "code_mode_unavailable"
    | "code_mode_conflicts_remote_control" | "code_mode_kernel_refused"
    | "missing_model"
    | "invalid_model"
    | "missing_reason"
    | "permission_selection_refused"
    | "no_session"
    | "claimed_session"
    | "session_not_live"
    | "session_live"
    | "terminal_probe_failed"
    | "nothing_to_clean"
    | "fresh_required"
    | "unmanaged_session_collision"
    | "startup_context_missing"
    | "startup_context_malformed"
    | "startup_context_runtime_mismatch"
    | "startup_source_unavailable"
    | "startup_source_changed"
    | "startup_source_untrusted"
    | "invalid_startup_from"
    | "invalid_hand_over_since"
    | "invalid_despite"
    | "relaunch_check_held"
    | "invalid_lease_holder" | "invalid_lease_pid" | "lease_not_found" | "leases_unavailable"
    | "runtime_adapter_missing"
    | "launch_unavailable"
    | "fresh_start_unsupported"
    | "launch_failed"
    | "seat_cwd_unusable"
    | "startup_failed"
    | "attention_required"
    | "runtime_identity_unverified"
    | "not_codex"
    | "typing_guard_enabled"
    | "missing_effort"
    | "invalid_effort"
    | "effort_unsupported_runtime"
    | "effort_unavailable"
    | "invalid_claude_config_dir" | "claude_home_unsupported_runtime" | "claude_home_unavailable" | "claude_config_dir_missing"
    | "invalid_env_passthrough" | "env_passthrough_conflict" | "env_passthrough_unsupported_runtime" | "env_passthrough_not_saved"
    | "env_passthrough_invalid_spec_file" | "env_passthrough_spec_unavailable" | "env_passthrough_seat_undeclared" | "env_passthrough_undeclared";
  message: string;
  guidance?: string;
  previewMessage?: string;
  matches?: { rig_name: string; logical_id: LogicalId; current_occupant: string | null }[];
}

/** OF-38: how a refused fresh re-read names the stored escape: the `--startup-from stored` flag (the caller can pass it) or the CLI command that does (it cannot). */
export type StoredEscape = "flag" | "command";
export type RestartInPlaceResult = InPlaceRestartReport | InPlaceRestartRefusal | SeatRefusal;
export type VerifyRestartInPlaceResult = InPlaceVerifyResult | SeatRefusal;

export interface SeatDescriptor {
  rigId: RigId;
  rigName: string;
  logicalId: LogicalId;
  nodeId: NodeId;
}

export type SetModelResult =
  | { ok: true; seat: SeatDescriptor; from: string | null; to: string; changed: boolean }
  | SeatRefusal;

/** OPR.0.7.0.7 — the four effort values for one seat, kept apart. */
export interface EffortReport {
  ok: true;
  seat: SeatDescriptor;
  runtime: string;
  /** The last rig seat set-effort for this seat (null: never set, or cleared and never set since). */
  requested: { value: string | null; at: string; reason: string; operator: string | null } | null;
  /** What the seat's next managed continuation sends. */
  saved: EffortResolution;
  /** The effort flag on the running process's own command line: what its launch sent. */
  emitted:
    | { state: "observed"; value: string | null; pid: number; startedAt: string | null; matchesSaved: boolean }
    | { state: "unknown"; detail: string };
  /** What the native session recorded for a turn since that process started. */
  observed: NativeEffortObservation & { matchesEmitted?: boolean };
  precedence: { decided: boolean; detail: string };
  summary: string;
}

export type SetClaudeHomeResult =
  | {
      ok: true;
      seat: SeatDescriptor;
      /** The seat's own Claude home before and after (null: the daemon's own selection, nothing exported). */
      from: string | null;
      to: string | null;
      changed: boolean;
      running: "yes" | "no" | "unknown";
      runningDetail?: string;
      /** What the home lacks for an unattended seat, names only (read-only; OpenRig never writes it). */
      findings: string[];
      effect: string;
    }
  | SeatRefusal;

export type SetCodeModeResult =
  | {
      ok: true;
      seat: SeatDescriptor;
      runtime: string;
      driver: CodeModeDriver;
      from: boolean;
      to: boolean;
      changed: boolean;
      running: "yes" | "no" | "unknown";
      runningDetail?: string;
      effect: string;
    }
  | SeatRefusal;

export type SetEffortResult =
  | {
      ok: true;
      seat: SeatDescriptor;
      runtime: string;
      /** What was asked for: a level, or null for --clear. */
      requested: string | null;
      from: EffortResolution;
      /** What is saved now, and what the next managed continuation resolves to from it. */
      saved: EffortResolution;
      changed: boolean;
      /** Whether the seat's session is live in tmux now; unknown when the probe couldn't tell. */
      running: "yes" | "no" | "unknown";
      runningDetail?: string;
      /** Emitted at launch and observed natively are separate facts this command can't know. */
      emitted: "not_yet";
      observed: "not_observed";
      /** Set when the level isn't one the runtime is known to accept; the choice is saved anyway. */
      warning?: string | undefined;
      effect: string;
    }
  | SeatRefusal;

/** OF-54: an older live session row of the seat that stop ended. `killed` is false when the row's tmux session was
 *  already absent, or belongs to another node (the tmux session is then left alone and only this row is ended).
 *  `staleCleanup` is true when nothing this stop did ended the session (it was already gone, or another node owns the
 *  name): the row was marked exited as cleanup and NO stop intent was recorded for it. A row that shares the latest
 *  session's name is ended by that session's kill, so it is `killed:false, staleCleanup:false`. */
export interface OlderSessionEnded { sessionId: string; sessionName: SessionName; killed: boolean; staleCleanup: boolean }

type OlderPlan = { row: LatestSessionRow; kill: boolean; covered: boolean }[];

export type StopSeatResult =
  | {
      ok: true; seat: SeatDescriptor; sessionName: SessionName; sessionId: string;
      /** False when the latest session was already absent from tmux and stop only ended older live rows. */
      latestSessionStopped: boolean;
      olderSessionsEnded: OlderSessionEnded[];
    }
  | SeatRefusal;

export type CleanSeatResult =
  | { ok: true; seat: SeatDescriptor; actions: { sessionsExited: string[]; bindingCleared: boolean } }
  | SeatRefusal;

export type LaunchFreshResult =
  | {
      ok: true;
      seat: SeatDescriptor;
      status: "ready";
      sessionName: SessionName;
      sessionId: string;
      generation: string;
      model: string | null;
      effort?: string | null | undefined;
      startupPolicyHash: string;
      startupSource: FreshStartupSource;
      supersededSessionIds: string[];
      warnings?: string[] | undefined;
      handOver?: LaunchHandOver;
      /** workspaces-o9o.8: what the checks found before the live occupant was stopped (absent when none was). */
      relaunchChecks?: RelaunchChecks;
      /** workspaces-o9o.8: the message telling the fresh occupant where its predecessor's handover is. */
      handoverPointer?: { path: string; sent: boolean; detail?: string };
    }
  | (SeatRefusal & {
      status?: "attention_required" | "failed";
      sessionName?: SessionName;
      sessionId?: string;
      generation?: string;
      warnings?: string[] | undefined;
      handOver?: LaunchHandOver;
      relaunchChecks?: RelaunchChecks;
    });

/** A refused fresh-launch preview: the refusal, marked plan-only and not launchable, with a message safe to show. */
export type FreshLaunchPlanRefusal = Omit<SeatRefusal, "previewMessage"> & { planOnly: true; complete: boolean; launchable: false; message: string };

/** A fresh-launch preview: what the launch would stop and deliver, what blocks it, and the seat's siblings it leaves alone. */
export interface FreshLaunchPlan {
  ok: true; planOnly: true; complete: boolean; launchable: boolean | null;
  seat: SeatDescriptor; sessionName: SessionName; currentOccupant: string; stopRequired: boolean | null; wouldStop: boolean | null;
  blockers: { code: string; message: string; guidance?: string | undefined }[];
  warnings: string[];
  siblings: { logicalId: LogicalId; sessionName: SessionName | null; effect: "unchanged" }[];
  relaunchChecks?: RelaunchChecks;
  startup: { source: FreshStartupSource; projectionCount: number; fileCount: number; actionCount: number };
}

/** Continuing a fresh occupant's startup: the startup's own result with a message, or a refusal. */
export type ContinueFreshStartupResult = { ok: false; code: string; message: string } | (StartupResult & { message: string });

/** workspaces-o9o.8: `rig seat lease`'s answer. */
export type SeatLeaseResult =
  | { ok: true; seat: string; holder: string; lease: { holder: string; pid: number; reason?: string; registeredAt: string } }
  | { ok: true; seat: string; holder: string; released: true }
  | SeatRefusal;

/** workspaces-o9o.7: what a fresh launch handed from the occupant it stopped to the fresh one, and from what time. `since` is the operator's
 *  --hand-over-since, or the moment this launch began: a message the old occupant took between an operator's own check and that moment is
 *  handed over only when the check's time is passed. */
export interface LaunchHandOver {
  since: string;
  /** workspaces-o9o.8/o9o.94: `hand_over_since` whenever the operator passed one; with none, `handover_file` when the seat's newest
   *  handover file was written before the launch began and within a day of it (workspaces-ulss), else `launch_began`. */
  sinceSource: "hand_over_since" | "launch_began" | "handover_file";
  /** workspaces-o9o.8: the seat's newest handover file, when there is one. */
  handoverFile?: string;
  /** workspaces-o9o.94: when that handover file was last written, so the CLI can name it when an explicit --hand-over-since won. */
  handoverFileWrittenAt?: string;
  /** Re-deliveries: new rows for messages the old occupant took from `since` on. */
  carried: { id: string; original: string; gateRecordedAt: string }[];
  /** Open messages already attempted on the old occupant, going again under a new nonce. */
  reissued: string[];
  /** Messages the old occupant took from `since` on that nothing can carry (the pump does not serve this seat). */
  notHandedOver: string[];
  /** Set when nothing was handed over because the message pump is off. */
  skipped?: string;
  /** workspaces-ulss: the seat's handover file was written more than a day before this launch (HANDOVER_FILE_REACH_MS), so it did not set
   *  `since`. `wouldCarry` is how many messages its window holds that this launch did not carry; `command` carries them. */
  staleHandoverFile?: { path: string; writtenAt: string; wouldCarry: number; command: string };
}

/** A seat's session row as the Session aggregate's port returns it (workspaces-pocg.9.25b1; `origin` is NOT NULL in the schema). */
type LatestSessionRow = LatestNodeSession;

/** OF-32: where a fresh launch took its startup policy from (defined with the source decision, seat-startup-source.ts). */
import type { FreshStartupSource } from "./seat-startup-source.js";
import { getSeatCwdFault, seatCwdFixAdvice, seatCwdUnusableMessage } from "./cwd-resolution.js";
import { registeredPaneOf } from "./binding-pane.js";
import { qualifyLogicalId, type LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { PaneListReads, PaneObservation, SeatDelivery, SessionControl, SessionLifecycle, SessionPresence } from "./seat-terminal.js";
import { isInactiveSessionStatus, INACTIVE_SESSION_STATUSES } from "./session-status.js";
import type { NodeId } from "./node-id.js";
import type { OccupantGeneration } from "./occupant-generation.js";

/** What this file needs of a seat's terminal: SeatDelivery, PaneObservation, SessionLifecycle, SessionControl (domain/seat-terminal.ts). */
type SeatTerminal = SeatDelivery & PaneObservation & PaneListReads & SessionLifecycle & SessionControl;
import type { NativeRuntime } from "./runtime.js";
export type { FreshStartupSource };

type ParsedStartupContext = FreshStartupContext;

/** workspaces-o9o.8/o9o.71: the refusal for a held relaunch check the operator did not override; null when none is held. Nothing has been
 *  stopped, cleaned or started when it is returned. */
function heldRelaunchRefusal(checks: RelaunchChecks, seat: string): (SeatRefusal & { relaunchChecks: RelaunchChecks }) | null {
  const blocking = blockingChecks(checks);
  if (blocking.length === 0) return null;
  return {
    ok: false, code: "relaunch_check_held", relaunchChecks: checks,
    message: `Fresh launch refused before anything was stopped: ${describeHeld(checks, seat)}`,
    guidance: `Let the work finish, or launch anyway with --despite ${blocking.join(" --despite ")} (the --reason is recorded).`,
  };
}

export class SeatLifecycleService {
  private readonly startupContext: SeatStartupContextWriter;
  private readonly startupRecords: SeatStartupRecords;
  private readonly rigNames: StartupRigNames;
  private readonly inventory: SeatInventory;
  private readonly rigRepo: RigRepository;
  private readonly seatWriter: SeatWriter;
  private readonly sessionRecords: SessionRecords;
  private readonly seats: SeatReader;
  private readonly paneIdentity: SeatPaneIdentity;
  private readonly inPlaceRestart: SeatInPlaceRestart;
  private readonly eventBus: EventBus;
  private readonly tmuxAdapter: SeatTerminal;
  private readonly listProcesses: NativeProcessLister | undefined;
  private readonly resolveHomeDirByPid: ResolveHomeDirByPid;
  private readonly nodeLauncher: NodeLauncher | null;
  private readonly startupOrchestrator: StartupOrchestrator | null;
  private readonly runtimeAdapters: Record<string, RuntimeAdapter>;
  private readonly occupantInvalidator: OccupantInvalidator | null;
  private readonly activityOracle: SeatLifecycleDeps["activityOracle"] | null;
  private readonly activityStore: SeatLifecycleDeps["activityStore"];
  private readonly inPlaceRestartIo: Partial<InPlaceRestartIo> | undefined;
  private readonly host: Pick<import("./host-environment.js").HostEnvironment, "homeDir" | "accountHomeDir" | "environment">;
  private readonly inPlaceRestartTiming: Partial<PaneCutoverTiming> | undefined;
  private readonly inPlaceRestartDaemonStartedAt: Date;
  private readonly clock: Clock;
  private readonly transcripts: SeatLifecycleDeps["transcripts"] | null;
  private readonly readTranscriptTail: TranscriptTailReader | null;
  private readonly seatStartupSource: SeatStartupSpecReader | null;
  private readonly relaunchCheckPort: RelaunchCheckPort | null;
  private readonly seatLeases: SeatLeaseRegistry | null;

  private readonly mcpTrust?: SeatLifecycleDeps["mcpTrust"] | undefined;
  private readonly specHostSelector: SpecHostSelectorResolver | null;
  private readonly claudeHomeRead: ClaudeHomeRead | undefined;
  private readonly cwdFs: import("./cwd-resolution.js").CwdFs | undefined;
  constructor(deps: SeatLifecycleDeps) {
    this.clock = deps.clock;
    this.startupRecords = deps.startupStore.startupRecords;
    this.rigNames = deps.startupStore.rigNames;
    // The composition adapter has already checked the store and its collaborators.
    const ports = deps.store.ports;
    this.seats = ports.seats;
    this.paneIdentity = ports.paneIdentity;
    this.inPlaceRestart = ports.inPlaceRestart;
    this.startupContext = ports.startupContext;
    this.inventory = deps.inventory;
    this.mcpTrust = deps.mcpTrust;
    this.specHostSelector = deps.specHostSelector ?? null;
    this.claudeHomeRead = deps.claudeHomeRead;
    this.cwdFs = deps.cwdFs;
    this.rigRepo = deps.store.rigRepo;
    this.seatWriter = deps.store.seatWriter;
    this.sessionRecords = deps.store.sessionRecords;
    this.eventBus = deps.store.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.listProcesses = deps.listProcesses;
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? UNAVAILABLE_HOME_RESOLVER;
    this.relaunchCheckPort = deps.relaunchChecks ?? null;
    this.seatLeases = deps.seatLeases ?? null;
    this.nodeLauncher = deps.nodeLauncher ?? null;
    this.startupOrchestrator = deps.startupOrchestrator ?? null;
    this.runtimeAdapters = deps.runtimeAdapters ?? {};
    this.occupantInvalidator = deps.occupantInvalidator ?? null;
    this.activityOracle = deps.activityOracle ?? null;
    this.activityStore = deps.activityStore;
    this.inPlaceRestartIo = deps.inPlaceRestartIo;
    this.host = deps.host;
    this.inPlaceRestartTiming = deps.inPlaceRestartTiming;
    this.inPlaceRestartDaemonStartedAt = deps.inPlaceRestartDaemonStartedAt;
    this.transcripts = deps.transcripts ?? null;
    this.readTranscriptTail = deps.readTranscriptTail ?? null;
    this.seatStartupSource = deps.seatStartupSource ?? null;
  }

  setModel(input: { seatRef: string; model: string; reason: string; operator?: string | null }): Promise<SetModelResult> {
    return new Promise((resolve) => {
      resolve(this.setModelSync(input));
    });
  }

  private setModelSync(input: { seatRef: string; model: string; reason: string; operator?: string | null }): SetModelResult {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!trimmedOrEmpty(input.model)) {
      return { ok: false, code: "missing_model", message: "A target model id is required (--model)." };
    }
    const model = input.model.trim();
    if (psArgvTokenHasWhitespace(model) || model.startsWith("-")) {
      return {
        ok: false,
        code: "invalid_model",
        message: `Model id ${JSON.stringify(model)} is not a valid single token: model ids must not contain whitespace or start with "-".`,
      };
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;

    const seat = this.describe(resolved);
    const from = resolved.entry.model ?? null;
    if (from === model) {
      // Honest no-op: the persisted value already IS the target; no event is minted.
      return { ok: true, seat, from, to: model, changed: false };
    }

    const written = this.seatWriter.changeModel(seatId(seat.rigId, seat.logicalId), model, {
      type: "node.model_changed",
      rigId: seat.rigId,
      nodeId: seat.nodeId,
      logicalId: seat.logicalId,
      from,
      to: model,
      reason: input.reason.trim(),
      operator: input.operator ?? null,
    });
    if (written.kind === "no-seat") return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    if (written.kind === "written") this.eventBus.notifySubscribers(written.event);

    return { ok: true, seat, from, to: model, changed: true };
  }

  /**
   * Save (or, with `dir: null`, clear) one Claude seat's own Claude config home for its next launch, resume, restore or
   * handover successor. The value is stored in its one canonical spelling (claude-config-dir.ts); clearing means
   * nothing is exported. Audited in the same transaction; never restarts the seat or touches its peers.
   */
  async setClaudeHome(input: { seatRef: string; dir: string | null; reason: string; operator?: string | null }): Promise<SetClaudeHomeResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    let to: string | null = null;
    if (input.dir !== null) {
      const normalized = normalizeClaudeConfigDir(input.dir, daemonHomeForClaudeConfigDir(this.host.environment()));
      if (!normalized.ok) return { ok: false, code: "invalid_claude_config_dir", message: `--dir ${JSON.stringify(input.dir)} ${normalized.reason}.` };
      to = normalized.value;
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    // The stub runtime stands in for a Claude seat in scenarios, as the spec field allows it there too.
    if (runtime !== "claude-code" && runtime !== "stub") {
      return { ok: false, code: "claude_home_unsupported_runtime", message: `Seat "${input.seatRef}" runs ${runtime}; a Claude config home applies to claude-code seats only.` };
    }
    const columnPresent = this.seats.claudeHomeSupported();
    if (!columnPresent) return { ok: false, code: "claude_home_unavailable", message: "This daemon's database has no per-seat Claude home (checked: nodes.claude_config_dir column); nothing was saved." };
    const from = this.rigRepo.getNodeClaudeConfigDir(seat.nodeId);
    // workspaces-o9o.123 round 2 (verify-sec2 F1): clearing the home of a code_mode seat would strand the invariant (Code Mode's answer
    // has nowhere to live), so it is refused. Turn Code Mode off first (apply-spec with code_mode: false).
    if (to === null && from !== null && this.rigRepo.getNodeClaudeRetainedFields(seat.nodeId).codeMode) {
      return { ok: false, code: "code_mode_needs_home", message: `Seat "${input.seatRef}" runs Code Mode (code_mode), so its Claude home cannot be cleared: ${claudeCodeModeHomeRequirement()}. Turn Code Mode off first with \`rig seat apply-spec\` and code_mode: false.` };
    }
    let changed = false;
    if (from !== to) {
      const written = this.seatWriter.changeClaudeHome(seatId(seat.rigId, seat.logicalId), to, {
        type: "node.claude_home_changed",
        rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId,
        from, to, reason: input.reason.trim(), operator: input.operator ?? null,
      });
      if (written.kind === "no-seat") return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
      if (written.kind === "written") { changed = true; this.eventBus.notifySubscribers(written.event); }
      if (!changed) return { ok: false, code: "claude_home_unavailable", message: `The Claude home for seat "${input.seatRef}" was not saved (no node row was updated); nothing changed.` };
    }
    const posture = this.seats.declaredLaunchPosture(seatId(seat.rigId, seat.logicalId));
    const findings = to && this.claudeHomeRead ? claudeConfigDirFindings(to, {
      fullBypass: (posture?.seat ?? posture?.rig) === "full_bypass",
      nonInterruptive: this.rigRepo.getRigNonInterruptive(seat.rigId),
    }, this.claudeHomeRead) : [];
    // workspaces-o9o.10: a seat with no model of its own takes whatever this home's settings say; say when they say none.
    const noModel = to && this.claudeHomeRead && !resolved.entry.model?.trim() ? claudeHomeNoModelFinding(to, input.seatRef, this.claudeHomeRead) : null;
    if (noModel) findings.push(noModel);
    const running = await this.runningState(seat.nodeId);
    const effect = (to === null
      ? "Cleared: the seat goes back to the daemon's own Claude home (nothing exported) at its next launch, resume, restore or handover successor."
      : `Saved: the seat's next launch, resume, restore or handover successor runs with CLAUDE_CONFIG_DIR=${to}.`)
      + " The running process is unchanged; nothing was restarted. Its conversation stays in the home it started in: a resume or restore in the new home cannot find it, so move a running seat with rig seat handover <seat> --source fresh (or rebuild).";
    return { ok: true, seat, from, to, changed, running: running.state, ...(running.detail ? { runningDetail: running.detail } : {}), findings, effect };
  }

  /**
   * workspaces-q0ygw.5 (C6): switch one seat's Code Mode declaration (`nodes.code_mode`) on or off for its next
   * FRESH launch. Never mutates `sessions.code_mode`, never restarts or disturbs a running seat, and preserves the
   * two-column conversation-continuity invariant across all four supported runtimes (claude-code, codex, pi, agy).
   */
  async setCodeMode(input: {
    seatRef: string;
    state: string;
    reason: string;
    operator?: string | null;
  }): Promise<SetCodeModeResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (input.state !== "on" && input.state !== "off") {
      return {
        ok: false,
        code: "invalid_code_mode_state",
        message: `Code Mode state must be "on" or "off" (got ${JSON.stringify(input.state)}).`,
      };
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    const driver = codeModeDriverOf(runtime);
    if (!driver) {
      return {
        ok: false,
        code: "code_mode_unsupported_runtime",
        message: `Seat "${input.seatRef}" runs ${runtime}; Code Mode is supported for ${CODE_MODE_SUPPORTED_RUNTIMES.join(", ")} only.`,
      };
    }
    if (!this.seats.codeModeSupported()) {
      return {
        ok: false,
        code: "code_mode_unavailable",
        message: "This daemon's database has no per-seat Code Mode column (checked: nodes.code_mode); nothing was saved.",
      };
    }
    const to = input.state === "on";
    const retained = this.rigRepo.getNodeClaudeRetainedFields(seat.nodeId);
    const declared = this.rigRepo.getNodeCodeModeDeclaration(seat.nodeId);
    const claudeConfigDir = this.rigRepo.getNodeClaudeConfigDir(seat.nodeId);
    const from = resolveEffectiveCodeMode({
      runtime,
      declared,
      remoteControl: retained.remoteControl,
      claudeConfigDir,
      rigName: seat.rigName,
    });

    // Preserve Claude-specific invariants strictly inside the native_claude driver branch.
    if (driver === "native_claude" && to) {
      if (seat.rigName === "kernel") {
        return {
          ok: false,
          code: "code_mode_kernel_refused",
          message: `Seat "${input.seatRef}" is a kernel Claude seat; Code Mode cannot be enabled on kernel Claude seats.`,
        };
      }
      if (retained.remoteControl) {
        return {
          ok: false,
          code: "code_mode_conflicts_remote_control",
          message: `Seat "${input.seatRef}" has remote_control enabled; Claude Code turns Code Mode off under Remote Control. Disable remote_control first.`,
        };
      }
      if (claudeConfigDir === null) {
        return {
          ok: false,
          code: "code_mode_needs_home",
          message: `Seat "${input.seatRef}" has no per-seat Claude home: ${claudeCodeModeHomeRequirement()}. Set one first with \`rig seat set-claude-home\`.`,
        };
      }
    }

    let changed = false;
    // review-261 F1: persist an explicit `nodes.code_mode = 0` on an `off` request whenever the stored declaration
    // is not already `false` (including `declared === null` when effective `from` was already false via missing
    // Claude home or `remote_control = 1`, so later adding a home or disabling RC honours the operator's opt-out).
    if (from !== to || (!to && declared !== false)) {
      const written = this.seatWriter.changeCodeMode(seatId(seat.rigId, seat.logicalId), to, {
        type: "node.code_mode_changed",
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        logicalId: seat.logicalId,
        runtime,
        driver,
        from,
        to,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
      });
      if (written.kind === "no-seat") {
        return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
      }
      if (written.kind === "written") {
        changed = true;
        this.eventBus.notifySubscribers(written.event);
      }
      if (!changed) {
        return { ok: false, code: "code_mode_unavailable", message: `Code Mode for seat "${input.seatRef}" was not saved (no node row was updated); nothing changed.` };
      }
    }

    const running = await this.runningState(seat.nodeId);
    const effect =
      (to
        ? `Saved (${driver}): the seat's next fresh launch will run with Code Mode enabled.`
        : `Saved (${driver}): the seat's next fresh launch will run with Code Mode disabled.`) +
      " Effective on next fresh launch only; no running seat or active conversation was modified.";
    return {
      ok: true,
      seat,
      runtime,
      driver,
      from,
      to,
      changed,
      running: running.state,
      ...(running.detail ? { runningDetail: running.detail } : {}),
      effect,
    };
  }

  /** OPR.0.7.0.7 — save one seat's effort for its next managed continuation. Like set-model it
   *  validates, writes, and persists an audited event in the same transaction; it never restarts
   *  the seat or touches its peers, model or account. `effort: null` clears the explicit choice. */
  async setEffort(input: { seatRef: string; effort: string | null; reason: string; operator?: string | null }): Promise<SetEffortResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const requested = input.effort === null ? null : input.effort.trim();
    if (requested !== null) {
      if (!requested) return { ok: false, code: "missing_effort", message: "An effort level is required (--effort <level>), or pass --clear." };
      // Levels are the runtime's own (they differ by model and client), so only the shape is checked here.
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(requested)) {
        return { ok: false, code: "invalid_effort", message: `"${requested}" isn't an effort level: use the runtime's level name, such as low, medium or high.` };
      }
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    if (runtime !== "claude-code" && runtime !== "codex") {
      return { ok: false, code: "effort_unsupported_runtime", message: `Seat "${input.seatRef}" runs ${runtime}; reasoning effort applies to claude-code and codex seats only.` };
    }

    const from = this.readEffort(seat);
    if (!from) {
      return { ok: false, code: "effort_unavailable", message: "This daemon's database has no per-seat effort choice (checked: nodes.effort_choice column); nothing was saved." };
    }
    let changed = false;
    if (from.choice !== requested) {
      const written = this.seatWriter.changeEffort(seatId(seat.rigId, seat.logicalId), requested, {
        type: "node.effort_changed",
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        logicalId: seat.logicalId,
        from: from.choice,
        to: requested,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
      });
      if (written.kind === "no-seat") return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
      if (written.kind === "written") { changed = true; this.eventBus.notifySubscribers(written.event); }
      if (!changed) {
        return { ok: false, code: "effort_unavailable", message: `The effort choice for seat "${input.seatRef}" was not saved (no node row was updated); nothing changed.` };
      }
    }
    const saved = this.readEffort(seat) ?? from;
    const running = await this.runningState(seat.nodeId);
    const effect = requested === null
      ? `Cleared: the seat has no saved effort choice now, so it goes back to ${saved.source === "authored" ? `the spec's authored effort ${saved.authored}` : "no effort flag (the runtime's own default)"} at its next managed launch, resume, restore or spec refresh. An in-place restart keeps the running effort and refuses if it would change it. The running process is unchanged; nothing was restarted.`
      : `Saved for the seat's next managed continuation. The running process is unchanged; nothing was restarted.`;
    return {
      ok: true, seat, runtime, requested, from, saved, changed,
      running: running.state, ...(running.detail ? { runningDetail: running.detail } : {}),
      emitted: "not_yet", observed: "not_observed", effect,
      ...(unknownLevelWarning(runtime, requested) ? { warning: unknownLevelWarning(runtime, requested) } : {}),
    };
  }

  /**
   * Switch one declared Codex MCP server on or off for ONE seat instance, for its next managed launch,
   * resume, restore or restart. `on` reads the declaration from the rig's recorded spec source as that file
   * is now and stores a checked snapshot on the node; `off` removes it. Audited like set-permissions (an
   * actor is required); never restarts the seat or touches its peers. A server is off for every seat until
   * this runs for that seat.
   */
  setMcpServer(input: { seatRef: string; server: string; state: "on" | "off"; reason: string; actor: string; specFile?: string }): Promise<
    | { ok: true; seat: SeatDescriptor; server: string; from: "on" | "off"; to: "on" | "off"; changed: boolean; declaredIn: string | null; switchedOn: string[]; effect: string; warning?: string }
    | SeatRefusal
  > {
    return new Promise((resolve) => {
      resolve(this.setMcpServerSync(input));
    });
  }

  private setMcpServerSync(input: { seatRef: string; server: string; state: "on" | "off"; reason: string; actor: string; specFile?: string }):
    | { ok: true; seat: SeatDescriptor; server: string; from: "on" | "off"; to: "on" | "off"; changed: boolean; declaredIn: string | null; switchedOn: string[]; effect: string; warning?: string }
    | SeatRefusal {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!trimmedOrEmpty(input.actor)) return { ok: false, code: "missing_actor", message: "Sender identity is required for the MCP server audit; pass --operator <address> outside a managed seat." };
    const rawServer: unknown = input.server;
    if (!isValidMcpServerName(typeof rawServer === "string" ? rawServer : "")) return { ok: false, code: "invalid_mcp_server", message: `"${input.server}" isn't an MCP server name: use the name declared under the member's mcp_servers.` };
    const rawState: unknown = input.state;
    if (rawState !== "on" && rawState !== "off") return { ok: false, code: "invalid_mcp_state", message: "State must be on or off." };
    if (input.specFile !== undefined && (input.state !== "on" || !nodePath.isAbsolute(input.specFile))) {
      return { ok: false, code: "invalid_mcp_spec_file", message: "--spec takes an absolute path and applies only to on." };
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.seats.launchDeclaration(seatId(seat.rigId, seat.logicalId));
    if (!node) return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" has no node row.` };
    const mcpSupport = mcpRuntimeSupport(node.runtime);
    if (!mcpSupport.supported) return { ok: false, code: "mcp_unsupported_runtime", message: `Seat "${input.seatRef}" runs ${node.runtime ?? "unknown"}; MCP servers from the rig spec apply to ${mcpSupport.supportedRuntimes} seats only.` };
    const before = this.seats.mcpServersOn(seatId(seat.rigId, seat.logicalId));
    if (before === null) return { ok: false, code: "mcp_unavailable", message: "This seat's stored MCP selection cannot be read; nothing was changed." };
    const from: "on" | "off" = before.includes(input.server) ? "on" : "off";

    let entry: StoredSeatMcpServer | null = null;
    if (input.state === "on") {
      const mcpTrust = this.mcpTrust;
      if (!mcpTrust) return { ok: false, code: "mcp_unavailable", message: "This daemon has no path trust configured, so no MCP server can be switched on; nothing was changed." };
      const read = readDeclaredMcpServer({
        specSource: this.rigRepo.getRigSpecSource(seat.rigId), server: input.server, rigName: seat.rigName,
        ...(input.specFile !== undefined ? { operatorSpecFile: input.specFile } : {}),
        trustedSpecRoots: mcpTrust.specRoots?.() ?? [],
        io: mcpTrust.io,
        recordedExactDepthRoot: mcpTrust.exactDepthRoot,
        ...(mcpTrust.runningInstall ? { runningInstall: mcpTrust.runningInstall } : {}),
        ...(this.specHostSelector ? { hostSelector: this.specHostSelector() } : {}),
        node: { logicalId: seat.logicalId, runtime: node.runtime, agentRef: node.agentRef, profile: node.profile, cwd: node.cwd },
        clock: this.clock,
      });
      if (!read.ok) return { ok: false, code: read.code, message: read.message };
      entry = read.entry;
    }
    // Jim's rule (2026-10-20): a seat that is not full_bypass may switch a server on, with a warning, because
    // Codex does not sandbox MCP servers. Posture is resolved as an in-place restart resolves it.
    let warning: string | null = null;
    if (input.state === "on" && node.runtime === "codex") {
      let posture: string;
      try {
        posture = this.seats.permissionLaunchOverride(seatId(seat.rigId, seat.logicalId), "codex").launchPosture
          ?? this.rigRepo.getNodePolicyProvenance(seat.nodeId)?.launchPosture
          ?? this.rigRepo.getRigPolicyProvenance(seat.rigId)?.launchPosture
          ?? "floor";
      } catch {
        posture = "unresolved";
      }
      if (posture !== "full_bypass") warning = unsandboxedServerWarning(input.server, `this seat's launch posture is ${posture}, not full_bypass`);
    }
    // `on` always rewrites the snapshot (it re-reads the spec as it is now); `off` on an off server is a no-op.
    const changed = input.state === "on" || from === "on";
    if (changed) {
      const outcome = this.seatWriter.changeMcpServer(seatId(seat.rigId, seat.logicalId), input.server, entry, {
        type: "node.mcp_server_changed", rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId,
        server: input.server, from, to: input.state, reason: input.reason.trim(), actor: input.actor.trim(),
        declaredIn: entry?.declaredIn ?? null, declarationSha256: entry ? declarationSha256(entry.declaration) : null,
        commandSha256: entry?.commandSha256 ?? null, warning,
        specSource: entry?.specSource ?? null, specSha256: entry?.specSha256 ?? null,
      });
      if (outcome.kind === "no-seat") return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
      if (outcome.kind === "written") this.eventBus.notifySubscribers(outcome.event);
      if (outcome.kind !== "written") return { ok: false, code: "mcp_unavailable", message: `The MCP selection for seat "${input.seatRef}" was not saved (this daemon's database has no nodes.seat_mcp_servers column, or no row matched); nothing changed.` };
    }
    return {
      ok: true, seat, server: input.server, from, to: input.state, changed, declaredIn: entry?.declaredIn ?? null,
      switchedOn: this.seats.mcpServersOn(seatId(seat.rigId, seat.logicalId)) ?? [],
      effect: `Saved for this seat's next managed launch, resume, restore or restart; the running process is unchanged and nothing was restarted. An in-place restart reports the change as drift (config mcp_servers.${input.server}).`,
      ...(warning ? { warning } : {}),
    };
  }

  /**
   * OF-283: `rig seat apply-spec`. A seat's retained spec fields live on its node: a Pi seat's env_passthrough, model_overrides
   * and pi.link_operator_models (written when the node is created), a Claude Code seat's remote_control, ask_in_modal and code_mode
   * (nodes.remote_control, nodes.ask_in_modal; written at creation and when `rig up` relaunches the member from the spec).
   * `rig seat launch`, restore and handover read them from the node and never re-read the spec. This is the explicit step that
   * does: it reads the seat's member from the rig's recorded spec source (or `specFile`), judged by the same trust rule as
   * set-mcp, validates the fields as the spec load does (the Pi fields with their canonical validators; the Claude fields by the
   * whole-spec validation), and reports `retained -> spec` per field. Without `yes` that is all it does. With `yes` it writes the
   * runtime's fields (three for Pi, two for Claude Code) in ONE transaction with one audit event (names only, never a value). No
   * terminal, session or process is touched and nothing is relaunched: the new values take effect at the seat's next launch. A
   * field the spec does not carry clears the retained value. Codex and agy seats adopt identity only. Other runtimes, and a kernel seat's Claude Code fields, are refused.
   *
   * It also realigns the seat's identity (agent_ref, profile) to the member's, in the same transaction and audit event: a seat
   * re-added with `rig add` or added by rig-here as a surge seat records an absolute `path:` agent_ref, which a fresh launch
   * from the spec refuses. A surge seat (`<member><N>`) is read as declared by its base member: only agent_ref and profile are
   * taken from it; the surge seat's own per-seat fields (and its id, session, folder) are its own and are not rewritten.
   */
  applySpec(input: { seatRef: string; yes: boolean; actor: string | null; reason?: string; specFile?: string }): Promise<
    | { ok: true; seat: SeatDescriptor; dryRun: boolean; written: boolean; changed: boolean; declaredIn: string; specSource: "recorded" | "operator"; specSha256: string; hostOverlay: string | null;
        fields: RetainedFieldDiff[]; identity: IdentityFieldDiff[]; surgeOf?: string; envAdded: string[]; envRemoved: string[]; effect: string }
    | SeatRefusal
  > {
    return new Promise((resolve) => {
      resolve(this.applySpecSync(input));
    });
  }

  private applySpecSync(input: { seatRef: string; yes: boolean; actor: string | null; reason?: string; specFile?: string }):
    | { ok: true; seat: SeatDescriptor; dryRun: boolean; written: boolean; changed: boolean; declaredIn: string; specSource: "recorded" | "operator"; specSha256: string; hostOverlay: string | null;
        fields: RetainedFieldDiff[]; identity: IdentityFieldDiff[]; surgeOf?: string; envAdded: string[]; envRemoved: string[]; effect: string }
    | SeatRefusal {
    if (input.specFile !== undefined && !nodePath.isAbsolute(input.specFile)) {
      return { ok: false, code: "apply_spec_invalid_spec_file", message: "--spec takes an absolute path." };
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.seats.launchDeclaration(seatId(seat.rigId, seat.logicalId));
    if (!node) return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" has no node row.` };
    const eligibility = decideApplySeatSpec({ phase: "eligibility", runtime: node.runtime });
    if (!eligibility.ok) {
      return { ok: false, code: "apply_spec_unsupported_runtime", message: `Seat "${input.seatRef}" runs ${node.runtime ?? "unknown"}; env_passthrough, model_overrides and pi.link_operator_models apply to pi seats, remote_control, ask_in_modal, code_mode and chrome to claude-code seats; identity fields are supported for pi, claude-code, codex and agy seats.` };
    }
    const { claude, identityOnly } = eligibility;
    // The kernel's seats are launched by the kernel boot, and its spec may not declare ask_in_modal: this step does not change a
    // kernel seat's Claude Code fields (3b88b97fa). Its agent_ref and profile are realigned like any seat's (workspaces-o9o.12), as
    // its Pi siblings' already were, so a kernel spec whose refs change (o9o.20: path: to shipped:) can be adopted.
    const kernelClaude = claude && seat.rigName === "kernel";
    const kernelNote = kernelClaude ? " A kernel seat's remote_control, ask_in_modal, code_mode and chrome are not applied by this step." : "";

    const mcpTrust = this.mcpTrust;
    if (!mcpTrust) return { ok: false, code: "apply_spec_source_untrusted", message: "This daemon has no path trust configured, so no spec source can be trusted; nothing was changed." };
    const read = readTrustedSeatSpec({
      specSource: this.rigRepo.getRigSpecSource(seat.rigId), rigName: seat.rigName, node: { logicalId: seat.logicalId, cwd: node.cwd }, purpose: "applying seat fields",
      surgeMembers: true,
      ...(input.specFile !== undefined ? { operatorSpecFile: input.specFile } : {}),
      trustedSpecRoots: mcpTrust.specRoots?.() ?? [],
      io: mcpTrust.io,
      recordedExactDepthRoot: mcpTrust.exactDepthRoot,
      ...(mcpTrust.runningInstall ? { runningInstall: mcpTrust.runningInstall } : {}),
      ...(this.specHostSelector ? { hostSelector: this.specHostSelector() } : {}),
    });
    if (!read.ok) return { ok: false, code: APPLY_SPEC_REFUSAL_CODE[read.kind], message: read.message };
    const { member, pod, specPath, specSha256 } = read;
    if (!member || !pod) return { ok: false, code: "apply_spec_seat_undeclared", message: `The spec ${specPath} does not declare seat ${seat.logicalId}, so it says nothing about its retained fields.` };
    const surgeOf = read.surge ? qualifyLogicalId(pod.id, member.id) : undefined;
    if (member.runtime !== node.runtime) {
      const piHint = node.runtime === "pi"
        ? ` To set env_passthrough on a runtime-switched Pi seat, run \`rig seat set-env-passthrough ${input.seatRef} --env <NAME> --reason <why>\` or declare a hosts.<host> overlay.`
        : "";
      const reportedRuntime = node.runtime;
      const runtimeDetail = typeof reportedRuntime === "string" ? `this seat's node runs ${reportedRuntime}` : "this seat's node runtime is unavailable";
      return { ok: false, code: "apply_spec_runtime_mismatch", message: `The spec ${specPath} declares ${surgeOf ? `${surgeOf} (the member surge seat ${seat.logicalId} copies)` : seat.logicalId} with runtime ${member.runtime}; ${runtimeDetail}. Nothing was changed.${piHint}` };
    }

    // Gather only the facts needed by this runtime; the seat context decides the resulting changes.
    let facts: ApplySeatSpecFacts;
    if (surgeOf && node.runtime === "pi") {
      const rawMember = rawMemberOf(read.raw, pod.id, member.id);
      const problems = validatePiEnvPassthroughMemberField(rawMember ?? {}, qualifyLogicalId(pod.id, member.id));
      if (problems.length > 0) return { ok: false, code: "apply_spec_fields_refused", message: `The spec ${specPath} states these fields in a way the spec load refuses, so nothing was changed: ${problems.join("; ")}` };
      facts = { kind: "pi-env-only", retained: this.rigRepo.getNodeEnvPassthrough(seat.nodeId) };
    } else if (surgeOf || kernelClaude || identityOnly) {
      facts = { kind: "identity-only" };
    } else if (claude) {
      // Apply-spec never creates the seat's Claude home; refuse Code Mode before reading retained fields when it is absent.
      if (member.codeMode === true && this.rigRepo.getNodeClaudeConfigDir(seat.nodeId) === null) {
        return { ok: false, code: "apply_spec_code_mode_needs_home", message: `The spec ${specPath} enables code_mode on seat ${seat.logicalId}, which has no per-seat Claude home. apply-spec does not set claude_config_dir, so nothing was changed: ${claudeCodeModeHomeRequirement()}.` };
      }
      facts = {
        kind: "claude-code",
        retained: {
          ...this.rigRepo.getNodeClaudeRetainedFields(seat.nodeId),
          codeModeDeclaration: this.rigRepo.getNodeCodeModeDeclaration(seat.nodeId),
        },
      };
    } else {
      const rawMember = rawMemberOf(read.raw, pod.id, member.id);
      const problems = validatePiRetainedMemberFields(rawMember ?? {}, qualifyLogicalId(pod.id, member.id));
      if (problems.length > 0) return { ok: false, code: "apply_spec_fields_refused", message: `The spec ${specPath} states these fields in a way the spec load refuses, so nothing was changed: ${problems.join("; ")}` };
      const unreadable: Set<RetainedFieldName> = new Set();
      const retained: RetainedPiFields = {
        envPassthrough: this.rigRepo.getNodeEnvPassthrough(seat.nodeId),
        modelOverrides: (() => { try { return this.rigRepo.getNodeModelOverrides(seat.nodeId); } catch { unreadable.add("model_overrides"); return undefined; } })(),
        piLinkOperatorModels: (() => { try { return this.rigRepo.getNodeLinkOperatorModels(seat.nodeId); } catch { unreadable.add("pi.link_operator_models"); return false; } })(),
        piSkills: (() => { try { return this.rigRepo.getNodePiSkills(seat.nodeId); } catch { unreadable.add("pi.skills"); return undefined; } })(),
      };
      facts = { kind: "pi", retained, unreadable };
    }
    const { fields, identity, envAdded, envRemoved, retainedWrite } = decideApplySeatSpec({
      phase: "decision", member, retainedIdentity: { agentRef: node.agentRef, profile: node.profile }, facts,
    });
    const fieldsChanged = fields.some((f) => f.changed);
    const identityChanged = identity.some((f) => f.changed);
    const changed = fieldsChanged || identityChanged;
    const base = { seat, changed, declaredIn: specPath, specSource: read.operator ? "operator" as const : "recorded" as const, specSha256, hostOverlay: read.matchedHost, fields, identity,
      ...(surgeOf ? { surgeOf } : {}), envAdded, envRemoved };

    if (!input.yes) {
      const what = surgeOf && node.runtime === "pi"
        ? `${fieldsChanged ? "env_passthrough" : ""}${fieldsChanged && identityChanged ? " and " : ""}${identityChanged ? "the seat's agent_ref and profile" : ""} (from ${surgeOf}, the member this surge seat copies)`
        : surgeOf ? `the seat's agent_ref and profile (from ${surgeOf}, the member this surge seat copies)`
        : kernelClaude || identityOnly ? "the seat's agent_ref and profile"
        : `these four fields${identityChanged ? " and the seat's agent_ref and profile" : ""}`;
      return { ok: true, ...base, dryRun: true, written: false, effect: (changed
        ? `Dry run: nothing was written. Pass --yes to write ${what}; they then take effect at the seat's next launch.`
        : "Dry run: the seat already retains what the spec says. Nothing to write.") + kernelNote };
    }
    if (!input.actor?.trim()) return { ok: false, code: "missing_actor", message: "Sender identity is required for the audit; pass --operator <address> when running outside a managed seat." };
    if (!changed) return { ok: true, ...base, dryRun: false, written: false, effect: `No change: the seat already retains what the spec says. Nothing was written and no event was recorded.${kernelNote}` };

    let persisted: PersistedEvent;
    try {
      const outcome = this.seatWriter.applyDeclaredFields(seatId(seat.rigId, seat.logicalId),
        fieldsChanged ? retainedWrite : null,
        identityChanged ? { agentRef: member.agentRef, profile: member.profile } : null, {
          type: "node.spec_fields_applied", rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId,
          fields: fields.filter((f) => f.changed).map((f) => f.field), envAdded, envRemoved,
          actor: input.actor.trim(), reason: input.reason !== undefined && input.reason.trim().length > 0 ? input.reason.trim() : null, declaredIn: specPath, specSource: base.specSource, specSha256,
          ...(identityChanged ? { identity: identity.filter((f) => f.changed).map((f) => ({ field: f.field, from: f.retained, to: f.spec })) } : {}),
          ...(surgeOf ? { surgeOf } : {}),
        });
      // A seat that is gone, or a write that matched no row, is the base's "not saved": nothing was written.
      if (outcome.kind !== "written") throw new ApplySpecNotSaved();
      persisted = outcome.event;
    } catch (err) {
      return { ok: false, code: err instanceof ApplySpecNotSaved ? "apply_spec_not_saved" : "apply_spec_fields_refused",
        message: err instanceof ApplySpecNotSaved ? `The retained fields for seat "${input.seatRef}" were not saved (no node row matched); nothing changed.` : `The retained fields for seat "${input.seatRef}" were not saved; nothing changed: ${(err as Error).message}` };
    }
    this.eventBus.notifySubscribers(persisted);
    return { ok: true, ...base, dryRun: false, written: true, effect: `Saved. These take effect at this seat's next launch (stop and launch, restore, rig up --existing, a handover successor); the running process is unchanged and nothing was relaunched.${identityChanged ? " A fresh launch from the spec now finds this seat's agent_ref and profile as its member declares them." : ""}${kernelNote}` };
  }

  /**
   * workspaces-qfjq.3: `rig seat set-env-passthrough`. Set or clear a Pi seat's retained `env_passthrough`
   * environment variable NAMES (for runtime-switched Pi seats whose base member is not `pi`, or per-seat overrides).
   * Validated through the exact BR-3 refusal list (`piEnvPassthroughRefusal`) and max cap; never reads, stores, or
   * prints any environment VALUE; never relaunches the running process.
   */
  setEnvPassthrough(input: { seatRef: string; envPassthrough: readonly unknown[]; clear?: boolean; reason: string; actor: string; specFile?: string }): Promise<
    | { ok: true; seat: SeatDescriptor; from: string[]; to: string[]; added: string[]; removed: string[]; changed: boolean; effect: string }
    | SeatRefusal
  > {
    return new Promise((resolve) => {
      resolve(this.setEnvPassthroughSync(input));
    });
  }

  private setEnvPassthroughSync(input: { seatRef: string; envPassthrough: readonly unknown[]; clear?: boolean; reason: string; actor: string; specFile?: string }):
    | { ok: true; seat: SeatDescriptor; from: string[]; to: string[]; added: string[]; removed: string[]; changed: boolean; effect: string }
    | SeatRefusal {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!trimmedOrEmpty(input.actor)) {
      return { ok: false, code: "missing_actor", message: "Sender identity is required for the env_passthrough audit; pass --operator <address> when running outside a managed seat." };
    }
    if (input.specFile !== undefined && !nodePath.isAbsolute(input.specFile)) {
      return { ok: false, code: "env_passthrough_invalid_spec_file", message: "--spec takes an absolute path." };
    }
    const checked = decideSetSeatEnvPassthrough({ phase: "validate", names: input.envPassthrough, clear: input.clear === true });
    if (!checked.ok) return { ok: false, code: checked.code, message: checked.message };

    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.seats.launchDeclaration(seatId(seat.rigId, seat.logicalId));
    if (!node) return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" has no node row.` };
    if (node.runtime !== "pi") {
      return {
        ok: false,
        code: "env_passthrough_unsupported_runtime",
        message: `Seat "${input.seatRef}" runs ${node.runtime ?? "unknown"}; env_passthrough applies to pi seats only (Claude, Codex and agy seats inherit the pane environment).`,
      };
    }

    // workspaces-qfjq.3 F1 (refined threat line): any non-empty env_passthrough list must be a subset of what the trusted
    // rig spec declares — for a Pi member (base or surge), its own member's list; for a runtime-switched seat (non-Pi
    // spec member), the union of the rig's Pi members' env_passthrough lists. Refusals list allowed NAMES only, never values.
    let transition: Extract<ReturnType<typeof decideSetSeatEnvPassthrough>, { ok: true }>;
    if (checked.names.length > 0) {
      const mcpTrust = this.mcpTrust;
      if (!mcpTrust) {
        return { ok: false, code: "env_passthrough_spec_unavailable", message: "This daemon has no path trust configured, so no spec source can be trusted; nothing was changed." };
      }
      const read = readTrustedSeatSpec({
        specSource: this.rigRepo.getRigSpecSource(seat.rigId),
        rigName: seat.rigName,
        node: { logicalId: seat.logicalId, cwd: node.cwd },
        purpose: "setting seat env_passthrough",
        surgeMembers: true,
        ...(input.specFile !== undefined ? { operatorSpecFile: input.specFile } : {}),
        trustedSpecRoots: mcpTrust.specRoots?.() ?? [],
        io: mcpTrust.io,
        recordedExactDepthRoot: mcpTrust.exactDepthRoot,
        ...(mcpTrust.runningInstall ? { runningInstall: mcpTrust.runningInstall } : {}),
        ...(this.specHostSelector ? { hostSelector: this.specHostSelector() } : {}),
      });
      if (!read.ok) {
        return { ok: false, code: "env_passthrough_spec_unavailable", message: read.message };
      }
      if (!read.member || !read.pod) {
        return { ok: false, code: "env_passthrough_seat_undeclared", message: `The spec ${read.specPath} does not declare seat ${seat.logicalId}, so no env_passthrough names are allowed.` };
      }
      const decision = decideSetSeatEnvPassthrough({ phase: "decision", names: checked.names, spec: read.spec, member: read.member,
        readCurrent: () => this.rigRepo.getNodeEnvPassthrough(seat.nodeId) });
      if (!decision.ok) {
        const scopeLabel = decision.scope === "member"
          ? `member ${qualifyLogicalId(read.pod.id, read.member.id)} (runtime: pi)`
          : `the rig's pi members (runtime-switched seat; base member ${qualifyLogicalId(read.pod.id, read.member.id)} declares runtime: ${read.member.runtime})`;
        const allowedSummary = decision.allowed.length > 0 ? `[${decision.allowed.join(", ")}]` : "[] (none declared)";
        return {
          ok: false,
          code: "env_passthrough_undeclared",
          message: `Refused undeclared env_passthrough name(s) [${decision.disallowed.join(", ")}] for seat "${input.seatRef}". Allowed by ${scopeLabel} in ${read.specPath}: ${allowedSummary}. Nothing was changed.`,
        };
      }
      transition = decision;
    } else {
      const decision = decideSetSeatEnvPassthrough({ phase: "decision", names: checked.names, spec: null, member: null,
        readCurrent: () => this.rigRepo.getNodeEnvPassthrough(seat.nodeId) });
      if (!decision.ok) throw new Error("An empty env passthrough cannot be undeclared");
      transition = decision;
    }

    const { from, to, added, removed, changed } = transition;
    if (changed) {
      let outcome: ReturnType<SeatWriter["changeEnvPassthrough"]>;
      try {
        outcome = this.seatWriter.changeEnvPassthrough(seatId(seat.rigId, seat.logicalId), to, {
          type: "node.env_passthrough_changed",
          rigId: seat.rigId,
          nodeId: seat.nodeId,
          logicalId: seat.logicalId,
          from,
          to,
          added,
          removed,
          reason: input.reason.trim(),
          actor: input.actor.trim(),
        });
      } catch (err) {
        return { ok: false, code: "env_passthrough_not_saved", message: `env_passthrough for seat "${input.seatRef}" was not saved; nothing changed: ${(err as Error).message}` };
      }
      if (outcome.kind === "no-seat") return { ok: false, code: "seat_not_found", message: `Seat "${input.seatRef}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
      if (outcome.kind !== "written") return { ok: false, code: "env_passthrough_not_saved", message: `env_passthrough for seat "${input.seatRef}" was not saved (no node row matched); nothing changed.` };
      this.eventBus.notifySubscribers(outcome.event);
    }

    return {
      ok: true,
      seat,
      from,
      to,
      added,
      removed,
      changed,
      effect: changed
        ? "Saved. These environment variable names take effect at this seat's next launch (stop and launch, restore, rig up --existing, a handover successor); the running process is unchanged and nothing was relaunched."
        : "No change: the seat already retains these env_passthrough names. Nothing was written and no event was recorded.",
    };
  }

  /** OPR.0.7.0.7 — requested, saved, emitted at launch and observed in the native session, each from
   *  its own source. Reads only. An unseen value is reported as unknown or NOT VERIFIED, never guessed. */
  async effortReport(seatRef: string): Promise<EffortReport | SeatRefusal> {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    if (runtime !== "claude-code" && runtime !== "codex") {
      return { ok: false, code: "effort_unsupported_runtime", message: `Seat "${seatRef}" runs ${runtime}; reasoning effort applies to claude-code and codex seats only.` };
    }
    const saved = this.readEffort(seat);
    if (!saved) {
      return { ok: false, code: "effort_unavailable", message: "This daemon's database has no per-seat effort choice (checked: nodes.effort_choice column)." };
    }
    const requested = this.lastRequestedEffort(seat.nodeId);
    const precedence = { decided: effortPrecedence.decided, detail: effortPrecedence.detail };

    let emitted: EffortReport["emitted"];
    let observed: EffortReport["observed"];
    const session = this.latestSession(seat.nodeId);
    const binding = this.sessionRecords.bindingOf(seat.nodeId);
    const target = registeredPaneOf(binding) ?? binding?.tmuxSession ?? null;
    if (!session || isInactiveSessionStatus(session.status) || !target) {
      emitted = { state: "unknown", detail: "The seat has no running session, so no launch to read." };
      observed = { state: "not_verified", detail: "The seat has no running session." };
    } else {
      const observe = runtime === "claude-code" ? observeClaudePaneRuntime : observeCodexPaneProcess;
      const process = (await observe({ target, tmux: this.tmuxAdapter, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) }))?.process;
      if (!process) {
        emitted = { state: "unknown", detail: `No single ${runtime === "claude-code" ? "Claude" : "Codex"} process could be read in the seat's pane.` };
        observed = { state: "not_verified", detail: "The running process could not be read, so no turn can be tied to its launch." };
      } else {
        const flag = emittedEffortFromArgv(runtime, processArgv(process.command));
        const value = flag.flag === "present" ? flag.value : null;
        emitted = { state: "observed", value, pid: process.pid, startedAt: process.startedAt ?? null, matchesSaved: value === saved.effective };
        // Native effort is attributed only from the transcript of the conversation this process is on.
        const joined = await this.joinedTranscript(runtime, session, process);
        const native = "detail" in joined ? { state: "not_verified" as const, detail: joined.detail }
          : !this.readTranscriptTail ? { state: "not_verified" as const, detail: "The native transcript reader is not wired." }
          : readNativeEffort(runtime, joined.path, process.startedAt ?? null, this.readTranscriptTail);
        observed = native.state === "observed" ? { ...native, matchesEmitted: native.value === value } : native;
      }
    }
    return { ok: true, seat, runtime, requested, saved, emitted, observed, precedence, summary: effortSummary(saved, emitted, observed) };
  }

  private lastRequestedEffort(nodeId: NodeId): EffortReport["requested"] {
    const row = this.eventBus.eventLog.nodeEventsNewestFirst(nodeId, ["node.effort_changed"], 1)[0];
    if (!row) return null;
    try {
      const payload = JSON.parse(row.payload) as { to?: string | null; reason?: string; operator?: string | null };
      return { value: payload.to ?? null, at: row.createdAt.text, reason: payload.reason ?? "", operator: payload.operator ?? null };
    } catch {
      return null;
    }
  }

  /** The transcript of the conversation the observed process is on, or why that join can't be made.
   *  The recorded conversation (Codex: the session's resume token; Claude: the status sidecar's session)
   *  must be the one the process itself names, by argv or, for a Codex that names none, by its own logs. */
  private async joinedTranscript(runtime: NativeRuntime, session: LatestSessionRow, process: { pid: number; command: string; startedAt?: string | undefined }):
    Promise<{ path: string | null } | { detail: string }> {
    if (!this.transcripts) return { detail: "The native transcript for this session isn't known to OpenRig." };
    const mismatch = "The process in the pane isn't on the conversation recorded for this seat (or its conversation couldn't be read), so no native turn can be attributed to it.";
    try {
      if (runtime === "codex") {
        const recorded = this.sessionResumeToken(session.id);
        if (!recorded) return { detail: "No Codex conversation is recorded for this session yet." };
        let own = codexCommandResumeToken(process.command) ?? undefined;
        if (own === undefined && process.startedAt) {
          const io = { ...this.inPlaceRestart.defaultIo(this.host, this.resolveHomeDirByPid), ...this.inPlaceRestartIo };
          const facts = await io.readProcess(process.pid);
          const home = codexHomeOfEnvironment(facts?.env);
          own = home ? await io.readThreadId(process.pid, process.startedAt, home) : undefined;
        }
        if (own !== recorded) return { detail: mismatch };
        return { path: this.transcripts.readSeatCodexTranscriptPath(recorded, session.sessionName) };
      }
      const sidecar = this.transcripts.readSidecar(session.sessionName);
      if (!sidecar.ok) return { detail: "Claude's status sidecar for this session isn't available, so its transcript isn't known." };
      const recorded = sidecar.data.session_id ?? null;
      const own = claudeCommandSessionToken(process.command);
      // A resumed Claude can rotate to a new session id; the registry's recorded rotation from the
      // launched id to the sidecar's joins them too.
      const rotated = this.sessionRecords.resumeRotationRecorded(session.id, recorded, own);
      if (!recorded || !own || (own !== recorded && !rotated)) return { detail: mismatch };
      return { path: sidecar.data.transcript_path ?? null };
    } catch {
      return { detail: mismatch };
    }
  }

  private readEffort(seat: SeatDescriptor): EffortResolution | null {
    return this.seats.effortOf(seatId(seat.rigId, seat.logicalId));
  }

  /** Whether the seat's latest session is live now. Never a guess: an indeterminate probe is unknown. */
  private async runningState(nodeId: NodeId): Promise<{ state: "yes" | "no" | "unknown"; detail?: string }> {
    const session = this.latestSession(nodeId);
    if (!session) return { state: "no", detail: "no session recorded" };
    if (isInactiveSessionStatus(session.status)) return { state: "no", detail: `latest session ${session.status}` };
    const probe = await this.probeLiveness(session.sessionName, "running is reported as unknown");
    if ("code" in probe) return { state: "unknown", detail: probe.message };
    return probe.state === "present" ? { state: "yes" } : { state: "no", detail: "tmux session absent" };
  }

  async setPermissions(input: { seatRef: string; mode: string; reason: string; actor: string }): Promise<
    | { ok: true; seat: SeatDescriptor; from: unknown; to: unknown; changed: boolean; effect: string }
    | SeatRefusal
  > {
    input = { ...input };
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!input.actor.trim()) return { ok: false, code: "permission_selection_refused", message: "Sender identity is required for permission audit." };
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    try {
      const dynamic = runtime === "claude-code" && !["floor", "full_bypass", "inherit"].includes(input.mode);
      const managed = this.runtimeAdapters["claude-code"]?.claudeManagedLaunch;
      const prepareDynamicLaunch = async () => {
        if (!managed) {
          await unresolvedClaudePermissionModes();
          throw new Error("Claude seat launch context is unresolved.");
        }
        return managed.prepare({ nodeId: seat.nodeId, cwd: resolved.entry.cwd ?? undefined }, input.mode);
      };
      const launch = dynamic ? await prepareDynamicLaunch() : null;
      const to = input.mode === "inherit" ? null : dynamic ? { runtime: "claude-code" as const, mode: input.mode }
        : validateNativePermissionSelection(runtime, input.mode);
      // One command: the managed-launch validation runs inside its transaction, before the runtime re-check and any read or write (CoS 02:25Z).
      const selected = this.seatWriter.selectPermissions(seatId(seat.rigId, seat.logicalId), {
        runtime, to, actor: input.actor.trim(), reason: input.reason.trim(), validation: launch,
      });
      if (selected.event) this.eventBus.notifySubscribers(selected.event);
      return { ok: true as const, seat, from: selected.from, to, changed: selected.changed,
        effect: "Future managed launches only. The current native process, history, permission rules and work posture are unchanged; no relaunch was requested." };
    } catch (error) {
      return { ok: false, code: "permission_selection_refused", message: (error as Error).message };
    }
  }

  async stopSeat(input: { seatRef: string; reason: string; operator?: string | null }): Promise<StopSeatResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) {
      return guard.lifecycle([resolved.nodeId], () => this.stopSeat(input));
    }
    const seat = this.describe(resolved);

    const session = this.latestSession(resolved.nodeId);
    if (!session) {
      return { ok: false, code: "no_session", message: `Seat "${input.seatRef}" has no session to stop (checked: latest sessions row for node ${seat.logicalId}).` };
    }
    if (session.origin === "claimed") {
      return {
        ok: false,
        code: "claimed_session",
        message: `Session "${session.sessionName}" was adopted (origin=claimed), not launched by OpenRig — stop refuses to kill it.`,
        guidance: unclaimGuidance(),
      };
    }

    // Wave-2 fix round 1 (r1 row 9baac99f): consume the CLASSIFIED probe, never the
    // collapsed hasSession view — a transport blip is INDETERMINATE, not absence
    // (KI-5.3-8 fabricated-absence class, destructive direction).
    const probed = await this.probeLiveness(session.sessionName, "stop refuses rather than kill blind");
    if ("code" in probed) return probed;

    // OF-54: the seat's OLDER live rows. Everything that can refuse is decided here, before anything is killed.
    const older = this.olderLiveSessions(resolved.nodeId, session.id);
    for (const row of older) {
      if (row.origin === "claimed") {
        return {
          ok: false,
          code: "claimed_session",
          message: `Session "${row.sessionName}" (an older live session of this seat) was adopted (origin=claimed), not launched by OpenRig — stop refuses to end it.`,
          guidance: unclaimGuidance(),
        };
      }
    }
    const olderPlan: OlderPlan = [];
    for (const row of older) {
      // The name is only a historical label: another live node owning it means that tmux session is not this seat's to kill.
      const foreign = findSessionOwnerOtherThan(this.sessionRecords, row.sessionName, resolved.nodeId, { countReleased: true, ignoreArchived: true }) !== null;
      let present = false;
      if (!foreign && row.sessionName !== session.sessionName) {
        const olderProbe = await this.probeLiveness(row.sessionName, "stop refuses rather than kill or end an older session blind");
        if ("code" in olderProbe) return olderProbe;
        present = olderProbe.state === "present";
      }
      // The latest session's own kill ends a row that shares its tmux name.
      olderPlan.push({ row, kill: present, covered: probed.state === "present" && row.sessionName === session.sessionName });
    }

    if (probed.state === "absent" && older.length === 0) {
      return {
        ok: false,
        code: "session_not_live",
        message: `Session "${session.sessionName}" is absent in tmux (checked: tmux has-session, POSITIVE absence evidence) — there is nothing to stop.`,
        guidance: "A dead seat with stale records is returned to launchable with: rig seat clean",
      };
    }

    if (probed.state === "absent") {
      // Only older rows are live; the latest row's own record is left for `rig seat clean`.
      const ended = this.endOlderLiveSessions(resolved, olderPlan, input.reason, input.operator, await this.killOlder(olderPlan), null);
      if ("code" in ended) return ended;
      return { ok: true, seat, sessionName: session.sessionName, sessionId: session.id, latestSessionStopped: false, olderSessionsEnded: ended };
    }

    const stopped = await this.stopManagedTmuxSeat(resolved, session, input.reason, input.operator, true);
    if (!stopped.ok || older.length === 0) return stopped;
    const ended = this.endOlderLiveSessions(resolved, olderPlan, input.reason, input.operator, await this.killOlder(olderPlan), session.sessionName);
    if ("code" in ended) return ended;
    return { ...stopped, olderSessionsEnded: ended };
  }

  /** Whether `rig seat stop` on this seat would end the tmux session `name`: it is the latest row's session or an older
   *  live row's session no other node owns, and stop is not refused outright by an adopted (claimed) live row. */
  private stopEndsSession(nodeId: NodeId, name: string): boolean {
    const latest = this.latestSession(nodeId);
    if (!latest) return false;
    const olderLive = this.olderLiveSessions(nodeId, latest.id);
    if (latest.origin === "claimed" || olderLive.some((row) => row.origin === "claimed")) return false;
    return latest.sessionName === name
      || (olderLive.some((row) => row.sessionName === name)
        && findSessionOwnerOtherThan(this.sessionRecords, name, nodeId, { countReleased: true, ignoreArchived: true }) === null);
  }

  /** The seat's live-status (running / idle / unknown) rows other than `exceptId`, oldest first. */
  private olderLiveSessions(nodeId: NodeId, exceptId: string): LatestSessionRow[] {
    return this.sessionRecords.liveSessionsOfSeatExcept(nodeId, exceptId);
  }

  /** `gone` is a kill that found no tmux session (it vanished between the probe and the kill): nothing was killed. */
  private async killOlder(plan: OlderPlan): Promise<Map<string, { ok: boolean; message?: string; gone?: boolean }>> {
    const results: Map<string, { ok: boolean; message?: string; gone?: boolean }> = new Map();
    for (const { row, kill } of plan) {
      if (!kill) continue;
      const result = await this.tmuxAdapter.killSession(row.sessionName);
      results.set(row.id, !result.ok && result.code !== "session_not_found"
        ? { ok: false, message: result.message }
        : { ok: true, gone: !result.ok });
    }
    return results;
  }

  /** Ends the planned older rows. `stoppedLatest` is the latest session's name when this same stop already stopped it
   *  (so a failure here can say so), null when it did not. A row stop really ended (killed, or sharing the stopped latest
   *  session's name) records a stop intent and a session.stopped event; a row nothing of ours ended is stale cleanup:
   *  marked exited with no stop intent, under one session.cleaned event. */
  private endOlderLiveSessions(
    resolved: ResolvedSeat,
    plan: OlderPlan,
    reason: string,
    operator: string | null | undefined,
    kills: Map<string, { ok: boolean; message?: string; gone?: boolean }>,
    stoppedLatest: string | null,
  ): OlderSessionEnded[] | SeatRefusal {
    const seat = this.describe(resolved);
    // The outcome of each planned row is decided here, from the plan and the kills, before anything is written; the command writes it in order.
    const decided = planOlderSessionEnds({ plan, kills, rigId: seat.rigId, nodeId: seat.nodeId, reason: reason.trim(), operator: operator ?? null });
    const ended: OlderSessionEnded[] = decided.ended;
    const failed = decided.failed;
    const persisted = this.seatWriter.recordOlderSessionEnds(seatId(seat.rigId, seat.logicalId), decided.ends, decided.cleaned);
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(resolved.nodeId);
    for (const event of persisted) this.eventBus.notifySubscribers(event);
    if (failed.length > 0) {
      const names = failed.map((f) => `"${f.name}"`).join(", ");
      return {
        ok: false,
        code: "terminal_probe_failed",
        message: `tmux kill-session for older session ${failed.map((f) => typeof f.message === "string"
          ? `"${f.name}" failed: ${f.message}` : `"${f.name}" failed without a reported reason`).join("; ")}. `
          + (stoppedLatest !== null
            ? `The seat's latest session "${stoppedLatest}" WAS stopped before this failure (marked exited, binding cleared, session.stopped recorded). `
            : "")
          + (ended.length > 0 ? `Older sessions already ended: ${ended.map((e) => e.sessionName).join(", ")}. ` : "")
          + `${names} ${failed.length === 1 ? "is" : "are"} still running; run rig seat stop again to end ${failed.length === 1 ? "it" : "them"}.`,
      };
    }
    return ended;
  }

  async cleanSeat(input: { seatRef: string; reason: string; operator?: string | null | undefined }): Promise<CleanSeatResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) {
      return guard.lifecycle([resolved.nodeId], () => this.cleanSeat(input));
    }
    const seat = this.describe(resolved);

    const binding = this.sessionRecords.bindingOf(resolved.nodeId);
    const nonTerminal = this.sessionRecords.sessionsOfSeat(resolved.nodeId, "id")
      .filter((s) => !isInactiveSessionStatus(s.status));

    // Fix r2-F3 (row 30045f39): clean MUTATES every non-terminal session row, so
    // its safety checks must cover exactly that set — probing only the newest row
    // fabricates safety for the others (older-live/newer-dead under canonical-name
    // churn). Every row that would be touched is checked for adopted origin and
    // probed for POSITIVE absence (r1 discipline); the binding's own tmux session
    // is probed too when it names a session no row carries.
    const mutationTargets = nonTerminal;
    for (const row of mutationTargets) {
      if (row.origin === "claimed") {
        return {
          ok: false,
          code: "claimed_session",
          message: `Session "${row.sessionName}" was adopted (origin=claimed) — clean refuses to touch adopted state.`,
          guidance: unclaimGuidance(),
        };
      }
    }
    const probeNames = [...new Set([
      ...mutationTargets.map((s) => s.sessionName),
      ...(binding?.tmuxSession ? [binding.tmuxSession] : []),
    ])];
    for (const name of probeNames) {
      const probed = await this.probeLiveness(name, "clean refuses rather than clear state under a possibly-live seat");
      if ("code" in probed) return probed;
      if (probed.state === "present") {
        // OF-54: stop now also ends the seat's older live rows, but only where it would kill: not a claimed row, and
        // not a name another live node owns. That is the one case where "stop it" is true of a non-latest name.
        const stoppable = this.stopEndsSession(resolved.nodeId, name);
        return {
          ok: false,
          code: "session_live",
          message: `Session "${name}" is alive in tmux (checked: tmux has-session, against EVERY session row clean would mutate) — clean only operates on dead seats.`,
          guidance: stoppable
            ? "Stop a live seat first with: rig seat stop"
            : `Check that session (${setOff(`rig capture -- ${shellQuote(name)}`)}) and end it yourself if it is no longer needed, then retry; rig seat stop ends only the seat's own live sessions, not this one.`,
        };
      }
    }
    const session = this.latestSession(resolved.nodeId);

    if (!binding && nonTerminal.length === 0) {
      return {
        ok: false,
        code: "nothing_to_clean",
        message: `Seat "${input.seatRef}" is already clean (checked: no binding row for the node, and no session rows outside terminal statuses ${[...INACTIVE_SESSION_STATUSES].join("/")}).`,
      };
    }

    const sessionsExited: string[] = nonTerminal.map((row) => row.sessionName);
    const persisted: PersistedEvent = this.seatWriter.cleanStaleOccupants(seatId(seat.rigId, seat.logicalId), nonTerminal.map((row) => row.id), {
      type: "session.cleaned",
      rigId: seat.rigId,
      nodeId: seat.nodeId,
      sessionName: session?.sessionName ?? null,
      reason: input.reason.trim(),
      operator: input.operator ?? null,
      actions: { sessionsExited, bindingCleared: binding !== null },
    });
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(resolved.nodeId);
    this.eventBus.notifySubscribers(persisted);

    return { ok: true, seat, actions: { sessionsExited, bindingCleared: binding !== null } };
  }

  /** Finish context delivery to the same fresh occupant after its native gate.
   * This never launches a process or replays an uncertain/finished delivery.
   */
  async continueFreshStartup(seatRef: string): Promise<ContinueFreshStartupResult> {
    const resolved = this.resolveStartableSeat(seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    return guard
      ? guard.lifecycle([resolved.nodeId], () => this.continueFreshStartupUnchecked(seatRef))
      : this.continueFreshStartupUnchecked(seatRef);
  }

  private async continueFreshStartupUnchecked(seatRef: string) {
    const resolved = this.resolveStartableSeat(seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find((n) => n.id === seat.nodeId);
    const session = this.latestSession(seat.nodeId);
    const binding = this.sessionRecords.bindingOf(seat.nodeId);
    if (!node || !session || !binding?.tmuxSession || !this.startupOrchestrator?.canContinueFresh(node.id, session.id)) {
      return { ok: false as const, code: "continuation_unavailable", message: "No verified pending fresh-context delivery exists for this occupant. Refresh to inspect its actual state." };
    }
    const pane = await observeSolePane(this.tmuxAdapter, binding.tmuxSession);
    if (!pane.ok || pane.pane !== registeredPaneOf(binding)) return { ok: false as const, code: "binding_changed", message: "The managed terminal binding changed; context was not delivered." };
    const adapter = node.runtime ? this.runtimeAdapters[node.runtime] : undefined;
    if (!adapter) return { ok: false as const, code: "runtime_adapter_missing", message: "The configured runtime adapter is unavailable." };
    const ready = await adapter.checkReady({ ...binding, cwd: node.cwd ?? "." });
    if (!ready.ready) return { ok: false as const, code: "attention_required", message: ready.reason ?? "Resolve the native prerequisite first." };
    const startup = this.readStartupContext(node.id, node.cwd ?? ".");
    if (!startup.ok) return startup.refusal;
    if (startup.context.runtime !== node.runtime) return { ok: false as const, code: "startup_context_runtime_mismatch", message: "The saved startup context belongs to a different runtime." };
    // Recheck after the asynchronous native observation; startNode immediately
    // records pending before its first await, consuming the retained permission.
    if (this.latestSession(node.id)?.id !== session.id || registeredPaneOf(this.sessionRecords.bindingOf(node.id)) !== pane.pane
      || !this.startupOrchestrator.canContinueFresh(node.id, session.id)) return { ok: false as const, code: "continuation_unavailable", message: "Startup changed during the readiness check. Refresh." };
    const result = await this.startupOrchestrator.startNode({
      rigId: seat.rigId, nodeId: node.id, sessionId: session.id,
      binding: { ...binding, cwd: node.cwd ?? ".", model: node.model ?? undefined, effort: resolveSeatEffort(node).effective ?? undefined, codexConfigProfile: node.codexConfigProfile ?? undefined },
      adapter, plan: startup.context.plan, resolvedStartupFiles: startup.context.resolvedStartupFiles,
      startupActions: startup.context.startupActions, isRestore: false,
      sessionName: session.sessionName, skipHarnessLaunch: true, continueFreshStartup: true, includeDurableObligations: true, allowFreshFallback: false,
    });
    return { ...result, message: result.ok ? "Configured context delivered to the existing fresh conversation." : result.errors.join("; ") };
  }

  /**
   * Resolve a seat snapshot into current launch settings and persisted startup context.
   * Return a refusal for stale seats, unavailable services, or runtime/context mismatch.
   * Reads only: callers receive no reservation or launch guarantee. Execution repeats
   * this resolution under its lifecycle lock rather than trusting an earlier plan.
   */
  /** OF-69: the refusal for a seat whose recorded folder cannot be a launch directory; null when it can, or when none is recorded. */
  private seatCwdRefusal(logicalId: LogicalId, cwd: string | null | undefined) {
    const fault = cwd && this.cwdFs ? getSeatCwdFault(cwd, this.cwdFs) : null;
    if (!cwd || !fault) return null;
    return {
      ok: false as const,
      code: "seat_cwd_unusable" as const,
      message: seatCwdUnusableMessage(logicalId, cwd, fault),
      guidance: `${seatCwdFixAdvice(cwd, fault)}; nothing was stopped or changed.`,
    };
  }

  /** The refusal for a seat whose own Claude home is gone; judged, like the folder, before anything is stopped. */
  private claudeHomeRefusal(logicalId: LogicalId, dir: string | null | undefined) {
    const cwdFs = this.cwdFs;
    const refusal = cwdFs ? claudeConfigDirLaunchRefusal(dir, (p) => getSeatCwdFault(p, cwdFs)) : null;
    if (!refusal) return null;
    return {
      ok: false as const,
      code: "claude_config_dir_missing" as const,
      message: `${logicalId} was not started: ${refusal.replace(/^claude_config_dir_missing: /, "")}`,
      guidance: "Create the home and log in to it, or clear the seat's choice with rig seat set-claude-home <seat> --clear; nothing was stopped or changed.",
    };
  }

  private async resolveFreshLaunch(resolved: ResolvedSeat, seatRef: string, startupFrom: StartupFrom = "spec", storedEscape: StoredEscape = "flag") {
    const seat = this.describe(resolved);
    const rig = this.rigRepo.getRig(seat.rigId);
    const node = rig?.nodes.find((candidate) => candidate.id === seat.nodeId);
    if (!rig || !node) {
      return { ok: false as const, code: "seat_not_found" as const, message: `Seat "${seatRef}" no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    }
    if (!this.nodeLauncher || !this.startupOrchestrator) {
      return { ok: false as const, code: "launch_unavailable" as const, message: "Fresh-launch services are unavailable in this daemon." };
    }

    const canonicalSessionName = deriveCanonicalFromEntry(resolved.entry)
      ?? deriveSessionName(seat.rigName, seat.logicalId);

    // OF-32: a fresh conversation has no continuity, so it re-reads the rig's spec source as it is now, unless the
    // operator asks for the stored context or the rig records no source. One decision for every fresh launch.
    const decided = await resolveFreshSeatStartup(
      { startupRecords: this.startupRecords, rigNames: this.rigNames, rigRepo: this.rigRepo, specReader: this.seatStartupSource, runtimeAdapters: this.runtimeAdapters, ...(this.claudeHomeRead ? { exists: this.claudeHomeRead.exists } : {}) },
      {
        rigId: seat.rigId, nodeId: node.id, logicalId: seat.logicalId, runtime: node.runtime ?? null, cwd: node.cwd ?? ".",
        sessionName: canonicalSessionName, startupFrom,
        storedEscapeGuidance: storedEscape === "command"
          ? `start only this seat with the startup files saved at its last successful launch: ${freshSeatLaunchCommand(seat.logicalId, rigAdviceHandle(this.rigRepo, seat.rigId, seat.rigName), "stored")}.`
          : "run again with --startup-from stored to replay the startup files saved at the seat's last successful launch.",
        refusalGuidance: storedEscape === "command"
          // OF-38: a surface that cannot pass `startupFrom` (the TUI's explicit-fresh action) is told the CLI command.
          ? `Restore or fix the spec at that path, or start only this seat with the startup files saved at its last successful launch: ${freshSeatLaunchCommand(seat.logicalId, rigAdviceHandle(this.rigRepo, seat.rigId, seat.rigName), "stored")}.`
          : "Restore or fix the spec at that path, or run again with --startup-from stored to replay the startup files saved at the seat's last successful launch.",
      },
    );
    // FreshStartupRefusal's codes are a subset of SeatRefusal's.
    if (!decided.ok) return decided satisfies SeatRefusal as SeatRefusal;
    const context: ParsedStartupContext = decided.context;
    const adapter = typeof node.runtime === "string" ? this.runtimeAdapters[node.runtime] : undefined;
    if (!adapter) {
      const reportedRuntime = node.runtime;
      return {
        ok: false as const,
        code: "runtime_adapter_missing" as const,
        message: typeof reportedRuntime === "string" ? `No runtime adapter is available for '${reportedRuntime}'.`
          : "No runtime adapter is available because this seat has no runtime declared.",
      };
    }

    return { ok: true as const, resolved, seat, rig, node, adapter, startup: context, canonicalSessionName, nodeLauncher: this.nodeLauncher, startupOrchestrator: this.startupOrchestrator };
  }

  /**
   * Validate an observed canonical collision against current managed rows and binding.
   * `stop` authorizes only this matching occupant; it cannot authorize adopted or
   * mismatched sessions. Return its session row or a refusal, including unknown pane
   * observations, without stopping, repairing, or starting a tmux server.
   */
  private async validateFreshCollision(resolved: ResolvedSeat, canonicalSessionName: SessionName, stop: boolean): Promise<LatestSessionRow | SeatRefusal> {
    const currentSession = this.latestSession(resolved.nodeId);
    const currentBinding = this.sessionRecords.bindingOf(resolved.nodeId);
    const currentManaged = currentSession !== null
      && !isInactiveSessionStatus(currentSession.status)
      && currentSession.origin !== "claimed"
      && currentSession.sessionName === canonicalSessionName
      && currentBinding?.tmuxSession === canonicalSessionName;
    if (!currentManaged) {
      return {
        ok: false,
        code: "unmanaged_session_collision",
        message: `Canonical tmux session "${canonicalSessionName}" exists but is not owned by this seat's current managed rows; refusing to overwrite it.`,
      };
    }
    if (!stop) {
      return {
        ok: false,
        code: "session_live",
        message: `Seat "${canonicalSessionName}" is live; fresh launch refuses without --stop.`,
        guidance: "Re-run with --stop to end exactly this managed occupant, or use rig handover to carry context.",
      };
    }
    const observedPane = await observeSolePane(this.tmuxAdapter, canonicalSessionName);
    if (!observedPane.ok && observedPane.code === "tmux_unavailable") {
      return {
        ok: false,
        code: "terminal_probe_failed",
        message: `${observedPane.detail}; fresh launch refuses rather than kill without live occupant identity.`,
      };
    }
    if (!observedPane.ok || observedPane.pane !== registeredPaneOf(currentBinding)) {
      return {
        ok: false,
        code: "unmanaged_session_collision",
        message: `Canonical tmux session "${canonicalSessionName}" is live, but its pane does not match this seat's current managed binding; refusing to stop it.`,
      };
    }
    return currentSession;
  }

  /**
   * Check historical rows/bindings that clean would touch, excluding the canonical name.
   * Read-only tmux probes reject adopted, live, or unreadable historical occupants
   * before any stop. Null means no historical blocker was observed; the caller must
   * still validate the canonical occupant and recheck absence before launching.
   */
  private async validateFreshHistory(nodeId: NodeId, canonicalSessionName: SessionName, seatRef: string): Promise<SeatRefusal | null> {
    const rows = this.nonTerminalSessions(nodeId);
    if (rows.some(row => row.origin === "claimed")) {
      return {
        ok: false, code: "claimed_session",
        message: `Seat "${seatRef}" has an adopted/operator-owned occupant; fresh launch refuses even with --stop.`,
        guidance: "Stop the adopted process yourself, then run rig seat clean before launching fresh.",
      };
    }
    const binding = this.sessionRecords.bindingOf(nodeId);
    const names = new Set([...rows.map(row => row.sessionName), ...(binding?.tmuxSession ? [binding.tmuxSession] : [])]);
    for (const name of names) {
      if (name === canonicalSessionName) continue;
      const probe = await this.probeLiveness(name, "fresh launch refuses while historical occupant state is unknown");
      if ("code" in probe) return probe;
      if (probe.state === "present") return {
        ok: false, code: "session_live",
        message: `Historical session "${name}" is still live; fresh launch refuses to change this seat.`,
        guidance: this.stopEndsSession(nodeId, name)
          ? "End it with: rig seat stop (it ends this seat's current occupant and its older live sessions, this one included), then retry the fresh launch."
          : `Check that session (${setOff(`rig capture -- ${shellQuote(name)}`)}) and end it yourself if it is no longer needed, then retry; rig seat stop ends only the seat's own live sessions, not this one.`,
      };
    }
    return null;
  }

  /**
   * Snapshot one seat's proposed fresh launch; `fresh` is mandatory and `stop` is intent.
   * No lifecycle lock, repair, material projection, native launch or persistent write
   * is entered. Siblings are listed as unchanged; no seat is reserved by the result.
   * Known blockers set launchable=false; otherwise incomplete observations yield null.
   * Unreadable tmux remains incomplete, never readiness. No launch command is built.
   * Errors are reduced to safe codes;
   * startup text, credentials and process output are not included in the response.
   */
  async planFresh(input: { seatRef: string; fresh: boolean; stop?: boolean; startupFrom?: StartupFrom | undefined; storedEscape?: StoredEscape; despite?: readonly RelaunchCheckName[] }): Promise<FreshLaunchPlan | FreshLaunchPlanRefusal> {
    const refusal = ({ previewMessage, ...error }: SeatRefusal) => ({
      ...error, planOnly: true as const, complete: error.code !== "terminal_probe_failed", launchable: false as const,
      // Parser/probe errors can embed persisted startup content or process output.
      message: previewMessage ?? `Fresh launch preview refused: ${error.code}.`,
    });
    if (!input.fresh) return refusal({ ok: false, code: "fresh_required", message: "--plan requires --fresh." });
    const resolved = this.resolveStartableSeat(input.seatRef);
    if ("code" in resolved) return refusal(resolved);
    const prepared = await this.resolveFreshLaunch(resolved, input.seatRef, input.startupFrom, input.storedEscape);
    if ("code" in prepared) return refusal(prepared);
    const { seat, rig, node, startup, canonicalSessionName } = prepared;
    const seatSettings = this.relaunchCheckPort ? this.seatRelaunchSettings(seat, node) : { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS };
    const blockers: { code: string; message: string; guidance?: string | undefined }[] = [];
    const warnings = ["Snapshot only; execution resolves and validates again. Native readiness is not checked.", ...startup.sourceWarnings];
    const previewState = { complete: true, tmuxUnknown: false };
    const guard = this.tmuxAdapter.deliveryGuard?.preference(node.id);
    if (guard?.effective || guard?.desired) blockers.push({ code: "typing_guard_enabled", message: "Typing protection blocks lifecycle operations for this seat." });
    const record = (error: SeatRefusal) => {
      if (error.code === "terminal_probe_failed") {
        previewState.complete = false;
        previewState.tmuxUnknown = true;
        warnings.push("tmux state is unknown; no server was started and no occupant was changed.");
      } else if (error.code === "claimed_session" || error.code === "session_live") {
        blockers.push({ code: error.code, message: error.message, guidance: error.guidance });
      } else blockers.push({ code: error.code, message: `Fresh launch would be refused: ${error.code}.` });
    };
    const cwdRefusal = this.seatCwdRefusal(seat.logicalId, node.cwd);
    if (cwdRefusal) blockers.push({ code: cwdRefusal.code, message: cwdRefusal.message, guidance: cwdRefusal.guidance });
    const homeRefusal = this.claudeHomeRefusal(seat.logicalId, node.claudeConfigDir);
    if (homeRefusal) blockers.push({ code: homeRefusal.code, message: homeRefusal.message, guidance: homeRefusal.guidance });
    const history = await this.validateFreshHistory(node.id, canonicalSessionName, input.seatRef);
    if (history) record(history);
    const probe = await this.probeLiveness(canonicalSessionName, "preview does not repair tmux");
    const currentOccupant = "code" in probe ? "unknown" : probe.state;
    let stopRequired: boolean | null = currentOccupant === "absent" ? false : null;
    let owned = false;
    let relaunchChecks: RelaunchChecks | undefined;
    if ("code" in probe) record(probe);
    else if (probe.state === "present") {
      // Check ownership even without --stop; presence alone is not permission to stop.
      const collision = await this.validateFreshCollision(resolved, canonicalSessionName, true);
      if ("code" in collision) record(collision);
      else {
        owned = true;
        stopRequired = true;
        if (!input.stop) blockers.push({ code: "session_live", message: "A live managed occupant requires --stop." });
        // workspaces-o9o.8: what a launch would judge before it stopped this occupant.
        if (this.relaunchCheckPort) {
          relaunchChecks = await this.relaunchChecks(this.relaunchCheckPort, canonicalSessionName, node.runtime ?? null, (input.despite ?? []).filter((name) => RELAUNCH_CHECK_NAMES.includes(name)), true, seatSettings.settings);
          if (blockingChecks(relaunchChecks).length > 0) {
            blockers.push({ code: "relaunch_check_held", message: describeHeld(relaunchChecks, canonicalSessionName),
              guidance: `Launch anyway with --despite ${blockingChecks(relaunchChecks).join(" --despite ")}.` });
          }
          warnings.push(...checkWarnings(relaunchChecks));
        }
      }
    }
    // workspaces-o9o.71: with no live pane the launch still judges the seat's leases; show that verdict too.
    if (currentOccupant === "absent" && this.relaunchCheckPort) {
      relaunchChecks = await this.relaunchChecks(this.relaunchCheckPort, canonicalSessionName, node.runtime ?? null, (input.despite ?? []).filter((name) => RELAUNCH_CHECK_NAMES.includes(name)), false, seatSettings.settings);
      if (blockingChecks(relaunchChecks).length > 0) {
        blockers.push({ code: "relaunch_check_held", message: describeHeld(relaunchChecks, canonicalSessionName),
          guidance: `Launch anyway with --despite ${blockingChecks(relaunchChecks).join(" --despite ")}.` });
      }
      warnings.push(...checkWarnings(relaunchChecks));
    }
    if (seatSettings.warning) warnings.push(seatSettings.warning);
    const launchable = blockers.length > 0 ? false : previewState.complete ? true : null;
    const siblings = rig.nodes.filter(n => n.id !== node.id).map(n => ({
      logicalId: n.logicalId, sessionName: n.binding?.tmuxSession ?? null, effect: "unchanged" as const,
    }));
    return {
      ok: true as const, planOnly: true as const, complete: previewState.complete, launchable, seat,
      sessionName: canonicalSessionName, currentOccupant,
      stopRequired, wouldStop: blockers.length > 0 ? false : previewState.tmuxUnknown ? null : owned && input.stop === true,
      blockers, warnings, siblings,
      ...(relaunchChecks ? { relaunchChecks } : {}),
      startup: { source: startup.source, projectionCount: startup.plan.entries.length,
        fileCount: startup.resolvedStartupFiles.filter(f => f.appliesOn.includes("fresh_start")).length,
        actionCount: startup.startupActions.filter(a => a.appliesOn.includes("fresh_start")).length },
    };
  }

  /**
   * Execute a fresh replacement of exactly one seat, requiring fresh intent and reason.
   * Resolve configuration again under the lifecycle lock, reject unsafe historical or
   * canonical occupants, and require positive absence before creating a new occupant.
   * Unlike planFresh this mutates lifecycle/startup state; an earlier preview grants
   * no authority to skip validation. Sibling seats are never included in the operation.
   */
  async launchFresh(input: {
    seatRef: string;
    fresh: boolean;
    reason: string;
    stop?: boolean;
    operator?: string | null;
    /** OF-32: "spec" (default) re-reads the rig's spec source; "stored" replays the context saved by the last successful launch. */
    startupFrom?: StartupFrom | undefined;
    /** OF-38: how a refused re-read names the stored escape: "flag" (default) for a caller that can pass `startupFrom`, "command" for one that cannot. */
    storedEscape?: StoredEscape;
    /** workspaces-o9o.7: what the stopped occupant took from this time on (ISO) goes to the fresh one. Absent: the moment this launch began, and
     *  only when it stops an occupant. */
    handOverSince?: string;
    /** workspaces-o9o.8: held relaunch checks the operator names to launch anyway ("lease", "children"). */
    despite?: readonly RelaunchCheckName[];
  }): Promise<LaunchFreshResult> {
    return this.launchFreshFrom(input, this.clock.now());
  }

  private async launchFreshFrom(input: Parameters<SeatLifecycleService["launchFresh"]>[0], launchBeganAt: string): Promise<LaunchFreshResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!input.fresh) {
      return {
        ok: false,
        code: "fresh_required",
        message: "Explicit fresh launch requires fresh=true (--fresh); no continuity mode is inferred.",
      };
    }
    let handOverInstant: string | undefined;
    if (input.handOverSince !== undefined) {
      const parsed = handOverSinceInstant(input.handOverSince);
      if (parsed === null) {
        return { ok: false, code: "invalid_hand_over_since", message: `--hand-over-since takes an ISO 8601 time with its zone, such as 2026-11-15T23:06:06Z (got "${input.handOverSince}").` };
      }
      handOverInstant = parsed;
    }
    const unknownDespite = (input.despite ?? []).filter((name) => !RELAUNCH_CHECK_NAMES.includes(name));
    if (unknownDespite.length > 0) {
      return { ok: false, code: "invalid_despite", message: `--despite takes ${RELAUNCH_CHECK_NAMES.join(" or ")} (got "${unknownDespite.join(", ")}").` };
    }
    const despite = input.despite ?? [];
    const resolved = this.resolveStartableSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) {
      return guard.lifecycle([resolved.nodeId], () => this.launchFreshFrom(input, launchBeganAt));
    }
    const prepared = await this.resolveFreshLaunch(resolved, input.seatRef, input.startupFrom, input.storedEscape);
    if ("code" in prepared) return prepared;
    const { seat, node, adapter, startup, canonicalSessionName, nodeLauncher, startupOrchestrator } = prepared;
    // workspaces-o9o.64: the seat's own relaunch-check settings, from its spec as it is now (read only when the daemon wires the checks).
    const seatSettings = this.relaunchCheckPort ? this.seatRelaunchSettings(seat, node) : { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS };
    // OF-69: the seat's folder is judged BEFORE anything is stopped. The launcher refuses an unusable folder too, but by
    // then the live occupant would already be gone, and the refusal would be for a launch that could never have happened.
    const cwdRefusal = this.seatCwdRefusal(seat.logicalId, node.cwd);
    if (cwdRefusal) return cwdRefusal;
    // Likewise the seat's own Claude home: the launcher would refuse a gone one only after the live occupant was stopped.
    const homeRefusal = this.claudeHomeRefusal(seat.logicalId, node.claudeConfigDir);
    if (homeRefusal) return homeRefusal;
    const launchPosture = this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
      ?? this.rigRepo.getRigPolicyProvenance(seat.rigId)?.launchPosture
      ?? "floor";
    const effectiveCodeMode = resolveEffectiveCodeMode({
      runtime: node.runtime,
      declared: node.codeMode,
      remoteControl: node.remoteControl,
      claudeConfigDir: node.claudeConfigDir,
      rigName: seat.rigName,
    });
    // workspaces-q0o2: occupant-independent, read-only runtime preflights (e.g. agy ambient-settings fences,
    // Claude rig-body guard / MCP trust, Codex profile / hc / MCP, Pi MCP / pi.skills, Stub runner entry)
    // run BEFORE --stop or stale-row clean, so a preflight-refusable launch leaves a live occupant running.
    const adapterPreflightRefusal = async (): Promise<LaunchFreshResult | null> => {
      if (!adapter.preflightFreshLaunch) return null;
      const preflight = await adapter.preflightFreshLaunch({
        nodeId: node.id,
        tmuxSession: canonicalSessionName,
        cwd: node.cwd ?? ".",
        model: node.model ?? undefined,
        effort: resolveSeatEffort(node).effective ?? undefined,
        ...(node.remoteControl ? { remoteControl: true } : {}),
        ...(node.chrome ? { chrome: true } : {}),
        ...(node.askInModal ? { askInModal: true } : {}),
        ...(effectiveCodeMode ? { codeMode: true } : {}),
        codexConfigProfile: node.codexConfigProfile ?? undefined,
        launchPosture,
      }, { name: canonicalSessionName });
      return preflight.ok
        ? null
        : { ok: false, code: "launch_failed", message: preflight.error, guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." };
    };
    // workspaces-xitf: and a Codex seat's own CODEX_HOME. The launcher refuses one it cannot make (o5hv), but only after the
    // live occupant was stopped, which left the seat down. Making it as the launch will refuses while the seat still runs.
    // It is judged after every refusal that does not depend on the home (no --stop, history, relaunch-check holds), so a launch
    // refused for those reasons writes no seat home and names its own reason, and before the stop or the stale-row clean.
    const codexHomeRefusal = async (): Promise<LaunchFreshResult | null> => {
      if (node.runtime !== "codex") return null;
      const codexHome = await nodeLauncher.prepareCodexSeatHome(seat.logicalId, canonicalSessionName);
      // The same code the launcher backstop below reports for these refusals; the message names the cause.
      return codexHome.ok ? null : { ok: false, code: "launch_failed", message: codexHome.message, guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." };
    };
    const withSourceWarnings = (warnings?: string[]) => {
      const all = [...startup.sourceWarnings, ...(warnings ?? [])];
      return all.length > 0 ? all : warnings;
    };
    const historyRefusal = await this.validateFreshHistory(resolved.nodeId, canonicalSessionName, input.seatRef);
    if (historyRefusal) return historyRefusal;
    const retiringRows = this.nonTerminalSessions(node.id);
    // SEAT-INV-3: snapshot live and detached rows before stop/clean transitions them to `exited`,
    // so supersedeForFreshLaunch retires every predecessor row through planFreshLaunch.
    const seatKeyId = seatId(seat.rigId, seat.logicalId);
    const preLaunchSuperseded = [...this.seats.freshLaunchSupersedable(seatKeyId)];
    const retiringTenure = this.sessionRecords.currentTenureOf(node.id);
    const retiringGeneration = retiringTenure?.generationUuid ?? null;

    let canonicalProbe = await this.probeLiveness(
      canonicalSessionName,
      "fresh launch refuses rather than overwrite a possibly-live canonical session",
    );
    // `rig seat stop` persists an exited row after killing its managed session.
    // When that was the last tmux session, tmux exits too, so the next classified
    // probe sees unavailable transport instead of positive absence. Reopen an
    // empty server only when the persisted state proves this seat's managed
    // occupant was deliberately stopped and no other managed row remains live.
    // The probe below still decides absence; a recreated session or failed
    // transport remains a refusal.
    if ("code" in canonicalProbe) {
      const latest = this.latestSession(node.id);
      const hasCurrentBinding = this.sessionRecords.bindingOf(node.id) !== null;
      const stoppedManagedOccupant = latest !== null
        && latest.sessionName === canonicalSessionName
        && latest.status === "exited"
        && latest.origin !== "claimed"
        && !hasCurrentBinding
        && this.nonTerminalSessions(node.id).length === 0;
      if (stoppedManagedOccupant) {
        try {
          const restored = await this.tmuxAdapter.startServer();
          if (restored.ok) {
            canonicalProbe = await this.probeLiveness(
              canonicalSessionName,
              "fresh launch refuses rather than overwrite a possibly-live canonical session",
            );
          }
        } catch {
          // Keep the original classified refusal when the transport cannot be
          // restored; never translate a failed start into absence.
        }
      }
    }
    if ("code" in canonicalProbe) return canonicalProbe;
    let stoppedOccupant = false;
    let relaunchChecks: RelaunchChecks | undefined;
    if (canonicalProbe.state === "present") {
      const currentSession = await this.validateFreshCollision(resolved, canonicalSessionName, input.stop === true);
      if ("code" in currentSession) return currentSession;
      // workspaces-o9o.8: the seat's own unfinished work is judged BEFORE its occupant is stopped (when the daemon wires the checks).
      relaunchChecks = this.relaunchCheckPort ? await this.relaunchChecks(this.relaunchCheckPort, canonicalSessionName, node.runtime ?? null, despite, true, seatSettings.settings) : undefined;
      const held = relaunchChecks ? heldRelaunchRefusal(relaunchChecks, canonicalSessionName) : null;
      if (held) return held;
      const preflightRefusal = await adapterPreflightRefusal();
      if (preflightRefusal) return preflightRefusal;
      const codexRefusal = await codexHomeRefusal();
      if (codexRefusal) return codexRefusal;
      const stopped = await this.stopManagedTmuxSeat(
        resolved,
        currentSession,
        input.reason,
        input.operator,
        false,
      );
      if (!stopped.ok) return stopped;
      stoppedOccupant = true;
      // Stopping the server's last session ends tmux's server, and every probe
      // below would then be transport_unavailable, never absence. Restore an
      // empty server (no session is invented; a no-op while the server is up)
      // so they get a positive answer. The classified probes still decide.
      await this.tmuxAdapter.startServer();
    } else if (this.relaunchCheckPort) {
      // workspaces-o9o.71: no live pane (the TUI's explicit fresh, a stopped seat), so nothing is stopped; but a lease the seat's work
      // still holds is still held. Judged before stale rows are cleaned or anything is started.
      relaunchChecks = await this.relaunchChecks(this.relaunchCheckPort, canonicalSessionName, node.runtime ?? null, despite, false, seatSettings.settings);
      const held = heldRelaunchRefusal(relaunchChecks, canonicalSessionName);
      if (held) return held;
    }
    if (!stoppedOccupant) {
      // No occupant was stopped (none was live): still judged before the stale-row clean and the launch.
      const preflightRefusal = await adapterPreflightRefusal();
      if (preflightRefusal) return preflightRefusal;
      const codexRefusal = await codexHomeRefusal();
      if (codexRefusal) return codexRefusal;
    }

    // Reuse clean's exhaustive, positive-absence gate for stale/history rows.
    const remaining = this.nonTerminalSessions(node.id);
    const binding = this.sessionRecords.bindingOf(node.id);
    if (remaining.length > 0 || binding !== null) {
      const cleaned = await this.cleanSeat({
        seatRef: canonicalSessionName,
        reason: input.reason,
        operator: input.operator,
      });
      if (!cleaned.ok) return cleaned;
    }

    // The stop/clean composition may have taken time; buy absence again at the
    // mutation boundary. NodeLauncher also refuses duplicate_session and never kills it.
    const finalProbe = await this.probeLiveness(
      canonicalSessionName,
      "fresh launch refuses rather than race a canonical-session collision",
    );
    if ("code" in finalProbe) return finalProbe;
    if (finalProbe.state === "present") {
      return {
        ok: false,
        code: "unmanaged_session_collision",
        message: `Canonical tmux session "${canonicalSessionName}" appeared before launch; refusing to overwrite it.`,
      };
    }

    // workspaces-o9o.7: the old session is gone, so nothing more can reach it or be recorded by it, and the new one has not started.
    const seatHandover = stoppedOccupant || input.handOverSince !== undefined ? this.retiringOccupantHandover(node.cwd, retiringTenure?.bootAt.text ?? null, seatSettings.settings) : { file: null };
    const handoverFile = seatHandover.file;
    const handOver = stoppedOccupant || handOverInstant !== undefined
      ? this.handOverFromRetiringOccupant(canonicalSessionName, handOverInstant, launchBeganAt, retiringGeneration, handoverFile,
        (since) => freshSeatLaunchCommand(seat.logicalId, rigAdviceHandle(this.rigRepo, seat.rigId, seat.rigName), input.startupFrom, { stop: true, handOverSince: since }))
      : undefined;
    const checkWarningList = [...(seatSettings.warning ? [seatSettings.warning] : []), ...(relaunchChecks ? checkWarnings(relaunchChecks) : []), ...(seatHandover.warning ? [seatHandover.warning] : [])];
    const withChecks = relaunchChecks ? { relaunchChecks } : {};
    const withHandOver = handOver ? { handOver } : {};

    // OF-32 N6: a re-read seat gets its release's skills as first launch does. The re-read already checked them before
    // any stop, so a failure here is a change in the cwd since then. Nothing has been launched, but an occupant this
    // launch stopped stays stopped: say so, and name the way back that does not reconcile skills.
    const skills = projectRereadSkills(this.seatStartupSource, startup);
    if (!skills.ok) {
      return {
        ok: false, ...withHandOver, code: "launch_failed",
        message: `${skills.message} No session was started.${stoppedOccupant ? " This launch had already stopped the seat's previous session, so the seat is not running now." : ""}`,
        guidance: `To start it on the startup files saved at its last successful launch, which leaves its skills as they are, run: ${freshSeatLaunchCommand(seat.logicalId, rigAdviceHandle(this.rigRepo, seat.rigId, seat.rigName), "stored")}.`,
      };
    }

    // SEAT-INV-3: retire live, detached, and just-stopped predecessor rows via SeatWriter/planFreshLaunch.
    const supersededOutcome = this.seatWriter.supersedeForFreshLaunch(seatKeyId, { alsoSupersede: preLaunchSuperseded });
    if (supersededOutcome.kind === "refused") {
      return { ok: false, ...withHandOver, code: "launch_failed", message: supersededOutcome.reason };
    }
    const supersededSessionIds = supersededOutcome.kind === "done" ? [...supersededOutcome.superseded] : [];
    this.occupantInvalidator?.invalidateRetiringOccupant({
      retiringSessionName: canonicalSessionName,
      successorSessionName: canonicalSessionName,
      ...(retiringGeneration ? { retiringGeneration } : {}),
    });

    const launch = await nodeLauncher.launchNode(seat.rigId, seat.logicalId, {
      sessionName: canonicalSessionName,
      cwd: node.cwd ?? undefined,
      occupantKind: "fresh",
    });
    if (!launch.ok) {
      // The launcher's own refusal about the folder keeps its code (it was checked before the stop, so this is the backstop).
      return { ok: false, ...withHandOver, code: launch.code === "seat_cwd_unusable" ? "seat_cwd_unusable" : "launch_failed", message: launch.message };
    }
    const observedGeneration = this.sessionRecords.currentTenureOf(node.id)?.generationUuid ?? null;
    const generation = observedGeneration && observedGeneration !== retiringGeneration
      ? observedGeneration
      : null;
    if (!generation) {
      const compensation = await this.compensateFailedFreshLaunch({
        seat,
        launch,
        supersededSessionIds,
        retiringGeneration,
        newGeneration: null,
        startupPolicyHash: startup.hash,
        model: node.model,
        effort: resolveSeatEffort(node).effective,
        reason: input.reason,
        operator: input.operator,
        errors: ["new occupant generation was not persisted"],
      });
      return compensation === "zero"
        ? { ok: false, ...withHandOver, code: "startup_failed", status: "failed", message: "Fresh launch could not persist a new occupant generation; the new session was rolled back." }
        : { ok: false, ...withHandOver, code: "attention_required", status: "attention_required", message: "Fresh launch could not persist a new occupant generation and the new process could not be confirmed stopped; the seat requires attention.", sessionName: canonicalSessionName, sessionId: launch.session.id };
    }
    this.activityOracle?.declareOccupantSwap(node.id, generation);

    const startupResult = await startupOrchestrator.startNode({
      rigId: seat.rigId,
      nodeId: node.id,
      sessionId: launch.session.id,
      binding: {
        ...launch.binding,
        cwd: node.cwd ?? ".",
        model: node.model ?? undefined,
        effort: resolveSeatEffort(node).effective ?? undefined,
        ...(node.remoteControl ? { remoteControl: true } : {}),
        ...(node.chrome ? { chrome: true } : {}),
        ...(node.askInModal ? { askInModal: true } : {}),
        codeMode: effectiveCodeMode,
        codexConfigProfile: node.codexConfigProfile ?? undefined,
        launchPosture,
      },
      adapter,
      plan: startup.plan,
      resolvedStartupFiles: startup.resolvedStartupFiles,
      startupActions: startup.startupActions,
      isRestore: false,
      includeDurableObligations: true,
      sessionName: canonicalSessionName,
      allowFreshFallback: false,
      deferStartupContextWrite: true,
    });

    // OF-32: the context (and, for a re-read, the agent provenance) is saved only once this launch has produced
    // an occupant, so a failed attempt leaves the saved context that `--startup-from stored` and restore replay
    // exactly as it was.
    let failed = !startupResult.ok && startupResult.startupStatus === "failed";
    let startupErrors = startupResult.ok ? [] : startupResult.errors;
    // workspaces-o9o.35: the launch pane's last lines (o9o.3, redacted), TRANSIENT: on the response only, never stored.
    const paneTailField = !startupResult.ok && startupResult.paneTail ? { paneTail: startupResult.paneTail } : {};
    if (!failed) {
      try {
        this.startupContext.record({
          nodeId: node.id, entries: startup.plan.entries, resolvedStartupFiles: startup.resolvedStartupFiles,
          startupActions: startup.startupActions, runtime: adapter.runtime,
          ...(startup.resolvedSpec ? { provenance: startup.resolvedSpec } : {}),
        });
      } catch (error) {
        failed = true;
        startupErrors = [`Startup context persistence failed: ${String(error)}`];
      }
    }

    if (failed) {
      const compensation = await this.compensateFailedFreshLaunch({
        seat,
        launch,
        supersededSessionIds,
        retiringGeneration,
        newGeneration: generation,
        startupPolicyHash: startup.hash,
        model: node.model,
        effort: resolveSeatEffort(node).effective,
        reason: input.reason,
        operator: input.operator,
        errors: startupErrors,
      });
      return compensation === "zero"
        ? {
            ok: false, ...withHandOver,
            code: "startup_failed",
            status: "failed",
            message: `Fresh startup failed and was rolled back to zero live session/binding: ${startupErrors.join("; ")}`,
            warnings: withSourceWarnings(startupResult.warnings),
            ...paneTailField,
          }
        : {
            ok: false, ...withHandOver,
            code: "attention_required",
            status: "attention_required",
            message: `Fresh startup failed and the new process could not be confirmed stopped; the seat requires attention: ${startupErrors.join("; ")}`,
            warnings: withSourceWarnings(startupResult.warnings),
            sessionName: canonicalSessionName,
            sessionId: launch.session.id,
            generation,
            ...paneTailField,
          };
    }

    const identity = await this.paneIdentity.rebindAndVerify({
      sessionRecords: this.sessionRecords,
      seatWriter: this.seatWriter,
      tmux: this.tmuxAdapter,
      seat: seatId(seat.rigId, seat.logicalId),
      nodeId: node.id,
      sessionName: canonicalSessionName,
      runtime: node.runtime,
      expectedResumeToken: this.sessionResumeToken(launch.session.id),
      listProcesses: this.listProcesses,
    });
    const attentionRequired = !startupResult.ok || !identity.ok;
    if (!identity.ok) this.seatWriter.markStartup(seatKeyId, "attention_required");

    // The launch moment is minted here, before the command's transaction opens (CoS 06:46Z), and stored as the base stored it (toISOString).
    const launchedAt = this.clock.now();
    const recorded = this.seatWriter.recordFreshLaunch(seatId(seat.rigId, seat.logicalId), {
      sessionId: launch.session.id,
      previousOccupant: retiringRows.at(-1)?.sessionName ?? null,
      launchedAt,
      // seat.fresh_launched without its native session id: the adapter reads it from the new row inside the transaction
      // (freshLaunchedEvent), as the base did.
      event: {
        type: "seat.fresh_launched",
        rigId: seat.rigId,
        nodeId: node.id,
        logicalId: seat.logicalId,
        sessionName: canonicalSessionName,
        sessionId: launch.session.id,
        supersededSessionIds,
        retiringGeneration,
        newGeneration: generation,
        model: node.model,
        effort: resolveSeatEffort(node).effective,
        startupPolicyHash: startup.hash,
        startupSource: startup.source.kind,
        ...(startup.source.kind === "spec" ? { specSource: startup.source.specSource } : {}),
        ...(startup.source.kind === "snapshot" ? { snapshotId: startup.source.snapshotId } : {}),
        reason: input.reason.trim(),
        operator: input.operator ?? null,
        ...(despite.length > 0 ? { despite: [...despite] } : {}),
        status: attentionRequired ? "attention_required" : "ready",
      },
      // workspaces-o9o.30: the seat's skills against its spec, as this launch found them (a drift, or an in-line launch
      // that clears a drift `rig seat status` shows); the adapter reads the shown drift inside the transaction.
      skills: { seat: { rigId: seat.rigId, nodeId: node.id, logicalId: seat.logicalId, sessionName: canonicalSessionName }, after: skillsAfterLaunch(startup) },
    });
    this.eventBus.notifySubscribers(recorded.launched);
    if (recorded.drift) this.eventBus.notifySubscribers(recorded.drift);

    if (attentionRequired) {
      return {
        ok: false, ...withHandOver,
        code: startupResult.ok ? "runtime_identity_unverified" : "attention_required",
        status: "attention_required",
        message: startupResult.ok
          ? `Fresh occupant started but runtime identity requires attention: ${identity.ok ? "unknown" : identity.detail}`
          : `Fresh occupant started but startup requires attention: ${startupResult.errors.join("; ")}`,
        sessionName: canonicalSessionName,
        sessionId: launch.session.id,
        generation,
        warnings: withSourceWarnings(startupResult.warnings),
        ...paneTailField,
      };
    }

    const handoverPointer = handoverFile ? this.sendHandoverPointer(canonicalSessionName, handoverFile.path, generation) : undefined;
    return {
      ok: true, ...withHandOver, ...withChecks,
      ...(handoverPointer ? { handoverPointer } : {}),
      seat,
      status: "ready",
      sessionName: canonicalSessionName,
      sessionId: launch.session.id,
      generation,
      model: node.model,
      effort: resolveSeatEffort(node).effective ?? undefined,
      startupPolicyHash: startup.hash,
      startupSource: startup.source,
      supersededSessionIds,
      warnings: withSourceWarnings([...(startupResult.warnings ?? []), ...checkWarningList]),
    };
  }

  /**
   * workspaces-o9o.8: `rig seat lease`. The seat's own work registers what it holds that others wait on (a UI test host, say) while its
   * process runs, and releases it when done; a fresh launch that would stop the seat's occupant refuses while it is held.
   */
  async seatLease(input: { seatRef: string; holder: string; pid?: number; reason?: string; release?: boolean }): Promise<SeatLeaseResult> {
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    if (!this.seatLeases) return { ok: false, code: "leases_unavailable", message: "This daemon has no seat lease record." };
    // The one key for a seat's leases: what restore and its plan read them by (seatLeaseName, relaunch-checks.ts).
    const seat = seatLeaseName(resolved.entry.rigName, resolved.entry.logicalId);
    if (input.release) {
      return this.seatLeases.release(seat, input.holder)
        ? { ok: true, seat, holder: input.holder, released: true }
        : { ok: false, code: "lease_not_found", message: `${seat} has no lease held by "${input.holder}".` };
    }
    const acquired = await this.seatLeases.acquire(seat, { holder: input.holder, pid: input.pid ?? Number.NaN, ...(input.reason ? { reason: input.reason } : {}) });
    return acquired.ok ? { ok: true, seat, holder: input.holder, lease: acquired.lease } : acquired;
  }

  /**
   * workspaces-o9o.64: the seat's relaunch-check settings, from the member field `relaunch_checks` of the rig's recorded spec source as it
   * is now, through the one trusted read of a seat's spec (the one set-mcp and apply-spec use). Nothing is stored. A seat whose rig records
   * no spec source, or whose spec does not declare it or the field, gets the defaults silently; a recorded source that cannot be read
   * gets the defaults and a warning that says why.
   */
  private seatRelaunchSettings(seat: SeatDescriptor, node: { cwd: string | null }): { settings: RelaunchCheckSettings; warning?: string } {
    const mcpTrust = this.mcpTrust;
    if (!mcpTrust) {
      // No spec source recorded: nothing to judge, the defaults apply and nothing warns. A recorded one cannot be judged without the trust reads.
      if (!this.rigRepo.getRigSpecSource(seat.rigId)) return { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS };
      return { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS, warning: "The seat's relaunch_checks could not be read, so the defaults apply: this daemon has no path trust configured" };
    }
    const read = readTrustedSeatSpec({
      specSource: this.rigRepo.getRigSpecSource(seat.rigId), rigName: seat.rigName, node: { logicalId: seat.logicalId, cwd: node.cwd },
      purpose: "relaunch checks", surgeMembers: true,
      trustedSpecRoots: mcpTrust.specRoots?.() ?? [],
      io: mcpTrust.io,
      recordedExactDepthRoot: mcpTrust.exactDepthRoot,
      ...(this.specHostSelector ? { hostSelector: this.specHostSelector() } : {}),
    });
    if (!read.ok) {
      return read.kind === "unrecorded" ? { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS }
        : { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS, warning: `The seat's relaunch_checks could not be read, so the defaults apply: ${read.message}` };
    }
    if (!read.member || !read.pod) return { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS };
    const parsed = relaunchCheckSettingsFrom(rawMemberOf(read.raw, read.pod.id, read.member.id)?.["relaunch_checks"], `${read.pod.id}.${read.member.id}`);
    // The trusted read validated the whole spec, so this is the same answer; kept as a guard, never a crash.
    return parsed.ok ? { settings: parsed.settings }
      : { settings: DEFAULT_RELAUNCH_CHECK_SETTINGS, warning: `The seat's relaunch_checks are malformed, so the defaults apply: ${parsed.errors.join("; ")}` };
  }

  /**
   * workspaces-o9o.93 (OccupantReplacementChecks): the relaunch checks for replacing this seat's LIVE occupant by another act, a handover's
   * successor in its pane. The same judgement a fresh launch that stops the occupant makes, with the seat's own settings (o9o.64).
   */
  async judgeReplacement(input: { seatRef: string; despite: readonly RelaunchCheckName[] }): Promise<{ checks: RelaunchChecks | null; warnings: string[] } | null> {
    if (!this.relaunchCheckPort) return null;
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return { checks: null, warnings: [`The relaunch checks were not run: ${resolved.message}`] };
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find((candidate) => candidate.id === seat.nodeId);
    if (!node) return { checks: null, warnings: [`The relaunch checks were not run: seat "${input.seatRef}" no longer exists.`] };
    const sessionName = deriveCanonicalFromEntry(resolved.entry) ?? deriveSessionName(seat.rigName, seat.logicalId);
    const seatSettings = this.seatRelaunchSettings(seat, node);
    const checks = await this.relaunchChecks(this.relaunchCheckPort, sessionName, node.runtime ?? null, input.despite, true, seatSettings.settings);
    return { checks, warnings: [...checkWarnings(checks), ...(seatSettings.warning ? [seatSettings.warning] : [])] };
  }

  /** workspaces-o9o.8: the leases and agent children of the seat whose live occupant is about to be stopped. */
  private async relaunchChecks(port: RelaunchCheckPort, sessionName: SessionName, runtime: string | null, despite: readonly RelaunchCheckName[], livePane: boolean,
    settings: RelaunchCheckSettings): Promise<RelaunchChecks> {
    const lease = judgeLeases(await readLeasesOnce(() => port.leases(sessionName)), despite);
    if (!livePane) return { lease, children: { verdict: "not_applicable", cause: "the seat has no live pane, so no agent is running" }, settings: settings.source };
    // The process table comes through the daemon's process-lister port, wired at the edge (o9o.8 finding 6).
    const lister = this.listProcesses;
    if (!lister) return { lease, children: { verdict: "unknown", cause: "this daemon has no process lister wired" }, settings: settings.source };
    let panePid: number | null = null;
    let processes: NativeProcessRow[] | null = null;
    try {
      panePid = await this.tmuxAdapter.getPanePid(sessionName);
      if (panePid !== null) processes = await lister();
    } catch {
      processes = null;
    }
    return { lease, children: judgeChildren(processes, panePid, despite, runtime, settings), settings: settings.source };
  }

  /** workspaces-o9o.8: the retiring occupant's own handover file, if it wrote one during its tenure. A folder that cannot be read warns and
   *  the launch goes on without it (o9o.8 finding 5). */
  private retiringOccupantHandover(cwd: string | null, tenureBootAt: string | null, settings: RelaunchCheckSettings): { file: { path: string; modifiedAt: string } | null; warning?: string } {
    if (!cwd || !this.relaunchCheckPort) return { file: null };
    const tenureStartedAt = tenureBootAt === null ? null : parseSqliteUtcMs(tenureBootAt);
    try {
      return retiringOccupantHandover(cwd, this.relaunchCheckPort,
        tenureStartedAt === null || !Number.isFinite(tenureStartedAt) ? null : new Date(tenureStartedAt).toISOString(), settings);
    } catch (err) {
      return { file: null, warning: `The seat's handover file could not be looked for in ${cwd}: ${(err as Error).message}. No handover was used; check it by hand.` };
    }
  }

  /** workspaces-o9o.8: tells the fresh occupant, and only it (its generation), where its predecessor's handover is. */
  private sendHandoverPointer(seat: string, path: string, generation: string): { path: string; sent: boolean; detail?: string } {
    const handOff = this.tmuxAdapter.messageHandOff;
    if (!handOff?.takes(seat)) {
      return { path, sent: false, detail: "the message pump does not serve this seat; the path is in this result" };
    }
    const accepted = handOff.accept({
      id: messageId(`handover-pointer-${generation.slice(0, 8)}`), seat, sender: "openrig", occupantGeneration: generation, messageClass: "content",
      body: `Your predecessor's handover is at ${path}. Read it before you start.`,
    });
    return accepted.kind === "accepted" ? { path, sent: true } : { path, sent: false, detail: `the message store answered ${accepted.kind}` };
  }

  /** workspaces-o9o.7: hands what the stopped occupant took, or may have taken, to the fresh one (MessageHandOff.handOverFromRetiringOccupant). */
  private handOverFromRetiringOccupant(seat: string, handOverSince: string | undefined, launchBeganAt: string, retiringGeneration: string | null,
    handoverFile: { path: string; modifiedAt: string } | null, relaunchCommand: (handOverSince: string) => string): LaunchHandOver {
    // workspaces-o9o.94: an operator's --hand-over-since wins, earlier or later than anything else: it is the operator's own check
    // time (release 5 on stu: an older HANDOVER.md beat a later --hand-over-since and re-delivered 144 two-day-old messages).
    // With none, the default is the earlier of the seat's handover file and the launch start (workspaces-o9o.8: what the old occupant
    // took after it last wrote its handover is not in that handover, so it goes to the fresh occupant).
    // workspaces-ulss: a file written more than a day before the launch is named, not used: a tenure can last days, and its window then
    // re-delivered days of messages.
    const fileBeyondReach = handoverFile !== null && handOverSince === undefined && handoverFileBeyondReach(handoverFile.modifiedAt, launchBeganAt);
    const defaults: { at: string; source: LaunchHandOver["sinceSource"] }[] = [
      { at: launchBeganAt, source: "launch_began" },
      ...(handoverFile && !fileBeyondReach ? [{ at: handoverFile.modifiedAt, source: "handover_file" as const }] : []),
    ];
    const chosen = handOverSince !== undefined
      ? { at: handOverSince, source: "hand_over_since" as const }
      : defaults.reduce((a, b) => (b.at < a.at ? b : a));
    const since = chosen.at;
    const base = { since, sinceSource: chosen.source, ...(handoverFile ? { handoverFile: handoverFile.path, handoverFileWrittenAt: handoverFile.modifiedAt } : {}) };
    const handOff = this.tmuxAdapter.messageHandOff;
    if (!handOff) return { ...base, carried: [], reissued: [], notHandedOver: [], skipped: "the message pump is off (transport.message_pump), so nothing here tracks what the old occupant took" };
    // Counted before the hand-over, which carries only from `since`: the file's window as the old occupant left it.
    const staleHandoverFile = fileBeyondReach
      ? { staleHandoverFile: { path: handoverFile.path, writtenAt: handoverFile.modifiedAt, wouldCarry: handOff.countHandOverSince(seat, handoverFile.modifiedAt), command: relaunchCommand(handoverFile.modifiedAt) } }
      : {};
    const handed = handOff.handOverFromRetiringOccupant(seat, since, (retiringGeneration ?? "unknown").slice(0, 8));
    return { ...base, carried: handed.carried.map((c) => ({ id: c.id, original: c.original, gateRecordedAt: c.gateRecordedAt.text })), reissued: [...handed.reissued], notHandedOver: [...handed.notHandedOver], ...staleHandoverFile };
  }

  /**
   * OPR.0.7.0.5 — restart one Codex seat in place so it reads its home's current account: same conversation,
   * same pane, the settings it is running with now. `plan` runs every gate read-only. Activity (mid-turn,
   * needs input) and child processes are reported for the operator to judge, not refused. Identity, typing
   * guard, adopted sessions, unreadable tmux and settings drift are named refusals before any signal.
   */
  async restartInPlace(input: { seatRef: string; reason?: string; plan?: boolean; operator?: string | null }): Promise<RestartInPlaceResult> {
    if (!input.plan) {
      const required = this.requireReason(input.reason ?? "");
      if (required) return required;
    }
    const resolved = this.resolveStartableSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const prepared = this.inPlaceRestarter();
    if ("code" in prepared) return prepared;
    if (input.plan) {
      const target = await this.inPlaceTarget(resolved, input.seatRef);
      return "code" in target ? target : prepared.plan(target);
    }
    // Recorded before waiting for the lease: a restart that ran meanwhile refuses this one (no repeat
    // on a slow reply).
    const seenStartedSeq = prepared.latestStartedSeq(resolved.nodeId);
    const run = async (): Promise<RestartInPlaceResult> => {
      const target = await this.inPlaceTarget(resolved, input.seatRef);
      if ("code" in target) return target;
      return prepared.execute(target, { reason: input.reason ?? "", operator: input.operator ?? null, seenStartedSeq });
    };
    const guard = this.tmuxAdapter.deliveryGuard;
    return guard && !guard.ownsLifecycle(resolved.nodeId) ? guard.lifecycle([resolved.nodeId], run) : run();
  }

  /** `--verify`: report `moved` only with a completed tool turn since the restart and account-specific evidence. */
  async verifyRestartInPlace(input: { seatRef: string; expectAccount?: string | null }): Promise<VerifyRestartInPlaceResult> {
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const prepared = this.inPlaceRestarter();
    if ("code" in prepared) return prepared;
    const target = await this.inPlaceTarget(resolved, input.seatRef);
    return "code" in target ? target : prepared.verify(target, { expectAccount: input.expectAccount ?? null });
  }

  private inPlaceRestarter(): CodexInPlaceRestart | SeatRefusal {
    const adapter = this.runtimeAdapters["codex"];
    if (!isInPlaceCodexLauncher(adapter)) {
      return { ok: false, code: "runtime_adapter_missing", message: "The Codex runtime adapter with in-place resume is unavailable in this daemon." };
    }
    const activity = this.activityOracle?.getSeatState ? this.activityOracle as { getSeatState(nodeId: NodeId): ArbitratedSeatState | null } : null;
    return this.inPlaceRestart.restarter({
      host: this.host,
      sessionRecords: this.sessionRecords, seatWriter: this.seatWriter, eventBus: this.eventBus, tmux: this.tmuxAdapter,
      codex: adapter, activity, ...(this.activityStore ? { activityStore: this.activityStore } : {}), listProcesses: this.listProcesses, resolveHomeDirByPid: this.resolveHomeDirByPid,
      io: this.inPlaceRestartIo, timing: this.inPlaceRestartTiming, daemonStartedAt: this.inPlaceRestartDaemonStartedAt, clock: this.clock,
    });
  }

  /** The shared seat refusals, then the binding the relaunch is built from (the handover's posture rules). */
  private async inPlaceTarget(resolved: ResolvedSeat, seatRef: string): Promise<InPlaceRestartTarget | SeatRefusal> {
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find((candidate) => candidate.id === seat.nodeId);
    if (!node) return { ok: false, code: "seat_not_found", message: `Seat "${seatRef}" no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    if (node.runtime !== "codex") {
      return { ok: false, code: "not_codex", message: `Seat "${seatRef}" runs ${node.runtime ?? "an unknown runtime"}; in-place restart supports Codex seats only.` };
    }
    const preference = this.tmuxAdapter.deliveryGuard?.preference(node.id);
    if (preference?.effective || preference?.desired) {
      return { ok: false, code: "typing_guard_enabled", message: "Typing protection blocks lifecycle operations for this seat; nothing was restarted." };
    }
    const session = this.latestSession(node.id);
    if (!session || isInactiveSessionStatus(session.status)) {
      return { ok: false, code: "no_session", message: `Seat "${seatRef}" has no live managed session to restart (checked: latest sessions row).` };
    }
    if (session.origin === "claimed") {
      return { ok: false, code: "claimed_session", message: `Session "${session.sessionName}" was adopted (origin=claimed), not launched by OpenRig; in-place restart refuses it.`,
        guidance: unclaimGuidance() };
    }
    const probed = await this.probeLiveness(session.sessionName, "in-place restart refuses rather than act on an unknown session");
    if ("code" in probed) return probed;
    if (probed.state === "absent") {
      return { ok: false, code: "session_not_live", message: `Session "${session.sessionName}" is absent in tmux; there is nothing to restart in place.` };
    }
    const binding = this.sessionRecords.bindingOf(node.id);
    if (!binding?.tmuxSession || binding.tmuxSession !== session.sessionName || !registeredPaneOf(binding)) {
      return { ok: false, code: "session_not_live", message: `Seat "${seatRef}" has no bound tmux pane for session "${session.sessionName}".` };
    }
    let permissionOverride: ReturnType<SeatReader["permissionLaunchOverride"]>;
    try {
      permissionOverride = this.seats.permissionLaunchOverride(seatId(seat.rigId, seat.logicalId), "codex");
    } catch (error) {
      return { ok: false, code: "permission_selection_refused", message: `Permission selection: ${(error as Error).message}` };
    }
    const launchPosture = permissionOverride.launchPosture
      ?? this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
      ?? this.rigRepo.getRigPolicyProvenance(seat.rigId)?.launchPosture
      ?? "floor";
    // OPR.0.7.0.7: an in-place restart is a managed continuation, so it relaunches with the seat's saved effort.
    // workspaces-siv6.5: stamp the current occupant tenure's launchGeneration so restarted Codex exports
    // the live OPENRIG_OCCUPANT_GENERATION instead of inheriting a stale prior-generation env var.
    const savedEffort = resolveSeatEffort(node);
    const launchGeneration = this.sessionRecords.currentTenureOf(node.id)?.generationUuid;
    // workspaces-vf4pb.1: in-place restart continues the live conversation, so it must carry that
    // session's recorded Code Mode instead of dropping -c mcp_servers.openrig_code_mode=... on relaunch.
    const sessionCodeMode = this.sessionRecords.sessionCodeModeOf(session.id);
    // workspaces-2cmxa / review-284 F1: a Codex conversation recorded off is pinned off, whatever the seat declares now.
    const codeModePin = resolveCodeModeLaunchPin({ runtime: node.runtime, runs: sessionCodeMode });
    return {
      seat, sessionId: session.id, sessionName: session.sessionName,
      saved: { model: node.model ?? null, effort: savedEffort.effective, codexConfigProfile: node.codexConfigProfile ?? null, effortSource: savedEffort.source },
      binding: {
        ...binding, cwd: node.cwd ?? ".",
        ...(launchGeneration ? { launchGeneration } : {}),
        ...(node.model ? { model: node.model } : {}),
        ...(savedEffort.effective ? { effort: savedEffort.effective } : {}),
        ...(node.codexConfigProfile ? { codexConfigProfile: node.codexConfigProfile } : {}),
        ...(codeModePin !== undefined ? { codeMode: codeModePin } : {}),
        launchPosture, kernelAuthority: permissionOverride.kernelAuthority, teamPermissionDefault: permissionOverride.teamPermissionDefault,
        nonInterruptive: this.rigRepo.getRigNonInterruptive(seat.rigId),
      },
    };
  }

  // -- shared internals --

  private async stopManagedTmuxSeat(
    resolved: ResolvedSeat,
    session: LatestSessionRow,
    reason: string,
    operator: string | null | undefined,
    recordStopIntent: boolean,
  ): Promise<StopSeatResult> {
    const seat = this.describe(resolved);
    const kill = await this.tmuxAdapter.killSession(session.sessionName);
    if (!kill.ok && kill.code !== "session_not_found") {
      return {
        ok: false,
        code: "terminal_probe_failed",
        message: `tmux kill-session for "${session.sessionName}" failed: ${kill.message}`,
      };
    }
    // Stopped on purpose only when the stop was asked for and the kill confirmed; an internal replacement stop or an unconfirmed kill still exits.
    const persisted: PersistedEvent = this.seatWriter.recordManagedStop(seatId(seat.rigId, seat.logicalId), session.id, (recordStopIntent && kill.ok), {
      type: "session.stopped",
      rigId: seat.rigId,
      nodeId: seat.nodeId,
      sessionName: session.sessionName,
      reason: reason.trim(),
      operator: operator ?? null,
    });
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(resolved.nodeId);
    this.eventBus.notifySubscribers(persisted);
    return { ok: true, seat, sessionName: session.sessionName, sessionId: session.id, latestSessionStopped: true, olderSessionsEnded: [] };
  }

  private nonTerminalSessions(nodeId: NodeId): LatestSessionRow[] {
    return this.sessionRecords.sessionsOfSeat(nodeId, "creation").filter((row) => !isInactiveSessionStatus(row.status));
  }

  private sessionResumeToken(sessionId: string): string | null {
    const token = this.sessionRecords.resumeTokenOf(sessionId)?.trim();
    return token !== undefined && token.length > 0 ? token : null;
  }

  private readStartupContext(nodeId: NodeId, cwd: string) {
    return readStoredStartupContext(this.startupRecords, nodeId, cwd, this.claudeHomeRead?.exists);
  }

  private async compensateFailedFreshLaunch(input: {
    seat: SeatDescriptor;
    launch: Extract<Awaited<ReturnType<NodeLauncher["launchNode"]>>, { ok: true }>;
    supersededSessionIds: string[];
    retiringGeneration: string | null;
    newGeneration: string | null;
    startupPolicyHash: string;
    model: string | null;
    effort?: string | null;
    reason: string;
    operator?: string | null | undefined;
    errors: string[];
  }): Promise<"zero" | "attention"> {
    const kill = await this.tmuxAdapter.killSession(input.launch.sessionName);
    const stopped = kill.ok || kill.code === "session_not_found";
    const errors = stopped
      ? input.errors
      : [...input.errors, `tmux kill-session failed: ${kill.message}`];
    const persisted: PersistedEvent = this.seatWriter.recordFailedFreshLaunch(seatId(input.seat.rigId, input.seat.logicalId), input.launch.session.id, stopped ? "stopped" : "attention", {
        type: "seat.fresh_launch_failed",
        rigId: input.seat.rigId,
        nodeId: input.seat.nodeId,
        logicalId: input.seat.logicalId,
        sessionName: input.launch.sessionName,
        sessionId: input.launch.session.id,
        supersededSessionIds: input.supersededSessionIds,
        retiringGeneration: input.retiringGeneration,
        newGeneration: input.newGeneration,
        model: input.model,
        effort: input.effort ?? null,
        startupPolicyHash: input.startupPolicyHash,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
        errors,
      });
    this.eventBus.notifySubscribers(persisted);
    return stopped ? "zero" : "attention";
  }

  /**
   * The ONE liveness read both mutating verbs share (fix r1, row 9baac99f):
   * the CLASSIFIED probeSession, never the collapsed hasSession view.
   *   present / absent        → returned for the verb to act on (absent is
   *                             POSITIVE tmux evidence, per OPR.0.5.4.2).
   *   transport_unavailable   → an INDETERMINATE refusal: session existence was
   *                             NOT determined, so neither verb may act — and the
   *                             refusal never routes the operator to a
   *                             destructive verb.
   *   unexpected probe throw  → the same indeterminate refusal (fail closed).
   */
  private async probeLiveness(
    sessionName: SessionName,
    refusalConsequence: string,
  ): Promise<{ state: "present" | "absent" } | SeatRefusal> {
    let probe: SessionPresence;
    try {
      probe = await this.tmuxAdapter.probeSession(sessionName);
    } catch (err) {
      return {
        ok: false,
        code: "terminal_probe_failed",
        message: `tmux liveness probe for "${sessionName}" failed (${err instanceof Error ? err.message : String(err)}) — liveness is INDETERMINATE, so ${refusalConsequence}.`,
      };
    }
    if (probe.state === "transport_unavailable") {
      return {
        ok: false,
        code: "terminal_probe_failed",
        message: `tmux transport unavailable probing "${sessionName}" (${probe.cause}) — session existence was NOT determined (checked: classified tmux probe), so ${refusalConsequence}. Retry when the tmux transport is back.`,
      };
    }
    return { state: probe.state };
  }

  private requireReason(reason: string): SeatRefusal | null {
    if (!trimmedOrEmpty(reason)) {
      return { ok: false, code: "missing_reason", message: "An audit reason is required (--reason)." };
    }
    return null;
  }

  private describe(resolved: ResolvedSeat): SeatDescriptor {
    return {
      rigId: resolved.entry.rigId,
      rigName: resolved.entry.rigName,
      logicalId: resolved.entry.logicalId,
      nodeId: resolved.nodeId,
    };
  }

  private latestSession(nodeId: NodeId): LatestSessionRow | null {
    return this.sessionRecords.latestSessionOf(nodeId);
  }

  /** The ONE resolution path, mirroring SeatStatusService.findMatches semantics
   *  (seat-status-service.ts) so every seat verb resolves identically: a canonical
   *  `name@rig` ref scopes to that rig's inventory; a bare ref scans all rigs;
   *  matches are by canonicalSessionName or logicalId; >1 match is a listed
   *  ambiguity, never a pick. */
  /**
   * workspaces-43k2.19: a seat to START (plan or launch fresh, continue a fresh startup, restart in place): every seat verb that
   * starts a runtime resolves through here. An archived rig runs nothing (archived-rig.ts), so
   * the rule decides on the resolved seat's rig, not only the inventory's archive filter; and a seat ref whose rig part names only
   * archived rigs is refused as rig_archived rather than seat_not_found.
   */
  private resolveStartableSeat(seatRef: string): ResolvedSeat | SeatRefusal {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved && resolved.code !== "seat_not_found") return resolved;
    const rawSeatRef: unknown = seatRef;
    const archived = startableSeatRefusal(this.rigRepo, typeof rawSeatRef === "string" ? rawSeatRef : "", "code" in resolved ? null : resolved.entry.rigId);
    return archived ? { ok: false, code: archived.code, message: archived.message, previewMessage: archived.message } : resolved;
  }

  private resolveSeat(seatRef: string): ResolvedSeat | SeatRefusal {
    const ref = trimmedOrEmpty(seatRef);
    if (!ref) {
      return { ok: false, code: "seat_ref_required", message: "seat reference is required", guidance: SEAT_LOOKUP_GUIDANCE };
    }

    let matches = this.findMatches(ref);
    // Same-name rig history only: matches across differently named rigs stay ambiguous.
    if (matches.length > 1 && new Set(matches.map((m) => m.rigName)).size === 1) {
      const running = matches.filter((m) => m.sessionStatus === "running");
      if (running.length === 1) matches = running;
    }
    const [entry] = matches;
    if (!entry) {
      return {
        ok: false,
        code: "seat_not_found",
        message: `Seat "${ref}" not found (checked: canonical session names and logical ids across ${parseSessionName(ref).kind === "canonical" ? "the named rig" : "all rigs"}).`,
        guidance: SEAT_LOOKUP_GUIDANCE,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "seat_ambiguous",
        message: `Seat "${ref}" matched multiple nodes`,
        guidance: SEAT_LOOKUP_GUIDANCE,
        matches: matches.map((match) => ({
          rig_name: match.rigName,
          logical_id: match.logicalId,
          current_occupant: match.canonicalSessionName,
        })),
      };
    }

    // The node row at the matched position NOW, through the inventory's port (workspaces-pocg.9.25b1): read at this point, as the base did,
    // so a seat deleted since the inventory read is refused and one recreated there resolves to its new row.
    const nodeId = this.inventory.nodeIdOf(entry.rigId, entry.logicalId);
    if (!nodeId) {
      return { ok: false, code: "seat_not_found", message: `Seat "${ref}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    }
    return { entry, nodeId };
  }

  private findMatches(ref: string): NodeInventoryEntry[] {
    const parsed = parseSessionName(ref);
    if (parsed.kind === "canonical") {
      const localRef = parsed.member;
      // OF-135: a rig id first, then a name; an id ref is matched as `<member>@<that rig's name>` (see seatRefRigs).
      return seatRefRigs(this.rigRepo, parsed.rig).flatMap((rig) => {
        const asNamed = `${localRef}@${rig.name}`;
        return this.inventory.ofRig(rig.id).filter((entry) =>
          entry.canonicalSessionName === asNamed
          || deriveCanonicalFromEntry(entry) === asNamed
          || entry.logicalId === localRef,
        );
      });
    }
    return this.rigRepo.listRigs().flatMap((rig) =>
      this.inventory.ofRig(rig.id).filter((entry) =>
        entry.canonicalSessionName === ref || entry.logicalId === ref,
      ),
    );
  }
}

/** One line naming where the four values agree, and where they can't be seen. */
function effortSummary(saved: EffortResolution, emitted: EffortReport["emitted"], observed: EffortReport["observed"]): string {
  const savedText = saved.effective ? `${saved.effective} (${saved.source === "seat_choice" ? "seat choice" : "authored"})` : "no flag (the runtime's own default)";
  if (emitted.state !== "observed") return `Saved: ${savedText}. Launch: unknown (${emitted.detail}) Native effort: NOT VERIFIED.`;
  const launch = emitted.value ?? "no flag";
  const launchNote = emitted.matchesSaved ? "" : " This differs from the saved value: it applies at the seat's next managed continuation.";
  if (observed.state !== "observed") return `Saved: ${savedText}. Launch sent: ${launch}.${launchNote} Native effort: NOT VERIFIED (${observed.detail})`;
  const sent = observed.matchesEmitted === false
    ? `${observed.value}, not the ${launch} the launch sent (changed or overridden inside the session)`
    : observed.value;
  const verdict = observed.outcome === "accepted" ? "accepted by the service for that turn"
    : observed.outcome === "rejected" ? `REJECTED (${observed.detail})`
    : observed.outcome === "failed" || observed.outcome === "interrupted" ? observed.detail.replace(/\.$/, "")
    : observed.outcome === "pending" ? "its turn hasn't finished, so not yet known whether it was taken"
    : "applied level NOT VERIFIED (whether this is after any model fallback isn't shown)";
  return `Saved: ${savedText}. Launch sent: ${launch}.${launchNote} The session sent ${sent} with its latest turn (${observed.source}, ${observed.at}): ${verdict}.`;
}
