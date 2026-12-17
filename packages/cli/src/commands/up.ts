import nodePath from "node:path";
import { launchStatusIsRunning } from "@openrig/daemon/launch-status";
import { isGitHubBundleLink, importGitHubBundle, bundleIdentityLines, printBundleLinkError } from "../lib/bundle-source.js";
import { applyDeclaredConfigurationToYaml, authoredMapping, readDeclaredConfigurations, resolveConfiguration, ConfigurationError } from "../lib/bundle-configuration.js";
import { bundleRoutingSummary, bundleInstallError, startupAttentionSummary } from "./bundle.js";
import { buildUpBody } from "../up-request.js";
import { showBundleBehaviourBeforeAction } from "../bundle-behaviour.js";
import { resolveEffectiveHost } from "../host-selection.js";
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYamlDoc } from "yaml";
import { Command } from "commander";
import {
  asPlainRecord,
  daemonResponseExitCode,
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonRefusal,
  isDaemonResponseError,
  isGuidedRedirect,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { getDaemonStatus, getDaemonUrl, startDaemon, type LifecycleDeps, daemonStatusGuard } from "../daemon-lifecycle.js";
import { prepareDaemonAutoStart } from "../daemon-auto-start.js";
import type { StartOptions } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { freshSeatLaunchCommand, parseStartupFromArg, STARTUP_FROM_HELP, type StartupFromArg } from "../fresh-seat-advice.js";
import { launchAcceptedFreshSeats, printFreshSeatNotes } from "../fresh-seat-accept.js";
import { describeRestoreStartupSource, type RestoreStartupSourceReport } from "../restore-startup-source.js";
import { formatThreePart, type ThreePartRejection } from "./workflow-errors.js";
import { setOff, shellPath, shellWord } from "@openrig/daemon/command-text";

interface UpStagePayload {
  stage: string;
  status: string;
  detail?: { rigName?: string };
}

interface UpResponsePayload extends Record<string, unknown> {
  stages?: UpStagePayload[];
  errors?: string[];
  warnings?: string[];
  blockers?: RestoreBlocker[];
}

const LONG_RUNNING_UP_TIMEOUT_MS = 120_000;

/** OPR.0.3.4.2 — default interactive [y/N] prompt for the awaiting-decision
 *  ASK (TTY only; tests inject promptYesNo instead). Default answer: No. */
async function defaultPromptYesNo(question: string): Promise<boolean> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** Project rig whose project already has a stopped rig: ask resume / fresh / cancel.
 *  TTY only; tests inject promptProjectRigChoice. Default answer: cancel. */
async function defaultPromptProjectRigChoice(question: string): Promise<"resume" | "fresh" | null> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      const a = answer.trim().toLowerCase();
      resolve(a === "r" || a === "resume" ? "resume" : a === "f" || a === "fresh" ? "fresh" : null);
    });
  });
}

// OPR.0.3.2.22 Bug 3 helper — mirrors cwd-resolution.isPathInsideRoot in
// the daemon so the CLI can decide whether a path-form sourceRef lives
// inside the daemon install root without importing the daemon package.
function isPathInsideRoot(candidate: string, root: string): boolean {
  const relative = nodePath.relative(nodePath.resolve(root), nodePath.resolve(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative));
}

// #226 — mirrors cwd-resolution.isFilesystemRoot in the daemon.
function isFilesystemRoot(cwd: string): boolean {
  const resolved = nodePath.resolve(cwd);
  return resolved === nodePath.parse(resolved).root;
}

// OPR.0.4.4.11 (arch return R11-2) — pre-dispatch detection of a topology
// source for the --host rejection. Mirrors the daemon's FR-1 detection
// contract without importing the daemon package: `.rigtopology` extension,
// or a readable path-form YAML document with a top-level `rigs:` LIST.
export function sourceLooksLikeTopology(source: string): boolean {
  if (/\.rigtopology$/i.test(source)) return true;
  // Name-form sources (no slash, no known extension) keep rig-name
  // semantics — never sniffed (same precedence as the daemon router).
  if (!source.includes("/") && !(/\.(ya?ml)$/i.exec(source))) return false;
  try {
    const p = nodePath.resolve(source);
    if (!existsSync(p)) return false;
    const parsed: unknown = parseYamlDoc(readFileSync(p, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return Array.isArray((parsed as Record<string, unknown>)["rigs"]);
  } catch {
    return false; // unreadable/unparseable — existing flows own the error
  }
}

function handleUpInspectRefusal(
  res: { status: number; data: Record<string, unknown> },
  json: boolean,
): boolean {
  if (reportGuidedRedirect(res, json)) return true;
  const payload = decodeRefusalPayload(res.data);
  if (refusalHintLine(payload) === null) return false;
  if (json && printJsonRefusal(payload)) return true;
  console.error(formatHumanRefusal(payload, res.status));
  printRefusalHint(payload);
  const code = daemonResponseExitCode(res);
  process.exitCode = code === 0 ? 1 : code;
  return true;
}

export const HOST_TOPOLOGY_REJECTION =
  "rig up --host cannot take a topology source: per-entry 'host:' in the manifest is the ONLY placement mechanism for topologies (two placement mechanisms must not coexist). Put 'host: <id>' on the entries you want placed remotely and run 'rig up <topology>' without --host.";

export function upCommand(
  depsOverride?: StatusDeps & {
    lifecycleDeps?: LifecycleDeps;
    preflightExec?: (cmd: string) => Promise<string>;
    /** workspaces-ptem: the daemon-port probe (true = free); default is the real TCP connect. A test injects its own. */
    checkPort?: (host: string, port: number) => Promise<boolean>;
    /** OPR.0.3.4.2 — injectable [y/N] prompt for the awaiting-decision ASK
     *  (tests drive it; default = readline on stdin, offered on TTY only). */
    promptYesNo?: ((question: string) => Promise<boolean>) | undefined;
    /** Resume-or-fresh ASK for a project rig whose project already has a stopped rig. */
    promptProjectRigChoice?: ((question: string) => Promise<"resume" | "fresh" | null>) | undefined;
  },
): Command {
  const cmd = new Command("up")
    .description("Launch a rig or managed app from a spec, library entry, or bundle")
    .addHelpText("after", `
Examples:
  rig up secrets-manager
  rig up ./rig.yaml
  rig up ./demo.rigbundle --target ~/work

An existing rig's name restores that rig from its automatically selected usable
snapshot, resuming seats where their harness allows; it refuses while any of its seats is live. A spec
whose rig name already exists starts a new team in place of the stopped one, which
is archived, and refuses if the old one may still be running. To bring a stopped
team back with its conversations, run rig up <rig-name> --existing, not the spec.

A GitHub folder link takes local: and path: agent refs that resolve inside the fetched repository; a shipped: or
agents-release: ref is refused, since it would name an agent from the reader's installed OpenRig or deployed agents
release rather than from the repository.
`);
  const getDepsF = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .argument("<source>", "GitHub bundle link, path to a .yaml rig spec or .rigbundle, or a library name such as secrets-manager")
    .option("--non-interruptive", "Accept harness first-launch warnings for this rig at full bypass; saved for later launches")
    .option("--no-non-interruptive", "Turn off this rig's saved warning-acceptance choice (stop an existing rig with rig down first)")
    .option("--plan", "Plan mode — preview without executing")
    .option("--skip-version-check", "Operator-explicit override of a .rigbundle's minimum daemon and CLI version check (NOT recommended for routine use)")
    .option("--yes", "Auto-approve trusted actions")
    .option("--cwd <path>", "Override launch working directory for all members for this run only")
    .option("--target <root>", "Install target for a .rigbundle (default: current directory). A v2 bundle is materialized there and relative member cwds resolve against it; --cwd still overrides launch cwd")
    .option("--preset <name>", "Choose a declared configuration preset from configurations.yaml (GitHub bundle links, library specs, and local YAML specs)")
    .option("--seat <member=runtime>", "Choose a declared seat runtime from configurations.yaml; repeatable", (v: string, all: string[]) => [...all, v], [] as string[])
    .option("--runtime <runtime>", "Choose one declared runtime for every non-terminal seat from configurations.yaml")
    .option("--existing", "Treat <source> as an existing rig name; bypass library-spec name resolution")
    .option("--on-existing <choice>", "What to do when the name is already taken. fresh archives the existing team and starts a new one: for a project rig whose project already has a stopped rig, and for a spec or bundle whose existing team has lost every seat terminal (a bundle is installed in the --target folder; a team installed in another folder leaves that folder as it is). resume brings a stopped project rig back. Without it, rig up asks on a terminal for a project rig, and refuses a spec or bundle over a team that has lost its terminals (resume that team with rig up <name> --existing)")
    .option("--fresh <seats...>", "Deliberately fresh-prime the named seats (logical ids) instead of resuming their original sessions (operation B; reported as fresh-primed)")
    .option("--startup-from <source>", "With an existing rig: where the seats you list with --fresh (and any seat you accept a fresh start for) take their startup files from: spec (default; the rig's spec as it is now), stored (the files saved at the seat's last successful launch) or snapshot:<snapshot-id> (that snapshot's copy of each listed seat's files, checked before the seat is started). Every other seat comes back on its saved files")
    .option("--json", "JSON output for agents")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .action(async (source: string, opts: { nonInterruptive?: boolean; plan?: boolean; yes?: boolean; cwd?: string; target?: string; existing?: boolean; fresh?: string[]; json?: boolean; host?: string | undefined; preset?: string; seat?: string[]; runtime?: string; onExisting?: string; startupFrom?: string; skipVersionCheck?: boolean }) => {
      // OF-32 stage 3: the restore's escape from re-reading the spec, checked before anything is sent.
      if (opts.startupFrom !== undefined && parseStartupFromArg(opts.startupFrom) === null) {
        const error = { ok: false, code: "invalid_startup_from", message: `--startup-from takes ${STARTUP_FROM_HELP} (got "${opts.startupFrom}").` };
        if (opts.json) console.log(JSON.stringify(error)); else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      const startupFrom = opts.startupFrom as StartupFromArg | undefined;
      const startupFromBody = startupFrom ? { startupFrom } : {};
      // Re-check G1 (5ffd9b97): `snapshot:<id>` was named for the listed seats; the CLI cannot check it for another seat,
      // so the advice and accepted fresh starts for seats left awaiting a decision take the default (the daemon's own
      // per-seat error text names snapshot:<id> only where it checked that snapshot for that seat).
      const adviceStartupFrom = startupFrom?.startsWith("snapshot:") ? undefined : startupFrom;
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly. Topology
      // sources are EXEMPT: per-entry host: is the only topology placement
      // (shipped R11-2); implicit selection must not turn a flagless
      // topology up into the rejected --host form.
      if (!sourceLooksLikeTopology(source)) opts.host = resolveEffectiveHost(opts.host);
      const deps = getDepsF();

      // Link preparation verifies the effective endpoint before fetch or local auto-start.
      // Existing path/name dispatch below is unchanged.
      if (isGitHubBundleLink(source)) {
        try {
          const imported = await importGitHubBundle(source, deps, opts);
          if (reportGuidedRedirect(imported.res, Boolean(opts.json))) return;
          if (opts.json && printJsonRefusal(imported.res.data)) return;
          if (!isDaemonResponseError(imported.res) && refusalHintLine(imported.res.data) !== null) {
            console.error(formatHumanRefusal(imported.res.data, imported.res.status));
            printRefusalHint(imported.res.data);
            process.exitCode = 1;
            return;
          }
          if (isDaemonResponseError(imported.res)) {
            if (opts.json) console.log(JSON.stringify(imported.res.data)); else {
              console.error(imported.res.data["error"] ?? "Create failed");
              printRefusalHint(imported.res.data);
            }
            process.exitCode = 2; return;
          }
          let linkInspectRes: { status: number; data: Record<string, unknown> } | undefined;
          let linkInspectErr: unknown;
          try {
            linkInspectRes = await imported.client.post<Record<string, unknown>>(
              "/api/bundles/inspect", { bundlePath: imported.bundlePath },
            );
          } catch (err) {
            linkInspectErr = err;
          }
          if (linkInspectRes !== undefined && handleUpInspectRefusal(linkInspectRes, Boolean(opts.json))) return;
          const behaviour = await showBundleBehaviourBeforeAction(() =>
            linkInspectRes !== undefined
              ? Promise.resolve(linkInspectRes)
              : Promise.reject(linkInspectErr instanceof Error ? linkInspectErr : new Error(String(linkInspectErr))),
          );
          let installed: { status: number; data: Record<string, unknown> };
          try {
            installed = await imported.client.post<Record<string, unknown>>("/api/bundles/install", buildUpBody({
              bundlePath: imported.bundlePath, plan: opts.plan ?? false, autoApprove: opts.yes ?? false, nonInterruptive: opts.nonInterruptive,
              targetRoot: opts.target ? nodePath.resolve(opts.target) : process.cwd(),
              cwdOverride: opts.cwd ? nodePath.resolve(opts.cwd) : undefined,
            }, opts), { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS });
          } catch {
            throw new Error(`Bundle install outcome is unknown. Archive retained at ${imported.bundlePath}; check rig ps and rig bundle history before retrying.`);
          }
          if (reportGuidedRedirect(installed, Boolean(opts.json))) return;
          const { source: builtSource, configurationId, packageDigest, archiveHash, assembler } = imported.res.data;
          const bundleMeta = { source: builtSource, configurationId, packageDigest, archiveHash, assembler, ...(behaviour ? { behaviour } : {}) };
          if (opts.json && printJsonRefusal(installed.data, bundleMeta)) return;
          if (!opts.json && !isDaemonResponseError(installed) && refusalHintLine(installed.data) !== null) {
            console.error(formatHumanRefusal(installed.data, installed.status));
            printRefusalHint(installed.data);
            process.exitCode = 1;
            return;
          }
          const data = { ...installed.data, ...bundleMeta };
          if (opts.json) console.log(JSON.stringify(data));
          else {
            for (const line of bundleIdentityLines(data)) console.log(line);
            const installedStatus = typeof installed.data["status"] === "string" ? installed.data["status"] : (isDaemonResponseError(installed) ? "not attempted" : "unknown");
            console.log(`Status: ${installedStatus}`);
            for (const line of startupAttentionSummary(installed.data)) console.log(line);
            if (typeof installed.data["rigId"] === "string" && installed.data["rigId"]) console.log(`Rig: ${installed.data["rigId"]}`);
            for (const line of bundleRoutingSummary(installed.data)) console.log(line);
            for (const warning of (installed.data["warnings"] as string[] | undefined) ?? []) console.warn(warning);
            if (isDaemonResponseError(installed)) {
              console.error(bundleInstallError(installed.data, false));
              printRefusalHint(installed.data);
            }
          }
          if (isDaemonResponseError(installed) || ["failed", "partial", "partially_restored", "not_attempted"].includes(String(installed.data["status"] ?? installed.data["rigResult"]))) process.exitCode = installed.status === 409 ? 1 : 2;
        } catch (err) { printBundleLinkError(err, opts.json); }
        return;
      }

      if (opts.host) {
        const hasRemoteConfigChoice = opts.preset !== undefined || (opts.seat?.length ?? 0) > 0 || opts.runtime !== undefined;
        if (hasRemoteConfigChoice) {
          const msg = "--preset/--seat/--runtime cannot be combined with --host; run 'rig up' on the target host or build a configured archive with 'rig bundle create --preset/--seat'.";
          if (opts.json) {
            console.log(JSON.stringify({ ok: false, error: msg, code: "configuration_not_supported_remote" }));
          } else {
            console.error(msg);
          }
          process.exitCode = 1;
          return;
        }
        // OPR.0.4.4.11 R11-2: --host + topology source is REJECTED before
        // any dispatch — per-entry 'host:' is the only topology placement
        // mechanism. The daemon route carries the same rejection on its
        // public write path (double-sided enforcement, arch ruling 4).
        if (sourceLooksLikeTopology(source)) {
          if (opts.json) {
            console.log(JSON.stringify({ ok: false, error: HOST_TOPOLOGY_REJECTION, code: "host_flag_topology" }));
          } else {
            console.error(HOST_TOPOLOGY_REJECTION);
          }
          process.exitCode = 1;
          return;
        }
        const { runRemoteHttpOp } = await import("../remote-host-ops.js");
        const body = buildUpBody({
          sourceRef: source,
          plan: opts.plan,
          autoApprove: opts.yes, nonInterruptive: opts.nonInterruptive,
          cwdOverride: opts.cwd,
          targetRoot: opts.target,
          existing: opts.existing,
          freshLogicalIds: opts.fresh,
          ...startupFromBody,
        }, opts);
        let remoteInspectRes: { status: number; data: Record<string, unknown> } | undefined;
        let remoteInspectErr: unknown;
        if (/\.rigbundle$/i.test(source) && !opts.existing) {
          try {
            const inspected = await runRemoteHttpOp(opts.host, "POST", "/api/bundles/inspect", { bundlePath: source }, deps, opts);
            remoteInspectRes = {
              status: inspected.status ?? (inspected.ok ? 200 : 500),
              data: asPlainRecord(decodeRefusalPayload(inspected.data)) ?? { error: inspected.error },
            };
          } catch (err) {
            remoteInspectErr = err;
          }
          if (remoteInspectRes !== undefined && handleUpInspectRefusal(remoteInspectRes, Boolean(opts.json))) return;
        }
        const behaviour = /\.rigbundle$/i.test(source) && !opts.existing
          ? await showBundleBehaviourBeforeAction(() =>
            remoteInspectRes !== undefined
              ? Promise.resolve(remoteInspectRes)
              : Promise.reject(remoteInspectErr instanceof Error ? remoteInspectErr : new Error(String(remoteInspectErr))),
          ) : undefined;
        const result = await runRemoteHttpOp(opts.host, "POST", "/api/up", body, deps, { ...opts, timeoutMs: opts.plan ? undefined : LONG_RUNNING_UP_TIMEOUT_MS });
        if (opts.json && printJsonRefusal(result.data, { ...result })) return;
        if (behaviour) result.data = { ...(result.data as Record<string, unknown> | undefined), behaviour };
        if (opts.json) {
          console.log(JSON.stringify(result));
          if (!result.ok) process.exitCode = 1;
        } else if (result.ok) {
          console.log(JSON.stringify(result.data, null, 2));
        } else {
          for (const line of formatRemoteUpFailure(opts.host, result)) console.error(line);
          printRefusalHint(result.data);
          process.exitCode = 1;
        }
        return;
      }

      // Run preflight before auto-start
      let status = await getDaemonStatus(deps.lifecycleDeps);
      if (status.state !== "running") {
        let startOptions: StartOptions;
        try {
          const prepared = await prepareDaemonAutoStart(deps.lifecycleDeps, depsOverride?.preflightExec, depsOverride?.checkPort);
          startOptions = prepared.options;
          const preflightResult = prepared.preflight;
          if (!preflightResult.ready) {
            for (const check of preflightResult.checks.filter((c) => !c.ok)) {
              console.error(`✗ ${check.name}: ${check.error ?? "unknown error"}`);
              if (check.reason) console.error(`  Why: ${check.reason}`);
              if (check.fix) console.error(`  Fix: ${check.fix}`);
            }
            process.exitCode = 1;
            return;
          }
        } catch (preErr) {
          console.error(`Preflight error: ${preErr instanceof Error ? preErr.message : String(preErr)}`);
          process.exitCode = 1;
          return;
        }

        try {
          await startDaemon(startOptions, deps.lifecycleDeps);
          status = await getDaemonStatus(deps.lifecycleDeps);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 2;
          return;
        }
      }

      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      // Detect rig name vs file path: names don't contain / and don't end in
      // .yaml/.yml/.rigbundle/.rigtopology. OPR.0.4.4.11 (guard G-1): the
      // topology extension resolves as a PATH (same as yaml/rigbundle) so a
      // bare `factory.rigtopology` reaches the daemon's topology routing
      // instead of library/existing-rig name resolution. Extensionless
      // no-slash sources keep rig_name precedence byte-for-byte.
      const isRigName = !source.includes("/") && !(/\.(ya?ml|rigbundle|rigtopology)$/i.exec(source));
      let sourceRef = isRigName ? source : nodePath.resolve(source);

      // If it looks like a name, check for library spec match
      let defaultLibraryCwdOverride: string | undefined;
      // OF-32: a library spec reached through a link is launched by its real path; the link path is sent too,
      // so the rig records the spelling whose target can move to a later release.
      let specSourceRef: string | undefined;
      // Cache rig summaries so we can both detect ambiguity AND derive lifecycleState
      // for "Recovering ..." vs "Turning on ..." wording (post-L2).
      let rigSummariesCache: { id: string; name: string; lifecycleState?: string }[] | null = null;
      let summaryRefusal: unknown;
      let summaryRefusalStatus = 403;
      let summaryWasRefused = false;
      const reportSummaryRefusal = (body: unknown, status = 403): void => {
        if (opts.json) {
          if (printJsonRefusal(body)) return;
          console.log(JSON.stringify(body));
          printRefusalHint(body);
        } else {
          console.error(formatHumanRefusal(body, status));
          printRefusalHint(body);
        }
        process.exitCode = 1;
      };
      const fetchRigSummaries = async () => {
        if (rigSummariesCache !== null) return rigSummariesCache;
        try {
          const res = await client.get<{ id: string; name: string; lifecycleState?: string }[]>("/api/rigs/summary");
          if (isGuidedRedirect(res) || isDaemonRefusal(res) || res.status === 403) {
            summaryWasRefused = true;
            summaryRefusal = res.data;
            summaryRefusalStatus = res.status;
            return [];
          }
          rigSummariesCache = Array.isArray(res.data) ? res.data : [];
        } catch {
          rigSummariesCache = [];
        }
        return rigSummariesCache;
      };
      // OPR.0.3.3.19 (AC-7): archived rigs are excluded from default `rig up`
      // name resolution. If <source> matches ONLY an archived rig (no active
      // rig of that name), refuse with an honest error pointing at
      // `rig unarchive` - never silently restore an archived rig, never
      // silently fall through. Applies to both default and --existing paths.
      const refuseArchivedName = async (name: string): Promise<boolean> => {
        const activeSummaries = await fetchRigSummaries();
        if (summaryWasRefused) {
          reportSummaryRefusal(summaryRefusal, summaryRefusalStatus);
          return true;
        }
        const activeMatch = activeSummaries.some((r) => r.name === name);
        if (!activeMatch) {
          try {
            const archRes = await client.get<{ id: string; name: string }[]>(
              "/api/rigs/summary?archived=only",
            );
            if (isGuidedRedirect(archRes) || isDaemonRefusal(archRes) || archRes.status === 403) {
              reportSummaryRefusal(archRes.data, archRes.status);
              return true;
            }
            const archivedMatches = (Array.isArray(archRes.data) ? archRes.data : []).filter((r) => r.name === name);
            if (archivedMatches.length > 0) {
              // `rig unarchive` resolves by rig ID, not name (it posts to
              // /api/rigs/<rigId>/unarchive), so the remediation MUST name the
              // id - telling the operator `rig unarchive <name>` would 404. If
              // the name is ambiguous across multiple archived rigs, surface the
              // id list rather than guessing a single target.
              const ids = archivedMatches.map((r) => r.id);
              const singleId = ids.length === 1 ? ids[0] : undefined;
              if (opts.json) {
                console.log(JSON.stringify({
                  error: "rig_archived",
                  rig: name,
                  archivedRigIds: ids,
                  // OF-288: a lone command is the whole value; with a sentence after it, it is set off.
                  action: singleId !== undefined
                    ? `rig unarchive ${shellWord(singleId)}`
                    : `${setOff("rig unarchive <rigId>")} (archived rigs named '${name}': ${ids.join(", ")})`,
                }));
              } else if (singleId !== undefined) {
                console.error(`Rig "${name}" is archived, so it is hidden from 'rig up' name resolution.`);
                console.error(`  Bring it back first: ${setOff(`rig unarchive ${shellWord(singleId)}`)}`);
                console.error(`  Then power it on:    ${setOff(`rig up ${shellWord(name)}`)}`);
              } else {
                console.error(`${String(ids.length)} archived rigs are named "${name}"; they are hidden from 'rig up' name resolution.`);
                console.error(`  Unarchive the one you want by id (then 'rig up'):`);
                for (const id of ids) console.error(`    rig unarchive ${shellWord(id)}`);
              }
              process.exitCode = 1;
              return true;
            }
          } catch {
            // Archived-summary probe failed (e.g. older daemon) - fall through
            // to normal resolution; there are no archive semantics to enforce.
          }
        }
        return false;
      };
      if (isRigName && await refuseArchivedName(source)) return;
      if (isRigName && !opts.existing) {
        const { GuidedLibrarySpecRefusalError, resolveLibrarySpec } = await import("./specs.js");
        try {
          const entry = await resolveLibrarySpec(client, source, { kind: "rig" });
          // Library match found — check for existing-rig collision
          // Use /api/rigs/summary which mirrors findRigsByName (includes stopped rigs)
          const rigSummaries = await fetchRigSummaries();
          // An alias must not bypass the canonical name's existing/archive checks.
          const resolvedName = source === "first-project" && entry.name === "starter" && entry.sourceType === "builtin"
            ? entry.name : source;
          if (resolvedName !== source && await refuseArchivedName(resolvedName)) return;
          const rigMatches = rigSummaries.filter((r) => r.name === source || r.name === resolvedName);
          if (rigMatches.length > 0) {
            console.error(`'${source}' is ambiguous — it matches both an existing rig restore target and a library spec.`);
            console.error(`  To launch the library spec: ${setOff(`rig up ${shellPath(entry.sourcePath)}`)}`);
            console.error(`  The rig-name match refers to a stopped rig / snapshot-backed restore path.`);
            // OF-135: rigs that share the name are reached by id.
            const singleMatch = rigMatches.length === 1 ? rigMatches[0] : undefined;
            const recover = singleMatch !== undefined
              ? setOff(`rig up ${shellWord(singleMatch.name)} --existing`)
              : `${setOff("rig up <rig-id> --existing")}, with one of: ${rigMatches.map((r) => r.id).join(", ")}`;
            console.error(`  To recover the existing rig instead of importing a starter: ${recover}`);
            process.exitCode = 1;
            return;
          }
          sourceRef = entry.sourcePath;
          if (entry.linkPath) specSourceRef = entry.linkPath;
          if (!opts.cwd && entry.kind === "rig" && entry.sourceType === "builtin") {
            defaultLibraryCwdOverride = process.cwd();
          }
        } catch (resolveErr) {
          if (resolveErr instanceof GuidedLibrarySpecRefusalError) {
            const refusal = { status: resolveErr.status, data: resolveErr.payload };
            if (!reportGuidedRedirect(refusal, Boolean(opts.json))) {
              if (opts.json && printJsonRefusal(refusal.data)) {
                const code = daemonResponseExitCode(refusal);
                process.exitCode = code === 0 ? 1 : code;
              } else {
                console.error(formatHumanRefusal(refusal.data, refusal.status));
                printRefusalHint(refusal.data);
                const code = daemonResponseExitCode(refusal);
                process.exitCode = code === 0 ? 1 : code;
              }
            }
            return;
          }
          // Ambiguity within library — surface it
          const resolveMessage = resolveErr instanceof Error
            ? resolveErr.message
            : (typeof resolveErr === "object" && resolveErr !== null && "message" in resolveErr && typeof resolveErr.message === "string" ? resolveErr.message : undefined);
          if (resolveMessage?.includes("ambiguous")) {
            console.error(resolveMessage);
            process.exitCode = 1;
            return;
          }
          // Not found or other error — proceed with existing rig-name behavior
        }

        // Wording divergence (post-L2): if sourceRef stayed as the rig name we are
        // routing through the existing-rig restore path. Print "Recovering ..." or
        // "Turning on ..." per the rig's derived lifecycleState. Help text honesty:
        // "Recover" describes what `rig up` does; it does not promise success before
        // tester L4 VM proof completes.
        if (sourceRef === source && !opts.json) {
          const summaries = await fetchRigSummaries();
          const match = summaries.find((r) => r.name === source);
          if (match?.lifecycleState === "recoverable") {
            console.log(`Recovering rig "${source}" from latest snapshot or current DB state...`);
          } else if (match?.lifecycleState === "stopped") {
            console.log(`Turning on rig "${source}"...`);
          }
        }
      } else if (isRigName && opts.existing && !opts.json) {
        const summaries = await fetchRigSummaries();
        const match = summaries.find((r) => r.name === source);
        if (match?.lifecycleState === "recoverable") {
          console.log(`Recovering rig "${source}" from latest snapshot or current DB state...`);
        } else {
          console.log(`Turning on existing rig "${source}"...`);
        }
      }

      const isRigBundle = !isRigName && /\.rigbundle$/i.test(sourceRef);
      const targetRoot = opts.target ? nodePath.resolve(opts.target) : (isRigBundle ? process.cwd() : undefined);

      // OPR.0.3.2.22 Bug 3 — extend the bare `rig up <builtin>` default-cwd
      // treatment to path-form. Builtin starter specs declare member-level
      // cwd: "." which resolves to the spec directory (inside the daemon's
      // install root). Without --cwd that trips getOpenRigInstallCwdError
      // at preflight. Bare-name form is already rescued at the
      // resolveLibrarySpec branch above (entry.sourceType === "builtin");
      // path-form `rig up <install-internal-spec>` is the remaining gap.
      //
      // Detection: source is path-form (not isRigName, not isRigBundle),
      // no --cwd was given, no defaultLibraryCwdOverride was set by the
      // bare-name branch above, AND the resolved path lives inside the
      // daemon's install root (fetched via /api/info). When all hold,
      // default cwdOverride to process.cwd() so the operator's project
      // dir is used as launch cwd, and print a one-line notice. If
      // /api/info is unavailable, fall through to daemon preflight; a
      // structured refusal's guidance is shown without stopping that request.
      //
      // Structural redesign of how builtin starter specs declare cwd is
      // out of scope (deferred to 0.3.3 per the slice triage).
      let infoRefusal: unknown;
      if (!opts.cwd && !isRigName && !isRigBundle && defaultLibraryCwdOverride === undefined) {
        try {
          // Short timeout: a healthy daemon answers /api/info in <100ms; if
          // it doesn't, fall through to the daemon's own preflight error
          // rather than adding a multi-second stall to every rig up.
          const infoRes = await client.get<{ installRoot?: string } | null | undefined>("/api/info", { timeoutMs: 2000 });
          if (isDaemonRefusal(infoRes)) {
            infoRefusal = infoRes.data;
            printRefusalHint(infoRes.data);
          }
          const installRoot = infoRes.data?.installRoot;
          if (installRoot && isPathInsideRoot(sourceRef, installRoot)) {
            defaultLibraryCwdOverride = process.cwd();
            if (!opts.json) {
              console.log("Defaulting cwd to current directory because the spec lives inside the OpenRig install.");
            }
          }
        } catch {
          // /api/info unavailable — fall through. The daemon preflight
          // returns getOpenRigInstallCwdError if this is in fact the
          // install-internal case; the operator gets the same hint they
          // would have gotten pre-Bug-3.
        }
      }

      // #226 — the launch continues, but a cwd this command chose (not an explicit --cwd) that is the
      // filesystem root puts every agent's project files there, which is rarely what the person meant.
      if (defaultLibraryCwdOverride !== undefined && isFilesystemRoot(defaultLibraryCwdOverride)) {
        console.error(`warning: launching in ${defaultLibraryCwdOverride} because it is your current directory. Agents write their project files (.claude/, .mcp.json and similar) in their working directory, and some may fail if it isn't writable. To launch in your project, run rig up again from it or pass --cwd <project dir>.`);
      }

      // OPR.0.3.4.4 — honest async: a client timeout / connection loss in
      // APPLY mode does NOT mean the operation failed; the daemon may still
      // be processing. Report in-progress/unknown with a verify command,
      // never a bare connection failure (the false-failure that caused the
      // outage's wrong next move). No operation id is surfaced client-side
      // on timeout today, so the honest message is the MVP floor.
      const printHonestTimeout = (err: DaemonConnectionError): void => {
        if (err.provablyNotSent) {
          console.error(`The request was not sent — the daemon is stalled or unreachable.`);
          console.error(`Retry once the daemon recovers; check 'rig status' and the daemon logs / slow-operations.jsonl if it remains unresponsive.`);
          console.error(`(underlying: ${err.message})`);
        } else {
          console.error(`The CLI timed out waiting for the daemon, but the operation may STILL BE IN PROGRESS.`);
          console.error(`This does not mean the operation failed; the daemon may still be processing it.`);
          console.error(`Verify the actual state with: rig ps`);
          console.error(`(underlying: ${err.message})`);
        }
        process.exitCode = 1;
      };

      const hasConfigChoice = opts.preset !== undefined || (opts.seat?.length ?? 0) > 0 || opts.runtime !== undefined;
      const configurationChoice = hasConfigChoice
        ? {
            ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
            ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
            ...((opts.seat?.length ?? 0) > 0 ? { seats: opts.seat } : {}),
          }
        : undefined;
      let chosenConfiguration: { id: string; preset?: string } | undefined;
      if (configurationChoice !== undefined) {
        if (opts.existing || (isRigName && sourceRef === source)) {
          const msg = "--preset/--seat/--runtime only apply when launching a spec, not when restoring an existing rig.";
          if (opts.json) console.log(JSON.stringify({ ok: false, error: msg, code: "configuration_not_applicable" }));
          else console.error(msg);
          process.exitCode = 1;
          return;
        }
        if (isRigBundle) {
          const msg = "A .rigbundle archive is already built for one configuration; rebuild it with 'rig bundle create --preset/--seat' or pass the source rig spec.";
          if (opts.json) console.log(JSON.stringify({ ok: false, error: msg, code: "configuration_not_applicable" }));
          else console.error(msg);
          process.exitCode = 1;
          return;
        }
        if (existsSync(sourceRef)) {
          try {
            const rigDir = nodePath.dirname(sourceRef);
            const declared = readDeclaredConfigurations(rigDir);
            if (!declared) {
              throw new ConfigurationError(`This spec has no configurations.yaml beside ${sourceRef}; add configurations.yaml or launch without --preset/--seat/--runtime.`);
            }
            const rawSpecText = readFileSync(sourceRef, "utf-8");
            const chosen = resolveConfiguration(declared, authoredMapping(sourceRef), configurationChoice);
            applyDeclaredConfigurationToYaml(rawSpecText, declared, chosen);
            chosenConfiguration = { id: chosen.configurationId, ...(chosen.preset ? { preset: chosen.preset } : {}) };
            if (!opts.json) {
              console.log(`Configuration: ${chosen.preset ? `${chosen.preset} (${chosen.configurationId})` : chosen.configurationId}`);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (opts.json) console.log(JSON.stringify({ ok: false, error: msg, code: "invalid_configuration" }));
            else console.error(msg);
            process.exitCode = 1;
            return;
          }
        }
      }

      let localInspectRes: { status: number; data: Record<string, unknown> } | undefined;
      let localInspectErr: unknown;
      if (isRigBundle) {
        try {
          localInspectRes = await client.post<Record<string, unknown>>(
            "/api/bundles/inspect", { bundlePath: sourceRef },
          );
        } catch (err) {
          localInspectErr = err;
        }
        if (localInspectRes !== undefined && handleUpInspectRefusal(localInspectRes, Boolean(opts.json))) return;
      }
      const behaviour = isRigBundle ? await showBundleBehaviourBeforeAction(() =>
        localInspectRes !== undefined
          ? Promise.resolve(localInspectRes)
          : Promise.reject(localInspectErr instanceof Error ? localInspectErr : new Error(String(localInspectErr))),
      ) : undefined;
      if (opts.onExisting !== undefined && opts.onExisting !== "resume" && opts.onExisting !== "fresh") {
        console.error(`--on-existing takes resume or fresh (got "${opts.onExisting}").`);
        process.exitCode = 1;
        return;
      }
      let res: { status: number; data: UpResponsePayload };
      try {
        res = await client.post<UpResponsePayload>("/api/up", buildUpBody({
          sourceRef,
          plan: opts.plan ?? false,
          autoApprove: opts.yes ?? false, nonInterruptive: opts.nonInterruptive,
          cwdOverride: opts.cwd ? nodePath.resolve(opts.cwd) : defaultLibraryCwdOverride,
          targetRoot,
          // OPR.0.3.4.2 — operation B opt-in seats (deliberate fresh-prime).
          freshLogicalIds: opts.fresh,
          ...startupFromBody,
          ...(opts.onExisting === "fresh" ? { onExisting: "fresh" } : {}),
          ...(specSourceRef ? { specSourceRef } : {}),
          ...(configurationChoice ? { configuration: configurationChoice } : {}),
        }, opts), opts.plan ? undefined : { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS });

        // A project rig whose project already has a stopped rig: resume it or start fresh,
        // as chosen by --on-existing or asked on a terminal, then run that choice.
        if (res.status === 409 && res.data["code"] === "project_rig_exists") {
          const stage = (res.data.stages ?? [])
            .find((st) => st.stage === "resolve_spec");
          const rigName = stage?.detail?.rigName;
          const explanation = (res.data.errors ?? [])[0] ?? "This project already has a stopped rig.";
          const interactive = !opts.json && (Boolean(process.stdin.isTTY && process.stdout.isTTY) || Boolean(deps.promptProjectRigChoice));
          let choice: "resume" | "fresh" | null = opts.onExisting === "resume" ? "resume" : null;
          if (!choice && interactive && rigName) {
            const ask = deps.promptProjectRigChoice ?? defaultPromptProjectRigChoice;
            choice = await ask(`This project already has a stopped rig "${rigName}". [r]esume it, start [f]resh (archives it), or anything else to cancel: `);
          }
          if (!choice || !rigName) {
            if (opts.json) {
              console.log(JSON.stringify(res.data));
            } else {
              console.error(explanation);
              if (interactive) console.error("Cancelled; nothing was changed.");
            }
            process.exitCode = 1;
            return;
          }
          if (choice === "resume") {
            if (!opts.json) console.log(`Resuming rig "${rigName}"...`);
            sourceRef = rigName;
            res = await client.post<UpResponsePayload>("/api/up", buildUpBody({
              sourceRef: rigName,
              plan: false,
              autoApprove: opts.yes ?? false, nonInterruptive: opts.nonInterruptive,
              ...startupFromBody,
            }, opts), { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS });
          } else {
            if (!opts.json) console.log(`Archiving the stopped rig "${rigName}" and starting fresh...`);
            res = await client.post<UpResponsePayload>("/api/up", buildUpBody({
              sourceRef,
              plan: false,
              autoApprove: opts.yes ?? false, nonInterruptive: opts.nonInterruptive,
              cwdOverride: opts.cwd ? nodePath.resolve(opts.cwd) : defaultLibraryCwdOverride,
              targetRoot,
              freshLogicalIds: opts.fresh,
              onExisting: "fresh",
              ...(specSourceRef ? { specSourceRef } : {}),
              ...(configurationChoice ? { configuration: configurationChoice } : {}),
            }, opts), { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS });
          }
        }
      } catch (err) {
        if (err instanceof DaemonConnectionError && !opts.plan) {
          printHonestTimeout(err);
          return;
        }
        throw err;
      }

      if (behaviour) res.data = { ...res.data, behaviour };
      if (chosenConfiguration) {
        res.data = {
          ...res.data,
          configurationId: chosenConfiguration.id,
          ...(chosenConfiguration.preset ? { preset: chosenConfiguration.preset } : {}),
        };
      }

      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data, infoRefusal ? { infoRefusal } : {})) return;
      if (opts.json) {
        console.log(JSON.stringify(infoRefusal ? { ...res.data, infoRefusal } : res.data));
        if (isDaemonResponseError(res)) process.exitCode = res.status === 409 ? 1 : 2;
        const rigResult = res.data["rigResult"] as string | undefined;
        if (rigResult === "partially_restored" || rigResult === "failed" || rigResult === "not_attempted") process.exitCode = 1;
        return;
      }
      if (!isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
        console.error(formatHumanRefusal(res.data, res.status));
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      // OPR.0.4.4.11 — topology aggregate rendering (full success OR honest
      // partial; the daemon returns the same closed {rigRef, host, status,
      // error?} entries either way, skipped entries explicitly present).
      const topoEntries = res.data["entries"] as { rigRef: string; host: string; status: string; error?: string }[] | undefined;
      if (typeof res.data["topology"] === "string" && Array.isArray(topoEntries)) {
        const topoOk = res.data["ok"] === true;
        console.log(
          topoOk
            ? `Topology up: all ${String(topoEntries.length)} rigs launched.`
            : "Topology up FAILED — honest partial state (started rigs stay up; no rollback):",
        );
        for (const e of topoEntries) {
          const tag = e.status === "ok" ? " ok " : e.status === "failed" ? "FAIL" : "skip";
          console.log(`  [${tag}] ${e.rigRef} @ ${e.host}${e.error ? ` — ${e.error}` : ""}`);
        }
        if (!topoOk) process.exitCode = 1;
        return;
      }

      if (isDaemonResponseError(res)) {
        const code = res.data["code"] as string | undefined;
        const error = res.data["error"] as Partial<ThreePartRejection> | null | undefined;
        if (error && typeof error === "object" && typeof error.fact === "string"
          && typeof error.consequence === "string" && typeof error.action === "string") {
          for (const line of formatThreePart(error as ThreePartRejection)) console.error(line);
          const nodes = res.data["attentionNodes"] as { logicalId: string; sessionName?: string; reason: string }[] | undefined;
          for (const node of nodes ?? []) {
            console.error(`  ${node.logicalId}${node.sessionName ? ` (${node.sessionName})` : ""}: ${node.reason}`);
          }
        } else if (code === "cycle_error") {
          console.error("Cycle detected in rig topology. Check edge definitions for circular dependencies.");
        } else if (code === "validation_failed") {
          const errors = res.data.errors ?? [];
          console.error(`Rig spec validation failed:\n${errors.map((e) => `  ${e}`).join("\n")}\nFix: update your rig spec and retry.`);
        } else if (code === "project_rig" || code === "project_rig_foreign") {
          for (const e of res.data.errors ?? []) console.error(e);
        } else if (code === "preflight_failed") {
          const errors = res.data.errors ?? [];
          console.error(`Preflight check failed:\n${errors.map((e) => `  ${e}`).join("\n")}\nFix: resolve the issues above and retry.`);
        } else if (code === "pre_restore_validation_failed") {
          printRestoreNotAttempted(res.data);
        } else if (code === "invalid_topology_manifest") {
          const errors = res.data.errors ?? [];
          console.error(`Topology manifest invalid:\n${errors.map((e) => `  ${e}`).join("\n")}\nFix: the manifest key set is CLOSED — rigs[]{source, host?} plus optional concurrency.`);
        } else if (code === "ambiguous_name") {
          console.error(typeof res.data["error"] === "string" ? res.data["error"] : "More than one rig has this name.");
        } else if (code === "rig_name_running" || code === "generation_unconfirmed" || code === "compose_project_conflict") {
          // S5b final-fix F1 (OPR.0.5.4.11): the guard's teaching refusal is
          // self-describing (running rig identity, what was checked,
          // nothing-created, alternatives) — render it verbatim, never the
          // generic unknown-error/validate-your-spec fallback. #141's
          // generation_unconfirmed refusal is self-describing the same way.
          const teaching = bundleInstallError(res.data, false);
          console.error(teaching);
        } else {
          const errorText = bundleInstallError(res.data, false);
          console.error(`Up failed: ${errorText} (HTTP ${String(res.status)}). Check daemon logs or validate your spec with: rig spec validate <path>`);
          if (/agent_ref resolution failed|No agent\.yaml found/i.test(errorText)) {
            console.error("Hint: local: agent_ref paths resolve relative to the rig spec directory, not your shell cwd.");
            console.error("      Keep the agents/ tree beside the rig YAML, or switch those refs to path:/absolute/path.");
          }
        }
        printRefusalHint(res.data);
        // File disposition and generation recovery matter on every failure,
        // including validation and preflight refusals after materialization.
        for (const warning of res.data.warnings ?? []) console.error(`  warning: ${warning}`);
        const stages = res.data.stages ?? [];
        for (const s of stages) {
          console.log(`  ${s.stage}: ${s.status}`);
        }
        for (const line of paneTailLines(res.data)) console.error(line);
        process.exitCode = res.status === 409 ? 1 : 2;
        return;
      }

      // Success output
      const resStatus = res.data["status"] as string;

      // OPR.0.3.4.4 — read-only restore plan preview (`--plan` on the
      // existing-rig path). Renders intended per-seat actions; nothing ran.
      if (resStatus === "plan" && res.data["mode"] === "restore") {
        const planRigName = res.data["rigName"] as string | undefined;
        const planSnapshot = res.data["snapshot"] as { id: string; kind: string; createdAt: string } | null;
        console.log(`Plan: restore rig "${planRigName ?? source}" (read-only preview)`);
        if (planSnapshot) {
          console.log(`Snapshot: ${planSnapshot.id} (kind=${planSnapshot.kind}, captured ${planSnapshot.createdAt})`);
        } else if (res.data["wouldCaptureCurrentState"] === true) {
          console.log(`Snapshot: none usable — apply would first capture current DB state as an auto-rehydrate snapshot.`);
        }
        const planNodes = (res.data["nodes"] as { logicalId: string; intendedAction: string; reattach?: { sessionName: string }; reason?: string; tokenState?: string; provenance?: string | null; lastVerified?: string | null; freshRequired?: boolean; runtimePrompt?: string; wouldRefuse?: string; warning?: string }[] | undefined) ?? [];
        for (const n of planNodes) {
          // OF-163: a seat apply would reattach (its adopted session left running by rig down) is named as such.
          console.log(`  ${n.logicalId}: ${n.reattach ? "reattach" : n.intendedAction}${n.reason ? ` — ${n.reason}` : ""}`);
          // OPR.0.4.3.20 FR-6 — per-seat token truth: present/missing/stale/unverified
          // + provenance + freshness + expected runtime prompt + explicit --fresh.
          if (n.tokenState && !n.reattach) { // OF-163 review F2: a reattach starts nothing, so no token state applies
            const reverify = (n.tokenState === "stale" || n.tokenState === "unverified") ? " — re-verify" : "";
            const prov = n.provenance ? ` (${n.provenance})` : "";
            const verified = n.lastVerified ? `, verified ${n.lastVerified}` : "";
            const fresh = n.freshRequired ? "; --fresh required" : "";
            const prompt = n.runtimePrompt ? `; ${n.runtimePrompt}` : "";
            console.log(`      token: ${n.tokenState}${reverify}${prov}${verified}${fresh}${prompt}`);
          }
          // OF-32 follow-up: a seat listed with --fresh that apply would refuse before launching it, in restore's own words.
          if (n.wouldRefuse) console.log(`      would be refused: Fresh start refused: ${n.wouldRefuse} No session would be started.`);
          // workspaces-o9o.111: a warning apply would report for this seat (e.g. its leases could not be read), in restore's words.
          if (n.warning) console.log(`      warning: ${n.warning}`);
        }
        const refusal = res.data["restoreRefusal"] as { reason: string; seats: string[] } | undefined;
        if (refusal) console.log(`Restore would be refused for the whole rig: ${refusal.reason}`);
        const predictionError = res.data["refusalPredictionError"] as string | undefined;
        if (predictionError) console.log(`Could not predict which listed seats apply would refuse: ${predictionError}`);
        console.log("No changes made.");
        return;
      }

      if (resStatus === "restored") {
        // Existing-rig power-on handoff
        const rigId = res.data["rigId"] as string;
        const rigName = res.data["rigName"] as string | undefined;
        const rigResult = res.data["rigResult"] as string | undefined;
        const snapshotKind = res.data["snapshotKind"] as string | undefined;
        // L3b: when the daemon falls back to a non-auto-pre-down snapshot, surface
        // the kind so operators see the manual fallback explicitly. The note is
        // printed BEFORE the "Rig restored" line so it's visible in the typical
        // top-of-output scan.
        if (snapshotKind && snapshotKind !== "auto-pre-down") {
          console.log(`Restoring from manual snapshot (kind=${snapshotKind}); no auto-pre-down snapshot available.`);
        }
        console.log(`Rig "${rigName ?? rigId}" restored (ID: ${rigId})`);
        if (rigResult) console.log(`Result: ${rigResult}`);
        const nodes = (res.data["nodes"] as { logicalId: string; status: string; error?: string; requestedFresh?: boolean; guidanceGaps?: string[]; startupSource?: RestoreStartupSourceReport; reattached?: { sessionName: string }; paneTail?: string }[] | undefined) ?? [];
        for (const n of nodes) {
          // OPR.0.3.4.2 — the five-term vocabulary renders distinctly; the
          // awaiting-decision reason is part of the line (not a dead end).
          if (n.status === "awaiting-decision" && n.error) {
            console.log(`  ${n.logicalId}: awaiting-decision — ${n.error}`);
          } else if (n.status === "failed" && n.error) {
            // OF-32: a seat refused before its launch (for example its spec can no longer start it) says why and
            // what to do; the reason was dropped from the human output before.
            console.log(`  ${n.logicalId}: failed — ${n.error}`);
          } else if (n.reattached) {
            // OF-163: nothing was started; the adopted session rig down left running is the seat's again.
            console.log(`  ${n.logicalId}: reattached — adopted session ${n.reattached.sessionName}, which rig down left running`);
          } else {
            console.log(`  ${n.logicalId}: ${n.status}`);
          }
          // OF-32 stage 3: a seat this restore started fresh says where its startup files came from.
          if (n.startupSource) console.log(`    ${describeRestoreStartupSource(n.startupSource)}`);
          // workspaces-o9o.3: a seat that never became ready shows its pane's last lines (the daemon never stores them).
          if (n.paneTail) console.log(`    pane: ${n.paneTail}`);
        }
        const warnings = res.data.warnings ?? [];
        for (const w of warnings) {
          console.error(`  warning: ${w}`);
        }
        if (rigResult === "partially_restored") {
          // Name what made the rig partial; awaiting-decision and failed seats say so on their own lines.
          for (const n of nodes) {
            // CLI-owned (workspaces-3omv): not the running rule. These two statuses already printed their own line above; attention_required
            // is non-running too but has no line of its own, so it must reach its explanation below.
            if (n.status === "failed" || n.status === "awaiting-decision") continue;
            if (n.guidanceGaps?.length) console.log(`  not fully restored: ${n.logicalId} is running without guidance blocks: ${n.guidanceGaps.join(", ")}`);
            else if (n.status === "attention_required") console.log(`  not fully restored: ${n.logicalId} is parked on a runtime prompt (attention_required)`);
            else if ((n.status === "fresh" || n.status === "fresh-primed") && !n.requestedFresh) console.log(`  not fully restored: ${n.logicalId} started ${n.status}, not resumed, and was not named in --fresh`);
          }
        }
        // Attach command from server response (uses real canonical session name)
        const attachCommand = res.data["attachCommand"] as string | undefined;
        if (attachCommand) {
          console.log(`Attach: ${attachCommand}`);
        }

        // OPR.0.3.4.2 — the actionable ASK/offer for awaiting-decision seats.
        // TTY: interactive [y/N] per seat; accepted seats re-run as a
        // deliberate fresh-prime (operation B). Headless: the machine status
        // stays awaiting-decision with the explicit --fresh hint. NEVER an
        // auto-substitution.
        const awaiting = nodes.filter((n) => n.status === "awaiting-decision");
        if (awaiting.length > 0) {
          const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || Boolean(deps.promptYesNo);
          if (interactive) {
            const ask = deps.promptYesNo ?? defaultPromptYesNo;
            const accepted: string[] = [];
            for (const n of awaiting) {
              const reason = n.error ?? "original session unresumable";
              const yes = await ask(`Couldn't resume original session for ${n.logicalId} (reason: ${reason}). Start a fresh primed session instead? [y/N] `);
              if (yes) accepted.push(n.logicalId);
            }
            const rigNameForRef = typeof res.data["rigHandle"] === "string" ? res.data["rigHandle"] : typeof res.data["rigName"] === "string" ? res.data["rigName"] : source;
            if (accepted.length > 0) {
              // OF-135 (review-x2 F1): the seat is launched by the rig the daemon names for advice (its id when the name
              // is shared), never by a name that could reach another rig's seat.
              const outcomes = await launchAcceptedFreshSeats(client, accepted, rigNameForRef, "operator accepted fresh start at rig up", LONG_RUNNING_UP_TIMEOUT_MS, adviceStartupFrom);
              for (const o of outcomes) {
                if (o.ok) console.log(`  ${o.logicalId}: fresh-primed`);
                else console.error(`  ${o.logicalId}: fresh start failed${o.httpStatus ? ` (HTTP ${String(o.httpStatus)})` : ""}: ${o.message ?? "unknown error"}`);
                printFreshSeatNotes(o, "  ");
              }
            } else {
              console.log(`  No fresh sessions started. To start a seat fresh when you decide:`);
              for (const n of awaiting) {
                console.log(`    ${freshSeatLaunchCommand(n.logicalId, rigNameForRef, adviceStartupFrom)}`);
              }
            }
          } else {
            const rigNameForRef = typeof res.data["rigHandle"] === "string" ? res.data["rigHandle"] : typeof res.data["rigName"] === "string" ? res.data["rigName"] : source;
            for (const n of awaiting) {
              console.error(`  ${n.logicalId}: awaiting-decision — no session started. To deliberately start only this seat fresh, run: ${freshSeatLaunchCommand(n.logicalId, rigNameForRef, adviceStartupFrom)}`);
            }
          }
        }

        if (rigResult === "partially_restored" || rigResult === "failed" || rigResult === "not_attempted" || nodes.some((n) => !launchStatusIsRunning(n.status))) {
          process.exitCode = 1;
        }
      } else {
        // Fresh boot handoff
        const stages = res.data.stages ?? [];
        for (const s of stages) {
          console.log(`  ${s.stage}: ${s.status}`);
        }
        for (const line of paneTailLines(res.data)) console.log(line);

        const rigId = res.data["rigId"] as string | undefined;
        if (rigId) {
          console.log(`\nRig: ${rigId}`);
          // Dashboard — use rig ui open (knows the real UI URL)
          console.log(`Dashboard: rig ui open`);
        }
        console.log(`Status: ${resStatus}`);
        for (const line of startupAttentionSummary(res.data)) console.log(line);

        // Surface warnings (e.g. transcript attach failures)
        const warnings = res.data.warnings ?? [];
        for (const w of warnings) {
          console.error(`  warning: ${w}`);
        }

        // Attach command from server response
        const attachCommand = res.data["attachCommand"] as string | undefined;
        if (attachCommand) {
          console.log(`Attach: ${attachCommand}`);
        }

        if (resStatus === "partial") process.exitCode = 1;
      }
    });

  return cmd;
}

/** Render a failed remote `rig up` response without stringifying an unknown
 *  body as `[object Object]`. JSON mode keeps the complete RemoteOpResult;
 *  human mode shows known daemon guidance and safely falls back for older or
 *  partial error bodies. */
export function formatRemoteUpFailure(
  hostId: string,
  result: { error?: string; data?: unknown },
): string[] {
  const lines = [`Error on host ${hostId}${result.error ? `: ${result.error}` : ""}`];
  const payload = result.data !== null && typeof result.data === "object" && !Array.isArray(result.data)
    ? result.data as Record<string, unknown>
    : undefined;
  const error = payload?.["error"];
  let detailAdded = false;

  if (typeof error === "string" && error.trim()) {
    lines.push(error.trim());
    detailAdded = true;
  } else if (error !== null && typeof error === "object" && !Array.isArray(error)) {
    const body = error as Record<string, unknown>;
    const fact = typeof body["fact"] === "string" ? body["fact"] : undefined;
    const consequence = typeof body["consequence"] === "string" ? body["consequence"] : undefined;
    const action = typeof body["action"] === "string" ? body["action"] : undefined;
    const message = typeof body["message"] === "string" ? body["message"].trim() : undefined;
    if (fact && consequence && action) {
      lines.push(...formatThreePart({ fact, consequence, action }));
      detailAdded = true;
    } else {
      if (fact) lines.push(`Error: ${fact}`);
      if (consequence) lines.push(consequence);
      if (action) lines.push(action);
      if (message) lines.push(message);
      detailAdded = Boolean(fact) || Boolean(consequence) || Boolean(action) || Boolean(message);
    }
  }

  if (!detailAdded && typeof payload?.["message"] === "string" && payload["message"].trim()) {
    lines.push(payload["message"].trim());
    detailAdded = true;
  }
  if (!detailAdded && Array.isArray(payload?.["errors"])) {
    const errors = payload["errors"].filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    if (errors.length > 0) {
      lines.push(...errors.map((entry) => `  ${entry.trim()}`));
      detailAdded = true;
    }
  }
  if (typeof payload?.["code"] === "string" && payload["code"].trim()) {
    lines.push(`Code: ${payload["code"].trim()}`);
  }
  for (const node of Array.isArray(payload?.["attentionNodes"]) ? payload["attentionNodes"] : []) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) continue;
    const entry = node as Record<string, unknown>;
    if (typeof entry["logicalId"] !== "string" || typeof entry["reason"] !== "string") continue;
    const session = typeof entry["sessionName"] === "string" ? ` (${entry["sessionName"]})` : "";
    lines.push(`  ${entry["logicalId"]}${session}: ${entry["reason"]}`);
    detailAdded = true;
  }
  if (Array.isArray(payload?.["warnings"])) {
    for (const warning of payload["warnings"]) {
      if (typeof warning === "string" && warning.trim()) lines.push(`  warning: ${warning.trim()}`);
    }
  }
  if (!detailAdded && typeof result.data === "string" && result.data.trim()) {
    lines.push(result.data.trim());
    detailAdded = true;
  }
  if (!detailAdded) lines.push("Remote daemon did not return a recognized error message.");
  return lines;
}

interface RestoreBlocker {
  code: string;
  severity?: string;
  logicalId?: string;
  nodeId?: string;
  target?: string;
  path?: string;
  message: string;
  remediation: string;
}

interface RestoreNotAttemptedData {
  error?: string;
  rigResult?: string;
  blockers?: RestoreBlocker[];
}

function printRestoreNotAttempted(data: RestoreNotAttemptedData): void {
  console.error(`Restore blocked: ${data.error ?? "pre-restore validation failed"}`);
  if (data.rigResult) {
    console.error(`Result: ${data.rigResult}`);
  }
  for (const blocker of data.blockers ?? []) {
    const scope = blocker.logicalId ?? blocker.nodeId ?? blocker.target ?? blocker.code;
    console.error(`  ${scope}: ${blocker.message}`);
    if (blocker.path) console.error(`    path: ${blocker.path}`);
    console.error(`    remediation: ${blocker.remediation}`);
  }
}

/** workspaces-o9o.3: the pane tails a failed launch returns beside its errors (the daemon never stores them): the
 *  import_rig stage detail's `paneTails` when every seat failed, or its `nodes[].paneTail` when the rig came up. */
export function paneTailLines(data: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const stages = Array.isArray(data["stages"]) ? data["stages"] : [];
  for (const stage of stages) {
    const detail = stage !== null && typeof stage === "object" ? (stage as { detail?: unknown }).detail : undefined;
    if (detail === null || typeof detail !== "object") continue;
    const { paneTails, nodes } = detail as { paneTails?: unknown; nodes?: unknown };
    const entries: unknown[] = [
      ...(Array.isArray(paneTails) ? (paneTails as unknown[]) : []),
      ...(Array.isArray(nodes) ? (nodes as unknown[]) : []),
    ];
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object") continue;
      const { logicalId, paneTail } = entry as { logicalId?: unknown; paneTail?: unknown };
      if (typeof logicalId === "string" && typeof paneTail === "string" && paneTail) lines.push(`  ${logicalId} pane: ${paneTail}`);
    }
  }
  return lines;
}
