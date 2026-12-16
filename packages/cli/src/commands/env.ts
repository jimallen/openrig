import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { daemonResponseExitCode, formatHumanRefusal, isDaemonResponseError, isDaemonServerError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

const LONG_RUNNING_TIMEOUT_MS = 45_000;

function handleEnvGuidedRefusal(response: { status: number; data: unknown }, json: boolean): boolean {
  if (reportGuidedRedirect(response, json)) return true;
  if (json && printJsonRefusal(response.data)) {
    const code = daemonResponseExitCode(response);
    process.exitCode = code === 0 ? 1 : code;
    return true;
  }
  if (!json && refusalHintLine(response.data) !== null) {
    console.error(formatHumanRefusal(response.data, response.status));
    printRefusalHint(response.data);
    const code = daemonResponseExitCode(response);
    process.exitCode = code === 0 ? 1 : code;
    return true;
  }
  return false;
}

export function envCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("env")
    .description("Inspect and control rig environment services for service-backed rigs and managed apps")
    .addHelpText("after", `
Examples:
  rig env status secrets-manager
  rig env logs secrets-manager vault
  rig env down secrets-manager
`);
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps, json?: boolean): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  async function resolveRigId(client: DaemonClient, rigRef: string, json = false): Promise<string | null> {
    const summaries = await client.get<{ id: string; name: string }[] | { error?: string } | null | undefined>("/api/rigs/summary");
    if (handleEnvGuidedRefusal(summaries, json)) return null;
    if (isDaemonResponseError(summaries)) {
      const error = !Array.isArray(summaries.data) ? summaries.data?.error : undefined;
      throw new Error(error ?? `Failed to list rigs (HTTP ${String(summaries.status)})`);
    }
    if (!Array.isArray(summaries.data)) throw new Error("The daemon returned an invalid rig summary.");
    const match = summaries.data.find((r) => r.name === rigRef || r.id === rigRef);
    if (!match) throw new Error(`Rig '${rigRef}' not found`);
    return match.id;
  }

  // rig env status <rig>
  cmd
    .command("status")
    .argument("<rig>", "Rig name or ID")
    .option("--json", "JSON output")
    .action(async (rig: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) { process.exitCode = 1; return; }

      let rigId: string | null;
      try { rigId = await resolveRigId(client, rig, Boolean(opts.json)); } catch (err) {
        console.error((err as Error).message); process.exitCode = 1; return;
      }
      if (!rigId) return;

      const res = await client.get<Record<string, unknown> | null | undefined>(`/api/rigs/${encodeURIComponent(rigId)}/env`);
      if (handleEnvGuidedRefusal(res, Boolean(opts.json))) return;

      if (isDaemonResponseError(res)) {
        if (opts.json) console.log(JSON.stringify(res.data, null, 2));
        else console.error(res.data?.["error"] ?? `Failed to get service status (HTTP ${String(res.status)})`);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }

      if (!res.data) {
        console.error(`Daemon returned empty service status response (HTTP ${String(res.status)}).`);
        process.exitCode = 1;
        return;
      }

      if (!res.data["hasServices"]) {
        console.log("No services configured for this rig.");
        return;
      }

      const receipt = res.data["receipt"] as Record<string, unknown> | null;
      const probeStatus = res.data["probeStatus"];
      if (probeStatus === "stale" || probeStatus === "no_orchestrator") {
        const probeError = res.data["probeError"];
        console.error(`Service status is ${probeStatus === "stale" ? "stale" : "unverified"} (probe: ${probeStatus}); ${receipt ? "showing the saved receipt" : "no saved receipt is available"}.${typeof probeError === "string" && probeError ? ` ${probeError}` : ""}`);
      }

      if (!receipt) {
        console.log("Services configured but no receipt available yet.");
        return;
      }

      const kind = typeof res.data["kind"] === "string" ? res.data["kind"] : "unknown";
      const projectName = typeof res.data["projectName"] === "string" ? res.data["projectName"] : "unknown";
      console.log(`Env: ${kind} (${projectName})`);
      const services = receipt["services"] as { name: string; status: string; health?: string | null }[] | undefined;
      if (services) {
        for (const svc of services) {
          const health = svc.health ? ` (${svc.health})` : "";
          console.log(`  ${svc.name}: ${svc.status}${health}`);
        }
      }
    });

  // rig env logs <rig> [service]
  cmd
    .command("logs")
    .argument("<rig>", "Rig name or ID")
    .argument("[service]", "Specific service name")
    .option("--tail <n>", "Number of lines", "100")
    .action(async (rig: string, service: string | undefined, opts: { tail: string }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      let rigId: string | null;
      try { rigId = await resolveRigId(client, rig); } catch (err) {
        console.error((err as Error).message); process.exitCode = 1; return;
      }
      if (!rigId) return;

      const params = new URLSearchParams({ tail: opts.tail });
      if (service) params.set("service", service);

      const res = await client.get<{ ok: boolean; output?: string; error?: string }>(
        `/api/rigs/${encodeURIComponent(rigId)}/env/logs?${params.toString()}`,
      );
      if (handleEnvGuidedRefusal(res, false)) return;

      if (isDaemonResponseError(res) || !res.data.ok) {
        console.error(res.data.error ?? `Failed to get logs (HTTP ${String(res.status)})`);
        process.exitCode = 1;
        return;
      }

      console.log(res.data.output ?? "");
    });

  // rig env down <rig> [--volumes]
  cmd
    .command("down")
    .argument("<rig>", "Rig name or ID")
    .option("--volumes", "Also remove volumes")
    .action(async (rig: string, opts: { volumes?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      let rigId: string | null;
      try { rigId = await resolveRigId(client, rig); } catch (err) {
        console.error((err as Error).message); process.exitCode = 1; return;
      }
      if (!rigId) return;

      const res = await client.post<{ ok: boolean; error?: string; kept?: string }>(
        `/api/rigs/${encodeURIComponent(rigId)}/env/down`,
        { volumes: opts.volumes ?? false },
        { timeoutMs: LONG_RUNNING_TIMEOUT_MS },
      );
      if (handleEnvGuidedRefusal(res, false)) return;

      if (isDaemonResponseError(res) || !res.data.ok) {
        console.error(res.data.error ?? `Failed to stop services (HTTP ${String(res.status)})`);
        process.exitCode = 1;
        return;
      }

      console.log(res.data.kept ?? `Services stopped for ${rig}.`);
    });

  return cmd;
}
