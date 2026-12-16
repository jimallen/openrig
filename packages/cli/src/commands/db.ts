import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, reportGuidedHealthRefusal, statusGuardMessage } from "../daemon-lifecycle.js";
import { asPlainRecord, daemonResponseExitCode, isNonSuccessStatus, printHumanHealthRefusal, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect, stripRefusalHintPrefix } from "../daemon-refusal.js";
import { realDeps } from "./daemon.js";

export interface DbCommandDeps {
  client?: Pick<DaemonClient, "get">;
  getStatus?: typeof getDaemonStatus;
  getUrl?: typeof getDaemonUrl;
  write?: (line: string) => void;
  writeErr?: (line: string) => void;
}

interface LaneCount {
  total: number;
  prunable: number;
  unreadable?: number;
}

interface DryRunResponse {
  ok: boolean;
  dryRun: true;
  evaluatedAt: string;
  lanesEnabled: Record<string, boolean>;
  cutoffs: Record<string, string>;
  counts: {
    queueTransitions: LaneCount;
    watchdogHistory: LaneCount;
    watchdogQuietSkips: LaneCount;
    usageSamples: LaneCount;
    eventsAgentActivity: LaneCount;
    eventsOtherEphemeral: LaneCount;
  };
}

/**
 * `rig db prune --dry-run [--json]` (workspaces-vxhz).
 * Calls the daemon's read-only dry-run endpoint so single-writer discipline and
 * predicate parity hold; live sweeps run inside the daemon's daily retention scheduler.
 */
export function dbCommand(deps?: DbCommandDeps): Command {
  const cmd = new Command("db").description("Database maintenance and retention inspection");

  cmd
    .command("prune")
    .description("Inspect rows eligible for daemon retention pruning (--dry-run)")
    .option("--dry-run", "Count prunable rows per retention lane without deleting anything")
    .option("--json", "Output JSON")
    .action(async (opts: { dryRun?: boolean; json?: boolean }) => {
      const write = deps?.write ?? ((line: string) => { console.log(line); });
      const writeErr = deps?.writeErr ?? ((line: string) => { console.error(line); });

      if (!opts.dryRun) {
        const message = "rig db prune supports --dry-run only (live retention runs in the daemon scheduler; to reclaim disk space offline, ask the operator to back up via VACUUM INTO and VACUUM the database while the daemon is stopped).";
        if (opts.json) write(JSON.stringify({ ok: false, error: "dry_run_required", message }));
        else writeErr(message);
        process.exitCode = 1;
        return;
      }

      let client = deps?.client;
      if (!client) {
        const status = await (deps?.getStatus ?? getDaemonStatus)(realDeps());
        if (reportGuidedHealthRefusal(status, opts.json)) return;
        if (!opts.json && printHumanHealthRefusal(status)) return;
        if (status.state !== "running") {
          const guard = statusGuardMessage(status);
          const message = `${guard.fact} ${guard.consequence} ${guard.action}`.trim();
          if (opts.json) write(JSON.stringify({ ok: false, error: "daemon_not_running", message }));
          else writeErr(message);
          process.exitCode = 1;
          return;
        }
        client = new DaemonClient((deps?.getUrl ?? getDaemonUrl)(status));
      }

      const res = await client.get<DryRunResponse | null>("/api/db/prune/dry-run");
      if (opts.json && printJsonRefusal(res.data, {}, write, writeErr)) {
        const code = daemonResponseExitCode(res);
        process.exitCode = code === 0 ? 1 : code;
        return;
      }
      if (reportGuidedRedirect(res, false)) return;
      if (isNonSuccessStatus(res.status) || !res.data?.ok || refusalHintLine(res.data) !== null) {
        const message = `Failed to read retention dry-run counts (HTTP ${String(res.status)})`;
        const hint = refusalHintLine(res.data);
        const rec = asPlainRecord(res.data);
        const errToken = typeof rec?.["error"] === "string" && rec["error"].trim() !== "" ? rec["error"].trim() : null;
        if (opts.json) {
          write(JSON.stringify({ ok: false, status: res.status, error: errToken ?? message, ...(hint ? { what_to_do: stripRefusalHintPrefix(hint) } : {}) }));
        } else {
          writeErr(errToken ? `${message}: ${errToken}` : message);
          printRefusalHint(res.data, writeErr);
        }
        process.exitCode = 1;
        return;
      }

      if (opts.json) {
        write(JSON.stringify(res.data, null, 2));
        return;
      }

      const { counts, lanesEnabled, evaluatedAt } = res.data;
      write(`Storage retention dry-run at ${evaluatedAt} (no rows deleted):`);
      const rows: [string, LaneCount, boolean][] = [
        ["queue_transitions (archive)", counts.queueTransitions, lanesEnabled["queueTransitions"] === true],
        ["watchdog_history (general)", counts.watchdogHistory, lanesEnabled["watchdogHistory"] === true],
        ["watchdog_history (quiet skips 24h)", counts.watchdogQuietSkips, lanesEnabled["watchdogQuietSkips"] === true],
        ["usage_samples", counts.usageSamples, lanesEnabled["usageSamples"] === true],
        ["events (agent.activity)", counts.eventsAgentActivity, lanesEnabled["events"] === true],
        ["events (other ephemeral)", counts.eventsOtherEphemeral, lanesEnabled["events"] === true],
      ];
      for (const [label, c, active] of rows) {
        const unreadableSuffix = typeof c.unreadable === "number" && c.unreadable > 0 ? `  (unreadable kept=${String(c.unreadable)})` : "";
        write(`  ${label.padEnd(36)} prunable=${String(c.prunable).padStart(7)} / total=${String(c.total).padStart(7)}  [${active ? "active" : "disabled"}]${unreadableSuffix}`);
      }
      write("Note: SQLite space reclamation runs offline (never on a live tick); ask the operator to back up via VACUUM INTO and VACUUM the database while the daemon is stopped.");
    });

  return cmd;
}
