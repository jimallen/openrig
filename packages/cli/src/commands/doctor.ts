import { PeerUidUnverifiedError } from "../peer-uid-unverified.js";
import { CODEX_CONFIG_POLICY, readCredentialFile, type CredentialFileRead } from "@openrig/daemon/credential-file";
import { guidedRedirectPolicy, redirectPolicyFetch, verifyDaemonOwner } from "@openrig/daemon/credential-transport";
import { Command } from "commander";
import { setOff } from "@openrig/daemon/command-text";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { execSync } from "node:child_process";
import { resolveDaemonPath } from "../daemon-lifecycle.js";
import { DaemonClient, formatDaemonHostForUrl, homeDaemonAddresses, localDaemonUrl } from "../client.js";
import { seatCredentialMaySendTo, type HomeDaemonAddresses } from "@openrig/daemon/seat-credential-destination";
import { ConfigStore } from "../config-store.js";
import type { ConnectionOwnership } from "../connection-ownership.js";
import { resolveHomeDaemon } from "../home-daemon-address.js";
import { buildWritableHomeCheck } from "../system-preflight.js";
import { HC_GENERATION, buildHcHostFailure, classifyHcCore, probeHcInstall, readHcHello, type HcHelloOutcome } from "../tmux-health.js";
import { parse as parseYaml } from "yaml";
import { asPlainRecord, isDaemonRefusal, printJsonRefusal, printRefusalHint, refusalHintLines } from "../daemon-refusal.js";
import { compareSpecToLive, topologyFromRigSpec, topologyFromLiveLogicalIds } from "@openrig/daemon/spec-conformance";
import { notThisInstanceCore, readThisInstanceCore, type ThisInstanceCore } from "@openrig/daemon/hc";
import { findIgnoredVendoredPlugins } from "@openrig/daemon/vendored-plugin-conflicts";
import { getDefaultOpenRigPath, getOpenRigHome } from "../openrig-compat.js";
import { classifyNodeVersion } from "../node-support.js";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { displayHostUrl } from "@openrig/daemon/host-url-display";
import { openInChildProcess } from "../../scripts/check-abi.mjs";
import { checkProviderReadiness } from "../provider-auth.js";
import {
  SEAT_SHELL_NOTE,
  daemonHostRows,
  fetchDaemonHostRows,
  gitTemplateCheck,
  inotifyHeadroomCheck,
  piOperatorLoginCheck,
  remoteHostsCheck,
  runtimesInSpec,
  type DaemonHostRows,
  type LocalHostFacts,
} from "../host-readiness.js";
import { realLocalHostFacts } from "../host-readiness-facts.js";
import { buildSeatPathHeadCheck, type SeatProcess } from "../seat-path-head.js";
import { readSeatProcesses } from "../seat-process-environments.js";
import { configuredSlackSecretsEnvFile, judgeSlackSecretsFile } from "../slack-secrets-check.js";
import { buildSeatGuardCheck, type SeatGuardFiles } from "../seat-guard-health.js";

/** The wrapper's own tests, on the real filesystem: `-x` for the node, `-f` for the script. */
const SEAT_GUARD_FILES: SeatGuardFiles = {
  isExecutable: (file) => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } },
  isFile: (file) => { try { return statSync(file).isFile(); } catch { return false; } },
};

interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail" | "skipped";
  message: string;
  reason?: string | undefined;
  fix?: string | undefined;
}

interface CodexStartupNode {
  sessionName: string;
  runtime: string | null;
  startupStatus: string | null;
  latestError: string | null;
}

/** Only a current startup attention state with the known refresh refusal warrants recovery advice. */
export function codexAuthAttentionCheck(nodes: readonly CodexStartupNode[] | null): DoctorCheck {
  const name = "codex_startup_auth_refusal";
  if (nodes === null) return { name, status: "skipped", message: "Live seat startup results could not be read; Codex refresh refusals were not checked." };
  const affected = nodes.filter((n) => n.runtime === "codex" && n.startupStatus === "attention_required"
    && n.latestError?.includes("Codex could not refresh the stored access token"));
  if (affected.length === 0) return { name, status: "pass", message: `No recorded Codex refresh refusal among ${String(nodes.length)} local seats.` };
  return {
    name, status: "fail",
    message: `Codex refresh refusal at last startup: ${affected.map((n) => JSON.stringify(n.sessionName)).join(", ")}.`,
    reason: "The affected seats need a fresh login for the Codex home that supplies them. A local login-status check cannot prove the server accepts a saved or copied refresh token.",
    fix: "Ask the operator to run `codex login` in the supplying Codex home on this host, then relaunch the affected seats. Do not copy auth.json or switch to an old saved profile as recovery.",
  };
}

/** A GET against the home daemon, as the doctor rows that read seats use it. */
type DoctorNodeRoute = (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

/** Every node row of every rig the home daemon serves, or null when any answer is not the expected shape. */
async function readNodeRows(base: string, fetchNodeRoute: DoctorNodeRoute): Promise<unknown[] | null> {
  const rigsResponse = await fetchNodeRoute(`${base}/api/rigs`);
  const rigs: unknown = await rigsResponse.json();
  if (!rigsResponse.ok || !Array.isArray(rigs)) return null;
  const rows: unknown[] = [];
  for (const rig of rigs) {
    const id = asPlainRecord(rig)?.["id"];
    if (typeof id !== "string") return null;
    const response = await fetchNodeRoute(`${base}/api/rigs/${encodeURIComponent(id)}/nodes`);
    const body: unknown = await response.json();
    if (!response.ok || !Array.isArray(body)) return null;
    const items: unknown[] = body;
    rows.push(...items);
  }
  return rows;
}

/** Read only public node startup projections, after the same daemon-owner gate used by other doctor rows. */
export async function fetchCodexStartupNodes(
  base: string,
  ownerAccepted: () => Promise<boolean>,
  fetchNodeRoute: DoctorNodeRoute,
): Promise<CodexStartupNode[] | null> {
  try {
    if (!await ownerAccepted()) return null;
    const body = await readNodeRows(base, fetchNodeRoute);
    if (body === null) return null;
    const nodes: CodexStartupNode[] = [];
    for (const item of body) {
      const row = asPlainRecord(item);
      if (!row || typeof row["runtime"] !== "string" && row["runtime"] !== null
        || typeof row["startupStatus"] !== "string" && row["startupStatus"] !== null
        || typeof row["latestError"] !== "string" && row["latestError"] !== null
        || typeof row["canonicalSessionName"] !== "string" && row["canonicalSessionName"] !== null) return null;
      nodes.push({
        sessionName: row["canonicalSessionName"] ?? (typeof row["logicalId"] === "string" ? row["logicalId"] : "unknown"),
        runtime: row["runtime"], startupStatus: row["startupStatus"], latestError: row["latestError"],
      });
    }
    return nodes;
  } catch { return null; }
}

/** workspaces-l6nmh: a seat's skills against its spec as `rig seat status` reports them; null: none known. */
export interface SeatSkillsDriftRow {
  sessionName: string;
  state: "drift" | "unchecked" | null;
}

/**
 * workspaces-l6nmh: every launched seat's `skills_drift`, read from its `rig seat status` after the daemon-owner gate. A seat
 * whose fresh launch replayed its saved startup files never reconciles its skills, and when its spec could not be read the
 * launch warning was the only trace. Null when any answer is unreadable: unknown, never in line.
 */
export async function fetchSeatSkillsDrift(
  base: string,
  ownerAccepted: () => Promise<boolean>,
  fetchNodeRoute: DoctorNodeRoute,
): Promise<SeatSkillsDriftRow[] | null> {
  try {
    if (!await ownerAccepted()) return null;
    const nodes = await readNodeRows(base, fetchNodeRoute);
    if (nodes === null) return null;
    const rows: SeatSkillsDriftRow[] = [];
    for (const node of nodes) {
      const sessionName = asPlainRecord(node)?.["canonicalSessionName"];
      if (typeof sessionName !== "string") continue; // never launched: no status to read
      const response = await fetchNodeRoute(`${base}/api/seat/status/${encodeURIComponent(sessionName)}`);
      const status = asPlainRecord(await response.json());
      if (!response.ok || !status) return null;
      const drift = status["skills_drift"]; // undefined (an older daemon) is not a record: unknown, below
      if (drift === null) { rows.push({ sessionName, state: null }); continue; }
      const record = asPlainRecord(drift);
      if (!record) return null;
      rows.push({ sessionName, state: record["state"] === "unchecked" ? "unchecked" : "drift" });
    }
    return rows;
  } catch { return null; }
}

/** workspaces-l6nmh: the seats whose last launch left their skills out of line with their spec, or not compared with it. */
export function seatSkillsDriftCheck(rows: readonly SeatSkillsDriftRow[] | null): DoctorCheck {
  const name = "seat_skills_drift";
  if (rows === null) return { name, status: "skipped", message: "Live seat statuses could not be read; seat skills were not checked against their specs." };
  const flagged = rows.filter((row) => row.state !== null);
  if (flagged.length === 0) return { name, status: "pass", message: `No skills drift or unchecked skills recorded among ${String(rows.length)} local seats.` };
  return {
    name, status: "warn",
    message: `Skills out of line with the spec, or not checked, after the last launch: ${flagged.map((row) => `${row.sessionName} (${row.state === "unchecked" ? "not checked" : "drift"})`).join(", ")}.`,
    reason: "A launch that replays saved startup files never reconciles skills. Not checked means the spec could not be read to compare against (for example a recorded spec source the trust check refuses), so the seat's skills are unknown.",
    fix: "Run `rig seat status <seat>` for each seat: it names the cause and the launch that brings its skills in line with the spec.",
  };
}

export interface DoctorDeps {
  exists: (p: string) => boolean;
  baseDir: string;
  readFile: (path: string) => string | null;
  /** workspaces-o9o.160: Codex's config.toml under the credential rule (see provider-auth.ts). */
  readCodexConfig?: (path: string) => CredentialFileRead;
  exec: (cmd: string) => string;
  checkPort: (port: number, host: string) => Promise<boolean>;
  configStore: Pick<ConfigStore, "resolve">;
  platform?: NodeJS.Platform;
  /** Same CODEX_HOME and credential environment used by setup. */
  env?: NodeJS.ProcessEnv;
  mkdirp?: (path: string) => void;
  checkWritable?: (path: string) => void;
  fetch?: (url: string) => Promise<{ ok: boolean; status?: number; json?: () => Promise<unknown> }>;
  /** workspaces-o9o.181: the endpoint this home's daemon.json records, for the one resolver. Absent: none recorded. */
  recordedDaemonUrl?: () => string | undefined;
  /**
   * Build B — path to a rig spec to check against the RUNNING rig of the same name (`--spec`).
   *
   * Supplied explicitly because it cannot be discovered. Nothing persists a running rig's spec
   * path: the `rigs` table has no spec/rigRoot column, `rig_services.rig_root` is empty, and
   * `projection_manifest.source_spec` is empty. The daemon does not remember which file described
   * the rig it is running. Absent, the check SKIPS with that reason rather than passing.
   */
  specPath?: string | undefined;
  /** Live seat ids (`<pod>.<member>`) for the spec's rig; null when the topology cannot be read. */
  fetchLiveLogicalIds?: ((rigName: string) => Promise<string[] | { whatToDo: string; refusal?: Record<string, unknown> } | null>) | undefined;
  /** workspaces-0xcq: this run's owner verdict for the home daemon (doctorOwnerVerdict): the refusal, or null. Every row read from
   *  that daemon fails when it holds a refusal. Absent: no row consults it. */
  daemonOwner?: () => Promise<PeerUidUnverifiedError | null>;
  topologyBase?: string;
  /** One `hello` to the hc core's socket (default: the real socket). Never starts a core. */
  readHcHello?: (() => Promise<HcHelloOutcome>) | undefined;
  /** The core this instance's state dir names (default: core.json under this env's state dir). workspaces-o9o.165. */
  thisInstanceCore?: () => ThisInstanceCore;
  /** workspaces-o9o.180: open an in-memory SQLite database with this CLI's binding, in a child (default: the real binding). */
  probeNativeSqlite?: () => { ok: true } | { ok: false; detail: string };
  /** The daemon's vendored plugins folder (default: OPENRIG_HOME/plugins). */
  pluginsDir?: string;
  /** workspaces-o9o.11: this machine's reads for the host rows (default: the real ones). */
  localHostFacts?: LocalHostFacts | undefined;
  /** workspaces-o9o.11: ask the daemon for its host rows; null when it cannot be reached. */
  fetchHostRows?: ((input: { seatShell: boolean; runtimes: string[] | null }) => Promise<{ status: number; rows: DoctorCheck[] | null; whatToDo?: string; refusal?: Record<string, unknown> } | null>) | undefined;
  /** Current local node startup results from the owner-verified daemon, or null when unavailable. */
  fetchCodexStartupNodes?: (() => Promise<CodexStartupNode[] | null>) | undefined;
  /** workspaces-l6nmh: every launched seat's skills against its spec, from the owner-verified daemon; null when unavailable. */
  fetchSeatSkillsDrift?: (() => Promise<SeatSkillsDriftRow[] | null>) | undefined;
  /** Internal callback capturing guided daemon refusals across doctor checks (workspaces-ob79.2). */
  onGuidedRefusal?: (refusal: Record<string, unknown>) => void;
  /** workspaces-o9o.106: the seat processes on this host with their PATH (rig doctor and rig setup pass the /proc reader; null elsewhere).
   *  Required (workspaces-o9o.185): the real reader reads every live process's environment, so no default can reach it unasked. */
  readSeatProcesses: () => SeatProcess[] | null;
  /** The OpenRig instance whose seats that row judges (default: this CLI's OPENRIG_HOME). */
  openrigHome?: string;
  /** workspaces-o9o.151: the Slack connector's configured secrets file. Set, it adds the slack_secrets row (rig doctor sets it;
   *  rig setup, which shares these checks, does not). */
  slackSecretsEnvFile?: () => Promise<string | null>;
  /** workspaces-o9o.173: the file checks behind the seat guard row (default: the real filesystem). */
  seatGuardFiles?: SeatGuardFiles;
}

/**
 * workspaces-o9o.11: the host section, checked before a host's first launch. It is separate from runDoctorChecks
 * because `rig setup` runs those too, and setup must not start a probe shell. Reads and reports; fixes nothing.
 */
export async function runHostReadinessChecks(deps: DoctorDeps, options: { seatShell: boolean }): Promise<DoctorCheck[]> {
  const facts = deps.localHostFacts ?? realLocalHostFacts();
  let runtimes: string[] | null = null;
  if (deps.specPath) {
    const raw = deps.readFile(deps.specPath);
    if (raw !== null) {
      try { runtimes = runtimesInSpec(parseYaml(raw)); } catch { runtimes = null; }
    }
  }
  const config = deps.configStore.resolve() as { pi?: { operatorLoginDir?: string } };
  const local: DoctorCheck[] = [
    piOperatorLoginCheck(config.pi?.operatorLoginDir, runtimes === null ? null : runtimes.includes("pi"), facts),
    inotifyHeadroomCheck(facts),
    gitTemplateCheck(facts),
    remoteHostsCheck(facts),
  ];
  try {
    const response = deps.fetchHostRows ? await deps.fetchHostRows({ seatShell: options.seatShell, runtimes }) : null;
    if (response?.refusal) deps.onGuidedRefusal?.(response.refusal);
    return [...daemonHostRows(response, options.seatShell), ...local];
  } catch (error) {
    if (!(error instanceof PeerUidUnverifiedError)) throw error;
    return [{ name: "host_daemon_checks", status: "fail", message: `${error.code}: ${error.message}` }, ...local];
  }
}


function defaultCheckPort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.on("connect", () => { socket.destroy(); resolve(false); });
    socket.on("error", () => { socket.destroy(); resolve(true); });
    socket.on("timeout", () => { socket.destroy(); resolve(true); });
    socket.connect(port, host);
  });
}

export function runDoctorChecks(deps: DoctorDeps, providerChecks: DoctorCheck[] = checkProviderReadiness(deps)): { checks: DoctorCheck[]; portCheck: Promise<DoctorCheck>; asyncChecks: Promise<DoctorCheck>[] } {
  const checks: DoctorCheck[] = [...providerChecks];

  // 1. Daemon dist
  const daemonPath = resolveDaemonPath(deps.baseDir, deps.exists);
  const daemonEntry = path.join(daemonPath, "dist/index.js");
  if (deps.exists(daemonEntry)) {
    checks.push({ name: "daemon_dist", status: "pass", message: `Daemon dist found at ${daemonPath}` });
  } else {
    checks.push({
      name: "daemon_dist",
      status: "fail",
      message: "Daemon dist not found.",
      reason: "The daemon compiled output is required to start the OpenRig daemon process.",
      fix: "Run 'npm run build:package' from the repo root, or reinstall with '(umask 022 && npm install -g @openrig/cli)' or the OpenRig repository's scripts/install.sh.",
    });
  }

  // 2. UI dist
  const uiDistPath = path.resolve(daemonPath, "..", "ui", "dist", "index.html");
  if (deps.exists(uiDistPath)) {
    checks.push({ name: "ui_dist", status: "pass", message: "UI dist found." });
  } else {
    checks.push({
      name: "ui_dist",
      status: "fail",
      message: "UI dist not found.",
      reason: "The pre-built UI assets are required for the dashboard to render.",
      fix: "Run 'npm run build:package' from the repo root, or reinstall with '(umask 022 && npm install -g @openrig/cli)' or the OpenRig repository's scripts/install.sh.",
    });
  }

  // 3. Node version
  const nodeSupport = classifyNodeVersion(process.version);
  if (nodeSupport.kind === "supported") {
    checks.push({ name: "node_version", status: "pass", message: `Node ${process.version}` });
  } else {
    if (nodeSupport.message === undefined) {
      throw new Error(`Expected nodeSupport.message for node version kind '${nodeSupport.kind}'.`);
    }
    if (nodeSupport.kind === "untested") {
      checks.push({ name: "node_version", status: "warn", message: nodeSupport.message });
    } else {
      checks.push({
        name: "node_version",
        status: "fail",
        message: nodeSupport.message,
        reason: nodeSupport.reason,
        fix: nodeSupport.fix,
      });
    }
  }
  // 3b. workspaces-o9o.180: the binding opens a database here (what the postinstall checked when npm ran it; npm 11 skips it on a
  // global install). Only on a Node the range admits: on any other the row above already fails. In a child, so a crash is reported.
  if (nodeSupport.kind === "supported" || nodeSupport.kind === "untested") {
    const opened = (deps.probeNativeSqlite ?? probeNativeSqliteForReal)();
    checks.push(opened.ok
      ? { name: "node_sqlite", status: "pass", message: "The SQLite binding opens a database on this Node." }
      : {
        name: "node_sqlite", status: "fail",
        message: "The SQLite binding (better-sqlite3) cannot open a database on this Node.",
        reason: opened.detail,
        fix: "Run 'npm rebuild better-sqlite3' in the CLI's install, or reinstall @openrig/cli with a supported Node.",
      });
  }

  // 4. hc: the seat host. Installed and an accepted version here; the running core's generation is an async check
  // below. Neither starts a core.
  const hcProbe = probeHcInstall((cmd) => deps.exec(cmd));
  if (hcProbe.code === "not_installed") {
    checks.push({
      name: "hc",
      status: "fail",
      message: "hc not found.",
      reason: "OpenRig runs agent seats in hc terminals.",
      fix: "Install hc (herdr-core), see https://herdr.dev/core/ for the tested version, then rerun 'rig doctor'.",
    });
  } else if (hcProbe.available && hcProbe.version) {
    checks.push(hcProbe.warning
      ? { name: "hc", status: "warn", message: `hc ${hcProbe.version} (untested)`, reason: hcProbe.warning }
      : { name: "hc", status: "pass", message: `hc ${hcProbe.version}` });
  } else {
    const failure = buildHcHostFailure(hcProbe.code, hcProbe.detail ?? "unknown hc failure");
    checks.push({
      name: "hc",
      status: "fail",
      message: failure.message,
      reason: failure.reason,
      fix: failure.fix,
    });
  }

  // 6. Writable state paths (shared with preflight)
  const config = deps.configStore.resolve();
  const writableCheck = buildWritableHomeCheck(config, path.dirname(config.db.path), {
    mkdirp: deps.mkdirp,
    checkWritable: deps.checkWritable,
  });
  checks.push({
    name: writableCheck.name,
    status: writableCheck.ok ? "pass" : "fail",
    message: writableCheck.ok ? "Writable state paths verified." : writableCheck.error ?? "State paths are not writable.",
    reason: writableCheck.reason,
    fix: writableCheck.fix,
  });

  // 6b. Vendored plugin folders the daemon ignores (workspaces-o9o.44). Read from disk, so it answers while the daemon is down.
  checks.push(buildVendoredPluginsCheck(deps.pluginsDir ?? getDefaultOpenRigPath("plugins")));
  // workspaces-o9o.106: a seat launched before the seat PATH head runs without the git worktree shim until relaunched.
  const seatProcesses = deps.readSeatProcesses();
  checks.push(buildSeatPathHeadCheck(seatProcesses, deps.openrigHome ?? getOpenRigHome()));
  // workspaces-o9o.173: a Claude seat whose guard's node or script is gone runs a degraded guard that refuses every kill.
  checks.push(buildSeatGuardCheck(seatProcesses, deps.openrigHome ?? getOpenRigHome(), deps.seatGuardFiles ?? SEAT_GUARD_FILES));

  // 7. Port availability (async) — daemon already running on that port counts as OK.
  // workspaces-o9o.181: the one resolver says which daemon this home means BEFORE anything is probed. A home that names
  // none is reported without probing; an explicit OPENRIG_URL or this home's recorded endpoint is asked directly; only a
  // configured target (OPR.0.4.7 slice-05 item-4b: host AND port, for checkPort, healthz and messages) is bind-checked.
  const fetchFn = deps.fetch ?? redirectPolicyFetch(globalThis.fetch, guidedRedirectPolicy);
  const home = resolveHomeDaemon({ configStore: deps.configStore, recordedUrl: deps.recordedDaemonUrl?.() });
  const portCheck = home.kind === "none"
    ? Promise.resolve<DoctorCheck>({
        name: "port",
        status: "fail",
        message: "This OPENRIG_HOME names no daemon of its own; nothing was probed.",
        reason: home.reason,
        fix: `Give this home its own port with ${setOff("rig config set daemon.port <port>")}, or set OPENRIG_URL to the daemon you mean.`,
      })
    : home.kind !== "configured"
      ? (async (): Promise<DoctorCheck> => {
          try {
            const res = await fetchFn(`${home.url.replace(/\/+$/, "")}/healthz`);
            const guided = await readHealthGuidedRefusal(res);
            if (guided !== null) {
              deps.onGuidedRefusal?.(guided.refusal);
              return {
                name: "port",
                status: "fail",
                message: `The daemon this home means (${displayHostUrl(home.url)}) refused /healthz${typeof res.status === "number" ? ` (HTTP ${String(res.status)})` : ""}.`,
                fix: guided.whatToDo,
              };
            }
            if (res.ok) return { name: "port", status: "pass", message: `The daemon this home means (${displayHostUrl(home.url)}) answers.` };
          } catch { /* no answer */ }
          return {
            name: "port",
            status: "fail",
            message: `The daemon this home means (${displayHostUrl(home.url)}, from ${home.kind === "explicit" ? "OPENRIG_URL" : "daemon.json"}) did not answer.`,
            reason: "Commands that need the daemon will fail until it answers.",
            fix: `Check it with ${setOff("rig daemon status")}; if it is down, start it.`,
          };
        })()
      : configuredPortCheck(deps, home.host, home.port, fetchFn);

  // workspaces-0xcq (review F3): a port that answers as OpenRig but whose daemon the owner check refused does not read as healthy.
  const ownedPortCheck = portCheck.then(async (row): Promise<DoctorCheck> => {
    if (row.status !== "pass" || !deps.daemonOwner) return row;
    const refusal = await deps.daemonOwner();
    return refusal === null ? row
      : { name: "port", status: "fail", message: `${row.message} It could not be verified to run as this user: ${refusal.code}: ${refusal.message}` };
  });
  const asyncChecks: Promise<DoctorCheck>[] = [ownedPortCheck];

  if (hcProbe.available) asyncChecks.push(buildHcCoreCheck(deps));
  asyncChecks.push(buildSpecConformanceCheck(deps));
  if (deps.fetchCodexStartupNodes) asyncChecks.push(deps.fetchCodexStartupNodes().then(codexAuthAttentionCheck));
  if (deps.fetchSeatSkillsDrift) asyncChecks.push(deps.fetchSeatSkillsDrift().then(seatSkillsDriftCheck));
  const slackSecretsEnvFile = deps.slackSecretsEnvFile;
  if (slackSecretsEnvFile) asyncChecks.push(slackSecretsEnvFile().then((f) => judgeSlackSecretsFile(f)));

  return { checks, portCheck: ownedPortCheck, asyncChecks };
}

async function readHealthGuidedRefusal(
  res: { ok: boolean; status?: number; json?: () => Promise<unknown> },
): Promise<{ whatToDo: string; refusal: Record<string, unknown> } | null> {
  if (typeof res.json !== "function") return null;
  const body = await res.json().catch(() => null);
  const status = typeof res.status === "number" ? res.status : (res.ok ? 200 : 500);
  if (!isDaemonRefusal({ status, data: body })) return null;
  const hints = refusalHintLines(body);
  const whatToDo = hints.map((line) => line.replace(/^what to do:\s*/, "")).join(" ");
  const record = asPlainRecord(body);
  if (whatToDo === "" || record === null) return null;
  return { whatToDo, refusal: record };
}

/** workspaces-o9o.181: the port check for a configured target (OPR.0.4.7 slice-05 item-4b: the configured host AND port). */
function configuredPortCheck(deps: DoctorDeps, daemonHost: string, daemonPort: number, fetchFn: NonNullable<DoctorDeps["fetch"]>): Promise<DoctorCheck> {
  const daemonBase = `http://${formatDaemonHostForUrl(daemonHost)}:${String(daemonPort)}`;
  return deps.checkPort(daemonPort, daemonHost).then(async (available): Promise<DoctorCheck> => {
    if (available) {
      return { name: "port", status: "pass", message: `Port ${daemonHost}:${String(daemonPort)} available.` };
    }
    // Port in use — check if it's our daemon via healthz
    try {
      const res = await fetchFn(`${daemonBase}/healthz`);
      const guided = await readHealthGuidedRefusal(res);
      if (guided !== null) {
        deps.onGuidedRefusal?.(guided.refusal);
        return {
          name: "port",
          status: "fail",
          message: `OpenRig daemon on ${daemonHost}:${String(daemonPort)} refused /healthz${typeof res.status === "number" ? ` (HTTP ${String(res.status)})` : ""}.`,
          fix: guided.whatToDo,
        };
      }
      if (res.ok) {
        return { name: "port", status: "pass", message: `Port ${daemonHost}:${String(daemonPort)} in use by OpenRig daemon.` };
      }
    } catch { /* not our daemon */ }
    return {
      name: "port",
      status: "fail",
      message: `Port ${daemonHost}:${String(daemonPort)} is in use by another process.`,
      reason: "The daemon needs this port to serve the API and UI.",
      fix: `Stop the process using port ${String(daemonPort)}, or start the daemon on a different port with: rig daemon start --port <port>`,
    };
  });
}

/** workspaces-o9o.181: the base URL of the daemon this home means, for doctor's live reads; null when it means none. */
function homeDaemonBase(): string | null {
  const home = resolveHomeDaemon({ recordedUrl: localDaemonUrl() });
  if (home.kind === "none") return null;
  return home.kind === "configured" ? `http://${formatDaemonHostForUrl(home.host)}:${String(home.port)}` : home.url.replace(/\/+$/, "");
}

/** The running core's side of seat-host health: its protocol generation and version. It reads the core's socket and
 *  never starts one, so a machine with no core yet passes with a note. */
async function buildHcCoreCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const outcome = await (deps.readHcHello ?? (() => readHcHello()))();
  const core = classifyHcCore(outcome);
  if (core.code === "available") {
    // workspaces-o9o.165: the daemon refuses, and does not start against, a core at its socket that another state dir's core.json names
    // (core_not_this_instance); its log says so, and so does this check, which needs no running daemon. Judged with this shell's env,
    // the same rule the daemon applies to its own.
    const instance = outcome.kind === "hello" ? (deps.thisInstanceCore ?? (() => readThisInstanceCore(process.env)))() : null;
    // An unreadable core.json refuses whatever the core reports; another id refuses. A core that reports no id (an older hc) is
    // refused too once core.json names one (workspaces-87f, CoS ruling refining o9o.165 F4): the daemon refuses it as core_changed.
    const notMine = instance === null || outcome.kind !== "hello" ? null
      : instance.kind === "unreadable" ? notThisInstanceCore(instance, "")
      : outcome.coreId !== undefined ? notThisInstanceCore(instance, outcome.coreId)
      : null;
    const hcVersion = core.version ?? "unknown";
    if (!notMine && instance?.kind === "id" && outcome.kind === "hello" && outcome.coreId === undefined) {
      return {
        name: "hc_core", status: "fail",
        message: `hc core ${hcVersion} does not report its id, but this instance's state dir names core ${instance.id}; the daemon refuses it and does not start.`,
        reason: `This instance's core.json (${instance.file}) names core ${instance.id}. An hc that sends its id keeps sending it, so a core at this socket that sends none is taken for another core (core_changed).`,
        fix: "Have the operator stop the core that is there, or run the daemon with the HOME that core was started with; then rerun 'rig doctor'. A seat does neither: it reports this to the operator.",
      };
    }
    if (notMine) {
      return {
        name: "hc_core", status: "fail",
        message: "The hc core at this instance's socket is not this instance's core; the daemon refuses it and does not start.",
        reason: notMine,
        fix: "Have the operator stop the core that is there, or run the daemon with the HOME that core was started with; then rerun 'rig doctor'. A seat does neither: it reports this to the operator.",
      };
    }
    return core.warning
      ? { name: "hc_core", status: "warn", message: `hc core ${hcVersion} (untested), protocol generation ${String(HC_GENERATION)}.`, reason: core.warning }
      : { name: "hc_core", status: "pass", message: `hc core ${hcVersion}, protocol generation ${String(HC_GENERATION)}.` };
  }
  if (core.code === "no_core") {
    return { name: "hc_core", status: "pass", message: "No hc core running; one starts with the first seat.", reason: core.detail ?? undefined };
  }
  const failure = buildHcHostFailure(core.code, core.detail ?? "unknown hc core failure");
  return { name: "hc_core", status: "fail", message: failure.message, reason: failure.reason, fix: failure.fix };
}

/**
 * workspaces-o9o.44 — a second folder in the plugins folder that registers a hook another folder already provides (an
 * operator's backup copy of openrig-core, say) once crash-looped the daemon. The daemon now ignores it and starts; this
 * check names the same folders, by the same rule, so the person can move them out. Nothing is moved or deleted here.
 */
function buildVendoredPluginsCheck(pluginsDir: string): DoctorCheck {
  const name = "vendored_plugins";
  const ignored = findIgnoredVendoredPlugins(pluginsDir);
  if (ignored.length === 0) return { name, status: "pass", message: `No duplicate plugin folders in ${pluginsDir}.` };
  return {
    name,
    status: "warn",
    message: ignored.map((i) => `${i.path} is ignored (${i.keptPath} is used): ${i.reason}.`).join(" "),
    reason: "Two folders in the plugins folder register the same hook. The daemon keeps one and ignores the other; it never moves or deletes either.",
    fix: `Move ${ignored.map((i) => i.path).join(", ")} out of ${pluginsDir}.`,
  };
}

/**
 * Build B — does the rig spec still describe the rig that is running?
 *
 * Nothing writes a spec back after `rig expand`, and the spec is what a bundle export copies
 * verbatim, so a rig can outgrow its own description silently. This is the check that says so —
 * and, once a spec is reconciled by hand, the check that VERIFIES the write-back landed instead of
 * someone eyeballing YAML.
 *
 * SKIPS rather than passes when it has no input. A check that cannot find its subject and stays
 * quiet is indistinguishable from one that looked and found nothing wrong.
 */
async function buildSpecConformanceCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const name = "spec_live_conformance";
  if (!deps.specPath) {
    return {
      name,
      status: "skipped",
      message: "No --spec given; spec-vs-live topology not checked.",
      reason:
        "A running rig's spec path is not persisted anywhere (the rigs table has no spec/rigRoot column), so this check cannot discover it.",
      fix: "rig doctor --spec <path/to/rig.yaml>",
    };
  }

  const raw = deps.readFile(deps.specPath);
  if (raw === null) {
    return { name, status: "fail", message: `Rig spec could not be read at ${deps.specPath}.` };
  }

  type SpecPods = Parameters<typeof topologyFromRigSpec>[0]["pods"];
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const parseDoctorSpec = (rawSpec: unknown): { rigName: string; pods: SpecPods } | null => {
    if (!isRecord(rawSpec)) return null;
    const nameValue = rawSpec["name"];
    const rawPods = rawSpec["pods"];
    if (typeof nameValue !== "string" || !nameValue || !Array.isArray(rawPods)) return null;
    const pods: SpecPods[number][] = [];
    for (const rawPod of rawPods) {
      if (!isRecord(rawPod)) return null;
      const podId = rawPod["id"];
      if (typeof podId !== "string" || podId.trim() === "") return null;
      const rawMembers = rawPod["members"];
      if (rawMembers !== undefined && !Array.isArray(rawMembers)) return null;
      const members: SpecPods[number]["members"][number][] = [];
      for (const rawMember of rawMembers ?? []) {
        if (!isRecord(rawMember)) return null;
        const memberId = rawMember["id"];
        if (typeof memberId !== "string" || memberId.trim() === "") return null;
        members.push({ id: memberId });
      }
      pods.push({
        id: podId,
        members,
      });
    }
    return { rigName: nameValue, pods };
  };
  let rawSpec: unknown;
  try {
    rawSpec = parseYaml(raw);
  } catch (err) {
    return { name, status: "fail", message: `Rig spec at ${deps.specPath} is not valid YAML: ${(err as Error).message}` };
  }
  const parsedSpec = parseDoctorSpec(rawSpec);
  if (!parsedSpec) {
    return { name, status: "fail", message: `Rig spec at ${deps.specPath} declares no name or no pods.` };
  }
  const { rigName, pods } = parsedSpec;

  // workspaces-0xcq (review F3): the live topology of a daemon the owner check refused is not this rig's state.
  const ownerRefusal = deps.daemonOwner ? await deps.daemonOwner() : null;
  if (ownerRefusal !== null) {
    return { name, status: "fail", message: `${ownerRefusal.code}: ${ownerRefusal.message}`, reason: "The live topology would come from a daemon that could not be verified to run as this user." };
  }
  const liveIds = deps.fetchLiveLogicalIds ? await deps.fetchLiveLogicalIds(rigName) : null;
  if (liveIds === null) {
    return {
      name,
      status: "skipped",
      message: `Live topology for '${rigName}' could not be read; conformance unknown.`,
      reason: "Absence of live data is not evidence of conformance, so this is reported as unknown rather than passing.",
    };
  }

  if (!Array.isArray(liveIds)) {
    if (liveIds.refusal) deps.onGuidedRefusal?.(liveIds.refusal);
    return { name, status: "skipped", message: `Live topology for '${rigName}' could not be read; conformance unknown.`,
      reason: "Absence of live data is not evidence of conformance, so this is reported as unknown rather than passing.", fix: liveIds.whatToDo };
  }

  const result = compareSpecToLive(topologyFromRigSpec({ pods }), topologyFromLiveLogicalIds(liveIds));
  if (result.conforms) {
    return {
      name,
      status: "pass",
      message: `Spec matches the running rig '${rigName}' (${String(result.spec.pods)} pods/${String(result.spec.seats)} seats).`,
    };
  }
  return {
    name,
    status: "warn",
    message: `Rig '${rigName}': ${result.message}`,
    reason: "A bundle export copies the SPEC verbatim, so this rig would export smaller than it runs.",
    fix: "Reconcile the spec with the running topology, then re-run this check to verify the write-back.",
  };
}

/**
 * workspaces-0xcq (review F1): the owner check a seat's credentialed `rig send` meets, run only where that send runs it: a seat
 * credential goes only to an address this home's daemon serves (seatCredentialMaySendTo, the client's own rule), and only such a
 * request is owner-checked. Another host's daemon is never checked by `rig send`, so doctor does not check it either. Resolves the
 * refusal, or null when the daemon passes, is not checked, or cannot be reached (its rows say so themselves).
 */
export function doctorOwnerVerdict(
  base: string | null,
  options: { addresses?: HomeDaemonAddresses; probe?: (base: string) => Promise<void> } = {},
): Promise<PeerUidUnverifiedError | null> {
  if (base === null || !seatCredentialMaySendTo(base, options.addresses ?? homeDaemonAddresses())) return Promise.resolve(null);
  const probe = options.probe ?? ((b: string) => verifyDaemonOwner(b));
  return probe(base).then(() => null, (error: unknown) => (error instanceof PeerUidUnverifiedError ? error : null));
}

/** Fetch the daemon's host rows through the same connection-bound credential guard as the CLI. */
export async function fetchProtectedDoctorHostRows(
  base: string, input: { seatShell: boolean; runtimes: string[] | null }, ownership?: ConnectionOwnership,
  ownerProbe: (base: string, ownership?: ConnectionOwnership) => Promise<void> = async (b) => { const refusal = await doctorOwnerVerdict(b); if (refusal) throw refusal; },
): Promise<DaemonHostRows | null> {
  // workspaces-0xcq: the host request below carries no credential, so the verified transport never inspects its socket. Run the owner
  // check a seat's credentialed `rig send` meets first, on its own connection: a daemon that check refuses fails this row with the same
  // ERR_CREDENTIAL_OWNER_UNVERIFIED and reason (runDoctorHostChecks turns it into host_daemon_checks), and its rows are not shown.
  // A daemon that cannot be reached at all reads as before (null: its rows are skipped, never passed).
  try { await ownerProbe(base, ownership); } catch (error) {
    if (error instanceof PeerUidUnverifiedError) throw error;
    return null;
  }
  // workspaces-8m9u: through DaemonClient's homeFetch (its origin check and verified transport); workspaces-06u5: no token is sent.
  const client = new DaemonClient(base, ownership ? { connectionOwnership: ownership } : undefined);
  return fetchDaemonHostRows(client.homeFetch(), base, {}, input);
}

/** What a test may replace in the production doctor deps: only the parts it cannot reach without a live daemon (workspaces-0xcq R1). */
export interface DoctorProductionSeams {
  /** The home daemon's base URL (default: the one resolver, homeDaemonBase). */
  homeDaemonBase?: () => string | null;
  /** This home's daemon addresses, for the owner check's gate (default: homeDaemonAddresses()). */
  homeAddresses?: HomeDaemonAddresses;
  /** The owner check's own probe (default: verifyDaemonOwner). */
  ownerProbe?: (base: string) => Promise<void>;
}

/** The host-rows transport a doctor run uses; it is handed the owner probe that must run before its request. */
export type DoctorHostRowsTransport = (base: string, input: { seatShell: boolean; runtimes: string[] | null }, ownerProbe: () => Promise<void>) => ReturnType<typeof fetchProtectedDoctorHostRows>;

/**
 * The deps a real `rig doctor` runs with (workspaces-0xcq review R1: a function, so the owner-check wiring is tested as composed).
 * One owner verdict per run (doctorOwnerVerdict, memoised) is shared by every row read from the home daemon: the host rows run it
 * before their request, and the port and spec_live_conformance rows read it through `daemonOwner`.
 */
export function productionDoctorDeps(
  opts: { spec?: string }, fetchLiveLogicalIds: DoctorDeps["fetchLiveLogicalIds"], hostRows: DoctorHostRowsTransport,
  seams: DoctorProductionSeams = {}, nodeFetch?: Parameters<typeof fetchCodexStartupNodes>[2],
): DoctorDeps {
  const baseOf = seams.homeDaemonBase ?? homeDaemonBase;
  let ownerVerdict: Promise<PeerUidUnverifiedError | null> | undefined;
  const daemonOwner = (): Promise<PeerUidUnverifiedError | null> => (ownerVerdict ??= doctorOwnerVerdict(baseOf(), {
    ...(seams.homeAddresses ? { addresses: seams.homeAddresses } : {}),
    ...(seams.ownerProbe ? { probe: seams.ownerProbe } : {}),
  }));
  return {
    exists: existsSync,
    baseDir: import.meta.dirname,
    readFile: (p: string) => { try { return readFileSync(p, "utf-8"); } catch { return null; } },
    readCodexConfig: (p: string) => readCredentialFile(p, CODEX_CONFIG_POLICY), // o9o.160: Codex config under the credential rule
    exec: (c: string) => execSync(c, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }),
    checkPort: defaultCheckPort,
    recordedDaemonUrl: localDaemonUrl,
    configStore: new ConfigStore(),
    mkdirp: (dirPath: string) => mkdirSync(dirPath, { recursive: true }),
    checkWritable: (dirPath: string) => { accessSync(dirPath, constants.W_OK); },
    specPath: opts.spec ? path.resolve(opts.spec) : undefined,
    slackSecretsEnvFile: () => configuredSlackSecretsEnvFile(getOpenRigHome()),
    readSeatProcesses: () => readSeatProcesses(),
    // Returns null on ANY failure to read the live side. The conformance check treats null as
    // "unknown" and skips — an unreachable daemon must never read as a matching topology.
    fetchHostRows: async (input) => {
      const base = baseOf(); // workspaces-o9o.181: the one resolver; no daemon for this home: unknown, never the default
      if (base === null) return null;
      // workspaces-0xcq: the owner check a seat's send meets runs first, gated as that send is (doctorOwnerVerdict); no token since 06u5.
      return hostRows(base, input, async () => { const refusal = await daemonOwner(); if (refusal) throw refusal; });
    },
    fetchLiveLogicalIds,
    fetchCodexStartupNodes: async () => {
      const base = baseOf();
      if (base === null || nodeFetch === undefined) return null;
      return fetchCodexStartupNodes(base, async () => (await daemonOwner()) === null, nodeFetch);
    },
    fetchSeatSkillsDrift: async () => {
      const base = baseOf();
      if (base === null || nodeFetch === undefined) return null;
      return fetchSeatSkillsDrift(base, async () => (await daemonOwner()) === null, nodeFetch);
    },
    daemonOwner,
  };
}

/**
 * `depsOverride` replaces every dep (the unit tests' fixtures). `hostOverrides` (workspaces-0xcq) instead lays a few host-facing deps
 * (process scans, exec, file reads) over the PRODUCTION deps, so a test can run doctor's own composition, including the host-rows
 * call below, without touching this host. It must not carry fetchHostRows or daemonOwner, which are the composition under test.
 */
export function doctorCommand(depsOverride?: DoctorDeps, hostOverrides?: Omit<Partial<DoctorDeps>, "fetchHostRows" | "daemonOwner">): Command {
  const cmd = new Command("doctor")
    .description("Check installation, provider authentication, writable paths, port/daemon, the hc core, and this host before a first launch")
    .addHelpText("after", "\nWith --spec, compares declared and live topology. This is not an end-to-end readiness check.\nReports Claude and Codex authentication using setup's checks, including configured Codex credential variables. No agent task or provider request is tested.\nInspect your team with rig ps --nodes --rig <rig> and rig capture <seat> --lines 30.\nThe host rows check this machine before a first launch: a seat's login shell and the runtimes it finds (seat_shell, seat_runtime_*), the spec folders, the Pi operator login, inotify headroom, the git template and the registered remote hosts. seat_shell starts one login shell the way a seat launch does, so your login profile runs once; --no-seat-shell skips it. Nothing is changed: each problem row names its fix.");

  cmd
    .option("--json", "JSON output for agents")
    .option("--spec <path>", "Rig spec to check against the running rig of the same name (spec-vs-live topology)")
    .option("--no-seat-shell", "Skip the host check that starts one login shell the way a seat launch does")
    .action(async (opts: { json?: boolean; spec?: string; seatShell?: boolean }) => {
      const doctorBase = depsOverride?.topologyBase ?? homeDaemonBase();
      let nodeFetch: ReturnType<DaemonClient["homeFetch"]> | undefined;
      let fetchLiveLogicalIds: NonNullable<DoctorDeps["fetchLiveLogicalIds"]> = () => Promise.resolve(null);
      try {
        const protectedFetch = new DaemonClient(doctorBase ?? undefined).homeFetch();
        nodeFetch = protectedFetch;
        fetchLiveLogicalIds = async (rigName: string): Promise<string[] | { whatToDo: string; refusal?: Record<string, unknown> } | null> => {
          const base = doctorBase;
          if (base === null) return null;
          const guidedFrom = (status: number, body: unknown): { whatToDo: string; refusal: Record<string, unknown> } | null => {
            if (!isDaemonRefusal({ status, data: body })) return null;
            const hints = refusalHintLines(body);
            const whatToDo = hints.map((line) => line.replace(/^what to do:\s*/, "")).join(" ");
            const record = asPlainRecord(body) ?? { error: `HTTP ${String(status)}` };
            return whatToDo !== "" ? { whatToDo, refusal: record } : null;
          };
          try {
            const rigsRes = await protectedFetch(`${base}/api/rigs`);
            const rigsBody: unknown = await rigsRes.json().catch(() => null);
            const rigsGuided = guidedFrom(rigsRes.status, rigsBody);
            if (rigsGuided !== null) return rigsGuided;
            if (!rigsRes.ok || !Array.isArray(rigsBody)) return null;
            const rig: unknown = rigsBody.find((entry: unknown) => {
              const rec = asPlainRecord(entry);
              return rec?.["name"] === rigName && typeof rec["id"] === "string" && rec["id"].length > 0;
            });
            const rigId = asPlainRecord(rig)?.["id"];
            if (typeof rigId !== "string" || !rigId) return null;
            const nodesRes = await protectedFetch(`${base}/api/rigs/${rigId}/nodes`);
            const nodesBody: unknown = await nodesRes.json().catch(() => null);
            const nodesGuided = guidedFrom(nodesRes.status, nodesBody);
            if (nodesGuided !== null) return nodesGuided;
            if (!nodesRes.ok || !Array.isArray(nodesBody)) return null;
            return nodesBody.map((entry: unknown) => {
              const logicalId = asPlainRecord(entry)?.["logicalId"];
              return typeof logicalId === "string" ? logicalId : "";
            });
          } catch { return null; }
        };
      } catch { /* unknown transport: topology and auth checks report skipped */ }
      const topology = { fetchLiveLogicalIds };
      // The daemon call stays here, in the command (refusal-hint-verbs census); its owner probe is composed by productionDoctorDeps.
      const deps: DoctorDeps = depsOverride ?? {
        ...productionDoctorDeps(opts, topology.fetchLiveLogicalIds,
          (base, input, ownerProbe) => fetchProtectedDoctorHostRows(base, input, undefined, ownerProbe),
          {}, nodeFetch),
        ...hostOverrides,
      };
      if (depsOverride?.topologyBase) deps.fetchLiveLogicalIds = topology.fetchLiveLogicalIds;

      // Only the newly added provider probes inherit setup's timeout.
      const guidedRefusals: Record<string, unknown>[] = [];
      const trackedDeps: DoctorDeps = {
        ...deps,
        onGuidedRefusal: (refusal) => {
          guidedRefusals.push(refusal);
          deps.onGuidedRefusal?.(refusal);
        },
      };
      const providerChecks = checkProviderReadiness(depsOverride ?? {
        ...trackedDeps,
        exec: (c: string) => execSync(c, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 }),
      });
      const { checks, asyncChecks } = runDoctorChecks(trackedDeps, providerChecks);
      const resolvedAsync = await Promise.all(asyncChecks);
      const seatShell = opts.seatShell !== false;
      const hostChecks = guidedRefusals.length > 0 ? [] : await runHostReadinessChecks(trackedDeps, { seatShell });
      const allChecks = [...checks, ...resolvedAsync, ...hostChecks];
      const seatShellRan = seatShell && hostChecks.some((c) => c.name === "seat_shell" && c.status !== "skipped");
      const guidedRefusal = guidedRefusals[0];
      const healthy = guidedRefusal === undefined && allChecks.every((c) => c.status !== "fail");

      if (opts.json) {
        const report = { healthy, checks: allChecks, ...(seatShellRan ? { note: SEAT_SHELL_NOTE } : {}) };
        if (guidedRefusal && printJsonRefusal(guidedRefusal, report)) return;
        console.log(JSON.stringify(report, null, 2));
        if (!healthy) process.exitCode = 1;
        return;
      }

      for (const check of allChecks) {
        const icon = check.status === "pass" ? "OK" : check.status === "warn" ? "WARN" : check.status === "skipped" ? "SKIP" : "FAIL";
        console.log(`  [${icon}] ${check.name}: ${check.message}`);
        if (check.reason) console.log(`       Why: ${check.reason}`);
        if (check.fix) console.log(`       Fix: ${check.fix}`);
      }

      console.log("");
      console.log(healthy ? "No failures in the checks above. Review any WARN or SKIP rows." : "Some checks failed. Review the FAIL rows and their fixes above.");
      console.log("Authentication checks report local provider facts; no agent task or provider request was tested.");
      console.log("Only the harnesses selected for your project need a login; an unused harness does not.");
      console.log("A credential variable being set does not prove the provider accepts it or that managed seats receive it.");
      console.log("Inspect your team with `rig ps --nodes --rig <rig>` and `rig capture <seat> --lines 30`.");
      if (seatShellRan) console.log(SEAT_SHELL_NOTE);
      if (guidedRefusal) {
        const errorToken = typeof guidedRefusal["error"] === "string" && guidedRefusal["error"].trim() !== ""
          ? guidedRefusal["error"].trim() : "daemon_refusal";
        const detail = typeof guidedRefusal["what_failed"] === "string" && guidedRefusal["what_failed"].trim() !== ""
          ? guidedRefusal["what_failed"].trim()
          : typeof guidedRefusal["message"] === "string" && guidedRefusal["message"].trim() !== ""
            ? guidedRefusal["message"].trim() : null;
        console.error(detail !== null && !detail.includes(errorToken)
          ? `Daemon refused the request (${errorToken}): ${detail}`
          : `Daemon refused the request: ${detail ?? errorToken}`);
        printRefusalHint(guidedRefusal);
        process.exitCode = 1;
      } else if (!healthy) {
        process.exitCode = 1;
      }
    });

  return cmd;
}

/** The real binding's open, in a child process (scripts/check-abi.mjs openInChildProcess). */
function probeNativeSqliteForReal(): { ok: true } | { ok: false; detail: string } {
  try {
    return openInChildProcess(createRequire(import.meta.url).resolve("better-sqlite3"), spawnSync);
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
