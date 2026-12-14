// OPR.0.4.6.MH2 FR-2 + FR-7: the single-host READ-THROUGH, its HTTP edge. workspaces-o9o.183 moved this middleware out of
// src/domain/hosts/read-through.ts, which keeps the rule (decideReadThrough) and the forward plan over plain
// values; this file reads a Hono request, performs the HTTP relay, and writes the answer back. Mounted on /api/* ahead of the route
// table (server.ts), after the browser boundary.
import type { Context, Next } from "hono";
import type { CredentialFileReader } from "../domain/credential-file.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { loadHostRegistry } from "../domain/hosts/hosts-registry-reader.js";
import type { HttpRemoteDaemonClient } from "../adapters/remote-daemon-http.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import { decideReadThrough, planForwardReadThrough, READ_THROUGH_TIMEOUT_MS } from "../domain/hosts/read-through.js";
import "../routes/app-context.js";

const MH3_BOUNDARY_MESSAGE =
  "acting on a remote host is the MH-3 routing lane; the MH-2 read-through forwards allowlisted GET reads only";

/** The param-intercept middleware (arch E2 ruling): consumes the `?host=` envelope for remote reads and passes everything
 *  else through untouched. `credentialFiles` (workspaces-o9o.151) reads hosts.yaml under the credential rule. `remoteDaemonsFor`
 *  (workspaces-o9o.161) gives the port to the origin daemon for one request (the adapter side decides its transport). */
export function hostReadThrough(credentialFiles: CredentialFileReader, remoteDaemonsFor: (c: Context) => Pick<HttpRemoteDaemonClient, "requestRaw">) {
  return async (c: Context, next: Next): Promise<Response | undefined> => {
    const decision = decideReadThrough({ method: c.req.method, path: c.req.path, hostParam: c.req.query("host"), selfHostId: getSelfHostId() });
    if (decision.kind === "local") { await next(); return undefined; }
    if (decision.kind === "refuse") {
      if (decision.reason === "cross-host-write") return c.json({ error: "cross_host_write_refused", boundary: "MH-3", hostId: decision.hostId, method: decision.method, path: decision.path, message: MH3_BOUNDARY_MESSAGE }, 405);
      return c.json({ error: "read_through_path_not_allowed", boundary: "MH-3", hostId: decision.hostId, path: decision.path, message: MH3_BOUNDARY_MESSAGE }, 403);
    }
    const fail = (detail: string, failureClass: string, remoteStatus?: number) =>
      c.json({ error: "remote_read_failed", hostId: decision.hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), detail }, 502);
    // Same injected-loader seam as the write twin: tests swap the registry loader; production reads the registry.
    const registryLoader = c.get("hostRegistryLoader");
    const reg = (registryLoader ?? (() => loadHostRegistry(credentialFiles, getDefaultOpenRigPath("hosts.yaml"))))();
    const planned = planForwardReadThrough(decision.hostId, { path: c.req.path, query: new URL(c.req.url).search }, reg);
    if (planned.kind === "refused") return fail(planned.reason === "unsupported-transport"
      ? `host '${decision.hostId}' is SSH-declared; the read-through requires an http-transport registry entry (url)`
      : planned.detail, planned.reason);
    if (!reg.ok) return fail(reg.error, "registry");
    const host = reg.registry.hosts.find((entry) => entry.id === planned.plan.hostId);
    if (!host || host.transport !== "http") return fail(`host '${decision.hostId}' is SSH-declared; the read-through requires an http-transport registry entry (url)`, "unsupported-transport");
    // The plan holds only a host id, path and stripped query. HTTP and raw response bytes stay at this edge.
    const forwardPath = `${planned.plan.path}${planned.plan.query ? `?${planned.plan.query}` : ""}`;
    const result = await remoteDaemonsFor(c).requestRaw(host, forwardPath, { timeoutMs: READ_THROUGH_TIMEOUT_MS });
    if (result.ok) return new Response(result.bodyText, { status: result.status, headers: { "Content-Type": result.contentType } });
    if (result.kind === "timeout") return fail(
      result.phase === "body"
        ? `remote read timed out: response headers arrived (HTTP ${String(result.status)}) but the body never completed`
        : `remote read timed out after ${String(READ_THROUGH_TIMEOUT_MS)}ms`,
      "unreachable", result.status,
    );
    return fail(result.detail, "unreachable");
  };
}
