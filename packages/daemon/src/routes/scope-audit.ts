import type { Hono } from "hono";
import * as path from "node:path";
import { createRouteApp } from "../middleware/json-body-error.js";
import { createNodeFileIo } from "../adapters/node-file-io.js";
import { isPathInsideRoot } from "../domain/cwd-resolution.js";
import { auditMissionTree } from "../domain/scope/audit-tree.js";

// Adapter edge: binds the scope audit domain function to the host filesystem via createNodeFileIo (workspaces-pocg.32.3).
const NODE_READER = createNodeFileIo().reader;

export function scopeAuditRoutes(): Hono {
  const app = createRouteApp();

  app.get("/", (c) => {
    const indexer = c.get("sliceIndexer");
    if (!indexer) {
      return c.json({ error: "slices_indexer_unavailable" }, 503);
    }
    if (!indexer.isReady()) {
      return c.json({ error: "slices_root_not_configured" }, 503);
    }

    const missionName = c.req.query("mission");
    if (!missionName) {
      return c.json({ error: "missing_mission_param", hint: "Pass ?mission=<name>" }, 400);
    }

    const missionsRoot = indexer.slicesRoot;
    const missionDir = path.join(missionsRoot, missionName);
    // Content-surfaces discipline (parity with scope-approve.ts): the joined
    // mission target must stay INSIDE the slices root. This is a lexical,
    // separator-safe containment check: a name that leaves the root (`..`,
    // `../outside`) is reported as not found, never read. An absolute or
    // dot-prefixed name keeps today's meaning — `path.join` keeps it under the
    // root — and a root that is itself `/` or a drive root is not over-refused.
    if (!isPathInsideRoot(missionDir, missionsRoot)) {
      return c.json({ error: "mission_not_found", mission: missionName }, 404);
    }
    if (!NODE_READER.exists(missionDir)) {
      return c.json({ error: "mission_not_found", mission: missionName }, 404);
    }

    // qitem-43d69e17 — ONE audit request is ONE composite operation: the
    // per-slice indexer.get() walk below shares ONE membership batch
    // (pre-scope: each uncached get built its own 2-scan batch — 2N total
    // queue scans, 80 at 40 slices). Handler body is fully synchronous.
    return indexer.withMembershipBatch(() =>
      c.json(auditMissionTree(NODE_READER, {
        missionName,
        missionDir,
        lookupSlice: (entry, mission) => indexer.get(entry, mission),
      })),
    );
  });

  return app;
}
