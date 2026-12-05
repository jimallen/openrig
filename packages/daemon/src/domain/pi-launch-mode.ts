// HarnessTax 3B-tui: pure domain policy selecting how managed Pi seats launch
// inside their tmux pane.
//
// - "rpc" (default): pane-hosted `pi-runner` wrapping `pi --mode rpc`.
// - "tui" (opt-in via `OPENRIG_PI_MODE=tui`): interactive Pi TUI wrapper with OpenRig's
//   managed extensions (`rig-body-guard.cjs`, `openrig-tui-bridge.mjs`, optional `killed-command-note.cjs`).

export type PiLaunchMode = "tui" | "rpc";

export const DEFAULT_DAEMON_PI_LAUNCH_MODE: PiLaunchMode = "rpc";

export function resolvePiLaunchMode(opts?: {
  configuredMode?: PiLaunchMode;
  env?: Record<string, string | undefined>;
}): PiLaunchMode {
  const envRaw = opts?.env?.["OPENRIG_PI_MODE"]?.trim().toLowerCase();
  if (envRaw === "rpc") return "rpc";
  if (envRaw === "tui") return "tui";
  return opts?.configuredMode ?? DEFAULT_DAEMON_PI_LAUNCH_MODE;
}
