import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signalProbe } from "../src/commands/daemon.js";
import { probeProcessExists } from "../src/process-signal-probe.js";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const moduleUrl = new URL("../src/node-launchd-daemon.ts", import.meta.url).href;
let root: string;
let fake: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "launchd-probe-")); fake = join(root, "launchctl"); });
afterEach(() => { rmSync(fake, { force: true }); rmdirSync(root); });

function runChildProgram(program: string) {
  // workspaces-6ky4s: --import tsx triggers Node 26 DEP0205 (module.register() deprecated) in the test harness only;
  // shipped launchd runs compiled dist/ without tsx. Disable only DEP0205 so real diagnostics still fail exact stderr checks.
  return spawnSync(process.execPath, ["--disable-warning=DEP0205", "--import", "tsx", "--input-type=module", "-e", program], {
    cwd: repo, env: { ...process.env, FAKE_LAUNCHCTL: fake }, encoding: "utf8", timeout: 20_000,
  });
}

function startWithFake(script: string) {
  writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  const program = `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const real = child.execFileSync;
    child.execFileSync = (command, args, options) => real(process.env.FAKE_LAUNCHCTL, args, options);
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: "darwin" });
    const { createNodeLaunchdStartRoute } = await import(${JSON.stringify(moduleUrl)});
    try {
      const result = await createNodeLaunchdStartRoute("/private/openrig-test")({ port: 7433, db: "/private/test.sqlite" });
      if (result !== null) process.exitCode = 3;
    } catch (error) {
      console.error(String(error));
      process.exitCode = 1;
    }
  `;
  return runChildProgram(program);
}

describe("launchd probe diagnostics", () => {
  it("prints only the detached path when the instance job is absent", () => {
    const result = startWithFake('printf \'Bad request.\\nCould not find service "%s" in domain for user gui: 501\\n\' "${2##*/}" >&2; exit 113');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Daemon start path: detached\n");
  }, 30_000);

  it("surfaces other launchctl failures rather than treating them as absent", () => {
    const result = startWithFake("echo 'permission denied by launchctl' >&2; exit 77");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot determine whether the launchd job is loaded");
    expect(result.stderr).toContain("permission denied by launchctl");
    expect(result.stderr).not.toContain("Daemon start path: detached");
  }, 30_000);

  it("names the cause and fix when the macOS launchd gui domain is absent (no desktop login)", () => {
    const result = startWithFake("printf 'Bad request.\\nCould not print domain: 125: Domain does not support specified action\\n' >&2; exit 125");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No one is logged in at the Mac's desktop, so the OpenRig LaunchAgent cannot run");
    expect(result.stderr).toContain("log in at the desktop or over Screen Sharing, and it starts by itself");
    expect(result.stderr).not.toContain("Cannot determine whether the launchd job is loaded");
    expect(result.stderr).not.toContain("Daemon start path: detached");
  }, 30_000);

  it("keeps the generic launchctl error for exit 125 without Could not print domain", () => {
    const result = startWithFake("echo 'some other launchctl 125 failure' >&2; exit 125");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot determine whether the launchd job is loaded");
    expect(result.stderr).toContain("some other launchctl 125 failure");
    expect(result.stderr).not.toContain("No one is logged in at the Mac's desktop");
    expect(result.stderr).not.toContain("Daemon start path: detached");
  }, 30_000);
});

function runSupervisorProbeScenario(opts: {
  supervisorErrno: "EPERM" | "ESRCH" | "EINVAL";
  publishHealthyDaemonAfterMs: number | null;
}) {
  const home = mkdtempSync(join(tmpdir(), "launchd-eperm-"));
  const program = `
    import child from "node:child_process";
    import fs from "node:fs";
    import http from "node:http";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";

    const home = ${JSON.stringify(home)};
    const supervisorPid = 67969;
    const daemonPid = 67970;
    const supervisorErrno = ${JSON.stringify(opts.supervisorErrno)};
    const publishAfterMs = ${JSON.stringify(opts.publishHealthyDaemonAfterMs)};

    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
    const dbPath = path.join(home, "openrig.sqlite");

    const server = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, pid: daemonPid }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    fs.writeFileSync(
      path.join(home, "launchd-supervisor.json"),
      JSON.stringify({
        schema: "openrig.launchd-supervisor/v1",
        home,
        options: { port, host: "127.0.0.1", db: dbPath, skipKernelBoot: true },
      }),
      { mode: 0o600 },
    );

    const realExecFileSync = child.execFileSync;
    child.execFileSync = (command, args, options) => {
      if (command === "/bin/launchctl") {
        if (args?.[0] === "print") return "loaded\\n";
        if (args?.[0] === "kickstart") return String(supervisorPid) + "\\n";
      }
      if (command === "/bin/ps") {
        const pidArg = args?.[args.length - 1];
        if (pidArg === String(daemonPid)) return String(supervisorPid) + "\\n";
        return "1\\n";
      }
      return realExecFileSync(command, args, options);
    };
    syncBuiltinESMExports();

    const realKill = process.kill.bind(process);
    let supervisorProbes = 0;
    process.kill = ((pid, signal) => {
      if (signal === 0 && pid === supervisorPid) {
        supervisorProbes += 1;
        const err = Object.assign(new Error("kill " + supervisorErrno), { code: supervisorErrno });
        throw err;
      }
      if (signal === 0 && pid === daemonPid) return true;
      return realKill(pid, signal);
    });
    Object.defineProperty(process, "platform", { value: "darwin" });

    let timer = null;
    if (publishAfterMs !== null) {
      timer = setTimeout(() => {
        fs.writeFileSync(
          path.join(home, "daemon.json"),
          JSON.stringify({ pid: daemonPid, port, host: "127.0.0.1", db: dbPath, startedAt: new Date().toISOString() }),
          { mode: 0o600 },
        );
      }, publishAfterMs);
    }

    const { createNodeLaunchdStartRoute } = await import(${JSON.stringify(moduleUrl)});
    try {
      const state = await createNodeLaunchdStartRoute(home)({ port, host: "127.0.0.1", db: dbPath, skipKernelBoot: true });
      console.log(JSON.stringify({ ok: true, state, supervisorProbes }));
    } catch (error) {
      console.error(String(error));
      process.exitCode = 1;
    } finally {
      if (timer) clearTimeout(timer);
      server.close();
    }
  `;
  try {
    return runChildProgram(program);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("workspaces-8idl: launchd supervisor kill(pid, 0) EPERM vs ESRCH adapter path", () => {
  it("EPERM on supervisor kill(pid, 0) keeps waiting until launchd publishes a healthy daemon (exits 0)", () => {
    const result = runSupervisorProbeScenario({ supervisorErrno: "EPERM", publishHealthyDaemonAfterMs: 300 });
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean; state: { pid: number }; supervisorProbes: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.state.pid).toBe(67970);
    expect(parsed.supervisorProbes).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("ESRCH on supervisor kill(pid, 0) still fails fast as 3ctl intended", () => {
    const started = Date.now();
    const result = runSupervisorProbeScenario({ supervisorErrno: "ESRCH", publishHealthyDaemonAfterMs: null });
    const elapsedMs = Date.now() - started;
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("supervisor pid 67969 exited before publishing a healthy daemon");
    expect(elapsedMs).toBeLessThan(15_000);
  }, 30_000);

  it("unexpected kill(pid, 0) error (e.g. EINVAL) still surfaces Cannot verify daemon PID", () => {
    const result = runSupervisorProbeScenario({ supervisorErrno: "EINVAL", publishHealthyDaemonAfterMs: null });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot verify daemon PID 67969");
  }, 30_000);

  it("shares one POSIX EPERM/ESRCH rule between signalProbe and node-launchd-daemon (no duplicate process.kill(pid, 0))", () => {
    const throwing = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
    expect(signalProbe(67969, () => true)).toBe("sent");
    expect(probeProcessExists(67969, () => true)).toBe(true);
    expect(signalProbe(67969, throwing("EPERM"))).toBe("not-permitted");
    expect(probeProcessExists(67969, throwing("EPERM"))).toBe(true);
    expect(signalProbe(67969, throwing("ESRCH"))).toBe("missing");
    expect(probeProcessExists(67969, throwing("ESRCH"))).toBe(false);
    expect(() => probeProcessExists(67969, throwing("EINVAL"))).toThrow("Cannot verify daemon PID 67969");

    const launchdSrc = readFileSync(fileURLToPath(new URL("../src/node-launchd-daemon.ts", import.meta.url)), "utf8");
    const daemonCmdSrc = readFileSync(fileURLToPath(new URL("../src/commands/daemon.ts", import.meta.url)), "utf8");
    expect(launchdSrc).toContain("probeProcessExists");
    expect(launchdSrc).not.toMatch(/process\.kill\s*\(/);
    expect(daemonCmdSrc).toMatch(/from\s+["']\.\.\/process-signal-probe\.js["']/);
    expect(daemonCmdSrc).not.toMatch(/kill\s*\(\s*pid\s*,\s*0\s*\)/);
  });
});
