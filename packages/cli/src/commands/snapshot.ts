import { Command } from "commander";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";

function handleSnapshotGuidedRefusal(response: { status: number; data: unknown }): boolean {
  if (reportGuidedRedirect(response, false)) return true;
  const payload = decodeRefusalPayload(response.data);
  if (refusalHintLine(payload) === null) return false;
  console.error(formatHumanRefusal(payload, response.status));
  printRefusalHint(payload);
  process.exitCode = 1;
  return true;
}

export function snapshotCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("snapshot").description("Manage rig snapshots");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  // rig snapshot <rigId> — default action creates a snapshot
  cmd
    .argument("<rigId>", "Rig ID to snapshot")
    .option("--intended-seats <ids>", "Comma-separated intended topology roster stored with the snapshot")
    .action(async (rigId: string, opts: { intendedSeats?: string }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const intendedSeats = opts.intendedSeats?.split(",").map((seat) => seat.trim()).filter(Boolean);
      const res = await client.post<{ id: string }>(
        `/api/rigs/${encodeURIComponent(rigId)}/snapshots`,
        intendedSeats ? { intendedSeats } : undefined,
      );
      if (handleSnapshotGuidedRefusal(res)) return;
      if (res.status === 404) {
        console.error(`Rig '${rigId}' not found`);
        process.exitCode = 1;
      } else if (isDaemonResponseError(res)) {
        console.error(`Snapshot failed: ${(res.data as { error?: string }).error ?? "unknown error"}`);
        printRefusalHint(res.data);
        process.exitCode = 1;
      } else {
        console.log(`Snapshot created: ${res.data.id}`);
        console.log(`If any seat is live, restore is refused; stop the rig first with ${setOff(`rig down ${shellWord(rigId)}`)}.`);
        console.log(`To restore: ${setOff(`rig restore ${shellWord(res.data.id)} --rig ${shellWord(rigId)}`)}`);
      }
    });

  // rig snapshot list <rigId>
  cmd
    .command("list <rigId>")
    .description("List snapshots for a rig")
    .action(async (rigId: string) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const res = await client.get<Array<{ id: string; kind: string; status: string; createdAt: string; unreadable?: string }>>(`/api/rigs/${encodeURIComponent(rigId)}/snapshots`);
      if (handleSnapshotGuidedRefusal(res)) return;
      if (isDaemonResponseError(res)) {
        console.error(`Failed to list snapshots: ${(res.data as { error?: string }).error ?? "unknown error"}`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      const snapshots = res.data;
      if (snapshots.length === 0) {
        console.log("No snapshots");
        return;
      }

      console.log("ID                         Kind    Status    Created");
      for (const snap of snapshots) {
        // OF-117: the daemon lists a damaged snapshot flagged `unreadable`; it can never be restored, so say so on its row.
        const damaged = snap.unreadable ? `  DAMAGED: ${snap.unreadable} (cannot be restored)` : "";
        console.log(`${snap.id.padEnd(27)} ${snap.kind.padEnd(8)} ${snap.status.padEnd(10)} ${snap.createdAt}${damaged}`);
      }
      if (snapshots.some((snap) => snap.unreadable)) {
        console.log(`A DAMAGED snapshot is kept but never used to restore. Take a fresh one with ${setOff(`rig snapshot ${shellWord(rigId)}`)}.`);
      }
    });

  return cmd;
}
