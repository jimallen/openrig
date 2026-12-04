// HarnessTax 3B-tui: pure domain policy selecting how managed Pi seats launch
// inside their tmux pane.
//
// - "tui" (default for live daemon seats per Jim's ruling): launches interactive
//   `pi` directly in the pane with OpenRig's managed extensions (`rig-body-guard.cjs`,
//   `openrig-tui-bridge.cjs`, and optional `killed-command-note.cjs`), giving operators
//   the full interactive Pi TUI while preserving structured sidecar readiness,
//   activity, and session-identity tracking (zero pane scraping).
// - "rpc": legacy pane-hosted `pi-runner` wrapping `pi --mode rpc` with a read-only
//   transcript mirror.

export type PiLaunchMode = "tui" | "rpc";

export const DEFAULT_DAEMON_PI_LAUNCH_MODE: PiLaunchMode = "tui";

export function resolvePiLaunchMode(opts?: {
  configuredMode?: PiLaunchMode;
  env?: Record<string, string | undefined>;
}): PiLaunchMode {
  const envRaw = opts?.env?.["OPENRIG_PI_MODE"]?.trim().toLowerCase();
  if (envRaw === "rpc") return "rpc";
  if (envRaw === "tui") return "tui";
  return opts?.configuredMode ?? DEFAULT_DAEMON_PI_LAUNCH_MODE;
}
