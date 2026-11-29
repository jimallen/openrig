import { Hono } from "hono";
import type { RetentionDryRunReport } from "../domain/retention/storage-retention-port.js";

export interface DbPruneRouteDeps {
  retentionDryRun?: () => RetentionDryRunReport;
}

/**
 * Pure hexagonal HTTP edge for `rig db prune --dry-run` (workspaces-vxhz Phase 1).
 * Calls the daemon's injected RetentionSweepService dry-run closure; touches no raw DB handle.
 */
export function dbPruneRoutes(deps: DbPruneRouteDeps): Hono {
  const app = new Hono();

  app.get("/prune/dry-run", (c) => {
    if (!deps.retentionDryRun) {
      return c.json({ ok: false, error: "retention_dry_run_unavailable" }, 503);
    }
    const report = deps.retentionDryRun();
    return c.json({ ok: true, ...report });
  });

  return app;
}
