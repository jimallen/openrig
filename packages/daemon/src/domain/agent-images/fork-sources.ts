import type { NativeRuntime } from "../runtime.js";

export interface DiscoveryResult {
  runtime: NativeRuntime;
  /** Native conversation id (Claude resume_token / Codex thread_id /
   *  external_session_name for external-CLI Codex seats). null when
   *  the daemon can't surface one yet. */
  nativeId: string | null;
  /** PL-016 source-cwd behavior: source
   *  seat's resolved cwd from the nodes table. Captured here so
   *  SnapshotCapturer (and any future fork route) can persist it on
   *  the manifest without an additional query. null when the source
   *  node has no recorded cwd. */
  nodeCwd: string | null;
}

export interface DiscoveryFailure {
  code: "session_not_found" | "runtime_unsupported";
  message: string;
}

export type DiscoveryOutcome = { ok: true; result: DiscoveryResult } | { ok: false; failure: DiscoveryFailure };

/** The seat attributes a fork carries forward, without its native conversation id. */
export interface ForkSourceShape {
  runtime: string | null;
  agentRef: string | null;
  profile: string | null;
  cwd: string | null;
  codexConfigProfile: string | null;
  permissionPolicy: string | null;
  model: string | null;
  role: string | null;
  restorePolicy: string | null;
  label: string | null;
}
export interface ForkSources {
  source(sessionName: string): ForkSourceShape | null;
  resumeToken(sessionName: string): DiscoveryOutcome;
}
