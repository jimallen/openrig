import { describe, it, expect, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { Command } from "commander";
import { doctorCommand, runDoctorChecks, type DoctorDeps } from "../src/commands/doctor.js";
import { HC_GENERATION, HC_TESTED_VERSION, type HcHelloOutcome } from "../src/tmux-health.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";



const defaultConfig = {
  daemon: { port: 7433, host: "127.0.0.1" },
  db: { path: "/tmp/openrig/openrig.sqlite" },
  transcripts: { enabled: true, path: "/tmp/openrig/transcripts", lines: 1000, pollIntervalSeconds: 2 },
};

// workspaces-o9o.181: the hermetic fixture home is not the default home, and there a port the config does not name is no daemon
// address at all. These port rows are about the configured port, so their store says the port is configured (from the file).
function configuredStore(config: typeof defaultConfig): ReturnType<typeof stubConfigStore> {
  return Object.assign(stubConfigStore(config), {
    resolveWithSource: () => ({ value: config.daemon.port, source: "file" as const, defaultValue: 7433 }),
  });
}

function makeDeps(overrides?: Partial<DoctorDeps>): DoctorDeps {
  return {
    readSeatProcesses: () => [],  // workspaces-o9o.185: no test reads this host's processes
    exists: () => true,
    baseDir: "/install/cli/dist",
    readFile: () => null,
    exec: (cmd: string) => {
      if (cmd === "hc --version") return "hc 0.1.16\n";
      return "";
    },
    checkPort: () => Promise.resolve(true),
    configStore: configuredStore(defaultConfig),
    platform: "darwin",
    mkdirp: () => {},
    checkWritable: () => {},
    readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
    thisInstanceCore: () => ({ kind: "none", file: null }),
    ...overrides,
  };
}

describe("runDoctorChecks", () => {
  // workspaces-o9o.180: the native SQLite open the postinstall checked, now in doctor (npm 11 skips the postinstall).
  describe("node_sqlite", () => {
    const sqliteRow = (over: Partial<DoctorDeps>) => runDoctorChecks(makeDeps(over)).checks.find((c) => c.name === "node_sqlite");
    it("passes when the binding opens a database on this Node", () => {
      expect(sqliteRow({ probeNativeSqlite: () => ({ ok: true }) })).toMatchObject({ status: "pass" });
    });
    it("fails with the rebuild fix when it cannot, naming why", () => {
      const row = sqliteRow({ probeNativeSqlite: () => ({ ok: false, detail: "database open was killed by SIGSEGV" }) });
      expect(row).toMatchObject({ status: "fail", reason: "database open was killed by SIGSEGV" });
      expect(row?.fix).toContain("npm rebuild better-sqlite3");
    });
    it("is asked once per doctor run", () => {
      let asked = 0;
      runDoctorChecks(makeDeps({ probeNativeSqlite: () => { asked++; return { ok: true }; } }));
      expect(asked).toBe(1);
    });
  });

  it("monorepo command-dir base resolves via the same daemon root seam as daemon start", () => {
    const deps = makeDeps({
      baseDir: "/Users/example/code/openrig/packages/cli/src/commands",
      exists: (p) =>
        p === "/Users/example/code/openrig/packages/daemon/dist/index.js"
        || p === "/Users/example/code/openrig/packages/ui/dist/index.html",
    });

    const { checks } = runDoctorChecks(deps);
    expect(checks.find((c) => c.name === "daemon_dist")?.status).toBe("pass");
    expect(checks.find((c) => c.name === "ui_dist")?.status).toBe("pass");
  });

  it("daemon dist found -> pass", () => {
    const deps = makeDeps({ exists: (p) => p.endsWith("dist/index.js") || p.endsWith("index.html") });
    const { checks } = runDoctorChecks(deps);
    const daemonCheck = checks.find((c) => c.name === "daemon_dist");
    expect(daemonCheck?.status).toBe("pass");
  });

  it("daemon dist missing -> fail with guidance", () => {
    const deps = makeDeps({ exists: () => false });
    const { checks } = runDoctorChecks(deps);
    const daemonCheck = checks.find((c) => c.name === "daemon_dist");
    expect(daemonCheck?.status).toBe("fail");
    expect(daemonCheck?.reason).toBeTruthy();
    expect(daemonCheck?.fix).toBeTruthy();
  });

  it("UI dist found -> pass", () => {
    const deps = makeDeps({ exists: (p) => p.endsWith("index.html") || p.endsWith("dist/index.js") });
    const { checks } = runDoctorChecks(deps);
    const uiCheck = checks.find((c) => c.name === "ui_dist");
    expect(uiCheck?.status).toBe("pass");
  });

  it("UI dist missing -> fail with guidance", () => {
    const deps = makeDeps({ exists: (p) => p.endsWith("dist/index.js") }); // daemon exists but not UI
    const { checks } = runDoctorChecks(deps);
    const uiCheck = checks.find((c) => c.name === "ui_dist");
    expect(uiCheck?.status).toBe("fail");
    expect(uiCheck?.reason).toContain("UI");
    expect(uiCheck?.fix).toBeTruthy();
  });

  const hcExec = (hc: () => string) => (cmd: string) => {
    if (cmd === "hc --version") return hc();
    return "";
  };

  it("hc installed at the pinned version -> pass, naming the version", () => {
    const { checks } = runDoctorChecks(makeDeps({ exec: hcExec(() => `hc ${HC_TESTED_VERSION}\n`) }));
    const hcCheck = checks.find((c) => c.name === "hc");
    expect(hcCheck?.status).toBe("pass");
    expect(hcCheck?.message).toBe(`hc ${HC_TESTED_VERSION}`);
  });

  it.each(["0.1.15", "0.1.19", "0.1.99"])("hc %s (same minor, not the tested one) -> warn naming both versions, not fail", (v) => {
    const { checks } = runDoctorChecks(makeDeps({ exec: hcExec(() => `hc ${v}\n`) }));
    const hcCheck = checks.find((c) => c.name === "hc");
    expect(hcCheck?.status).toBe("warn");
    expect(hcCheck?.message).toContain(v);
    expect(hcCheck?.reason).toContain(v);
    expect(hcCheck?.reason).toContain("0.1.16, 0.1.17, 0.1.18 and 0.1.22");
  });

  it.each(["0.2.0", "0.2.16", "1.1.16", "0.1.16-rc1"])("hc %s -> fail: another minor, another major or a malformed version", (v) => {
    const hcCheck = runDoctorChecks(makeDeps({ exec: hcExec(() => `hc ${v}\n`) })).checks.find((c) => c.name === "hc");
    expect(hcCheck?.status).toBe("fail");
    expect(hcCheck?.reason).toContain(v);
  });

  it("hc of a version below the floor -> fail naming both versions", () => {
    const { checks } = runDoctorChecks(makeDeps({ exec: hcExec(() => "hc 0.1.14\n") }));
    const hcCheck = checks.find((c) => c.name === "hc");
    expect(hcCheck?.status).toBe("fail");
    expect(hcCheck?.message).toContain("not a version OpenRig accepts");
    expect(hcCheck?.reason).toContain("0.1.14");
    expect(hcCheck?.reason).toContain(HC_TESTED_VERSION);
  });

  it("hc version output that cannot be read -> fail, not a pass", () => {
    const { checks } = runDoctorChecks(makeDeps({ exec: hcExec(() => "usage: hc\n") }));
    expect(checks.find((c) => c.name === "hc")?.status).toBe("fail");
  });

  it("hc missing -> fail with guidance", () => {
    const { checks } = runDoctorChecks(makeDeps({ exec: hcExec(() => { throw new Error("not found"); }) }));
    const hcCheck = checks.find((c) => c.name === "hc");
    expect(hcCheck?.status).toBe("fail");
    expect(hcCheck?.fix).toContain("Install hc");
  });

  it("there is no tmux check, no tmux mouse check, and no tmux command run", () => {
    const seen: string[] = [];
    const exec = hcExec(() => `hc ${HC_TESTED_VERSION}\n`);
    for (const platform of ["darwin", "linux"] as const) {
      const { checks } = runDoctorChecks(makeDeps({ platform, exec: (cmd) => { seen.push(cmd); return exec(cmd); } }));
      expect(checks.some((c) => c.name === "tmux" || c.name === "tmux_mouse")).toBe(false);
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((cmd) => cmd.startsWith("tmux"))).toBe(false);
  });

  describe("the running core", () => {
    const core = async (readHcHello: () => Promise<HcHelloOutcome>, over: Partial<DoctorDeps> = {}) => {
      const { asyncChecks } = runDoctorChecks(makeDeps({ exec: hcExec(() => `hc ${HC_TESTED_VERSION}\n`), readHcHello, ...over }));
      return (await Promise.all(asyncChecks)).find((c) => c.name === "hc_core");
    };

    it("pass on the pinned version and this generation", async () => {
      const check = await core(() => Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: HC_TESTED_VERSION }));
      expect(check).toMatchObject({ status: "pass" });
      expect(check?.message).toContain(HC_TESTED_VERSION);
    });

    it("fail on another protocol generation, whether the core refuses or answers", async () => {
      const answers: HcHelloOutcome[] = [
        { kind: "hello", generation: HC_GENERATION + 1, version: HC_TESTED_VERSION },
        { kind: "refused", refusal: "unsupported_generation", detail: "this core speaks generation 2" },
      ];
      for (const answer of answers) {
        const check = await core(() => Promise.resolve(answer));
        expect(check?.status, answer.kind).toBe("fail");
        expect(check?.message, answer.kind).toContain("protocol generation");
      }
    });

    it.each(["0.1.15", "0.1.19", "0.1.99"])("warn, naming both versions, on a core of hc %s (same minor, not the tested one)", async (v) => {
      const check = await core(() => Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: v }));
      expect(check?.status).toBe("warn");
      expect(check?.message).toContain(v);
      expect(check?.reason).toContain(v);
      expect(check?.reason).toContain("0.1.16, 0.1.17, 0.1.18 and 0.1.22");
    });

    it.each(["0.2.0", "0.2.16", "1.1.16", "0.1.16-rc1"])("fail on a core of hc %s", async (v) => {
      const check = await core(() => Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: v }));
      expect(check?.status).toBe("fail");
      expect(check?.reason).toContain(v);
    });

    it("fail on a core of another version", async () => {
      const check = await core(() => Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: "0.1.14" }));
      expect(check?.status).toBe("fail");
      expect(check?.reason).toContain("0.1.14");
    });

    it("fail on a core that does not answer", async () => {
      expect((await core(() => Promise.resolve({ kind: "unreadable", detail: "no reply to hello in 3000 ms" })))?.status).toBe("fail");
    });

    it("pass, with a note, when no core runs: a doctor run starts none", async () => {
      const check = await core(() => Promise.resolve({ kind: "no_core", detail: "no hc core at /x (ENOENT)" }));
      expect(check?.status).toBe("pass");
      expect(check?.message).toContain("No hc core running");
    });

    // workspaces-o9o.165: the daemon refuses a core at its socket whose id is not the one this instance's state dir names; doctor says so.
    describe("this instance's core (core.json)", () => {
      const ID = "ab".repeat(16);
      const OTHER = "cd".repeat(16);
      const FILE = "/x/h/.local/state/herdr-core/default/core.json";
      const answering = (coreId?: string) => (): Promise<HcHelloOutcome> => Promise.resolve({ kind: "hello", generation: HC_GENERATION, version: HC_TESTED_VERSION, ...(coreId ? { coreId } : {}) });

      it("fails when the core answering is not the one this instance's state dir names, naming both ids and the file", async () => {
        const check = await core(answering(OTHER), { thisInstanceCore: () => ({ kind: "id", id: ID, file: FILE }) });
        expect(check).toMatchObject({ status: "fail" });
        expect(check?.message).toContain("not this instance's core");
        expect(check?.reason).toContain(ID);
        expect(check?.reason).toContain(OTHER);
        expect(check?.reason).toContain(FILE);
        expect(check?.fix).toContain("rig doctor");
      });

      it("fails when this instance's core.json cannot be read", async () => {
        const check = await core(answering(ID), { thisInstanceCore: () => ({ kind: "unreadable", file: FILE, detail: "not JSON" }) });
        expect(check).toMatchObject({ status: "fail" });
        expect(check?.reason).toContain(FILE);
      });

      it("passes when the ids match, and when the state dir names none", async () => {
        expect(await core(answering(ID), { thisInstanceCore: () => ({ kind: "id", id: ID, file: FILE }) })).toMatchObject({ status: "pass" });
        expect(await core(answering(OTHER), { thisInstanceCore: () => ({ kind: "none", file: FILE }) })).toMatchObject({ status: "pass" });
        expect(await core(answering(), { thisInstanceCore: () => ({ kind: "none", file: FILE }) })).toMatchObject({ status: "pass" });
      });

      // workspaces-87f (CoS ruling, refining o9o.165 F4): once core.json names an id, a core that sends none is refused by the daemon,
      // so doctor fails it too, naming the file and the id.
      it("fails when the core reports no id but this instance's state dir names one, naming the file and the id", async () => {
        const check = await core(answering(), { thisInstanceCore: () => ({ kind: "id", id: ID, file: FILE }) });
        expect(check).toMatchObject({ status: "fail" });
        expect(check?.message).toContain("does not report its id");
        expect(`${check?.message} ${check?.reason}`).toContain(FILE);
        expect(`${check?.message} ${check?.reason}`).toContain(ID);
      });

      it("fails on an unreadable core.json even when the core reports no id", async () => {
        expect(await core(answering(), { thisInstanceCore: () => ({ kind: "unreadable", file: FILE, detail: "a symbolic link" }) })).toMatchObject({ status: "fail" });
      });
    });

    it("is not asked when hc itself is missing or the wrong version", async () => {
      const readHcHello = vi.fn((): Promise<HcHelloOutcome> => Promise.resolve({ kind: "no_core", detail: "x" }));
      const { asyncChecks } = runDoctorChecks(makeDeps({ exec: hcExec(() => "hc 0.1.14\n"), readHcHello }));
      expect((await Promise.all(asyncChecks)).some((c) => c.name === "hc_core")).toBe(false);
      expect(readHcHello).not.toHaveBeenCalled();
    });
  });

  it("runs no cmux command and reports no cmux check (cmux was removed); positive control: the hc probe still ran", async () => {
    const seen: string[] = [];
    const urls: string[] = [];
    const deps = makeDeps({
      exec: (cmd: string) => { seen.push(cmd); return cmd === "hc --version" ? "hc 0.1.16\n" : ""; },
      checkPort: () => Promise.resolve(false),
      fetch: (url: string) => { urls.push(url); return Promise.resolve({ ok: true, json: () => Promise.resolve({}) }); },
    });
    const { checks, asyncChecks } = runDoctorChecks(deps);
    const all = [...checks, ...(await Promise.all(asyncChecks))];

    expect(seen).toContain("hc --version");
    expect(seen.filter((c) => /cmux/i.test(c))).toEqual([]);
    expect(urls.filter((u) => /cmux/i.test(u))).toEqual([]);
    expect(all.filter((c) => /cmux/i.test(c.name))).toEqual([]);
  });

  it.each([
    ["v20.20.2", "fail"],
    ["v22.22.1", "pass"],
    ["v23.11.1", "fail"],
    ["v24.21.0", "pass"],
    ["v25.8.0", "fail"],
    ["v26.1.0", "pass"],   // workspaces-o9o.121: Node 26 is supported
    ["v28.0.0", "warn"],   // an even major ABOVE the supported range stays untested
  ] as const)("Node %s → node_version %s", (version, status) => {
    const saved = process.version;
    Object.defineProperty(process, "version", { value: version, writable: true });
    try {
      const { checks } = runDoctorChecks(makeDeps());
      const nodeCheck = checks.find((c) => c.name === "node_version");
      expect(nodeCheck?.status).toBe(status);
      if (status !== "pass") expect(nodeCheck?.message).toContain(status === "warn" ? "untested" : "not supported");
      if (status === "fail") expect(nodeCheck?.fix).toContain("Node 22, 24 or 26");
    } finally {
      Object.defineProperty(process, "version", { value: saved, writable: true });
    }
  });

  // The check reads process.version, so the rows pin it: a runner on an unsupported major (e.g. Node 20 or an odd release) would
  // otherwise turn a "passes" row into a "fail"/"warn". Node 22, 24 and 26 are supported (workspaces-o9o.121).
  function withNodeVersion<T>(version: string, run: () => T): T {
    const original = Object.getOwnPropertyDescriptor(process, "version")!;
    Object.defineProperty(process, "version", { value: version, configurable: true });
    try { return run(); } finally { Object.defineProperty(process, "version", original); }
  }

  it("Node version check passes on a supported Node (22)", () => {
    const { checks } = withNodeVersion("v22.12.0", () => runDoctorChecks(makeDeps()));
    expect(checks.find((c) => c.name === "node_version")).toMatchObject({ status: "pass", message: "Node v22.12.0" });
  });

  it("Node version check passes on Node 26 (now a supported even LTS) (workspaces-o9o.121)", () => {
    const { checks } = withNodeVersion("v26.9.0", () => runDoctorChecks(makeDeps()));
    expect(checks.find((c) => c.name === "node_version")).toMatchObject({ status: "pass", message: "Node v26.9.0" });
  });

  it("writable_home missing -> fail with guidance", () => {
    const deps = makeDeps({
      checkWritable: () => {
        throw new Error("permission denied");
      },
    });
    const { checks } = runDoctorChecks(deps);
    const writableCheck = checks.find((c) => c.name === "writable_home");
    expect(writableCheck?.status).toBe("fail");
    expect(writableCheck?.message).toContain("Cannot write");
    expect(writableCheck?.fix).toContain("permissions");
  });

  it("port available -> pass", async () => {
    const deps = makeDeps({ checkPort: () => Promise.resolve(true) });
    const { portCheck } = runDoctorChecks(deps);
    const result = await portCheck;
    expect(result.status).toBe("pass");
  });

  it("port blocked by non-daemon process -> fail with guidance", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => Promise.reject(new Error("refused")));
    try {
      const deps = makeDeps({ checkPort: () => Promise.resolve(false), configStore: configuredStore(defaultConfig) });
      const { portCheck } = runDoctorChecks(deps);
      const result = await portCheck;
      expect(result.status).toBe("fail");
      expect(result.reason).toContain("port");
      expect(result.fix).toContain("7433");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // workspaces-o9o.181: the hermetic fixture home is not the default home, and this store names no port (it holds only the built-in
  // 127.0.0.1:7433). An occupied port there is not this home's daemon, and doctor must not probe it to find out whose it is.
  it("o9o.181: port in use, and this non-default home names no daemon -> fail with the reason, and no health probe", async () => {
    const fetch = vi.fn<(url: string) => Promise<{ ok: boolean }>>(() => Promise.resolve({ ok: true }));
    const deps = makeDeps({ checkPort: () => Promise.resolve(false), fetch, configStore: stubConfigStore(defaultConfig) });
    const { portCheck } = runDoctorChecks(deps);
    const result = await portCheck;
    expect(result.status).toBe("fail");
    expect(result.reason).toContain("names no daemon of its own");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("port in use by OpenRig daemon -> pass", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => Promise.resolve({ ok: true })) as unknown as typeof fetch;
    try {
      const deps = makeDeps({ checkPort: () => Promise.resolve(false), configStore: configuredStore(defaultConfig) });
      const { portCheck } = runDoctorChecks(deps);
      const result = await portCheck;
      expect(result.status).toBe("pass");
      expect(result.message).toContain("OpenRig daemon");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("rig doctor", () => {
  async function captureLogs(fn: () => Promise<unknown>): Promise<{ logs: string[]; exitCode: number | undefined }> {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally {
      console.log = origLog;
      console.error = origErr;
    }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    return { logs, exitCode };
  }

  it("--json produces structured output", async () => {
    const deps = makeDeps();
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n")) as { healthy: boolean; checks: Array<{ name: string; status: string }> };
    expect(parsed.healthy).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(parsed.checks.length).toBeGreaterThan(0);
  });

  it("--json exits non-zero when writable state paths fail", async () => {
    const deps = makeDeps({
      checkWritable: () => {
        throw new Error("permission denied");
      },
    });
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n")) as { healthy: boolean; checks: Array<{ name: string; status: string }> };
    const writableCheck = parsed.checks.find((check) => check.name === "writable_home");
    expect(parsed.healthy).toBe(false);
    expect(writableCheck?.status).toBe("fail");
    expect(exitCode).toBe(1);
  });

  it("a missing daemon or UI dist prints the reinstall the docs give, under umask 022, with scripts/install.sh as the fallback (workspaces-ix8)", async () => {
    const deps = makeDeps({ exists: () => false });
    const program = new Command();
    program.addCommand(doctorCommand(deps));
    const { logs } = await captureLogs(() => program.parseAsync(["node", "rig", "doctor"]));
    const printed = logs.join("\n").split("\n");
    for (const name of ["daemon_dist", "ui_dist"]) {
      const at = printed.findIndex((l) => l.includes(`] ${name}:`));
      expect(at, name).toBeGreaterThanOrEqual(0);
      const fix = printed.slice(at + 1).find((l) => l.trim().startsWith("Fix:"));
      expect(fix, name).toContain("(umask 022 && npm install -g @openrig/cli)");
      expect(fix, name).toContain("scripts/install.sh");
    }
    const all = logs.join("\n");
    expect(all.match(/npm install -g @openrig\/cli/g)?.length).toBe(all.match(/umask 022 && npm install -g @openrig\/cli/g)?.length);
  });

  it("wired via createProgram", () => {
    const program = createProgram();
    const doctorCmd = program.commands.find((c) => c.name() === "doctor");
    expect(doctorCmd).toBeDefined();
  });

  // ===================================================================
  // SLICE-05 item-4 (D4b) — doctor hardcoded-target RED.
  // runDoctorChecks probes 127.0.0.1:DEFAULT_PORT(7433) for port/health and
  // consults configStore.resolve() ONLY for writable paths — so a healthy daemon
  // on a NON-default configured port is invisible to these checks (deterministic
  // false-negative). RED pins that the checks TARGET the configured daemon port;
  // default-port config is preserved.
  // ===================================================================
  it("Slice-05 D4b RED: doctor port/health must target the CONFIGURED host+port, not hardcoded 127.0.0.1:7433", async () => {
    const checkPortArgs: unknown[] = [];
    const fetchUrls: string[] = [];
    const deps = makeDeps({
      configStore: stubConfigStore({ ...defaultConfig, daemon: { port: 8999, host: "10.0.0.5" } }),
      // Widened test double (test-only): capture ALL args so we can prove the configured
      // HOST is passed, not only the port. Cast to the current (port)-only dep type.
      checkPort: ((...args: unknown[]) => {
        checkPortArgs.push(...args);
        return Promise.resolve(false); // in use = a daemon is there
      }) as unknown as (port: number) => Promise<boolean>,
      fetch: (url: string) => {
        fetchUrls.push(url);
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ available: true }) });
      },
    });
    const { portCheck, asyncChecks } = runDoctorChecks(deps);
    await portCheck;
    await Promise.all(asyncChecks ?? []);
    // checkPort must receive BOTH the configured port AND the configured host.
    expect(checkPortArgs).toContain(8999); // <-- RED: currently 7433
    expect(checkPortArgs).toContain("10.0.0.5"); // <-- RED: host is never passed to checkPort today
    // fetch must hit the configured host:port for healthz.
    expect(fetchUrls.some((u) => u.includes("http://10.0.0.5:8999/healthz"))).toBe(true); // <-- RED
    // and NO hardcoded default target anywhere.
    expect(fetchUrls.some((u) => u.includes("127.0.0.1:7433"))).toBe(false); // <-- RED
  });

  it("Slice-05 D4b preserve (GREEN): default-port config still targets 7433", async () => {
    const portArgs: number[] = [];
    const deps = makeDeps({ checkPort: (port: number) => { portArgs.push(port); return Promise.resolve(true); } });
    const { portCheck } = runDoctorChecks(deps);
    await portCheck;
    expect(portArgs).toContain(7433);
  });
});
