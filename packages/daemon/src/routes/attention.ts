import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { AttentionProjectionService } from "../domain/attention-projection-service.js";
import { listProjectsFromContext } from "./project-read-http.js";
import { nodeProofFs } from "../adapters/node-proof-fs.js";
import { systemClock } from "../adapters/system-clock.js";
import { seatInventoryOf } from "./seat-inventory-of.js";
import { fileIoOf } from "./file-io-of.js";
import { isFileIo } from "../domain/files/files-ports.js";
import { projectMission } from "../domain/workspace/project-read.js";
import { isMaterialHealthRecord } from "../domain/health/health-projection.js";
import { healthScopeWords } from "../domain/health/health-scope-words.js";

export function attentionRoutes(): Hono {
  const app = createRouteApp();
  app.get("/", (c) => {
    const oracle = c.get("seatActivityService");
    const hooks = c.get("agentActivityStore");
    const fileIo = c.get("fileIo");
    const health = c.get("healthProjection");
    const service = new AttentionProjectionService({
      clock: systemClock,
      board: c.get("attentionBoard"),
      queue: c.get("queueRepo"),
      posture: c.get("operatingPosture"),
      listProjects: () => listProjectsFromContext(c).projects,
      seatInventory: () => seatInventoryOf(c),
      seatActivity: {
        hasArbitrated: Boolean(oracle),
        hasHook: Boolean(hooks),
        arbitrated: oracle && typeof oracle.getSeatStateBySession === "function" ? (s) => oracle.getSeatStateBySession(s) : undefined,
        hook: hooks ? (s, at) => hooks.getLatestForNode({ sessionName: s, now: at }) : undefined,
        modelErrorLoop: hooks ? (s, rt, at) => hooks.modelErrorLoopFor(s, rt, at) : undefined,
      },
      projectReader: () => fileIoOf(c).reader,
      resolveMissionDir: (project, mission) => projectMission(fileIoOf(c).reader, project, mission),
      optionalRealPath: isFileIo(fileIo) ? (target) => fileIo.reader.realPath(target) : undefined,
      proofFs: nodeProofFs,
      workflowInstances: c.get("workflowInstances"),
      workflowStepTrails: c.get("workflowStepTrails"),
      healthProjection: health
        ? {
            records: () => health.records(),
            coverage: () => health.coverage(),
            isMaterial: isMaterialHealthRecord,
            describeScope: healthScopeWords,
          }
        : undefined,
    });
    return c.json(service.read({ wantedItemId: c.req.query("item") }));
  });
  return app;
}
