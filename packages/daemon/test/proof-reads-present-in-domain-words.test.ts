import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-ca02.2 (slice B of ca02, nzmp F003 / HEX-002): the four domain readers that hand proof judgments a file port
// (execution-view, project-lifecycle-compiler, review/gather, slices/slice-detail-projector) used to turn node's ENOENT into
// "no file" themselves. The port now answers that in the domain's words (readTextIfPresent / readBytesIfPresent: null when
// nothing is there), mapped from errno in the node adapter.
//
// The oracle: the same fixture read through the node adapter and through a port that says "missing" in its own words,
// with no errno code, must project the same readiness. At base the domain read only `readText`, saw an error with no
// ENOENT code, and refused a file that is merely absent.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { compileProjectLifecycle } from "../src/domain/workflow/ports.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { instantOf } from "../src/domain/time-values.js";

/** A port that says a file is missing in its own words: `readText`/`readBytes` throw an error with no errno code, and the
 *  presence readers answer null. Every other member is the node adapter's. */
function inOwnWords<T extends { readText(p: string): string; readBytes(p: string): Uint8Array }>(files: T): T {
  const missing = (p: string) => new Error(`nothing is at ${p}`);
  return {
    ...files,
    readText: (p: string) => { if (!existsSync(p)) throw missing(p); return files.readText(p); },
    readBytes: (p: string) => { if (!existsSync(p)) throw missing(p); return files.readBytes(p); },
    readTextIfPresent: (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    readBytesIfPresent: (p: string) => (existsSync(p) ? readFileSync(p) : null),
  };
}

const SLICE = "03-shared-by-label";
const SLICE_FIXTURE = resolve(import.meta.dirname, "fixtures", "progress-review-done-coherence", SLICE);
const PROFILE = parse(readFileSync(new URL("../../../docs/reference/project-release-profile.yaml", import.meta.url), "utf8")) as Record<string, unknown>;

describe("workspaces-ca02.2: a proof file that is not there reads as absent through the port's own words", () => {
  let db: Database.Database;
  let root: string;
  let slicesRoot: string;
  let missionPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    root = realpathSync(mkdtempSync(join(tmpdir(), "ca02-2-")));
    // One project, one mission, one slice copied from the frozen coherence fixture: it has no SPEC.md, so every
    // proof-contract read meets a file that is not there.
    writeFileSync(join(root, "project.yaml"), stringify(PROFILE));
    missionPath = join(root, "missions", "m1");
    slicesRoot = join(missionPath, "slices");
    mkdirSync(slicesRoot, { recursive: true });
    // The mission names the slice, so mission readiness reads it (and through it the missing SPEC.md).
    writeFileSync(join(missionPath, "mission.yaml"), stringify({ kind: "mission", metadata: { name: "m1", status: "active" },
      composition: { slices: [{ ref: `slices/${SLICE}/slice.yaml`, order: 1, active: true }] } }));
    cpSync(SLICE_FIXTURE, join(slicesRoot, SLICE), { recursive: true });
    writeFileSync(join(slicesRoot, SLICE, "slice.yaml"), stringify({ kind: "slice", metadata: { id: SLICE }, composition: { mission: "../../mission.yaml" } }));
    expect(existsSync(join(slicesRoot, SLICE, "SPEC.md"))).toBe(false);
  });
  afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  const indexer = () => new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });

  it("project-lifecycle-compiler: the compilation is the same", () => {
    const node = compileProjectLifecycle({ missionPath, operationKey: "release", files: nodeLifecycleFiles });
    expect(node.readiness).toMatchObject({ slices: [{ scope: SLICE }] });
    expect(compileProjectLifecycle({ missionPath, operationKey: "release", files: inOwnWords(nodeLifecycleFiles) })).toEqual(node);
  });

  it("execution-view: the mission and project readiness are the same", async () => {
    const view = async (files: typeof nodeExecutionViewFiles) => {
      const ports = sqliteQueuePorts(db);
      const out = await buildExecutionView({ clock: queueClock(() => new Date()),  rigsRoot: testSharedDocsRigsRoot, repository: createNodeWorkspaceRepository(), sessions: new SqliteExecutionViewSessions(db), files,
        watchdogJobs: ports.watchdogJobs, queueItems: ports.items, queueWakes: ports.wakes, queueTransitions: ports.transitions, workflowInstances: new SqliteWorkflowInstances(db),
        specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())), slicesRoot: () => join(root, "missions"),
        buildInfo: { semver: null, commit: null, dirty: null, builtAt: null } }, { mission: "m1" }) as { readiness: unknown; project_readiness: unknown };
      return { readiness: out.readiness, project_readiness: out.project_readiness };
    };
    const node = await view(nodeExecutionViewFiles);
    expect(node.readiness).toMatchObject({ slices: [{ scope: SLICE }] });
    expect(await view(inOwnWords(nodeExecutionViewFiles))).toEqual(node);
  });

  it("review/gather: the composed slice is the same", () => {
    const compose = (files: typeof nodeReviewFiles) => new ReviewGatherer({ files, queueTransitions: new SqliteQueueTransitions(db), queueItems: new SqliteQueueItems(db),
      repository: createNodeWorkspaceRepository(), records: new SqliteReviewRecords(db), actionQuestions: new SqliteMissionControlAuditSearch(db), indexer: indexer(),
      gitRepoPath: null, clock: { now: () => instantOf(new Date("2026-07-11T00:00:00.000Z")) } }).composeSlice(SLICE);
    const node = compose(nodeReviewFiles);
    expect(node).toBeTruthy();
    expect(compose(inOwnWords(nodeReviewFiles))).toEqual(node);
  });

  it("slices/slice-detail-projector: the projected slice is the same", () => {
    const project = (files: typeof nodeReviewFiles) => {
      const ix = indexer();
      const ports = sqliteQueuePorts(db);
      const projector = new SliceDetailProjector({ reviewFiles: files, rigs: new SqliteSliceDetailRigs(db), items: ports.items, transitions: ports.transitions,
        workflowInstances: new SqliteWorkflowInstances(db), workflowStepTrails: new SqliteWorkflowStepTrails(db), actionQuestions: new SqliteMissionControlAuditSearch(db),
        indexer: ix, workflowSpecCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())) });
      const slice = ix.get(SLICE);
      expect(slice).toBeTruthy();
      return projector.project(must(slice));
    };
    const node = project(nodeReviewFiles);
    expect(project(inOwnWords(nodeReviewFiles))).toEqual(node);
  });
});
