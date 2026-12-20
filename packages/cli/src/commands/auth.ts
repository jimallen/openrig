// OPR.0.4.1.29 — `rig auth <verb> [--runtime codex]`: CLI-LOCAL / daemon-free auth-profile management.
// Capability-grouped with runtime as an orthogonal flag (NOT `rig codex-auth`, NOT a `rig codex` noun)
// per conventions/cli-read-command-grammar. Every line printed here is built ONLY from the structured,
// non-secret result fields of the secret-safe lib — a token value can never reach stdout/stderr.
import os from "node:os";
import { Command } from "commander";
import { isVendor, VENDORS, type Vendor } from "@openrig/daemon/runtime";
import { DaemonClient } from "../client.js";
import { emitCrossHostError, emitRemoteHttpFailure } from "../cross-host-cli-helpers.js";
import { daemonStatusGuard, getDaemonStatus, getDaemonUrl } from "../daemon-lifecycle.js";
import {
  daemonResponseExitCode,
  formatHumanRefusal,
  isDaemonResponseError,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { hostDisplayTarget, loadHostRegistry, resolveHost } from "../host-registry.js";
import { resolveEffectiveHost } from "../host-selection.js";
import {
  buildAuthLoginPayload,
  formatAuthLoginHuman,
  parseSeatLoginHomesResponse,
  probeLoginHomeStatusLocal,
  type AuthLoginResolvedHomeRow,
  type LoginHomeEnvVar,
  type LoginHomeState,
} from "../lib/auth-login.js";
import { runRemoteHttpOp } from "../remote-host-ops.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import {
  resolveCodexHome,
  authStatus,
  authList,
  authSave,
  authSwitch,
  authValidate,
  authSeatSet,
  authSeatsListResult,
  authSeatShow,
  authSeatsReport,
  SEAT_REGISTRY_DISCLAIMER,
  type CodexAuthPaths,
} from "../lib/codex-auth.js";
import { InvalidSharedCodexHomeError } from "@openrig/daemon/shared-codex-home";

/** Bound for cross-host GET /api/seat/login-homes?...&probe=1 (daemon probes each home within 10 s in parallel + transfer margin). */
const REMOTE_AUTH_LOGIN_TIMEOUT_MS = 20_000;

export interface AuthCommandDeps {
  /** env source (default process.env) — tests point CODEX_HOME at a fixture. */
  env?: NodeJS.ProcessEnv;
  /** login-state probe (default: real `codex login status`, exit-code-only). Injectable for tests. */
  loginStatus?: (codexHome: string) => "logged_in" | "not_logged_in" | "unavailable";
  /** login-state probe for `rig auth login` (default: real `claude auth status` / `codex login status`, exit-code-only). Injectable for tests. */
  loginHomeStatus?: (
    runtime: Vendor,
    envVar: LoginHomeEnvVar | null,
    envValue: string | null,
    daemonHomeDir?: string,
  ) => LoginHomeState | Promise<LoginHomeState>;
  /** clock for seats set updated_ts (default new Date().toISOString()). */
  now?: () => string;
  /** Daemon lifecycle deps for `rig auth login` (default: realDeps()). */
  lifecycleDeps?: StatusDeps["lifecycleDeps"];
  /** Daemon HTTP client factory for `rig auth login` (default: DaemonClient). */
  clientFactory?: StatusDeps["clientFactory"];
  /** Test seam: inject a host registry loader so no real ~/.openrig/hosts.yaml is touched. */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  /** Test seam: override persisted host selection resolution (default: resolveEffectiveHost). */
  resolveHostOverride?: (explicitHost: string | undefined) => string | undefined;
}

function fail(reason: string): void {
  console.error(`rig auth: ${reason}`);
  process.exitCode = 1;
}

// MVP supports only --runtime codex. Other runtimes are the SAME surface with a different flag
// (future); reject non-codex now with a clear message rather than silently treating it as codex.
function ensureRuntime(runtime: string): boolean {
  if (runtime !== "codex") {
    fail(`unsupported_runtime ${runtime} (MVP supports: codex)`);
    return false;
  }
  return true;
}

export function authCommand(depsOverride?: AuthCommandDeps): Command {
  const env = depsOverride?.env ?? process.env;
  // workspaces-bjn57: a Codex home the daemon's rule refuses (relative, or from a missing HOME) ends the command with its reason, before any
  // file is read or written.
  const paths = (): CodexAuthPaths | null => {
    try { return resolveCodexHome(env); } catch (error) {
      if (error instanceof InvalidSharedCodexHomeError) { fail("codex_home_refused: " + error.message); return null; }
      throw error;
    }
  };
  const withRuntime = (c: Command): Command => c.option("--runtime <runtime>", "Runtime axis (MVP: codex)", "codex");

  const auth = new Command("auth").description(
    "Manage agent auth profiles and inspect seat login homes (runtime via --runtime). Tokens are never printed, logged, or stored.",
  );

  const getStatusDeps = (): StatusDeps => ({
    lifecycleDeps: depsOverride?.lifecycleDeps ?? realDeps(),
    clientFactory: depsOverride?.clientFactory ?? ((url: string) => new DaemonClient(url)),
  });

  auth
    .command("login")
    .description("List every login home seats of a runtime use, its local login state, and the exact login command to run (read-only; never runs a login or reads auth files).")
    .requiredOption("--runtime <runtime>", `Runtime to inspect (${VENDORS.join(" or ")})`)
    .option("--rig <name>", "Limit to seats in one rig")
    .option("--host <id>", "Query a remote host declared in ~/.openrig/hosts.yaml")
    .option("--all", "Show every login home, including homes that are already logged in")
    .option("--json", "JSON output")
    .action(async (opts: { runtime: string; rig?: string; host?: string; all?: boolean; json?: boolean }) => {
      if (!isVendor(opts.runtime)) {
        const msg = `unsupported_runtime ${opts.runtime} (supported: ${VENDORS.join(", ")})`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: false, error: "unsupported_runtime", message: msg }));
          process.exitCode = 1;
        } else {
          fail(msg);
        }
        return;
      }
      const runtime = opts.runtime;
      const all = opts.all === true;
      const json = opts.json === true;
      const rigParam = opts.rig ? `&rig=${encodeURIComponent(opts.rig)}` : "";
      const hostId = (depsOverride?.resolveHostOverride ?? resolveEffectiveHost)(opts.host);

      if (hostId) {
        const loader = depsOverride?.hostRegistryLoader ?? loadHostRegistry;
        const registry = loader();
        if (!registry.ok) {
          emitCrossHostError(hostId, "registry-load-failed", registry.error, json);
          return;
        }
        const resolved = resolveHost(registry.registry, hostId);
        if (!resolved.ok) {
          emitCrossHostError(hostId, "unknown-host", resolved.error, json);
          return;
        }
        const host = resolved.host;
        const statusDeps = getStatusDeps();
        const apiPath = `/api/seat/login-homes?runtime=${encodeURIComponent(runtime)}${rigParam}&probe=1`;
        const remote = await runRemoteHttpOp(
          host.id,
          "GET",
          apiPath,
          undefined,
          {
            clientFactory: statusDeps.clientFactory,
            lifecycleDeps: statusDeps.lifecycleDeps,
            ...(depsOverride?.hostRegistryLoader ? { hostRegistryLoader: depsOverride.hostRegistryLoader } : {}),
          },
          { json, timeoutMs: REMOTE_AUTH_LOGIN_TIMEOUT_MS },
        );
        if (json && !remote.ok && printJsonRefusal(remote.data)) {
          process.exitCode = 1;
          return;
        }
        if (!remote.ok) {
          emitRemoteHttpFailure(host.id, hostDisplayTarget(host), remote, json);
          return;
        }
        const report = parseSeatLoginHomesResponse(remote.data);
        if (!report || report.homes.some((h) => h.state === undefined)) {
          const errMsg = `Unexpected seat login-homes response from host ${host.id}.`;
          if (json) console.log(JSON.stringify({ ok: false, error: "invalid_response", message: errMsg }));
          else console.error(errMsg);
          process.exitCode = 2;
          return;
        }
        const resolvedHomes: AuthLoginResolvedHomeRow[] = report.homes.map((h) => ({
          home: h.home,
          source: h.source,
          envVar: h.envVar,
          envValue: h.envValue,
          loginCommand: h.loginCommand,
          seats: h.seats,
          state: h.state ?? "unavailable",
        }));
        const payload = buildAuthLoginPayload({
          report,
          resolvedHomes,
          all,
          hostOverride: host.id,
          crossHost: { host: host.id, target: hostDisplayTarget(host), transport: "http" },
        });
        if (json) console.log(JSON.stringify(payload));
        else for (const line of formatAuthLoginHuman(payload)) console.log(line);
        return;
      }

      const statusDeps = getStatusDeps();
      const daemon = await getDaemonStatus(statusDeps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json })) return;
      const client = statusDeps.clientFactory(getDaemonUrl(daemon));
      const apiPath = `/api/seat/login-homes?runtime=${encodeURIComponent(runtime)}${rigParam}`;
      const res = await client.get<Record<string, unknown>>(apiPath);
      if (reportGuidedRedirect(res, json)) return;
      if (json && printJsonRefusal(res.data)) {
        process.exitCode = daemonResponseExitCode(res) || 1;
        return;
      }
      if (!json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
        console.error(formatHumanRefusal(res.data, res.status));
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      if (isDaemonResponseError(res)) {
        if (json) {
          console.log(JSON.stringify(res.data));
        } else {
          const msg = typeof res.data["message"] === "string"
            ? res.data["message"]
            : typeof res.data["error"] === "string"
              ? res.data["error"]
              : `rig auth login failed (HTTP ${String(res.status)})`;
          console.error(msg);
          printRefusalHint(res.data);
        }
        process.exitCode = daemonResponseExitCode(res);
        return;
      }
      const report = parseSeatLoginHomesResponse(res.data);
      if (!report) {
        const errMsg = "Unexpected seat login-homes response from daemon.";
        if (json) console.log(JSON.stringify({ ok: false, error: "invalid_response", message: errMsg }));
        else console.error(errMsg);
        process.exitCode = 2;
        return;
      }
      const probeHome = depsOverride?.loginHomeStatus
        ?? ((rt: Vendor, ev: LoginHomeEnvVar | null, val: string | null, daemonHomeDir?: string) =>
          probeLoginHomeStatusLocal(rt, ev, val, env, daemonHomeDir));
      const resolvedHomes: AuthLoginResolvedHomeRow[] = await Promise.all(
        report.homes.map(async (h): Promise<AuthLoginResolvedHomeRow> => ({
          home: h.home,
          source: h.source,
          envVar: h.envVar,
          envValue: h.envValue,
          loginCommand: h.loginCommand,
          seats: h.seats,
          state: await probeHome(runtime, h.envVar, h.envValue, report.host.homeDir),
        })),
      );
      const rawCallerHome = env["HOME"]?.trim();
      const callerHome = rawCallerHome !== undefined && rawCallerHome.length > 0 ? rawCallerHome : os.homedir();
      const payload = buildAuthLoginPayload({ report, resolvedHomes, all, callerHome });
      if (json) console.log(JSON.stringify(payload));
      else for (const line of formatAuthLoginHuman(payload)) console.log(line);
    });

  withRuntime(auth.command("status"))
    .description("Auth-file presence + local login state (no secrets; server refresh is not checked).")
    .action((opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authStatus(p, { loginStatus: depsOverride?.loginStatus });
      console.log(`codex_home: ${r.codexHome}`);
      console.log(`codex_home_present: ${r.codexHomePresent ? "yes" : "no"}`);
      console.log(`active_auth_present: ${r.activeAuthPresent ? "yes" : "no"}`);
      console.log(`active_auth_mode: ${r.activeAuthMode ?? "n/a"}`);
      console.log(`active_auth_mode_safe: ${String(r.activeAuthModeSafe)}`);
      console.log(`saved_profiles: ${String(r.profileCount)}`);
      console.log(`login_status: ${r.loginStatus}`);
      console.log(`server_refresh_verified: ${String(r.serverRefreshVerified)}`);
      console.log("login_status is a local Codex check. A saved profile or copied auth.json can be stale; this command cannot prove the server will accept its refresh token.");
    });

  withRuntime(auth.command("list"))
    .description("List saved profiles by name.")
    .action((opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      for (const name of authList(p)) console.log(name);
    });

  withRuntime(auth.command("save <profile>"))
    .description("Snapshot the active auth state into a named profile (file copy; contents never echoed).")
    .action((profile: string, opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authSave(p, profile);
      if (!r.ok) { fail(r.reason); return; }
      console.log(`saved_profile: ${r.name}`);
      console.log(`profile_path: ${r.path}`);
      console.log(`profile_mode: ${r.mode}`);
      console.log("note: this is a byte snapshot. It can become stale after the active Codex login refreshes; local validation and login status do not prove the server will accept it later.");
    });

  withRuntime(auth.command("switch <profile>"))
    .description("Activate a saved profile.")
    .action((profile: string, opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authSwitch(p, profile);
      if (!r.ok) { fail(r.reason); return; }
      console.log(`activated_profile: ${r.name}`);
      console.log(`active_auth: ${r.activePath}`);
      console.log(`active_mode: ${r.mode}`);
      console.log(`note: ${r.note}`);
    });

  withRuntime(auth.command("validate <profile>"))
    .description("Check a profile's file mode + JSON parseability (NOT live-auth).")
    .action((profile: string, opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authValidate(p, profile);
      if (!r.ok) { fail(r.reason); return; }
      console.log(`profile_valid: ${r.name}`);
      console.log(`profile_path: ${r.path}`);
      console.log(`profile_mode: ${r.mode}`);
      console.log("note: checks file mode + JSON parseability only, NOT live account state.");
    });

  const seats = auth.command("seats").description("Seat -> profile registry (metadata only; not proof of a live account).");

  withRuntime(seats.command("list"))
    .description("List seat -> profile mappings.")
    .action((opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const listed = authSeatsListResult(p);
      if (!listed.ok) { fail(`${listed.reason}: ${listed.detail}`); return; }
      for (const row of listed.rows) console.log(`${row.seat}\t${row.authProfile}\t${row.updatedTs}`);
      console.log(`# ${SEAT_REGISTRY_DISCLAIMER}`);
    });

  withRuntime(seats.command("show <seat>"))
    .description("Show the registry row for one seat.")
    .action((seat: string, opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authSeatShow(p, seat);
      if (!r.ok) { fail(r.detail ? `${r.reason}: ${r.detail}` : r.reason); return; }
      console.log(`seat: ${r.row.seat}`);
      console.log(`rig: ${r.row.rig}`);
      console.log(`runtime: ${r.row.runtime}`);
      console.log(`cwd: ${r.row.cwd}`);
      console.log(`auth_profile: ${r.row.authProfile}`);
      console.log(`updated_ts: ${r.row.updatedTs}`);
      console.log(`note: ${SEAT_REGISTRY_DISCLAIMER}`);
    });

  withRuntime(seats.command("set"))
    .description("Upsert a seat -> profile metadata row.")
    .requiredOption("--seat <seat>", "Seat session name")
    .requiredOption("--rig <rig>", "Rig name")
    .option("--cwd <cwd>", "Working dir (metadata)")
    .option("--profile <profile>", "Auth profile label (or omit for unknown)")
    .action((opts: { runtime: string; seat?: string; rig?: string; cwd?: string; profile?: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authSeatSet(
        p,
        { seat: opts.seat ?? "", rig: opts.rig ?? "", runtime: "codex", cwd: opts.cwd, authProfile: opts.profile },
        depsOverride?.now,
      );
      if (!r.ok) { fail(r.detail ? `${r.reason}: ${r.detail}` : r.reason); return; }
      console.log(`seat_upserted: ${r.seat}`);
      console.log(`registry_path: ${r.registryPath}`);
      console.log(`registry_mode: ${r.mode}`);
      console.log(`note: ${r.disclaimer}`);
    });

  withRuntime(seats.command("report"))
    .description("Counts: total / known / unknown / malformed.")
    .action((opts: { runtime: string }) => {
      if (!ensureRuntime(opts.runtime)) return;
      const p = paths();
      if (p === null) return;
      const r = authSeatsReport(p);
      console.log(`registry_present: ${r.registryPresent ? "yes" : "no"}`);
      console.log(`registry_mode: ${r.registryMode ?? "n/a"}`);
      console.log(`registry_mode_safe: ${String(r.registryModeSafe)}`);
      if (r.refused) console.log(`registry_refused: ${r.refused}`);
      console.log(`total_seats: ${String(r.total)}`);
      console.log(`known_profiles: ${String(r.known)}`);
      console.log(`unknown_profiles: ${String(r.unknown)}`);
      console.log(`malformed_rows: ${String(r.malformed)}`);
      console.log(`# ${SEAT_REGISTRY_DISCLAIMER}`);
    });

  return auth;
}
