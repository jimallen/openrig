import { DAEMON_STATE_POLICY, readOwnFile } from "@openrig/daemon/credential-file";
import { displayHostUrl } from "@openrig/daemon/host-url-display";
import { Command } from "commander";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { acquireDaemonStartLock } from "../daemon-start-lock.js";
import { observeDaemonChild } from "../daemon-child-supervisor.js";
import { createNodeLaunchdStartRoute, LAUNCHD_JOB_FILE, readLaunchdDaemonJob, readLoadedLaunchdDaemonJob } from "../node-launchd-daemon.js";
import { DAEMON_START_PENDING_EXIT_CODE, DaemonStartupPendingError, parseLaunchdDaemonJob } from "../launchd-daemon-route.js";
import { renderLaunchdDaemonPlist } from "../launchd-daemon-template.js";
import { coreRuntimeLocationRefusal } from "@openrig/daemon/hc";
import { osResolvedPath } from "@openrig/daemon/os-resolved-path";
import { seatDaemonControlRefusal, seatIdentityNames } from "../seat-daemon-guard.js";
import { DaemonClient, formatDaemonHostForUrl, homeDaemonAddresses, homeDaemonClientUrl } from "../client.js";
import { GuidedHealthRefusalError, printHumanHealthRefusal, printJsonRefusal, printRefusalHint } from "../daemon-refusal.js";
import { execFileSync, spawn } from "node:child_process";
import { fetchWithTimeout } from "../fetch-with-timeout.js";
import { STARTUP_HEALTHZ_PROBE_TIMEOUT_MS } from "../daemon-startup-budgets.js";
import { signalProbe, type SignalOutcome } from "../process-signal-probe.js";
import {
  DEFAULT_HOST,
  startDaemon,
  stopDaemon,
  getDaemonStatus,
  readLogs,
  tailLogs,
  type LifecycleDeps,
  type ProcessLiveness,
  OPENRIG_DIR,
  STATE_FILE,
  resolveBindIntent,
} from "../daemon-lifecycle.js";

interface ProcessAliveDeps {
  signalCheck: (pid: number) => boolean;
  readProcessState: (pid: number) => string | null;
}

export function createIsProcessAlive(deps: ProcessAliveDeps): (pid: number) => boolean {
  return (pid: number) => {
    if (!deps.signalCheck(pid)) return false;

    const state = deps.readProcessState(pid)?.trim();
    if (!state) return false;
    if (state.startsWith("Z")) return false;
    return true;
  };
}

export { signalProbe, type SignalOutcome };

/** #275 — three-state liveness for status reads. Only a missing process (ESRCH) or a zombie is
 *  dead. A process that exists but cannot be inspected (EPERM, or `ps` cannot run, as inside
 *  Codex's macOS sandbox) is UNKNOWN, never dead: calling it dead turned a running daemon into
 *  `stale` before any health probe. The boolean createIsProcessAlive (start/stop) is unchanged. */
export function createProcessLiveness(deps: {
  signal: (pid: number) => SignalOutcome;
  readProcessState: (pid: number) => string | null;
}): (pid: number) => ProcessLiveness {
  return (pid: number) => {
    if (deps.signal(pid) === "missing") return "dead";
    const state = deps.readProcessState(pid)?.trim();
    if (!state) return "unknown";
    return state.startsWith("Z") ? "dead" : "alive";
  };
}

type ExecFile = (file: string, args: string[], options: { encoding: "utf-8"; timeout?: number; killSignal?: NodeJS.Signals }) => string;

// Windows has no ps(1) and no zombie state, so the signal probe alone decides liveness there.
export function readProcessState(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: ExecFile = execFileSync,
): string | null {
  if (platform === "win32") return "R";
  try {
    // A finite bound: a hung `ps` must not hold the CLI open (workspaces-o9o.67); a timeout reads as unknown (null).
    return run("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf-8", timeout: 5_000, killSignal: "SIGKILL" });
  } catch {
    return null;
  }
}

export function realDeps(): LifecycleDeps {
  const isProcessAlive = createIsProcessAlive({
    signalCheck: (pid) => signalProbe(pid) === "sent",
    readProcessState: (pid) => readProcessState(pid),
  });
  const processLiveness = createProcessLiveness({
    signal: (pid) => signalProbe(pid),
    readProcessState: (pid) => readProcessState(pid),
  });

  return {
    processLiveness,
    startViaSupervisor: createNodeLaunchdStartRoute(OPENRIG_DIR),
    readLoadedSupervisorJob: () => readLoadedLaunchdDaemonJob(OPENRIG_DIR),
    acquireStartLock: () => acquireDaemonStartLock(OPENRIG_DIR),
    spawn: (cmd, args, opts) => spawn(cmd, args, opts as Parameters<typeof spawn>[2]),
    fetch: async (url) => {
      // workspaces-8m9u + workspaces-ob79.12: through DaemonClient, the one chokepoint (no token/seat credential on /healthz;
      // default guidedRedirectPolicy stops at guided redirects so getDaemonStatus surfaces the refusal instead of following Location).
      const controller = new AbortController();
      const res = await fetchWithTimeout(new DaemonClient(new URL(url).origin).homeFetch(), url, { signal: controller.signal }, {
        timeoutMs: 1_500,
        timeoutMessage: `Daemon health probe timed out for ${displayHostUrl(url)}`,
      });
      // OPR.0.4.3.21 + workspaces-omdx — expose status/body/text/json so getDaemonStatus
      // can read bounded /healthz evidence and guided refusals via healthzAnswerOf.
      return {
        ok: res.ok,
        status: res.status,
        body: res.body,
        text: () => res.text(),
        json: () => res.json(),
        cancel: () => { controller.abort(); },
      };
    },
    fetchOwnedStartup: async (url) => {
      const target = new URL(url);
      // This is called only under the start lock for the spawned child's selected/reported listeners.
      // Since workspaces-06u5 it carries no token; a seat credential, when one is set, is stripped unless the accepting socket belongs to this user.
      const addresses = { ...homeDaemonAddresses(), recordedHost: target.hostname, port: Number(target.port) || 80 };
      const res = await fetchWithTimeout(new DaemonClient(target.origin, { homeAddresses: addresses }).homeFetch(), url, {}, {
        timeoutMs: STARTUP_HEALTHZ_PROBE_TIMEOUT_MS,
        timeoutMessage: `Daemon startup health probe timed out for ${displayHostUrl(url)}`,
      });
      return { ok: res.ok, json: () => res.json() };
    },
    fetchListenerHealth: async (url) => {
      // This carries no bearer and follows no redirect: it only checks this reported listener is answering.
      const res = await fetchWithTimeout(fetch, url, { redirect: "manual" }, {
        timeoutMs: STARTUP_HEALTHZ_PROBE_TIMEOUT_MS,
        timeoutMessage: `Daemon listener health probe timed out for ${displayHostUrl(url)}`,
      });
      return { ok: res.ok };
    },
    isPortOccupied: (host, port) => new Promise((resolve) => {
      const server = createServer();
      server.once("error", (error: NodeJS.ErrnoException) => { resolve(error.code === "EADDRINUSE"); });
      try {
        server.listen({ host, port, exclusive: true }, () => server.close(() => { resolve(false); }));
      } catch { resolve(false); }
    }),
    fileSize: (p) => { try { return fs.statSync(p).size; } catch { return 0; } },
    readFileFrom: (p, offset) => {
      let fd: number | undefined;
      try {
        fd = fs.openSync(p, "r");
        const size = fs.fstatSync(fd).size;
        const start = size < offset ? 0 : offset; // The log may have been truncated.
        const buffer = Buffer.alloc(size - start);
        const read = fs.readSync(fd, buffer, 0, buffer.length, start);
        return buffer.toString("utf-8", 0, read);
      } catch { return null; }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    },
    kill: (pid, signal) => { process.kill(pid, signal); return true; },
    readFile: (p) => { try { return fs.readFileSync(p, "utf-8"); } catch { return null; } },
    // workspaces-o9o.160: daemon.json chooses the daemon address commands talk to; read under the credential rule.
    readStateFile: (p) => {
      const read = readOwnFile(p, DAEMON_STATE_POLICY);
      if (read.ok) return read.content;
      if (read.problem !== "missing") console.error(`Warning: not using daemon state: ${read.message}`);
      return null;
    },
    writeFile: (p, content) => {
      if (p !== STATE_FILE) { fs.writeFileSync(p, content, "utf-8"); return; }
      const temporary = `${p}.${randomUUID()}.tmp`;
      let writeErr: Error | undefined;
      try {
        fs.writeFileSync(temporary, content, { encoding: "utf-8", flag: "wx", mode: 0o644 }); // o9o.160: nobody else may change it
        fs.renameSync(temporary, p);
      } catch (err) {
        writeErr = err instanceof Error ? err : new Error(String(err));
      }
      try {
        fs.unlinkSync(temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (writeErr !== undefined) throw writeErr;
    },
    removeFile: (p) => { try { fs.unlinkSync(p); } catch { /* ignore */ } },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    pathKind: (p) => {
      try {
        const value = fs.lstatSync(p);
        if (value.isDirectory()) return "directory";
        if (value.isFile()) return "file";
        return "other";
      } catch {
        return "missing";
      }
    },
    openForAppend: (p) => fs.openSync(p, "a"),
    closeFile: (fd) => { fs.closeSync(fd); },
    isProcessAlive,
    // RULING 1ae863d2 — sibling-home scan (home-resolution honesty).
    listDir: (p) => { try { return fs.readdirSync(p); } catch { return []; } },
  };
}

/** A seat does not control the daemon (seat-daemon-guard.ts). True, with the refusal printed and the exit code set, when this shell is a seat's. */
function refusedInSeat(verb: string): boolean {
  const refusal = seatDaemonControlRefusal(verb);
  if (refusal === null) return false;
  console.error(refusal);
  process.exitCode = 1;
  return true;
}

export function daemonCommand(depsOverride?: LifecycleDeps): Command {
  const getDeps = () => depsOverride ?? realDeps();
  const cmd = new Command("daemon").description("Manage the OpenRig daemon");

  cmd
    .command("start")
    .description("Start the daemon")
    .addHelpText("after", "\nStartup reserves this local instance, verifies the spawned child PID over loopback when available, and checks every required listener.\nMissing/mismatched identity or child exit fails startup; failed publication withdraws only this launch's matching state. Use a matching CLI/daemon installation.\nA concurrent start fails without spawning another child. Inspect daemon-start.lock for launcher/child PIDs after an interrupted start;\nonly archive an abandoned reservation after proving both processes absent. A failed cleanup retains it and reports the child PID.\n")
    .option("--supervised", "Keep the daemon attached and report its exit to a service manager")
    .option("--port <port>", "Port to listen on")
    .option("--host <host>", "Host to bind on")
    .option("--db <path>", "Database path")
    // V0.3.1 slice 05 kernel-rig-as-default — skip the kernel auto-boot
    // path. Used by test fixtures, headless CI, and operators who want
    // a no-kernel daemon for ad-hoc topology work. The daemon proceeds
    // and serves its HTTP API normally; just doesn't materialize the
    // kernel rig.
    .option("--no-kernel", "Skip the kernel and its operator, which helps you start a team; for automation or when requested. Normal installation keeps the kernel")
    // V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
    // After the daemon's healthz binds (current behavior preserved),
    // additionally poll /api/kernel/status until kernel_state is
    // ready / partial_ready, or the timeout elapses. Used by operators
    // who want a "kernel-ready" signal at start-time rather than the
    // weaker "daemon-ready". Default 60s; override with --wait-for-kernel-ms.
    .option("--wait-for-kernel", "After daemon binds, also wait for kernel-agent readiness (default timeout 60s)")
    .option("--wait-for-kernel-ms <ms>", "Override --wait-for-kernel timeout in milliseconds")
    .action(async (opts: { port?: string; host?: string; db?: string; kernel?: boolean; waitForKernel?: boolean; waitForKernelMs?: string; supervised?: boolean }) => {
      if (refusedInSeat("start")) return;
      try {
        // The daemon starts the hc core when none runs, and a core with no named runtime location takes the host's. Refuse here, with the
        // cause, rather than start a daemon that then cannot (the daemon's own start refuses too: hc-core-watch.ts startCoreWithCli).
        const noLocation = process.env["OPENRIG_HC_NO_START_CORE"] === "1" ? null : coreRuntimeLocationRefusal(process.env, osResolvedPath);
        if (noLocation !== null) {
          console.error(noLocation);
          process.exitCode = 1;
          return;
        }
        const { ConfigStore } = await import("../config-store.js");
        const { SystemPreflight, quietPreflightExec } = await import("../system-preflight.js");
        const configStore = new ConfigStore();
        const config = configStore.resolve();
        const job = opts.supervised ? readLaunchdDaemonJob(OPENRIG_DIR) : undefined;
        const loadedJob = opts.supervised ? undefined : getDeps().readLoadedSupervisorJob?.();
        if (job && ((opts.port !== undefined && parseInt(opts.port, 10) !== job.options.port)
          || (opts.host !== undefined && opts.host !== job.options.host)
          || (opts.db !== undefined && path.resolve(opts.db) !== job.options.db)
          || (opts.kernel === false && !job.options.skipKernelBoot))) {
          throw new Error("Supervised start overrides differ from the job configuration; update the job configuration or remove the overrides.");
        }
        const effectivePort = job?.options.port ?? (opts.port ? parseInt(opts.port, 10) : config.daemon.port);
        // --port abc or --port 99999 reached the preflight port check and died
        // with Node's raw ERR_SOCKET_BAD_PORT. Refuse only ports that cannot be
        // bound, with the same parseInt and range as the daemon.port config key,
        // so every --port value that starts a daemon today still does.
        if (Number.isNaN(effectivePort) || effectivePort < 0 || effectivePort > 65535) {
          throw new Error(`Invalid --port: must be an integer in [0, 65535], got "${opts.port ?? String(effectivePort)}"`);
        }
        // Distinguish user-explicit from default-fallback so the daemon
        // takes its default bind (since workspaces-06u5: this host's
        // tailnet address) when the operator never opted in to a host.
        const hostResolution = configStore.resolveWithSource("daemon.host");
        // S20 — bind intent comes ONLY from the dedicated surfaces: the --host flag,
        // a FILE-sourced daemon.host, or OPENRIG_BIND_HOST. An env-sourced daemon.host
        // is the overloaded routing channel (ENV_MAP maps it from OPENRIG_HOST — the
        // exact injected state a managed environment carries) and never creates intent.
        const intent = resolveBindIntent({
          flagHost: opts.host,
          envBindHost: process.env["OPENRIG_BIND_HOST"],
          configSource: hostResolution.source,
          configHost: config.daemon.host,
        });
        // workspaces-06u5: the declared bind host only (absent: the default tailnet bind); the preflight finds the listener itself.
        const effectiveHost = job ? job.options.host : intent.host;
        const hostForDaemon = job ? job.options.host : intent.host;

        // Run preflight before starting
          const preflight = new SystemPreflight({
            exec: quietPreflightExec,
            configStore,
            getDaemonStatus: () => getDaemonStatus(getDeps()),
            openrigHome: OPENRIG_DIR,
          });
        const preflightResult = await preflight.run({ port: loadedJob?.options.port ?? effectivePort, host: loadedJob ? loadedJob.options.host : effectiveHost, portExplicit: Boolean(job) || Boolean(loadedJob) || Boolean(opts.port) });
        if (preflightResult.healthRefusal && printHumanHealthRefusal({ healthRefusal: preflightResult.healthRefusal })) {
          return;
        }
        if (!preflightResult.ready) {
          for (const check of preflightResult.checks.filter((c) => !c.ok)) {
            console.error(`✗ ${check.name}: ${check.error ?? "unknown error"}`);
            if (check.reason) console.error(`  Why: ${check.reason}`);
            if (check.fix) console.error(`  Fix: ${check.fix}`);
          }
          process.exitCode = 1;
          return;
        }

        // V0.3.1 slice 05 — Commander's --no-kernel inverts to opts.kernel === false.
        const skipKernel = job ? job.options.skipKernelBoot : opts.kernel === false;
        const supervised: { completion?: Promise<number> } = {};
        const state = await startDaemon(
          {
            port: effectivePort,
            requireSupervisor: Boolean(loadedJob),
            supervisorOverrides: {
              ...(opts.port !== undefined ? { port: effectivePort } : {}),
              ...(opts.host !== undefined ? { host: opts.host } : {}),
              ...(opts.db !== undefined ? { db: opts.db } : {}),
              ...(opts.kernel === false ? { skipKernelBoot: true } : {}),
            },
            superviseChild: opts.supervised ? (child) => { supervised.completion = observeDaemonChild(child); } : undefined,
            portExplicit: Boolean(job) || Boolean(loadedJob) || Boolean(opts.port),
            host: hostForDaemon,
            db: job?.options.db ?? opts.db ?? config.db.path,
            transcriptsEnabled: config.transcripts.enabled,
            transcriptsPath: config.transcripts.path,
            workspaceRoot: config.workspace.root,
            contextRoot: config.context.root,
            skillsRoot: config.skills.root,
            topologyRoot: config.topology.root,
            // Live transcript tunables are read from the shared config file.
            // Only operator-provided environment overrides should mask edits.
            // V0.3.1 slice 05 kernel-rig-as-default — propagated via
            // OPENRIG_NO_KERNEL env var so the daemon's kernel-boot
            // check in startup.ts honors the flag.
            skipKernelBoot: skipKernel,
          },
          getDeps(),
        );
        console.log(`Daemon started on port ${String(state.port)} (pid ${String(state.pid)})`);

        // V0.3.1 slice 05 forward-fix #3 architectural — --wait-for-kernel
        // post-bind polling. Kernel boot is fire-and-forget after the
        // daemon binds healthz, so without this flag the CLI doesn't
        // know whether the kernel itself reached ready. Operators who
        // need a kernel-ready signal opt in here.
        if (opts.waitForKernel) {
          const { waitForKernelReady } = await import("../daemon-lifecycle.js");
          const timeoutMs = opts.waitForKernelMs && /^\d+$/.test(opts.waitForKernelMs)
            ? parseInt(opts.waitForKernelMs, 10)
            : 60_000;
          const baseUrl = `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${String(state.port)}`;
          const result = await waitForKernelReady(baseUrl, timeoutMs);
          if (result.ok) {
            console.log(`Kernel ${result.kernelState ?? "unknown"}; variant=${result.variant ?? "(none)"}`);
          } else {
            // Honest 3-part error per banked discipline.
            console.error(
              `Error: kernel did not reach ready / partial_ready within ${String(timeoutMs)}ms.\n` +
                `Reason: kernel_state=${result.kernelState ?? "unknown"}` +
                (result.detail ? `; ${result.detail}` : "") +
                "\n" +
                "Fix: inspect `rig ps --rig kernel` for stalled agents, or run `claude auth status` / `codex login status` to confirm runtime auth.",
            );
            printRefusalHint(result.refusalBody);
            process.exitCode = 1;
          }
        }
        if (opts.supervised) {
          if (!supervised.completion) throw new Error("Supervised daemon child was not registered");
          const childExitCode = await supervised.completion;
          if (childExitCode !== 0 || !process.exitCode) process.exitCode = childExitCode;
        }
      } catch (err) {
        if (err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) {
          return;
        }
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = err instanceof DaemonStartupPendingError ? DAEMON_START_PENDING_EXIT_CODE : 1;
      }
    });

  cmd
    .command("launchd-template")
    .description("Render, but do not install, a per-home launchd supervisor job")
    .option("--port <port>", "Fixed daemon port")
    .option("--db <path>", "Absolute daemon database path")
    .option("--host <host>", "Fixed explicit bind host")
    .option("--no-kernel", "Disable kernel auto-boot for this job")
    .option("--node <path>", "Node executable", process.execPath)
    .option("--rig <path>", "Rig CLI entry", process.argv[1])
    .option("--user-home <path>", "Home directory for the job", os.homedir())
    .option("--user <name>", "User for the job environment", process.env["USER"] ?? os.userInfo().username)
    .option("--shell <path>", "Login shell for the job environment", process.env["SHELL"] ?? "/bin/sh")
    .option("--path <path>", "PATH for the job environment", process.env["PATH"] ?? "/usr/bin:/bin")
    .action((opts: { port?: string; db?: string; host?: string; kernel?: boolean; node: string; rig: string; userHome: string; user: string; shell: string; path: string }) => {
      if (refusedInSeat("launchd-template")) return;
      try {
        if (!opts.port || !opts.db) throw new Error("Both --port and --db are required for a launchd template.");
        if (!/^\d+$/.test(opts.port)) throw new Error("Invalid launchd job port.");
        const raw = { schema: "openrig.launchd-supervisor/v1", home: OPENRIG_DIR,
          options: { port: Number(opts.port), db: opts.db, skipKernelBoot: opts.kernel === false, ...(opts.host ? { host: opts.host } : {}) } };
        const job = parseLaunchdDaemonJob(JSON.stringify(raw), OPENRIG_DIR);
        const rendered = renderLaunchdDaemonPlist({ home: OPENRIG_DIR, userHome: opts.userHome, node: opts.node, rig: opts.rig, user: opts.user, shell: opts.shell, path: opts.path });
        console.log(JSON.stringify({ label: rendered.label, configPath: path.join(OPENRIG_DIR, LAUNCHD_JOB_FILE), job, plist: rendered.plist }, null, 2));
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });

  cmd
    .command("stop")
    .description("Stop the daemon (10s shutdown budget; 12s process wait; incomplete drain exits nonzero)")
    .addHelpText("after", "\nSends at most one SIGTERM to a live target and verifies the original PID and listener. Repeated signals join shutdown.\nFor a recorded target, missing/stale receipts and incomplete drains exit nonzero, including retries.\nTarget state is retained until a matching clean receipt; status reads preserve unverified state.\nNo target is a distinct no-op, never clean-drain certification; unbound incomplete evidence stays unverified.\nInspect OPENRIG_HOME/daemon-shutdown.json and daemon.log for the phase and outcome.\nThe bound covers asynchronous shutdown; an event-loop wedge still requires operator recovery.\n")
    .action(async () => {
      if (refusedInSeat("stop")) return;
      try {
        const outcome = await stopDaemon(getDeps());
        console.log(outcome === "stopped" ? "Daemon stopped" : "No daemon target recorded; listener refused. Nothing to stop; prior drain not certified.");
      } catch (err) {
        if (err instanceof GuidedHealthRefusalError && printHumanHealthRefusal({ healthRefusal: err.refusal })) return;
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });

  cmd
    .command("status")
    .description("Show daemon status")
    .option("--json", "Output machine-readable status")
    .action(async (options: { json?: boolean }) => {
      const status = await getDaemonStatus(getDeps());
      if (options.json) {
        const url = homeDaemonClientUrl();
        let port: number | null = null;
        if (url !== null) {
          try {
            const parsed = new URL(url);
            port = parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : parsed.protocol === "https:" ? 443 : null;
          } catch { /* An invalid explicit URL remains visible, with no known port. */ }
        }
        const summary = {
          state: status.state,
          running: status.state === "unverified" ? null : status.state === "running",
          port,
          url: url === null ? null : displayHostUrl(url),
          ...(status.schema ? { schema: status.schema } : {}),
        };
        if (status.healthRefusal && printJsonRefusal(status.healthRefusal, summary)) return;
        console.log(JSON.stringify(summary));
        return;
      }
      const pidSuffix = status.pid !== undefined ? ` (pid ${String(status.pid)})` : "";
      switch (status.state) {
        case "running":
          if (printHumanHealthRefusal(status)) {
            // Printed error + what-to-do hint on stderr and set exitCode = 1 (workspaces-omdx + workspaces-0c8n).
          } else if (status.healthy === false) {
            // OPR.0.4.3.21 — process-present but unhealthy: name the real
            // cause (wedged control plane), not a bare "healthz failed", and
            // attach the event-loop evidence + seat-preserving recovery hint.
            const cause = status.reason === "unresponsive"
              ? "unresponsive (event loop may be starved — /healthz timed out)"
              : status.reason === "event-loop-starved"
                ? "event-loop starved"
                : "healthz failed";
            const portLabel = status.port !== undefined ? ` on port ${String(status.port)}` : "";
            console.log(`Daemon running${portLabel}${pidSuffix} — process present but UNHEALTHY: ${cause}`);
            if (status.schema) {
              console.log(`  schema: ${status.schema.version ?? "none"} (${String(status.schema.appliedCount)} applied)`);
            }
            if (status.eventLoop) {
              const el = status.eventLoop;
              console.log(
                `  event-loop: lag mean ${el.lagMeanMs.toFixed(1)}ms, p99 ${el.lagP99Ms.toFixed(1)}ms, `
                + `utilization ${(el.utilization * 100).toFixed(0)}%, last-tick age ${el.lastTickAgeMs.toFixed(0)}ms`,
              );
            }
            console.log(seatIdentityNames(process.env).length > 0
              ? "  Recovery: report this to the operator, with what you saw above; a seat does not restart the daemon."
              : "  Recovery: restart the daemon only (`rig daemon stop && rig daemon start`, from a shell outside any seat) — this preserves the seats' hc terminals.");
          } else {
            const portLabel = status.port !== undefined ? ` on port ${String(status.port)}` : "";
            console.log(`Daemon running${portLabel}${pidSuffix}`);
            if (status.schema) {
              console.log(`  schema: ${status.schema.version ?? "none"} (${String(status.schema.appliedCount)} applied)`);
            }
          }
          break;
        case "stopped":
          // workspaces-06u5 (verify-sec re-review nit): an OPENRIG_URL this home refuses was not probed, so "stopped" would be a claim
          // about a daemon nobody asked; name the cause and what to do instead.
          if (status.noHomeDaemon && status.noHomeDaemonAction) {
            console.log(`Daemon not reached: ${status.noHomeDaemon}`);
            console.log(`  ${status.noHomeDaemonAction}`);
          } else {
            console.log("Daemon stopped");
          }
          break;
        case "stale":
          console.log("Daemon PID is absent (stale state)");
          break;
        case "unverified":
          // 1ae863d2 — C3 semantics: we could NOT confirm up or down; never claim stopped.
          if (status.siblingHint) {
            console.log("Daemon state UNVERIFIED — the resolved OPENRIG_HOME has no daemon state, but a live daemon appears under a sibling home:");
            console.log(`  resolved: ${status.siblingHint.resolvedHome}`);
            console.log(`  sibling:  ${status.siblingHint.siblingHome}`);
            console.log("  Fix: point OPENRIG_HOME at the right home (or check your shell env) — this CLI is likely resolving the wrong home.");
          } else {
            console.log("Daemon state UNVERIFIED — the probe timed out or was inconclusive (this is NOT evidence the daemon is down).");
            console.log("  Re-check with: rig daemon status  ·  direct: curl the daemon /healthz");
          }
          break;
      }
    });

  cmd
    .command("logs")
    .description("Show daemon logs")
    .option("--follow", "Follow log output")
    .action((opts: { follow?: boolean }) => {
      if (opts.follow) {
        tailLogs(getDeps(), { follow: true });
      } else {
        const content = readLogs(getDeps());
        if (content) {
          console.log(content);
        } else {
          console.log("No daemon logs found");
        }
      }
    });

  return cmd;
}
