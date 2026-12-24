import type { CwdProbeDeps, CwdProbeResult } from "../../src/worktree-sweep.js";

/** The real process survey of the host, less the processes that hide their directory (workspaces-hsx5w). One of those, such as a Codex somebody
 *  runs by hand on the test host, rightly keeps every worktree, so a test that removes one must not depend on it. worktree-unplaced-process.test.ts
 *  covers them with a survey of its own. */
export function withoutHiddenProcesses<T extends { defaultCwdProbe: (deps?: CwdProbeDeps) => Promise<CwdProbeResult> }>(real: T): T {
  return {
    ...real,
    defaultCwdProbe: async (deps?: CwdProbeDeps): Promise<CwdProbeResult> => {
      const { cwds, unreadable, processes } = await real.defaultCwdProbe(deps);
      return { cwds, unreadable, ...(processes ? { processes } : {}) };
    },
  };
}
