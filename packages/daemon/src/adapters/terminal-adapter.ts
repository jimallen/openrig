import type {
  RuntimeAdapter,
  InstalledResource,
  NodeBinding,
  ProjectionResult,
  StartupDeliveryResult,
  ReadinessResult,
  ResolvedStartupFile,
  HarnessLaunchResult,
} from "../domain/runtime-adapter.js";
import type { ProjectionPlan } from "../domain/projection-planner.js";
import type { SessionName } from "../domain/session-name.js";

/**
 * Terminal runtime adapter for infrastructure nodes.
 * All operations are no-ops — the shell is immediately interactive.
 * Startup actions (send_text) are handled by the startup orchestrator,
 * not by this adapter.
 */
export class TerminalAdapter implements RuntimeAdapter {
  readonly runtime = "terminal";

  listInstalled(binding: NodeBinding): Promise<InstalledResource[]>;
  listInstalled(): Promise<InstalledResource[]> {
    return Promise.resolve([]);
  }

  project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult>;
  project(): Promise<ProjectionResult> {
    return Promise.resolve({ projected: [], skipped: [], failed: [] });
  }

  deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding): Promise<StartupDeliveryResult>;
  deliverStartup(): Promise<StartupDeliveryResult> {
    return Promise.resolve({ delivered: 0, failed: [] });
  }

  launchHarness(
    ...[, opts]: [
      binding: NodeBinding,
      opts: { name: SessionName; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource },
    ]
  ): Promise<HarnessLaunchResult> {
    if (opts.forkSource) {
      return Promise.resolve({
        ok: false,
        error: "terminal runtime has no native fork primitive; remove session_source for terminal members",
      });
    }
    return Promise.resolve({ ok: true });
  }

  checkReady(binding: NodeBinding): Promise<ReadinessResult>;
  checkReady(): Promise<ReadinessResult> {
    return Promise.resolve({ ready: true });
  }
}
