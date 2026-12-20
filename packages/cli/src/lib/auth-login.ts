// workspaces-fuenh: secret-safe parsing, exit-code-only local probing, and human/JSON formatting
// for `rig auth login --runtime <claude|codex>`. Never opens or reads any auth file; never captures
// stdout or stderr from `claude auth status` or `codex login status`.
import { spawnSync } from "node:child_process";
import { isVendor, type Vendor } from "@openrig/daemon/runtime";

export type LoginHomeSource = "seat_home" | "daemon_default";
export type LoginHomeState = "logged_in" | "not_logged_in" | "unavailable";
export type LoginHomeEnvVar = "CLAUDE_CONFIG_DIR" | "CODEX_HOME";

export interface AuthLoginSeatEntry {
  readonly rigName: string;
  readonly logicalId: string;
  readonly sessionName: string;
  readonly lifecycleState: string;
}

export interface AuthLoginHomeRow {
  readonly home: string;
  readonly source: LoginHomeSource;
  readonly envVar: LoginHomeEnvVar | null;
  readonly envValue: string | null;
  readonly loginCommand: string;
  readonly seats: readonly AuthLoginSeatEntry[];
  readonly state?: LoginHomeState;
}

export interface AuthLoginResolvedHomeRow extends Omit<AuthLoginHomeRow, "state"> {
  readonly state: LoginHomeState;
}

export interface AuthLoginHostInfo {
  readonly id: string | null;
  readonly name: string;
  readonly platform: string;
  readonly homeDir: string;
}

export interface AuthLoginDaemonReport {
  readonly runtime: Vendor;
  readonly rig: string | null;
  readonly host: AuthLoginHostInfo;
  readonly statusCheckScope: "local_only";
  readonly homes: readonly AuthLoginHomeRow[];
}

export interface AuthLoginOutputPayload {
  readonly runtime: Vendor;
  readonly rig: string | null;
  readonly host: AuthLoginHostInfo;
  readonly runOnHost: string;
  readonly macosNote: string | null;
  readonly homeMismatchNote: string | null;
  readonly statusCheckScope: "local_only";
  readonly statusDisclaimer: string;
  readonly all: boolean;
  readonly totalHomes: number;
  readonly homes: readonly AuthLoginResolvedHomeRow[];
  readonly cross_host?: { readonly host: string; readonly target: string; readonly transport: "http" };
}

export const AUTH_LOGIN_STATUS_DISCLAIMER =
  "Status checks are local only (exit code only; no auth files read) and do not verify that the provider server will accept the login.";

export const AUTH_LOGIN_PROBE_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoginHomeState(value: unknown): value is LoginHomeState {
  return value === "logged_in" || value === "not_logged_in" || value === "unavailable";
}

function isLoginHomeSource(value: unknown): value is LoginHomeSource {
  return value === "seat_home" || value === "daemon_default";
}

function isLoginHomeEnvVar(value: unknown): value is LoginHomeEnvVar {
  return value === "CLAUDE_CONFIG_DIR" || value === "CODEX_HOME";
}

/** Validate and parse GET /api/seat/login-homes JSON strictly without unchecked casts. */
export function parseSeatLoginHomesResponse(raw: unknown): AuthLoginDaemonReport | null {
  if (!isRecord(raw)) return null;
  const runtime = raw["runtime"];
  if (!isVendor(runtime)) return null;
  const rig = raw["rig"];
  if (rig !== null && typeof rig !== "string") return null;
  if (raw["statusCheckScope"] !== "local_only") return null;
  const hostRaw = raw["host"];
  if (!isRecord(hostRaw)) return null;
  const hostId = hostRaw["id"];
  const hostName = hostRaw["name"];
  const hostPlatform = hostRaw["platform"];
  const hostHomeDir = hostRaw["homeDir"];
  if (
    (hostId !== null && typeof hostId !== "string")
    || typeof hostName !== "string"
    || typeof hostPlatform !== "string"
    || typeof hostHomeDir !== "string"
    || hostHomeDir.length === 0
  ) {
    return null;
  }
  const homesRaw = raw["homes"];
  if (!Array.isArray(homesRaw)) return null;
  const homes: AuthLoginHomeRow[] = [];
  for (const entry of homesRaw) {
    if (!isRecord(entry)) return null;
    const home = entry["home"];
    const source = entry["source"];
    const envVar = entry["envVar"];
    const envValue = entry["envValue"];
    const loginCommand = entry["loginCommand"];
    const seatsRaw = entry["seats"];
    const stateRaw = entry["state"];
    if (
      typeof home !== "string"
      || !isLoginHomeSource(source)
      || (envVar !== null && !isLoginHomeEnvVar(envVar))
      || (envValue !== null && typeof envValue !== "string")
      || typeof loginCommand !== "string"
      || !Array.isArray(seatsRaw)
    ) {
      return null;
    }
    if (stateRaw !== undefined && !isLoginHomeState(stateRaw)) return null;
    const seats: AuthLoginSeatEntry[] = [];
    for (const s of seatsRaw) {
      if (!isRecord(s)) return null;
      if (
        typeof s["rigName"] !== "string"
        || typeof s["logicalId"] !== "string"
        || typeof s["sessionName"] !== "string"
        || typeof s["lifecycleState"] !== "string"
      ) {
        return null;
      }
      seats.push({
        rigName: s["rigName"],
        logicalId: s["logicalId"],
        sessionName: s["sessionName"],
        lifecycleState: s["lifecycleState"],
      });
    }
    homes.push({
      home,
      source,
      envVar,
      envValue,
      loginCommand,
      seats,
      ...(stateRaw !== undefined ? { state: stateRaw } : {}),
    });
  }
  return {
    runtime,
    rig,
    host: { id: hostId, name: hostName, platform: hostPlatform, homeDir: hostHomeDir },
    statusCheckScope: "local_only",
    homes,
  };
}

function shellQuoteArg(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** Exit-code-only local login status check (stdio: "ignore" — never captures stdout/stderr or opens auth files). */
export function probeLoginHomeStatusLocal(
  runtime: Vendor,
  envVar: LoginHomeEnvVar | null,
  envValue: string | null,
  baseEnv: NodeJS.ProcessEnv = process.env,
  daemonHomeDir?: string,
): LoginHomeState {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (daemonHomeDir !== undefined && daemonHomeDir.length > 0) {
    childEnv["HOME"] = daemonHomeDir;
  }
  if (runtime === "claude") {
    childEnv["DISABLE_AUTOUPDATER"] = "1";
    if (envVar === "CLAUDE_CONFIG_DIR" && envValue !== null) {
      childEnv["CLAUDE_CONFIG_DIR"] = envValue;
    } else {
      delete childEnv["CLAUDE_CONFIG_DIR"];
    }
  } else {
    if (envVar === "CODEX_HOME" && envValue !== null) {
      childEnv["CODEX_HOME"] = envValue;
    } else {
      delete childEnv["CODEX_HOME"];
    }
  }
  const spawnOpts = {
    stdio: "ignore" as const,
    env: childEnv,
    timeout: AUTH_LOGIN_PROBE_TIMEOUT_MS,
  };
  const result = runtime === "claude"
    ? spawnSync("claude", ["auth", "status"], spawnOpts)
    : spawnSync("codex", ["login", "status"], spawnOpts);
  if (result.error || result.signal !== null || result.status === null) {
    return "unavailable";
  }
  return result.status === 0 ? "logged_in" : "not_logged_in";
}

export function buildAuthLoginPayload(input: {
  readonly report: AuthLoginDaemonReport;
  readonly resolvedHomes: readonly AuthLoginResolvedHomeRow[];
  readonly all: boolean;
  readonly callerHome?: string | undefined;
  readonly hostOverride?: string | undefined;
  readonly crossHost?: { readonly host: string; readonly target: string; readonly transport: "http" } | undefined;
}): AuthLoginOutputPayload {
  const { report, resolvedHomes, all, callerHome, hostOverride, crossHost } = input;
  const runOnHost = hostOverride ?? report.host.id ?? report.host.name;
  const isDarwin = report.host.platform === "darwin";
  const macosNote = isDarwin
    ? `On macOS (${runOnHost}), if a status check over SSH disagrees with a local terminal, trust the local terminal.`
    : null;
  const callerHomeMismatch = crossHost === undefined
    && callerHome !== undefined
    && callerHome.length > 0
    && callerHome !== report.host.homeDir;
  const adjustedHomes: AuthLoginResolvedHomeRow[] = resolvedHomes.map((h) => (
    callerHomeMismatch && h.envVar === null
      ? { ...h, loginCommand: `HOME=${shellQuoteArg(report.host.homeDir)} ${h.loginCommand}` }
      : h
  ));
  const homeMismatchNote = callerHomeMismatch && adjustedHomes.some((h) => h.envVar === null)
    ? `Caller HOME (${callerHome}) differs from daemon HOME (${report.host.homeDir}); default-home status checks and commands target ${report.host.homeDir} (if the daemon runs as another OS user, run them as that user).`
    : null;
  const visibleHomes = all ? [...adjustedHomes] : adjustedHomes.filter((h) => h.state !== "logged_in");
  return {
    runtime: report.runtime,
    rig: report.rig,
    host: report.host,
    runOnHost,
    macosNote,
    homeMismatchNote,
    statusCheckScope: report.statusCheckScope,
    statusDisclaimer: AUTH_LOGIN_STATUS_DISCLAIMER,
    all,
    totalHomes: adjustedHomes.length,
    homes: visibleHomes,
    ...(crossHost ? { cross_host: crossHost } : {}),
  };
}

/** Render human-readable `rig auth login` output from the structured payload. */
export function formatAuthLoginHuman(payload: AuthLoginOutputPayload): string[] {
  const lines: string[] = [];
  if (payload.cross_host) {
    lines.push(`[via host=${payload.cross_host.host} (${payload.cross_host.target})]`);
  }
  lines.push(`Host: ${payload.runOnHost} (${payload.host.platform})`);
  if (payload.totalHomes === 0) {
    lines.push(
      `No ${payload.runtime} seats found${payload.rig ? ` in rig ${payload.rig}` : ""} on host ${payload.runOnHost}.`,
    );
    return lines;
  }
  if (payload.homes.length === 0) {
    lines.push(
      `All ${String(payload.totalHomes)} ${payload.runtime} login home${payload.totalHomes === 1 ? "" : "s"} on ${payload.runOnHost} are locally logged in (pass --all to list them).`,
    );
    if (payload.homeMismatchNote) lines.push(`Home note: ${payload.homeMismatchNote}`);
    if (payload.macosNote) lines.push(`macOS note: ${payload.macosNote}`);
    lines.push(`Note: ${payload.statusDisclaimer}`);
    return lines;
  }
  lines.push(`Run login commands on host: ${payload.runOnHost}`);
  if (payload.homeMismatchNote) lines.push(`Home note: ${payload.homeMismatchNote}`);
  if (payload.macosNote) lines.push(`macOS note: ${payload.macosNote}`);
  lines.push(`Note: ${payload.statusDisclaimer}`);
  for (const home of payload.homes) {
    lines.push("");
    lines.push(`Home: ${home.home} (${home.source === "seat_home" ? "seat home" : "daemon default"})`);
    lines.push(`  State: ${home.state}`);
    lines.push(`  Seats: ${home.seats.map((s) => s.sessionName).join(", ")}`);
    lines.push(`  Command: ${home.loginCommand}`);
  }
  return lines;
}
