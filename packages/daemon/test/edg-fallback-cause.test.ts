// workspaces-q082e (lane wide): the EDG graph record carries why a graph fell back, the summary counts a guard miss as a guard miss
// and nothing else, an old record without a cause is "unknown", and a read-only listing exposes ids and causes.
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { validateGraph } from "../src/domain/edg/edg-validator.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { FALLBACK_CAUSES, fallbackCauseOfContinuationReason, isFallbackCause } from "../src/domain/edg/edg-fallback-cause.js";
import { fallbackCauseOfStatus } from "../src/domain/edg/edg-graph-store.js";
import { buildDeniedGuardedExecSnapshot } from "../src/domain/workflow/edg-workflow-executor.js";
import { qitemId } from "../src/domain/qitem-id.js";

const NOW = "2026-12-18T12:00:00.000Z";

/** A POST /record body: plain JSON, so a test can send a value the wire type would not admit. */
function body(graphId: string, status: string, opts: { cause?: unknown; attempt?: number; updatedAt?: string; createdAt?: string; ownerSession?: string; rigId?: string | null } = {}): Record<string, unknown> {
  const raw = { version: 1, graph_id: graphId, nodes: [{ id: "n", kind: "exec", argv: ["true"] }] };
  const checked = validateGraph(raw);
  if (!checked.ok) throw new Error("fixture graph refused");
  const attempt = opts.attempt ?? 1;
  const at = opts.updatedAt ?? "2026-12-18T11:30:00.000Z";
  const graph: Record<string, unknown> = {
    graphId, graphHash: checked.spec.graphHash, scope: "in_seat", rigId: opts.rigId ?? null, ownerSession: opts.ownerSession ?? "seat@rig", workflowInstanceId: null,
    rootQitemId: null, specJson: JSON.stringify(raw), status, createdAt: opts.createdAt ?? "2026-12-18T11:00:00.000Z", updatedAt: at,
  };
  if ("cause" in opts) graph["fallbackCause"] = opts.cause;
  return {
    graph,
    executions: [{ executionId: `${graphId}-e${String(attempt)}`, graphId, nodeId: "n", attempt, status: "timeout", exitCode: null, stdoutTail: "",
      stderrTail: "", spillPath: null, receiptHash: "a".repeat(64), startedAt: at, finishedAt: at }],
    certificates: [],
  };
}

function setup(): { app: Hono; store: SqliteEdgGraphStore; db: ReturnType<typeof createFullTestDb> } {
  const db = createFullTestDb();
  const store = new SqliteEdgGraphStore(db);
  const app = new Hono();
  app.route("/api/graphs", graphRoutes(store, { clock: { now: () => parseInstant(NOW) } }));
  return { app, store, db };
}

async function post(app: Hono, b: Record<string, unknown>): Promise<number> {
  return (await app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).status;
}

async function getJson(app: Hono, url: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app.request(url);
  const json: unknown = await res.json();
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error("not a JSON object");
  return { status: res.status, json: Object.fromEntries(Object.entries(json)) };
}

describe("workspaces-q082e: the recorded fallback cause", () => {
  it("counts each fallback under its cause and only guard_miss as a guard-miss fallback; a cause-less fallback is unknown", async () => {
    const { app } = setup();
    expect(await post(app, body("q-timeout", "aborted_fallback", { cause: "timed_out" }))).toBe(200);
    expect(await post(app, body("q-guard", "aborted_fallback", { cause: "guard_miss" }))).toBe(200);
    expect(await post(app, body("q-old", "aborted_fallback"))).toBe(200);
    expect(await post(app, body("q-ok", "completed", { cause: null }))).toBe(200);
    const { json } = await getJson(app, "/api/graphs/summary");
    expect(json).toMatchObject({ graphs: 4, fallbackGraphs: 3, guardMissFallbacks: 1, fallbacksByCause: { timed_out: 1, guard_miss: 1, unknown: 1 } });
  });

  it.each([
    ["a cause on a status that is not a fallback", "completed", "timed_out"],
    ["a cause outside the known set", "aborted_fallback", "flaky"],
    ["a non-string cause", "aborted_fallback", 7],
  ])("refuses %s, never drops it", async (_label, status, cause) => {
    const { app } = setup();
    expect(await post(app, body("q-bad", status, { cause }))).toBe(400);
  });

  it("a graph that halts again for another cause after a resume records the latest cause", async () => {
    const { app } = setup();
    expect(await post(app, body("q-again", "aborted_fallback", { cause: "timed_out" }))).toBe(200);
    expect(await post(app, body("q-again", "aborted_fallback", { cause: "wall_budget", attempt: 2, updatedAt: "2026-12-18T11:40:00.000Z" }))).toBe(200);
    const { json } = await getJson(app, "/api/graphs/summary");
    expect(json).toMatchObject({ fallbackGraphs: 1, fallbacksByCause: { wall_budget: 1 } });
    expect((await getJson(app, "/api/graphs/q-again")).json["graph"]).toMatchObject({ status: "aborted_fallback", fallbackCause: "wall_budget" });
  });

  it("the store writes the cause on a fallback CAS and clears it on any other status", async () => {
    const { app, store } = setup();
    expect(await post(app, body("q-cas", "active"))).toBe(200);
    const at = timeTextOf("2026-12-18T11:50:00.000Z");
    expect(store.compareAndSwapGraphStatus("q-cas", { kind: "active" }, { kind: "aborted_fallback", cause: "guard_miss" }, at)).toBe(true);
    expect(store.getGraph("q-cas")?.status).toEqual({ kind: "aborted_fallback", cause: "guard_miss" });
    expect(store.updateGraphStatus("q-cas", { kind: "completed", cause: "guard_miss" }, at)).toBe(true);
    expect(store.getGraph("q-cas")?.status).toEqual({ kind: "completed" });
  });

  it("a stored cause this build does not know reads as unknown, not as a guard miss and not as an error", async () => {
    const { app, store, db } = setup();
    expect(await post(app, body("q-future", "aborted_fallback", { cause: "timed_out" }))).toBe(200);
    db.prepare("UPDATE edg_graphs SET fallback_cause = ? WHERE graph_id = ?").run("cause_from_a_newer_build", "q-future");
    const graph = store.getGraph("q-future");
    expect(graph?.status).toEqual({ kind: "aborted_fallback" });
    expect(graph === null ? null : fallbackCauseOfStatus(graph.status)).toBe("unknown");
  });
});

describe("workspaces-q082e: a graph recorded without a rig is owned by its seat's rig", () => {

  it.each([
    ["an external session", "mike@external"],
    ["a daemon actor", "daemon:edg"],
    // R147 F1: a human-class owner parses like member@rig but is no seat of that rig.
    ["the kernel human seat", "human@kernel"],
    ["the host human seat", "human@host"],
    ["a named host human seat", "human-ops@host"],
  ])("%s names no rig", async (_label, ownerSession) => {
    const { app, store } = setup();
    expect(await post(app, body("q-norig", "completed", { ownerSession }))).toBe(200);
    expect(store.getGraph("q-norig")?.rigId).toBeNull();
    const { json } = await getJson(app, `/api/graphs/summary?rig=${ownerSession.slice(ownerSession.indexOf("@") + 1)}`);
    expect(json).toMatchObject({ graphs: 0 });
  });

  it("control: an agent seat owner in the same rig name is owned by it", async () => {
    const { app, store } = setup();
    expect(await post(app, body("q-seat", "completed", { ownerSession: "ops@kernel" }))).toBe(200);
    expect(store.getGraph("q-seat")?.rigId).toBe("kernel");
  });

  it("an explicit rig is kept as sent", async () => {
    const { app, store } = setup();
    expect(await post(app, body("q-explicit", "completed", { ownerSession: "seat@rig", rigId: "other" }))).toBe(200);
    expect(store.getGraph("q-explicit")?.rigId).toBe("other");
  });

  it("a graph recorded before the rule keeps its null rig when it is resumed, without an identity conflict", async () => {
    const { app, store, db } = setup();
    expect(await post(app, body("q-legacy", "aborted_fallback", { cause: "timed_out" }))).toBe(200);
    db.prepare("UPDATE edg_graphs SET rig_id = NULL WHERE graph_id = ?").run("q-legacy");
    expect(await post(app, body("q-legacy", "completed", { attempt: 2, updatedAt: "2026-12-18T11:40:00.000Z" }))).toBe(200);
    expect(store.getGraph("q-legacy")).toMatchObject({ rigId: null, status: { kind: "completed" } });
  });
});

describe("workspaces-q082e: GET /api/graphs lists the graphs the summary counts", () => {
  it("lists ids, statuses and causes under the summary's filter and window", async () => {
    const { app } = setup();
    expect(await post(app, body("q-in", "aborted_fallback", { cause: "timed_out" }))).toBe(200);
    expect(await post(app, body("q-out", "aborted_fallback", { cause: "guard_miss", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }))).toBe(200);
    const listed = await getJson(app, "/api/graphs?since=2026-12-18T00:00:00Z");
    expect(listed.status).toBe(200);
    expect(listed.json["graphs"]).toEqual([expect.objectContaining({ graphId: "q-in", status: "aborted_fallback", fallbackCause: "timed_out", ownerSession: "seat@rig" })]);
    const all = await getJson(app, "/api/graphs");
    expect(Array.isArray(all.json["graphs"]) ? all.json["graphs"].length : -1).toBe(2);
  });

  it("refuses an invalid query with 400", async () => {
    const { app } = setup();
    expect((await getJson(app, "/api/graphs?since=yesterday")).status).toBe(400);
  });
});

describe("workspaces-q082e: causes named by the daemon's own writers", () => {
  it.each([
    ["guard_miss", "guard_miss"],
    ["multiple_eligible_conflict", "multiple_eligible_conflict"],
    ["unresolved_successor", "unresolved_successor"],
    ["unwatched_qitem_refused", "unwatched_qitem_refused"],
    ["action_failed", "action_failed"],
    ["interrupted_async_step", "interrupted_async_step"],
    ["remote_timeout", "remote_watch_failed"],
    ["remote_host_unregistered", "remote_watch_failed"],
    ["a_reason_this_build_does_not_know", "unknown"],
  ])("continuation reason %s is the cause %s", (reason, cause) => {
    expect(fallbackCauseOfContinuationReason(reason)).toBe(cause);
  });

  it("every cause name is in the closed set, and nothing else is", () => {
    for (const cause of FALLBACK_CAUSES) expect(isFallbackCause(cause)).toBe(true);
    for (const other of ["", "GUARD_MISS", "guard miss", null, 1]) expect(isFallbackCause(other)).toBe(false);
  });

  it("a guarded exec the daemon refused to run is exec_refused, not a guard miss", () => {
    const snap = buildDeniedGuardedExecSnapshot({ graphId: "q-wf", instanceId: "i", packetId: qitemId("qitem-20261218120000-aaaaaaaa"), stepId: "s",
      rigId: null, argv: ["true"], denialCode: "policy", denialReason: "denied", at: parseInstant(NOW) });
    expect(snap.graph.status).toEqual({ kind: "aborted_fallback", cause: "exec_refused" });
  });
});
