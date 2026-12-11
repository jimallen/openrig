import { createRouteApp } from "../middleware/json-body-error.js";
import type { Hono } from "hono";

export const wakeResolveRoutes: Hono = createRouteApp();

// L3b — resolve a seat[@generation] to a resume token (or a refuse-and-teach
// listing) for `rig ask --wake <seat>`. Read-only; no execution here (the CLI
// runs the wake with the returned token).
wakeResolveRoutes.post("/", async (c) => {
  const svc = c.get("wakeResolveService");
  if (!svc) return c.json({ error: "wake_resolve_unavailable" }, 503);
  const body: { seat?: string; generation?: number } = await c.req.json<{ seat?: string; generation?: number }>().catch(() => ({}));

  if (!body.seat) {
    return c.json({ error: "Missing required field: seat" }, 400);
  }

  return c.json(svc.resolve(body.seat, body.generation));
});
