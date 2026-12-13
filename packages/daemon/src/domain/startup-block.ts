/**
 * The startup vocabulary (workspaces-pocg.10 C3 Startup): what a seat's authored startup says to deliver (files), to run (actions) and which proof to take
 * (the proof selection). A value-object module that imports nothing: the spec types in `domain/rigspec-types.ts`, the resolver, the validator, the orchestrator,
 * the projection planner and the runtime adapter all depend on it, and it depends on none of them.
 */

export interface StartupFile {
  /** Explicit per-seat role orientation; never inferred from the filename. */
  orientation?: "role";
  /** Startup artifacts are files; context packs are composed separately. */
  kind?: "file" | undefined;
  path: string;
  deliveryHint: "auto" | "guidance_merge" | "skill_install" | "send_text";
  required: boolean;
  appliesOn: ("fresh_start" | "restore")[];
}

export interface StartupProofSelection {
  mode: "authenticated" | "none";
  source: "authored" | "default";
  /** Index in the composed startup action sequence. */
  actionIndex?: number;
}

export interface StartupAction {
  type: "slash_command" | "send_text" | "startup_proof";
  value: string;
  phase: "after_files" | "after_ready";
  appliesOn: ("fresh_start" | "restore")[];
  idempotent: boolean;
  builtin?: "session_identity";
}

export interface StartupBlock {
  files: StartupFile[];
  actions: StartupAction[];
}
