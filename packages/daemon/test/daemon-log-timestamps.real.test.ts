// @gate-subprocess-targets: packages/daemon/src/index.ts
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killIfRunning, spawnDaemonEntrypoint } from "./helpers/daemon-entrypoint.js";

const daemonDist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");

describe("private daemon log timestamps", () => {
  it("timestamps every physical stdout and stderr line after launch", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-log-private-"));
    const instance = join(root, "instance");
    mkdirSync(instance);
    mkdirSync(join(instance, "hc"));
    // Keep the probe's requests loopback-only and trigger an isolated fatal error after readiness.
    const preload = join(root, "private-network.cjs");
    writeFileSync(preload, `process.env.OPENRIG_URL = "http://127.0.0.1:" + process.env.OPENRIG_PORT;
const net = require("node:net"), connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0], options = typeof first === "object" && first !== null ? first : {};
  const socketPath = typeof first === "string" ? first : options.path;
  const host = options.host ?? (typeof args[1] === "string" ? args[1] : "127.0.0.1");
  if (socketPath ? !socketPath.startsWith(process.env.TMPDIR + "/") : !["127.0.0.1", "::1", "localhost"].includes(host)) throw new Error("private test blocked non-loopback connection");
  return connect.apply(this, args);
};
process.on("SIGUSR2", () => { throw new Error("private-daemon-fatal-probe"); });
`);
    try {
      const daemon = await spawnDaemonEntrypoint({
        home: instance, parentEnv: {}, env: { PATH: "/usr/bin:/bin", TMPDIR: root },
        privateHcSocket: join(instance, "hc", "core.sock"), nodeArgs: ["--require", preload], readyTimeoutMs: 30_000,
      });
      const child = daemon.child;
      try {
      const content = daemon.stdout() + daemon.stderr();
      expect(content, "the isolated daemon reached its loopback listener").toContain("listener ready");
      const lines = content.split("\n").filter((line) => line.length > 0);
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.filter((line) => {
        const stamp = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.exec(line)?.[0];
        return stamp === undefined || !Number.isFinite(Date.parse(stamp));
      })).toEqual([]);
      expect(lines.filter((line) => !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\s/.test(line))).toEqual([]);
      expect(lines.filter((line) => line.includes("[startup]")).every((line) => (line.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g) ?? []).length === 1)).toBe(true);
      const migrations = lines.filter((line) => line.includes("[startup] migration applied:"));
      expect(migrations.length).toBeGreaterThan(0);
      expect(migrations.every((line) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[startup\] migration applied: \S+$/.test(line))).toBe(true);
      const death: Promise<{ code: number | null; signal: NodeJS.Signals | null }> = new Promise((done, fail) => {
        const timer = setTimeout(() => { fail(new Error("private daemon did not exit after fatal probe")); }, 10_000);
        child.once("close", (code, signal) => { clearTimeout(timer); done({ code, signal }); });
      });
      expect(child.kill("SIGUSR2")).toBe(true);
      expect(await death).toEqual({ code: 1, signal: null });
      expect(daemon.stderr()).toMatch(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[uncaught\] Error: private-daemon-fatal-probe/);
      } finally { killIfRunning(child); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 150_000);

  it("timestamps child stdout and stderr forwarded through the daemon streams", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-log-child-"));
    const log = join(root, "forwarded.log");
    const fd = openSync(log, "a");
    const moduleUrl = pathToFileURL(resolve(daemonDist, "adapters/daemon-log-timestamps.js")).href;
    const clockUrl = pathToFileURL(resolve(daemonDist, "adapters/system-clock.js")).href;
    const childCode = 'process.stdout.write("CHILD-OUT\\n"); process.stderr.write("CHILD-ERR\\n")';
    const code = `import { spawn } from "node:child_process"; import { timestampDaemonOutput } from ${JSON.stringify(moduleUrl)}; import { systemClock } from ${JSON.stringify(clockUrl)};
timestampDaemonOutput(process.stdout, process.stderr, systemClock);
const child = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", chunk => process.stdout.write(chunk)); child.stderr.on("data", chunk => process.stderr.write(chunk));
child.on("exit", code => { process.exitCode = code ?? 1; });`;
    const runner = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore", fd, fd], timeout: 10_000, killSignal: "SIGKILL",
    });
    closeSync(fd);
    try {
      const code = await new Promise<number | null>((done, fail) => { runner.once("error", fail); runner.once("close", done); });
      expect(code, readFileSync(log, "utf8")).toBe(0);
      const lines = readFileSync(log, "utf8").trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z CHILD-(OUT|ERR)$/.test(line))).toBe(true);
      expect(lines.some((line) => line.endsWith("CHILD-OUT"))).toBe(true);
      expect(lines.some((line) => line.endsWith("CHILD-ERR"))).toBe(true);
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("records a fatal error without changing Node's exit code or signal", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-log-fatal-"));
    const moduleUrl = pathToFileURL(resolve(daemonDist, "adapters/daemon-log-timestamps.js")).href;
    const clockUrl = pathToFileURL(resolve(daemonDist, "adapters/system-clock.js")).href;
    const run = async (monitor: boolean): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> => {
      const code = `import { timestampDaemonOutput, monitorDaemonUncaughtExceptions } from ${JSON.stringify(moduleUrl)}; import { systemClock } from ${JSON.stringify(clockUrl)};
const finish = timestampDaemonOutput(process.stdout, process.stderr, systemClock); ${monitor ? "monitorDaemonUncaughtExceptions(finish);" : ""}
throw new Error("fatal-probe");`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL",
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      return new Promise((done, fail) => {
        child.once("error", fail);
        child.once("close", (code, signal) => { done({ code, signal, stderr }); });
      });
    };
    try {
      const without = await run(false);
      const withMonitor = await run(true);
      expect({ code: withMonitor.code, signal: withMonitor.signal }).toEqual({ code: without.code, signal: without.signal });
      expect(without.code).toBe(1);
      expect(without.signal).toBeNull();
      expect(withMonitor.stderr).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[uncaught\] Error: fatal-probe\n/);
      expect(withMonitor.stderr).toContain("Error: fatal-probe");
      expect(without.stderr).toContain("Error: fatal-probe");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  it("finishes a partial line and keeps a multiline fatal error on one line", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-log-partial-"));
    const log = join(root, "fatal.log");
    const fd = openSync(log, "a");
    const moduleUrl = pathToFileURL(resolve(daemonDist, "adapters/daemon-log-timestamps.js")).href;
    const clockUrl = pathToFileURL(resolve(daemonDist, "adapters/system-clock.js")).href;
    const code = `import { timestampDaemonOutput, monitorDaemonUncaughtExceptions } from ${JSON.stringify(moduleUrl)}; import { systemClock } from ${JSON.stringify(clockUrl)};
const finish = timestampDaemonOutput(process.stdout, process.stderr, systemClock);
monitorDaemonUncaughtExceptions(finish);
process.stderr.write("partial"); throw new Error("first\\nsecond\\rthird");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore", fd, fd], timeout: 10_000, killSignal: "SIGKILL",
    });
    closeSync(fd);
    try {
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
        child.once("error", fail);
        child.once("close", (code, signal) => { done({ code, signal }); });
      });
      expect(result).toEqual({ code: 1, signal: null });
      expect(readFileSync(log, "utf8")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z partial\n\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[uncaught\] Error: first second third\n/);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("leaves an importer's streams untouched", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-log-importer-"));
    const moduleUrl = pathToFileURL(resolve(daemonDist, "daemon-logging-bootstrap.js")).href;
    const code = `import ${JSON.stringify(moduleUrl)}; process.stdout.write("plain-out\\n"); process.stderr.write("plain-err\\n");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
        child.once("error", fail);
        child.once("close", (code, signal) => { done({ code, signal }); });
      });
      expect(result).toEqual({ code: 0, signal: null });
      expect(stdout).toBe("plain-out\n");
      expect(stderr).toBe("plain-err\n");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

});
