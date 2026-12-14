// OF-102: `rig spec-source show|set` - read, or record, where an existing rig's spec came from, so
// `rig seat launch <seat> --fresh --startup-from spec` can re-read that rig's startup policy. Rigs made before
// OpenRig recorded a spec source have none. `set` changes only that record (audited); no seat is touched.
import nodePath from "node:path";
import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { reportRigHandleRefusal, resolveRigHandle } from "../rig-handle.js";
import {
  daemonResponseExitCode,
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  isDaemonServerError,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";

function handleSpecSourceGuidedRefusal(
  res: { status: number; data: unknown },
  json: boolean,
): boolean {
  if (reportGuidedRedirect(res, json)) return true;
  const payload = decodeRefusalPayload(res.data);
  if (refusalHintLine(payload) === null) return false;
  if (json) {
    if (printJsonRefusal(payload)) {
      if (isDaemonServerError(res)) process.exitCode = 2;
      return true;
    }
    return false;
  }
  console.error(formatHumanRefusal(payload, res.status));
  printRefusalHint(payload);
  process.exitCode = isDaemonServerError(res) ? 2 : 1;
  return true;
}

export function specSourceCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("spec-source")
    .description("Show or record the spec file a rig's fresh seat launches re-read startup files from");
  const getDeps = (): StatusDeps => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  /** The rig's id, or null after printing why not (ambiguous or unknown handles never reach a request). */
  async function resolveRig(client: DaemonClient, handle: string, json?: boolean): Promise<string | null> {
    const resolution = await resolveRigHandle(client, handle);
    if (resolution.kind === "refused") {
      if (handleSpecSourceGuidedRefusal({ status: resolution.status, data: resolution.body }, Boolean(json))) {
        return null;
      }
      reportRigHandleRefusal(resolution, json);
      process.exitCode = 1;
      return null;
    }
    if (resolution.kind === "resolved") return resolution.id;
    if (resolution.kind === "passthrough") return resolution.handle;
    const message = resolution.kind === "ambiguous"
      ? `'${resolution.name}' matches ${String(resolution.ids.length)} rigs; re-run with one id: ${resolution.ids.join(", ")}`
      : `No rig found matching '${resolution.handle}'. List rigs with ${setOff("rig ps")}.`;
    if (json) console.log(JSON.stringify({ ok: false, error: message })); else console.error(`Error: ${message}`);
    process.exitCode = 2;
    return null;
  }

  cmd.command("show")
    .argument("<rig>", "Rig name or ID")
    .option("--json", "JSON output")
    .description("Show the rig's recorded spec source, where it leads now, and whether it can be read")
    .action(async (rig: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const rigId = await resolveRig(client, rig, opts.json);
      if (!rigId) return;
      interface SpecSourceShowResponse {
        message?: string;
        error?: string;
        specSource?: string | null;
        rigName?: string;
        resolvedPath?: string | null;
        unavailable?: string | null;
        hostOverlay?: string | null;
      }
      const res = await client.get<SpecSourceShowResponse>(`/api/rigs/${encodeURIComponent(rigId)}/spec-source`);
      if (handleSpecSourceGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        const exitCode = daemonResponseExitCode(res);
        if (exitCode !== 0) process.exitCode = exitCode;
        return;
      }
      if (isDaemonResponseError(res)) {
        console.error(res.data.message ?? res.data.error ?? `Failed (HTTP ${String(res.status)})`);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }
      const source = res.data.specSource ?? null;
      if (!source) {
        const rigName = res.data.rigName ?? rig;
        console.log(`Rig ${rigName} records no spec source. Record one with ${setOff(`rig spec-source set ${shellWord(rigName)} <path-to-rig.yaml> --operator <address>`)}.`);
        return;
      }
      console.log(`Spec source: ${source}`);
      if (res.data.resolvedPath && res.data.resolvedPath !== source) console.log(`  now leads to: ${res.data.resolvedPath}`);
      if (res.data.hostOverlay) console.log(`  host overlay: ${res.data.hostOverlay}`);
      if (res.data.unavailable) console.log(`  cannot be used now: ${res.data.unavailable}`);
    });

  cmd.command("set")
    .argument("<rig>", "Rig name or ID")
    .argument("<path>", "Rig spec file (rig.yaml); a link keeps its spelling")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output")
    .description("Record or replace the rig's spec source (trusted spec folders only; audited; changes no seat, session or saved startup context)")
    .addHelpText("after", `
The spec must exist, parse as a rig spec, be named like this rig (or be a project rig spec for it), and
declare every seat the rig has. A surge seat <pod>.<member><N> (N from 2, no leading zero: impl2, qa10) added beside
the spec's <pod>.<member> counts as declared by that member and is compared with it. The path is recorded as typed (relative paths are made absolute against this
directory, but links are not followed), so a library link keeps leading to whatever release it points at later.

This decides what the rig's seats are started from, so the spec file must be one a seat could not have written:
it has to lie (by its real location, links followed) under the shared-docs rigs folder (<OPENRIG_HOME>/shared-docs/rigs, or
$OPENRIG_SHARED_DOCS_ROOT/rigs when that is set), the released copies
(~/.agents-release) or the spec library, be a regular file with one link, and sit on a path owned by you or root
and not writable by group or others. A spec in a temp folder, a git work tree or a seat's folder is refused; a git work
tree that encloses the running OpenRig install itself (Homebrew's prefix is one) does not count against that install's own specs.
The same rules are applied again every time the recorded source is READ (a fresh launch, a --fresh restore and its
restore-check, "rig seat set-mcp"), including for a source recorded by "rig up" before this command existed: a source
that no longer qualifies refuses that seat's launch with startup_source_untrusted (nothing is stopped, and it never
falls back to the saved files by itself). "rig spec-source show" says whether a launch would refuse it. A path inside
another OpenRig install's packaged specs (.../@openrig/cli/daemon/specs/...) is refused, because a launch always
reads a packaged spec from the running install.
No token is involved: the daemon takes the call from this host or a tailnet peer, and the folder rule gates it.

AFTER THIS, startup files come from the spec by default: a plain "rig seat launch <seat> --fresh" and every
seat listed with --fresh in a restore or "rig up --existing" re-read the spec instead of replaying the saved
files (not only --startup-from spec). Pass --startup-from stored to replay the saved files.

Examples:
  rig spec-source set kernel ~/.openrig/shared-docs/rigs/kernel/rig.yaml --operator me@kernel
  rig seat launch operator.agent@kernel --fresh --stop --startup-from spec --reason "re-read spec"`)
    .action(async (rig: string, path: string, opts: { operator?: string; json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const rigId = await resolveRig(client, rig, opts.json);
      if (!rigId) return;
      interface SpecSourceSetResponse {
        message?: string;
        error?: string;
        mismatches?: string[];
        changed?: boolean;
        rigName?: string;
        from?: string | null;
        to?: string;
        effect?: string;
        warnings?: string[];
        hostOverlay?: string | null;
      }
      const res = await client.post<SpecSourceSetResponse>(`/api/rigs/${encodeURIComponent(rigId)}/spec-source`, {
        path: nodePath.resolve(path), ...(opts.operator ? { operator: opts.operator } : {}),
      });
      if (handleSpecSourceGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        const exitCode = daemonResponseExitCode(res);
        if (exitCode !== 0) process.exitCode = exitCode;
        return;
      }
      if (isDaemonResponseError(res)) {
        console.error(res.data.message ?? res.data.error ?? `Failed (HTTP ${String(res.status)})`);
        const mismatches = res.data.mismatches;
        if (Array.isArray(mismatches)) for (const m of mismatches) console.error(`  - ${String(m)}`);
        printRefusalHint(res.data);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }
      const toPath = res.data.to ?? nodePath.resolve(path);
      if (res.data.changed === false) {
        console.log(`Spec source already ${toPath}; nothing changed.`);
        if (res.data.hostOverlay) console.log(`  host overlay: ${res.data.hostOverlay}`);
        return;
      }
      console.log(`Spec source of ${res.data.rigName ?? rig}: ${res.data.from ?? "(none)"} -> ${toPath}`);
      if (res.data.hostOverlay) console.log(`  host overlay: ${res.data.hostOverlay}`);
      console.log(String(res.data.effect));
      const warnings = res.data.warnings;
      if (Array.isArray(warnings)) for (const w of warnings) console.error(`Warning: ${String(w)}`);
    });

  return cmd;
}
