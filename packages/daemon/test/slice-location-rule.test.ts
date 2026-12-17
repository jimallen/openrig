// workspaces-43k2.62 (F424, F425): the slice-location rule lives in one place.
//
// F424: whether a slice name asked for without a mission names one slice is the slice index's rule (ambiguousMissions); the
// routes translate its answer to a 409 and decide nothing (their 409s stay pinned in slices-routes, review-routes, review-freeze).
//
// F425: where the slices of a workspace live is the settings store's answer (workspace.slices_root: env, then an explicit
// config value, a legacy default meaning the default, then <workspaceRoot>/missions). r2 ruling (exec-cos 2026-12-14 08:14Z):
// an explicitly named workspace wins, everywhere: its own default folder, ahead of a configured or env slices_root, which
// describes the default workspace. The doctor and the CLI give one answer for the same inputs.

import { beforeAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { workspaceRoutes } from "../src/routes/workspace.js";
import { SettingsStore, settingEnvNames } from "../src/domain/user-settings/settings-store.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { resolveMissionsRoot } from "../../cli/src/lib/scope/scope-fs.js";
import { must } from "./helpers/must.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

function memoryConfig(config: Record<string, unknown>): SettingsFile {
  const content = JSON.stringify(config);
  return {
    path: "/mem/.openrig/config.json",
    read: () => ({ ok: true, content }),
    exists: () => true,
    write: () => { throw new Error("the doctor never writes config"); },
    remove: () => { throw new Error("the doctor never writes config"); },
  };
}

interface DoctorBody { checks: { check: string; status?: string; fixHint?: string; evidence?: Record<string, unknown> }[] }

async function doctorSlicesRoot(store: SettingsStore, workspaceRoot: string): Promise<unknown> {
  return (await doctorMissionsCheck(store, workspaceRoot))?.evidence?.["slicesRoot"];
}

async function doctorMissionsCheck(store: SettingsStore, workspaceRoot: string): Promise<DoctorBody["checks"][number] | undefined> {
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("settingsStore", store);
    c.set("fileIo", createNodeFileIo());
    await next();
  });
  app.route("/api/workspace", workspaceRoutes());
  const res = await app.request("/api/workspace/doctor", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceRoot }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as DoctorBody;
  return body.checks.find((c) => c.check === "missions_folder_present");
}

let daemonRoot: string;
let altRoot: string;
let configured: string;

beforeEach(() => {
  daemonRoot = fs.mkdtempSync(path.join(os.tmpdir(), "43k2-62-daemon-"));
  altRoot = fs.mkdtempSync(path.join(os.tmpdir(), "43k2-62-alt-"));
  configured = path.join(daemonRoot, "configured-slices");
});

afterEach(() => {
  fs.rmSync(daemonRoot, { recursive: true, force: true });
  fs.rmSync(altRoot, { recursive: true, force: true });
});

describe("43k2.62 F425: the doctor checks the slices root the settings store resolves for the workspace under check", () => {
  it("unset, the alternate workspace's missions folder is checked (the default, unchanged)", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(await doctorSlicesRoot(store, altRoot)).toBe(path.join(altRoot, "missions"));
  });

  it("a legacy default value (<workspace>/slices) still means the default missions folder", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot, slicesRoot: path.join(altRoot, "slices") } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(await doctorSlicesRoot(store, altRoot)).toBe(path.join(altRoot, "missions"));
  });

  // 43k2.62 r2: the hint's "is this the default folder" is the store's default for the workspace under check, not the daemon's.
  it("an absent default folder of an alternate workspace gets the init-workspace hint, a configured one too; an absent configured folder does not", async () => {
    const unset = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    const absentDefault = await doctorMissionsCheck(unset, altRoot);
    expect(absentDefault?.status).toBe("fail");
    expect(absentDefault?.fixHint).toContain("rig config init-workspace");
    const set = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot, slicesRoot: configured } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    const namedOverConfigured = await doctorMissionsCheck(set, altRoot);
    expect(namedOverConfigured?.status).toBe("fail");
    expect(namedOverConfigured?.fixHint).toContain("rig config init-workspace");
    const absentConfigured = await doctorMissionsCheck(set, "");
    expect(absentConfigured?.status).toBe("fail");
    expect(absentConfigured?.fixHint).toContain("unset workspace.slices_root");
  });

  it("without an alternate workspace, the daemon's own resolved slices root is checked (unchanged)", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot, slicesRoot: configured } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(await doctorSlicesRoot(store, "")).toBe(configured);
  });
});

// r2 ruling (exec-cos 08:14Z): flag, then env, then config, then default. The same inputs go to the doctor route and to the
// CLI's resolveMissionsRoot (rig scope/proof), and both must name the same folder.
describe("43k2.62 r2 ruling: an explicitly named workspace wins, and the doctor and the CLI agree", () => {
  const KEYS = ["OPENRIG_WORK_ROOT", "OPENRIG_WORKSPACE_ROOT", "OPENRIG_WORKSPACE_SLICES_ROOT", "OPENRIG_SLICES_ROOT", "RIGGED_SLICES_ROOT"] as const;
  const saved: Map<string, string | undefined> = new Map();
  beforeEach(() => { for (const key of KEYS) { saved.set(key, process.env[key]); Reflect.deleteProperty(process.env, key); } });
  afterEach(() => {
    for (const key of KEYS) {
      const value = saved.get(key);
      if (value === undefined) Reflect.deleteProperty(process.env, key); else process.env[key] = value;
    }
  });

  interface Case { named: boolean; config: boolean; env: boolean; expect: "named" | "configured" | "env" | "default" }
  it.each<[string, Case]>([
    ["no flag, configured", { named: false, config: true, env: false, expect: "configured" }],
    ["flag, configured", { named: true, config: true, env: false, expect: "named" }],
    ["flag, env", { named: true, config: false, env: true, expect: "named" }],
    ["no flag, env", { named: false, config: false, env: true, expect: "env" }],
    ["no flag, no config", { named: false, config: false, env: false, expect: "default" }],
  ])("%s", async (_label, c) => {
    const envFolder = path.join(daemonRoot, "env-slices");
    for (const dir of [configured, envFolder, path.join(daemonRoot, "missions"), path.join(altRoot, "missions")]) fs.mkdirSync(dir, { recursive: true });
    const config = { workspace: { root: daemonRoot, ...(c.config ? { slicesRoot: configured } : {}) } };
    const env: Record<string, string> = c.env ? { OPENRIG_WORKSPACE_SLICES_ROOT: envFolder } : {};
    const expected = { named: path.join(altRoot, "missions"), configured, env: envFolder, default: path.join(daemonRoot, "missions") }[c.expect];

    const store = new SettingsStore(memoryConfig(config), "/mem/.openrig", env, NOOP_DIAGNOSTIC_SINK);
    const doctor = await doctorSlicesRoot(store, c.named ? altRoot : "");

    const configPath = path.join(daemonRoot, "cli-config.json");
    fs.writeFileSync(configPath, JSON.stringify(config));
    Object.assign(process.env, env);
    const cli = resolveMissionsRoot({ override: c.named ? altRoot : null, configPath, strictOverride: true });

    expect({ doctor, cli }).toEqual({ doctor: expected, cli: expected });
  });
});

describe("43k2.62 F424: the slice index owns the ambiguous-name rule", () => {
  function indexOver(slices: string[]): SliceIndexer {
    const slicesRoot = path.join(daemonRoot, "slices");
    for (const rel of slices) {
      fs.mkdirSync(path.join(slicesRoot, rel), { recursive: true });
      fs.writeFileSync(path.join(slicesRoot, rel, "README.md"), "---\nstatus: active\n---\n# S\n");
    }
    const db = createDb();
    migrate(db, [coreSchema, queueItemsSchema]);
    return new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: path.join(daemonRoot, "dogfood"), clock: nodeMonotonicClock });
  }

  it("an unqualified name two missions hold is ambiguous between exactly those missions, in stable order", () => {
    const index = indexOver(["two/slices/shared", "one/slices/shared", "one/slices/unique"]);
    expect(index.ambiguousMissions("shared")).toEqual(["one", "two"]);
    expect(index.ambiguousMissions("shared", null)).toEqual(["one", "two"]);
  });

  it("a mission-qualified name, or one a single mission holds, is not ambiguous", () => {
    const index = indexOver(["two/slices/shared", "one/slices/shared", "one/slices/unique"]);
    expect(index.ambiguousMissions("shared", "one")).toBeNull();
    expect(index.ambiguousMissions("shared", "")).toBeNull();
    expect(index.ambiguousMissions("unique")).toBeNull();
    expect(index.ambiguousMissions("absent")).toBeNull();
  });
});

// 43k2.62 r2 (verify-qa F1): the running daemon's slice index and its workspace doctor take the slices root from the one rule, so
// the older env names (OPENRIG_SLICES_ROOT, then RIGGED_SLICES_ROOT) move both of them, or neither.
describe("43k2.62 r2 F1: one daemon, one slices root, whichever env name sets it", () => {
  const KEYS = ["OPENRIG_HOME", "OPENRIG_WORKSPACE_ROOT", "OPENRIG_WORKSPACE_SLICES_ROOT", "OPENRIG_SLICES_ROOT", "RIGGED_SLICES_ROOT"] as const;
  const saved: Map<string, string | undefined> = new Map();
  let caseRoot: string;

  // Loading the daemon's composition root costs ~16 s cold under load; pay it once here so each case's own 20 s limit
  // times the daemon's behaviour, not the module load (the r2 battery's control row timed out on the first case).
  beforeAll(async () => { await import("../src/startup.js"); }, 120_000);

  beforeEach(() => {
    for (const key of KEYS) { saved.set(key, process.env[key]); Reflect.deleteProperty(process.env, key); }
    caseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "43k2-62-r2-"));
    process.env["OPENRIG_HOME"] = path.join(caseRoot, "home");
    fs.mkdirSync(process.env["OPENRIG_HOME"], { recursive: true });
    process.env["OPENRIG_WORKSPACE_ROOT"] = path.join(caseRoot, "workspace");
    fs.mkdirSync(process.env["OPENRIG_WORKSPACE_ROOT"], { recursive: true });
  });

  afterEach(() => {
    for (const key of KEYS) {
      const value = saved.get(key);
      if (value === undefined) Reflect.deleteProperty(process.env, key); else process.env[key] = value;
    }
    fs.rmSync(caseRoot, { recursive: true, force: true });
  });

  async function whereEachLooks(): Promise<{ served: string[]; doctor: unknown }> {
    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: ":memory:" });
    try {
      const slices = await (await app.request("/api/slices")).json() as { slices: { name: string; missionId: string | null }[] };
      const res = await app.request("/api/workspace/doctor", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(200);
      const body = await res.json() as DoctorBody;
      return {
        served: slices.slices.map((slice) => `${slice.missionId ?? ""}/${slice.name}`),
        doctor: body.checks.find((c) => c.check === "missions_folder_present")?.evidence?.["slicesRoot"],
      };
    } finally {
      db.close();
    }
  }

  it.each(["OPENRIG_SLICES_ROOT", "RIGGED_SLICES_ROOT"])("%s set: the doctor checks the folder the slice index serves", async (name) => {
    const envRoot = path.join(caseRoot, "env-slices");
    fs.mkdirSync(path.join(envRoot, "envm", "slices", "s1"), { recursive: true });
    fs.writeFileSync(path.join(envRoot, "envm", "slices", "s1", "README.md"), "---\nstatus: active\n---\n# S1\n");
    process.env[name] = envRoot;
    const seen = await whereEachLooks();
    expect(seen.served).toEqual(["envm/s1"]);
    expect(seen.doctor).toBe(envRoot);
  });

  it("nothing set: the index also serves a slice still in the legacy <workspace>/slices folder, beside the default", async () => {
    const workspace = must(process.env["OPENRIG_WORKSPACE_ROOT"]);
    for (const [root, mission] of [["missions", "newm"], ["slices", "oldm"]] as const) {
      fs.mkdirSync(path.join(workspace, root, mission, "slices", "s1"), { recursive: true });
      fs.writeFileSync(path.join(workspace, root, mission, "slices", "s1", "README.md"), "---\nstatus: active\n---\n# S1\n");
    }
    const seen = await whereEachLooks();
    expect(seen.served.sort()).toEqual(["newm/s1", "oldm/s1"]);
    expect(seen.doctor).toBe(path.join(workspace, "missions"));
  });
});

describe("43k2.62 r2 F1: the settings store owns every env name and the folders the slice index reads", () => {
  const store = (env: Record<string, string>, config: Record<string, unknown> = { workspace: { root: "/ws" } }) =>
    new SettingsStore(memoryConfig(config), "/mem/.openrig", env, NOOP_DIAGNOSTIC_SINK);

  it("names the typed override first, then the retired names, and only for workspace.slices_root", () => {
    expect(settingEnvNames("workspace.slices_root")).toEqual(["OPENRIG_WORKSPACE_SLICES_ROOT", "OPENRIG_SLICES_ROOT", "RIGGED_SLICES_ROOT"]);
    expect(settingEnvNames("workspace.steering_path")).toEqual(["OPENRIG_WORKSPACE_STEERING_PATH"]);
    expect(settingEnvNames("daemon.port")).toEqual(["OPENRIG_PORT", "RIGGED_PORT"]);
  });

  it("each retired name sets workspace.slices_root as an env value, and an earlier name wins", () => {
    expect(store({ RIGGED_SLICES_ROOT: "/r" }).resolveOne("workspace.slices_root")).toMatchObject({ value: "/r", source: "env" });
    expect(store({ OPENRIG_SLICES_ROOT: "/o", RIGGED_SLICES_ROOT: "/r" }).resolveOne("workspace.slices_root")).toMatchObject({ value: "/o", source: "env" });
    expect(store({ OPENRIG_WORKSPACE_SLICES_ROOT: "/w", OPENRIG_SLICES_ROOT: "/o" }).resolveOne("workspace.slices_root")).toMatchObject({ value: "/w", source: "env" });
    expect(store({ OPENRIG_SLICES_ROOT: "" }).resolveOne("workspace.slices_root")).toMatchObject({ value: "/ws/missions", source: "default" });
    expect(store({ OPENRIG_WORKSPACE_SLICES_ROOT: "", OPENRIG_SLICES_ROOT: "/o" }).resolveOne("workspace.slices_root")).toMatchObject({ value: "/o", source: "env" });
  });

  it("the slice index also reads the default and legacy folders, each only where it differs from the slices root", () => {
    expect(store({}).resolveSliceRoots()).toEqual({ slicesRoot: "/ws/missions", otherSliceRoots: ["/ws/slices"] });
    expect(store({ OPENRIG_SLICES_ROOT: "/o" }).resolveSliceRoots()).toEqual({ slicesRoot: "/o", otherSliceRoots: ["/ws/missions", "/ws/slices"] });
    expect(store({}, { workspace: { root: "/ws", slicesRoot: "/ws/slices" } }).resolveSliceRoots()).toEqual({ slicesRoot: "/ws/missions", otherSliceRoots: ["/ws/slices"] });
  });
});
