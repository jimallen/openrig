import type { LaunchFailureRuntime } from "../domain/launch-failure-classification.js";
import type { TerminalEndedHost } from "../domain/runner-terminal-ended.js";
import { isExitedRunnerPaneComplete } from "../domain/terminal/runner-exit-evidence.js";

/** A sidecar can become visible before its runner's preceding pane output is rendered. Keep the last observed tail and
 *  wait for a fixed diagnosis or the runner's final marker; a missing pane remains bounded by the launch polling budget. */
export async function captureExitedRunnerPane(
  runtime: LaunchFailureRuntime,
  marker: string,
  capture: () => Promise<string>,
  sleep: (ms: number) => Promise<void>,
  attempts: number,
  pollMs: number,
): Promise<string> {
  let content = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    const captured = await capture();
    if (captured) content = captured;
    if (isExitedRunnerPaneComplete(runtime, marker, captured)) {
      return captured;
    }
    if (attempt < attempts - 1) await sleep(pollMs);
  }
  return content;
}

/** workspaces-pe4d4: on hc a pane-hosted runner is its terminal's own program (`asTerminalProgram: true`), so its exited
 *  sidecar is written before the process finishes tearing down and hc marks the terminal `finished` (`absent`). Wait
 *  (bounded by the launch polling budget) for the terminal to finish ending before returning the launch failure so
 *  StartupOrchestrator.terminalGone() does not race runner exit and persist `rig seat continue` instead of `--fresh`.
 *  Non-hc hosts and blank session names return immediately; transport errors or any non-`present` answer stop waiting
 *  immediately so the caller keeps its exact failure without hanging or adding a new failure mode. */
export async function waitForExitedRunnerTerminalEnd(
  host: TerminalEndedHost,
  sessionName: string,
  sleep: (ms: number) => Promise<void>,
  attempts: number,
  pollMs: number,
): Promise<boolean> {
  if (host.hostKind !== "hc" || typeof host.probeSession !== "function") return false;
  if (!sessionName.trim()) return false;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let state: string;
    try {
      state = (await host.probeSession(sessionName)).state;
    } catch {
      return false;
    }
    if (state === "absent") return true;
    if (state !== "present") return false;
    if (attempt < attempts - 1) await sleep(pollMs);
  }
  return false;
}
