// OF-80: the hermetic setup (test/hermetic-env.setup.ts) creates a fixture OPENRIG_HOME and
// a `-user-home` sibling per test process. Consequence pinned here: a suite run must not
// leave `.openrig-test-fixture-home-*` directories behind in the temp dir (a long-lived
// build host accumulated ~467,000 of them). Observed end to end: a nested vitest run with a
// private TMPDIR, once with a passing test and once with a failing one.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { HC_SCRATCH_REGISTRY_ENV, HC_SCRATCH_REGISTRY_OWNER_ENV } from "../../../test/hc-scratch-tripwire.js";
import { teardown as globalTeardown } from "../../../test/hermetic-env.global.js";

const SETUP = path.resolve(__dirname, "../../../test/hermetic-env.setup.ts");
const RELAUNCH = path.resolve(__dirname, "../../../test/hermetic-relaunch.ts");
const CLI_SETUP = path.resolve(__dirname, "../../cli/test/hermetic-env.setup.ts");
const GLOBAL_SETUP = path.resolve(__dirname, "../../../test/hermetic-env.global.ts");
const VITEST_BIN = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const PREFIX = ".openrig-test-fixture-home-";

// The probe records the OPENRIG_HOME it was handed (positive control that a fixture home
// existed during the run), then passes or throws.
const probe = (outcome: "pass" | "fail") =>
  `import fs from "node:fs";\n` +
  `test("probe", () => {\n` +
  `  fs.writeFileSync("home-seen", process.env.OPENRIG_HOME ?? "");\n` +
  (outcome === "fail" ? `  throw new Error("deliberate");\n` : "") +
  `});\n`;

// `skippedFile` adds a second file whose tests are all skipped: vitest never runs hooks for it, so the
// setup's own afterAll cannot remove the fixture home that file's worker created (OF-82).
// `globalSetup` wires the run the way the package vitest configs do.
function nestedRun(outcome: "pass" | "fail", opts: { skippedFile?: boolean; globalSetup?: boolean; outerRegistry?: string; setup?: string; identityProbe?: boolean } = {}): { leftovers: string[]; homeSeen: string; status: number | null; identitySeen: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "of80-nested-"));
  const nestedTmp = path.join(root, "tmp");
  fs.mkdirSync(nestedTmp);
  try {
    fs.writeFileSync(path.join(root, "vitest.config.mjs"),
      `import ${JSON.stringify(RELAUNCH)};\nexport default { test: { globals: true, ${opts.globalSetup ? `globalSetup: [${JSON.stringify(GLOBAL_SETUP)}], ` : ""}setupFiles: [${JSON.stringify(opts.setup ?? SETUP)}], include: ["*.test.mjs"] } };\n`);
    fs.writeFileSync(path.join(root, "probe.test.mjs"), probe(outcome) + (opts.identityProbe ? `test("identity", () => { fs.writeFileSync("identity-seen", JSON.stringify([process.env.OPENRIG_SEAT_CREDENTIAL ?? null, process.env.OPENRIG_IDENTITY_FUTURE ?? null, process.env.RIGGED_IDENTITY_FUTURE ?? null, process.env.UNRELATED_SENTINEL, process.env.OPENRIG_TEST_SENTINEL, process.env.OPENRIG_HC_TRIPWIRE_PROBE_BASE])); });\n` : ""));
    if (opts.skippedFile) fs.writeFileSync(path.join(root, "skipped.test.mjs"), `describe.skip("all skipped", () => { test("never runs", () => {}); });\n`);
    const r = spawnSync(process.execPath, [VITEST_BIN, "run", "--root", root, "--config", path.join(root, "vitest.config.mjs")], {
      cwd: root,
      env: { ...process.env, TMPDIR: nestedTmp, OPENRIG_HOME: "", OPENRIG_TEST_FIXTURE_REGISTRY: opts.outerRegistry ?? "", OPENRIG_TEST_FIXTURE_REGISTRY_OWNER: opts.outerRegistry ? "1" : "", ...(opts.identityProbe ? { OPENRIG_SEAT_CREDENTIAL: "synthetic", OPENRIG_IDENTITY_FUTURE: "synthetic", RIGGED_IDENTITY_FUTURE: "synthetic", UNRELATED_SENTINEL: "kept", OPENRIG_TEST_SENTINEL: "kept", OPENRIG_HC_TRIPWIRE_PROBE_BASE: "kept" } : {}) },
      encoding: "utf8",
    });
    const seenPath = path.join(root, "home-seen");
    return {
      leftovers: fs.readdirSync(nestedTmp).filter((n) => n.startsWith(".openrig-test-fixture-")),
      homeSeen: fs.existsSync(seenPath) ? fs.readFileSync(seenPath, "utf8") : "",
      status: r.status,
      identitySeen: fs.existsSync(path.join(root, "identity-seen")) ? fs.readFileSync(path.join(root, "identity-seen"), "utf8") : "",
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Each row below runs a whole nested vitest as a child process and waits for it to exit (spawnSync), which
// has taken longer than the 20 s default on a heavily loaded host. The nested run ends by itself; the
// ceiling only bounds a genuine hang.
describe("hermetic setup fixture-home cleanup (OF-80)", { timeout: 180_000 }, () => {
  it.each([["shared", SETUP], ["CLI", CLI_SETUP]])("%s setup clears inherited identity before tests", (_name, setup) => {
    const r = nestedRun("pass", { setup, identityProbe: true });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.identitySeen)).toEqual([null, null, null, "kept", "kept", "kept"]);
  });
  it("leaves no fixture home behind after a passing run", () => {
    const r = nestedRun("pass");
    expect(r.homeSeen, "positive control: the nested run was given a fixture home").toContain(PREFIX);
    expect(r.status).toBe(0);
    expect(r.leftovers).toEqual([]);
  });
  it("leaves no fixture home behind after a failing run", () => {
    const r = nestedRun("fail");
    expect(r.homeSeen, "positive control: the nested run was given a fixture home").toContain(PREFIX);
    expect(r.status).not.toBe(0);
    expect(r.leftovers).toEqual([]);
  });

  // OF-82. vitest runs no hooks for a file whose tests are all skipped, so the setup's afterAll never
  // removes that worker's fixture home. The control pins that premise: without the run-level
  // globalSetup the skipped file leaves its home and its `-user-home` sibling behind.
  it("control: without the globalSetup, a fully skipped file leaves its fixture home behind", () => {
    const r = nestedRun("pass", { skippedFile: true });
    expect(r.status).toBe(0);
    expect(r.leftovers).toHaveLength(2);
    expect(r.leftovers.some((n) => n.endsWith("-user-home"))).toBe(true);
  });
  it("leaves no fixture home behind when a test file is skipped entirely", () => {
    const r = nestedRun("pass", { skippedFile: true, globalSetup: true });
    expect(r.homeSeen, "positive control: the passing file was given a fixture home").toContain(PREFIX);
    expect(r.status).toBe(0);
    expect(r.leftovers).toEqual([]);
  });
  it("leaves no fixture home or registry behind after a failing run with a skipped file", () => {
    const r = nestedRun("fail", { skippedFile: true, globalSetup: true });
    expect(r.status).not.toBe(0);
    expect(r.leftovers).toEqual([]);
  });
  it("fails closed and removes its new home when registry registration cannot succeed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "of82-missing-registry-"));
    try {
      const r = nestedRun("pass", { outerRegistry: path.join(root, "missing") });
      expect(r.status).not.toBe(0);
      expect(r.leftovers).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  // A vitest started from inside a test inherits the outer run's registry variables. Its teardown must
  // clean only what it registered itself, never the outer run's live fixture home.
  it("a nested run's teardown leaves the outer run's registered fixture home alone", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "of82-outer-"));
    try {
      const outerRegistry = path.join(outer, "registry");
      const outerHome = path.join(outer, ".openrig-test-fixture-home-outer");
      fs.mkdirSync(outerRegistry);
      fs.mkdirSync(outerHome);
      fs.writeFileSync(path.join(outerRegistry, "entry"), outerHome);
      const r = nestedRun("pass", { globalSetup: true, outerRegistry });
      expect(r.status).toBe(0);
      expect(fs.existsSync(outerHome), "the outer run's fixture home survived the nested teardown").toBe(true);
      expect(fs.existsSync(path.join(outerRegistry, "entry"))).toBe(true);
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });
  // The registry holds paths, and teardown deletes recursively: it must delete only fixture homes.
  it("teardown removes registered fixture homes and refuses any other registered path", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "of82-guard-"));
    const saved = { r: process.env["OPENRIG_TEST_FIXTURE_REGISTRY"], o: process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"] };
    try {
      const registry = path.join(root, "registry");
      const home = path.join(root, `${PREFIX}real`);
      const userHome = `${home}-user-home`;
      const stranger = path.join(root, "not-a-fixture-home");
      for (const d of [registry, home, userHome, stranger]) fs.mkdirSync(d);
      fs.writeFileSync(path.join(registry, "a"), home);
      fs.writeFileSync(path.join(registry, "b"), stranger);
      process.env["OPENRIG_TEST_FIXTURE_REGISTRY"] = registry;
      process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"] = String(process.pid);
      globalTeardown();
      expect(fs.existsSync(home), "positive control: a registered fixture home is removed").toBe(false);
      expect(fs.existsSync(userHome)).toBe(false);
      expect(fs.existsSync(stranger), "a registered path that is not a fixture home survives").toBe(true);
    } finally {
      if (saved.r === undefined) delete process.env["OPENRIG_TEST_FIXTURE_REGISTRY"]; else process.env["OPENRIG_TEST_FIXTURE_REGISTRY"] = saved.r;
      if (saved.o === undefined) delete process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"]; else process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"] = saved.o;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  // workspaces-oi4t.12: global teardown fails loud. Each refused step names its path and error code, fails the run, and the
  // steps after it still run. A refusal is real: the refused path's own parent is made read-only, so its removal gets EACCES.
  // The worker's own registries are swapped out for the row and put back after it.
  describe("teardown names every path it cannot clean up", () => {
    const KEYS = ["OPENRIG_TEST_FIXTURE_REGISTRY", "OPENRIG_TEST_FIXTURE_REGISTRY_OWNER", HC_SCRATCH_REGISTRY_ENV, HC_SCRATCH_REGISTRY_OWNER_ENV];
    type Part = "registry" | "home" | "hcRegistry";
    function scene(refuse: Part | null, unreadableEntry = false) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "oi4t12-teardown-"));
      const saved = KEYS.map((key) => process.env[key]);
      const savedExitCode = process.exitCode;
      const parents = { registry: path.join(root, "r"), home: path.join(root, "h"), hcRegistry: path.join(root, "c"), other: path.join(root, "o") };
      try {
        const registry = path.join(parents.registry, "registry");
        const home = path.join(parents.home, `${PREFIX}a`);
        const other = path.join(parents.other, `${PREFIX}b`);
        const hcRegistry = path.join(parents.hcRegistry, "hc-registry");
        for (const d of [registry, home, `${home}-user-home`, other, hcRegistry]) fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(registry, "a"), home);
        fs.writeFileSync(path.join(registry, "b"), other);
        if (unreadableEntry) fs.mkdirSync(path.join(registry, "c"));
        if (refuse) fs.chmodSync(parents[refuse], 0o555);
        process.env["OPENRIG_TEST_FIXTURE_REGISTRY"] = registry;
        process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"] = String(process.pid);
        process.env[HC_SCRATCH_REGISTRY_ENV] = hcRegistry;
        process.env[HC_SCRATCH_REGISTRY_OWNER_ENV] = String(process.pid);
        let thrown: unknown = null;
        try { globalTeardown(); } catch (error) { thrown = error; }
        return {
          message: thrown instanceof Error ? thrown.message : "",
          exitCode: process.exitCode,
          left: [registry, home, `${home}-user-home`, other, hcRegistry].filter((d) => fs.existsSync(d)),
          paths: { registry, home, userHome: `${home}-user-home`, hcRegistry, entry: path.join(registry, "c") },
          envLeft: KEYS.filter((key) => process.env[key] !== undefined),
        };
      } finally {
        const [registryValue, ownerValue, hcRegistryValue, hcOwnerValue] = saved;
        if (registryValue === undefined) delete process.env["OPENRIG_TEST_FIXTURE_REGISTRY"]; else process.env["OPENRIG_TEST_FIXTURE_REGISTRY"] = registryValue;
        if (ownerValue === undefined) delete process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"]; else process.env["OPENRIG_TEST_FIXTURE_REGISTRY_OWNER"] = ownerValue;
        if (hcRegistryValue === undefined) delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"]; else process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY"] = hcRegistryValue;
        if (hcOwnerValue === undefined) delete process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"]; else process.env["OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"] = hcOwnerValue;
        process.exitCode = savedExitCode;
        for (const parent of Object.values(parents)) if (fs.existsSync(parent)) fs.chmodSync(parent, 0o755);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    it("control: with nothing refused, teardown removes everything and does not fail the run", () => {
      const r = scene(null);
      expect(r.message).toBe("");
      expect(r.left).toEqual([]);
      // workspaces-oi4t.9: teardown and the restore above name these keys literally; both must be exactly the shared constants.
      expect(KEYS).toEqual(["OPENRIG_TEST_FIXTURE_REGISTRY", "OPENRIG_TEST_FIXTURE_REGISTRY_OWNER", "OPENRIG_TEST_HC_SCRATCH_REGISTRY", "OPENRIG_TEST_HC_SCRATCH_REGISTRY_OWNER"]);
      expect(r.envLeft, "teardown clears every registry variable it owns").toEqual([]);
    });
    it("a refused fixture home fails the run with its path and code, and the rest is still removed", () => {
      const r = scene("home");
      expect(r.message).toContain(`${r.paths.home} (EACCES)`);
      expect(r.message).toContain(`${r.paths.userHome} (EACCES)`);
      expect(r.exitCode).toBe(1);
      expect(r.left).toEqual([r.paths.home, r.paths.userHome]);
    });
    it("a refused fixture registry fails the run with its path and code", () => {
      const r = scene("registry");
      expect(r.message).toContain(`${r.paths.registry} (EACCES)`);
      expect(r.exitCode).toBe(1);
      expect(r.left).toEqual([r.paths.registry]);
    });
    it("an unreadable registry entry fails the run with its path and code", () => {
      const r = scene(null, true);
      expect(r.message).toContain(`${r.paths.entry} (EISDIR)`);
      expect(r.exitCode).toBe(1);
      expect(r.left).toEqual([]);
    });
    it("a refused hc scratch registry fails the run with its path and code", () => {
      const r = scene("hcRegistry");
      expect(r.message).toContain(`${r.paths.hcRegistry} (EACCES)`);
      expect(r.exitCode).toBe(1);
      expect(r.left).toEqual([r.paths.hcRegistry]);
    });
  });
  it("is wired into every package vitest config that uses the hermetic setup", () => {
    for (const pkg of ["cli", "daemon", "tui"]) {
      const config = fs.readFileSync(path.resolve(__dirname, `../../${pkg}/vitest.config.ts`), "utf8");
      expect(config, pkg).toContain("hermetic-env.setup.ts");
      expect(config, pkg).toContain("hermetic-env.global.ts");
    }
  });
});
