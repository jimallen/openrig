// V0.3.1 slice 12 walk-item 1 — mission scope data layer.
// V0.3.1 slice 13 walk-item 7 — extended with workflow_spec frontmatter
// + projected topology spec graph.
//
// GET /api/missions/:missionId — returns aggregated mission metadata
// (missionPath + slices + optional workflow_spec declaration + optional
// projected topology). Powers the Mission Overview / Progress / Topology
// tabs in the Project surface; pairs with useScopeMarkdown for README /
// PROGRESS content via the existing /api/files/read route.
//
// Returns:
//   200 {
//     missionId, missionPath, slices,
//     workflow_spec: { name, version } | null,
//     topology: { specGraph: SpecGraphPayload | null } | null
//   }
//   404 { error: "mission_not_found" } when no slices match
//   503 { error: "slices_indexer_unavailable" } when indexer not wired
//   503 { error: "slices_root_not_configured" } when indexer not ready
//
// workflow_spec is parsed lazily from <missionPath>/README.md frontmatter
// using the same parser the slice-indexer uses. topology.specGraph is
// projected via projectSpecGraph(spec, null) when the spec is in the
// WorkflowSpecCache; { specGraph: null } when declared but not cached;
// null when nothing is declared.

import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { readMissionReadiness, readSliceReadiness } from "../domain/proof/judgments.js";
import { nodeProofFs } from "../adapters/node-proof-fs.js";
import * as path from "node:path";
import type {
  SliceListEntry,
  WorkflowSpecRef,
} from "../domain/slices/slice-indexer.js";
import { parseWorkflowSpecRef } from "../domain/slices/slice-indexer.js";
import type { WorkflowSpecCache } from "../domain/workflow/workflow-spec-cache.js";
import { projectSpecGraph } from "../domain/workflow/slice-workflow-projection.js";
import { completeMission, readMissionFrontmatter, readMissionNodeDocumentStatus, type MissionStatusStore } from "../domain/slices/mission-status.js";

export function missionsRoutes(): Hono {
  const app = createRouteApp();

  app.get("/:missionId", (c) => {
    const indexer = c.get("sliceIndexer");
    if (!indexer) {
      return c.json(
        {
          error: "slices_indexer_unavailable",
          hint: "Mission data layer requires the SliceIndexer to be wired into AppDeps.",
        },
        503,
      );
    }
    if (!indexer.isReady()) {
      return c.json(
        {
          error: "slices_root_not_configured",
          hint: "Run rig config init-workspace, or set workspace.slices_root to workspace/missions. Supported shape: missions/<mission>/slices/<slice>.",
        },
        503,
      );
    }
    const missionId = c.req.param("missionId");
    const allSlices = indexer.list();
    const slices = allSlices.filter((s) => s.missionId === missionId);
    const firstSlice = slices[0];
    if (!firstSlice) {
      return c.json({ error: "mission_not_found", missionId }, 404);
    }
    const missionPath = computeMissionPath(firstSlice);
    const store = c.get("missionStatusStore");
    const workflowSpec = readMissionWorkflowSpec(store, missionPath);
    const topology = computeMissionTopology(
      workflowSpec,
      c.get("workflowSpecCache"),
    );
    const readiness = readMissionReadiness(missionPath, nodeProofFs);
    const status = readiness.historicalStatus ?? readMissionNodeDocumentStatus(store, missionPath);
    return c.json({
      missionId,
      missionPath,
      readiness,
      slices: slices.map(s => ({ ...s, readiness: readSliceReadiness(s.slicePath, nodeProofFs) })),
      workflow_spec: workflowSpec,
      topology,
      status,
    });
  });

  // Slice 18 §3.5 — Mark mission complete (Getting Started complete-and-hide).
  // Writes the authored mission status (manifest, or legacy node frontmatter); the UI
  // storytelling preview gates on this so completed missions disappear from
  // the band. The daemon is the audit-trail surface; the UI maintains
  // an optimistic local mirror via localStorage so the hide is instant.
  app.post("/:missionId/complete", (c) => {
    const indexer = c.get("sliceIndexer");
    if (!indexer) {
      return c.json({ error: "slices_indexer_unavailable" }, 503);
    }
    const missionId = c.req.param("missionId");
    const allSlices = indexer.list();
    const slices = allSlices.filter((s) => s.missionId === missionId);
    const firstSlice = slices[0];
    if (!firstSlice) {
      return c.json({ error: "mission_not_found", missionId }, 404);
    }
    const missionPath = computeMissionPath(firstSlice);
    try {
      completeMission(c.get("missionStatusStore"), missionPath);
    } catch (err) {
      return c.json(
        {
          error: "mission_complete_write_failed",
          missionId,
          message: (err as Error).message,
        },
        500,
      );
    }
    // VM-005 B1 (narrow C-vii exception): the write succeeded — drop the
    // authored-status sidecar cache so the very next /api/slices read serves
    // the new word (read-after-write coherence). Any future daemon
    // mission-status mutation route calls this same method.
    indexer.invalidateMissionStatusCache();
    return c.json({ missionId, status: "complete" });
  });

  return app;
}

/** Derive the mission folder's absolute path from any slice's
 *  `slicePath`. Slices live at
 *  `<missionsRoot>/<missionId>/slices/<sliceName>` per the workspace
 *  contract, so going up two levels yields the mission folder. */
function computeMissionPath(slice: SliceListEntry): string {
  return path.resolve(slice.slicePath, "..", "..");
}

/** V0.3.1 slice 13 walk-item 7 — parse `workflow_spec` from the mission
 *  README's frontmatter. Returns null when the README is missing or the
 *  field is absent / malformed. Uses the same parseWorkflowSpecRef
 *  helper the slice-indexer uses so both surfaces stay in lockstep. */
function readMissionWorkflowSpec(store: MissionStatusStore, missionPath: string): WorkflowSpecRef | null {
  const fm = readMissionFrontmatter(store, missionPath);
  return fm ? parseWorkflowSpecRef(fm["workflow_spec"]) : null;
}

/** V0.3.1 slice 13 walk-item 7 — project the spec graph when both the
 *  declaration AND the cached spec are present. Returns the topology
 *  envelope with `specGraph: null` when declared but not yet cached;
 *  returns `null` for the whole envelope when nothing is declared. */
function computeMissionTopology(
  workflowSpec: WorkflowSpecRef | null,
  specCache: WorkflowSpecCache | undefined,
): { specGraph: ReturnType<typeof projectSpecGraph> | null } | null {
  if (!workflowSpec) return null;
  if (!specCache) return { specGraph: null };
  const row = specCache.getByNameVersionIfStored(workflowSpec.name, workflowSpec.version);
  if (!row) return { specGraph: null };
  // WorkflowSpecRow.spec is the WorkflowSpec object the projector expects.
  return { specGraph: projectSpecGraph(row.spec, null) };
}
