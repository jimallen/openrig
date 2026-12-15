import type { BootstrapOrchestrator } from "../../src/domain/bootstrap-orchestrator.js";
import type { BundleInstallFacts } from "../../src/domain/bundle/bundle-install-facts.js";
import { stubOf } from "./tmux-stub.js";

export type BootstrapOrchestratorDeps = ConstructorParameters<typeof BootstrapOrchestrator>[0];

/**
 * Build partial BootstrapOrchestrator test dependencies while keeping `bundleInstallFacts`
 * compiler-required (workspaces-nsqc O1 / workspaces-39r49 L17).
 */
export function bootstrapOrchestratorDeps(
  required: Pick<BootstrapOrchestratorDeps, "bundleInstallFacts">,
  rest: Partial<Omit<BootstrapOrchestratorDeps, "bundleInstallFacts">>,
): BootstrapOrchestratorDeps {
  return stubOf<BootstrapOrchestratorDeps>({ ...rest, ...required });
}

/** Fail-loud BundleInstallFacts stub for tests that never reach bundle conflict checks. */
export function refusingBundleInstallFacts(): BundleInstallFacts {
  return {
    contextOf: () => {
      throw new Error("unexpected bundleInstallFacts.contextOf call");
    },
  };
}
