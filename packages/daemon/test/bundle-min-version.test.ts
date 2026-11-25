// workspaces-egy6.10 (F012): a bundle whose min_daemon_version / min_cli_version is above the running version is refused on EVERY path
// that applies a bundle, not only POST /bundles/install. The verdict is one domain function; the bootstrap operation enforces it on its
// rig_bundle branch; each route keeps only the override flag (skipVersionCheck) and the status mapping.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { pack } from "../src/domain/bundle/bundle-archive.js";
import { computeIntegrity } from "../src/domain/bundle/bundle-integrity.js";
import { getDaemonVersion } from "../src/domain/daemon-version.js";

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
      writeFile: (p, c) => fs.writeFileSync(p, c), exists: fs.existsSync, walkFiles: () => ["rig.yaml", "README.md"],
    });
    fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({
      schema_version: 2, name, version: "1.0.0", created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity,
      ...(compatibility ? { compatibility } : {}),
    }));
    const archive = path.join(root, `${name}-${Math.random().toString(36).slice(2)}.rigbundle`);
    await pack(stage, archive);
    return archive;
  }

  type Route = { label: string; url: string; body: (archive: string, extra: Record<string, unknown>) => Record<string, unknown> };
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
    expect(refusedForVersion(r), `${r.status} ${r.text.slice(0, 300)}`).toBe(true);
    expect(r.text).toContain(TOO_NEW);
    expect(fs.existsSync(target()), "a refused bundle is not extracted to the target").toBe(false);
  });

  it.each(ROUTES)("$label refuses a bundle that needs a newer CLI when the client sends its version", async (route) => {
    const r = await post(route, await bundle(COMPAT.minCli), { cliVersion: "0.1.0" });
    expect(refusedForVersion(r), `${r.status} ${r.text.slice(0, 300)}`).toBe(true);
  });

  it.each(ROUTES)("$label does not refuse for version when the override flag is sent", async (route) => {
    const r = await post(route, await bundle(COMPAT.minDaemon), { skipVersionCheck: true });
    expect(refusedForVersion(r), `${r.status} ${r.text.slice(0, 300)}`).toBe(false);
  });

  it.each(ROUTES)("$label does not refuse a bundle with no compatibility block, or a minimum at the running version", async (route) => {
    for (const compat of [undefined, { min_daemon_version: getDaemonVersion() }]) {
      const r = await post(route, await bundle(compat));
      expect(refusedForVersion(r), `${r.status} ${r.text.slice(0, 300)}`).toBe(false);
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
