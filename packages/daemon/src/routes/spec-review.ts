import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { SpecReviewError, type SourceState } from "../domain/spec-review-service.js";

export function specReviewRoutes(): Hono {
  const router = createRouteApp();

  router.post("/rig", async (c) => {
    const svc = c.get("specReviewService");
    if (!svc) return c.json({ error: "spec_review_unavailable" }, 503);
    const body = await c.req.json<{ yaml: string; sourceState?: SourceState }>();

    if (!body.yaml) {
      return c.json({ error: "Missing required field: yaml" }, 400);
    }

    try {
      const review = svc.reviewRigSpec(body.yaml, body.sourceState ?? "draft");
      return c.json(review);
    } catch (err) {
      if (err instanceof SpecReviewError) {
        return c.json({ errors: err.errors }, 400);
      }
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  router.post("/agent", async (c) => {
    const svc = c.get("specReviewService");
    if (!svc) return c.json({ error: "spec_review_unavailable" }, 503);
    const body = await c.req.json<{ yaml: string; sourceState?: SourceState }>();

    if (!body.yaml) {
      return c.json({ error: "Missing required field: yaml" }, 400);
    }

    try {
      const review = svc.reviewAgentSpec(body.yaml, body.sourceState ?? "draft");
      return c.json(review);
    } catch (err) {
      if (err instanceof SpecReviewError) {
        return c.json({ errors: err.errors }, 400);
      }
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  return router;
}
