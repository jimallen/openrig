// OF-102: read and record a rig's spec source (rigs.spec_source_path). Mounted at /api/rigs/:rigId/spec-source.
//
// What is recorded here decides which startup files, culture and `local:` personas a later plain `--fresh` launch or
// `--fresh` restore delivers into a live seat, so a seat must not be able to point its rig at a spec it wrote itself.
// The write is gated (reading is open):
//  1. The spec file must be one a seat could not have written: it must lie, by its REAL location, under a trusted
//     spec root and pass the ownership and placement rules `rig seat set-mcp --spec` applies (Jim, 2026-10-26,
//     "Trusted folders instead"). The roots are the MCP ones (released copies, spec library) plus this route's own,
//     <OPENRIG_HOME>/shared-docs/rigs, taken from the daemon's home and never from the caller. That one takes EXACTLY
//     <root>/<name>/rig.yaml by real location, <name> being this rig's name or its spec's name: sandboxed Codex seats
//     get <root>/<rig>/state/<pod> as a writable folder, so nothing deeper may qualify. No other caller's roots
//     change. Whoever asks, a spec outside the roots is refused.
//  2. workspaces-06u5: there is no operator bearer any more; like every /api route, this one is reached only by a trusted peer (the
//     peer-trust gate). Every write is recorded as authorized by the trusted root; "operator_bearer" stays in the record type only
//     because earlier events carry it.
import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { RigSpecSourceService, SpecSourceRefusalCode } from "../domain/rig-spec-source-service.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { rigId as mintRigId } from "../domain/rig-id.js";

function statusOf(code: SpecSourceRefusalCode): 400 | 404 | 409 | 503 {
  if (code === "rig_records_unavailable" || code === "spec_host_identity_unavailable") return 503;
  if (code === "rig_not_found") return 404;
  if (code === "missing_operator" || code === "missing_path" || code === "path_not_absolute") return 400;
  return 409;
}

export function rigSpecSourceRoutes(): Hono {
  const router = createRouteApp();
  const service = (c: { get: (key: string) => unknown }): RigSpecSourceService | null =>
    (c.get("rigSpecSourceService") as RigSpecSourceService | undefined) ?? null;

  const unconfigured = { ok: false, code: "path_trust_unconfigured", message: "This daemon has no path trust configured, so a spec source cannot be judged." } as const;

  router.get("/", (c) => {
    const svc = service(c);
    if (!svc) return c.json(unconfigured, 503);
    const result = svc.show(mintRigId(c.req.param("rigId") ?? ""));
    return c.json(result, result.ok ? 200 : 404);
  });

  router.post("/", async (c) => {
    const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    const transport = transportSenderSession(c);
    const operator = transport ?? (typeof body["operator"] === "string" ? body["operator"].trim() : "");
    const svc = service(c);
    if (!svc) return c.json(unconfigured, 503);
    const result = svc.set({
      rigId: mintRigId(c.req.param("rigId") ?? ""),
      path: typeof body["path"] === "string" ? body["path"] : "",
      operator,
      operatorIdentity: transport ? "transport:v1" : "claimed:v1",
      authorizedBy: "trusted_spec_root",
    });
    return c.json(result, result.ok ? 200 : statusOf(result.code));
  });

  return router;
}
