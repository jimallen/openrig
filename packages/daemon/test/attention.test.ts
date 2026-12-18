import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { fileIoMiddleware } from "./helpers/file-io-middleware.js";
import { expect, it, vi } from "vitest";
import { instantOf } from "../src/domain/time-values.js";
import { inventoryOver, seatInventoryMiddleware } from "./helpers/seat-inventory.js";
import { Hono } from "hono";
import { mkdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { HealthProjectionService, type HealthDetectorObservation, type HealthObservationSource } from "../src/domain/health/health-detectors.js";
import { readNodeSliceReadiness as readSliceReadiness, recordNodeJudgment as recordJudgment } from "../src/adapters/node-proof-fs.js";
import { attentionRoutes } from "../src/routes/attention.js";
import { SqliteAttentionBoard } from "../src/adapters/sqlite-attention-board.js";
import type { AttentionRead } from "../src/attention-surface.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { instanceStoreOf, provideWorkflowStores, trailLogOf } from "./helpers/workflow-stores.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

function fixture(extraHealth: (health: HealthDetectorObservation) => HealthObservationSource[] = () => [], includeSeatOracle = false) {
  const root = mkTemp(join(tmpdir(), "attention-test-"));
  const write = (file: string, body: object | string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, typeof body === "string" ? body : YAML.stringify(body)); };
  write(join(root, "workspace.yaml"), { projects: ["a", "b"].map(id => ({ id, root: `./${id}` })) });
  for (const id of ["a", "b"]) {
    write(join(root, id, "project.yaml"), { metadata: { id }, proofPolicy: { judges: ["judge@fixture"] } });
    write(join(root, id, "SPEC.md"), `${id} project source`);
    write(join(root, id, "missions/release/mission.yaml"), { kind: "mission", metadata: { name: "release", status: "active" }, composition: { slices: [{ ref: "slices/01-story/slice.yaml", order: 1, active: true }] } });
    write(join(root, id, "missions/release/SPEC.md"), `${id} mission source`);
    write(join(root, id, "missions/release/slices/01-story/slice.yaml"), { kind: "slice", metadata: { id: "story", status: "active" } });
    write(join(root, id, "missions/release/slices/01-story/SPEC.md"), `# Story\n\n## Proof contract\n- [ ] <!-- proof-item: same-id --> ${id} readers can inspect their draft.\n`);
    write(join(root, id, "missions/release/slices/01-story/proof/evidence.md"), `${id} observed draft`);
  }
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const at = new Date().toISOString();
  const health: HealthDetectorObservation = { kind: "context-pressure", scope: { type: "instance", instanceId: "fixture" }, episodeKey: "fixture-context", episodeStartedAt: at, lastObservedAt: at, sourceName: "labelled fixture", continuity: null, source: { query: { source: "context-usage", startedAt: at, endedAt: at, limit: 100, retentionSeconds: 600 }, freshness: { state: "fresh", evaluatedAt: at, newestSourceAt: at, maxAgeSeconds: 600, ageSeconds: 0 }, evidence: [{ type: "context-usage", sourceOrder: 1, observedAt: at, nodeId: mintNodeId("fixture"), sessionId: "fixture", usedPercentage: 99, available: true, fresh: true }], omitted: { outOfWindow: 0, missingTimestamp: 0, sourceMismatch: 0, truncated: 0, retentionClipped: false } } };
  let healthAvailable = true;
  const service = new HealthProjectionService([{ read: () => { if (!healthAvailable) throw new Error("health fixture unavailable"); return [health, health]; } }, ...extraHealth(health)], undefined, undefined, systemClock);
  const board = new SqliteAttentionBoard(db);
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", seatInventoryMiddleware(inventoryOver(db)));
  app.use("*", fileIoMiddleware);
  app.use("*", async (c, next) => {
    c.set("queueRepo", queue);
    c.set("attentionBoard", board);
    if (includeSeatOracle) c.set("seatActivityService", { getSeatStateBySession: () => null });
    provideWorkflowStores(c, db);
    c.set("healthProjection", service);
    c.set("settingsStore", { resolveOne: (key: string) => ({ value: key === "workspace.root" ? root : join(root, "workspace.yaml") }) });
    await next();
  });
  app.route("/api/attention", attentionRoutes());
  const read = async (item?: string): Promise<AttentionRead> => (await (await app.request(`/api/attention${item ? `?item=${encodeURIComponent(item)}` : ""}`)).json()) as AttentionRead;
  const row = (id: string, destination = "human@kernel", state = "pending", blocked: string | null = null, tier: string | null = null) => {
    db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,body,summary,blocked_on,tier,tags) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(id, at, at, "author@fixture", destination, state, "urgent", `Real request for ${id}`, `Choose ${id}`, blocked, tier, '["project:a"]');
    sqliteQueuePorts(db).transitions.append({ qitemId: mintQitemId(id), state: state, actorSession: "author@fixture", transitionNote: "Labelled fixture" });
  };
  const judge = (id: string, verdict: "accept" | "withdraw") => {
    const dir = join(root, id, "missions/release/slices/01-story"), item = must(readSliceReadiness(dir).items[0]);
    return recordJudgment(join(root, id, "missions"), { scope: "release/slices/01-story", item: item.id, verdict, reason: `${id} independent ${verdict}`, evidence: ["proof/evidence.md"], expectedRevision: item.revision, expectedPrevious: item.judgment?.id ?? null }, "judge@fixture", "labelled fixture");
  };
  return { root, db, queue, board, read, row, judge, health, service, write, unavailable: () => { healthAvailable = false; } };
}

it("reads board facts through the injected read model", async () => {
  const f = fixture(() => [], true);
  try {
    const rigs = vi.spyOn(f.board, "activeRigIds");
    const workflows = vi.spyOn(f.board, "recentBoundWorkflowIds");
    await f.read();
    expect(rigs).toHaveBeenCalledOnce();
    expect(workflows).toHaveBeenCalledOnce();
  } finally { f.db.close(); }
});

it.each(["attention", "dependent summaries"])("orders queue %s by stored instant", async (aspect) => {
  const f = fixture();
  try {
    f.row("earlier"); f.row("later");
    f.row("dep-earlier", "agent@fixture", "blocked", "earlier");
    f.row("dep-later", "agent@fixture", "blocked", "earlier");
    const set = f.db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?");
    set.run("2026-11-24T11:00:00.000Z", "2026-11-24T11:00:00.000Z", "earlier");
    set.run("2026-11-24 12:00:00", "2026-11-24 12:00:00", "later");
    set.run("2026-11-24T11:00:00.000Z", "2026-11-24T11:00:00.000Z", "dep-earlier");
    set.run("2026-11-24 12:00:00", "2026-11-24 12:00:00", "dep-later");
    const read = await f.read();
    if (aspect === "attention") expect(read.items.filter((row) => row.id === "queue:earlier" || row.id === "queue:later").map((row) => row.id)).toEqual(["queue:later", "queue:earlier"]);
    else expect(read.items.find((row) => row.id === "queue:earlier")?.unblocks).toBe("Choose dep-later; Choose dep-earlier");
  } finally { f.db.close(); }
});

it("reads dependent summaries through QueueItems and reports a failed read", async () => {
  const f = fixture();
  try {
    f.row("decision");
    f.row("dependent", "agent@fixture", "blocked", "decision");
    const read = vi.spyOn(f.queue.itemReads, "openDependentsOf").mockReturnValue([{ qitemId: mintQitemId("port-only"), summary: "From queue port" }]);
    expect((await f.read()).items.find(item => item.id === "queue:decision")?.unblocks).toBe("From queue port");
    expect(read).toHaveBeenCalledWith(mintQitemId("decision"));
    read.mockImplementation(() => { throw new Error("dependents unavailable"); });
    expect((await f.read()).sources).toContainEqual(expect.objectContaining({ source: "queue", state: "unavailable", detail: "dependents unavailable" }));
  } finally { f.db.close(); }
});

it("shows the first 100 tied dependents in id order and marks the omitted 101st", async () => {
  const f = fixture();
  try {
    f.row("decision");
    for (let i = 0; i < 101; i++) f.row(`dep-${String(i).padStart(3, "0")}`, "agent@fixture", "blocked", "decision");
    const text = (await f.read()).items.find(item => item.id === "queue:decision")?.unblocks;
    expect(text).toBe([...Array.from({ length: 100 }, (_, i) => `Choose dep-${String(100 - i).padStart(3, "0")}`), "more dependents omitted"].join("; "));
    expect(text).not.toContain("Choose dep-000");
  } finally { f.db.close(); }
});

it("uses real human obligations, source summaries and dependents; excludes agent-only and terminal queue rows", async () => {
  const f = fixture();
  try {
    f.row("decision", "human-founder@external"); f.row("blocker", "agent@fixture", "blocked", "human-reader@external");
    f.row("dependent", "agent@fixture", "blocked", "decision"); f.row("agent-gate", "agent@fixture", "pending", null, "human-gate");
    f.row("ordinary", "agent@fixture", "blocked", "agent@fixture"); f.row("done", "human@kernel", "done");
    f.db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(join(f.root, "a/SPEC.md") + "#decision", "decision");
    f.db.prepare("UPDATE queue_items SET human_detail = ? WHERE qitem_id = ?").run("Full supplemental human detail", "decision");
    const before = f.db.serialize();
    const read = await f.read("queue:decision");
    expect(read.items.filter(i => i.kind === "action").map(i => i.id).sort()).toEqual(["queue:blocker", "queue:decision"]);
    expect(read.detail?.item).toMatchObject({ recipient: "human-founder@external", summary: "Choose decision", unblocks: "Choose dependent", project: { id: "a" } });
    expect(read.detail?.lines.join("\n")).toContain("Real request for decision");
    expect(read.detail?.lines.join("\n")).toContain("Full supplemental human detail");
    expect(read.detail?.lines.join("\n")).toContain("Decision route:");
    expect(read.items.find(i => i.id === "queue:blocker")?.recipient).toBe("human-reader@external");
    expect(read.detail?.files[0]?.path).toBe(realpathSync(join(f.root, "a/SPEC.md")) + "#decision");
    expect(read.items.filter(i => i.id.startsWith("health:"))).toHaveLength(1);
    expect(read.items.some(i => i.summary.includes("done"))).toBe(false);
    expect(f.db.serialize()).toEqual(before);
    f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id='decision'").run();
    expect((await f.read("queue:decision")).detail?.lines).toContain("State: done");
    expect((await f.read()).items.some(i => i.id === "queue:decision")).toBe(false);
  } finally { f.db.close(); }
});

it("keeps current proof corrections and exact project sources, retained health clears and unavailable states", async () => {
  const f = fixture();
  try {
    f.judge("a", "accept"); f.judge("b", "accept");
    const first = (await f.read()).items.filter(i => i.urgency === "outcome");
    expect(first.map(i => i.project?.id).sort()).toEqual(["a", "b"]);
    const id = must(first.find(i => i.project?.id === "a")).id;
    f.judge("a", "withdraw");
    const next = await f.read(id);
    expect(next.items.filter(i => i.id === id)).toHaveLength(1);
    expect(next.detail?.item.summary).toContain("withdrawn");
    const files = must(next.detail).files;
    expect(files).toHaveLength(3);
    expect(files.map(f => readFileSync(f.path, "utf8")).join("\n")).toContain("independent withdraw");
    expect(files.every(x => x.path.startsWith(realpathSync(join(f.root, "a"))))).toBe(true);
    const episode = must(next.items.find(i => i.id.startsWith("health:")));
    f.health.source.evidence.push({ type: "context-usage", sourceOrder: 2, observedAt: new Date(Date.parse(f.health.lastObservedAt) + 1000).toISOString(), nodeId: mintNodeId("fixture"), sessionId: "fixture", usedPercentage: 20, available: true, fresh: true });
    const cleared = (await f.read()).items.find(i => i.id === episode.id);
    expect(cleared?.summary).toContain("cleared");
    f.unavailable(); f.write(join(f.root, "workspace.yaml"), "projects: [invalid");
    const unavailable = await f.read();
    expect(unavailable.sources.filter(s => s.state === "unavailable").map(s => s.source)).toEqual(expect.arrayContaining(["health", "project catalog"]));
    expect(unavailable.items.some(i => i.id.startsWith("proof:"))).toBe(false);
  } finally { f.db.close(); }
});

it("reports a saturated source query instead of claiming an empty complete feed", async () => {
  const f = fixture();
  try {
    f.row("agent-gate", "agent@fixture", "pending", null, "human-gate");
    const row = must(f.queue.getById(mintQitemId("agent-gate")));
    f.queue.listAttention = () => Array.from({ length: 1001 }, () => row);
    const read = await f.read();
    expect(read.items.filter(i => i.kind === "action")).toEqual([]);
    expect(read.sources.find(s => s.source === "queue")?.state).toBe("partial");
  } finally { f.db.close(); }
});

it("maps attributed mission outcomes to their exact bound project and keeps current workflow state", async () => {
  const f = fixture();
  try {
    const p = realpathSync(join(f.root, "a"));
    const instances = instanceStoreOf(f.db);
    const instance = instances.create({ workflowName: "mission-release", workflowVersion: "1", createdBySession: "judge@fixture", lifecycle: { operationKey: "fixture", compiledInputDigest: "fixture", binding: { identity: { project: "a", mission: "release" }, sources: [{ kind: "project", path: join(p, "project.yaml") }, { kind: "mission", path: join(p, "missions/release/mission.yaml") }] } } });
    f.row("judgment", "judge@fixture", "done");
    const trail = trailLogOf(f.db);
    trail.record({ instanceId: instance.instanceId, stepId: "accept-outcome", stepRole: "judge", closureReason: "done", closedAt: instantOf(new Date()), actorSession: "judge@fixture", priorQitemId: mintQitemId("judgment"), closureEvidence: { summary: "Edition accepted" } });
    const id = `workflow:${instance.instanceId}`;
    const first = await f.read(id);
    expect(first.detail?.item).toMatchObject({ project: { id: "a", root: p }, kind: "update" });
    expect(first.detail?.item.summary).toContain("workflow active");
    expect(first.detail?.lines.join("\n")).toContain("Edition accepted");
    expect(first.detail?.files[0]?.path).toBe(join(p, "missions/release/mission.yaml"));
    f.db.prepare("UPDATE workflow_instances SET status = 'completed' WHERE instance_id = ?").run(instance.instanceId);
    const completed = await f.read();
    expect(completed.items.filter(i => i.id === id)).toHaveLength(1);
    expect(completed.items.find(i => i.id === id)?.summary).toContain("workflow completed");
  } finally { f.db.close(); }
});


it("carries failed-reader coverage through Attention and retains only missing health items in the TUI", async () => {
  let failed = false;
  const f = fixture(health => [{ name: "passive-reader", read: () => {
    if (failed) throw new Error("fixture_window_unavailable");
    return [{ ...health, episodeKey: "other-episode", scope: { type: "instance", instanceId: "other" } }];
  } }]);
  try {
    const { retainAttentionSources } = await import("../../tui/src/attention/source-continuity.js");
    const { attentionLines } = await import("../../tui/src/attention/attention-model.js");
    const { createViewState, emptySnapshot } = await import("../../tui/src/state.js");
    const first = await f.read();
    expect(first.items.filter(i => i.id.startsWith("health:"))).toHaveLength(2);
    failed = true;
    f.health.lastObservedAt = new Date(Date.parse(f.health.lastObservedAt) + 1000).toISOString();
    f.health.source.evidence.push({ type: "context-usage", sourceOrder: 2, observedAt: f.health.lastObservedAt, nodeId: mintNodeId("fixture"), sessionId: "fixture", usedPercentage: 99, available: true, fresh: true });
    const current = await f.read();
    const fresh = current.items.filter(i => i.id.startsWith("health:"));
    expect(fresh).toHaveLength(1);
    expect(must(fresh[0]).at).toBe(f.health.lastObservedAt);
    const unavailableHealth = current.sources.find(s => s.source === "health");
    expect(unavailableHealth?.state).toBe("unavailable");
    expect(unavailableHealth?.detail).toContain("passive-reader: unavailable — fixture_window_unavailable");
    const merged = retainAttentionSources(current, first);
    expect(merged.retained).toBe(true);
    expect(merged.read.items.filter(i => i.id.startsWith("health:"))).toHaveLength(2);
    expect(merged.read.items.find(i => i.id === must(fresh[0]).id)).toEqual(fresh[0]);
    const view = createViewState({ instanceId: "fixture" }).get();
    const text = attentionLines(view, { ...emptySnapshot(), attentionRead: merged.read }, 120).map(l => l.text).join(" ");
    expect(text).toContain("feed is incomplete");
    expect(text).toContain("passive-reader: unavailable");
    expect(text).toContain("fixture_window_unavailable");
    const oldDetail = await f.read(must(fresh[0]).id);
    const newDetail = { ...oldDetail, detail: { ...must(oldDetail.detail), lines: ["New detail from working reader"] } };
    expect(must(retainAttentionSources(newDetail, oldDetail).read.detail).lines).toEqual(["New detail from working reader"]);
    failed = false;
    expect((await f.read()).sources.find(s => s.source === "health")?.state).toBe("available");
  } finally { f.db.close(); }
});

it("shows bounded health coverage as partial without reviving items outside a successful window", async () => {
  const f = fixture(() => [{ read: () => [], coverage: () => [{ source: "bounded-reader", evaluatedAt: "fixture", unit: "families", limit: 200, total: 206, evaluated: 200, omitted: 6, partial: true, order: "busiest first" }] }]);
  try {
    const { retainAttentionSources } = await import("../../tui/src/attention/source-continuity.js");
    const { attentionLines } = await import("../../tui/src/attention/attention-model.js");
    const { createViewState, emptySnapshot } = await import("../../tui/src/state.js");
    const current = await f.read();
    const partialHealth = current.sources.find(s => s.source === "health");
    expect(partialHealth?.state).toBe("partial");
    expect(partialHealth?.detail).toContain("bounded-reader: partial — evaluated 200 of 206 families; 6 omitted");
    const empty = { ...current, items: [] };
    const merged = retainAttentionSources(empty, current);
    expect(merged.retained).toBe(false);
    expect(merged.read.items).toEqual([]);
    const text = attentionLines(createViewState({ instanceId: "fixture" }).get(), { ...emptySnapshot(), attentionRead: merged.read }, 120).map(l => l.text).join(" ");
    expect(text).toContain("feed is incomplete");
    expect(text).toContain("bounded-reader: partial");
    expect(text).toContain("Unknown: a required source is unavailable or partial.");
  } finally { f.db.close(); }
});
