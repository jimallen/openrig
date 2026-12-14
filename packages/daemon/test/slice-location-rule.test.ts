// workspaces-43k2.62 (F424, F425): the slice-location rule lives in one place.
//
// F424: whether a slice name asked for without a mission names one slice is the slice index's rule (ambiguousMissions); the
// routes translate its answer to a 409 and decide nothing (their 409s stay pinned in slices-routes, review-routes, review-freeze).
//
// F425: where the slices of a workspace live is the settings store's answer (workspace.slices_root: env, then an explicit
// config value, a legacy default meaning the default, then <workspaceRoot>/missions). The workspace doctor, asked to check an
// alternate workspace, must use that same answer for it, not a second derivation of its own.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { workspaceRoutes } from "../src/routes/workspace.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";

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

interface DoctorBody { checks: { check: string; evidence?: Record<string, unknown> }[] }

async function doctorSlicesRoot(store: SettingsStore, workspaceRoot: string): Promise<unknown> {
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
  const missions = body.checks.find((c) => c.check === "missions_folder_present");
  return missions?.evidence?.["slicesRoot"];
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
  it("an explicitly configured workspace.slices_root is the folder checked for an alternate workspace", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot, slicesRoot: configured } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    const owned = store.resolveOne("workspace.slices_root", undefined, altRoot).value;
    expect(owned).toBe(configured);
    expect(await doctorSlicesRoot(store, altRoot)).toBe(owned);
  });

  it("an OPENRIG_WORKSPACE_SLICES_ROOT override is the folder checked for an alternate workspace", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot } }), "/mem/.openrig", { OPENRIG_WORKSPACE_SLICES_ROOT: configured }, NOOP_DIAGNOSTIC_SINK);
    const owned = store.resolveOne("workspace.slices_root", undefined, altRoot).value;
    expect(owned).toBe(configured);
    expect(await doctorSlicesRoot(store, altRoot)).toBe(owned);
  });

  it("unset, the alternate workspace's missions folder is checked (the default, unchanged)", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(await doctorSlicesRoot(store, altRoot)).toBe(path.join(altRoot, "missions"));
  });

  it("a legacy default value (<workspace>/slices) still means the default missions folder", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot, slicesRoot: path.join(altRoot, "slices") } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(await doctorSlicesRoot(store, altRoot)).toBe(path.join(altRoot, "missions"));
  });

  it("without an alternate workspace, the daemon's own resolved slices root is checked (unchanged)", async () => {
    const store = new SettingsStore(memoryConfig({ workspace: { root: daemonRoot, slicesRoot: configured } }), "/mem/.openrig", {}, NOOP_DIAGNOSTIC_SINK);
    expect(await doctorSlicesRoot(store, "")).toBe(configured);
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
    return new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: path.join(daemonRoot, "dogfood") });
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
