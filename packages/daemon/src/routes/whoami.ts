import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { WhoamiAmbiguousError } from "../domain/whoami-service.js";
import { nodeId as mintNodeId } from "../domain/node-id.js";
import { seatCredentialAnswer } from "./require-sender-identity.js";

export function whoamiRoutes(): Hono {
  const router = createRouteApp();

  router.get("/", (c) => {
    const svc = c.get("whoamiService");
    if (!svc) return c.json({ error: "whoami_unavailable" }, 503);
    const nodeId = c.req.query("nodeId");
    const sessionName = c.req.query("sessionName");
    const targetRepo = c.req.query("targetRepo");
    // OPR.0.4.0.27: the CLI opts into compact (skips contextUsage/runtimeContext
    // compute). A direct /api/whoami with NO compact param stays FULL (API
    // back-compat for external consumers).
    const compact = c.req.query("compact") === "1";
    const permissionDiagnostics = c.req.query("diagnostics") === "permission";

    const identifier = nodeId ?? sessionName;
    if ((!nodeId && !sessionName) || identifier === undefined) {
      return c.json({
        error: "Missing query parameter: provide nodeId or sessionName. Run rig ps --nodes to find available sessions.",
      }, 400);
    }

    try {
      const result = svc.resolve({
        nodeId: nodeId ? mintNodeId(nodeId) : undefined,
        sessionName: sessionName ?? undefined,
        targetRepoOverride: targetRepo ?? undefined,
        compact,
      });

      if (!result) {
        return c.json({
          error: `Session or node '${identifier}' not found in any managed rig. Check available sessions with: rig ps --nodes`,
        }, 404);
      }

      if (permissionDiagnostics) {
        const maybeDep = <T>(value: T): T | undefined => value;
        const observer = maybeDep(c.get("permissionDriftObserver"));
        if (observer) result.permissionDrift = observer.diagnose(result.identity.nodeId);
      }

      return c.json({ ...result, seatCredentialAccepted: seatCredentialAnswer(c).kind === "seat" });
    } catch (err) {
      if (err instanceof WhoamiAmbiguousError) {
        return c.json({ error: err.message }, 409);
      }
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  return router;
}
