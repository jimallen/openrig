import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
// Slice Story View v0 — slices route end-to-end tests.
//
// Drives the routes against a hand-mounted Hono app with the indexer +
// projector wired through context middleware (mirrors how the real
// server.ts wires them via createApp). Covers:
//
//   - GET /api/slices?filter=...  filter validation + status-bucket projection
//   - GET /api/slices/:name        full per-tab payload shape
//   - GET /api/slices/:name/proof-asset/...  binary serving + path-traversal guard
//   - GET /api/slices/:name/doc/...           markdown content
//   - Route-order discipline: literal `/` not shadowed by `/:name`
//   - 503 on slices_root_not_configured (graceful when env unset)

import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { slicesRoutes } from "../src/routes/slices.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { objectOf, objectsOf, stringOf } from "./helpers/json-values.js";
import { must } from "./helpers/must.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

interface SlicesVars { Variables: { sliceIndexer: SliceIndexer; sliceDetailProjector: SliceDetailProjector } }

function buildApp(opts: { indexer: SliceIndexer; projector: SliceDetailProjector }): Hono<SlicesVars> {
  const app: Hono<SlicesVars> = new Hono();
  app.use("*", async (c, next) => {
    c.set("sliceIndexer", opts.indexer);
    c.set("sliceDetailProjector", opts.projector);
    await next();
  });
  app.route("/api/slices", slicesRoutes());
  return app;
}

function writeSlice(slicesRoot: string, name: string, files: Record<string, string>): void {
  const dir = path.join(slicesRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function insertQitem(db: Database.Database, opts: {
  qitemId: string; body: string; sourceSession?: string; destinationSession?: string; state?: string; tier?: string | null;
}): void {
  db.prepare(
    `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, tier)
     VALUES (?, '2026-05-04T00:00:00.000Z', '2026-05-04T00:00:00.000Z', ?, ?, ?, 'routine', ?, ?)`
  ).run(
    opts.qitemId,
    opts.sourceSession ?? "src@r",
    opts.destinationSession ?? "dst@r",
    opts.state ?? "in-progress",
    opts.body,
    opts.tier ?? null,
  );
}

describe("PL-slice-story-view-v0 slices routes", () => {
  let db: Database.Database;
  let slicesRoot: string;
  let dogfoodRoot: string;
  let cleanupDir: string;
  let indexer: SliceIndexer;
  let projector: SliceDetailProjector;
  let app: Hono<SlicesVars>;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema, eventsSchema, streamItemsSchema,
      queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "slices-routes-test-"));
    cleanupDir = base;
    slicesRoot = path.join(base, "slices");
    dogfoodRoot = path.join(base, "dogfood-evidence");
    fs.mkdirSync(slicesRoot, { recursive: true });
    fs.mkdirSync(dogfoodRoot, { recursive: true });
    indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: dogfoodRoot, clock: nodeMonotonicClock });
    projector = new SliceDetailProjector({ reviewFiles: nodeReviewFiles, rigs: new SqliteSliceDetailRigs(db), items: sqliteQueuePorts(db).items, transitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), workflowStepTrails: new SqliteWorkflowStepTrails(db), actionQuestions: new SqliteMissionControlAuditSearch(db), indexer });
    app = buildApp({ indexer, projector });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(cleanupDir, { recursive: true, force: true });
  });

  describe("mission-qualified duplicate names", () => {
    function twoMissions() {
      writeSlice(slicesRoot, "one/slices/shared", { "README.md": "---\nstatus: active\n---\n# One" });
      writeSlice(slicesRoot, "two/slices/shared", { "README.md": "---\nstatus: active\n---\n# Two" });
    }

    it("lists both mission and name pairs without collapsing either", async () => {
      twoMissions();
      const response = await app.request("/api/slices");
      const body = await response.json() as { slices: { name: string; missionId: string | null }[] };
      expect(body.slices.map(({ name, missionId }) => [missionId, name]).sort()).toEqual([["one", "shared"], ["two", "shared"]]);
    });

    it("reports global proof ambiguity for duplicates while preserving unique and scoped proof reads", async () => {
      twoMissions();
      writeSlice(slicesRoot, "one/slices/unique", { "README.md": "# Unique" });
      fs.mkdirSync(path.join(dogfoodRoot, "shared-proof"));
      fs.mkdirSync(path.join(dogfoodRoot, "unique-proof"));
      const response = await app.request("/api/slices");
      const body = await response.json() as { slices: { name: string; hasProofPacket: boolean; proofAmbiguity?: { reason: string; missions: string[] } }[] };
      const duplicates = body.slices.filter((slice) => slice.name === "shared");
      expect(duplicates).toHaveLength(2);
      for (const slice of duplicates) expect(slice).toMatchObject({ hasProofPacket: false, proofAmbiguity: { reason: "proof_ambiguous_across_missions", missions: ["one", "two"] } });
      expect(body.slices.find((slice) => slice.name === "unique")).toMatchObject({ hasProofPacket: true });
      expect(body.slices.find((slice) => slice.name === "unique")?.proofAmbiguity).toBeUndefined();
      const detail = await app.request("/api/slices/shared?mission=two");
      expect((await detail.json() as { proofAmbiguity?: unknown }).proofAmbiguity).toBeUndefined();
      expect(indexer.get("shared", "two")?.proofPacket?.dirName).toBe("shared-proof");
      const scoped = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: dogfoodRoot, missionId: "one", clock: nodeMonotonicClock });
      expect(scoped.get("shared")?.proofPacket?.dirName).toBe("shared-proof");
      expect(scoped.get("shared")?.proofAmbiguity).toBeUndefined();
    });

    it("keeps mission-tagged work with its own duplicate slice", async () => {
      twoMissions();
      insertQitem(db, { qitemId: "q-one", body: "work" });
      insertQitem(db, { qitemId: "q-two", body: "work" });
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["mission:one", "slice:shared"]), "q-one");
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["mission:two", "slice:shared"]), "q-two");
      const first = await app.request("/api/slices/shared?mission=one");
      const second = await app.request("/api/slices/shared?mission=two");
      expect((await first.json() as { qitemIds: string[] }).qitemIds).toEqual(["q-one"]);
      expect((await second.json() as { qitemIds: string[] }).qitemIds).toEqual(["q-two"]);
    });

    it("refuses an unqualified ambiguous detail, document, or proof request with candidates", async () => {
      twoMissions();
      for (const suffix of ["", "/doc/README.md", "/proof-asset/example.png"]) {
        const response = await app.request(`/api/slices/shared${suffix}`);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "slice_name_ambiguous", name: "shared", missions: ["one", "two"] });
      }
    });

    it("keeps unqualified unique and mission-qualified reads available", async () => {
      twoMissions();
      writeSlice(slicesRoot, "one/slices/unique", { "README.md": "# Unique" });
      for (const name of ["shared", "unique"]) {
        const packet = path.join(dogfoodRoot, `${name}-proof`);
        fs.mkdirSync(packet);
        fs.writeFileSync(path.join(packet, "example.png"), "image");
      }
      expect((await app.request("/api/slices/unique")).status).toBe(200);
      expect((await app.request("/api/slices/unique/doc/README.md")).status).toBe(200);
      expect((await app.request("/api/slices/unique/proof-asset/example.png")).status).toBe(200);
      expect((await app.request("/api/slices/shared?mission=two")).status).toBe(200);
      expect((await app.request("/api/slices/shared/doc/README.md?mission=two")).status).toBe(200);
      expect((await app.request("/api/slices/shared/proof-asset/example.png?mission=two")).status).toBe(200);
    });

    it("serves the document from the requested mission", async () => {
      twoMissions();
      const response = await app.request("/api/slices/shared/doc/README.md?mission=two");
      expect(response.status).toBe(200);
      expect((await response.json() as { content: string }).content).toContain("# Two");
    });

    it("uses the mission on a detail request to select the matching slice", async () => {
      twoMissions();
      const first = await app.request("/api/slices/shared?mission=one");
      const second = await app.request("/api/slices/shared?mission=two");
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect((await first.json() as { missionId: string }).missionId).toBe("one");
      expect((await second.json() as { missionId: string }).missionId).toBe("two");
    });
  });

  describe("GET /api/slices (list)", () => {
    it("returns 503 with config-hint when slicesRoot is not configured", async () => {
      const emptyIndexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: "", dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });
      const emptyProjector = new SliceDetailProjector({ reviewFiles: nodeReviewFiles, rigs: new SqliteSliceDetailRigs(db), items: sqliteQueuePorts(db).items, transitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), workflowStepTrails: new SqliteWorkflowStepTrails(db), actionQuestions: new SqliteMissionControlAuditSearch(db), indexer: emptyIndexer });
      const emptyApp = buildApp({ indexer: emptyIndexer, projector: emptyProjector });
      const res = await emptyApp.request("/api/slices");
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string; hint: string };
      expect(body.error).toBe("slices_root_not_configured");
      expect(body.hint).toContain("workspace/missions");
    });

    it("returns slices array sorted by lastActivityAt DESC with totalCount + filter echo", async () => {
      writeSlice(slicesRoot, "alpha", { "README.md": "---\nstatus: active\n---\n# A" });
      writeSlice(slicesRoot, "beta", { "README.md": "---\nstatus: shipped\n---\n# B" });
      const res = await app.request("/api/slices");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { slices: { name: string; status: string }[]; totalCount: number; filter: string };
      expect(body.totalCount).toBe(2);
      expect(body.filter).toBe("all");
      expect(body.slices.map((s) => s.name).sort()).toEqual(["alpha", "beta"]);
    });

    it("?filter=active includes only active slices", async () => {
      writeSlice(slicesRoot, "active-1", { "README.md": "---\nstatus: active\n---\n" });
      writeSlice(slicesRoot, "shipped-1", { "README.md": "---\nstatus: shipped\n---\n" });
      const res = await app.request("/api/slices?filter=active");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { slices: { name: string }[] };
      expect(body.slices.map((s) => s.name)).toEqual(["active-1"]);
    });

    it("?filter=blocked includes parked + blocked statuses", async () => {
      writeSlice(slicesRoot, "parked", { "README.md": "---\nstatus: parked-with-evidence\n---\n" });
      writeSlice(slicesRoot, "active", { "README.md": "---\nstatus: active\n---\n" });
      const res = await app.request("/api/slices?filter=blocked");
      const body = (await res.json()) as { slices: { name: string }[] };
      expect(body.slices.map((s) => s.name)).toEqual(["parked"]);
    });

    it("rejects unknown filter values with 400 + actionable hint", async () => {
      const res = await app.request("/api/slices?filter=bogus");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; hint: string };
      expect(body.error).toBe("filter_invalid");
      expect(body.hint).toContain("active");
      expect(body.hint).toContain("done");
    });
  });

  describe("GET /api/slices/:name (detail)", () => {
    // workspaces-pocg.9.16 (b): a failure the projector lets escape is a named JSON error, never the app-wide plain-text 500.
    it("a projection that throws answers a 500 JSON body naming slice_detail_failed, the slice and the cause", async () => {
      writeSlice(slicesRoot, "x", { "README.md": "---\nstatus: active\n---\n# X\n" });
      vi.spyOn(projector, "project").mockImplementation(() => { throw new Error("database disk image is malformed"); });
      const res = await app.request("/api/slices/x");
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      expect(await res.json()).toEqual({ error: "slice_detail_failed", name: "x", message: "database disk image is malformed" });
    });

    it("returns full payload with all six tab sections", async () => {
      writeSlice(slicesRoot, "x", { "README.md": "---\nstatus: active\n---\n# X\n- [ ] Item 1\n- [x] Item 2\n" });
      const res = await app.request("/api/slices/x");
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "acceptance", "commitRefs", "decisions", "displayName", "docs",
        "lastActivityAt", "missionId", "name", "qitemIds", "railItem", "rawStatus", "readiness",
        "slicePath", "status", "story", "tests", "topology", "unavailable", "workflowBinding",
      ]);
      expect(body["unavailable"]).toEqual([]);
      const acc = (body["acceptance"] as { totalItems: number; doneItems: number; percentage: number });
      expect(acc.totalItems).toBe(2);
      expect(acc.doneItems).toBe(1);
      expect(acc.percentage).toBe(50);
    });

    it("returns 404 for unknown slice", async () => {
      const res = await app.request("/api/slices/nope-not-real");
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string; name: string };
      expect(body.error).toBe("slice_not_found");
      expect(body.name).toBe("nope-not-real");
    });

    it("decisions tab pulls mission_control_actions filtered by qitem chain", async () => {
      writeSlice(slicesRoot, "mc-action-test", { "README.md": "---\nstatus: active\n---\n" });
      insertQitem(db, { qitemId: "q-mc-1", body: "mc-action-test work" });
      db.prepare(
        `INSERT INTO mission_control_actions
           (action_id, action_verb, qitem_id, actor_session, acted_at, before_state_json, after_state_json, reason, annotation)
         VALUES (?, 'approve', 'q-mc-1', 'human@r', '2026-05-04T01:00:00.000Z', '{"state":"pending"}', '{"state":"closed"}', NULL, 'looks good')`
      ).run("01HXX0000000000000000ACTID");
      const res = await app.request("/api/slices/mc-action-test");
      const body = (await res.json()) as { decisions: { rows: { verb: string; actor: string; reason: string }[] } };
      expect(body.decisions.rows).toHaveLength(1);
      expect(must(body.decisions.rows[0]).verb).toBe("approve");
      expect(must(body.decisions.rows[0]).actor).toBe("human@r");
      expect(must(body.decisions.rows[0]).reason).toBe("looks good");
    });

    it("serves a decision's and a story action's time as the text the action log holds (workspaces-pocg.15)", async () => {
      writeSlice(slicesRoot, "mc-text-test", { "README.md": "---\nstatus: active\n---\n" });
      insertQitem(db, { qitemId: "q-mc-t", body: "mc-text-test work" });
      db.prepare(
        `INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, annotation)
         VALUES ('01HXX0000000000000000TEXTA', 'annotate', 'q-mc-t', 'human@r', '2026-05-04 01:00:00', 'kept')`
      ).run();
      const res = await app.request("/api/slices/mc-text-test");
      const body = objectOf(await res.json(), "slice");
      const decisions = objectsOf(objectOf(body["decisions"], "decisions")["rows"], "decision rows");
      const events = objectsOf(objectOf(body["story"], "story")["events"], "story events");
      expect(decisions.map((r) => r["ts"])).toEqual(["2026-05-04 01:00:00"]);
      expect(events.filter((e) => stringOf(e["kind"], "kind").startsWith("mission_control.")).map((e) => e["ts"])).toEqual(["2026-05-04 01:00:00"]);
    });

    it("decisions tab lists the newest decision first, and an absent action log leaves the page composed with no decisions", async () => {
      writeSlice(slicesRoot, "mc-order-test", { "README.md": "---\nstatus: active\n---\n" });
      insertQitem(db, { qitemId: "q-mc-2", body: "mc-order-test work" });
      const ins = db.prepare(
        `INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, annotation)
         VALUES (?, ?, 'q-mc-2', 'human@r', ?, ?)`
      );
      ins.run("01HXX0000000000000000OLDER", "annotate", "2026-05-04T01:00:00.000Z", "first");
      ins.run("01HXX0000000000000000NEWER", "approve", "2026-05-04T02:00:00.000Z", "second");
      const res = await app.request("/api/slices/mc-order-test");
      const body = (await res.json()) as { decisions: { rows: { actionId: string; verb: string }[] } };
      expect(body.decisions.rows.map((r) => r.verb)).toEqual(["approve", "annotate"]);
      db.exec("DROP TABLE mission_control_actions");
      const bare = await app.request("/api/slices/mc-order-test");
      expect(bare.status).toBe(200);
      const bareBody = (await bare.json()) as { decisions: { rows: unknown[] }; unavailable: unknown[] };
      expect(bareBody.decisions.rows).toEqual([]);
      expect(bareBody.unavailable).toEqual([]);
    });

    it("topology tab groups slice seats by rig with totalSeats aggregate", async () => {
      writeSlice(slicesRoot, "topo-test", { "README.md": "---\nstatus: active\n---\n" });
      insertQitem(db, { qitemId: "q-1", body: "topo-test", sourceSession: "alpha@rig-a", destinationSession: "beta@rig-a" });
      insertQitem(db, { qitemId: "q-2", body: "topo-test", sourceSession: "alpha@rig-a", destinationSession: "gamma@rig-b" });
      const res = await app.request("/api/slices/topo-test");
      const body = (await res.json()) as { topology: { affectedRigs: { rigName: string; sessionNames: string[] }[]; totalSeats: number } };
      expect(body.topology.totalSeats).toBe(3);
      const byRig = new Map(body.topology.affectedRigs.map((r) => [r.rigName, r.sessionNames]));
      expect(byRig.get("rig-a")?.sort()).toEqual(["alpha@rig-a", "beta@rig-a"]);
      expect(byRig.get("rig-b")).toEqual(["gamma@rig-b"]);
    });

    it("badges accepted dogfood reports as pass even when the narrative mentions blocked/failed repro history", async () => {
      writeSlice(slicesRoot, "proof-badge-slice", { "README.md": "---\nstatus: shipped\n---\n" });
      const dir = path.join(dogfoodRoot, "proof-badge-slice-20260504");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "accepted-dogfood.md"), [
        "# Proof",
        "",
        "## Result",
        "",
        "ACCEPT after local dogfood fix commit.",
        "",
        "The headed dogfood passed after fixing one console issue.",
        "",
        "Repro notes mention a hold verb that became blocked and a red-first test that failed before the fix.",
      ].join("\n"));

      const res = await app.request("/api/slices/proof-badge-slice");
      const body = (await res.json()) as {
        tests: {
          proofPackets: { passFailBadge: string }[];
          aggregate: { passCount: number; failCount: number };
        };
      };

      expect(must(body.tests.proofPackets[0]).passFailBadge).toBe("pass");
      expect(body.tests.aggregate).toEqual({ passCount: 1, failCount: 0 });
    });
  });

  describe("GET /api/slices/:name/proof-asset/* (named proof assets)", () => {
    it("serves a screenshot file with image/png Content-Type", async () => {
      writeSlice(slicesRoot, "proof-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "proof-slice-20260504");
      fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
      fs.writeFileSync(path.join(dir, "screenshots", "shot.png"), "fake-png-bytes");
      const res = await app.request("/api/slices/proof-slice/proof-asset/screenshots/shot.png");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("cache-control")).toContain("max-age");
    });

    it("serves an mp4 video with video/mp4 Content-Type", async () => {
      writeSlice(slicesRoot, "video-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "video-slice-20260504");
      fs.mkdirSync(path.join(dir, "videos"), { recursive: true });
      fs.writeFileSync(path.join(dir, "videos", "demo.mp4"), "fake-mp4");
      const res = await app.request("/api/slices/video-slice/proof-asset/videos/demo.mp4");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
    });

    it("serves 206 + Accept-Ranges + exactly 100 bytes for proof video assets", async () => {
      writeSlice(slicesRoot, "range-video-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "range-video-slice-20260504");
      fs.mkdirSync(path.join(dir, "videos"), { recursive: true });
      fs.writeFileSync(path.join(dir, "videos", "demo.mp4"), Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251)));

      const res = await app.request("/api/slices/range-video-slice/proof-asset/videos/demo.mp4", {
        headers: { Range: "bytes=0-99" },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(res.headers.get("content-range")).toBe("bytes 0-99/1000");
      expect(res.headers.get("content-length")).toBe("100");
      expect(res.headers.get("content-type")).toBe("video/mp4");

      const body = new Uint8Array(await res.arrayBuffer());
      expect(body.length).toBe(100);
      expect(body[0]).toBe(0);
      expect(body[99]).toBe(99);
    });

    it.each(["bytes=-0", "bytes=1000-"])("rejects unsatisfiable proof asset range %s", async (range) => {
      writeSlice(slicesRoot, "invalid-range-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "invalid-range-slice-20260504", "videos");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "demo.mp4"), Buffer.alloc(1000));
      const res = await app.request("/api/slices/invalid-range-slice/proof-asset/videos/demo.mp4", {
        headers: { Range: range },
      });
      expect(res.status).toBe(416);
      expect(res.headers.get("Content-Range")).toBe("bytes */1000");
    });

    it.each(["bytes=-1000", "bytes=-2000"])("serves a whole proof asset for long suffix %s", async (range) => {
      writeSlice(slicesRoot, "suffix-video-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "suffix-video-slice-20260504", "videos");
      fs.mkdirSync(dir, { recursive: true });
      const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
      fs.writeFileSync(path.join(dir, "demo.mp4"), bytes);
      const res = await app.request("/api/slices/suffix-video-slice/proof-asset/videos/demo.mp4", {
        headers: { Range: range },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("Content-Range")).toBe("bytes 0-999/1000");
      expect(res.headers.get("Content-Length")).toBe("1000");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(bytes));
    });

    it("rejects path-traversal attempts with 400", async () => {
      writeSlice(slicesRoot, "trav-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "trav-slice-20260504");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "ok.md"), "");
      const res = await app.request("/api/slices/trav-slice/proof-asset/..%2F..%2Fetc%2Fpasswd");
      expect(res.status).toBe(400);
    });

    it("returns 404 when proof packet exists but the relPath isn't inside it", async () => {
      writeSlice(slicesRoot, "p404-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "p404-slice-20260504");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "real.md"), "");
      const res = await app.request("/api/slices/p404-slice/proof-asset/missing.png");
      expect(res.status).toBe(404);
    });

    it("returns 404 when slice has no proof packet at all", async () => {
      writeSlice(slicesRoot, "no-proof", { "README.md": "---\n---\n" });
      const res = await app.request("/api/slices/no-proof/proof-asset/anything.png");
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("proof_packet_not_found");
    });
  });

  describe("GET /api/slices/:name/doc/* (Docs tab)", () => {
    it("returns markdown content for a slice doc", async () => {
      writeSlice(slicesRoot, "doc-slice", { "README.md": "---\n---\n# Hello\nbody" });
      const res = await app.request("/api/slices/doc-slice/doc/README.md");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { relPath: string; content: string };
      expect(body.relPath).toBe("README.md");
      expect(body.content).toContain("# Hello");
    });

    it("rejects path-traversal attempts", async () => {
      writeSlice(slicesRoot, "doc-trav", { "README.md": "---\n---\n" });
      const res = await app.request("/api/slices/doc-trav/doc/..%2F..%2Fetc%2Fpasswd");
      expect(res.status).toBe(400);
    });
  });

  describe("Route-order discipline (Phase A R1 lesson)", () => {
    it("literal /api/slices is not shadowed by /:name", async () => {
      writeSlice(slicesRoot, "list", { "README.md": "---\n---\n" });
      const res = await app.request("/api/slices");
      expect(res.status).toBe(200);
      // Body is the LIST envelope, NOT a per-slice payload.
      const body = (await res.json()) as { slices: unknown; totalCount: unknown };
      expect(body).toHaveProperty("slices");
      expect(body).toHaveProperty("totalCount");
    });

    it("proof-asset path is not shadowed by /:name catchall", async () => {
      writeSlice(slicesRoot, "ord-slice", { "README.md": "---\n---\n" });
      const dir = path.join(dogfoodRoot, "ord-slice-20260504");
      fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
      fs.writeFileSync(path.join(dir, "screenshots", "x.png"), "px");
      const res = await app.request("/api/slices/ord-slice/proof-asset/screenshots/x.png");
      expect(res.status).toBe(200);
      // Asserts the response is the binary asset, not the JSON detail
      // payload (which would have content-type application/json).
      expect(res.headers.get("content-type")).toBe("image/png");
    });
  });

  // V0.3.1 slice 17 founder-walk-workspace-state-correctness (walk item 8 — Explorer auto-show). POST /api/slices/refresh drops both
  // indexer caches so newly-created slice / mission folders show up
  // without a daemon restart.
  describe("POST /api/slices/refresh", () => {
    it("returns 200 + drops the listing cache so freshly-created slices appear", async () => {
      writeSlice(slicesRoot, "before-slice", { "README.md": "---\n---\n" });
      // Prime the cache via a list call
      const first = await app.request("/api/slices");
      const firstList = (await first.json()) as { slices: { name: string }[] };
      expect(firstList.slices.map((s) => s.name)).toEqual(["before-slice"]);

      // Add another slice on disk AFTER cache primed
      writeSlice(slicesRoot, "after-slice", { "README.md": "---\n---\n" });
      // Without refresh, the cached list should still be stale
      const stale = await app.request("/api/slices");
      const staleList = (await stale.json()) as { slices: { name: string }[] };
      expect(staleList.slices.map((s) => s.name).sort()).toEqual(["before-slice"]);

      // Trigger refresh
      const refresh = await app.request("/api/slices/refresh", { method: "POST" });
      expect(refresh.status).toBe(200);
      const refreshBody = (await refresh.json()) as { ok: boolean };
      expect(refreshBody.ok).toBe(true);

      // Now the list call picks up the new slice
      const fresh = await app.request("/api/slices");
      const freshList = (await fresh.json()) as { slices: { name: string }[] };
      expect(freshList.slices.map((s) => s.name).sort()).toEqual(["after-slice", "before-slice"]);
    });

    it("returns 503 when indexer is not wired", async () => {
      const bareApp = new Hono();
      bareApp.route("/api/slices", slicesRoutes());
      const res = await bareApp.request("/api/slices/refresh", { method: "POST" });
      expect(res.status).toBe(503);
    });
  });

  describe("GET /api/slices?refresh=1", () => {
    it("drops the listing cache before returning the list", async () => {
      writeSlice(slicesRoot, "before-slice", { "README.md": "---\n---\n" });
      const first = await app.request("/api/slices");
      const firstList = (await first.json()) as { slices: { name: string }[] };
      expect(firstList.slices.map((s) => s.name)).toEqual(["before-slice"]);

      writeSlice(slicesRoot, "after-slice", { "README.md": "---\n---\n" });
      const stale = await app.request("/api/slices");
      const staleList = (await stale.json()) as { slices: { name: string }[] };
      expect(staleList.slices.map((s) => s.name)).toEqual(["before-slice"]);

      const fresh = await app.request("/api/slices?refresh=1");
      const freshList = (await fresh.json()) as { slices: { name: string }[] };
      expect(freshList.slices.map((s) => s.name).sort()).toEqual(["after-slice", "before-slice"]);
    });
  });
});

// ---------------------------------------------------------------------------
// qitem-render-driver #3 — the HTTP contract behind the sidebar badge.
//
// Host evidence: GET /api/slices emits qitemCount=355 for placeholder slices
// while siblings emit 1/1/2. The indexer-level discriminator lives in
// slice-indexer.test.ts; THIS pins the observable the UI actually consumes —
// the route response — on a MODERN multi-slice mission (a sibling carries
// typed `slice:` membership) where the zero-typed target authors no rail item
// (railItem therefore defaults to missionId).
// ---------------------------------------------------------------------------

describe("qitem-render-driver #3 — GET /api/slices qitemCount does not leak mission-wide rows", () => {
  let db: Database.Database;
  let cleanup: string;
  let missionsRoot: string;
  let app: Hono<SlicesVars>;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-leak', 'rig')`).run();
    cleanup = fs.mkdtempSync(path.join(os.tmpdir(), "slices-routes-leak-"));
    missionsRoot = path.join(cleanup, "missions");
    const slices = path.join(missionsRoot, "release-x", "slices");
    writeSlice(slices, "01-typed-sibling", { "README.md": "---\nstatus: active\n---\n# sibling\n" });
    writeSlice(slices, "02-placeholder", { "README.md": "---\nstatus: placeholder\n---\n# placeholder\n" });
    // Modern signal: typed membership exists in this mission.
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tags, body)
       VALUES ('q-typed-sibling', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z', 'a@r', 'b@r', 'in-progress', 'routine', ?, 'no name mention')`,
    ).run(JSON.stringify(["slice:01-typed-sibling"]));
    // Mission-scope rows — the 355-class rows.
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tags, body)
       VALUES ('q-mission-tag', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z', 'a@r', 'b@r', 'in-progress', 'routine', ?, 'no slice mention')`,
    ).run(JSON.stringify(["mission:release-x"]));
    insertQitem(db, { qitemId: "q-mission-body", body: "advance the release-x mission" });
    const indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: missionsRoot, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });
    const projector = new SliceDetailProjector({ reviewFiles: nodeReviewFiles, rigs: new SqliteSliceDetailRigs(db), items: sqliteQueuePorts(db).items, transitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), workflowStepTrails: new SqliteWorkflowStepTrails(db), actionQuestions: new SqliteMissionControlAuditSearch(db), indexer });
    app = buildApp({ indexer, projector });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(cleanup, { recursive: true, force: true });
  });

  it("RED: the zero-typed target's qitemCount is 0 in the /api/slices response, while the typed sibling keeps its own count", async () => {
    const res = await app.request("/api/slices?filter=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { slices: { name: string; qitemCount: number }[] };
    const byName = new Map(body.slices.map((s) => [s.name, s.qitemCount]));
    expect(byName.get("02-placeholder"), "the number the sidebar badge renders for the placeholder slice").toBe(0);
    // Sibling semantics preserved: typed membership still counted, and the
    // mission-scope rows do not inflate it either.
    expect(byName.get("01-typed-sibling"), "typed sibling keeps exactly its typed membership").toBe(1);
  });
});
