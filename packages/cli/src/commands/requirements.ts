import nodePath from "node:path";
import { Command } from "commander";
import { DaemonClient } from "../client.js";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  isDaemonServerError,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
  reportWithheldCredentialRefusal,
} from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { buildUpBody } from "../up-request.js";

function handleRequirementsGuidedRefusal(
  res: { status: number; data: unknown },
  json: boolean,
): boolean {
  if (reportGuidedRedirect(res, json)) return true;
  if (reportWithheldCredentialRefusal(res)) return true;
  const payload = decodeRefusalPayload(res.data);
  if (refusalHintLine(payload) === null) return false;
  if (json) {
    if (printJsonRefusal(payload)) {
      if (isDaemonServerError(res)) process.exitCode = 2;
      return true;
    }
    return false;
  }
  console.error(formatHumanRefusal(payload, res.status));
  printRefusalHint(payload);
  process.exitCode = isDaemonServerError(res) ? 2 : 1;
  return true;
}

export function requirementsCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("requirements").description("Check requirements for a rig spec or bundle");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getTarget(deps: StatusDeps, json?: boolean) {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    // Only the recorded local-daemon branch has a PID; URL/config targets may be remote.
    return { client: deps.clientFactory(getDaemonUrl(status)), local: status.pid !== undefined };
  }

  cmd
    .argument("<spec>", "Path to rig spec YAML file or .rigbundle archive")
    .option("--json", "Output as parseable JSON")
    .action(async (spec: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const target = await getTarget(deps, opts.json);
      if (!target) { process.exitCode = 1; return; }
      const { client, local } = target;

      const sourceRef = local ? nodePath.resolve(spec) : spec;
      const res = await client.post<Record<string, unknown>>("/api/bootstrap/plan", buildUpBody({
        sourceRef,
        ...(/\.rigbundle$/i.test(sourceRef) ? { sourceKind: "rig_bundle" } : {}),
      }));

      if (handleRequirementsGuidedRefusal(res, Boolean(opts.json))) return;

      if (isDaemonResponseError(res)) {
        if (opts.json) console.log(JSON.stringify(res.data));
        else console.error(res.data["errors"] ?? res.data["error"] ?? "Failed to check requirements");
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }

      const stages = (res.data["stages"] as Array<{ stage: string; status: string; detail: unknown }>) ?? [];
      const reqStage = stages.find((s) => s.stage === "probe_requirements");
      const planStage = stages.find((s) => s.stage === "build_install_plan");
      const detail = reqStage?.detail as { probed: number; results?: Array<{ name: string; kind: string; status: string; detectedPath: string | null }> } | undefined;

      if (opts.json) {
        const results = detail?.results ?? [];
        const allMet = results.length === 0 || results.every((r) => r.status === "installed");
        console.log(JSON.stringify({ requirements: reqStage?.detail, installPlan: planStage?.detail }));
        if (!allMet) process.exitCode = 1;
        return;
      }

      if (!detail?.results || detail.results.length === 0) {
        console.log("No requirements declared.");
        return;
      }

      console.log("REQUIREMENTS");
      let allMet = true;
      for (const r of detail.results) {
        const statusIcon = r.status === "installed" ? "OK" : r.status === "missing" ? "MISSING" : r.status.toUpperCase();
        console.log(`  ${statusIcon.padEnd(12)} ${r.kind.padEnd(16)} ${r.name}${r.detectedPath ? ` (${r.detectedPath})` : ""}`);
        if (r.status !== "installed") allMet = false;
      }

      if (allMet) {
        console.log("\nAll requirements met.");
      } else {
        console.log("\nSome requirements not met.");
        process.exitCode = 1;
      }
    });

  return cmd;
}
