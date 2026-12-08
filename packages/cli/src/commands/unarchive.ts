import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

interface UnarchiveResult {
  ok: boolean;
  rigId: string;
  unarchived?: boolean;
}

/**
 * `rig unarchive <rigId>` - OPR.0.3.3.19. Reverse of `rig archive`: clears the
 * `archived_at` flag so the rig returns to the default explorer + `rig ps` view.
 * Always non-destructive (the row and snapshots were retained while archived);
 * no `--force` and no running-rig guard - unarchiving only makes a rig visible.
 */
export function unarchiveCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("unarchive").description(
    "Unarchive a rig (reverse of 'rig archive'): returns it to the default view. Always safe.",
  );
  const getDepsF = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .argument("<rigId>", "Rig identifier to unarchive")
    .option("--json", "JSON output for agents")
    .action(async (rigId: string, opts: { json?: boolean }) => {
      const deps = getDepsF();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const res = await client.post<UnarchiveResult | { error: string }>(
        `/api/rigs/${encodeURIComponent(rigId)}/unarchive`,
        {},
      );

      // A guided redirect is the daemon's answer; do not present its body as a successful result.
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
        console.error(formatHumanRefusal(res.data, res.status));
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (isDaemonResponseError(res)) process.exitCode = 1;
        return;
      }

      if (res.status === 404) {
        console.error(`Rig not found: ${rigId}. List archived rigs with: rig ps --include-archived`);
        process.exitCode = 1;
        return;
      }
      if (isDaemonResponseError(res)) {
        console.error(`Unarchive failed (HTTP ${res.status}).`);
        printRefusalHint(res.data);
        process.exitCode = 2;
        return;
      }

      const r = res.data as UnarchiveResult;
      if (r.unarchived) {
        console.log(`Rig ${rigId} unarchived. It is back in the default view.`);
      } else {
        console.log(`Rig ${rigId} was not archived.`);
      }
    });

  return cmd;
}
