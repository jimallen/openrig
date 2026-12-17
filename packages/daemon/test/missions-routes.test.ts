import { clockFrom } from "./helpers/clock-from.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
// V0.3.1 slice 12 walk-item 1 — mission scope data layer.
//
// GET /api/missions/:missionId returns aggregated mission metadata:
//   - missionId: echo of the requested id
//   - missionPath: absolute filesystem path of the mission folder
//                  (the parent of the slices folder containing the
//                  matched slices)
//   - slices: SliceListEntry[] filtered to entries with this missionId
//
// The route does NOT itself read README.md / PROGRESS.md content —
// the UI fetches those via the existing /api/files/read route through
// the generalized useScopeMarkdown hook. This route is the mission
// METADATA layer; the file content layer is reused.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { missionsRoutes } from "../src/routes/missions.js";
import { nodeMissionStatusStore } from "../src/adapters/node-mission-status-store.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { must } from "./helpers/must.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

function buildApp(
  indexer: SliceIndexer,
  specCache?: WorkflowSpecCache,
): Hono<{ Variables: Record<string, unknown> }> {
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("sliceIndexer", indexer);
    c.set("missionStatusStore", nodeMissionStatusStore);
    c.set("workflowSpecCache", specCache);
    await next();
  });
  app.route("/api/missions", missionsRoutes());
  return app;
}

function writeMissionReadme(
  missionsRoot: string,
  missionId: string,
  frontmatter: Record<string, string> = {},
): void {
  const dir = path.join(missionsRoot, missionId);
  fs.mkdirSync(dir, { recursive: true });
  const fm = Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  fs.writeFileSync(
    path.join(dir, "README.md"),
    `---\n${fm}\n---\n# ${missionId}\n`,
  );
}

function writeSliceInMission(
  missionsRoot: string,
  missionId: string,
  sliceName: string,
  frontmatter: Record<string, string> = {},
): void {
  const dir = path.join(missionsRoot, missionId, "slices", sliceName);
  fs.mkdirSync(dir, { recursive: true });
  const fm = Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  fs.writeFileSync(
    path.join(dir, "README.md"),
    `---\n${fm}\n---\n# ${sliceName}\n`,
  );
}

let db: Database.Database;
let cleanupRoot: string;
let missionsRoot: string;
let indexer: SliceIndexer;
let app: Hono<{ Variables: Record<string, unknown> }>;

beforeEach(() => {
  db = createDb();
  migrate(db, [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema]);
  cleanupRoot = fs.mkdtempSync(path.join(os.tmpdir(), "missions-routes-"));
  missionsRoot = path.join(cleanupRoot, "missions");
  fs.mkdirSync(missionsRoot, { recursive: true });
  indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: missionsRoot, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });
  app = buildApp(indexer);
});

afterEach(() => {
  db.close();
  fs.rmSync(cleanupRoot, { recursive: true, force: true });
});

describe("GET /api/missions/:missionId", () => {
  it("returns 200 with missionPath + slices filtered to the requested mission", async () => {
    writeSliceInMission(missionsRoot, "getting-started", "first-slice", { status: "active" });
    writeSliceInMission(missionsRoot, "getting-started", "second-slice", { status: "done" });
    writeSliceInMission(missionsRoot, "other-mission", "third-slice", { status: "active" });

    const res = await app.request("/api/missions/getting-started");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      missionId: string;
      missionPath: string;
      slices: { name: string; missionId: string }[];
    };
    expect(body.missionId).toBe("getting-started");
    expect(body.missionPath).toBe(path.join(missionsRoot, "getting-started"));
    expect(body.slices.map((s) => s.name).sort()).toEqual(["first-slice", "second-slice"]);
    expect(body.slices.every((s) => s.missionId === "getting-started")).toBe(true);
  });

  it("returns 404 when no slices exist for the missionId", async () => {
    writeSliceInMission(missionsRoot, "getting-started", "first-slice", { status: "active" });

    const res = await app.request("/api/missions/unknown-mission");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("mission_not_found");
  });

  it("returns 503 when the indexer isn't wired", async () => {
    const bareApp = new Hono();
    bareApp.route("/api/missions", missionsRoutes());
    const res = await bareApp.request("/api/missions/anything");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("slices_indexer_unavailable");
  });

  it("returns 503 when the indexer is not ready (slices root not configured)", async () => {
    const emptyIndexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db),
      slicesRoot: "",
      dogfoodEvidenceRoot: null,
      clock: nodeMonotonicClock,
    });
    const emptyApp = buildApp(emptyIndexer);
    const res = await emptyApp.request("/api/missions/getting-started");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("slices_root_not_configured");
  });

  it("only counts slices with the exact missionId (no substring match)", async () => {
    writeSliceInMission(missionsRoot, "release-0.3.1", "slice-a", { status: "active" });
    writeSliceInMission(missionsRoot, "release-0.3.1-followup", "slice-b", { status: "active" });

    const res = await app.request("/api/missions/release-0.3.1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { slices: { name: string }[] };
    expect(body.slices.map((s) => s.name)).toEqual(["slice-a"]);
  });

  // V0.3.1 slice 13 walk-item 7 — mission frontmatter workflow_spec
  // declaration + projected topology.
  describe("workflow_spec + topology (slice 13)", () => {
    it("returns workflow_spec from mission README frontmatter when declared", async () => {
      writeMissionReadme(missionsRoot, "getting-started", {
        status: "active",
        workflow_spec: "openrig-velocity@1.0",
      });
      writeSliceInMission(missionsRoot, "getting-started", "first-slice", { status: "active" });

      const res = await app.request("/api/missions/getting-started");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        workflow_spec: { name: string; version: string } | null;
      };
      expect(body.workflow_spec).toEqual({ name: "openrig-velocity", version: "1.0" });
    });

    it("returns workflow_spec: null when mission README has no declaration", async () => {
      writeMissionReadme(missionsRoot, "plain-mission", { status: "active" });
      writeSliceInMission(missionsRoot, "plain-mission", "child-slice", { status: "active" });

      const res = await app.request("/api/missions/plain-mission");
      const body = (await res.json()) as { workflow_spec: unknown };
      expect(body.workflow_spec).toBeNull();
    });

    it("returns topology.specGraph when workflow_spec declared AND the spec is in the cache", async () => {
      // Migrate workflow_specs table for the spec cache to use.
      migrate(db, [workflowSpecsSchema]);
      const specCache = new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date()));

      // Hand-author a minimal spec file + cache it through.
      const specPath = path.join(cleanupRoot, "openrig-velocity.workflow.yaml");
      fs.writeFileSync(specPath, [
        "workflow:",
        "  id: openrig-velocity",
        "  version: \"1.0\"",
        "  objective: \"Demo\"",
        "  target:",
        "    rig: openrig-velocity",
        "  roles:",
        "    role-a: {}",
        "  entry:",
        "    role: role-a",
        "  steps:",
        "    - id: step-a",
        "      actor_role: role-a",
        "      next_hop:",
        "        suggested_roles: []",
        "",
      ].join("\n"));
      specCache.readThrough(specPath);

      writeMissionReadme(missionsRoot, "mission-with-spec", {
        status: "active",
        workflow_spec: "openrig-velocity@1.0",
      });
      writeSliceInMission(missionsRoot, "mission-with-spec", "slice-a", { status: "active" });
      const appWithCache = buildApp(indexer, specCache);

      const res = await appWithCache.request("/api/missions/mission-with-spec");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        topology: { specGraph: { specName: string; specVersion: string; nodes: unknown[] } | null };
      };
      expect(body.topology).not.toBeNull();
      expect(body.topology.specGraph).not.toBeNull();
      expect(must(body.topology.specGraph).specName).toBe("openrig-velocity");
      expect(must(body.topology.specGraph).specVersion).toBe("1.0");
      expect(must(body.topology.specGraph).nodes.length).toBeGreaterThan(0);
    });

    it("returns topology: { specGraph: null } when workflow_spec declared but spec NOT in cache", async () => {
      writeMissionReadme(missionsRoot, "unbound-mission", {
        status: "active",
        workflow_spec: "ghost-spec@9.9",
      });
      writeSliceInMission(missionsRoot, "unbound-mission", "child-slice", { status: "active" });

      // No spec cache wired; the route falls through to specGraph: null.
      const res = await app.request("/api/missions/unbound-mission");
      const body = (await res.json()) as {
        workflow_spec: { name: string } | null;
        topology: { specGraph: unknown } | null;
      };
      expect(body.workflow_spec?.name).toBe("ghost-spec");
      expect(body.topology?.specGraph).toBeNull();
    });

    // workspaces-b5qy (unit B): the topology only displays the spec, so a store that never had the spec library is an empty, not a 500.
    it("returns topology: { specGraph: null } when the store has no spec library at all", async () => {
      writeMissionReadme(missionsRoot, "bare-store-mission", { status: "active", workflow_spec: "openrig-velocity@1.0" });
      writeSliceInMission(missionsRoot, "bare-store-mission", "child-slice", { status: "active" });
      const bare = new WorkflowSpecCache(new SqliteWorkflowSpecs(createDb()), nodeLifecycleFiles, clockFrom(() => new Date()));
      const res = await buildApp(indexer, bare).request("/api/missions/bare-store-mission");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { topology: { specGraph: unknown } | null };
      expect(body.topology?.specGraph).toBeNull();
    });

    // verify-screen N1 (K4): requirement 3 for the route. A spec library that exists but cannot be read is named by the route's failure,
    // never answered as "no topology".
    it("does not answer specGraph null when the spec library exists but cannot be read", async () => {
      writeMissionReadme(missionsRoot, "broken-store-mission", { status: "active", workflow_spec: "openrig-velocity@1.0" });
      writeSliceInMission(missionsRoot, "broken-store-mission", "child-slice", { status: "active" });
      const broken = createDb();
      broken.exec("CREATE TABLE workflow_specs (name TEXT)");
      const res = await buildApp(indexer, new WorkflowSpecCache(new SqliteWorkflowSpecs(broken), nodeLifecycleFiles, clockFrom(() => new Date()))).request("/api/missions/broken-store-mission");
      expect(res.status, "the unreadable library is a failure of the route").toBe(500);
      expect(await res.text()).not.toContain("specGraph");
    });
  });
});
