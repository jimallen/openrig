import type { LaunchFailureRuntime } from "../domain/launch-failure-classification.js";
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
