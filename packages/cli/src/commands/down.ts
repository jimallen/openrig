import { Command } from "commander";
import { daemonResponseExitCode, decodeRefusalPayload, formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { reportRigHandleRefusal, resolveRigHandle } from "../rig-handle.js";
import { inferRigFromFolder } from "../rig-folder.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";
import { isLiveSessionStatus } from "@openrig/daemon/session-status";

interface TeardownResult {
  rigId: string;
  sessionsKilled: number;
  snapshotId: string | null;
  deleted: boolean;
  deleteBlocked: boolean;
  alreadyStopped: boolean;
  errors: string[];
  /** OF-36 Q1: not failures (a seat the snapshot holds no startup copy for); printed, exit code unaffected. */
  warnings?: string[];
}

interface DownAgentEntry {
  nodeKind: string;
  logicalId: string;
  canonicalSessionName?: string | null;
  sessionStatus: string | null;
  activityState?: { display?: string } | null;
  agentActivity?: { state?: string };
}

/** Best-effort facts from the ordinary inventory, before teardown changes it. */
async function showAgentsBeforeDown(rigId: string, readInventory: () => Promise<unknown>): Promise<void> {
  let facts = "agent sessions unknown; work status unknown";
  try {
    const inventory = await readInventory();
    const isDownAgentEntry = (n: unknown): n is DownAgentEntry =>
      Boolean(n && typeof n === "object"
        && typeof (n as { nodeKind?: unknown }).nodeKind === "string"
        && typeof (n as { logicalId?: unknown }).logicalId === "string"
        && ((n as { sessionStatus?: unknown }).sessionStatus === null || typeof (n as { sessionStatus?: unknown }).sessionStatus === "string"));
    if (Array.isArray(inventory) && (inventory as unknown[]).every(isDownAgentEntry)) {
      const agents = (inventory as DownAgentEntry[]).filter(n => n.nodeKind === "agent"
        && isLiveSessionStatus(n.sessionStatus ?? ""));
      facts = agents.length === 0 ? "no agent sessions reported live" : "recorded agent sessions: " + agents.map(n => {
        // A running process or an assigned queue row does not prove work in progress.
        // Prefer the daemon's arbitrated activity; older daemons expose agentActivity.
        const activity = n.activityState
          ? n.activityState.display
          : n.agentActivity?.state === "running" ? "working"
          : n.agentActivity?.state === "idle" ? "idle"
          : n.agentActivity?.state === "needs_input" ? "needs-input" : "unknown";
        const work = activity === "working" || activity === "idle" || activity === "needs-input" ? activity : "unknown";
        const seatLabel = n.canonicalSessionName !== null && n.canonicalSessionName !== undefined && n.canonicalSessionName.length > 0 ? n.canonicalSessionName : n.logicalId;
        return `${seatLabel} (activity: ${work})`;
      }).join(", ");
    }
  } catch { /* Unavailable inventory is an unknown fact, never a teardown gate. */ }
  console.error(`Before stopping ${rigId}: ${facts}.`);
}

export const LONG_RUNNING_TIMEOUT_MS = 45_000;

/**
 * `rig down [rig]` - tear down a rig by name or id; without one, the project rig whose folder holds the current folder.
 * @param depsOverride - injectable deps for testing
 * @param currentFolder - the folder `rig down` with no <rig> looks from (injectable for testing)
 * @returns Commander command
 */
export function downCommand(depsOverride?: StatusDeps, currentFolder: () => string = () => process.cwd()): Command {
  const cmd = new Command("down").description("Tear down a rig")
    .addHelpText("after", `
rig down stops every agent in the rig: their sessions end, and any work in progress stops with them.
Before running it, check who is working (rig ps --nodes --rig <rig>) and that the person asked for it;
don't stop a team you didn't start unless asked. OpenRig snapshots the rig first (best-effort), and
rig up <rig> --existing brings it back, resuming each seat's conversation where its harness allows. With
--delete the rig record is removed too, so it can't be brought back that way.

Without <rig>, rig down acts on the one project rig whose folder holds the current folder (a project rig's seats run in
<project>/.workspaces/, and it is named after <project>), and says which. When no rig, or more than one, matches, it
refuses and lists them; name the rig instead.`);
  const getDepsF = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .argument("[rig]", "Rig name or id to tear down (default: the project rig whose folder holds the current folder)")
    .option("--delete", "Delete rig record after stopping")
    .option("--force", "Kill sessions immediately")
    .option("--snapshot", "Take snapshot before teardown")
    .option("--json", "JSON output for agents")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .action(async (rigArg: string | undefined, opts: { delete?: boolean; force?: boolean; snapshot?: boolean; json?: boolean; host?: string | undefined }) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly.
      opts.host = resolveEffectiveHost(opts.host);
      const deps = getDepsF();
      const refuse = (fact: string, consequence: string, action: string, candidates?: { id: string; name: string; folder: string }[], refusalBody?: unknown) => {
        if (opts.json) {
          console.log(JSON.stringify({ error: { fact, consequence, action, ...(candidates ? { candidates } : {}) }, ...(refusalBody !== undefined ? { daemon_refusal: refusalBody } : {}) }));
        } else {
          console.error(`Error: ${fact}`);
          console.error(`  ${consequence}`);
          console.error(`  ${action}`);
          printRefusalHint(refusalBody);
        }
        process.exitCode = 2;
      };
      if (rigArg === undefined && opts.host) {
        // The current folder is on this machine; the rigs are on another. Never infer across a machine boundary.
        refuse(`${setOff(`rig down --host ${shellWord(opts.host)}`)} needs the rig named.`, "Nothing was torn down.", `Re-run with ${setOff(`rig down <rig> --host ${shellWord(opts.host)}`)}.`);
        return;
      }
      let rigHandle = rigArg ?? "";

      if (opts.host) {
        const { runRemoteHttpOp, resolveRemoteRigId } = await import("../remote-host-ops.js");
        const rigIdResult = await resolveRemoteRigId(opts.host, rigHandle, deps);
        if (!rigIdResult.ok) {
          if (opts.json && printJsonRefusal(rigIdResult.refusalBody)) return;
          if (opts.json) console.log(JSON.stringify(rigIdResult));
          else {
            console.error(`Error: ${rigIdResult.error}`);
            printRefusalHint(rigIdResult.refusalBody);
          }
          process.exitCode = 1;
          return;
        }
        if (!opts.json) {
          let remoteNodesRes: { ok: boolean; status?: number; data?: unknown } | undefined;
          let remoteNodesErr: unknown;
          try {
            remoteNodesRes = await runRemoteHttpOp(opts.host, "GET", `/api/rigs/${encodeURIComponent(rigIdResult.rigId)}/nodes`, undefined, deps, { timeoutMs: 2_000 });
          } catch (err) {
            remoteNodesErr = err;
          }
          if (remoteNodesRes !== undefined) {
            const nodesPayload = decodeRefusalPayload(remoteNodesRes.data);
            const status = remoteNodesRes.status ?? (remoteNodesRes.ok ? 200 : 403);
            if (reportGuidedRedirect({ status, data: nodesPayload }, false)) return;
            if (refusalHintLine(nodesPayload) !== null) {
              console.error(formatHumanRefusal(nodesPayload, status));
              printRefusalHint(nodesPayload);
              process.exitCode = 1;
              return;
            }
          }
          await showAgentsBeforeDown(rigIdResult.rigId, () =>
            remoteNodesRes !== undefined
              ? Promise.resolve(remoteNodesRes.ok ? remoteNodesRes.data : undefined)
              : Promise.reject(remoteNodesErr instanceof Error ? remoteNodesErr : new Error(String(remoteNodesErr))),
          );
        }
        const result = await runRemoteHttpOp(opts.host, "POST", `/api/down`, { rigId: rigIdResult.rigId, delete: opts.delete, force: opts.force, snapshot: opts.snapshot }, deps, { ...opts, timeoutMs: LONG_RUNNING_TIMEOUT_MS });
        if (opts.json && !result.ok && printJsonRefusal(result.data)) return;
        if (opts.json) {
          console.log(JSON.stringify(result));
          if (!result.ok) process.exitCode = 1;
        } else if (result.ok) {
          console.log(JSON.stringify(result.data, null, 2));
        } else {
          console.error(`Error on host ${opts.host}: ${result.error ?? "unknown error"}`);
          printRefusalHint(result.data);
          process.exitCode = 1;
        }
        if (result.ok) {
          const teardown = result.data as Partial<TeardownResult> | undefined;
          if (teardown?.errors && teardown.errors.length > 0) process.exitCode = 2;
        }
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      // OF-173: no <rig> -> the one project rig whose folder holds the current folder, or a refusal. Never a guess.
      if (rigArg === undefined) {
        const inferred = await inferRigFromFolder(client, currentFolder());
        if (inferred.kind === "unavailable") {
          if (opts.json && printJsonRefusal(inferred.refusalBody)) return;
          refuse(`Could not tell which rig this folder belongs to: ${inferred.error}.`, "Nothing was torn down.", `Name the rig: ${setOff("rig down <rig>")} (list rigs with ${setOff("rig ps")})`, undefined, inferred.refusalBody);
          return;
        }
        const listed = (rigs: { id: string; name: string; folder: string }[]) =>
          rigs.length === 0 ? "no rig records a project folder" : rigs.map((r) => `${r.name} (${r.id}) in ${r.folder}`).join("; ");
        if (inferred.kind === "none") {
          refuse(`No rig's project folder holds ${inferred.folder}.`, `Nothing was torn down. Rigs with a project folder: ${listed(inferred.known)}.`,
            `Run ${setOff("rig down")} from inside the project folder of a rig, or name the rig: ${setOff("rig down <rig>")}`, inferred.known);
          return;
        }
        if (inferred.kind === "several") {
          refuse(`${inferred.folder} is inside ${String(inferred.candidates.length)} rigs' project folders: ${listed(inferred.candidates)}.`,
            "Refusing to tear down: the folder does not say which rig.",
            `Name the rig, e.g. ${inferred.candidates.map((r) => setOff(`rig down ${shellWord(r.id)}`)).join("  |  ")}`, inferred.candidates);
          return;
        }
        console.error(`rig down: ${currentFolder()} is in ${inferred.rig.folder}, the project folder of rig ${inferred.rig.name} (${inferred.rig.id}); stopping that rig.`);
        rigHandle = inferred.rig.id;
      }

      // Resolve the handle (name OR id) to a concrete id BEFORE the teardown POST.
      // Ambiguous/not-found halt here and never reach `/api/down` - for a
      // destructive op, ambiguity must stop, never guess (AC-3 load-bearing).
      const resolution = await resolveRigHandle(client, rigHandle);
      if (resolution.kind === "refused") {
        if (opts.json && printJsonRefusal(resolution.body)) return;
        reportRigHandleRefusal(resolution, opts.json);
        process.exitCode = 1;
        return;
      }

      if (resolution.kind === "ambiguous") {
        const fact = `'${resolution.name}' matches ${String(resolution.ids.length)} rigs.`;
        const consequence = "Refusing to tear down: an ambiguous name could destroy the wrong rig.";
        const action = `Re-run with the specific id, e.g. ${resolution.ids.map((id) => setOff(`rig down ${shellWord(id)}`)).join("  |  ")}`;
        if (opts.json) {
          console.log(JSON.stringify({ error: { fact, consequence, action, candidates: resolution.ids } }));
        } else {
          console.error(`Error: ${fact}`);
          console.error(`  ${consequence}`);
          console.error(`  ${action}`);
        }
        process.exitCode = 2;
        return;
      }

      if (resolution.kind === "not_found") {
        const fact = `No rig found matching '${resolution.handle}'.`;
        const consequence = "Nothing was torn down.";
        const action = `List rigs with ${setOff("rig ps")}.`;
        if (opts.json) {
          console.log(JSON.stringify({ error: { fact, consequence, action } }));
        } else {
          console.error(`Error: ${fact}`);
          console.error(`  ${consequence}`);
          console.error(`  ${action}`);
        }
        process.exitCode = 2;
        return;
      }

      // resolved -> the looked-up id; passthrough -> the raw handle (summary
      // unavailable; daemon resolves by exact id, 404s if absent). Either way
      // the SAME existing teardown path + guards run below - no forked path.
      const rigId = resolution.kind === "resolved" ? resolution.id : resolution.handle;

      if (!opts.json) {
        let localNodesRes: { status: number; data: unknown } | undefined;
        let localNodesErr: unknown;
        try {
          localNodesRes = await client.get<unknown>(`/api/rigs/${encodeURIComponent(rigId)}/nodes`, { timeoutMs: 2_000 });
        } catch (err) {
          localNodesErr = err;
        }
        if (localNodesRes !== undefined) {
          const nodesPayload = decodeRefusalPayload(localNodesRes.data);
          if (reportGuidedRedirect({ status: localNodesRes.status, data: nodesPayload }, false)) return;
          if (refusalHintLine(nodesPayload) !== null) {
            console.error(formatHumanRefusal(nodesPayload, localNodesRes.status));
            printRefusalHint(nodesPayload);
            const code = daemonResponseExitCode({ status: localNodesRes.status, data: nodesPayload });
            process.exitCode = code === 0 ? 1 : code;
            return;
          }
        }
        await showAgentsBeforeDown(rigId, () =>
          localNodesRes !== undefined
            ? Promise.resolve(localNodesRes.status === 200 ? localNodesRes.data : undefined)
            : Promise.reject(localNodesErr instanceof Error ? localNodesErr : new Error(String(localNodesErr))),
        );
      }

      const res = await client.post<TeardownResult | { error: string }>("/api/down", {
        rigId,
        delete: opts.delete ?? false,
        force: opts.force ?? false,
        snapshot: opts.snapshot ?? false,
      }, { timeoutMs: LONG_RUNNING_TIMEOUT_MS });

      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (isDaemonResponseError(res)) {
          process.exitCode = 2;
        } else {
          const r = res.data as Partial<TeardownResult>;
          if (r.errors && r.errors.length > 0) process.exitCode = 2;
          else if (r.alreadyStopped && !r.deleted) process.exitCode = 1;
        }
        return;
      }

      // HTTP error
      if (isDaemonResponseError(res) || refusalHintLine(res.data) !== null) {
        const errMsg = (res.data as { error?: string }).error ?? "unknown error";
        console.error(`Down failed: ${errMsg} (HTTP ${String(res.status)}). Check rig ID with ${setOff("rig ps")}.`);
        printRefusalHint(res.data);
        process.exitCode = 2;
        return;
      }

      const result = res.data as TeardownResult;
      for (const w of result.warnings ?? []) console.error(`  warning: ${w}`);

      // Exit code: errors first, then deleted, then alreadyStopped
      if (result.errors.length > 0) {
        console.log(`Rig ${rigId}: ${String(result.sessionsKilled)} session(s) killed`);
        if (result.deleted) console.log("Rig deleted");
        if (result.snapshotId) console.log(`Snapshot: ${result.snapshotId}`);
        for (const e of result.errors) console.error(`  warning: ${e}`);
        process.exitCode = 2;
        return;
      }

      if (result.deleted) {
        console.log(`Rig ${rigId} deleted. ${String(result.sessionsKilled)} session(s) killed.`);
        if (result.snapshotId) console.log(`Snapshot: ${result.snapshotId}`);
        return;
      }

      if (result.alreadyStopped) {
        console.log(`Rig ${rigId} already stopped`);
        process.exitCode = 1;
        return;
      }

      // Clean stop with post-command handoff
      console.log(`Rig ${rigId} stopped. ${String(result.sessionsKilled)} session(s) killed.`);
      if (result.snapshotId) {
        console.log(`Snapshot: ${result.snapshotId}`);
        // Post-command handoff: how to restore (check for duplicate names)
        const rigName = (res.data as Record<string, unknown>)["rigName"] as string | undefined;
        const isUniqueName = (res.data as Record<string, unknown>)["isUniqueName"] as boolean | undefined;
        if (rigName && isUniqueName !== false) {
          console.log(`To restore: ${setOff(`rig up ${shellWord(rigName)}`)}`);
        } else {
          console.log(`To restore: ${setOff(`rig restore ${shellWord(result.snapshotId)} --rig ${shellWord(rigId)}`)}`);
        }
      }
    });

  return cmd;
}
