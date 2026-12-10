import type { Binding } from "./types.js";
import type { AgentActivity } from "./agent-activity.js";
import type { ProjectionPlan } from "./projection-planner.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

// -- Bridge type: NodeBinding extends Binding with cwd --
// Interim repo type. The current repo only has Binding in types.ts.
// The startup orchestrator (AS-T07) constructs NodeBinding from Binding + node.cwd.

export interface NodeBinding extends Binding {
  cwd: string;
  model?: string | undefined;
  effort?: string | undefined;
  /** The seat declared `remote_control: true` (nodes.remote_control): every claude launch of it carries
   *  `--remote-control <session name>` (claude-code only; absent/false = command unchanged). */
  remoteControl?: boolean;
  /** Claude in Chrome is enabled for this seat. */
  chrome?: boolean;
  /** The seat declared `ask_in_modal: true` (nodes.ask_in_modal): every claude launch of it carries the ask-in-modal Stop hook
   *  in its one `--settings` (claude-code only; never on a kernel-authority launch; absent/false = settings unchanged). */
  askInModal?: boolean | undefined;
  /** The seat declared `code_mode: true` (nodes.code_mode): every claude launch of it sets CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1
   *  and pre-answers Code Mode's one-time picker (claude-code only; absent/false = launch unchanged). */
  codeMode?: boolean;
  codexConfigProfile?: string | undefined;
  /** OPR.0.4.8.3 Seam B: the seat's RESOLVED launch posture from its permission_policy
   * attachment (member > rig precedence, resolved by the core resolver at materialize /
   * restore). Absent = no policy attached → the env-driven floor/YOLO decision stands.
   * Present = authoritative for this seat (overrides the env read in BOTH directions). */
  launchPosture?: "floor" | "full_bypass" | "auto" | undefined;
  /** Explicit Claude native mode; checked against the bound managed executable. */
  permissionMode?: string | undefined;
  /** Persisted rig opt-in to per-launch warning acceptance, only at full_bypass. */
  nonInterruptive?: boolean | undefined;
  /** Launch-only operational default, derived from the persisted kernel rig and explicit selections. */
  kernelAuthority?: boolean | undefined;
  /** Derived at launch only when no authored policy, seat choice or native profile applies. */
  teamPermissionDefault?: boolean | undefined;
  /** Reserved successor generation; current tenure remains the input fence until commit. */
  launchGeneration?: string | undefined;
  /** #25: the rig's `managed_blocks.claude-code` file. Absent = CLAUDE.md. Only the Claude adapter reads it. */
  claudeManagedBlockFile?: import("./managed-blocks.js").ClaudeManagedBlockFile;
  /** #64: the rig's `managed_blocks.codex` destination (`AGENTS.md` or `seat_home`). Absent = AGENTS.md. */
  codexManagedBlockDestination?: import("./managed-blocks.js").AgentsManagedBlockDestination;
  /** #64: the rig's `managed_blocks.pi` destination (`AGENTS.md` or `seat_home`). Absent = AGENTS.md. */
  piManagedBlockDestination?: import("./managed-blocks.js").AgentsManagedBlockDestination;
}

// -- Resolved startup file with source-root provenance --

export interface ResolvedStartupFile {
  /** Explicit per-seat role orientation; never inferred from the filename. */
  orientation?: "role";
  path: string;
  absolutePath: string;
  ownerRoot: string;
  deliveryHint: "auto" | "guidance_merge" | "skill_install" | "send_text";
  required: boolean;
  appliesOn: ("fresh_start" | "restore")[];
  /** Optional discriminator; startup artifacts are files only. */
  kind?: "file" | undefined;
  /** Read this file through the shared guarded reader (culture-file-guard.ts readGuardedStartupFileWith; the adapters call adapters/node-guarded-file-reader.ts readGuardedStartupFile):
   *  regular file, one link, size cap, one descriptor. Set on the rig culture overlay. */
  guardedRead?: boolean;
}

// -- Adapter result types --

export interface InstalledResource {
  effectiveId: string;
  category: string;
  installedPath: string;
}

export interface ProjectionResult {
  warnings?: string[];
  projected: string[];
  skipped: string[];
  failed: Array<{ effectiveId: string; error: string }>;
}

export interface StartupDeliveryResult {
  warnings?: string[];
  delivered: number;
  failed: Array<{ path: string; error: string }>;
  /** Digest the role bytes already read by the adapter, only after delivery succeeds. */
  deliveredFiles?: Array<{ absolutePath: string; realPath: string; digest: string }>;
  /** Every role actually delivered, including roles for which byte evidence was unavailable. */
  deliveredRoleFiles?: string[];
}

export interface ReadinessResult {
  ready: boolean;
  reason?: string;
  code?: string;
}

export const ATTENTION_REQUIRED_READINESS_CODES: Set<string> = new Set([
  "claude_chrome_intro",
  "trust_gate",
  "hook_trust_gate",
  "update_gate",
  "login_required",
  "mcp_gate",
  "bypass_consent_gate",
  // Codex auth refusal (stored OAuth token can no longer be refreshed).
  // Defensive: row 6's verifyResumeLaunch patch propagates attention_required
  // through the launch path so the readiness fallback shouldn't see this code,
  // but adding it here keeps the two paths semantically aligned.
  "codex_auth_refusal",
  "codex_client_incompatible",
]);

export function isAttentionRequiredReadinessCode(code: string | undefined): boolean {
  return !!code && ATTENTION_REQUIRED_READINESS_CODES.has(code);
}

// -- Harness launch result --

export type HarnessLaunchRecovery = "retry_fresh" | "attention_required";

// `launchedProcess` (Claude resume launches): the first process the launch's own readiness check
// pinned as the one it started, kept even when a later sample saw it replaced (#1077).
export type HarnessLaunchResult =
  | { ok: true; resumeToken?: string | undefined; resumeType?: string | undefined; appliedLaunch?: import("./permission-drift.js").AppliedLaunchObservation;
    launchedProcess?: import("./native-process-lineage.js").ClaudeLaunchedProcess;
    /** Observations that did not stop the launch and the operator should see (workspaces-o9o.123: a Code Mode answer not written). */
    warnings?: string[] }
  // `evidence` carries the last-N pane lines for `attention_required` outcomes
  // so the failure can flow honest evidence through to RestoreNodeResult's
  // attentionEvidence field. Omitted for non-attention recoveries.
  // `missingConversation` is set only when the runtime itself reported that the requested
  // conversation doesn't exist; other `retry_fresh` failures (such as a pane back at its shell)
  // leave it unset.
  | { ok: false; error: string; recovery?: HarnessLaunchRecovery; evidence?: string; missingConversation?: true;
    launchedProcess?: import("./native-process-lineage.js").ClaudeLaunchedProcess;
    /** workspaces-o9o.3: the pane's last lines (redacted), TRANSIENT: carried to responses only, never into `error` or any
     *  stored record. */
    paneTail?: string };

// -- Shared concrete-hint resolver --

/**
 * Resolve 'auto' delivery hint to a concrete hint.
 * Single source of truth — used by both the startup partition and adapter delivery.
 * Rules match existing adapter logic byte-for-byte.
 */
export function resolveConcreteHint(
  path: string,
  content: string,
): "guidance_merge" | "skill_install" | "send_text" {
  if (path.endsWith("SKILL.md") || content.startsWith("# SKILL")) return "skill_install";
  if (path.endsWith(".md")) return "guidance_merge";
  return "send_text";
}

/** A send_text file reached an adapter with no send: only the orchestrator's pre-launch call has none, and it passes no send_text file. */
export const NO_STARTUP_SEND = "startup text has no send: it cannot be typed before the harness is up";

// -- Runtime adapter contract --

/** OF-148: the `reason` of the needs_input a runner adapter answers while its pane editor holds a bracketed paste whose
 *  closing marker never arrived. The transport words the refusal's remedy from it. */
export const RUNNER_PASTE_OPEN_REASON = "paste_open";

/** OF-153: the `reason` of the needs_input a runner adapter answers while its pane editor line holds text from a lost
 *  paste that was recovered but not cleared. A send now would be appended to that text and submitted with it. */
export const RUNNER_PASTE_LEFTOVER_REASON = "paste_leftover";

/** workspaces-d7l: the `reason` of the unknown a Pi or OMP adapter answers while the seat holds its launch's pending record: the runner this
 *  launch typed has not started reading its input, so text sent now would arrive split from its marker. A runner seam failure: it refuses. */
export const RUNNER_STARTING_REASON = "runner_starting";

/** What `RuntimeAdapter.sendReadiness` is asked about. Identity only: a runner's readiness is a
 *  file the runner writes, found by session name. */
export interface RunnerReadinessTarget {
  sessionName: string;
  nodeId: NodeId | null;
}

/** What SessionTransport consults for a runner-hosted seat's send readiness (review N3 seam guard). The
 *  transport asks, and believes, ONLY a runtime in `runtimes`: a runtime whose adapter declares
 *  `sendReadiness` (today: pi and omp). A mis-wired source can therefore never touch claude-code, codex,
 *  terminal or stub. Build it with `runnerSendReadinessFromAdapters`, never by hand. */
export interface RunnerSendReadinessSource {
  readonly runtimes: ReadonlySet<string>;
  ask(target: RunnerReadinessTarget & { runtime: string }): Promise<import("./agent-activity.js").AgentActivity | null>;
}

/** The only constructor L2a should use for SessionTransport's `runnerSendReadiness` dep: one entry per
 *  adapter-map key whose adapter declares `sendReadiness`, and nothing else. */
export function runnerSendReadinessFromAdapters(
  adapters: Readonly<Record<string, Pick<RuntimeAdapter, "sendReadiness"> | undefined>>,
): RunnerSendReadinessSource {
  const declared = new Map<string, NonNullable<RuntimeAdapter["sendReadiness"]>>();
  for (const [runtime, adapter] of Object.entries(adapters)) {
    const fn = adapter?.sendReadiness;
    if (typeof fn === "function") declared.set(runtime, fn.bind(adapter));
  }
  return {
    runtimes: new Set(declared.keys()),
    ask: async (target) => {
      const fn = declared.get(target.runtime);
      return fn ? fn({ sessionName: target.sessionName, nodeId: target.nodeId }) : null;
    },
  };
}

/** A parsed framed input composer from a runtime's pane capture (runtime-agnostic domain value). */
export interface PaneComposerFrame {
  /** Prompt text inside the composer frame (prompt line and any continuation lines). */
  readonly text: string;
  /** True when the composer holds non-whitespace user draft text. */
  readonly hasDraft: boolean;
}

/** Runtime-dispatched composer parser port: asks ONLY runtimes whose adapter declares `parsePaneComposer`.
 *  Build it with `paneComposerParsersFromAdapters`, never by hand. */
export interface RuntimePaneComposerParsers {
  readonly runtimes: ReadonlySet<string>;
  parse(runtime: string | null | undefined, paneContent: string): PaneComposerFrame | null;
}

/** Build the runtime-dispatched composer parser source from the daemon's adapter map: one entry per
 *  adapter-map key whose adapter declares `parsePaneComposer`, and nothing else. */
export function paneComposerParsersFromAdapters(
  adapters: Readonly<Record<string, Pick<RuntimeAdapter, "parsePaneComposer"> | undefined>>,
): RuntimePaneComposerParsers {
  const declared = new Map<string, NonNullable<RuntimeAdapter["parsePaneComposer"]>>();
  for (const [runtime, adapter] of Object.entries(adapters)) {
    const fn = adapter?.parsePaneComposer;
    if (typeof fn === "function") declared.set(runtime, fn.bind(adapter));
  }
  return {
    runtimes: new Set(declared.keys()),
    parse(runtime, paneContent) {
      if (!runtime) return null;
      const fn = declared.get(runtime);
      return fn ? fn(paneContent) : null;
    },
  };
}

/** The runtimes whose adapter declares `freshStart: "unsupported"`, for the decisions that run without an
 *  adapter map (restore-seat-gates' remedy text). The adapter's declaration is the authority; a startup pin checks
 *  this set equals the adapter map's "unsupported" keys, so the two cannot drift. */
export const RUNTIMES_WITHOUT_FRESH_START: ReadonlySet<string> = new Set();

/** How an adapter's optional `freshStart` reads when absent: supported, every runtime's behaviour today. */
export function adapterFreshStart(adapter: Pick<RuntimeAdapter, "freshStart"> | null | undefined): "supported" | "unsupported" {
  return adapter?.freshStart === "unsupported" ? "unsupported" : "supported";
}

/** How an adapter's optional `startupContent` reads when absent: deliver, every runtime's behaviour today. */
export function adapterStartupContent(adapter: Pick<RuntimeAdapter, "startupContent"> | null | undefined): "deliver" | "withhold" {
  return adapter?.startupContent === "withhold" ? "withhold" : "deliver";
}

/**
 * Member-level fork-source input translated by the startup orchestrator from
 * the rigspec member's `sessionSource` field. v1 narrow MVP: kind="native_id"
 * only; other shapes are rejected at schema validation today.
 *
 * Adapters that support fork (claude-code, codex) build their respective
 * fork command from this input and capture the NEW post-fork token, never
 * the parent. Adapters that don't support fork (terminal) refuse with a
 * clear runtime-mismatch error.
 */
export interface ForkSource {
  kind: "native_id" | "artifact_path" | "name" | "last";
  value?: string;
  /** Set only by a seat handover: a launch whose new id isn't captured yet still succeeds, with the id
   *  pending, so the handover can commit the ready successor. Every other fork caller keeps the
   *  refusal on a missed capture. */
  pendingIdAllowed?: boolean;
}

export type FreshLaunchPreflightTarget = Pick<
  NodeBinding,
  | "nodeId"
  | "tmuxSession"
  | "cwd"
  | "model"
  | "effort"
  | "remoteControl"
  | "askInModal"
  | "codeMode"
  | "codexConfigProfile"
  | "launchPosture"
  | "permissionMode"
  | "kernelAuthority"
  | "teamPermissionDefault"
>;

export type FreshLaunchPreflightResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * The five-method runtime adapter contract.
 * Adapters own projection, delivery, harness launch, reconciliation, and readiness.
 * Startup action execution is NOT part of this contract — that belongs
 * to the startup orchestrator after checkReady().
 */
export interface RuntimeAdapter {
  /** Claude's managed capability/launch seam, shared with seat selection. */
  readonly claudeManagedLaunch?: import("./provider/claude/claude-managed-launch.js").ClaudeManagedLaunch | undefined;
  readonly runtime: string;
  /** The file an adapter's project() writes for a skill when it lives outside
   *  the Claude project tree, for "already in place" detection. Absent = the
   *  instantiator's default target. */
  skillTargetPath?(tmuxSession: string | null, effectiveId: string): string | null;

  /**
   * Optional read-only, occupant-independent preflight checked BEFORE
   * `rig seat launch --fresh --stop` stops a live occupant (workspaces-q0o2).
   * Implementations MUST NOT mutate seat/workspace files or touch the live pane.
   */
  preflightFreshLaunch?(
    target: FreshLaunchPreflightTarget,
    opts: { name: SessionName },
  ): Promise<FreshLaunchPreflightResult> | FreshLaunchPreflightResult;

  /** List currently installed/projected resources for a node. */
  listInstalled(binding: NodeBinding): Promise<InstalledResource[]>;

  /** Project resources from a projection plan to the runtime target locations. */
  project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult>;

  /** Deliver startup files. Claude's post-launch path can reuse the orchestrator's checked send.
   * The adapter still owns file reads, ordering, provisioning and required/optional errors. */
  /** `sendInteractiveText` is the one way startup text reaches a seat. Absent before launch, when nothing here may be typed. */
  deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string, file: ResolvedStartupFile) => Promise<void>): Promise<StartupDeliveryResult>;

  /**
   * Launch the harness (claude/codex/terminal) inside the tmux session.
   *
   * `resumeToken` and `forkSource` are mutually exclusive. If both are
   * provided, adapters MUST refuse with a clear error rather than guess.
   * `forkSource` triggers a fork from the named source; the captured
   * resumeToken in the result is the NEW post-fork token, never the parent.
   */
  launchHarness(
    binding: NodeBinding,
    opts: { name: string; resumeToken?: string | undefined; forkSource?: ForkSource; readinessTimeoutMs?: number },
  ): Promise<HarnessLaunchResult>;

  /** Check if the runtime harness is responsive and ready. */
  checkReady(binding: NodeBinding): Promise<ReadinessResult>;

  /**
   * Send readiness from a runner-authored surface (the runner's
   * sidecar), consulted by `rig send` BEFORE any pane heuristic. Null = no runner answer: today's logic
   * decides. Declared today by the pi and omp adapters; absent on the rest.
   *
   * ASYNC by contract (review D1). The answer is believed only while the pane's foreground is not a shell:
   * a sidecar outlives a SIGKILLed runner for up to its alive window, and on `--wait-for-idle` the transport's
   * shell refusal runs once, BEFORE the wait. SessionTransport applies that foreground check at the seam
   * itself (one rule, one site), so an implementation cannot forget it; an implementation may check more.
   * The returned activity is re-labelled `evidenceSource: "runner_sidecar"` by the transport.
   */
  sendReadiness?(target: RunnerReadinessTarget): Promise<AgentActivity | null>;

  /** Parse a runtime-specific framed input composer from captured pane text (null when no frame is present). */
  parsePaneComposer?(paneContent: string): PaneComposerFrame | null;

  /** "unsupported": the runtime owns the conversation and has no fresh start, so a
   *  `--fresh` request is refused at the shared fresh decision (L2a). Absent = "supported" (adapterFreshStart). */
  readonly freshStart?: "supported" | "unsupported" | undefined;

  /** "withhold": OpenRig delivers no startup content, actions, preload or proof challenge
   *  to this runtime (the orchestrator gate is L2a). Absent = "deliver" (adapterStartupContent). */
  readonly startupContent?: "deliver" | "withhold" | undefined;
}
