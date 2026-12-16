import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, chmodSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import { Command } from "commander";
import { SystemPreflight } from "../src/system-preflight.js";
import { HC_GENERATION, HC_TESTED_VERSION, probeHcInstall, type HcHelloOutcome } from "../src/tmux-health.js";
import { ConfigStore } from "../src/config-store.js";
import { preflightCommand } from "../src/commands/preflight.js";
import type { DaemonStatus } from "../src/daemon-lifecycle.js";
import { ownDaemonEndpoint } from "../src/own-daemon-endpoint.js";
import { must } from "./helpers/must.js";

const FIXTURE_INTERFACES = [{ address: "127.0.0.1", internal: true }, { address: "100.64.7.8", internal: false }];



type HcMode = "healthy" | "missing" | "wrong_version" | "untested_version" | "untested_core" | "other_generation" | "core_version" | "no_core" | "refused" | "unreadable";

function makeExec(hcMode: HcMode = "healthy"): (cmd: string) => Promise<string> {
  return (cmd: string) => {
    if (cmd === "hc --version") {
      if (hcMode === "missing") return Promise.reject(new Error("command not found: hc"));
      return Promise.resolve(hcMode === "wrong_version" ? "hc 0.1.14\n" : hcMode === "untested_version" ? "hc 0.1.99\n" : `hc ${HC_TESTED_VERSION}\n`);
    }
    return Promise.resolve("");
  };
}

/** What the core answers to hello in each mode. The default socket is never read by these tests. */
function makeHello(hcMode: HcMode = "healthy"): () => Promise<HcHelloOutcome> {
  return () => {
    switch (hcMode) {
      case "no_core": return Promise.resolve({ kind: "no_core", detail: "no hc core at /x (ENOENT)" });
      case "refused": return Promise.resolve({ kind: "refused", refusal: "unsupported_generation", detail: "this core speaks generation 2" });
      case "other_generation": return Promise.resolve({ kind: "hello", generation: 2, version: HC_TESTED_VERSION });
      case "untested_core": return Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: "0.1.19" });
      case "core_version": return Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: "0.1.14" });
      case "unreadable": return Promise.resolve({ kind: "unreadable", detail: "no reply to hello in 3000 ms" });
      default: return Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: HC_TESTED_VERSION });
    }
  };
}

function makeStatus(overrides?: Partial<DaemonStatus>): () => Promise<DaemonStatus> {
  return () => Promise.resolve(({ state: "stopped" as const, ...overrides }));
}

describe("SystemPreflight", () => {
  let tmpDir: string;
  let savedVersion: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "preflight-"));
    savedVersion = process.version;
    // rig preflight builds its own SystemPreflight with the default core reader: point it at no core, never a real one.
    vi.stubEnv("HC_SOCKET", join(tmpDir, "no-core.sock"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
    Object.defineProperty(process, "version", { value: savedVersion, writable: true });
  });

  function createPreflight(opts?: {
    hcMode?: HcMode;
    configOverrides?: Record<string, unknown>;
    daemonStatus?: Partial<DaemonStatus>;
    /** workspaces-06u5: "test" (default) is a test home's loopback test listener (D2); "tailnet" is the production rule, no test listener. */
    listener?: "test" | "tailnet";
  }) {
    const configPath = join(tmpDir, "config.json");
    // workspaces-o9o.181: the test fixture home is not ~/.openrig, so a start needs a port of its own. Port 0 is always
    // available to the preflight, which then opens no socket at all.
    writeFileSync(configPath, JSON.stringify({ daemon: { port: 0 } }));
    const config = new ConfigStore(configPath);
    // Point writable paths to tmpDir
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });

    return new SystemPreflight({
      exec: makeExec(opts?.hcMode ?? "healthy"),
      readHcHello: makeHello(opts?.hcMode ?? "healthy"),
      configStore: config,
      getDaemonStatus: makeStatus(opts?.daemonStatus),
      riggedHome: homeDir,
      // workspaces-06u5: the daemon's own bind rule over fixed inputs, so no row depends on this machine's interfaces: a host whose
      // tailnet address is 100.64.7.8, in a test home (not the account default), with the loopback test listener (D2) unless the row
      // asks for the production rule, under which an explicit bind host must be a tailnet address of this host (D1).
      ownDaemonEndpoint: (input) => ownDaemonEndpoint({ ...input, interfaces: FIXTURE_INTERFACES,
        testListener: opts?.listener === "tailnet" ? undefined : "loopback", userHome: join(tmpDir, "account"), openrigHome: homeDir }),
    });
  }

  it("refuses a split home before probes or directory creation", async () => {
    const lexical = join(tmpDir, "links");
    const physical = join(tmpDir, "actual");
    mkdirSync(lexical);
    mkdirSync(join(physical, "nested"), { recursive: true });
    symlinkSync(join(physical, "nested"), join(lexical, "jump"));
    const exec = vi.fn(makeExec());
    const pf = new SystemPreflight({ exec, readHcHello: makeHello(),
      configStore: new ConfigStore(join(tmpDir, "config.json")), getDaemonStatus: makeStatus(),
      openrigHome: `${lexical}/jump/..` });
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(false);
    expect(result.checks[0]?.error).toContain(lexical);
    expect(result.checks[0]?.error).toContain(physical);
    expect(exec).not.toHaveBeenCalled();
    expect(readdirSync(lexical)).toEqual(["jump"]);
    expect(readdirSync(physical)).toEqual(["nested"]);
  });

  // Test 1
  it("all checks pass → ready: true", async () => {
    const pf = createPreflight();
    // Use port 0 to avoid collisions with any running daemon
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(true);
    expect(result.checks.every((c) => c.ok)).toBe(true);
  });

  // Test 2
  it("Node version below 22 → ready: false with guidance", async () => {
    Object.defineProperty(process, "version", { value: "v18.19.0", writable: true });
    const pf = createPreflight();
    const result = await pf.run();
    expect(result.ready).toBe(false);
    const nodeCheck = must(result.checks.find((c) => c.name === "node_version"), "node_version check");
    expect(nodeCheck.ok).toBe(false);
    expect(nodeCheck.error).toContain("v18.19.0");
    expect(nodeCheck.fix).toContain("Node 22, 24 or 26");
  });

  it.each([
    ["v20.20.2", false, false],
    ["v22.22.1", true, false],
    ["v23.11.1", false, false],
    ["v24.21.0", true, false],
    ["v25.8.0", false, false],
    ["v26.1.0", true, false],   // workspaces-o9o.121: Node 26 supported, no warning
    ["v28.0.0", true, true],     // an even major above the range: passes with an untested warning
  ] as const)("Node %s → node_version ok=%s, warning=%s", async (version, ok, warned) => {
    Object.defineProperty(process, "version", { value: version, writable: true });
    const result = await createPreflight().run({ port: 0 });
    const nodeCheck = must(result.checks.find((c) => c.name === "node_version"), "node_version check");
    expect(nodeCheck.ok).toBe(ok);
    expect(Boolean(nodeCheck.warning)).toBe(warned);
    if (!ok) expect(nodeCheck.fix).toContain("Node 22, 24 or 26");
    if (warned) expect(nodeCheck.warning).toContain("untested");
  });

  // Test 3
  it("hc missing → ready: false with guidance", async () => {
    const pf = createPreflight({ hcMode: "missing" });
    const result = await pf.run();
    expect(result.ready).toBe(false);
    const hcCheck = must(result.checks.find((c) => c.name === "hc"), "hc check");
    expect(hcCheck.ok).toBe(false);
    expect(hcCheck.error).toContain("not found");
    expect(hcCheck.fix).toContain("Install hc");
    expect(result.checks.find((c) => c.name === "tmux")).toBeUndefined();
  });

  it("hc of a version below the floor → ready: false, naming both versions", async () => {
    const result = await createPreflight({ hcMode: "wrong_version" }).run();
    expect(result.ready).toBe(false);
    const hcCheck = must(result.checks.find((c) => c.name === "hc"), "hc check");
    expect(hcCheck.ok).toBe(false);
    expect(hcCheck.error).toContain("not a version OpenRig accepts");
    expect(hcCheck.reason).toContain("0.1.14");
    expect(hcCheck.reason).toContain(HC_TESTED_VERSION);
  });

  it("an hc of the tested minor line that is not the tested version passes (accepted, not refused)", async () => {
    const hcCheck = must((await createPreflight({ hcMode: "untested_version" }).run()).checks.find((c) => c.name === "hc"), "hc check");
    expect(hcCheck.ok).toBe(true);
    // Jim's rule: accept and warn. The wording is rig doctor's (hc-health's warning for 0.1.99), the same rule at the same site.
    expect(hcCheck.warning).toContain("0.1.99");
    expect(hcCheck.warning).toContain("0.1.16, 0.1.17, 0.1.18 and 0.1.22");
    expect(hcCheck.warning).toBe(probeHcInstall(() => "hc 0.1.99\n").warning);
  });

  it("an untested running core warns the same way, and the tested version carries no warning", async () => {
    expect((await createPreflight({ hcMode: "untested_core" }).run()).checks.find((c) => c.name === "hc")).toMatchObject({ ok: true, warning: expect.stringContaining("0.1.19") as string });
    expect((await createPreflight({ hcMode: "healthy" }).run()).checks.find((c) => c.name === "hc")).toEqual({ name: "hc", ok: true });
  });

  it("a running core on another protocol generation → ready: false", async () => {
    for (const mode of ["other_generation", "refused"] as const) {
      const hcCheck = must((await createPreflight({ hcMode: mode }).run()).checks.find((c) => c.name === "hc"), `hc check (${mode})`);
      expect(hcCheck.ok, mode).toBe(false);
      expect(hcCheck.error, mode).toContain("protocol generation");
    }
  });

  it("a running core of a version below the floor → ready: false", async () => {
    const hcCheck = must((await createPreflight({ hcMode: "core_version" }).run()).checks.find((c) => c.name === "hc"), "hc check");
    expect(hcCheck.ok).toBe(false);
    expect(hcCheck.reason).toContain("the running core is refused: hc 0.1.14");
  });

  it("a core that cannot be read is unhealthy, and its reason is shown", async () => {
    const hcCheck = must((await createPreflight({ hcMode: "unreadable" }).run()).checks.find((c) => c.name === "hc"), "hc check");
    expect(hcCheck.ok).toBe(false);
    expect(hcCheck.error).toContain("not healthy");
    expect(hcCheck.reason).toContain("no reply to hello");
  });

  it("no core running is healthy: a health check never starts one", async () => {
    const result = await createPreflight({ hcMode: "no_core" }).run({ port: 0 });
    expect(result.checks.find((c) => c.name === "hc")).toEqual({ name: "hc", ok: true });
    expect(result.ready).toBe(true);
  });

  // Test 4
  it("OpenRig home not writable → ready: false with guidance", async () => {
    const readonlyDir = join(tmpDir, "readonly-home");
    mkdirSync(readonlyDir);
    chmodSync(readonlyDir, 0o444);
    const pf = new SystemPreflight({
      exec: makeExec(),
      readHcHello: makeHello(),
      configStore: new ConfigStore(join(tmpDir, "config.json")),
      getDaemonStatus: makeStatus(),
      riggedHome: join(readonlyDir, "nested"),
    });
    const result = await pf.run();
    expect(result.ready).toBe(false);
    const homeCheck = must(result.checks.find((c) => c.name === "writable_home"), "writable_home check");
    expect(homeCheck.ok).toBe(false);
    expect(homeCheck.fix).toContain("permissions");
    // Restore perms for cleanup
    chmodSync(readonlyDir, 0o755);
  });

  // Test 5
  it("port in use → ready: false with guidance", async () => {
    // Start a server on a known port
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    const pf = createPreflight();
    const result = await pf.run({ port });
    server.close();

    expect(result.ready).toBe(false);
    const portCheck = must(result.checks.find((c) => c.name === "port_available"), "port_available check");
    expect(portCheck.ok).toBe(false);
    expect(portCheck.error).toContain(String(port));
    expect(portCheck.fix).toContain("rig config set daemon.port");
  });

  // Test 6 (carried by workspaces-06u5: the endpoint is the daemon's own, the test home's loopback test listener, not a named host)
  it("port check skipped when daemon running on same host:port", async () => {
    const pf = createPreflight({
      daemonStatus: { state: "running", port: 7433, host: "127.0.0.1", healthy: true },
    });
    const result = await pf.run({ port: 7433 });
    const portCheck = must(result.checks.find((c) => c.name === "port_available"), "port_available check");
    expect(portCheck.ok).toBe(true);
  });

  // Test 7 (carried by workspaces-06u5: the other host is this host's tailnet address, the one explicit bind D1 accepts)
  it("port check NOT skipped when daemon running on different host:port", async () => {
    // Daemon running on 127.0.0.1:7433 but checking this host's tailnet address 100.64.7.8:7433
    const pf = createPreflight({
      daemonStatus: { state: "running", port: 7433, host: "127.0.0.1", healthy: true },
      listener: "tailnet",
    });
    const result = await pf.run({ port: 7433, host: "100.64.7.8" });
    const portCheck = result.checks.find((c) => c.name === "port_available");
    // Should have attempted the check (not skipped)
    expect(portCheck).toBeDefined();
  });

  // workspaces-06u5 (D1): an explicit bind host that is not a tailnet address of this host is refused before any port check.
  it.each(["10.0.0.5", "127.0.0.1"])("an explicit bind host %s is refused with daemon_listener, and no port is checked", async (host) => {
    const pf = createPreflight({ listener: "tailnet" });
    const result = await pf.run({ port: 7433, host });
    expect(result.ready).toBe(false);
    const listener = result.checks.find((c) => c.name === "daemon_listener");
    expect(listener?.ok).toBe(false);
    expect(listener?.error).toContain(`${host} is not one`);
    expect(result.checks.find((c) => c.name === "port_available")).toBeUndefined();
  });

  // Test 8
  it("multiple failures reported together (additive)", async () => {
    Object.defineProperty(process, "version", { value: "v18.19.0", writable: true });
    const pf = createPreflight({ hcMode: "missing" });
    const result = await pf.run();
    expect(result.ready).toBe(false);
    const failedChecks = result.checks.filter((c) => !c.ok);
    expect(failedChecks.length).toBeGreaterThanOrEqual(2);
  });

  // Test 10
  it("port override takes precedence over config", async () => {
    const pf = createPreflight();
    // Config default is 7433, override to 0 (always available)
    const result = await pf.run({ port: 0 });
    const portCheck = must(result.checks.find((c) => c.name === "port_available"), "port_available check");
    expect(portCheck.ok).toBe(true);
  });
});

// CLI command tests
async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    return { logs, exitCode };
}

describe("Preflight CLI", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "preflight-cli-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // Test 9 (--json)
  it("rig preflight --json prints structured result", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    // Set port to 0 to avoid collisions
    const configPath = join(tmpDir, "config.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(configPath, JSON.stringify({ daemon: { port: 0 } }));
    const cmd = preflightCommand({
      exec: makeExec(),
      configPath,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { ready: boolean; checks: unknown[] };
    expect(parsed.ready).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
  });

  // Test 11
  it("rig preflight prints check marks and exits 0 on pass", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    const configPath2 = join(tmpDir, "config2.json");
    const { writeFileSync: wf } = await import("node:fs");
    wf(configPath2, JSON.stringify({ daemon: { port: 0 } }));
    const cmd = preflightCommand({
      exec: makeExec(),
      configPath: configPath2,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("✓");
    expect(output).toContain("passed");
    expect(exitCode).toBeUndefined(); // 0 / not set
  });

  // Test 12: simulates daemon start / rig up aborting on preflight failure
  // The actual daemon.ts and up.ts commands run the same SystemPreflight.run() check
  // and abort on !result.ready — this test proves that flow via the preflight command
  it("preflight failure causes abort with exit code 1 (same flow as daemon start/up)", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    // Create a server on a known port to trigger port-in-use
    const server = (await import("node:net")).createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const usedPort = (server.address() as net.AddressInfo).port;
    const configPath = join(tmpDir, "config-port.json");
    const { writeFileSync: wf2 } = await import("node:fs");
    wf2(configPath, JSON.stringify({ daemon: { port: usedPort } }));

    const cmd = preflightCommand({
      exec: makeExec(),
      configPath,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight"]);
    });
    server.close();
    const output = logs.join("\n");
    expect(output).toContain("✗");
    expect(output).toContain("port");
    expect(exitCode).toBe(1);
  });

  // Test 13
  it("rig preflight with failure prints three-part error and exits 1", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    const cmd = preflightCommand({
      exec: makeExec("missing"),
      configPath: join(tmpDir, "config.json"),
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("✗");
    expect(output).toContain("Fix:");
    expect(exitCode).toBe(1);
  });
});
