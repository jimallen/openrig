// workspaces-pocg.10.20 (Hex T3i-3): AgentSpec profile, lifecycle defaults, and resource
// specification types owned by the Agent Profile / Resource Spec bounded context.
import type { PluginType } from "./runtime.js";
import type { StartupBlock } from "./startup-block.js";

export interface LifecycleDefaults {
  executionMode: "interactive_resident";
  // OPR.0.5.6.20 B-3/B-4: optional so a lifecycle block that omits a field preserves
  // ABSENCE through normalization — a level that does not specify does not
  // participate in precedence. The defaults level materializes the defaults
  // (default-compaction per F-6; resume_if_possible for restore).
  compactionStrategy?: "default-compaction" | "managed-compaction" | "handover" | "apprentice-handover" | undefined;
  /** Canonical seat@rig address that executes an apprentice cutover. No default: absence
   *  is a materialization-time refusal for apprentice-handover. */
  mechanic?: string | undefined;
  restorePolicy?: "resume_if_possible" | "relaunch_fresh" | "checkpoint_only" | undefined;
}

export interface SkillResource { id: string; path: string; }
export interface GuidanceResource { id: string; path: string; target: string; merge: "managed_block" | "append"; }
export interface SubagentResource { id: string; path: string; }
export interface RuntimeResource { id: string; path: string; runtime: string; type: string; }

export type PluginSource =
  | { kind: "local"; path: string };

export interface PluginResource {
  id: string;
  source: PluginSource;
  pluginType?: PluginType;
}

export interface ProfileSpec {
  summary?: string | undefined;
  preferences?: { runtime?: string | undefined; model?: string | undefined; effort?: string | undefined } | undefined;
  startup?: StartupBlock | undefined;
  lifecycle?: LifecycleDefaults | undefined;
  uses: {
    skills: string[];
    guidance: string[];
    subagents: string[];
    plugins: string[];
    runtimeResources: string[];
    /** `uses.plugin_skills`: for a plugin named here (by the ref written in `plugins`), only these of its skills are
     *  projected into the seat's skill folder. A plugin not named here projects all its skills, as before. The plugin
     *  folder itself (hooks and the files they read) is projected whole either way. */
    pluginSkills?: Record<string, string[]>;
  };
  /**
   * Per-seat activity-detection tuning. `silenceWindowSeconds` is the
   * threshold below which terminal output reads as "terminal-active".
   * Currently inert: the live SeatActivityService poller uses the global
   * 3s default and does not read per-seat windows. Retained for a future
   * per-seat-poller decision. Invalid values are dropped at normalize time.
   */
  activity?: {
    silenceWindowSeconds?: number;
  } | undefined;
}
