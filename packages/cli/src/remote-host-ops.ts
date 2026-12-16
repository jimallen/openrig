import { remoteDaemonClientForHost } from "./host-registry-transport.js";
import { connectionProvablyNotSent, type DaemonClient, DaemonConnectionError, DaemonTimeoutError, transportErrorMayHaveArrived } from "./client.js";
import { PeerUidUnverifiedError } from "./peer-uid-unverified.js";
import { redactHostUrlInText } from "@openrig/daemon/host-url-display";
import { loadHostRegistry, resolveHost, classifyHttpFailedStep, classifyHttpError } from "./host-registry.js";
import { resolveOriginSelfHostId, type LifecycleDeps } from "./daemon-lifecycle.js";
import type { FailedStep } from "./cross-host-types.js";
import { refusalHintLine } from "./daemon-refusal.js";

export interface RemoteHostDeps {
  clientFactory: (url: string) => DaemonClient;
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  /**
   * A4: present ⇒ `runRemoteHttpOp` resolves THIS host's `selfHostId` (fail-open) and stamps the origin
   * TRIPLE on the remote request so the remote daemon renders the ORIGIN host. Absent (some test mocks)
   * ⇒ the 2-part header stamps, fail-open — no new failure mode. The 8 command modules that call this
   * pass their command deps (which carry `lifecycleDeps`), so the production remote path stamps the triple.
   */
  lifecycleDeps?: LifecycleDeps;
}

export interface RemoteOpResult {
  ok: boolean;
  failedStep: FailedStep;
  status?: number;
  data?: unknown;
  error?: string;
  /** The request may have reached the remote and been acted on, but no usable answer came back: a timeout, a
   *  connection reset or dropped mid-request, or an unreadable response. Unset when the connection provably
   *  never reached the remote. A caller whose request writes must not read such a failure as "not done". */
  outcomeUnknown?: true;
}

// The connection failures that prove the request never reached the remote daemon are the client's one rule
// (requestProvablyNotSent, client.ts), recorded on the error as provablyNotSent; every local write reads it too (workspaces-o9o.169).

function requestMayHaveArrived(err: unknown): boolean {
  if (err instanceof PeerUidUnverifiedError) return false;
  if (err instanceof DaemonTimeoutError) return transportErrorMayHaveArrived(err);
  // The client records a proven no-send itself, including fetch's bad-port refusal, which has no cause code.
  if (err instanceof DaemonConnectionError) return err.provablyNotSent !== true && !connectionProvablyNotSent(err.causeCode);
  return true;
}

export async function runRemoteHttpOp(
  hostId: string,
  method: "GET" | "POST",
  apiPath: string,
  body: unknown,
  deps: RemoteHostDeps,
  // OPR.0.4.6.MH4 — optional per-call deadline (additive; absent = the
  // DaemonClient default). Every remote call site names its own budget.
  opts: { json?: boolean; timeoutMs?: number | undefined },
): Promise<RemoteOpResult> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const registry = loader();
  if (!registry.ok) {
    return { ok: false, failedStep: "remote-daemon-unreachable", error: registry.error };
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    return { ok: false, failedStep: "remote-daemon-unreachable", error: resolved.error };
  }
  const host = resolved.host;

  if (host.transport === "ssh") {
    return { ok: false, failedStep: "remote-command-failed", error: `host ${hostId} uses SSH transport; HTTP --host not available` };
  }

  const httpHost = host;
  // A4: the SINGLE remote-origin construction for the 8 modules that route through this chokepoint —
  // stamp the origin triple (fail-open to 2-part when the local selfHostId is unavailable / no lifecycleDeps).
  const originSelfHostId = deps.lifecycleDeps ? await resolveOriginSelfHostId(deps.lifecycleDeps) : undefined;
  const client = remoteDaemonClientForHost(deps.clientFactory, httpHost, originSelfHostId);
  const requestOptions = opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};

  try {
    const res = method === "POST"
      ? await client.post<unknown>(apiPath, body, requestOptions)
      : await client.get<unknown>(apiPath, requestOptions);

    const failedStep = classifyHttpFailedStep(res.status);
    if (failedStep !== "none") {
      // Carry the origin response body on failures too (additive): the
      // remote route's own error text is the honest detail a caller
      // surfaces beside the step class.
      return { ok: false, failedStep, status: res.status, error: `HTTP ${String(res.status)}`, data: res.data };
    }
    if (refusalHintLine(res.data) !== null) {
      return { ok: false, failedStep: "remote-command-failed", status: res.status, error: `HTTP ${String(res.status)}`, data: res.data };
    }
    return { ok: true, failedStep: "none", status: res.status, data: res.data };
  } catch (err) {
    return {
      ok: false,
      failedStep: classifyHttpError(err),
      error: redactHostUrlInText((err as Error).message, httpHost),
      ...(requestMayHaveArrived(err) ? { outcomeUnknown: true as const } : {}),
    };
  }
}

export async function resolveRemoteRigId(
  hostId: string,
  handle: string,
  deps: RemoteHostDeps,
): Promise<{ ok: true; rigId: string } | { ok: false; error: string; refusalBody?: unknown }> {
  const psResult = await runRemoteHttpOp(hostId, "GET", "/api/ps?includeArchived=true", undefined, deps, {});
  if (!psResult.ok) return { ok: false, error: `cannot resolve rig on host ${hostId}: ${psResult.error ?? "unknown error"}`, ...(refusalHintLine(psResult.data) !== null ? { refusalBody: psResult.data } : {}) };
  if (!Array.isArray(psResult.data)) {
    return {
      ok: false,
      error: `cannot resolve rig on host ${hostId}: unexpected rig list response${psResult.status !== undefined ? ` (HTTP ${String(psResult.status)})` : ""}`,
      ...(refusalHintLine(psResult.data) !== null ? { refusalBody: psResult.data } : {}),
    };
  }

  const rigs = psResult.data as { rigId: string; name: string; archivedAt?: string | null }[];

  const exactId = rigs.find((r) => r.rigId === handle);
  if (exactId) return { ok: true, rigId: exactId.rigId };

  const byName = rigs.filter((r) => r.name === handle && !r.archivedAt);
  const [singleMatch] = byName;
  if (byName.length === 1 && singleMatch) return { ok: true, rigId: singleMatch.rigId };
  if (byName.length > 1) {
    return { ok: false, error: `ambiguous rig name "${handle}" on host ${hostId}: ${String(byName.length)} active rigs share that name. Use the rig id instead.` };
  }
  return { ok: false, error: `rig "${handle}" not found on host ${hostId}` };
}
