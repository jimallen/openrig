import { setOff } from "@openrig/daemon/command-text";
import { Command } from "commander";
import { formatHumanRefusal, isDaemonResponseError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { shellQuote } from "../cross-host-executor.js";
import { readSelectedHost } from "../host-selection.js";
import { reportRigHandleRefusal, resolveRigHandle } from "../rig-handle.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Same ceiling `rig expand`, `rig grow`, and `rig launch` use for a request that launches a seat (workspaces-1ze8). */
export const ADD_MEMBER_TIMEOUT_MS = 120_000;
/** Fleet node listing that settles whether the add landed if even the long deadline passes (`rig ps --rig` takes a name, while rigHandle may be an id). */
const ADD_MEMBER_RECHECK = "rig ps --nodes -A";

interface AddMemberResponse {
  ok: boolean;
  result?: {
    podId: string;
    podNamespace: string;
    node: { logicalId: string; nodeId: string; status: string; error?: string; sessionName?: string };
    edges?: { from: string; to: string; kind: string }[];
    warnings?: string[];
  };
  code?: string;
  message?: string;
  errors?: string[];
  error?: string;
}

/** Quote a shell argument only when it needs it, so plain suggestions stay readable. */
function shellArg(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : shellQuote(s);
}

export function addMemberCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("add").description("Add a member to an existing pod in a running rig")
    .addHelpText("after", `
The rig can be named the way rig whoami --json reports it, or by id. A name that
matches more than one rig is refused; use one of the listed ids instead.

The fragment's agent_ref: Whoever can call the daemon is trusted to name any persona folder, so path: has no allowlist; the daemon guards against accidents and swaps, not a hostile caller: a local: ref must stay inside the spec tree it is written in (a stray .. or a symlink out is refused: use path:/abs/dir for a persona outside), and agent.yaml must be a regular, single-link file of at most 64 KiB. A shipped: ref (for example shipped:agents/shared) names a folder in the running OpenRig install's own specs folder and needs no rig root; it may not leave that folder. An agents-release: ref (for example agents-release:agents/rsi-steward) names a folder in the deployed agents release, ~/.agents-release/current, and needs no rig root; it may not leave that folder, and the folder must be yours, not writable by group or others, and not in a git checkout or temp folder.

Every added seat names the task it is for (--task). Without one the daemon refuses the add and nothing is created.

Examples:
  rig add my-rig dev ./reviewer.member.yaml --task workspaces-gy8r
  rig add my-rig dev ./manager.member.yaml --task workspaces-gy8r --rig-root ./my-rig --culture ./my-rig/CULTURE.md
  rig add 01KXYZ... dev ./reviewer.member.yaml --task workspaces-gy8r --json`);
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .argument("<rig>", "Rig name or ID of the target rig")
    .argument("<pod-namespace>", "Namespace of the existing pod to add the member to")
    .argument("<member-fragment-path>", "Path to YAML/JSON member fragment file (spec snake_case fields)")
    .option("--task <ref>", "The task this seat is added for (an open task id, for example a bead id). Required: the daemon refuses a seat with no task (task_required), and, when a task tracker is configured (seat_tasks.command), one the tracker does not report open for the new seat (task_not_open) or cannot check (task_unknown). Recorded on the seat")
    .option("--json", "JSON output for agents")
    .option("--rig-root <path>", "Root directory for agent resolution (a relative path is taken from the current directory). A local: agent_ref must stay inside the spec tree around it; use path:/abs/dir for a persona outside")
    .option("--culture <path>", "The rig's culture file (a relative path is taken from the current directory). The rig does not remember it, so name it to give the added seat the rig's own culture. Whoever can call the daemon is trusted to name any readable file, and its content is injected into the seat; the daemon guards against accidents and swaps, not a hostile caller: it refuses anything but a regular, single-link file of at most 256 KiB (symlinks are followed), and re-checks it at every delivery, restore and relaunch (the remaining window is a content swap of a regular file)")
    .action(async (rigHandle: string, podNamespace: string, fragmentPath: string, opts: { json?: boolean; rigRoot?: string; culture?: string; task?: string }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;

      let fileContent: string;
      try {
        fileContent = readFileSync(fragmentPath, "utf-8");
      } catch {
        console.error(`Cannot read file: ${fragmentPath}`);
        process.exitCode = 1;
        return;
      }

      let member: Record<string, unknown>;
      let edges: unknown;
      try {
        // Dynamic import to avoid bundling yaml at module load (matches expand).
        const { parse } = await import("yaml");
        const parsed = (parse(fileContent) ?? {}) as Record<string, unknown>;
        if (parsed["member"] && typeof parsed["member"] === "object" && !Array.isArray(parsed["member"])) {
          // Wrapper form: { member: {...}, edges?: [...] }.
          member = parsed["member"] as Record<string, unknown>;
          edges = parsed["edges"];
        } else {
          // Bare member form. Lift any top-level `edges:` out as pod-local edges
          // so they are NOT silently dropped (the schema ignores unknown member
          // fields). The rest is the member.
          const { edges: bareEdges, ...rest } = parsed;
          member = rest;
          edges = bareEdges;
        }
      } catch {
        console.error("Invalid YAML/JSON in member fragment file");
        process.exitCode = 1;
        return;
      }

      // A PRESENT-but-non-array edges field is an honest error, never silently
      // omitted (governance FM2 no-silent-drop).
      if (edges !== undefined && edges !== null && !Array.isArray(edges)) {
        console.error("Invalid member fragment: 'edges' must be an array of { from, to, kind }.");
        process.exitCode = 1;
        return;
      }
      const body: Record<string, unknown> = { member };
      if (Array.isArray(edges)) body["edges"] = edges;
      // workspaces-gy8r: sent as typed; the daemon's admission gate checks it.
      if (opts.task !== undefined) body["task"] = opts.task;
      // rig add always talks to the LOCAL daemon (it has no --host), and the daemon resolves a relative
      // path against its own cwd, not the operator's. Resolve both against the caller's cwd here so the
      // path means what a shell would mean by it.
      if (opts.rigRoot) body["rigRoot"] = resolvePath(process.cwd(), opts.rigRoot);
      // workspaces-o9o.52: a `shipped:` culture names a file in the daemon's own install, not a path on this shell's disk: it goes as written.
      if (opts.culture !== undefined) {
        body["cultureFile"] = opts.culture === "" || opts.culture.startsWith("shipped:") ? opts.culture : resolvePath(process.cwd(), opts.culture);
      }

      const client = deps.clientFactory(getDaemonUrl(status));

      const refuse = (error: Record<string, unknown> & { message: string }) => {
        if (opts.json) console.log(JSON.stringify({ ok: false, ...error }, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
      };

      // Resolve before the POST: an ambiguous name must stop here, before any
      // mutation, rather than add the member to whichever rig matched first.
      const resolution = await resolveRigHandle(client, rigHandle);
      if (resolution.kind === "refused") {
        if (reportGuidedRedirect({ status: resolution.status, data: resolution.body }, Boolean(opts.json))) return;
        if (opts.json && printJsonRefusal(resolution.body)) return;
        reportRigHandleRefusal(resolution, opts.json);
        process.exitCode = 1;
        return;
      }

      // rig add has no --host and always targets the local daemon, while a
      // selected remote host makes whoami/ps report THAT host's rigs. A name
      // copied from them must not land on a same-named local rig (every
      // install has a `kernel`). Exact local ids keep working as before.
      const selectedHost = readSelectedHost();
      if (selectedHost !== "local" && (resolution.kind === "ambiguous" || (resolution.kind === "resolved" && resolution.byName))) {
        refuse({
          code: "remote_host_selected",
          message: `Host '${selectedHost}' is selected, but rig add only targets the local daemon, so it does not resolve the rig name '${rigHandle}'. Nothing was added. `
            + "Run rig add on that host, or pass the local rig id (find it with rig ps --json after rig host select local).",
        });
        return;
      }

      if (resolution.kind === "ambiguous") {
        const rigRoot = (opts.task !== undefined ? ` --task ${shellArg(opts.task)}` : "") + (opts.rigRoot ? ` --rig-root ${shellArg(opts.rigRoot)}` : "") + (opts.culture !== undefined ? ` --culture ${shellArg(opts.culture)}` : "");
        const suggestions = resolution.ids.map((id) => `rig add ${id} ${shellArg(podNamespace)} ${shellArg(fragmentPath)}${rigRoot}`);
        refuse({
          code: "rig_ambiguous",
          message: `'${rigHandle}' matches ${String(resolution.ids.length)} rigs. Nothing was added. Re-run with the specific id, e.g. ${suggestions.join("  |  ")}`,
          candidates: resolution.ids,
        });
        return;
      }
      const rigId = resolution.kind === "resolved" ? resolution.id : rigHandle;

      let res: { status: number; data: AddMemberResponse };
      try {
        res = await client.post<AddMemberResponse>(
          `/api/rigs/${encodeURIComponent(rigId)}/pods/${encodeURIComponent(podNamespace)}/members`,
          body,
          { timeoutMs: ADD_MEMBER_TIMEOUT_MS },
        );
      } catch (err) {
        if (err instanceof DaemonConnectionError) err.recheck = ADD_MEMBER_RECHECK;
        throw err;
      }
      const data = res.data;

      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(data)) return;
      if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(data) !== null) {
        console.error(formatHumanRefusal(data, res.status));
        printRefusalHint(data);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
        // Non-zero if the HTTP failed OR the new node did not fully launch.
        if (isDaemonResponseError(res) || (data.ok && data.result !== undefined && data.result.node.status !== "launched")) {
          process.exitCode = 1;
        }
        return;
      }

      if (isDaemonResponseError(res) || !data.ok) {
        // Honest 3-part error: the daemon's message already says what failed /
        // why / what to do (pod_not_found lists pods; member_conflict suggests a
        // new id); validation/preflight surface the specific field errors.
        const msg = data.message
          ?? (data.errors && data.errors.length > 0 ? data.errors.join("; ") : data.error)
          ?? `Add member failed (HTTP ${String(res.status)})`;
        console.error(msg);
        printRefusalHint(data);
        if (resolution.kind === "passthrough" && data.code === "rig_not_found") {
          console.error(`Could not list rigs to resolve a name. If this is a rig name, pass the rig id instead (${setOff("rig ps --json")}).`);
        }
        process.exitCode = 1;
        return;
      }

      const result = data.result;
      if (!result) {
        throw new Error("Add member response succeeded without a result payload.");
      }
      const node = result.node;
      const icon = node.status === "launched" ? "OK" : "FAIL";
      const session = node.sessionName ? ` (${node.sessionName})` : "";
      const error = node.error ? ` - ${node.error}` : "";
      console.log(`Added member to rig ${rigId === rigHandle ? rigId : `${rigHandle} (${rigId})`}`);
      console.log(`  Pod: ${result.podNamespace}`);
      console.log(`  Member: [${icon}] ${node.logicalId}${session}${error}`);

      const persistedEdges = result.edges ?? [];
      if (persistedEdges.length > 0) {
        console.log("  Edges:");
        for (const e of persistedEdges) console.log(`    ${e.from} ${e.kind} ${e.to}`);
      }

      if (result.warnings && result.warnings.length > 0) {
        console.log("");
        for (const w of result.warnings) console.log(`  Warning: ${w}`);
      }

      if (node.status !== "launched") {
        process.exitCode = 1;
      }
    });

  return cmd;
}
