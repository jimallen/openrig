import { Command } from "commander";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  printHumanHealthRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { DaemonClient } from "../client.js";
import {
  getDaemonStatus,
  getDaemonUrl,
  type LifecycleDeps,
  statusGuardMessage,
} from "../daemon-lifecycle.js";
import { readLifecycleDescription } from "../daemon-lifecycle-status.js";
import { realDeps } from "./daemon.js";
import { ConfigStore } from "../config-store.js";
import { bindHealthOf, describeListening } from "../daemon-listening.js";

export interface StatusDeps {
  lifecycleDeps: LifecycleDeps;
  clientFactory: (baseUrl: string) => DaemonClient;
}

function formatSnapshotAge(snapshotAt: string | null): string {
  if (!snapshotAt) return "none";
  const now = Date.now();
  const then = new Date(snapshotAt).getTime();
  const diffMs = now - then;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${String(diffMin)}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${String(diffHr)}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${String(diffDay)}d ago`;
}

function handleStatusGuidedRefusal(response: { status: number; data: unknown }): boolean {
  if (reportGuidedRedirect(response, false)) return true;
  const payload = decodeRefusalPayload(response.data);
  if (refusalHintLine(payload) === null) return false;
  console.error(formatHumanRefusal(payload, response.status));
  printRefusalHint(payload);
  process.exitCode = 1;
  return true;
}

export function statusCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("status").description("Show rig status");

  cmd.action(async () => {
    const deps = depsOverride ?? {
      lifecycleDeps: realDeps(),
      clientFactory: (baseUrl: string) => new DaemonClient(baseUrl),
    };

    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (printHumanHealthRefusal(status)) return;

    if (status.state === "stopped" || status.state === "stale") {
      console.log(statusGuardMessage(status).fact); // B8-1b: one language source
      // P7 — crash-surviving lifecycle read: a clean stop recorded stopped_at; its
      // ABSENCE (with a boot record) is a crash/kill-9/power-loss. SQLite survives a
      // dead pid; daemon.json does not — so this reads the db, never daemon.json.
      const life = readLifecycleDescription();
      if (life.kind === "clean-shutdown") {
        console.log(`  cleanly shut down at ${life.stoppedAt ?? "unknown"}`);
      } else if (life.kind === "no-clean-shutdown") {
        console.log(`  ⚠ no clean shutdown recorded — last seen ${life.lastSeen ?? "unknown"}`);
      }
      return;
    }

    if (status.state === "unverified") {
      console.log(statusGuardMessage(status).fact);
      if (status.siblingHint) {
        console.log(`  note: OPENRIG_HOME may be wrong — resolved ${status.siblingHint.resolvedHome}, live sibling ${status.siblingHint.siblingHome}`);
      }
      return;
    }

    // state === "running"
    if (status.healthy === false) {
      const pidLabel = status.pid !== undefined ? ` (pid ${String(status.pid)})` : "";
      console.log(`Daemon running${pidLabel} but unhealthy — healthz failed`);
      return;
    }

    const client = deps.clientFactory(getDaemonUrl(status));

    // Fetch summary, kernel readiness, and health sequentially so a refused lookup stops immediately.
    const summaryRes = await client.get<{ id: string; name: string; nodeCount: number; latestSnapshotAt: string | null; latestSnapshotId: string | null }[]>("/api/rigs/summary");
    if (handleStatusGuidedRefusal(summaryRes)) return;

    const kernelRes = await client.get<{
      kernel_state?: string;
      error?: string;
      last_boot_failure?: { state: string; detail: string | null; at: string | null } | null;
    } | null>("/api/kernel/status").catch(() => null);
    if (kernelRes && handleStatusGuidedRefusal(kernelRes)) return;

    const healthRes = await client.get<unknown>("/healthz").catch(() => null);
    if (healthRes && handleStatusGuidedRefusal(healthRes)) return;

    console.log(status.port !== undefined ? `Daemon running on port ${String(status.port)}` : "Daemon running");
    // workspaces-annq: where the daemon listens; a loopback-only default bind means other hosts cannot reach it.
    const bind = healthRes && healthRes.status === 200 ? bindHealthOf(healthRes.data) : null;
    if (bind) console.log(describeListening(bind));

    // OPR.0.3.3.04.2 (AC-2): kernel readiness is a DISTINCT signal from daemon
    // health - the kernel rig auto-boots on daemon-start, and a daemon can be up
    // while the kernel is not yet ready (or a kernel agent is unhealthy). Surface
    // it as "here's what's currently true," never as a guarantee that downstream
    // agents are healthy.
    if (kernelRes && kernelRes.status === 200 && kernelRes.data?.kernel_state) {
      console.log(`Kernel: ${kernelRes.data.kernel_state} (boots on daemon-start; distinct from daemon health)`);
      // #1042: a boot failure every kernel seat has since recovered from is history, shown apart from the state.
      const failure = kernelRes.data.last_boot_failure;
      if (failure) {
        console.log(`  Recovered from an earlier boot failure (${failure.state}${failure.at ? ` at ${failure.at}` : ""}): ${failure.detail ?? "no detail recorded"}`);
      }
    } else if (kernelRes && kernelRes.status === 503) {
      console.log("Kernel: not tracked (no kernel-boot tracker wired)");
    } else {
      console.log("Kernel: unknown (status unavailable)");
      if (kernelRes && kernelRes.status === 403) printRefusalHint(kernelRes.data);
    }

    // OPR.0.3.3.04.2 (AC-2 / gap #7): surface WHICH workspace root is effective
    // and whether it is the default or an override - the operator never guesses.
    // This reports what is currently live, NOT that any root is the right one.
    try {
      const resolved = new ConfigStore().resolveWithSource("workspace.root");
      const origin = resolved.source === "default" ? "default" : `override via ${resolved.source}`;
      console.log(`Workspace root: ${String(resolved.value)} (${origin})`);
    } catch {
      // config resolution unavailable - omit rather than guess.
    }

    if (summaryRes.status !== 200) {
      console.error(`Failed to fetch rig summary (HTTP ${String(summaryRes.status)})`);
      printRefusalHint(summaryRes.data);
      process.exitCode = 1;
      return;
    }

    const rigs = summaryRes.data;
    if (rigs.length === 0) {
      console.log("No rigs");
    } else {
      console.log(`${String(rigs.length)} rig(s):`);
      for (const rig of rigs) {
        const snap = formatSnapshotAge(rig.latestSnapshotAt);
        console.log(`  ${rig.name}  ${String(rig.nodeCount)} node(s)  snapshot: ${snap}`);
      }
    }

    // OPR.0.3.3.04.2 (AC-1): reinforcing HINT back to the one canonical ordered
    // path - status does not re-author the sequence (that lives in `rig setup`
    // next-steps + docs/reference/getting-started.md).
    if (rigs.length === 0) {
      console.log("\nNext: launch a rig with `rig up <rig-spec>`. Guided path: `rig setup` output or docs/reference/getting-started.md");
    }
  });

  return cmd;
}
