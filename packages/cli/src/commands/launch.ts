import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, isNonSuccessStatus, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";
import { launchStatusIsRunning } from "@openrig/daemon/launch-status";
import { answerShowsAction, isPlanAnswer, notAPlanMessage, planSupportRefusal } from "../launch-plan-guard.js";
import { freshSeatLaunchCommand } from "../fresh-seat-advice.js";

interface LaunchResponse extends Record<string, unknown> {
  ok: boolean;
  rigId?: string;
  rigName?: string;
  nodeId?: string;
  logicalId?: string;
  sessionName?: string;
  error?: string;
  message?: string;
  code?: string;
  launched?: { nodeId: string; logicalId: string; status: string; error?: string }[];
  held?: { nodeId: string; logicalId: string; reason: string }[];
  alreadyRunning?: { nodeId: string; logicalId: string }[];
  failedTargets?: { nodeId: string; logicalId: string; reason: string }[];
  targetNodes?: { nodeId: string; logicalId: string }[];
  snapshotSelection?: { snapshotId: string; kind: string; createdAt: string; ageMs: number; mode: "explicit" | "automatic"; rationale: string; newerUsableAlternative: unknown };
  nonTargetEffects?: { mode: "unchanged" | "detach_and_hold"; reason: string | null; affected: unknown[] };
  planOnly?: boolean;
  // OPR.0.4.3.28 correction — non-blocking launch warnings (e.g. liveness_probe_unknown: launched
  // despite a failed tmux liveness probe). Surfaced as human output WITHOUT a non-zero exit.
  warnings?: string[];
}

// workspaces-z79g: the daemon's launch routes answer only after the restore has run, and a restore takes longer than the client's
// 5 s default deadline (measured about 10 s on Sparky and stu), so every seat relaunch used to print "did not respond in time ... outcome
// is UNKNOWN" although the launch completed. A launch waits for its restore: the same 120 s `rig seat launch` uses. A --plan preview is
// read-only and answers at once, so it keeps the default.
export const LAUNCH_REQUEST_TIMEOUT_MS = 120_000;
// If even that deadline passes, the outcome really is unknown: name the read that settles it (any seat of any rig; the launch
// argument is a rig id, and `rig ps --rig` takes a rig name, so the fleet form is the one that always shows the seat).
const LAUNCH_RECHECK = "rig ps --nodes -A";

/** A launch request that waits for the restore, and says how to check the seat if it still times out. A plan preview is sent as before. */
async function postLaunch(client: DaemonClient, path: string, body: unknown, plan: boolean): Promise<{ status: number; data: LaunchResponse | null | undefined }> {
  if (plan) return client.post<LaunchResponse | null | undefined>(path, body);
  try {
    return await client.post<LaunchResponse | null | undefined>(path, body, { timeoutMs: LAUNCH_REQUEST_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof DaemonConnectionError) err.recheck = LAUNCH_RECHECK;
    throw err;
  }
}

const SINGLE_SEAT_PLAN_MODE_ERROR = "this daemon can't preview a single-seat launch; upgrade or restart it, or preview the subset with --seats <seat>";

function printSnapshotSelection(selection: LaunchResponse["snapshotSelection"]): void {
  if (!selection) return;
  console.log(`Snapshot: ${selection.snapshotId} (${selection.kind}, ${selection.mode}, age ${String(Math.round(selection.ageMs / 1000))}s)`);
  console.log(`Selection: ${selection.rationale}`);
  const newer = selection.newerUsableAlternative as { snapshotId?: string; kind?: string } | null;
  if (newer?.snapshotId) console.log(`Newer usable alternative: ${newer.snapshotId}${newer.kind ? ` (${newer.kind})` : ""}`);
}

export function launchCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("launch").description("Launch or relaunch a node in a running rig");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps, json?: boolean): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  cmd
    .argument("<rigId>", "Target rig ID")
    .argument("[nodeRef]", "Node logical ID or node ID (single target)")
    .option("--seats <ids>", "Comma-separated logical IDs for subset launch")
    .option("--hold-reason <reason>", "Reason for holding non-target seats")
    .option("--snapshot-id <id>", "Use this exact restore-usable snapshot")
    .option("--retry-startup-from <member-file>", "Retry a stopped first start that failed during projection, using its original member fragment")
    .option("--rig-root <path>", "Original absolute source root for --retry-startup-from")
    .option("--plan", "Show subset selection and non-target effects without mutation")
    .option("--json", "JSON output")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .action(async (rigId: string, nodeRef: string | undefined, opts: { json?: boolean; holdReason?: string; seats?: string; host?: string | undefined; snapshotId?: string; plan?: boolean; retryStartupFrom?: string; rigRoot?: string }) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly.
      opts.host = resolveEffectiveHost(opts.host);
      const deps = getDeps();
      let retryBody: { retryStartupFrom: { member: Record<string, unknown>; rigRoot: string } } | undefined;
      if (opts.retryStartupFrom || opts.rigRoot) {
        if (!nodeRef || !opts.retryStartupFrom || !opts.rigRoot || !isAbsolute(opts.rigRoot) || opts.seats || opts.snapshotId || opts.plan || opts.holdReason) {
          console.error("First-start retry requires one node, --retry-startup-from and an absolute --rig-root; it cannot combine with snapshot/subset/plan options.");
          process.exitCode = 1;
          return;
        }
        try {
          const { parse } = await import("yaml");
          const parsed: unknown = parse(readFileSync(opts.retryStartupFrom, "utf8"));
          const parsedObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
          const member = parsedObj && "member" in parsedObj && parsedObj["member"] !== undefined ? parsedObj["member"] : parsed;
          if (!member || typeof member !== "object" || Array.isArray(member) || parsedObj?.["edges"] || (member as Record<string, unknown>)["edges"]) throw new Error("Supply a single member fragment without edges; retry preserves existing topology.");
          retryBody = { retryStartupFrom: { member: member as Record<string, unknown>, rigRoot: opts.rigRoot } };
        } catch (error) {
          console.error(`Cannot read retry member: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }
      }

      const trimmedNodeRef = nodeRef?.trim();
      const isSingleNodePlan = Boolean(opts.plan && trimmedNodeRef && !opts.seats);

      if (opts.plan && opts.seats !== undefined) {
        const rawSeats = opts.seats.split(",").map((s) => s.trim()).filter(Boolean);
        if (rawSeats.length === 0) {
          console.error("--seats requires a non-empty comma-separated list of seat IDs");
          process.exitCode = 1;
          return;
        }
      }
      if (isSingleNodePlan && opts.holdReason) {
        console.error("--hold-reason applies only to multi-seat --seats launch; single-seat launch never changes non-targets");
        process.exitCode = 1;
        return;
      }
      if (opts.plan && !trimmedNodeRef && !opts.seats) {
        console.error("Provide a node logical ID or use --seats <a,b> for plan preview");
        process.exitCode = 1;
        return;
      }

      if (opts.host) {
        const { runRemoteHttpOp } = await import("../remote-host-ops.js");
        const seatList = opts.seats
          ? opts.seats.split(",").map((s) => s.trim()).filter(Boolean)
          : (isSingleNodePlan && trimmedNodeRef ? [trimmedNodeRef] : []);
        let apiPath: string;
        let body: unknown;
        if (seatList.length > 0) {
          apiPath = `/api/rigs/${encodeURIComponent(rigId)}/nodes/launch-subset`;
          body = {
            seats: seatList,
            ...(opts.holdReason ? { holdReason: opts.holdReason } : {}),
            ...(opts.snapshotId ? { snapshotId: opts.snapshotId } : {}),
            ...(opts.plan ? { plan: true } : {}),
            ...(isSingleNodePlan ? { nonTargetMode: "unchanged" } : {}),
          };
        } else if (nodeRef) {
          if (opts.holdReason) {
            console.error("--hold-reason applies only to multi-seat --seats launch; single-seat launch never changes non-targets");
            process.exitCode = 1;
            return;
          }
          if (opts.plan) {
            console.error("Provide a node logical ID or use --seats <a,b> for plan preview");
            process.exitCode = 1;
            return;
          }
          apiPath = `/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(nodeRef)}/launch`;
          body = retryBody ?? (opts.snapshotId ? { snapshotId: opts.snapshotId } : {});
        } else {
          console.error("Either a node reference or --seats is required for launch --host");
          process.exitCode = 1;
          return;
        }
        if (opts.plan) {
          const host = opts.host;
          let readError: string | undefined;
          let refusalBody: unknown;
          const refusal = await planSupportRefusal(async (path) => {
            if (refusalBody !== undefined) return undefined;
            const read = await runRemoteHttpOp(host, "GET", path, undefined, deps, {});
            if (!read.ok) readError = read.error;
            if (!read.ok && refusalHintLine(read.data) !== null) refusalBody = read.data;
            return read.ok ? read.data : undefined;
          });
          if (opts.json && refusalBody !== undefined && printJsonRefusal(refusalBody)) return;
          if (refusal || refusalBody !== undefined) {
            if (opts.json && refusalBody !== undefined) console.log(JSON.stringify(refusalBody));
            else {
              console.error(`Host ${host}: ${refusal ?? `refused plan check (${readError ?? "guided refusal"})`}${refusal && readError ? ` (version read: ${readError})` : ""}`);
              printRefusalHint(refusalBody);
            }
            process.exitCode = 1;
            return;
          }
        }
        const result = await runRemoteHttpOp(opts.host, "POST", apiPath, body, deps, opts.plan ? opts : { ...opts, timeoutMs: LAUNCH_REQUEST_TIMEOUT_MS });
        if (opts.json && printJsonRefusal(result.data, { ...result })) return;
        // workspaces-uxo3: a remote launch returns a result instead of throwing, so it never reached the re-read the local path
        // names. When no usable answer came back after the request may have arrived, name the read that settles it on THAT host.
        const reread = !result.ok && result.outcomeUnknown && !opts.plan ? `rig ps --host ${shellWord(opts.host)} --nodes -A` : undefined;
        const notAPlan = Boolean(opts.plan && !isPlanAnswer(result.data) && answerShowsAction(result.ok, result.data));
        if (notAPlan) {
          console.error(`Host ${opts.host}: ${notAPlanMessage(opts.host)}`);
          process.exitCode = 1;
        }
        const singleNodePlanModeMismatch = (isSingleNodePlan &&
          result.ok &&
          isPlanAnswer(result.data) &&
          (result.data as { nonTargetEffects?: { mode?: string } }).nonTargetEffects?.mode !== "unchanged");
        if (singleNodePlanModeMismatch) {
          console.error(`Host ${opts.host}: ${SINGLE_SEAT_PLAN_MODE_ERROR}`);
          process.exitCode = 1;
        }
        if (opts.json) {
          console.log(JSON.stringify(reread ? { ...result, recheck: reread } : result));
          if (!result.ok || notAPlan || singleNodePlanModeMismatch) process.exitCode = 1;
        } else if (singleNodePlanModeMismatch) {
          // Handled via stderr and exit code
        } else if (notAPlan && result.ok) {
          console.error(JSON.stringify(result.data, null, 2));
        } else if (result.ok) {
          console.log(JSON.stringify(result.data, null, 2));
        } else {
          console.error(`Error on host ${opts.host}: ${result.error ?? "unknown error"}`);
          printRefusalHint(result.data);
          if (reread) console.error(`Re-read with ${setOff(reread)} before any retry, and do not redo the work.`);
          process.exitCode = 1;
        }
        return;
      }

      const client = await getClient(deps, opts.json);
      if (!client) {
        process.exitCode = 1;
        return;
      }

      const seatList = opts.seats
        ? opts.seats.split(",").map((s) => s.trim()).filter(Boolean)
        : (isSingleNodePlan && trimmedNodeRef ? [trimmedNodeRef] : []);

      if (seatList.length > 0) {
        const body: { seats: string[]; holdReason?: string; snapshotId?: string; plan?: boolean; nonTargetMode?: "unchanged" | "detach_and_hold" } = { seats: seatList };
        if (opts.holdReason) body.holdReason = opts.holdReason;
        if (opts.snapshotId) body.snapshotId = opts.snapshotId;
        if (isSingleNodePlan) body.nonTargetMode = "unchanged";
        if (opts.plan) {
          let readError: string | undefined;
          let refusalBody: unknown;
          const refusal = await planSupportRefusal(async (path) => {
            if (refusalBody !== undefined) return undefined;
            try {
              const read = await client.get(path);
              if (read.status !== 200) readError = `HTTP ${String(read.status)}`;
              if (refusalHintLine(read.data) !== null) {
                refusalBody = read.data;
                return undefined;
              }
              return read.status === 200 ? read.data : undefined;
            } catch (err) {
              readError = (err as Error).message;
              return undefined;
            }
          });
          if (opts.json && refusalBody !== undefined && printJsonRefusal(refusalBody)) return;
          if (refusal) {
            if (opts.json && refusalBody !== undefined) console.log(JSON.stringify(refusalBody));
            else {
              console.error(`${refusal}${readError ? ` (version read: ${readError})` : ""}`);
              printRefusalHint(refusalBody);
            }
            process.exitCode = 1;
            return;
          }
          body.plan = true;
        }
        const res = await postLaunch(client, `/api/rigs/${encodeURIComponent(rigId)}/nodes/launch-subset`, body, Boolean(opts.plan));
        if (reportGuidedRedirect(res, Boolean(opts.json))) return;
        if (opts.json && printJsonRefusal(res.data)) return;
        if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
          console.error(formatHumanRefusal(res.data, res.status));
          printRefusalHint(res.data);
          process.exitCode = 1;
          return;
        }
        const notAPlan = Boolean(opts.plan && !isPlanAnswer(res.data) && answerShowsAction(!isNonSuccessStatus(res.status), res.data));
        if (notAPlan) {
          console.error(notAPlanMessage());
          process.exitCode = 1;
        }
        const data = res.data;
        const singleNodePlanModeMismatch = Boolean(
          isSingleNodePlan &&
          data?.planOnly &&
          data.nonTargetEffects?.mode !== "unchanged"
        );
        if (singleNodePlanModeMismatch) {
          console.error(SINGLE_SEAT_PLAN_MODE_ERROR);
          process.exitCode = 1;
        }
        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          if (isDaemonResponseError(res) || notAPlan || singleNodePlanModeMismatch) process.exitCode = 1;
          return;
        }
        if (singleNodePlanModeMismatch) {
          return;
        }
        if (notAPlan) {
          console.error(JSON.stringify(res.data, null, 2));
          return;
        }
        if (opts.plan && data?.planOnly) {
          console.log("Plan only; no changes made.");
          printSnapshotSelection(data.snapshotSelection);
          console.log(`Non-target effect: ${data.nonTargetEffects?.mode ?? "unavailable"}`);
          for (const node of data.nonTargetEffects?.affected ?? []) {
            const affected = node as { logicalId?: string; reason?: string };
            console.log(`  ${affected.logicalId ?? "unknown"}: ${affected.reason ?? "unspecified"}`);
          }
          return;
        }
        // Hard failure (no per-seat result to render — e.g. rig_not_found): error + exit.
        if (!data || (!data.launched && !data.held && !data.alreadyRunning)) {
          console.error(data?.error ?? data?.message ?? `Launch failed (HTTP ${String(res.status)})`);
          printRefusalHint(data);
          process.exitCode = 1;
          return;
        }
        // OPR.0.4.3.20 FR-7 — only actually-running restore outcomes are "Launched".
        // A seat that landed awaiting-decision / attention_required / failed is NOT
        // launched (no session running) — print it honestly + exit non-zero.
        const launchedAll = data.launched ?? [];
        printSnapshotSelection(data.snapshotSelection);
        const running = launchedAll.filter((n) => launchStatusIsRunning(n.status));
        const needsDecision = launchedAll.filter((n) => !launchStatusIsRunning(n.status));
        const heldIds = (data.held ?? []).map((n) => `${n.logicalId} (${n.reason})`).join(", ");
        if (running.length) console.log(`Launched: ${running.map((n) => n.logicalId).join(", ")}`);
        if (heldIds) console.log(`Held: ${heldIds}`);
        if (data.alreadyRunning?.length) console.log(`Already running: ${data.alreadyRunning.map((n) => n.logicalId).join(", ")}`);
        // OPR.0.4.3.28 correction — proceed-with-warning: print non-blocking launch warnings (e.g.
        // liveness_probe_unknown) WITHOUT setting a non-zero exit.
        for (const w of data.warnings ?? []) console.warn(`Warning: ${w}`);
        for (const n of needsDecision) {
          console.error(`  ${n.logicalId}: ${n.status}${n.error ? ` — ${n.error}` : ""}`);
        }
        if (needsDecision.length > 0) process.exitCode = 1;
        if (data.failedTargets?.length) {
          console.error(`Failed (liveness unknown): ${data.failedTargets.map((n) => n.logicalId).join(", ")}`);
          process.exitCode = 1;
        }
        if ((data as Record<string, unknown>)["unmatchedIds"] && ((data as Record<string, unknown>)["unmatchedIds"] as string[]).length > 0) {
          console.error(`Unmatched seats (not found): ${((data as Record<string, unknown>)["unmatchedIds"] as string[]).join(", ")}`);
          process.exitCode = 1;
        }
        return;
      }

      if (!nodeRef) {
        console.error("Provide a node logical ID or use --seats <a,b> for subset launch");
        process.exitCode = 1;
        return;
      }
      if (opts.plan) {
        console.error("Provide a node logical ID or use --seats <a,b> for plan preview");
        process.exitCode = 1;
        return;
      }
      if (opts.holdReason) {
        console.error("--hold-reason applies only to multi-seat --seats launch; single-seat launch never changes non-targets");
        process.exitCode = 1;
        return;
      }

      const body: Record<string, unknown> = retryBody ?? {};
      if (opts.snapshotId) body["snapshotId"] = opts.snapshotId;

      const res = await postLaunch(client, `/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(nodeRef)}/launch`, body, false);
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

      const data = res.data;
      if (isDaemonResponseError(res) || !data?.ok) {
        console.error(data?.error ?? data?.message ?? `Launch failed (HTTP ${String(res.status)})`);
        printRefusalHint(data);
        process.exitCode = 1;
        return;
      }

      const logicalId = data.logicalId ?? nodeRef;
      printSnapshotSelection(data.snapshotSelection);
      // OPR.0.4.3.28 correction — proceed-with-warning: print non-blocking launch warnings (e.g.
      // liveness_probe_unknown) WITHOUT setting a non-zero exit.
      const printLaunchWarnings = () => {
        for (const w of data.warnings ?? []) console.warn(`Warning: ${w}`);
      };
      if (data.code === "already_running" || (data.alreadyRunning && data.alreadyRunning.length > 0)) {
        // workspaces-y6h49: already running is success for rig-here and scripts (exit 0), but a person relaunching a running seat on purpose
        // (its credential rejected, say) needs the one command that replaces a running occupant.
        console.log(`Node ${logicalId} is already running in rig ${rigId} (not relaunched). To replace its running occupant with a fresh one and a new seat credential, run: ${freshSeatLaunchCommand(logicalId, data.rigName ?? rigId, undefined, { stop: true })}`);
        printLaunchWarnings();
        return;
      }
      const sessionSuffix = data.sessionName ? ` (${data.sessionName})` : "";
      console.log(`Launched node ${logicalId} in rig ${rigId}${sessionSuffix}`);
      printLaunchWarnings();
    });

  return cmd;
}
