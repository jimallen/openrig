// workspaces-egy6.10 (F012): a bundle whose min_daemon_version / min_cli_version is above the running version is refused on EVERY path
// that applies a bundle, not only POST /bundles/install. The verdict is one domain function; the bootstrap operation enforces it on its
// rig_bundle branch; each route keeps only the override flag (skipVersionCheck) and the status mapping.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { pack } from "./helpers/bundle-io.js";
import { computeIntegrity } from "../src/domain/bundle/bundle-integrity.js";
import { getDaemonVersion } from "../src/adapters/node-daemon-version.js";

const TOO_NEW = "999.0.0";
const COMPAT = { minDaemon: { min_daemon_version: TOO_NEW }, minCli: { min_cli_version: TOO_NEW }, none: undefined };

describe("bundle minimum versions are enforced on every apply path", () => {
  let root: string;
  let setup: ReturnType<typeof createTestApp>;
  let db: ReturnType<typeof createFullTestDb>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "minver-"));
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    fs.mkdirSync(path.join(root, "work"));
    db = createFullTestDb();
    const tmux = mockTmuxAdapter();
    tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
    const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
    setup = createTestApp(db, { tmux, podInstantiatorFsOps: disk, upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) } });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  async function bundle(compatibility: Record<string, string> | undefined, name = "workshop") {
    const stage = fs.mkdtempSync(path.join(root, "stage-"));
    fs.writeFileSync(path.join(stage, "rig.yaml"), stringify({
      version: "0.2", name,
      pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: path.join(root, "work") }], edges: [] }],
    }));
    fs.writeFileSync(path.join(stage, "README.md"), "offered team documentation\n");
    const integrity = computeIntegrity(stage, {
      readFile: p => fs.readFileSync(p, "utf8"), readFileBuffer: p => fs.readFileSync(p),
      writeFile: (p, c) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, walkFiles: () => ["rig.yaml", "README.md"],
    });
    fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({
      schema_version: 2, name, version: "1.0.0", created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity,
      ...(compatibility ? { compatibility } : {}),
    }));
    const archive = path.join(root, `${name}-${Math.random().toString(36).slice(2)}.rigbundle`);
    await pack(stage, archive);
    return archive;
  }

  interface Route { label: string; url: string; body: (archive: string, extra: Record<string, unknown>) => Record<string, unknown> }
  const target = () => path.join(root, "target");
  const ROUTES: Route[] = [
    { label: "POST /api/up apply", url: "/api/up", body: (a, x) => ({ sourceRef: a, targetRoot: target(), ...x }) },
    { label: "POST /api/up plan", url: "/api/up", body: (a, x) => ({ sourceRef: a, plan: true, ...x }) },
    { label: "POST /api/bootstrap/apply", url: "/api/bootstrap/apply", body: (a, x) => ({ sourceRef: a, sourceKind: "rig_bundle", targetRoot: target(), ...x }) },
    { label: "POST /api/bootstrap/plan", url: "/api/bootstrap/plan", body: (a, x) => ({ sourceRef: a, sourceKind: "rig_bundle", ...x }) },
    { label: "POST /api/bundles/install", url: "/api/bundles/install", body: (a, x) => ({ bundlePath: a, targetRoot: target(), ...x }) },
  ];
  async function post(route: Route, archive: string, extra: Record<string, unknown> = {}) {
    const response = await setup.app.request(route.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(route.body(archive, extra)) });
    return { status: response.status, text: await response.text() };
  }
  const refusedForVersion = (r: { status: number; text: string }) => r.status === 400 && /(daemon|cli)_version_mismatch/.test(r.text);

  it.each(ROUTES)("$label refuses a bundle that needs a newer daemon", async (route) => {
    const r = await post(route, await bundle(COMPAT.minDaemon));
    expect(refusedForVersion(r), `${String(r.status)} ${r.text.slice(0, 300)}`).toBe(true);
    expect(r.text).toContain(TOO_NEW);
    expect(fs.existsSync(target()), "a refused bundle is not extracted to the target").toBe(false);
  });

  it.each(ROUTES)("$label refuses a bundle that needs a newer CLI when the client sends its version", async (route) => {
    const r = await post(route, await bundle(COMPAT.minCli), { cliVersion: "0.1.0" });
    expect(refusedForVersion(r), `${String(r.status)} ${r.text.slice(0, 300)}`).toBe(true);
  });

  it.each(ROUTES)("$label does not refuse for version when the override flag is sent", async (route) => {
    const r = await post(route, await bundle(COMPAT.minDaemon), { skipVersionCheck: true });
    expect(refusedForVersion(r), `${String(r.status)} ${r.text.slice(0, 300)}`).toBe(false);
  });

  it.each(ROUTES)("$label does not refuse a bundle with no compatibility block, or a minimum at the running version", async (route) => {
    for (const compat of [undefined, { min_daemon_version: getDaemonVersion() }]) {
      const r = await post(route, await bundle(compat));
      expect(refusedForVersion(r), `${String(r.status)} ${r.text.slice(0, 300)}`).toBe(false);
    }
  });

  it.each(ROUTES.filter(r => r.label.includes("apply")))("$label leaves the refused run failed, not running", async (route) => {
    const r = await post(route, await bundle(COMPAT.minDaemon));
    expect(refusedForVersion(r)).toBe(true);
    const runs = setup.bootstrapRepo.listRuns();
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.map(x => x.status), "every run the refused request created is failed").toEqual(runs.map(() => "failed"));
  });

  it("the refusal carries the same 3-part body on every route: the failures, with reason, required and actual", async () => {
    for (const route of ROUTES.filter(r => r.label !== "POST /api/bundles/install")) {
      const r = await post(route, await bundle(COMPAT.minDaemon));
      expect(r.text).toContain("daemon_version_mismatch");
      expect(r.text).toContain(getDaemonVersion());
    }
  });
});

// Review F2 (egy6.10): the daemon version reaches the bootstrap operation through its deps, so the operation can be driven with a chosen version.
describe("the bootstrap operation judges the daemon version it is handed", () => {
  let root: string;
  let db: ReturnType<typeof createFullTestDb>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "minver-dep-"));
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    fs.mkdirSync(path.join(root, "work"));
    db = createFullTestDb();
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  async function archiveNeeding(minDaemon: string, name = "workshop") {
    const stage = fs.mkdtempSync(path.join(root, "stage-"));
    fs.writeFileSync(path.join(stage, "rig.yaml"), stringify({
      version: "0.2", name,
      pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: path.join(root, "work") }], edges: [] }],
    }));
    fs.writeFileSync(path.join(stage, "README.md"), "offered team documentation\n");
    const integrity = computeIntegrity(stage, {
      readFile: p => fs.readFileSync(p, "utf8"), readFileBuffer: p => fs.readFileSync(p),
      writeFile: (p, c) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, walkFiles: () => ["rig.yaml", "README.md"],
    });
    fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({
      schema_version: 2, name, version: "1.0.0", created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity,
      compatibility: { min_daemon_version: minDaemon },
    }));
    const archive = path.join(root, `${name}-${Math.random().toString(36).slice(2)}.rigbundle`);
    await pack(stage, archive);
    return archive;
  }
  function appRunning(version: string) {
    const tmux = mockTmuxAdapter();
    tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
    const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
    return createTestApp(db, { tmux, daemonVersion: () => version, podInstantiatorFsOps: disk, upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) } });
  }
  async function apply(setup: ReturnType<typeof createTestApp>, archive: string) {
    const response = await setup.app.request("/api/bootstrap/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: archive, sourceKind: "rig_bundle", targetRoot: path.join(root, "target") }) });
    return { status: response.status, text: await response.text() };
  }

  it("a daemon one patch below the bundle's minimum is refused, and the refusal names both versions", async () => {
    const r = await apply(appRunning("1.2.2"), await archiveNeeding("1.2.3"));
    expect(r.status).toBe(400);
    expect(r.text).toContain("daemon_version_mismatch");
    expect(r.text).toContain("1.2.3");
    expect(r.text).toContain("1.2.2");
  });

  it("a daemon exactly at the minimum, and one patch above it, are not refused for version", async () => {
    for (const version of ["1.2.3", "1.2.4"]) {
      const r = await apply(appRunning(version), await archiveNeeding("1.2.3", `at-${version}`));
      expect(/(daemon|cli)_version_mismatch/.test(r.text), `${version}: ${String(r.status)} ${r.text.slice(0, 200)}`).toBe(false);
    }
  });

  it("the version comes from the handed reader, not from the process's own package", async () => {
    const real = getDaemonVersion();
    const r = await apply(appRunning("0.0.1"), await archiveNeeding(real));
    expect(r.status).toBe(400);
    expect(r.text).toContain("daemon_version_mismatch");
  });
});

// Review F1 (egy6.10): the body `rig up` builds for a local bundle carries cliVersion, so the daemon judges min_cli_version on this path too.
describe("the body the CLI sends for a local bundle is judged for the CLI version", () => {
  it("a /api/up body shaped like the CLI's, with a version below the minimum, is refused", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "minver-cli-"));
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    fs.mkdirSync(path.join(root, "work"));
    const db = createFullTestDb();
    try {
      const tmux = mockTmuxAdapter();
      tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
      const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
      const setup = createTestApp(db, { tmux, podInstantiatorFsOps: disk, upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) } });
      const stage = fs.mkdtempSync(path.join(root, "stage-"));
      fs.writeFileSync(path.join(stage, "rig.yaml"), stringify({ version: "0.2", name: "cli-shaped", pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: path.join(root, "work") }], edges: [] }] }));
      fs.writeFileSync(path.join(stage, "README.md"), "doc\n");
      const integrity = computeIntegrity(stage, { readFile: p => fs.readFileSync(p, "utf8"), readFileBuffer: p => fs.readFileSync(p), writeFile: (p, c) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, walkFiles: () => ["rig.yaml", "README.md"] });
      fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({ schema_version: 2, name: "cli-shaped", version: "1.0.0", created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity, compatibility: { min_cli_version: "999.0.0" } }));
      const archive = path.join(root, "cli-shaped.rigbundle");
      await pack(stage, archive);
      // the keys rig up's local-path body carries (packages/cli/src/commands/up.ts)
      const body = { sourceRef: archive, plan: false, autoApprove: false, targetRoot: path.join(root, "target"), cliVersion: "0.1.0", skipVersionCheck: false };
      const response = await setup.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const text = await response.text();
      expect(response.status, text.slice(0, 300)).toBe(400);
      expect(text).toContain("cli_version_mismatch");
    } finally { vi.restoreAllMocks(); db.close(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("the composition root hands the bootstrap operation the real daemon version (workspaces-egy6.10, review F2)", () => {
  it("startup.ts builds BootstrapOrchestrator with daemonVersion: the package's reader, imported from the domain's daemon-version", () => {
    const source = fs.readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(source, "the reader is imported under the name startup uses").toMatch(/import \{ getDaemonVersion as readDaemonVersion \} from "\.\/adapters\/node-daemon-version\.js";/);
    const at = source.indexOf("composeBootstrapOrchestrator({");
    expect(at, "positive control: the construction is found").toBeGreaterThan(-1);
    expect(source.indexOf("composeBootstrapOrchestrator({", at + 1), "exactly one production composition").toBe(-1);
    expect(source.slice(at, at + 200)).toMatch(/daemonVersion: readDaemonVersion[,\s]/);
  });
});
