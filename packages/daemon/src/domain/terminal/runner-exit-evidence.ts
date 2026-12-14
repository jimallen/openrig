import { classifyLaunchFailurePane, type LaunchFailureRuntime } from "../launch-failure-classification.js";
import { cleanPaneLines } from "../launch-failure-report.js";

/** A recognized diagnosis or the runner's final line makes the observed exit output complete enough to report. */
export function isExitedRunnerPaneComplete(runtime: LaunchFailureRuntime, marker: string, content: string): boolean {
  return classifyLaunchFailurePane(runtime, content) !== null
    || cleanPaneLines(content).some((line) => line === marker || line.startsWith(`${marker} `));
}
