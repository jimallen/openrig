import { afterEach, describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHcSocket } from "../src/adapters/hc-client.js";
import {
  createHcScratchRegistry, findLeakedHcScratch, HC_SCRATCH_REGISTRY_ENV, HC_SCRATCH_REGISTRY_OWNER_ENV, ownsHcScratchRegistry,
  registerHcScratchRoot,
} from "../../../test/hc-scratch-tripwire.js";
import { teardown as globalTeardown } from "../../../test/hermetic-env.global.js";
import { mkHcTestRoot, startHcScratch } from "./helpers/hc-scratch.js";
import { must } from "./helpers/must.js";

/** A program that exits non-zero: `false` lives in /usr/bin on macOS (no /bin/false there) and in both on Linux. */
const FALSE_BIN = ["/usr/bin/false", "/bin/false"].find((p) => existsSync(p)) ?? "/usr/bin/false";

// hc cutover W8: the harness consumers of the hc cutover.
//
//  A. test/hermetic-env.setup.ts scrubs HC_* and XDG_RUNTIME_DIR. Inside a seat the env names the seat's own core, and a
//     default `new HcClient()` follows it (hc-client.ts resolveHcSocket: HC_SOCKET, then HC_SESSION under
//     XDG_RUNTIME_DIR, then the state dir). The hygiene rows assert what a test file sees AFTER the setup ran; the child
//     row proves the setup does it by running this file's hygiene rows in a vitest whose own env is poisoned.
//  B. test/hermetic-env.global.ts teardown fails the run when a private hc core root made by hc-scratch is left behind
//     (test/hc-scratch-tripwire.ts). "This run's" is a registry the run's setup makes and startHcScratch writes to (W20);
//     the unit rows pin that, the child rows run a real vitest whose probe leaves a registered root behind and expect the
//     run to fail.
//
// Poison values point at paths that do not exist and are never connected to: nothing here reaches a real core.

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = join(HERE, "..");
const POISON_DIR = "/nonexistent-hc-poison";
const POISON_ENV = {
  HC_SOCKET: `${POISON_DIR}/core.sock`,
  HC_SESSION: "ambient-poison",
  HC_SCOPE: "ambient-poison-scope",
  HC_TERMINAL_ID: "t-ambient-poison",
  HC_TERMINAL_SOCKET: `${POISON_DIR}/terminal.sock`,
  HC_FUTURE_SELECTOR: "ambient-poison",
  XDG_RUNTIME_DIR: `${POISON_DIR}/run`,
};

/** A real vitest of this package: this file's rows named by `testNamePattern`, or (null) the tripwire probe, which lives outside the
 *  suite's collection in hc-tripwire-probe.opt-in.ts and runs through vitest.opt-in.config.ts. */
function childVitest(testNamePattern: string | null, extraEnv: Record<string, string | undefined>) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !Object.hasOwn(extraEnv, key)));
  Object.assign(env, Object.fromEntries(Object.entries(extraEnv).filter(([, value]) => value !== undefined)));
  const vitestBin = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
  const args = testNamePattern === null
    ? ["run", "-c", "vitest.opt-in.config.ts", "test/hc-tripwire-probe.opt-in.ts"]
    : ["run", "test/hc-hermetic-harness.test.ts", "-t", testNamePattern];
  return spawnSync(process.execPath, [vitestBin, ...args], { cwd: DAEMON_ROOT, env, encoding: "utf8", timeout: 150_000 });
}

describe("hc env hygiene (in process)", () => {
  it("no HC_-prefixed variable survives the setup", () => {
    expect(Object.keys(process.env).filter((k) => k.startsWith("HC_"))).toEqual([]);
  });

  it("XDG_RUNTIME_DIR is gone, so no socket can come from the host's runtime dir", () => {
    expect(process.env["XDG_RUNTIME_DIR"]).toBeUndefined();
  });

  it("a default HcClient would resolve to a socket inside the fixture user home, never a poison or host path", () => {
    const socket = resolveHcSocket(process.env);
    const openrigHome = process.env["OPENRIG_HOME"];
    if (openrigHome === undefined) throw new Error("fixture OPENRIG_HOME is missing");
    const fixtureUserHome = `${openrigHome}-user-home`;
    // Inside the fixture user home, unless that layout would put the socket over the platform's 103-byte limit (macOS temp folders):
    // then the setup file's short `.oh-` state dir in the same temp folder (restated here, not imported from the setup).
    const inHome = join(fixtureUserHome, ".local", "state", "herdr-core", "default", "default.sock");
    if (Buffer.byteLength(inHome) <= 103) expect(socket.startsWith(`${fixtureUserHome}/`)).toBe(true);
    else expect(socket.startsWith(`${dirname(fixtureUserHome)}/.oh-`)).toBe(true);
    expect(socket.startsWith(POISON_DIR)).toBe(false);
    expect(socket).toContain("/herdr-core/default/");
  });
});

describe("hc seat poison: the setup neutralises a seat's ambient core env", () => {
  it("a vitest started with HC_* and XDG_RUNTIME_DIR naming a core passes the hygiene rows", () => {
    const child = childVitest("hc env hygiene", POISON_ENV);
    const output = `${child.stdout}\n${child.stderr}`;
    expect(output).toMatch(/3 passed/);
    expect(child.status, output).toBe(0);
  }, 180_000);
});

describe("the real-Codex opt-in still scrubs the core's socket (security review F8)", () => {
  it("OPENRIG_E2E_REAL_CODEX=1 with a real-looking HOME and HC_* and XDG_RUNTIME_DIR naming a core passes the same hygiene rows", () => {
    // This worker's own setup already scrubbed its env, and a child inherits that. So the child gets a stand-in for the developer's
    // real HOME and loses everything this worker's setup set, as a developer's shell would not have it: only the child's own
    // setup can then keep its socket away from the stand-in's `.local/state` (the row that names a socket under the fixture home).
    const standIn = mkdtempSync(join(tmpdir(), "hc-real-home-"));
    try {
      const child = childVitest("hc env hygiene", {
        ...POISON_ENV, OPENRIG_E2E_REAL_CODEX: "1", HOME: standIn,
        XDG_STATE_HOME: undefined, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, XDG_CACHE_HOME: undefined, OPENRIG_HOME: undefined,
      });
      const output = `${child.stdout}\n${child.stderr}`;
      expect(output).toMatch(/3 passed/);
      expect(child.status, output).toBe(0);
    } finally {
      rmSync(standIn, { recursive: true, force: true });
    }
  }, 180_000);
});

describe("hc scratch tripwire: the run's registry (unit)", () => {
  const dirs: string[] = [];
  const fresh = (prefix: string): string => { const d = mkHcTestRoot(prefix); dirs.push(d); return d; };
  const registryEnv = (): { env: Record<string, string | undefined>; registry: string } => {
    const env: Record<string, string | undefined> = {};
    const registry = createHcScratchRegistry(env, fresh("tripwire-tmp-"));
    return { env, registry };
  };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it("a registered root that is still on disk is leaked, with the test that asked for it", () => {
    const { env, registry } = registryEnv();
    const root = join(fresh("tripwire-base-"), "hcs-abc123");
    mkdirSync(root);
    registerHcScratchRoot(root, "test/some-file.test.ts", env);
    expect(findLeakedHcScratch(registry)).toEqual([{ root, test: "test/some-file.test.ts" }]);
  });

  it("a registered root that cleanup removed is not leaked (positive control: its entry is in the registry)", () => {
    const { env, registry } = registryEnv();
    const root = join(fresh("tripwire-base-"), "hcs-abc123");
    mkdirSync(root);
    registerHcScratchRoot(root, undefined, env);
    expect(readdirSync(registry)).toEqual(["hcs-abc123"]);
    rmSync(root, { recursive: true, force: true });
    expect(findLeakedHcScratch(registry)).toEqual([]);
  });

  it("an hcs- directory nobody registered is not this run's, however fresh (a concurrent run's live root)", () => {
    const { env, registry } = registryEnv();
    const base = fresh("tripwire-base-");
    mkdirSync(join(base, "hcs-mine11"));
    mkdirSync(join(base, "hcs-theirs"));
    registerHcScratchRoot(join(base, "hcs-mine11"), undefined, env);
    expect(findLeakedHcScratch(registry).map((l) => l.root)).toEqual([join(base, "hcs-mine11")]);
  });

  it("registering without a registry is a no-op (a bare vitest of one file has no global setup)", () => {
    const base = fresh("tripwire-base-");
    mkdirSync(join(base, "hcs-abc123"));
    expect(() => { registerHcScratchRoot(join(base, "hcs-abc123"), "x", {}); }).not.toThrow();
    expect(() => { registerHcScratchRoot(join(base, "hcs-abc123"), "x", { [HC_SCRATCH_REGISTRY_ENV]: join(base, "no-such-registry") }); }).not.toThrow();
    expect(readdirSync(base)).toEqual(["hcs-abc123"]);
  });

  it("only the process that made the registry owns it", () => {
    const { env } = registryEnv();
    expect(ownsHcScratchRegistry(env)).toBe(true);
    expect(ownsHcScratchRegistry(env, process.pid + 1)).toBe(false);
    expect(ownsHcScratchRegistry({ ...env, [HC_SCRATCH_REGISTRY_OWNER_ENV]: String(process.pid + 1) })).toBe(false);
    expect(ownsHcScratchRegistry({})).toBe(false);
  });

  it("an entry that names no root throws: a registry that cannot be read must not report clean", () => {
    const { registry } = registryEnv();
    writeFileSync(join(registry, "hcs-bad000"), JSON.stringify({ test: "x" }));
    expect(() => findLeakedHcScratch(registry)).toThrow(/names no root/);
  });

  it("an hc that cannot be run at all is reported as such, not as a crash on its missing stderr (the root is gone)", () => {
    const base = fresh("tripwire-base-");
    expect(() => startHcScratch({ baseDir: base, hcBin: join(base, "no-such-hc"), baseEnv: { PATH: process.env["PATH"] } })).toThrow(/could not run \(.*ENOENT/);
    expect(readdirSync(base)).toEqual([]);
  });

  it("startHcScratch registers its root before anything can fail (hc absent: the start fails, the root is gone, the entry stays)", () => {
    expect(HC_SCRATCH_REGISTRY_ENV).toBe("OPENRIG_TEST_HC_SCRATCH_REGISTRY");
    expect(HC_SCRATCH_REGISTRY_OWNER_ENV).toBe("OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER");
    const { env, registry } = registryEnv();
    const base = fresh("tripwire-base-");
    const saved = process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"];
    process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"] = env[HC_SCRATCH_REGISTRY_ENV];
    try {
      expect(() => startHcScratch({ baseDir: base, hcBin: FALSE_BIN, baseEnv: { PATH: process.env["PATH"] } })).toThrow(/exited/);
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"]; else process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"] = saved;
    }
    const entries = readdirSync(registry);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^hcs-/);
    expect((JSON.parse(readFileSync(join(registry, must(entries[0])), "utf8")) as { test?: string }).test, "the entry names the test file that asked").toMatch(/hc-hermetic-harness\.test\.ts$/);
    expect(readdirSync(base)).toEqual([]);
    expect(findLeakedHcScratch(registry)).toEqual([]);
  });

  // fixture-home-cleanup.test.ts calls teardown() inside a worker. The worker inherits the main process's registry
  // variables; it must neither read the registry (the run's other workers have live cores in it) nor remove it.
  it("teardown() in a process that does not own the registry leaves the registry and every root in it alone", () => {
    const { env, registry } = registryEnv();
    const root = join(fresh("tripwire-base-"), "hcs-live11");
    mkdirSync(root);
    registerHcScratchRoot(root, "other-worker.test.ts", env);
    const saved = { r: process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"], o: process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"] };
    process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"] = registry;
    process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"] = String(process.pid + 1);
    try {
      expect(() => { globalTeardown(); }).not.toThrow();
      expect(existsSync(registry), "the owner's registry survived").toBe(true);
      expect(existsSync(root)).toBe(true);
      expect(process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"]).toBe(registry);
    } finally {
      if (saved.r === undefined) delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"]; else process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"] = saved.r;
      if (saved.o === undefined) delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"]; else process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"] = saved.o;
    }
  });
});

// scripts/run-scenarios.mjs builds a hermetic scaffold outside any vitest run, which loads hc-scratch.ts. Importing vitest there
// throws ("Vitest failed to access its internal state"): the first W20 revision did, and run-scenarios-flag-refusal and two
// orphan-reaper rows failed in the full run for it.
describe("hc-scratch.ts and the scaffold load outside vitest", () => {
  it.each(["helpers/hc-scratch.ts", "helpers/hermetic-env.ts"])("%s imports in a plain node process", (file) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "-e", `import(${JSON.stringify(join(HERE, file))}).then(() => console.log("loaded"))`], { cwd: DAEMON_ROOT, encoding: "utf8", timeout: 60_000 });
    expect(`${r.stdout}${r.stderr}`).toContain("loaded");
    expect(r.status).toBe(0);
  }, 90_000);
});

describe("hc scratch tripwire: the run fails (real vitest)", () => {
  const run = (cleans: boolean) => {
    const base = mkdtempSync(join(tmpdir(), "tripwire-run-"));
    try {
      const child = childVitest(null, {
        OPENRIG_HC_TRIPWIRE_PROBE_BASE: base,
        OPENRIG_HC_TRIPWIRE_PROBE_CLEANS: cleans ? "1" : "0",
      });
      return { child, output: `${child.stdout}\n${child.stderr}`, left: existsSync(join(base, "hcs-probe1")) };
    } finally { rmSync(base, { recursive: true, force: true }); }
  };

  it("a test file that leaves an hcs- root behind turns the run red and names the root", () => {
    const { child, output, left } = run(false);
    expect(left).toBe(true); // the probe really left it (positive control for the next two lines)
    expect(output).toContain("hcs-probe1");
    expect(output).toContain("left behind by this run");
    expect(output, "the report names the test file that asked for the root").toContain("hc-tripwire-probe.opt-in.ts probe");
    expect(child.status, output).not.toBe(0);
  }, 180_000);

  // workspaces-o9o.150 (verify-qa2 review): a run whose own registry cannot be read is not a clean run. The scan throws
  // (ENOENT); vitest 4 only logs a teardown throw, so the teardown must set the exit code for that failure too (fail closed).
  it("a run whose own hc registry cannot be read fails closed, naming the error", () => {
    const base = mkdtempSync(join(tmpdir(), "tripwire-run-"));
    try {
      const child = childVitest(null, {
        OPENRIG_HC_TRIPWIRE_PROBE_BASE: base, OPENRIG_HC_TRIPWIRE_PROBE_CLEANS: "1", OPENRIG_HC_TRIPWIRE_PROBE_BREAK_REGISTRY: "1",
      });
      const output = `${child.stdout}\n${child.stderr}`;
      expect(output).toMatch(/1 passed/); // the probe itself ran green: only the teardown can fail this run
      expect(output).toContain("ENOENT");
      expect(child.status, output).not.toBe(0);
    } finally { rmSync(base, { recursive: true, force: true }); }
  }, 180_000);

  it("the same probe that cleans up after itself leaves the run green", () => {
    const { child, output, left } = run(true);
    expect(left).toBe(false);
    expect(output).toMatch(/1 passed/);
    expect(child.status, output).toBe(0);
  }, 180_000);
});
