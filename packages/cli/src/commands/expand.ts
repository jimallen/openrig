import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { readFileSync } from "node:fs";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Same ceiling `rig create` and `rig bundle` use for a request that launches seats. */
export const EXPAND_TIMEOUT_MS = 120_000;

interface ExpandResult {
  ok: boolean;
  status?: "ok" | "partial" | "failed";
  podId?: string;
  podNamespace?: string;
  nodes?: { logicalId: string; nodeId: string; status: string; error?: string; sessionName?: string }[];
  warnings?: string[];
  retryTargets?: string[];
  code?: string;
  error?: string;
}

export function expandCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("expand").description("Add a pod to a running rig");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .argument("<rig-id>", "ID of the target rig")
    .argument("<pod-fragment-path>", "Path to YAML pod fragment file")
    .option("--json", "JSON output for agents")
    .option("--rig-root <path>", "Root directory for agent resolution")
    .option("--task <ref>", "The task every seat of the pod is added for (an open task id, for example a bead id). Required: the daemon refuses a seat with no task (task_required), and, when a task tracker is configured (seat_tasks.command), one the tracker does not report open for each new seat (task_not_open) or cannot check (task_unknown). Recorded on each seat")
    .action(async (rigId: string, fragmentPath: string, opts: { json?: boolean; rigRoot?: string; task?: string }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;

      // Read and parse YAML fragment
      let fileContent: string;
      try {
        fileContent = readFileSync(fragmentPath, "utf-8");
      } catch {
        console.error(`Cannot read file: ${fragmentPath}`);
        process.exitCode = 1;
        return;
      }

      let parsed: Record<string, unknown>;
      try {
        // Dynamic import to avoid bundling yaml at module load
        const { parse } = await import("yaml");
        parsed = parse(fileContent) as Record<string, unknown>;
      } catch {
        console.error("Invalid YAML in pod fragment file");
        process.exitCode = 1;
        return;
      }

      // Extract pod and optional crossPodEdges from the fragment
      const pod = parsed["pod"] ?? parsed;
      const crossPodEdges = parsed["crossPodEdges"] as unknown[] | undefined;

      const body: Record<string, unknown> = { pod };
      if (crossPodEdges) body["crossPodEdges"] = crossPodEdges;
      if (opts.rigRoot) body["rigRoot"] = opts.rigRoot;
      // workspaces-gy8r: every seat an expansion adds is admitted for this task; without one the daemon refuses and nothing is created.
      if (opts.task !== undefined) body["task"] = opts.task;

      const client = deps.clientFactory(getDaemonUrl(status));
      // Expand launches every seat of the pod inside the request (several seats take well over the 5 s
      // client default); a client that gives up first reports UNKNOWN for an expand that then succeeds.
      const res = await client.post<ExpandResult>(`/api/rigs/${encodeURIComponent(rigId)}/expand`, body, { timeoutMs: EXPAND_TIMEOUT_MS });

      const data = res.data;
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(data)) return;
      if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(data) !== null) {
        console.error(formatHumanRefusal(data, res.status));
        printRefusalHint(data);
        process.exitCode = 1;
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
        if (isDaemonResponseError(res) || (data.ok && data.status !== "ok")) process.exitCode = 1;
        return;
      }

      if (isDaemonResponseError(res) || !data.ok) {
        console.error(data.error ?? `Expansion failed (HTTP ${String(res.status)})`);
        printRefusalHint(data);
        process.exitCode = 1;
        return;
      }

      // Human-readable output
      console.log(`Expanded rig ${rigId}`);
      console.log(`  Pod: ${data.podNamespace ?? "unknown"}`);
      console.log(`  Status: ${data.status ?? "unknown"}`);
      console.log("");

      if (data.nodes && data.nodes.length > 0) {
        console.log("  Nodes:");
        for (const node of data.nodes) {
          const icon = node.status === "launched" ? "OK" : "FAIL";
          const session = node.sessionName ? ` (${node.sessionName})` : "";
          const error = node.error ? ` — ${node.error}` : "";
          console.log(`    [${icon}] ${node.logicalId}${session}${error}`);
        }
      }

      if (data.warnings && data.warnings.length > 0) {
        console.log("");
        for (const w of data.warnings) console.log(`  Warning: ${w}`);
      }

      // Honest retry guidance for failed nodes. The /launch route runs every
      // pod-bearing node (which every expand-created node is) through the
      // managed subset launch with full startup orchestration, so per-node
      // relaunch is the recovery path once the underlying cause is fixed.
      if (data.retryTargets && data.retryTargets.length > 0) {
        console.log("");
        console.log("  Failed nodes can be relaunched individually. Recover by:");
        console.log(`    1. Verify other seats are healthy: rig ps --nodes --rig ${rigId}`);
        console.log(`    2. Fix the spec/config issue behind each failure.`);
        console.log(`    3. Relaunch each failed node:`);
        for (const target of data.retryTargets) {
          console.log(`         rig launch ${rigId} ${target}`);
        }
        console.log(`  Failed targets: ${data.retryTargets.join(", ")}`);
      }

      if (data.status !== "ok") {
        process.exitCode = 1;
      }
    });

  return cmd;
}
