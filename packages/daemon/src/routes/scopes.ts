// SCOPES VIEW (sealed plan d64d2f5c) — thin HTTP adapter delegating store-direct
// mission/slice projection and uniform path containment to ScopeViewProjectionService.
// GET /api/scopes?mission=X                 -> mission slice summaries (cards/counts/locks)
// GET /api/scopes/slice?mission=&slice=     -> full detail (intent/mini-reqs/contract+drops)
// GET /api/scopes/narrative?mission=&slice= -> PROGRESS.md RAW for the `n` DISPLAY only
import { Hono } from "hono";
import { projectMission } from "../domain/workspace/project-read.js";
import { listProjectsFromContext, selectedProjectFromContext, projectReadResponse, type ProjectReadRouteContext } from "./project-read-http.js";
import { proofSourceObservation } from "../domain/proof/source-watch.js";
import { nodeProofFs } from "../adapters/node-proof-fs.js";
import { nodeScopeFs } from "../adapters/node-scope-fs.js";
import { ScopeViewProjectionService } from "../domain/scope/scope-view-service.js";
import { fileIoOf } from "./file-io-of.js";

interface SliceIndexerRoot {
  isReady(): boolean;
  readonly slicesRoot: string;
}

function isSliceIndexerRoot(value: unknown): value is SliceIndexerRoot {
  return (
    typeof value === "object" &&
    value !== null &&
    "isReady" in value &&
    typeof value.isReady === "function" &&
    "slicesRoot" in value &&
    typeof value.slicesRoot === "string"
  );
}

function rootOf(c: ProjectReadRouteContext & { get: (key: "sliceIndexer") => unknown }): { root: string } | { error: Response } {
  const selected = selectedProjectFromContext(c);
  if (selected) return { root: selected.missionsRoot };
  const indexer = c.get("sliceIndexer");
  if (!isSliceIndexerRoot(indexer)) return { error: Response.json({ error: "slices_indexer_unavailable" }, { status: 503 }) };
  if (!indexer.isReady()) return { error: Response.json({ error: "slices_root_not_configured" }, { status: 503 }) };
  return { root: indexer.slicesRoot };
}

function projectionOf(c: { get: (key: string) => unknown }): ScopeViewProjectionService {
  return new ScopeViewProjectionService({
    fs: nodeScopeFs,
    proofFs: nodeProofFs,
    projectReader: () => fileIoOf(c).reader,
    validateProjectMission: (project, mission) => projectMission(fileIoOf(c).reader, project, mission),
  });
}

export function scopesRoutes(): Hono {
  const app = new Hono();
  app.get("/projects", (c) => {
    try {
      return c.json(listProjectsFromContext(c));
    } catch (err) {
      return projectReadResponse(err);
    }
  });
  app.onError((err) => projectReadResponse(err));

  app.get("/", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selectedProject = selectedProjectFromContext(c);
    const mission = c.req.query("mission");
    const wantDetail = c.req.query("detail") === "1";
    const service = projectionOf(c);

    if (mission) {
      const result = service.readMission({ missionsRoot: r.root, mission, wantDetail, selectedProject });
      return result.ok ? c.json(result.view) : c.json({ error: result.error, mission: result.mission }, 404);
    }

    const overview = service.listMissions({ missionsRoot: r.root, wantDetail, selectedProject });
    return c.json({ ...overview, sourceObservation: proofSourceObservation(c.get("proofSourceWatch")) });
  });

  app.get("/slice", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selectedProject = selectedProjectFromContext(c);
    const result = projectionOf(c).readSlice({
      missionsRoot: r.root,
      mission: c.req.query("mission"),
      slice: c.req.query("slice"),
      selectedProject,
    });
    if (result.ok) return c.json(result.detail);
    if (result.error === "invalid_slice") return c.json({ error: "invalid_slice" }, 400);
    if (result.error === "missing_params") return c.json({ error: "missing_params", hint: "?mission=&slice=" }, 400);
    return c.json({ error: "slice_not_found", mission: result.mission, slice: result.slice }, 404);
  });

  app.get("/narrative", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selectedProject = selectedProjectFromContext(c);
    const result = projectionOf(c).readNarrative({
      missionsRoot: r.root,
      mission: c.req.query("mission"),
      slice: c.req.query("slice"),
      selectedProject,
    });
    if (result.ok) return c.json({ path: result.path, content: result.content });
    if (result.error === "invalid_slice") return c.json({ error: "invalid_slice" }, 400);
    if (result.error === "missing_params") return c.json({ error: "missing_params", hint: "?mission=&slice=" }, 400);
    return c.json({ error: "narrative_not_found" }, 404);
  });

  return app;
}
