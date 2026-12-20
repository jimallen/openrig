import type { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import { BundleAuditWriter } from "../domain/bundle/bundle-audit.js";
import { BundleInstallOperation } from "../domain/bundle/bundle-install-operation.js";
import type { BundleIo } from "../domain/bundle/bundle-io.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { lifecycleHeldOf } from "../domain/running-name-guard.js";
import { systemClock } from "../adapters/system-clock.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";

/**
 * Audit file path resolved at call time via getDefaultOpenRigPath
 * ("bundle-audit.jsonl"). Function-level read (no module-level constant)
 * so OPENRIG_HOME env changes between requests / tests are honored.
 */
export function bundleAuditPath(): string {
  return getDefaultOpenRigPath("bundle-audit.jsonl");
}

export function bundleInstallOperationOf(deps: {
  bootstrapOrchestrator: BootstrapOrchestrator;
  bundleIo?: BundleIo | undefined;
  rigRepo?: RigRepository | undefined;
  tmuxAdapter?: { deliveryGuard?: { lifecycleHeld(nodeId: NodeId): boolean } | undefined } | undefined;
}): BundleInstallOperation {
  const bundleIo = deps.bundleIo ?? deps.bootstrapOrchestrator.bundleIo;
  return new BundleInstallOperation({
    lifecycle: deps.bootstrapOrchestrator,
    factsAvailable: Boolean(deps.rigRepo),
    lifecycleHeld: () => lifecycleHeldOf(deps.tmuxAdapter),
    audit: {
      append: (record) => {
        new BundleAuditWriter({
          opts: { auditPath: bundleAuditPath() },
          fsOps: bundleIo.fsOps.audit,
        }).append(record);
      },
    },
    clock: systemClock,
    daemonVersion: deps.bootstrapOrchestrator.daemonVersion,
  });
}
