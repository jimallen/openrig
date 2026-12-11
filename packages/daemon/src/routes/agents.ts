import { createRouteApp } from "../middleware/json-body-error.js";
import { validateAgentSpecFromYaml } from "../domain/spec-validation-service.js";
import type { Hono } from "hono";

export const agentsRoutes: Hono = createRouteApp();

// POST /api/agents/validate
agentsRoutes.post("/validate", async (c) => {
  const body = await c.req.text();
  if (!body.trim()) {
    return c.json({ valid: false, errors: ["Empty YAML body"] }, 400);
  }
  const result = validateAgentSpecFromYaml(body);
  return c.json(result);
});
