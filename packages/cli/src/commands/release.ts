import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

export function releaseCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("release").description("Release a rig's claimed sessions (detach them, clear their hc labels) without killing their terminals");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps, json?: boolean): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd
    .argument("<rigId>", "Rig identifier")
    .option("--delete", "Delete the rig record after a clean release")
    .option("--json", "JSON output")
    .addHelpText("after", `
Notes:
  - Release only covers claimed/adopted sessions; OpenRig-launched nodes still require rig down.`)
    .action(async (rigId: string, opts: { delete?: boolean; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) {
        process.exitCode = 1;
        return;
      }

      const res = await client.post<Record<string, unknown>>(`/api/rigs/${encodeURIComponent(rigId)}/release`, {
        delete: opts.delete === true,
      });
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
        if (isDaemonResponseError(res) || res.status === 207) process.exitCode = 1;
        return;
      }

      if (isDaemonResponseError(res)) {
        const launched = Array.isArray(res.data["launchedLogicalIds"])
          ? (res.data["launchedLogicalIds"] as unknown[]).filter((value): value is string => typeof value === "string")
          : [];
        console.error(res.data["error"] ?? `Release failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        if (launched.length > 0) {
          console.error(`Launched nodes: ${launched.join(", ")}`);
        }
        process.exitCode = 1;
        return;
      }

      const released = Array.isArray(res.data["released"]) ? res.data["released"] as Record<string, unknown>[] : [];
      const failed = Array.isArray(res.data["failed"]) ? res.data["failed"] as Record<string, unknown>[] : [];
      const status = res.data["status"];

      if (status === "partial") {
        console.error(`Partially released ${String(released.length)} claimed session(s) from rig ${rigId}`);
        for (const entry of failed) {
          console.error(`  ${entry["logicalId"] as string}: ${entry["error"] as string}`);
        }
        process.exitCode = 1;
        return;
      }

      console.log(`Released ${String(released.length)} claimed session(s) from rig ${rigId}${opts.delete ? " and deleted the rig record" : ""}`);
      for (const entry of released) {
        console.log(`  ${entry["logicalId"] as string} <- ${entry["sessionName"] as string}`);
      }
      // OF-211: a deleted rig has no seat left for a successor, so its open messages go back to their senders where a queue can reach them (a removed seat's wait instead, `rig remove`).
      const pendingMessageIds = Array.isArray(res.data["pendingMessageIds"]) ? res.data["pendingMessageIds"] as string[] : [];
      if (pendingMessageIds.length > 0) {
        console.log(`${String(pendingMessageIds.length)} message(s) were still open for the seats of rig ${rigId}: ${pendingMessageIds.join(", ")}. The rig record is deleted, so no seat is left to take them: each goes back to its sender where a queue can reach the sender (a seat of a rig that exists); otherwise it ends on its row, text kept, and nobody is told.`);
      }
      const heldMessageIds = Array.isArray(res.data["heldMessageIds"]) ? res.data["heldMessageIds"] as string[] : [];
      if (heldMessageIds.length > 0) {
        console.log(`${String(heldMessageIds.length)} message(s) held by the typing guard for the seats of rig ${rigId}: ${heldMessageIds.join(", ")}. They are returned or kept on the same terms.`);
      }
    });

  return cmd;
}
