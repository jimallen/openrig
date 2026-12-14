import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Same ceiling `rig down` uses for terminal teardown (`hc terminal.kill` waits for SIGHUP/SIGTERM grace, measured ~15.7 s on idle host; workspaces-1ze8). */
export const REMOVE_NODE_TIMEOUT_MS = 45_000;
/** Fleet node listing that settles whether the removal landed if even the long deadline passes (`rig remove` takes a rig id). */
const REMOVE_NODE_RECHECK = "rig ps --nodes -A";

export function removeCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("remove").description("Remove a node from a running rig");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps, json?: boolean): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd
    .argument("<rigId>", "Target rig ID")
    .argument("<nodeRef>", "Node logical ID or node ID")
    .option("--fallback <live-seat>", "Reroute active qitems to this running seat before removal")
    .option("--json", "JSON output")
    .action(async (rigId: string, nodeRef: string, opts: { fallback?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) {
        process.exitCode = 1;
        return;
      }

      const fallbackQuery = opts.fallback ? `?fallback=${encodeURIComponent(opts.fallback)}` : "";
      let res: { status: number; data: Record<string, unknown> };
      try {
        res = await client.delete<Record<string, unknown>>(
          `/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(nodeRef)}${fallbackQuery}`,
          { timeoutMs: REMOVE_NODE_TIMEOUT_MS },
        );
      } catch (err) {
        if (err instanceof DaemonConnectionError) err.recheck = REMOVE_NODE_RECHECK;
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
        if (isDaemonResponseError(res)) process.exitCode = 1;
        return;
      }

      const reroutedQitemIds = Array.isArray(res.data["reroutedQitemIds"])
        ? res.data["reroutedQitemIds"] as string[]
        : [];
      if (reroutedQitemIds.length > 0 && typeof res.data["fallbackDestination"] === "string") {
        console.log(`Rerouted ${reroutedQitemIds.join(", ")} to ${res.data["fallbackDestination"]}`);
      }

      if (isDaemonResponseError(res)) {
        console.error(res.data["error"] ?? `Remove failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      const logicalId = typeof res.data["logicalId"] === "string" ? res.data["logicalId"] : "unknown";
      const removedRigId = typeof res.data["rigId"] === "string" ? res.data["rigId"] : "unknown";
      const sessionsKilled = typeof res.data["sessionsKilled"] === "number" ? String(res.data["sessionsKilled"]) : "0";
      console.log(`Removed node ${logicalId} from rig ${removedRigId} (${sessionsKilled} session killed)`);
      const pendingMessageIds = Array.isArray(res.data["pendingMessageIds"]) ? res.data["pendingMessageIds"] as string[] : [];
      if (pendingMessageIds.length > 0) {
        console.log(`${String(pendingMessageIds.length)} message(s) were still open for ${logicalId}: ${pendingMessageIds.join(", ")}. They end undeliverable on the next pump pass and go back to their senders where a queue can reach them; otherwise each ends on its row with its text kept.`);
      }
      const heldMessageIds = Array.isArray(res.data["heldMessageIds"]) ? res.data["heldMessageIds"] as string[] : [];
      if (heldMessageIds.length > 0) {
        console.log(`${String(heldMessageIds.length)} message(s) held by the typing guard for ${logicalId}: ${heldMessageIds.join(", ")}. They end undeliverable on the same terms.`);
      }
      if (Array.isArray(res.data["warnings"])) {
        for (const warning of res.data["warnings"] as unknown[]) console.log(`Warning: ${String(warning)}`);
      }
      if (typeof res.data["sessionKeptFor"] === "string") {
        console.log(`Session kept: owned by ${res.data["sessionKeptFor"]}`);
      }
    });

  return cmd;
}
