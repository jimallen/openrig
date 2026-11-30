import { formatInstanceInitializationConflicts, instanceHomeConflict, nodeInstancePrivacy } from "@openrig/daemon/instance-initialization";
import { homeBindRefusal, NO_HOME_BIND_ACTION } from "./home-daemon-address.js";
import net from "node:net";
import { execSync } from "node:child_process";
import { accessSync, mkdirSync, constants } from "node:fs";
import { dirname } from "node:path";
import type { ConfigStore, RiggedConfig } from "./config-store.js";
import { DEFAULT_HOST, type DaemonStatus } from "./daemon-lifecycle.js";
import { buildHcHostFailure, probeHcHostAsync, type HcHelloOutcome } from "./tmux-health.js";
import { classifyNodeVersion } from "./node-support.js";

export interface PreflightCheck {
  name: string;
  ok: boolean;
  error?: string;
  reason?: string;
  fix?: string;
  /** Set on a passing check that carries a qualification (e.g. untested Node major). */
  warning?: string;
}

export interface PreflightResult {
  ready: boolean;
  checks: PreflightCheck[];
}

/** Run a preflight probe with its stderr captured, not echoed. Without `stdio`, `execSync` also copies the child's
 *  stderr to the terminal, so a probe's error text was copied there as well. The text still reaches the probe in the
 *  thrown error, so a real failure is still classified and reported. */
export async function quietPreflightExec(cmd: string): Promise<string> {
  return execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
}

interface PreflightDeps {
  exec: (cmd: string) => Promise<string>;
  /** workspaces-6aty: is the daemon port free on this host (true = free)? Default: a real TCP connect to it. A test injects its own, so no
   *  row depends on what happens to listen on a port the kernel also hands out. */
  checkPort?: (host: string, port: number) => Promise<boolean>;
  /** One `hello` to the hc core's socket (default: the real socket). Never starts a core. */
  readHcHello?: () => Promise<HcHelloOutcome>;
  configStore: ConfigStore;
  getDaemonStatus: () => Promise<DaemonStatus>;
  openrigHome?: string;
  riggedHome?: string;
}

interface RunOverrides {
  /** workspaces-o9o.181: the port came from an explicit --port, not from the configuration (or its built-in default). */
  portExplicit?: boolean;
  port?: number;
  host?: string;
}


interface WritableHomeCheckDeps {
  mkdirp?: (path: string) => void;
  checkWritable?: (path: string) => void;
}

function checkPort(host: string, port: number): Promise<boolean> {
  if (port <= 0) return Promise.resolve(true); // port 0 is always available
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.on("connect", () => {
      socket.destroy();
      resolve(false); // port is in use
    });
    socket.on("error", () => {
      socket.destroy();
      resolve(true); // port is available
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(true); // timeout = nothing listening
    });
    socket.connect(port, host);
  });
}

export function buildWritableHomeCheck(
  config: RiggedConfig,
  openrigHome: string,
  deps: WritableHomeCheckDeps = {},
): PreflightCheck {
  const mkdirp = deps.mkdirp ?? ((dirPath: string) => mkdirSync(dirPath, { recursive: true }));
  const checkWritable = deps.checkWritable ?? ((dirPath: string) => accessSync(dirPath, constants.W_OK));

  const pathsToCheck = [
    { path: openrigHome, label: "OpenRig home" },
  ];
  const dbDir = dirname(config.db.path);
  if (dbDir && dbDir !== openrigHome && !dbDir.startsWith(openrigHome + "/")) {
    pathsToCheck.push({ path: dbDir, label: "Database directory" });
  }
  const transcriptPath = config.transcripts.path;
  if (transcriptPath && transcriptPath !== openrigHome && !transcriptPath.startsWith(openrigHome + "/")) {
    pathsToCheck.push({ path: transcriptPath, label: "Transcript directory" });
  }

  const writableErrors: string[] = [];
  for (const { path: dirPath, label } of pathsToCheck) {
    try {
      mkdirp(dirPath);
      checkWritable(dirPath);
    } catch {
      writableErrors.push(`Cannot write to ${dirPath} (${label}).`);
    }
  }

  if (writableErrors.length === 0) {
    return { name: "writable_home", ok: true };
  }

  return {
    name: "writable_home",
    ok: false,
    error: writableErrors.join(" "),
    reason: "OpenRig stores database, config, and transcripts in these directories.",
    fix: "Fix directory permissions, or change paths with rig config set db.path / transcripts.path.",
  };
}

export class SystemPreflight {
  private deps: PreflightDeps;

  constructor(deps: PreflightDeps) {
    this.deps = deps;
  }

  async run(overrides?: RunOverrides): Promise<PreflightResult> {
    const checks: PreflightCheck[] = [];
    const openrigHome = this.deps.openrigHome ?? this.deps.riggedHome ?? "";
    // This preflight creates directories. Refuse an unsafe home before any probe can write to it.
    const homeConflict = openrigHome ? instanceHomeConflict(openrigHome, nodeInstancePrivacy()) : null;
    if (homeConflict) return { ready: false, checks: [{ name: "writable_home", ok: false,
      error: formatInstanceInitializationConflicts({ conflicts: [homeConflict] }),
      fix: "Check the path spelling and directory permissions, then retry." }] };
    const config = this.deps.configStore.resolve();
    const effectivePort = overrides?.port ?? config.daemon.port;
    const effectiveHost = overrides?.host ?? config.daemon.host;

    // 1. Node version
    const nodeSupport = classifyNodeVersion(process.version);
    if (nodeSupport.kind === "supported") {
      checks.push({ name: "node_version", ok: true });
    } else if (nodeSupport.kind === "untested") {
      checks.push({ name: "node_version", ok: true, warning: nodeSupport.message });
    } else {
      checks.push({
        name: "node_version",
        ok: false,
        error: nodeSupport.message,
        reason: nodeSupport.reason,
        fix: nodeSupport.fix,
      });
    }

    // 2. hc: the seat host. Installed, an accepted version, and a core (if one runs) on this build's generation.
    const hcProbe = await probeHcHostAsync(this.deps.exec, this.deps.readHcHello);
    if (hcProbe.code === "not_installed") {
      checks.push({
        name: "hc",
        ok: false,
        error: "hc was not found in PATH.",
        reason: "OpenRig runs agent seats in hc terminals.",
        fix: "Install hc (herdr-core), see https://herdr.dev/core/ for the tested version.",
      });
    } else if (hcProbe.available) {
      // Accepted. An hc that is not the tested version is accepted with a warning (hc-version.ts), worded as `rig doctor` words it.
      checks.push(hcProbe.warning ? { name: "hc", ok: true, warning: hcProbe.warning } : { name: "hc", ok: true });
    } else {
      const failure = buildHcHostFailure(hcProbe.code, hcProbe.detail ?? "unknown hc failure");
      checks.push({
        name: "hc",
        ok: false,
        error: failure.message,
        reason: failure.reason,
        fix: failure.fix,
      });
    }

    // 3. Writable OpenRig home + transcript path
    checks.push(buildWritableHomeCheck(config, openrigHome));

    // 4. Daemon port availability.
    // workspaces-o9o.181: a home other than ~/.openrig that names no port of its own never starts on, or probes, the default
    // port. The one resolver is asked first; on a refusal neither the daemon status nor the port is probed.
    const bindRefusal = homeBindRefusal({ explicitPort: overrides?.portExplicit === true, configStore: this.deps.configStore });
    if (bindRefusal !== null) {
      checks.push({
        name: "port_available",
        ok: false,
        error: bindRefusal,
        reason: "A daemon for this home needs a port of its own; the default port belongs to the default home.",
        fix: NO_HOME_BIND_ACTION,
      });
      return { ready: false, checks };
    }
    const status = await this.deps.getDaemonStatus();
    const daemonOnSameEndpoint =
      status.state === "running" &&
      (status.host ?? DEFAULT_HOST) === effectiveHost &&
      status.port === effectivePort;

    if (daemonOnSameEndpoint) {
      // Our daemon is already running on this exact endpoint — skip
      checks.push({ name: "port_available", ok: true });
    } else {
      const available = await (this.deps.checkPort ?? checkPort)(effectiveHost, effectivePort);
      if (available) {
        checks.push({ name: "port_available", ok: true });
      } else {
        checks.push({
          name: "port_available",
          ok: false,
          error: `Port ${effectivePort} is already in use on ${effectiveHost}.`,
          reason: "The daemon cannot bind to a port that is already occupied.",
          fix: `Run rig config set daemon.port ${effectivePort + 1} and retry, or find the existing process with lsof -nP -iTCP:${effectivePort} -sTCP:LISTEN.`,
        });
      }
    }

    return {
      ready: checks.every((c) => c.ok),
      checks,
    };
  }
}
