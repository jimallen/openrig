// OF-102: read and record a rig's spec source (rigs.spec_source_path). Mounted at /api/rigs/:rigId/spec-source.
//
// What is recorded here decides which startup files, culture and `local:` personas a later plain `--fresh` launch or
// `--fresh` restore delivers into a live seat, so a seat must not be able to point its rig at a spec it wrote itself.
// Two gates on the write (reading is open):
//  1. The spec file must be one a seat could not have written: it must lie, by its REAL location, under a trusted
//     spec root and pass the ownership and placement rules `rig seat set-mcp --spec` applies (Jim, 2026-10-26,
//     "Trusted folders instead"). The roots are the MCP ones (released copies, spec library) plus this route's own,
//     <OPENRIG_HOME>/shared-docs/rigs, taken from the daemon's home and never from the caller. That one takes EXACTLY
//     <root>/<name>/rig.yaml by real location, <name> being this rig's name or its spec's name: sandboxed Codex seats
//     get <root>/<rig>/state/<pod> as a writable folder, so nothing deeper may qualify. No other caller's roots
//     change. Whoever asks, a spec outside the roots is refused.
//  2. When the daemon was started with an operator bearer (OPENRIG_AUTH_BEARER_TOKEN) the call must carry it, as the
//     rig-mode writes do. With none configured the trusted-root rule alone gates the write.
import nodePath from "node:path";
import { Hono } from "hono";
import { authBearerTokenMiddleware, presentedBearer } from "../middleware/auth-bearer-token.js";
import type { EventBus } from "../domain/event-bus.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { RigRecords } from "../domain/rig-records.js";
import { broadcastOver } from "../domain/rig-record-lifecycle.js";
import { RigSpecSourceService, type SpecSourceRefusalCode } from "../domain/rig-spec-source-service.js";
import { specSourceTrustOf } from "../domain/recorded-spec-source-judge.js";
import { nodeSpecSourceFiles } from "../adapters/node-guarded-file-reader.js";
import type { SeatLifecycleDeps } from "../domain/seat-lifecycle-service.js";
import { resolveSharedDocsRigsRoot } from "../openrig-compat.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { rigId as mintRigId } from "../domain/rig-id.js";

export interface RigSpecSourceRoutesOpts {
  /** The operator bearer token the daemon was started with; null/absent when none is configured. */
  bearerToken?: string | null;
  /** This route's own trusted root. Default: <OPENRIG_HOME>/shared-docs/rigs of this daemon. */
  sharedDocsRigsRoot?: string;
}

function statusOf(code: SpecSourceRefusalCode): 400 | 404 | 409 | 503 {
  if (code === "rig_records_unavailable") return 503;
  if (code === "rig_not_found") return 404;
  if (code === "missing_operator" || code === "missing_path" || code === "path_not_absolute") return 400;
  return 409;
}

export function rigSpecSourceRoutes(opts?: RigSpecSourceRoutesOpts): Hono {
  const router = new Hono();
  const requireOperator = authBearerTokenMiddleware({ expectedToken: opts?.bearerToken ?? null , credential: "operator" });
  const sharedDocsRigsRoot = () => opts?.sharedDocsRigsRoot ?? resolveSharedDocsRigsRoot();

  const service = (c: { get: (key: string) => unknown }) => {
    // The MCP trust roots (released copies, spec library) and their judging io, read here, never widened for them.
    const mcpTrust = c.get("mcpTrust" as never) as SeatLifecycleDeps["mcpTrust"] | undefined;
    if (!mcpTrust) return null;
    return new RigSpecSourceService({
      rigRepo: c.get("rigRepo" as never) as RigRepository,
      rigRecords: c.get("rigRecords") as RigRecords | undefined,
      broadcast: broadcastOver(c.get("eventBus" as never) as EventBus),
      trust: specSourceTrustOf(nodeSpecSourceFiles, mcpTrust, sharedDocsRigsRoot),
    });
  };

  const unconfigured = { ok: false, code: "path_trust_unconfigured", message: "This daemon has no path trust configured, so a spec source cannot be judged." } as const;

  router.get("/", (c) => {
    const svc = service(c);
    if (!svc) return c.json(unconfigured, 503);
    const result = svc.show(mintRigId(c.req.param("rigId")!));
    return c.json(result, result.ok ? 200 : 404);
  });

  router.post("/", requireOperator, async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const transport = transportSenderSession(c);
    const operator = transport ?? (typeof body["operator"] === "string" ? body["operator"].trim() : "");
    const svc = service(c);
    if (!svc) return c.json(unconfigured, 503);
    const result = svc.set({
      rigId: mintRigId(c.req.param("rigId")!),
      path: typeof body["path"] === "string" ? body["path"] : "",
      operator,
      operatorIdentity: transport ? "transport:v1" : "claimed:v1",
      authorizedBy: opts?.bearerToken && presentedBearer(c.req.header("authorization"), [opts.bearerToken]) === "matches"
        ? "operator_bearer" : "trusted_spec_root",
    });
    return c.json(result, result.ok ? 200 : statusOf(result.code));
  });

  return router;
}
