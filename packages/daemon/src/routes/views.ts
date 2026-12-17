import { jsonBody } from "./json-body.js";
import { projectMission } from "../domain/workspace/project-read.js";
import { selectedProjectFromContext, projectReadResponse } from "./project-read-http.js";
import type { Hono, Context } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { ViewProjector } from "../domain/view-projector.js";
import { ViewProjectorError } from "../domain/view-projector.js";
import { queryLimit } from "./query-limit.js";
import { fileIoOf } from "./file-io-of.js";

/**
 * Coordination L5 — View HTTP routes (PL-004 Phase B).
 *
 * Backs `rig view` CLI verb. Lists registered views (built-in + custom),
 * runs view queries, and exposes view.changed SSE for downstream consumers
 * (PL-005 Operator Status / PL-006 Mission Control / PL-008 progress).
 *
 * Per Phase A R1 SSE route-order lesson (slice IMPL § Audit Row 12):
 * SSE/static routes are mounted BEFORE the bare-param /:name catchall.
 */
export function viewsRoutes(): Hono {
  const app = createRouteApp();

  function getProjector(c: Context): ViewProjector {
    const projector = c.get("viewProjector");
    if (!projector) throw new Error("viewProjector is not wired into this app");
    return projector;
  }
  function getEventBus(c: Context): EventBus {
    return c.get("eventBus");
  }

  function errorResponse(c: { json: (body: unknown, status?: number) => Response }, err: unknown): Response {
    if (err instanceof ViewProjectorError) {
      const status = err.code === "view_not_found" ? 404
        : err.code === "view_name_reserved" ? 409
        : err.code === "view_query_failed" ? 400
        : err.code === "view_definition_invalid" || err.code === "view_definition_not_read_only" ? 400
        : 500;
      return c.json({ error: err.code, message: err.message }, status);
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  // POST /custom/register — register/update custom view.
  app.post("/custom/register", async (c) => {
    const body = await jsonBody<{
      viewName?: string;
      definition?: string;
      registeredBySession?: string;
    }>(c);
    if (!body.viewName) return c.json({ error: "viewName is required" }, 400);
    if (!body.definition) return c.json({ error: "definition is required" }, 400);
    if (!body.registeredBySession) return c.json({ error: "registeredBySession is required" }, 400);
    try {
      const view = getProjector(c).registerCustomView({
        viewName: body.viewName,
        definition: body.definition,
        registeredBySession: body.registeredBySession,
      });
      return c.json(view, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // GET /list — built-in + custom view names.
  // MUST precede /:viewName so the literal path wins.
  app.get("/list", (c) => {
    return c.json(getProjector(c).list());
  });

  // ---- SSE for view.changed events ----
  // Generic SSE that emits ALL view.changed events. Per Phase A R1 lesson:
  // mount BEFORE /:viewName catchall.
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (event.type !== "view.changed") return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        const ignoreSseWriteError = (): void => undefined;
        stream.writeSSE(sse).catch(ignoreSseWriteError);
      });
      try {
        await new Promise<void>((resolve) => { stream.onAbort(() => { resolve(); }); });
      } finally {
        unsubscribe();
      }
    });
  };
  app.get("/sse", sseHandler);
  app.get("/watch", sseHandler);

  // GET /:viewName/sse — view-specific SSE filtered by viewName.
  // The /:viewName/sse path is more specific than /:viewName so Hono
  // dispatches it correctly even with the catchall registered later.
  app.get("/:viewName/sse", (c) => {
    const viewName = c.req.param("viewName");
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (event.type !== "view.changed") return;
        if (event.viewName !== viewName) return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        const ignoreSseWriteError = (): void => undefined;
        stream.writeSSE(sse).catch(ignoreSseWriteError);
      });
      try {
        await new Promise<void>((resolve) => { stream.onAbort(() => { resolve(); }); });
      } finally {
        unsubscribe();
      }
    });
  });

  // GET /:viewName — run a view (built-in or custom).
  // Comes LAST so /list, /sse, /watch, /:viewName/sse all win.
  app.get("/:viewName", async (c) => {
    const viewName = c.req.param("viewName");
    const rawRig = c.req.query("rig");
    const rig = rawRig !== undefined && rawRig.length > 0 ? rawRig : undefined;
    // The projector clamps the limit to 1-1000 itself, so only NaN fails, and
    // only on a view that binds it.
    const parsed = queryLimit(c, { boundIntoSql: false, used: getProjector(c).bindsLimit(viewName) });
    if (!parsed.ok) return parsed.response;
    const limit = parsed.limit;
    // S27 — the execution view scopes by mission (release-scoped default derived
    // in the module; --mission widens/narrows).
    const rawMission = c.req.query("mission");
    const mission = rawMission !== undefined && rawMission.length > 0 ? rawMission : undefined;
    try {
      let project;
      try {
        project = viewName === "execution" ? selectedProjectFromContext(c) : null;
        if (project && mission) projectMission(fileIoOf(c).reader, project, mission);
      } catch (err) { return projectReadResponse(err); }
      const result = await getProjector(c).show(viewName, { rig, limit, mission, project });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  return app;
}
