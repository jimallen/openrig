// workspaces-43k2.43: an orchestrator built by hand in a test needs the run lifecycle beside its repository. Its events are committed to
// the test database by the adapter; nothing subscribes in these tests, so the notice reaches no one.
import type { BootstrapRepository } from "../../src/domain/bootstrap-repository.js";
import { BootstrapRuns } from "../../src/domain/bootstrap-runs.js";

export function bootstrapRunsOn(bootstrapRepo: BootstrapRepository): { bootstrapRepo: BootstrapRepository; bootstrapRuns: BootstrapRuns } {
  return { bootstrapRepo, bootstrapRuns: new BootstrapRuns(bootstrapRepo, { notifySubscribers: () => undefined }) };
}
