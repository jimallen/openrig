import { summarizeEdgGraphs } from "../src/domain/edg/ports.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-q0ygw.3.3 (EDG P3d): RED-first & regression suite for local queue handoff --on-receipt continuations.
// Covers:
//   - INV-CONT-RIG-ACTION-ONLY (exec refused 400 before queue mutation)
//   - INV-CONT-WATCHED-SCOPE (unwatched literal qitem_id refused 400 before queue mutation & defense-in-depth at fire time)
//   - INV-CONT-ATOMIC-ATTACH & crash-between-attach-and-commit rollback proof
//   - INV-CONT-SINGLE-FIRE-CAS & concurrent/repeated close idempotency
//   - INV-CONT-ONE-ELIGIBLE-OR-FALLBACK (happy path + guard miss + failed + >1 conflict + mutually exclusive branch + Option A ad-hoc verdict miss)
//   - INV-CONT-SUCCESSOR-CHAIN (chain_of_record preserved via inheritHandoffSuccessor + $successor_of:<node_id> GDR + workflow-backed acceptance_verdict_in)
//   - seat_wakeup CCS certificate & 0 author wakes on match; durable fallback queue item waking author on miss
//   - Restart reconciliation & cross-host 501 deferral until P3e
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { SourceWorkspaces } from "../src/domain/queue/queue-target-repo.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { composeEdgContinuationService } from "../src/adapters/sqlite-edg-continuation-composition.js";
import {
  EdgContinuationService,
  decideContinuationTransition,
  type EdgContinuationCommitter,
} from "../src/domain/edg-continuation/ports.js";
import { isClosedState, isOpenState, QUEUE_STATES } from "../src/domain/queue/ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import { qitemId as mintQitemId, type QitemId } from "../src/domain/qitem-id.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

interface SentMsg {
  readonly sessionName: string;
  readonly text: string;
  readonly urgency?: string | undefined;
}

function makeHarness(opts: {
  autoSubscribe?: boolean;
  failOnInsertGraph?: boolean;
  onError?: (context: string, err: unknown) => void;
  sourceWorkspaces?: SourceWorkspaces;
} = {}) {
  const db = createDb();
  cleanups.push(() => db.close());
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs(id, name) VALUES('openrig', 'openrig')").run();
  db.prepare("INSERT INTO rigs(id, name) VALUES('kernel', 'kernel')").run();
  const bus = new EventBus(new SqliteRigEventLog(db));
  const sentMessages: SentMsg[] = [];
  const transport = stubOf<SessionTransport>({
    send: (sessionName: string, text: string, sendOpts?: { urgency?: string }) => {
      sentMessages.push({ sessionName, text, urgency: sendOpts?.urgency });
      return Promise.resolve({ ok: true, sessionName, sent: true, verified: true });
    },
  });
  const queueRepo: ComposedQueueRepository = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    validateRig: (session) => session.endsWith("@openrig") || session.endsWith("@kernel"),
    transport,
    ...(opts.sourceWorkspaces ? { sourceWorkspaces: opts.sourceWorkspaces } : {}),
  });
  queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);

  const rawGraphStore = new SqliteEdgGraphStore(db);
  if (opts.failOnInsertGraph) {
    vi.spyOn(rawGraphStore, "insertGraph").mockImplementation(() => {
      throw new Error("simulated crash before commit");
    });
  }
  const edgGraphStore = rawGraphStore;
  const workflowStepTrails = new SqliteWorkflowStepTrails(db);
  const service = composeEdgContinuationService({ clock: clockFrom(() => instantOf(new Date())),
    db,
    queueRepo,
    edgGraphStore,
    workflowStepTrails,
    sessionTransport: transport,
    eventBus: bus,
    onError: opts.onError,
  });

  let unsub: (() => void) | undefined;
  if (opts.autoSubscribe !== false) {
    unsub = service.subscribeToEventBus(bus);
    cleanups.push(() => unsub?.());
  }

  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus", bus);
    c.set("queueRepo", queueRepo);
    c.set("edgContinuationService", service);
    await next();
  });
  app.route("/api/queue", queueRoutes());

  const post = (url: string, sender: string, body: Record<string, unknown>) =>
    app.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender },
      body: JSON.stringify(body),
    });

  return { db, bus, queueRepo, edgGraphStore: rawGraphStore, workflowStepTrails, service, app, post, sentMessages };
}

function twoHopRfcContinuation(rootRef: string): Record<string, unknown> {
  return {
    version: 1,
    label: "cos-auto-route-p3d",
    nodes: [
      {
        id: "send_to_qa",
        kind: "rig_action",
        guard: { op: "queue_exit_eq", qitem_id: rootRef, state: "done" },
        action: {
          verb: "queue.handoff",
          qitem_id: rootRef,
          to: "verify-qa@openrig",
          note: "Builder completed work; run verification checklist.",
        },
      },
      {
        id: "notify_cos_green",
        kind: "rig_action",
        depends_on: ["send_to_qa"],
        guard: {
          op: "acceptance_verdict_in",
          qitem_id: "$successor_of:send_to_qa",
          verdicts: ["PASS", "PASS-WITH-NITS"],
        },
        action: {
          verb: "seat.send",
          to: "cos@openrig",
          message: "Verification passed; ready for merge.",
        },
      },
    ],
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("EDG P3d — Local Queue Handoff --on-receipt Continuations", () => {
  it("queue-states isClosedState is the exact complement of isOpenState across all QUEUE_STATES", () => {
    for (const s of QUEUE_STATES) {
      expect(isClosedState(s)).toBe(!isOpenState(s));
    }
    expect(isClosedState("done")).toBe(true);
    expect(isClosedState("failed")).toBe(true);
    expect(isClosedState("denied")).toBe(true);
    expect(isClosedState("canceled")).toBe(true);
    expect(isClosedState("handed-off")).toBe(true);
    expect(isClosedState("pending")).toBe(false);
    expect(isClosedState("in-progress")).toBe(false);
    expect(isClosedState("blocked")).toBe(false);
  });

  it("INV-CONT-RIG-ACTION-ONLY & INV-CONT-WATCHED-SCOPE: refuses exec steps and unwatched qitem_id with 400 before any queue mutation", async () => {
    const h = makeHarness();
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-src-1"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "root work",
      nudge: false,
    });

    // 1. exec step smuggled into --on-receipt -> 400, zero mutation
    const execRes = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [{ id: "bad", kind: "exec", argv: ["rm", "-rf", "/"] }],
      },
    });
    expect(execRes.status).toBe(400);
    expect(h.queueRepo.getById(src.qitemId)?.state).toBe("pending");
    expect(h.edgGraphStore.listGraphs()).toHaveLength(0);

    // 2. rig_action targeting an unrelated unwatched qitem -> 400, zero mutation
    const unwatchedRes = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "hijack",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.close", qitem_id: "qitem-unrelated-victim", state: "canceled" },
          },
        ],
      },
    });
    expect(unwatchedRes.status).toBe(400);
    expect(h.queueRepo.getById(src.qitemId)?.state).toBe("pending");
    expect(h.edgGraphStore.listGraphs()).toHaveLength(0);

    // 3. Cross-host + onReceipt to an unregistered host fails closed (502) on BOTH /handoff and /handoff-and-complete without mutating local state (P3e enables registered hosts)
    const remoteRes = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-host",
      nudge: false,
      onReceipt: twoHopRfcContinuation("$root"),
    });
    expect(remoteRes.status).toBe(502);
    const remoteHacRes = await h.post(`/api/queue/${src.qitemId}/handoff-and-complete`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-host",
      nudge: false,
      onReceipt: twoHopRfcContinuation("$root"),
    });
    expect(remoteHacRes.status).toBe(502);
    expect(h.queueRepo.getById(src.qitemId)?.state).toBe("pending");
    expect(h.edgGraphStore.listGraphs()).toHaveLength(0);
  });

  it("INV-CONT-ATOMIC-ATTACH crash test: failure inserting graph rolls back handoff close, successor creation, and post-commit events", async () => {
    const h = makeHarness({ failOnInsertGraph: true });
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-crash-src"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "atomic work",
      nudge: false,
    });
    const observedEvents: string[] = [];
    h.bus.subscribe((e) => observedEvents.push(e.type));

    const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: twoHopRfcContinuation("$root"),
    });
    expect(res.status).toBe(500);
    // Source remains untouched pending; zero successor rows; zero graphs; zero post-commit events!
    expect(h.queueRepo.getById(src.qitemId)?.state).toBe("pending");
    const count = (h.db.prepare("SELECT COUNT(*) AS c FROM queue_items").get() as { c: number }).c;
    expect(count).toBe(1);
    expect(h.edgGraphStore.listGraphs()).toHaveLength(0);
    expect(observedEvents).toEqual([]);
  });

  it("INV-CONT-SUCCESSOR-CHAIN & seat_wakeup CCS: fires 2-hop GDR chain preserving chain_of_record with 0 author wakes, then fires workflow-backed acceptance_verdict_in", async () => {
    const h = makeHarness();
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-chain-root"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "build feature",
      nudge: false,
    });

    // Attach continuation via handoff-and-complete (using literal source qitem_id per RFC 5.2)
    const handoffRes = await h.post(`/api/queue/${src.qitemId}/handoff-and-complete`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: twoHopRfcContinuation(src.qitemId),
    });
    expect(handoffRes.status).toBe(201);
    const body = (await handoffRes.json()) as {
      closed: { qitemId: QitemId; state: string };
      created: { qitemId: QitemId; chainOfRecord: string[] };
      continuation?: { graphId: string; rootQitemId: string; status: string };
    };
    expect(body.closed.state).toBe("done");
    expect(body.continuation?.rootQitemId).toBe(body.created.qitemId);
    expect(body.continuation?.status).toBe("active");
    const graphId = must(body.continuation).graphId;

    // Builder finishes watched successor -> triggers send_to_qa automatically!
    h.queueRepo.update({
      qitemId: body.created.qitemId,
      actorSession: "impl@openrig",
      state: "done",
      closureReason: "no-follow-on",
      summary: "built cleanly",
    });
    await flushMicrotasks();

    // Verify step 1 (send_to_qa) fired, minted QA successor preserving chain_of_record, wrote seat_wakeup CCS, kept graph active (GDR), ZERO wake to cos@openrig!
    const graphAfterHop1 = h.edgGraphStore.getGraph(graphId);
    expect(graphAfterHop1?.status).toEqual({ kind: "active" });
    const execsAfterHop1 = h.edgGraphStore.listExecutions(graphId);
    expect(execsAfterHop1).toHaveLength(1);
    expect(execsAfterHop1[0]?.nodeId).toBe("send_to_qa");
    expect(execsAfterHop1[0]?.status).toEqual({ kind: "ok" });
    const certsAfterHop1 = h.edgGraphStore.listCertificates(graphId);
    expect(certsAfterHop1).toHaveLength(1);
    expect(certsAfterHop1[0]?.bypassedBoundary).toEqual({ kind: "seat_wakeup" });
    expect(certsAfterHop1[0]?.selectorKind).toEqual({ kind: "deterministic" });
    expect(certsAfterHop1[0]?.selectorTokens).toEqual({ kind: "measured", value: 0 });

    const qaItems = h.queueRepo.list({ destinationSession: "verify-qa@openrig" });
    expect(qaItems).toHaveLength(1);
    const qaQitem = must(qaItems[0]);
    expect(qaQitem.handedOffFrom).toBe(body.created.qitemId);
    expect(qaQitem.chainOfRecord).toEqual([src.qitemId, body.created.qitemId]);
    // Author (cos@openrig) was NOT woken by fallback qitem or seat.send
    expect(h.queueRepo.list({ destinationSession: "cos@openrig", state: "pending" })).toHaveLength(0);
    expect(h.sentMessages.filter((m) => m.sessionName === "cos@openrig")).toHaveLength(0);

    // Record workflow-backed acceptance verdict PASS in workflow_step_trails for qaQitem, then close qaQitem!
    h.db.prepare(`INSERT INTO workflow_instances (
      instance_id, workflow_name, workflow_version, created_by_session, created_at,
      status, current_frontier_json, current_step_id
    ) VALUES ('wfi-qa-1', 'review-wf', '1.0', 'cos@openrig', '2026-12-15T05:00:00.000Z', 'active', ?, 'verify')`).run(JSON.stringify([qaQitem.qitemId]));
    h.workflowStepTrails.append({
      trailId: "trail-qa-pass",
      instanceId: "wfi-qa-1",
      stepId: "verify",
      stepRole: "qa",
      closedAt: instantOf(new Date("2026-12-15T05:00:00.000Z")),
      closureReason: "done",
      closureEvidence: { acceptance: { candidate: "c1", verdict: "PASS", evidence_ref: "logs/pass.txt" } },
      actorSession: "verify-qa@openrig",
      identityProvenance: null,
      nextQitemId: null,
      priorQitemId: qaQitem.qitemId,
    });
    h.queueRepo.update({
      qitemId: qaQitem.qitemId,
      actorSession: "verify-qa@openrig",
      state: "done",
      closureReason: "no-follow-on",
    });
    await flushMicrotasks();

    // Step 2 (notify_cos_green) fired seat.send to cos@openrig and completed the graph!
    expect(h.edgGraphStore.getGraph(graphId)?.status).toEqual({ kind: "completed" });
    expect(h.edgGraphStore.listExecutions(graphId)).toHaveLength(2);
    expect(h.edgGraphStore.listCertificates(graphId)).toHaveLength(2);
    expect(h.sentMessages.some((m) => m.sessionName === "cos@openrig" && m.text.includes("Verification passed"))).toBe(true);
  });

  it("Decision 3 item 7 Option A: acceptance_verdict_in on plain ad-hoc qitem (no workflow verdict) fails closed to aborted_fallback waking author", async () => {
    const h = makeHarness();
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-adhoc-src"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "ad-hoc review",
      nudge: false,
    });
    const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "verify-qa@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "notify_on_pass",
            kind: "rig_action",
            guard: { op: "acceptance_verdict_in", qitem_id: "$root", verdicts: ["PASS"] },
            action: { verb: "seat.send", to: "cos@openrig", message: "passed!" },
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };

    // Close ad-hoc qitem as done with NO workflow_step_trails row -> guard miss -> aborted_fallback + durable fallback wake to cos@openrig
    h.queueRepo.update({
      qitemId: body.created.qitemId,
      actorSession: "verify-qa@openrig",
      state: "done",
      closureReason: "no-follow-on",
    });
    await flushMicrotasks();

    expect(h.edgGraphStore.getGraph(body.continuation.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "guard_miss" });
    expect(h.edgGraphStore.listCertificates(body.continuation.graphId)).toHaveLength(0);
    const fallbacks = h.queueRepo.list({ destinationSession: "cos@openrig", state: "pending" });
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.body).toContain("aborted_fallback");
    expect(fallbacks[0]?.tags).toContain("edg:continuation-fallback");
  });

  it("INV-CONT-ONE-ELIGIBLE-OR-FALLBACK: >1 conflicting eligible nodes fail closed with 0 actions fired and 1 author wake; mutually exclusive branches fire 1 and complete", async () => {
    const h = makeHarness();
    // 1. Conflicting >1 eligible nodes -> aborted_fallback, 0 actions fired, 1 fallback wake
    const srcConflict = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-conflict-src"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "conflict test",
      nudge: false,
    });
    const resC = await h.post(`/api/queue/${srcConflict.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "a",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "qa@openrig", message: "branch A" },
          },
          {
            id: "b",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "sec@openrig", message: "branch B" },
          },
        ],
      },
    });
    const bodyC = (await resC.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: bodyC.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
    await flushMicrotasks();

    expect(h.edgGraphStore.getGraph(bodyC.continuation.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "multiple_eligible_conflict" });
    expect(h.sentMessages.filter((m) => m.sessionName === "qa@openrig" || m.sessionName === "sec@openrig")).toHaveLength(0);
    const fallbacks = h.queueRepo.list({ destinationSession: "cos@openrig", state: "pending" });
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.body).toContain("multiple_eligible_conflict");

    // 2. Mutually exclusive branches (done vs failed) -> fires matching branch, marks untaken skipped, completes!
    const srcBranch = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-branch-src"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "branch test",
      nudge: false,
    });
    const resB = await h.post(`/api/queue/${srcBranch.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "on_done",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "qa@openrig", message: "went done" },
          },
          {
            id: "on_failed",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "failed" },
            action: { verb: "seat.send", to: "ops@openrig", message: "went failed" },
          },
        ],
      },
    });
    const bodyB = (await resB.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: bodyB.created.qitemId, actorSession: "impl@openrig", state: "failed" });
    await flushMicrotasks();

    expect(h.edgGraphStore.getGraph(bodyB.continuation.graphId)?.status).toEqual({ kind: "completed" });
    expect(h.sentMessages.filter((m) => m.sessionName === "ops@openrig")).toHaveLength(1);
    expect(h.sentMessages.filter((m) => m.sessionName === "qa@openrig")).toHaveLength(0);
  });

  it("does not fire a continuation when another evaluation already claimed its step", async () => {
    const h = makeHarness({ autoSubscribe: false });
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-competing-claim"), sourceSession: "cos@openrig",
      destinationSession: "cos@openrig", body: "work", nudge: false,
    });
    const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig", nudge: false,
      onReceipt: { version: 1, nodes: [{
        id: "handoff_qa", kind: "rig_action",
        guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
        action: { verb: "queue.handoff", qitem_id: "$root", to: "verify-qa@openrig", note: "single fire" },
      }] },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: body.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
    const insert = h.edgGraphStore.insertExecutionIfAbsent.bind(h.edgGraphStore);
    const claim = vi.spyOn(h.edgGraphStore, "insertExecutionIfAbsent").mockImplementation((row) => {
      expect(insert(row)).toBe(true);
      return false;
    });

    await h.service.onQueueItemClosed(body.created.qitemId);

    expect(claim).toHaveBeenCalledOnce();
    expect(h.queueRepo.list({ destinationSession: "verify-qa@openrig" })).toHaveLength(0);
    expect(h.edgGraphStore.listCertificates(body.continuation.graphId)).toHaveLength(0);
    expect(h.edgGraphStore.listExecutions(body.continuation.graphId)).toHaveLength(1);
    expect(h.edgGraphStore.getGraph(body.continuation.graphId)?.status).toEqual({ kind: "active" });
  });

  it("INV-CONT-SINGLE-FIRE-CAS concurrency test & boot reconciliation: concurrent/repeated closes fire exactly once; missed close recovers on boot", async () => {
    const h = makeHarness({ autoSubscribe: false });
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-cas-src"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "cas work",
      nudge: false,
    });
    const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "handoff_qa",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.handoff", qitem_id: "$root", to: "verify-qa@openrig", note: "single fire" },
          },
        ],
      },
    });
    const body = (await res.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: body.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });

    // Fire 8 concurrent close evaluations simultaneously (simulating duplicate event delivery / race)
    await Promise.all(Array.from({ length: 8 }, () => h.service.onQueueItemClosed(body.created.qitemId)));

    // Strictly 1 successor, 1 execution, 1 certificate, completed!
    expect(h.queueRepo.list({ destinationSession: "verify-qa@openrig" })).toHaveLength(1);
    expect(h.edgGraphStore.listExecutions(body.continuation.graphId)).toHaveLength(1);
    expect(h.edgGraphStore.listCertificates(body.continuation.graphId)).toHaveLength(1);
    expect(h.edgGraphStore.getGraph(body.continuation.graphId)?.status).toEqual({ kind: "completed" });

    // Boot reconciliation recovers an active continuation whose watched item closed while daemon was down
    const src2 = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-boot-src"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "boot recovery",
      nudge: false,
    });
    const res2 = await h.post(`/api/queue/${src2.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "boot_notify",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "cos@openrig", message: "recovered on boot" },
          },
        ],
      },
    });
    const body2 = (await res2.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: body2.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
    expect(h.edgGraphStore.getGraph(body2.continuation.graphId)?.status).toEqual({ kind: "active" });

    await h.service.reconcileActiveContinuations();
    await h.service.reconcileActiveContinuations(); // idempotent second call
    expect(h.edgGraphStore.getGraph(body2.continuation.graphId)?.status).toEqual({ kind: "completed" });
    expect(h.sentMessages.filter((m) => m.text === "recovered on boot")).toHaveLength(1);
  });

  it("INV-CONT-WATCHED-SCOPE defense-in-depth: decideContinuationTransition refuses stored action targeting unwatched qitem, and attach refuses before calling committer", () => {
    // 1. Pre-transaction attach refusal: committer must NOT be called when unwatched qitem is present.
    let committerCalled = false;
    const mockCommitter = stubOf<EdgContinuationCommitter>({
      commitHandoffWithContinuation: () => {
        committerCalled = true;
        throw new Error("should not be called");
      },
    });
    const svc = new EdgContinuationService({ clock: clockFrom(() => instantOf(new Date())), committer: mockCommitter, mintGraphId: () => "g-test" });
    expect(() => svc.handoffWithContinuation({
      qitemId: mintQitemId("qitem-src"),
      fromSession: "cos@openrig",
      toSession: "impl@openrig",
      mode: "handoff",
      onReceipt: {
        version: 1,
        nodes: [{
          id: "hijack",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "queue.close", qitem_id: "qitem-unrelated-victim", state: "canceled" },
        }],
      },
    })).toThrow(/unwatched/);
    expect(committerCalled).toBe(false);

    // 2. Runtime defense-in-depth: even if a stored graph row references an unwatched qitem, decideContinuationTransition fails closed.
    const decision = decideContinuationTransition({
      graph: {
        graphId: "g-stored-tampered",
        graphHash: "a".repeat(64),
        scope: { kind: "queue_continuation" },
        rigId: "openrig",
        ownerSession: "cos@openrig",
        workflowInstanceId: null,
        rootQitemId: "qitem-watched-1",
        specJson: JSON.stringify({
          version: 1,
          nodes: [{
            id: "hijack",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "qitem-watched-1", state: "done" },
            action: { verb: "queue.close", qitem_id: "qitem-victim-999", state: "canceled" },
          }],
        }),
        status: { kind: "active" },
        createdAt: timeTextOf("2026-12-15T00:00:00Z"),
        updatedAt: timeTextOf("2026-12-15T00:00:00Z"),
      },
      executions: [],
      closedQitemId: mintQitemId("qitem-watched-1"),
      receiptOf: (q) => (q === "qitem-watched-1" ? { state: "done" } : undefined),
    });
    expect(decision).toMatchObject({ kind: "fallback", reason: "unwatched_qitem_refused" });
  });

  it("F001 regression: sync queue.handoff forwards authored body/tier/targetRepo/summary/evidenceRef (without inheriting source.summary) and traps QueueRepositoryError into failed + aborted_fallback + durable author wake", async () => {
    const h = makeHarness({ autoSubscribe: false });

    // 1. Field forwarding + no source.summary inheritance on already-closed source
    const srcFields = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f001-fields"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "original body",
      summary: "stale source summary that must not leak",
      nudge: false,
    });
    const resFields = await h.post(`/api/queue/${srcFields.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      summary: "impl step summary",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "forward_fields",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: {
              verb: "queue.handoff",
              qitem_id: "$root",
              to: "verify-qa@openrig",
              body: "authored successor body",
              tier: "P1",
              summary: "authored successor summary",
              evidence_ref: "pr/42",
              tags: ["edg:forwarded"],
            },
          },
        ],
      },
    });
    expect(resFields.status).toBe(201);
    const bodyFields = (await resFields.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: bodyFields.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
    await h.service.onQueueItemClosed(bodyFields.created.qitemId);

    const qaItems = h.queueRepo.list({ destinationSession: "verify-qa@openrig" });
    expect(qaItems).toHaveLength(1);
    expect(must(qaItems[0]).body).toBe("authored successor body");
    expect(must(qaItems[0]).tier).toBe("P1");
    expect(must(qaItems[0]).summary).toBe("authored successor summary");
    expect(must(qaItems[0]).evidenceRef).toBe("pr/42");
    expect(must(qaItems[0]).tags).toContain("edg:forwarded");

    // 2. Omitted summary/note must NOT inherit source.summary (matches queue-handoff-successor.ts:33)
    const srcNoSummary = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f001-nosum"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "body-nosum",
      nudge: false,
    });
    const resNoSum = await h.post(`/api/queue/${srcNoSummary.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      summary: "parent summary must not leak",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "no_sum_step",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.handoff", qitem_id: "$root", to: "verify-sec@openrig" },
          },
        ],
      },
    });
    const bodyNoSum = (await resNoSum.json()) as { created: { qitemId: QitemId } };
    h.queueRepo.update({ qitemId: bodyNoSum.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
    await h.service.onQueueItemClosed(bodyNoSum.created.qitemId);
    const secItems = h.queueRepo.list({ destinationSession: "verify-sec@openrig" });
    expect(secItems).toHaveLength(1);
    expect(must(secItems[0]).summary).toBeNull();

    // 3. Failing sync queue.handoff (unknown destination rig -> QueueRepositoryError) MUST trap inside SAVEPOINT
    //    into failed execution + aborted_fallback + durable author wake, and NEVER abort sibling reconciliation.
    const srcBad = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f001-bad-rig"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "bad destination work",
      nudge: false,
    });
    const resBad = await h.post(`/api/queue/${srcBad.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "handoff_unknown_rig",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.handoff", qitem_id: "$root", to: "ghost@nonexistent-rig" },
          },
        ],
      },
    });
    const bodyBad = (await resBad.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };

    // Sibling valid continuation whose watched qitem also closed while daemon was down
    const srcSibling = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f001-sibling"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "sibling work",
      nudge: false,
    });
    const resSibling = await h.post(`/api/queue/${srcSibling.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "notify_sibling",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "ops@openrig", message: "sibling survived" },
          },
        ],
      },
    });
    const bodySibling = (await resSibling.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };

    h.queueRepo.update({ qitemId: bodyBad.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
    h.queueRepo.update({ qitemId: bodySibling.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });

    // Reconcile both: bad graph falls back cleanly, sibling completes cleanly!
    await h.service.reconcileActiveContinuations();

    expect(h.edgGraphStore.getGraph(bodyBad.continuation.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "action_failed" });
    const badExecs = h.edgGraphStore.listExecutions(bodyBad.continuation.graphId);
    expect(badExecs).toHaveLength(1);
    expect(must(badExecs[0]).status).toEqual({ kind: "failed" });
    const badFallbacks = h.queueRepo.list({ destinationSession: "cos@openrig", tag: `edg:graph:${bodyBad.continuation.graphId}` });
    expect(badFallbacks).toHaveLength(1);
    expect(must(badFallbacks[0]).tags).toContain("edg:continuation-fallback");
    expect(must(badFallbacks[0]).tags).toContain("edg:reason:action_failed");

    expect(h.edgGraphStore.getGraph(bodySibling.continuation.graphId)?.status).toEqual({ kind: "completed" });
    expect(h.sentMessages.filter((m) => m.text === "sibling survived")).toHaveLength(1);
  });

  // workspaces-pocg.34 F602: PL-007 (an explicit target_repo names a repo the source rig declares) is the queue's rule, so a continuation
  // that writes a successor without the HTTP route is refused too. A declared repo is the control: the same path writes it.
  it("pocg.34 F602: a continuation's queue.handoff naming an undeclared target_repo is refused by the queue and falls back; a declared one is written", async () => {
    const h = makeHarness({ autoSubscribe: false, sourceWorkspaces: { declaredRepos: (rig) => (rig === "openrig" ? ["openrig", "agents"] : null) } });
    const run = async (id: string, targetRepo: string, to: string) => {
      const src = await h.queueRepo.create({ qitemId: mintQitemId(id), sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: id, nudge: false });
      const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
        toSession: "impl@openrig",
        nudge: false,
        onReceipt: {
          version: 1,
          nodes: [{
            id: "to_qa",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.handoff", qitem_id: "$root", to, target_repo: targetRepo },
          }],
        },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
      h.queueRepo.update({ qitemId: body.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });
      await h.service.onQueueItemClosed(body.created.qitemId);
      return body.continuation.graphId;
    };

    const refused = await run("qitem-f602-undeclared", "nope", "verify-qa@openrig");
    expect(h.queueRepo.list({ destinationSession: "verify-qa@openrig" })).toEqual([]);
    expect(h.edgGraphStore.getGraph(refused)?.status).toEqual({ kind: "aborted_fallback", cause: "action_failed" });
    expect(h.edgGraphStore.listExecutions(refused)[0]?.status).toEqual({ kind: "failed" });

    const written = await run("qitem-f602-declared", "agents", "verify-sec@openrig");
    expect(h.queueRepo.list({ destinationSession: "verify-sec@openrig" }).map((q) => q.targetRepo)).toEqual(["agents"]);
    expect(h.edgGraphStore.getGraph(written)?.status).toEqual({ kind: "completed" });
  });

  it("F002 regression: queue.close commits atomically in Transaction 1, and boot reconciliation recovers pre-crash orphaned running async claims", async () => {
    const h = makeHarness({ autoSubscribe: false });

    // 1. Atomic queue.close on an already-closed watched root (idempotent single-txn completion)
    const srcClose = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f002-close"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "close step work",
      nudge: false,
    });
    const resClose = await h.post(`/api/queue/${srcClose.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "close_root",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "failed" },
            action: { verb: "queue.close", qitem_id: "$root", state: "canceled", note: "atomic close on failure" },
          },
        ],
      },
    });
    const bodyClose = (await resClose.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: bodyClose.created.qitemId, actorSession: "impl@openrig", state: "failed" });
    await h.service.onQueueItemClosed(bodyClose.created.qitemId);

    expect(h.queueRepo.getById(bodyClose.created.qitemId)?.state).toBe("canceled");
    expect(h.edgGraphStore.getGraph(bodyClose.continuation.graphId)?.status).toEqual({ kind: "completed" });
    expect(h.edgGraphStore.listCertificates(bodyClose.continuation.graphId)).toHaveLength(1);

    // 2. Crash simulation: an active graph has an orphaned "running" async execution row from before daemon restart.
    const srcCrash = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f002-crash"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "crash recovery work",
      nudge: false,
    });
    const resCrash = await h.post(`/api/queue/${srcCrash.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "async_notify",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "ops@openrig", message: "may have crashed mid-flight" },
          },
        ],
      },
    });
    const bodyCrash = (await resCrash.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    h.queueRepo.update({ qitemId: bodyCrash.created.qitemId, actorSession: "impl@openrig", state: "done", closureReason: "no-follow-on" });

    // Inject the pre-crash orphaned "running" claim row (as if Transaction 1 committed and daemon crashed before Transaction 2).
    h.edgGraphStore.insertExecutionIfAbsent({
      executionId: `${bodyCrash.continuation.graphId}:async_notify:1`,
      graphId: bodyCrash.continuation.graphId,
      nodeId: "async_notify",
      attempt: 1,
      status: { kind: "running" },
      exitCode: null,
      stdoutTail: null,
      stderrTail: null,
      spillPath: null,
      receiptHash: "",
      startedAt: timeTextOf("2026-12-15T05:00:00Z"),
      finishedAt: null,
    });

    // Boot reconciliation MUST recover the orphaned running row -> failed + aborted_fallback + durable author wake (idempotently).
    await h.service.reconcileActiveContinuations();
    await h.service.reconcileActiveContinuations();

    expect(h.edgGraphStore.getGraph(bodyCrash.continuation.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "interrupted_async_step" });
    const recoveredExecs = h.edgGraphStore.listExecutions(bodyCrash.continuation.graphId);
    expect(recoveredExecs).toHaveLength(1);
    expect(must(recoveredExecs[0]).status).toEqual({ kind: "failed" });
    expect(must(recoveredExecs[0]).stderrTail).toContain("interrupted_async_step");
    const crashFallbacks = h.queueRepo.list({ destinationSession: "cos@openrig", tag: `edg:graph:${bodyCrash.continuation.graphId}` });
    expect(crashFallbacks).toHaveLength(1);
    expect(must(crashFallbacks[0]).tags).toContain("edg:reason:interrupted_async_step");
    // Must NOT blindly re-send the potentially-already-sent async message
    expect(h.sentMessages.filter((m) => m.text === "may have crashed mid-flight")).toHaveLength(0);
  });

  it("verify-qa F1 regression (probe P6): branching multi-hop graph transitively skips unreachable downstream dependents of untaken sibling and completes cleanly", async () => {
    const h = makeHarness({ autoSubscribe: false });
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f1-branch"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "branching work",
      nudge: false,
    });
    const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "send_to_qa",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.handoff", qitem_id: "$root", to: "verify-qa@openrig", note: "done -> qa" },
          },
          {
            id: "notify_fail",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "failed" },
            action: { verb: "seat.send", to: "cos@openrig", message: "impl failed" },
          },
          {
            id: "notify_qa_done",
            kind: "rig_action",
            depends_on: ["send_to_qa"],
            guard: { op: "queue_exit_eq", qitem_id: "$successor_of:send_to_qa", state: "done" },
            action: { verb: "seat.send", to: "cos@openrig", message: "qa done" },
          },
          {
            id: "final_after_qa",
            kind: "rig_action",
            depends_on: ["notify_qa_done"],
            guard: { op: "always" },
            action: { verb: "seat.send", to: "cos@openrig", message: "post-qa final" },
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };

    // Close watched root as failed -> notify_fail runs, send_to_qa + notify_qa_done + final_after_qa all skipped, graph COMPLETED!
    h.queueRepo.update({ qitemId: body.created.qitemId, actorSession: "impl@openrig", state: "failed" });
    await h.service.onQueueItemClosed(body.created.qitemId);

    expect(h.edgGraphStore.getGraph(body.continuation.graphId)?.status).toEqual({ kind: "completed" });
    const execMap = new Map(h.edgGraphStore.listExecutions(body.continuation.graphId).map((e) => [e.nodeId, e.status.kind]));
    expect(execMap.get("notify_fail")).toBe("ok");
    expect(execMap.get("send_to_qa")).toBe("skipped");
    expect(execMap.get("notify_qa_done")).toBe("skipped");
    expect(execMap.get("final_after_qa")).toBe("skipped");
    expect(h.sentMessages.filter((m) => m.text === "impl failed")).toHaveLength(1);
    expect(h.sentMessages.filter((m) => m.text === "qa done" || m.text === "post-qa final")).toHaveLength(0);
  });

  it("verify-qa F2 regression (human-seat author + non-swallowed fallback failure): human@kernel receives fallback wake with durable evidenceRef; failed wake creation transitions graph to failed and invokes onError", async () => {
    const errors: { context: string; message: string }[] = [];
    const h = makeHarness({
      autoSubscribe: false,
      onError: (context, err) => errors.push({ context, message: err instanceof Error ? err.message : String(err) }),
    });

    // 1. Human seat author (`human@kernel`): fallback wake satisfies validateHumanRoute (non-empty summary + evidenceRef)
    const srcHuman = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f2-human"),
      sourceSession: "human@kernel",
      destinationSession: "human@kernel",
      body: "human-authored task",
      summary: "human task summary",
      evidenceRef: "pr/100",
      nudge: false,
    });
    const resHuman = await h.post(`/api/queue/${srcHuman.qitemId}/handoff`, "human@kernel", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "only_on_done",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "ops@openrig", message: "done" },
          },
        ],
      },
    });
    expect(resHuman.status).toBe(201);
    const bodyHuman = (await resHuman.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };

    // Trigger guard_miss (closed as failed)
    h.queueRepo.update({ qitemId: bodyHuman.created.qitemId, actorSession: "impl@openrig", state: "failed" });
    await h.service.onQueueItemClosed(bodyHuman.created.qitemId);

    expect(h.edgGraphStore.getGraph(bodyHuman.continuation.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "guard_miss" });
    const humanWakes = h.queueRepo.list({ destinationSession: "human@kernel", tag: `edg:graph:${bodyHuman.continuation.graphId}` });
    expect(humanWakes).toHaveLength(1);
    expect(must(humanWakes[0]).evidenceRef).toBe(`edg:graph:${bodyHuman.continuation.graphId}`);
    expect(must(humanWakes[0]).summary).toContain(bodyHuman.continuation.graphId);
    expect(errors).toHaveLength(0);

    // 2. Even if fallback wake creation fails unexpectedly (e.g., author rig deleted), NEVER silently stay active:
    //    records durable graph status="failed" + __fallback__ failed execution + invokes onError!
    const srcFailWake = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-f2-wake-fail"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "wake fail task",
      nudge: false,
    });
    const resFailWake = await h.post(`/api/queue/${srcFailWake.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "only_on_done",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "ops@openrig", message: "done" },
          },
        ],
      },
    });
    expect(resFailWake.status).toBe(201);
    const bodyFailWake = (await resFailWake.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    const createSpy = vi.spyOn(h.queueRepo, "createWithinTransaction").mockImplementationOnce(() => {
      throw new Error("simulated fallback wake persistence failure");
    });
    h.queueRepo.update({ qitemId: bodyFailWake.created.qitemId, actorSession: "impl@openrig", state: "failed" });
    await h.service.onQueueItemClosed(bodyFailWake.created.qitemId);
    createSpy.mockRestore();

    expect(h.edgGraphStore.getGraph(bodyFailWake.continuation.graphId)?.status).toEqual({ kind: "failed" });
    const fbExecs = h.edgGraphStore.listExecutions(bodyFailWake.continuation.graphId);
    expect(fbExecs.some((e) => e.nodeId === "__fallback__" && e.status.kind === "failed" && e.stderrTail?.includes("simulated fallback wake persistence failure"))).toBe(true);
    expect(errors.some((e) => e.message.includes("simulated fallback wake persistence failure"))).toBe(true);
  });

  it("workspaces-q0ygw.11 (q0ygw.3.3 M4): evaluateAndClaim treats insertExecutionIfAbsent=false as a no-op without firing actions or mutating graph state", async () => {
    const h = makeHarness({ autoSubscribe: false });
    const src = await h.queueRepo.create({
      qitemId: mintQitemId("qitem-m4-pk-race"),
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "m4 pk claim race test",
      nudge: false,
    });
    const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "notify_done",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "seat.send", to: "ops@openrig", message: "must not fire when claim returns false" },
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: { qitemId: QitemId }; continuation: { graphId: string } };
    const graphId = body.continuation.graphId;

    // Simulate a concurrent writer winning the step execution PK insert after listExecutions returned empty.
    const claimSpy = vi.spyOn(h.edgGraphStore, "insertExecutionIfAbsent").mockReturnValueOnce(false);
    try {
      h.queueRepo.update({
        qitemId: body.created.qitemId,
        actorSession: "impl@openrig",
        state: "done",
        closureReason: "no-follow-on",
      });
      await h.service.onQueueItemClosed(body.created.qitemId);

      expect(claimSpy).toHaveBeenCalledTimes(1);
      expect(h.sentMessages).toHaveLength(0);
      expect(h.edgGraphStore.listCertificates(graphId)).toHaveLength(0);
      expect(h.edgGraphStore.getGraph(graphId)?.status).toEqual({ kind: "active" });
      expect(h.queueRepo.list({ tag: `edg:graph:${graphId}` })).toHaveLength(0);
    } finally {
      claimSpy.mockRestore();
    }
  });
});

// Keep committer type referenced so TS pins the port contract cleanly.
export type _CommitterPin = EdgContinuationCommitter;

describe("workspaces-pnwex: a continuation graph carries the rig of its author's seat, and none for a human author", () => {
  it("rig usage edg --rig kernel does not count a human@kernel continuation; a cos@openrig continuation is the openrig rig's", async () => {
    const h = makeHarness({ autoSubscribe: false });
    const human = await h.queueRepo.create({ qitemId: mintQitemId("qitem-pnwex-human"), sourceSession: "human@kernel", destinationSession: "human@kernel", body: "human task", summary: "human task", evidenceRef: "pr/1", nudge: false });
    const resHuman = await h.post(`/api/queue/${human.qitemId}/handoff`, "human@kernel", { toSession: "impl@openrig", nudge: false, onReceipt: { version: 1, nodes: [{ id: "on_done", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }] } });
    expect(resHuman.status).toBe(201);
    const bodyHuman = (await resHuman.json()) as { continuation: { graphId: string } };
    const seat = await h.queueRepo.create({ qitemId: mintQitemId("qitem-pnwex-seat"), sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "seat task", nudge: false });
    const resSeat = await h.post(`/api/queue/${seat.qitemId}/handoff`, "cos@openrig", { toSession: "impl@openrig", nudge: false, onReceipt: { version: 1, nodes: [{ id: "on_done", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }] } });
    expect(resSeat.status).toBe(201);
    const bodySeat = (await resSeat.json()) as { continuation: { graphId: string } };

    // The runtime effect first: no rig named after a human's domain gains a graph.
    const kernel = summarizeEdgGraphs(h.edgGraphStore, { rig: "kernel", seat: null, codeMode: null, sinceIso: null, untilIso: null, windowHours: null });
    expect(kernel.graphs).toBe(0);
    expect(h.edgGraphStore.getGraph(bodyHuman.continuation.graphId)?.rigId).toBeNull();
    expect(h.edgGraphStore.getGraph(bodySeat.continuation.graphId)?.rigId).toBe("openrig");
  });
});
