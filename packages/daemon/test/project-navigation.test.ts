import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import type { SliceIndexes } from "../src/domain/slices/slice-indexes.js";
import { SqliteSliceIndexes } from "../src/adapters/sqlite-slice-indexes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { scopesRoutes } from "../src/routes/scopes.js";
import { viewsRoutes } from "../src/routes/views.js";
import { slicesRoutes } from "../src/routes/slices.js";
import { selectCatalogProject } from "../src/domain/workspace/project-catalog.js";
import { workSource, projectMission, type ProjectRead } from "../src/domain/workspace/project-read.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
const reader = createNodeFileIo().reader;
interface NavSlice { dirName: string; intent?: string; error?: string }
interface NavMission { mission: string; error?: string; slices: NavSlice[] }
interface NavBody {
  error?: string;
  qitemIds?: string[];
  readErrors?: unknown[];
  missions?: NavMission[];
  projects?: ProjectRead[];
}
let root: string, app: Hono<{ Variables: Record<string, unknown> }>, db: ReturnType<typeof createDb>, indexer: SliceIndexer;
function file(name: string, text: string) { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, text); }
function source(text: string) { return `---\nid: same-id\nstatus: active\n---\n# Same name\n\n## Intent\n\n${text}\n`; }
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "s03-projects-")));
  file(path.join(root, "workspace.yaml"), "projects:\n  - id: a\n    root: a\n  - id: b\n    root: b\n");
  for (const id of ["a", "b"]) {
    file(path.join(root, id, "project.yaml"), `metadata:\n  id: ${id}\n  name: Same project\n`);
    file(path.join(root, id, "SPEC.md"), source(`${id} project only`));
    file(path.join(root, id, "missions/release-x/SPEC.md"), source(`${id} mission only`));
    file(path.join(root, id, "missions/release-x/slices/01-story/SPEC.md"), source(`${id} slice only`));
  }
  db = createDb(); migrate(db, ALL_MIGRATIONS);
  for (const id of ["a", "b", "unscoped"]) db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,tags,body) VALUES(?,?,?,?,?,'in-progress','normal','light',?,?)")
    .run(`qitem-${id}`, "2026-09-10T00:00:00Z", "2026-09-10T00:00:00Z", "root@test", `${id}@test`, JSON.stringify(["mission:release-x", "slice:same-id", ...(id === "unscoped" ? [] : [`project:${id}`])]), `${id} work`);
  const projector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock });
  projector.setExecutionDeps({ clock: queueClock(() => new Date()),  rigsRoot: testSharedDocsRigsRoot, repository: createNodeWorkspaceRepository(), sessions: new SqliteExecutionViewSessions(db), files: nodeExecutionViewFiles, watchdogJobs: sqliteQueuePorts(db).watchdogJobs, queueItems: sqliteQueuePorts(db).items, queueWakes: sqliteQueuePorts(db).wakes, queueTransitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())), slicesRoot: () => path.join(root, "b/missions") });
  indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), indexes: new SqliteSliceIndexes(db), slicesRoot: path.join(root, "b/missions"), dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });
  const detail = new SliceDetailProjector({ reviewFiles: nodeReviewFiles, rigs: new SqliteSliceDetailRigs(db), items: sqliteQueuePorts(db).items, transitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), workflowStepTrails: new SqliteWorkflowStepTrails(db), actionQuestions: new SqliteMissionControlAuditSearch(db), indexer });
  app = new Hono<{ Variables: Record<string, unknown> }>();
  app.use("*", async(c, next) => {
    const context = {
      fileIo: createNodeFileIo(),
      settingsStore: { resolveOne: (key: string) => ({ value: key === "workspace.root" ? root : path.join(root, "workspace.yaml") }) },
      viewProjector: projector, sliceIndexer: indexer, sliceDetailProjector: detail,
    };
    for (const [key, value] of Object.entries(context)) c.set(key, value);
    await next();
  });
  app.route("/api/scopes", scopesRoutes()); app.route("/api/views", viewsRoutes()); app.route("/api/slices", slicesRoutes());
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
async function get(url: string) { const response = await app.request(url); return { status: response.status, body: (await response.json()) as NavBody }; }
describe("catalog project identity across work reads", () => {
  it("uses the supplied project slice index and preserves project and mission scope", async () => {
    const forProject = vi.fn(({ slicesRoot, projectId, missionId }: { slicesRoot: string; projectId: string; missionId: string }) =>
      new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: null, projectId, missionId, clock: nodeMonotonicClock }));
    Object.assign(indexer, { indexes: { forProject } });
    const detail = await get("/api/slices/01-story?mission=release-x&project=a");
    expect(detail.status).toBe(200);
    expect(forProject).toHaveBeenCalledOnce();
    expect(forProject).toHaveBeenCalledWith({ slicesRoot: path.join(root, "a/missions"), projectId: "a", missionId: "release-x" });
    expect(detail.body).toMatchObject({ qitemIds: ["qitem-a"] });
  });

  it("accepts a structural in-memory project index at the route", async () => {
    const existing = indexer.get("01-story");
    expect(existing).not.toBeNull();
    if (!existing) throw new Error("fixture slice missing");
    const fake: SliceIndexes = { forProject: () => ({ get: (name: string) => name === "01-story" ? { ...existing, qitemIds: ["qitem-fake"] } : null }) };
    Object.assign(indexer, { indexes: fake });
    const detail = await get("/api/slices/01-story?mission=release-x&project=a");
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ qitemIds: ["qitem-fake"] });
  });

  it("reports unavailable when the project slice index port is missing", async () => {
    Object.assign(indexer, { indexes: undefined });
    const detail = await get("/api/slices/01-story?mission=release-x&project=a");
    expect(detail.status).toBe(503);
    expect(detail.body).toMatchObject({ error: "slices_indexer_unavailable" });
  });

  it("keeps healthy missions and children reachable beside malformed source, then recovers", async () => {
    const bad = path.join(root, "a/missions/release-x/slices/02-bad/SPEC.md");
    file(bad, "---\nstatus: retired by another slice\n  kept for REASONING: preserve the original decision.\n---\n# Bad source\n");
    file(path.join(root, "a/missions/bad-mission/SPEC.md"), "---\nid: [broken\n---\n");
    file(path.join(root, "a/missions/healthy/SPEC.md"), source("healthy mission"));
    let scopes = await get("/api/scopes?detail=1&project=a");
    expect(scopes.status).toBe(200);
    expect(scopes.body.readErrors).toEqual([]);
    expect(must(scopes.body.missions).map((m) => m.mission).sort()).toEqual(["bad-mission", "healthy", "release-x"]);
    const mission = must(must(scopes.body.missions).find((m) => m.mission === "release-x"));
    expect(must(mission.slices.find((s) => s.dirName === "01-story")).intent).toBe("a slice only");
    const failed = must(mission.slices.find((s) => s.dirName === "02-bad"));
    expect(failed.error).toContain("Invalid frontmatter");
    expect(failed.error).toContain(bad);
    expect(failed.error).not.toContain("status: retired");
    expect(must(must(scopes.body.missions).find((m) => m.mission === "bad-mission")).error).toContain("Invalid frontmatter");
    expect((await get("/api/scopes?mission=release-x&detail=1&project=a")).status).toBe(200);
    expect((await get("/api/views/execution?mission=release-x&project=a")).status).toBe(200);
    expect((await get("/api/slices/01-story?mission=release-x&project=a")).status).toBe(200);
    expect((await get("/api/scopes/slice?mission=release-x&slice=02-bad&project=a")).body.error).toBe("source_invalid");
    file(bad, source("repaired slice"));
    scopes = await get("/api/scopes?detail=1&project=a");
    const repaired = must(must(must(scopes.body.missions).find((m) => m.mission === "release-x")).slices.find((s) => s.dirName === "02-bad"));
    expect(repaired.error).toBeUndefined(); expect(repaired.intent).toBe("repaired slice");
  });
  it("shares CLI catalog selection, preserves equal work IDs and filters execution/queue membership", async () => {
    const catalog = await get("/api/scopes/projects"); expect(must(catalog.body.projects).map((p) => p.id)).toEqual(["a", "b"]);
    for (const id of ["a", "b"]) {
      expect(selectCatalogProject(reader, path.join(root, "workspace.yaml"), id)?.root).toBe(path.join(root, id));
      const scopes = await get(`/api/scopes?detail=1&project=${id}`);
      expect(must(must(must(scopes.body.missions)[0]).slices[0]).intent).toBe(`${id} slice only`);
      const execution = await get(`/api/views/execution?mission=release-x&project=${id}`);
      expect(execution.status).toBe(200);
      expect(JSON.stringify(execution.body)).toContain(`qitem-${id}`);
      expect(JSON.stringify(execution.body)).not.toContain(`qitem-${id === "a" ? "b" : "a"}`);
      expect(JSON.stringify(execution.body)).not.toContain("qitem-unscoped");
      const detail = await get(`/api/slices/01-story?mission=release-x&project=${id}`);
      expect(detail.status).toBe(200); expect(detail.body.qitemIds).toEqual([`qitem-${id}`]);
    }
  });
  it("reports removed, changed, malformed and escaping sources without substituting another project", async () => {
    fs.renameSync(path.join(root, "a/SPEC.md"), path.join(root, "a/SPEC.retained.md"));
    let scopes = await get("/api/scopes?detail=1&project=a"); expect(scopes.status).toBe(409); expect(scopes.body.error).toBe("project_unavailable");
    expect(JSON.stringify(scopes.body)).not.toContain("b slice only");
    expect((await get("/api/scopes?detail=1&project=b")).status).toBe(200);
    file(path.join(root, "a/SPEC.md"), source("a restored"));
    expect((await get("/api/scopes?project=a&projectRoot=wrong-root")).body.error).toBe("project_changed");
    file(path.join(root, "a/missions/release-x/slices/01-story/SPEC.md"), "---\nid: [broken\n---\n");
    scopes = await get("/api/scopes?detail=1&project=a"); expect(must(must(must(scopes.body.missions)[0]).slices[0]).error).toContain("Invalid frontmatter"); expect(scopes.body.readErrors).toEqual([]);
    expect((await get("/api/views/execution?project=a&mission=../b")).status).toBe(409);
    fs.renameSync(path.join(root, "a/missions"), path.join(root, "a/missions-retained"));
    fs.symlinkSync(path.join(root, "b/missions"), path.join(root, "a/missions"));
    expect((await get("/api/scopes?project=a")).status).toBe(409);
    file(path.join(root, "workspace.yaml"), "projects: [broken");
    expect((await get("/api/scopes/projects")).status).toBe(409);
  });
  it("keeps missing and permission errors local while retaining containment refusal", async () => {
    const project = must(must((await get("/api/scopes/projects")).body.projects)[0]);
    const missing = path.join(root, "a/missions/release-x/slices/02-missing"); fs.mkdirSync(missing);
    expect(() => workSource(reader, project.root, missing)).toThrow("No work source");
    expect(() => projectMission(reader, project, "release-x")).not.toThrow();
    const denied = path.join(root, "a/missions/release-x/slices/03-denied/SPEC.md"); file(denied, source("private")); fs.chmodSync(denied, 0);
    try {
      expect(() => workSource(reader, project.root, path.dirname(denied))).toThrow(/EACCES/);
      const result = (await get("/api/scopes?detail=1&project=a")).body;
      expect(result.readErrors).toEqual([]);
      expect(must(must(must(result.missions)[0]).slices.find((s) => s.dirName === "02-missing")).error).toContain("No work source");
      expect(must(must(must(result.missions)[0]).slices.find((s) => s.dirName === "03-denied")).error).toContain("EACCES");
      expect(must(must(must(result.missions)[0]).slices.find((s) => s.dirName === "01-story")).intent).toBe("a slice only");
    } finally { fs.chmodSync(denied, 0o600); }
    fs.symlinkSync(path.join(root, "b/missions/release-x/slices/01-story"), path.join(root, "a/missions/release-x/slices/escape"));
    expect(() => projectMission(reader, project, "release-x")).toThrow("outside selected project");
    expect((await get("/api/views/execution?project=a&mission=release-x")).status).toBe(409);
  });
});
