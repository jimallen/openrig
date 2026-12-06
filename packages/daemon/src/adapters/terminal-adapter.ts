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

  listInstalled(_binding: NodeBinding): Promise<InstalledResource[]> {
    void _binding;
    return Promise.resolve([]);
  }

  project(_plan: ProjectionPlan, _binding: NodeBinding): Promise<ProjectionResult> {
    void _plan;
    void _binding;
    return Promise.resolve({ projected: [], skipped: [], failed: [] });
  }

  deliverStartup(_files: ResolvedStartupFile[], _binding: NodeBinding): Promise<StartupDeliveryResult> {
    void _files;
    void _binding;
    return Promise.resolve({ delivered: 0, failed: [] });
  }

  launchHarness(
    _binding: NodeBinding,
    opts: { name: SessionName; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource },
  ): Promise<HarnessLaunchResult> {
    void _binding;
    if (opts.forkSource) {
      return Promise.resolve({
        ok: false,
        error: "terminal runtime has no native fork primitive; remove session_source for terminal members",
      });
    }
    return Promise.resolve({ ok: true });
  }

  checkReady(_binding: NodeBinding): Promise<ReadinessResult> {
    void _binding;
    return Promise.resolve({ ready: true });
  }
}
