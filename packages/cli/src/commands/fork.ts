// OPR.0.4.3.05 seat-forking closeout — the top-level `rig fork` verb.
//
// One discoverable command that branches a live seat's context into a new
// seat. It is a THIN client over the shipped agent-image fork foundation: it
// POSTs to the narrow daemon fork composer (/api/agent-images/fork), which
// resolves the native resume id server-side and composes add_member. The
// native id is redacted at every wire boundary and never reaches the CLI.
//
//   default        one-shot fork, no library growth (mode: fork, native_id)
//   --keep-image   also capture a durable, PINNED (prune-protected) image

import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { shellWord } from "@openrig/daemon/command-text";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { ADD_MEMBER_TIMEOUT_MS } from "./add.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Fleet node listing that settles whether the fork landed if even the long deadline passes (`rig fork --rig` takes a rig id). */
const FORK_RECHECK = "rig ps --nodes -A";

interface ForkResponse {
  ok?: boolean;
  code?: string;
  error?: string;
  message?: string;
  errors?: string[];
  retainedSeat?: string;
  result?: {
    podNamespace?: string;
    node?: { logicalId: string; status: string; error?: string; sessionName?: string };
    warnings?: string[];
  };
  image?: { id: string; name: string; version: string; pinned: boolean };
}

export function forkCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("fork")
    .description("Fork a live seat's context into a new seat (composes the shipped agent-image fork path)")
    .argument("<source-session>", "Source session canonical name (e.g., dev-impl@openrig-delivery)")
    .requiredOption("--rig <rig-id>", "Target rig id")
    .requiredOption("--pod <pod-namespace>", "Target existing pod namespace")
    .requiredOption("--member <member-id>", "New member id for the forked successor")
    .option("--keep-image", "Also capture a durable, pinned agent image (default forks one-shot with no library growth)")
    .option("--image-name <name>", "Name for the kept image (with --keep-image; default fork-<member>)")
    .option("--image-version <version>", "Version for the kept image (default 1)")
    .option("--rig-root <path>", "Root directory for agent resolution")
    .option("--task <ref>", "The task this seat is forked for (an open task id, for example a bead id). Required: the daemon refuses a seat with no task (task_required), and, when a task tracker is configured (seat_tasks.command), one the tracker does not report open for the new seat (task_not_open) or cannot check (task_unknown). Recorded on the seat")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Every forked seat names the task it is for (--task); without one the daemon refuses the fork before any image is captured.

Examples:
  rig fork dev-impl@openrig-delivery --rig openrig-delivery --pod dev --member dev-impl-fork --task workspaces-gy8r
  rig fork dev-impl@openrig-delivery --rig openrig-delivery --pod dev --member dev-impl-2 --task workspaces-gy8r --keep-image --image-name impl-primed
`)
    .action(async (sourceSession: string, opts: {
      rig: string;
      pod: string;
      member: string;
      keepImage?: boolean;
      imageName?: string;
      imageVersion?: string;
      rigRoot?: string;
      task?: string;
      json?: boolean;
    }) => {
      try {
        const deps = depsOverride ?? {
          lifecycleDeps: realDeps(),
          clientFactory: (url: string) => new DaemonClient(url),
        };
        const status = await getDaemonStatus(deps.lifecycleDeps);
        if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
        const client = deps.clientFactory(getDaemonUrl(status));

        const body: Record<string, unknown> = {
          sourceSession,
          rigId: opts.rig,
          pod: opts.pod,
          member: opts.member,
        };
        if (opts.keepImage) body["keepImage"] = true;
        if (opts.imageName) body["imageName"] = opts.imageName;
        if (opts.imageVersion) body["imageVersion"] = opts.imageVersion;
        if (opts.rigRoot) body["rigRoot"] = opts.rigRoot;
        if (opts.task !== undefined) body["task"] = opts.task;

        const res = await client.post<ForkResponse>("/api/agent-images/fork", body, { timeoutMs: ADD_MEMBER_TIMEOUT_MS });
        if (reportGuidedRedirect(res, Boolean(opts.json))) return;
        if (opts.json && printJsonRefusal(res.data)) return;
        if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
          console.error(formatHumanRefusal(res.data, res.status));
          printRefusalHint(res.data);
          process.exitCode = 1;
          return;
        }
        const data = res.data;

        if (opts.json) {
          console.log(JSON.stringify(data, null, 2));
          if (isDaemonResponseError(res) || !data.ok || (data.result?.node && data.result.node.status !== "launched")) {
            process.exitCode = 1;
          }
          return;
        }

        if (isDaemonResponseError(res) || !data.ok) {
          const msg = data.message
            ?? (data.errors && data.errors.length > 0 ? data.errors.join("; ") : data.error)
            ?? `Fork failed (HTTP ${String(res.status)})`;
          console.error(msg);
          printRefusalHint(data);
          if (data.retainedSeat && data.image?.pinned) {
            console.error(`Kept seat: ${data.retainedSeat}; kept image: ${data.image.name} v${data.image.version} (pinned).`);
            console.error("Inspect the seat, then retry its launch or remove it with:");
            console.error(`rig remove ${shellWord(opts.rig)} ${shellWord(data.retainedSeat)}`);
          }
          process.exitCode = 1;
          return;
        }

        const node = data.result?.node;
        const icon = node?.status === "launched" ? "OK" : "FAIL";
        const session = node?.sessionName ? ` (${node.sessionName})` : "";
        const error = node?.error ? ` - ${node.error}` : "";
        console.log(`Forked ${sourceSession} into rig ${opts.rig}`);
        console.log(`  Pod: ${data.result?.podNamespace ?? opts.pod}`);
        console.log(`  New seat: [${icon}] ${node?.logicalId ?? opts.member}${session}${error}`);
        if (data.image) {
          console.log(`  Kept image: ${data.image.name} v${data.image.version} (pinned, protected from prune)`);
        } else {
          console.log("  One-shot fork (no image retained)");
        }
        for (const w of data.result?.warnings ?? []) console.log(`  Warning: ${w}`);

        if (node && node.status !== "launched") process.exitCode = 1;
      } catch (err) {
        if (err instanceof DaemonConnectionError) {
          err.recheck = FORK_RECHECK;
          throw err;
        }
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  return cmd;
}
