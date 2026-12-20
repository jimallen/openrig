// workspaces-fuenh (Jim, 2026-12-20): resolve every login home the seats of a runtime actually launch with,
// group seats by home, and build the exact login command for each home. Bounded context: rig topology / seat
// authentication homes. Pure domain core: no filesystem, process, network, or framework imports.
//
// Invariants:
// - Never reads auth file contents: Codex seat home resolution (CodexSeatAuthLocation) returns an effective
//   home fact derived from metadata only, and login status probing (LoginHomeStatusProbe) uses exit code only
//   with stdio ignored.
// - Never runs a login or mutates a seat: read-only report of homes, local states, and operator commands.
// - Claude default home invariant (claude-config-dir.ts): when a Claude seat has no per-seat claude_config_dir and
//   the daemon itself runs without CLAUDE_CONFIG_DIR set, the seat launches with CLAUDE_CONFIG_DIR UNSET (not
//   CLAUDE_CONFIG_DIR=$HOME/.claude, which selects a different keychain item and .claude.json). The resolved home
//   carries envVar=null, envValue=null, and command `claude auth login`; status probing unsets CLAUDE_CONFIG_DIR.
// - Codex seat home invariant (codex-seat-home.ts): each managed Codex seat launches with CODEX_HOME set to
//   codexSeatHomePath(openrigHome, sessionName), whose active login home may be the seat's own home, another
//   explicit Codex home, or the shared daemon Codex home. The outbound port resolves that domain fact without
//   exposing filesystem link mechanics or reading auth file contents.

import path from "node:path";
import { shellPath } from "../active-occupant.js";
import type { HostPlatform } from "../host-environment.js";
import type { NodeLifecycleState } from "../lifecycle-state-types.js";
import type { LogicalId } from "../logical-id.js";
import { codexSeatHomePath } from "../provider/codex/codex-seat-home.js";
import { nativeRuntimeOf, programOfNative, type NativeRuntime, type Vendor } from "../runtime.js";
import { resolveSharedCodexHome } from "../shared-codex-home.js";

export type LoginRuntime = Vendor;
export type LoginHomeSource = "seat_home" | "daemon_default";
export type LoginHomeState = "logged_in" | "not_logged_in" | "unavailable";
export type LoginHomeEnvVar = "CLAUDE_CONFIG_DIR" | "CODEX_HOME";

export interface LoginHomeSeat {
  readonly rigName: string;
  readonly logicalId: LogicalId;
  readonly sessionName: string;
  readonly runtime: NativeRuntime;
  readonly lifecycleState: NodeLifecycleState;
  /** The seat's stored per-seat Claude config home (`nodes.claude_config_dir`), or null when using daemon default. */
  readonly claudeConfigDir: string | null;
}

export interface LoginHomeHostInfo {
  readonly id: string | null;
  readonly name: string;
  readonly platform: HostPlatform;
  readonly homeDir: string;
  readonly openrigHome: string;
  /** Daemon's own explicit CLAUDE_CONFIG_DIR env var when non-empty; undefined when unset. */
  readonly daemonClaudeConfigDir: string | undefined;
  /** Daemon's own explicit CODEX_HOME env var when non-empty; undefined when unset. */
  readonly daemonCodexHome: string | undefined;
}

export interface ResolvedSeatLoginHome {
  readonly home: string;
  readonly source: LoginHomeSource;
  readonly envVar: LoginHomeEnvVar | null;
  readonly envValue: string | null;
}

export interface SeatLoginHomeSeatEntry {
  readonly rigName: string;
  readonly logicalId: LogicalId;
  readonly sessionName: string;
  readonly lifecycleState: NodeLifecycleState;
}

export interface SeatLoginHomeGroup {
  readonly home: string;
  readonly source: LoginHomeSource;
  readonly envVar: LoginHomeEnvVar | null;
  readonly envValue: string | null;
  readonly loginCommand: string;
  readonly seats: readonly SeatLoginHomeSeatEntry[];
  readonly state?: LoginHomeState;
}

export interface SeatLoginHomesReport {
  readonly runtime: LoginRuntime;
  readonly rig: string | null;
  readonly host: {
    readonly id: string | null;
    readonly name: string;
    readonly platform: HostPlatform;
    readonly homeDir: string;
  };
  readonly statusCheckScope: "local_only";
  readonly homes: readonly SeatLoginHomeGroup[];
}

/** Domain fact: effective Codex login-home provenance for one seat, without OS filesystem link mechanics. */
export type CodexSeatAuthTarget =
  | { readonly kind: "seat_owned"; readonly home: string }
  | { readonly kind: "external_home"; readonly home: string }
  | { readonly kind: "shared_default" };

/** Outbound port: resolve the effective login home for a Codex seat without exposing filesystem link mechanics or reading auth contents. */
export interface CodexSeatAuthLocation {
  resolve(seatHome: string): CodexSeatAuthTarget;
}

/** Outbound port: run a local, exit-code-only login status check for one resolved login home (stdio ignored). */
export interface LoginHomeStatusProbe {
  check(runtime: LoginRuntime, envVar: LoginHomeEnvVar | null, envValue: string | null): Promise<LoginHomeState>;
}

/** Inbound port: census seats of a runtime (optionally filtered to one rig), group by resolved login home, and optionally probe local state. */
export interface SeatLoginHomesReader {
  read(options: {
    readonly runtime: LoginRuntime;
    readonly rigName?: string | undefined;
    readonly probe?: boolean | undefined;
  }): Promise<SeatLoginHomesReport>;
}

export interface SeatLoginHomesReaderDeps {
  readonly seats: () => readonly LoginHomeSeat[];
  readonly hostInfo: () => LoginHomeHostInfo;
  readonly codexAuthLocation: CodexSeatAuthLocation;
  readonly probe: LoginHomeStatusProbe;
}

/** Build the exact shell command the operator runs to log in to a resolved login home. */
export function buildLoginCommand(
  runtime: LoginRuntime,
  envVar: LoginHomeEnvVar | null,
  envValue: string | null,
): string {
  const nativeRuntime = nativeRuntimeOf(runtime);
  const program = programOfNative(nativeRuntime);
  const baseCommand = nativeRuntime === "claude-code" ? `${program} auth login` : `${program} login`;
  if (envVar !== null && envValue !== null) {
    return `${envVar}=${shellPath(envValue)} ${baseCommand}`;
  }
  return baseCommand;
}

/** Resolve the exact login home one seat launches with. */
export function resolveSeatLoginHome(
  seat: LoginHomeSeat,
  runtime: LoginRuntime,
  hostInfo: LoginHomeHostInfo,
  codexAuthLocation: CodexSeatAuthLocation,
): ResolvedSeatLoginHome {
  if (nativeRuntimeOf(runtime) === "claude-code") {
    if (seat.claudeConfigDir !== null && seat.claudeConfigDir.length > 0) {
      return {
        home: seat.claudeConfigDir,
        source: "seat_home",
        envVar: "CLAUDE_CONFIG_DIR",
        envValue: seat.claudeConfigDir,
      };
    }
    if (hostInfo.daemonClaudeConfigDir !== undefined && hostInfo.daemonClaudeConfigDir.length > 0) {
      return {
        home: hostInfo.daemonClaudeConfigDir,
        source: "daemon_default",
        envVar: "CLAUDE_CONFIG_DIR",
        envValue: hostInfo.daemonClaudeConfigDir,
      };
    }
    return {
      home: path.join(hostInfo.homeDir, ".claude"),
      source: "daemon_default",
      envVar: null,
      envValue: null,
    };
  }

  const sharedCodexHome = resolveSharedCodexHome(hostInfo.daemonCodexHome, hostInfo.homeDir);
  const seatHome = codexSeatHomePath(hostInfo.openrigHome, seat.sessionName);
  const resolved = codexAuthLocation.resolve(seatHome);
  if (resolved.kind === "seat_owned") {
    return {
      home: resolved.home,
      source: "seat_home",
      envVar: "CODEX_HOME",
      envValue: resolved.home,
    };
  }
  if (resolved.kind === "external_home") {
    return {
      home: resolved.home,
      source: resolved.home === sharedCodexHome ? "daemon_default" : "seat_home",
      envVar: "CODEX_HOME",
      envValue: resolved.home,
    };
  }
  return {
    home: sharedCodexHome,
    source: "daemon_default",
    envVar: "CODEX_HOME",
    envValue: sharedCodexHome,
  };
}

/** Group matching seats by their resolved login home, with deterministic ordering. */
export function groupSeatLoginHomes(
  seats: readonly LoginHomeSeat[],
  runtime: LoginRuntime,
  hostInfo: LoginHomeHostInfo,
  codexAuthLocation: CodexSeatAuthLocation,
  rigName?: string,
): SeatLoginHomeGroup[] {
  const targetRuntime = nativeRuntimeOf(runtime);
  const matching = seats.filter(
    (seat) => seat.runtime === targetRuntime && (rigName === undefined || seat.rigName === rigName),
  );
  interface MutableGroup {
    home: string;
    source: LoginHomeSource;
    envVar: LoginHomeEnvVar | null;
    envValue: string | null;
    seats: SeatLoginHomeSeatEntry[];
  }
  const byKey: Map<string, MutableGroup> = new Map();
  for (const seat of matching) {
    const resolved = resolveSeatLoginHome(seat, runtime, hostInfo, codexAuthLocation);
    const key = `${resolved.home}\0${resolved.envVar ?? ""}\0${resolved.envValue ?? ""}`;
    const existing = byKey.get(key);
    const seatEntry: SeatLoginHomeSeatEntry = {
      rigName: seat.rigName,
      logicalId: seat.logicalId,
      sessionName: seat.sessionName,
      lifecycleState: seat.lifecycleState,
    };
    if (existing) {
      if (resolved.source === "seat_home") existing.source = "seat_home";
      existing.seats.push(seatEntry);
    } else {
      byKey.set(key, {
        home: resolved.home,
        source: resolved.source,
        envVar: resolved.envVar,
        envValue: resolved.envValue,
        seats: [seatEntry],
      });
    }
  }

  return [...byKey.values()]
    .map((group): SeatLoginHomeGroup => ({
      home: group.home,
      source: group.source,
      envVar: group.envVar,
      envValue: group.envValue,
      loginCommand: buildLoginCommand(runtime, group.envVar, group.envValue),
      seats: [...group.seats].sort((a, b) =>
        a.rigName.localeCompare(b.rigName)
        || a.sessionName.localeCompare(b.sessionName)
        || a.logicalId.localeCompare(b.logicalId),
      ),
    }))
    .sort((a, b) => {
      const sourceOrder = (a.source === "daemon_default" ? 0 : 1) - (b.source === "daemon_default" ? 0 : 1);
      if (sourceOrder !== 0) return sourceOrder;
      return a.home.localeCompare(b.home) || (a.envVar ?? "").localeCompare(b.envVar ?? "");
    });
}

async function probeSafely(
  probe: LoginHomeStatusProbe,
  runtime: LoginRuntime,
  envVar: LoginHomeEnvVar | null,
  envValue: string | null,
): Promise<LoginHomeState> {
  try {
    return await probe.check(runtime, envVar, envValue);
  } catch {
    return "unavailable";
  }
}

/** Compose the inbound SeatLoginHomesReader over seat inventory, host info, metadata-only Codex location, and exit-code-only probe. */
export function seatLoginHomesReader(deps: SeatLoginHomesReaderDeps): SeatLoginHomesReader {
  return {
    async read(options): Promise<SeatLoginHomesReport> {
      const host = deps.hostInfo();
      const grouped = groupSeatLoginHomes(
        deps.seats(),
        options.runtime,
        host,
        deps.codexAuthLocation,
        options.rigName,
      );
      const homes = options.probe === true
        ? await Promise.all(
            grouped.map(async (group): Promise<SeatLoginHomeGroup> => ({
              ...group,
              state: await probeSafely(deps.probe, options.runtime, group.envVar, group.envValue),
            })),
          )
        : grouped;
      return {
        runtime: options.runtime,
        rig: options.rigName ?? null,
        host: {
          id: host.id,
          name: host.name,
          platform: host.platform,
          homeDir: host.homeDir,
        },
        statusCheckScope: "local_only",
        homes,
      };
    },
  };
}
