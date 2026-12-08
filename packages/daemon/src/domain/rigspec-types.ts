import type { StartupBlock } from "./startup-block.js";
import type { RigServicesSpec } from "./rig-services-types.js";
import type { PiSkillOverride } from "./provider/ports.js";
import type { SessionSourceSpec, StarterRefSpec } from "./session-source-types.js";
import type { WorkspaceSpec } from "./workspace/ports.js";

interface ContinuityPolicySpec {
  enabled: boolean;
  syncTriggers?: string[] | undefined;
  artifacts?: { sessionLog?: boolean | undefined; restoreBrief?: boolean | undefined; quiz?: boolean | undefined } | undefined;
  restoreProtocol?: { peerDriven?: boolean | undefined; verifyViaQuiz?: boolean | undefined } | undefined;
}

export interface RigSpecPodMember {
  id: string;
  label?: string | undefined;
  agentRef: string;
  profile: string;
  runtime: string;
  codexConfigProfile?: string | undefined;
  /** Codex MCP servers this member DECLARES (codex only). Off for every seat instance until one is
   *  switched on with `rig seat set-mcp`; see codex-mcp-servers.ts for the accepted shape. */
  mcpServers?: import("./provider/ports.js").CodexMcpServers | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  /**
   * Start Claude Code Remote Control for this seat: every claude launch (fresh, resume, restore, fork)
   * carries `--remote-control <session name>`. claude-code only (validated); absent/false = no flag.
   * Settings cannot do this: claude ignores `remoteControlAtStartup` from project/local scope.
   */
  remoteControl?: boolean | undefined;
  /** Start Claude with --chrome; absent or false leaves it off. */
  chrome?: boolean | undefined;
  /**
   * `ask_in_modal`: every claude launch of this seat (fresh, resume, restore, fork, handover successor) carries a Stop hook
   * (ask-in-modal-guard.cjs) that sends the turn back when it ends with a question to the human in prose. claude-code only,
   * refused in the kernel rig (validated); absent/false = no hook.
   */
  askInModal?: boolean | undefined;
  /**
   * `code_mode` (workspaces-o9o.123): every claude launch of this seat (fresh, resume, restore, fork, handover successor, the
   * resumability probe) sets CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, and the launch pre-answers Code Mode's one-time picker.
   * claude-code only, refused together with remote_control (Code Mode turns itself off under Remote Control); absent/false = no change.
   */
  codeMode?: boolean | undefined;
  /** `claude_config_dir`: this seat's own Claude Code config home (claude-code only), as written in the spec;
   *  stored on the node in canonical form (claude-config-dir.ts). Absent = the daemon's own selection. */
  claudeConfigDir?: string | undefined;
  /** A Pi seat's extra environment names (`env_passthrough`): its child keeps these, taken by name from the
   *  seat pane's environment. Names only. */
  envPassthrough?: string[] | undefined;
  /** A Pi seat's model overrides (`model_overrides`, OF-270): { <provider>: { <model>: { contextWindow } } }, merged by the
   *  runner into the seat's models.json at every launch. Pi only. */
  modelOverrides?: Record<string, Record<string, { contextWindow: number }>> | undefined;
  /** A Pi seat's `pi: { link_operator_models: true }` (OF-279): the runner links the seat's models.json to the operator's at
   *  every launch. Only `true` is ever held (false and absent are the same). Pi only; never beside `modelOverrides`. */
  piLinkOperatorModels?: boolean | undefined;
  /** A Pi seat's `pi: { skills: ["!skills/**", "+skills/..."] }` (workspaces-sgwi): Pi native skill override entries,
   *  reconciled into `<stateRoot>/<seat>/agent/settings.json` at provisioning and launch. Absent = settings.json untouched. */
  piSkills?: readonly PiSkillOverride[] | undefined;
  /**
   * OPR.0.4.6.FAC1: optional seat-side role declaration (writes the
   * existing `nodes.role` column via createMemberNode → addNode). The
   * workflow binding layer resolves workflow roles to seats by this
   * dimension. Opt-in: a role-less member is never role-resolved and
   * stays reachable only via explicit preferred_targets.
   */
  role?: string | undefined;
  /** OPR.0.4.8.3 Seam B: optional per-seat permission_policy REF (builtin:<name> or a spec-relative
   *  custom path). Absent = the floor. Overrides the rig-level ref. */
  permissionPolicy?: string | undefined;
  cwd: string;
  restorePolicy?: string | undefined;
  /** OPR.0.5.6.20 — per-member continuity override (most-specific-wins; canonical or
   *  deprecated-alias spelling, normalized at resolution). Absent = inherit. */
  compactionStrategy?: string | undefined;
  /** Per-member continuity mechanic override; resolves beside compactionStrategy. */
  mechanic?: string | undefined;
  startup?: StartupBlock | undefined;
  /**
   * Optional fork source declaration. v1 MVP: mode="fork" with
   * ref.kind="native_id". Validated by `rigspec-schema.ts` and translated
   * to the runtime adapter's `forkSource` opt at launch time.
   */
  sessionSource?: SessionSourceSpec | undefined;
  /**
   * Optional reference to a named starter registry entry.
   * See {@link StarterRefSpec}. Resolved by `AgentStarterResolver` at
   * launch time; resolved artifacts seed the STARTER layer of the
   * member's startup-file chain. Mutually exclusive with
   * `sessionSource.mode: "fork"` per v0 schema (validateStarterRef).
   */
  starterRef?: StarterRefSpec | undefined;
}

export interface RigSpecPodEdge {
  kind: string;
  from: string;
  to: string;
}

export interface RigSpecCrossPodEdge {
  kind: string;
  from: string;
  to: string;
}

export interface RigSpecPod {
  id: string;
  label: string;
  summary?: string | undefined;
  continuityPolicy?: ContinuityPolicySpec | undefined;
  startup?: StartupBlock | undefined;
  members: RigSpecPodMember[];
  edges: RigSpecPodEdge[];
}

interface RigSpecDoc {
  path: string;
}

export interface RigSpec {
  /** Authored launch-warning choice; an explicit launch option takes precedence. */
  nonInterruptive?: boolean | undefined;
  /** OF-278: `question_policy.auto_answer_after` (minutes, 0 = off). Absent: the default wait. */
  questionPolicy?: { autoAnswerAfter?: number | undefined };
  version: string;
  name: string;
  summary?: string | undefined;
  cultureFile?: string | undefined;
  /** OPR.0.4.8.3 Seam B: optional rig-level permission_policy REF (builtin:<name> or a
   *  spec-relative custom path). Absent = the floor. A per-member ref overrides this. */
  permissionPolicy?: string | undefined;
  /** #25: per-runtime managed-block destination. Absent = CLAUDE.md. */
  managedBlocks?: import("./managed-blocks.js").RigManagedBlocks | undefined;
  /** workspaces-dlno.5 F1: explicit skill-source directory paths declared by the rig (resolved against rig.yaml's realpath). */
  skillSources?: string[] | undefined;
  docs?: RigSpecDoc[] | undefined;
  startup?: StartupBlock | undefined;
  services?: RigServicesSpec | undefined;
  /** PL-007 Workspace Primitive — optional typed workspace declaration. */
  workspace?: WorkspaceSpec | undefined;
  pods: RigSpecPod[];
  edges: RigSpecCrossPodEdge[];
  /** workspaces-j6qm: optional per-host runtime/launch overlays keyed by non-reserved host id. */
  hosts?: import("./rigspec-host-overlay.js").RigSpecHostsMap | undefined;
}

export interface PreflightResult {
  ready: boolean;
  warnings: string[];
  errors: string[];
  /** Additive per-seat prefix token estimates when requested (`includeFootprints: true`). */
  seatFootprints?: import("./seat-prefix-footprint.js").SeatPrefixFootprint[];
}
