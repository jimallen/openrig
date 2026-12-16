import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Multi-seat pod teardown runs `removeNode` per member sequentially (workspaces-1ze8). */
export const SHRINK_POD_TIMEOUT_MS = 120_000;
/** Fleet node listing that settles which seats were removed if even the long deadline passes (`rig shrink` takes a rig id). */
const SHRINK_POD_RECHECK = "rig ps --nodes -A";

interface ShrinkResponse {
  ok: boolean;
  status?: "ok" | "partial";
  rigId?: string;
  podId?: string;
  namespace?: string;
  removedLogicalIds?: string[];
  sessionsKilled?: number;
  fallbackDestination?: string;
  reroutedQitemIds?: string[];
  pendingMessageIds?: string[];
  heldMessageIds?: string[];
  nodes?: {
    logicalId: string;
    nodeId: string;
    status: "removed" | "failed";
    sessionsKilled: number;
    sessionKeptFor?: string;
    warnings?: string[];
    error?: string;
  }[];
  error?: string;
}

/** OF-211 + workspaces-k5id: the seat messages still open for the removed members, as `rig remove` reports them. */
function reportWaitingMessages(data: ShrinkResponse): void {
  const namespace = data.namespace ?? "unknown";
  const pending = data.pendingMessageIds ?? [];
  if (pending.length > 0) {
    console.log(`${String(pending.length)} message(s) were still open for the removed seats of pod ${namespace}: ${pending.join(", ")}. They end undeliverable on the next pump pass and go back to their senders where a queue can reach them; otherwise each ends on its row with its text kept.`);
  }
  const held = data.heldMessageIds ?? [];
  if (held.length > 0) {
    console.log(`${String(held.length)} message(s) held by the typing guard for the removed seats of pod ${namespace}: ${held.join(", ")}. They end undeliverable on the same terms.`);
  }
}

export function shrinkCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("shrink").description("Remove an entire pod from a running rig");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps, json?: boolean): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd
    .argument("<rigId>", "Target rig ID")
    .argument("<podRef>", "Pod namespace or pod ID")
    .option("--fallback <live-seat>", "Reroute active qitems to this running seat before removing the pod")
    .option("--json", "JSON output")
    .action(async (rigId: string, podRef: string, opts: { fallback?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) {
        process.exitCode = 1;
        return;
      }

      const fallbackQuery = opts.fallback ? `?fallback=${encodeURIComponent(opts.fallback)}` : "";
      let res: { status: number; data: ShrinkResponse };
      try {
        res = await client.delete<ShrinkResponse>(
          `/api/rigs/${encodeURIComponent(rigId)}/pods/${encodeURIComponent(podRef)}${fallbackQuery}`,
          { timeoutMs: SHRINK_POD_TIMEOUT_MS },
        );
      } catch (err) {
        if (err instanceof DaemonConnectionError) err.recheck = SHRINK_POD_RECHECK;
        throw err;
      }
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
        console.error(formatHumanRefusal(res.data, res.status));
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        if (isDaemonResponseError(res) || (res.data.ok && res.data.status !== "ok")) process.exitCode = 1;
        return;
      }

      const reroutedQitemIds = res.data.reroutedQitemIds;
      if (reroutedQitemIds && reroutedQitemIds.length > 0 && res.data.fallbackDestination) {
        console.log(`Rerouted ${reroutedQitemIds.join(", ")} to ${res.data.fallbackDestination}`);
      }

      if (isDaemonResponseError(res)) {
        console.error(res.data["error"] ?? `Shrink failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      const namespace = res.data.namespace ?? podRef;
      const shrunkRigId = res.data.rigId ?? rigId;
      const sessionsKilled = res.data.sessionsKilled !== undefined ? String(res.data.sessionsKilled) : "0";

      if (res.data.status === "partial") {
        console.log(
          `Partially removed pod ${namespace} from rig ${shrunkRigId} (${String(res.data.removedLogicalIds?.length ?? 0)} node(s), ${sessionsKilled} session killed)`
        );
        for (const node of res.data.nodes ?? []) {
          const icon = node.status === "removed" ? "OK" : "FAIL";
          const error = node.error ? ` — ${node.error}` : "";
          const kept = node.sessionKeptFor ? ` (session kept: owned by ${node.sessionKeptFor})` : "";
          console.log(`  [${icon}] ${node.logicalId}${kept}${error}`);
          for (const warning of node.warnings ?? []) console.log(`  Warning: ${warning}`);
        }
        reportWaitingMessages(res.data);
        process.exitCode = 1;
        return;
      }

      console.log(
        `Removed pod ${namespace} from rig ${shrunkRigId} (${String(res.data.removedLogicalIds?.length ?? 0)} node(s), ${sessionsKilled} session killed)`
      );
      for (const node of res.data.nodes ?? []) {
        if (node.sessionKeptFor) console.log(`  ${node.logicalId}: session kept, owned by ${node.sessionKeptFor}`);
        for (const warning of node.warnings ?? []) console.log(`  Warning: ${warning}`);
      }
      reportWaitingMessages(res.data);
    });

  return cmd;
}
