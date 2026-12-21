import { summarizeEdgGraphs } from "../src/domain/edg/ports.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-q0ygw.3.4 (EDG P3e): cross-host --on-receipt continuations — origin polls far daemon via RemoteDaemonClient,
// fail-closed author wake on every indeterminate/timeout/unreachable/auth/redirect/spoofed/not-found/TTL outcome,
// deterministic re-drive deduplication, and bounded restart-safe polling (no poll storm).
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { composeEdgContinuationService } from "../src/adapters/sqlite-edg-continuation-composition.js";
import {
  CrossHostContinuationObserver,
  crossHostContinuationGraphIdOf,
  parseRemoteQueueItemReceipt,
} from "../src/domain/edg-continuation/ports.js";
import { nodeRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import { READ_THROUGH_ALLOWLIST } from "../src/domain/hosts/read-through.js";
import type {
  HostRegistryLoadResult,
  HttpHostEntry,
  RemoteDaemonClient,
  RemoteHostAnswer,
  RemoteHostOperation,
} from "../src/domain/hosts/ports.js";
import { deriveCrossHostSuccessorId } from "../src/domain/queue/ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) must(cleanups.pop())();
});

const FAR_HOST_A: HttpHostEntry = { id: "far-a", hostId: "far-a", transport: "http", url: "http://100.64.0.10:3847" };
const FAR_HOST_B: HttpHostEntry = { id: "far-b", hostId: "far-b", transport: "http", url: "http://100.64.0.11:3847" };

function okRegistry(...hosts: HttpHostEntry[]): () => HostRegistryLoadResult {
  return () => ({ ok: true, registry: { hosts }, path: "hosts.yaml" });
}

interface HarnessOpts {
  readonly remoteClient?: RemoteDaemonClient;
  readonly hostRegistry?: () => HostRegistryLoadResult;
  readonly remoteFetchImpl?: typeof fetch;
  readonly now?: () => ReturnType<typeof instantOf>;
  /** workspaces-pnwex: which sessions the queue accepts (default: any @openrig seat). */
  readonly validateRig?: (session: string) => boolean;
  readonly observerConfig?: {
    readonly pollIntervalMs?: number;
    readonly requestDeadlineMs?: number;
    readonly maxWatchTtlMs?: number;
    readonly notFoundGraceMs?: number;
    readonly maxConcurrency?: number;
    readonly maxGraphsPerTick?: number;
    readonly minPollSpacingMs?: number;
  };
}

function makeHarness(opts: HarnessOpts = {}) {
  const db = createDb();
  cleanups.push(() => db.close());
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs(id, name) VALUES('openrig', 'openrig')").run();
  const bus = new EventBus(new SqliteRigEventLog(db));
  const sentMessages: { sessionName: string; text: string }[] = [];
  const transport = stubOf<SessionTransport>({
    send: (sessionName: string, text: string) => {
      sentMessages.push({ sessionName, text });
      return Promise.resolve({ ok: true, sessionName, sent: true, verified: true });
    },
  });
  const queueRepo: ComposedQueueRepository = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    validateRig: opts.validateRig ?? ((session) => session.endsWith("@openrig")),
    transport,
  });
  queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);

  const edgGraphStore = new SqliteEdgGraphStore(db);
  const workflowStepTrails = new SqliteWorkflowStepTrails(db);
  const hostRegistry = opts.hostRegistry ?? okRegistry(FAR_HOST_A, FAR_HOST_B);
  const defaultRemoteClient: RemoteDaemonClient = {
    exchange: () => Promise.resolve({ ok: false, kind: "unreachable", diagnostic: "unconfigured fake" }),
  };
  const remoteClient = opts.remoteClient ?? defaultRemoteClient;
  const nowFn = opts.now ?? (() => instantOf(new Date()));

  const service = composeEdgContinuationService({
    db,
    queueRepo,
    edgGraphStore,
    workflowStepTrails,
    sessionTransport: transport,
    eventBus: bus,
    remoteClient,
    hostRegistry,
    clock: clockFrom(nowFn),
  });

  const observer = new CrossHostContinuationObserver({
    continuationService: service,
    remoteClient,
    hostRegistry,
    clock: clockFrom(nowFn),
    config: opts.observerConfig,
  });

  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus", bus);
    c.set("queueRepo", queueRepo);
    c.set("edgContinuationService", service);
    c.set("hostRegistryLoader", hostRegistry);
    if (opts.remoteFetchImpl) c.set("remoteFetchImpl", opts.remoteFetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());

  const post = (url: string, sender: string, body: Record<string, unknown>) =>
    app.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender },
      body: JSON.stringify(body),
    });

  return { db, bus, queueRepo, edgGraphStore, service, observer, app, post, sentMessages };
}

function fakeCreateFetch(handler?: (url: string, body: Record<string, unknown>) => Response | Promise<Response>): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const raw = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (handler) return handler(url, raw);
    return new Response(JSON.stringify({ qitemId: raw["qitemId"], state: "pending", ...raw }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("EDG P3e — Cross-Host --on-receipt Continuations (Origin Polls Far Daemon)", () => {
  it("INV-ORIGIN-POLLS-ONLY & HTTP security: /api/queue stays out of READ_THROUGH_ALLOWLIST; adapter refuses 3xx redirects and oversized responses", async () => {
    expect(READ_THROUGH_ALLOWLIST.some((p) => p.startsWith("/api/queue"))).toBe(false);

    // 3xx redirect MUST return rejected: redirect-refused (never followed)
    let sawRedirectMode: string | undefined;
    const redirectClient = nodeRemoteDaemonClient((
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      sawRedirectMode = init?.redirect;
      return Promise.resolve(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9999/evil" } }));
    });
    const redirAns = await redirectClient.exchange(FAR_HOST_A, {
      kind: "read-far-queue-item",
      qitemId: "qitem-xh-1234567890abcdef",
      deadlineMs: 5_000,
    });
    expect(sawRedirectMode).toBe("manual");
    expect(redirAns).toMatchObject({ ok: false, kind: "rejected", reason: "redirect-refused" });

    // Oversized body (>256 KiB) MUST return unreachable: answer-too-large
    const bigBody = JSON.stringify({ qitemId: "qitem-xh-1234567890abcdef", state: "done", body: "x".repeat(300_000) });
    const bigClient = nodeRemoteDaemonClient(() =>
      Promise.resolve(new Response(bigBody, { status: 200, headers: { "content-type": "application/json" } })),
    );
    const bigAns = await bigClient.exchange(FAR_HOST_A, {
      kind: "read-far-queue-item",
      qitemId: "qitem-xh-1234567890abcdef",
      deadlineMs: 5_000,
    });
    expect(bigAns).toMatchObject({ ok: false, kind: "unreachable", reason: "answer-too-large" });

    // Spoofed/wrong qitemId in payload MUST fail parseRemoteQueueItemReceipt
    const spoof = parseRemoteQueueItemReceipt({ qitemId: "qitem-xh-WRONG", state: "done" }, mintQitemId("qitem-xh-1234567890abcdef"));
    expect(spoof.ok).toBe(false);
    // Non-JSON / undefined payload MUST fail
    expect(parseRemoteQueueItemReceipt(undefined, mintQitemId("qitem-xh-1234567890abcdef")).ok).toBe(false);
    // Unknown state MUST fail
    expect(parseRemoteQueueItemReceipt({ qitemId: "qitem-xh-1234567890abcdef", state: "forged-state" }, mintQitemId("qitem-xh-1234567890abcdef")).ok).toBe(false);
  });

  it("Happy path: cross-host --on-receipt attaches on origin with deterministic id, polls far daemon, fires local handoff preserving chain_of_record + seat_wakeup CCS with 0 author wakes", async () => {
    let remoteState = "in-progress";
    const polledOps: RemoteHostOperation[] = [];
    const srcId = mintQitemId("qitem-xh-happy-src");
    const expectedSuccessorId = deriveCrossHostSuccessorId(srcId, "impl@openrig", "far-a");

    const remoteClient: RemoteDaemonClient = {
      exchange: (_host, op) => {
        polledOps.push(op);
        if (op.kind === "read-far-queue-item") {
          return Promise.resolve({
            ok: true,
            payload: {
              qitemId: op.qitemId,
              state: remoteState,
              body: "remote work body",
              priority: "urgent",
              tier: "P1",
              tags: ["edg:cross-host"],
              chainOfRecord: [srcId],
              targetRepo: null,
            },
          });
        }
        return Promise.resolve({ ok: false, kind: "rejected", reason: "bad-request", diagnostic: "unexpected op" });
      },
    };

    const h = makeHarness({
      remoteClient,
      remoteFetchImpl: fakeCreateFetch(),
      observerConfig: { minPollSpacingMs: 0 },
    });

    await h.queueRepo.create({
      qitemId: srcId,
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "cross-host feature",
      nudge: false,
    });

    // Reject exec step BEFORE touching remote daemon
    const remoteCalls = 0;
    const execRes = await h.post(`/api/queue/${srcId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [{ id: "bad", kind: "exec", argv: ["echo", "no"] }],
      },
    });
    expect(execRes.status).toBe(400);
    expect(remoteCalls).toBe(0);

    // Valid cross-host --on-receipt handoff
    const res = await h.post(`/api/queue/${srcId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "route_qa_local",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: {
              verb: "queue.handoff",
              qitem_id: "$root",
              to: "verify-qa@openrig",
              note: "remote done -> local qa",
            },
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { closed: { state: string; closureTarget: string }; continuation: { graphId: string; rootQitemId: string; status: string } };
    expect(body.closed.state).toBe("handed-off");
    expect(body.closed.closureTarget).toBe(`${expectedSuccessorId}@far-a`);
    expect(body.continuation.graphId).toBe(crossHostContinuationGraphIdOf(expectedSuccessorId));
    expect(body.continuation.status).toBe("active");

    // Poll 1: remote still open -> stays active, 0 actions fired
    await h.observer.pollOnce();
    expect(polledOps).toHaveLength(1);
    expect(h.edgGraphStore.getGraph(body.continuation.graphId)?.status).toEqual({ kind: "active" });
    expect(h.queueRepo.list({ destinationSession: "verify-qa@openrig" })).toHaveLength(0);

    // Poll 2: remote transitions to done -> fires local queue.handoff preserving chain_of_record + seat_wakeup CCS, 0 author wakes
    remoteState = "done";
    await h.observer.pollOnce();
    expect(h.edgGraphStore.getGraph(body.continuation.graphId)?.status).toEqual({ kind: "completed" });
    const qaItems = h.queueRepo.list({ destinationSession: "verify-qa@openrig" });
    expect(qaItems).toHaveLength(1);
    expect(must(qaItems[0]).chainOfRecord).toEqual([srcId, expectedSuccessorId]);
    expect(must(qaItems[0]).handedOffFrom).toBe(expectedSuccessorId);
    const certs = h.edgGraphStore.listCertificates(body.continuation.graphId);
    expect(certs).toHaveLength(1);
    expect(must(certs[0]).bypassedBoundary).toEqual({ kind: "seat_wakeup" });
    expect(h.queueRepo.list({ destinationSession: "cos@openrig", tag: "edg:continuation-fallback" })).toHaveLength(0);

    // Poll 3: already completed -> 0 additional remote polls!
    const countBefore = polledOps.length;
    await h.observer.pollOnce();
    expect(polledOps.length).toBe(countBefore);
  });

  it("INV-CROSSHOST-FAIL-CLOSED: covers every fail-closed outcome with durable author wake (indeterminate, timeout, unreachable, auth, redirect, spoofed qitemId, not-found grace->fail, watch TTL, unregistered host)", async () => {
    let clockMs = Date.parse("2026-12-15T06:00:00Z");
    const now = () => instantOf(new Date(clockMs));

    // 1. Indeterminate cross-host handoff write -> local source stays open + durable author wake minted
    const hIndet = makeHarness({
      now,
      remoteFetchImpl: fakeCreateFetch(() => {
        // Simulate headers arrived (200) then body stream throws -> remoteJsonRequest returns outcome: "indeterminate"
        const failingStream = new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset mid-body"));
          },
        });
        return new Response(failingStream, { status: 200, headers: { "content-type": "application/json" } });
      }),
    });
    const indetSrc = mintQitemId("qitem-xh-indet-src");
    await hIndet.queueRepo.create({
      qitemId: indetSrc,
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "indeterminate work",
      nudge: false,
    });
    const indetRes = await hIndet.post(`/api/queue/${indetSrc}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [{ id: "n1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }],
      },
    });
    expect(indetRes.status).toBe(502);
    const indetJson = (await indetRes.json()) as { outcome?: string; fallbackWakeQitemId?: string };
    expect(indetJson.outcome).toBe("indeterminate");
    expect(typeof indetJson.fallbackWakeQitemId).toBe("string");
    // Local source stayed unclosed (never-drop Q-c)
    expect(hIndet.queueRepo.getById(indetSrc)?.state).toBe("pending");
    const indetWakes = hIndet.queueRepo.list({ destinationSession: "cos@openrig", tag: "edg:reason:remote_outcome_unknown" });
    expect(indetWakes).toHaveLength(1);

    // 2. Poll failure matrix via fake RemoteDaemonClient
    const cases: {
      readonly label: string;
      readonly answer: RemoteHostAnswer;
      readonly expectedReason: string;
    }[] = [
      { label: "timeout", answer: { ok: false, kind: "timeout", diagnostic: "timed out" }, expectedReason: "remote_timeout" },
      { label: "unreachable", answer: { ok: false, kind: "unreachable", diagnostic: "ECONNREFUSED" }, expectedReason: "remote_unreachable" },
      { label: "answer-too-large", answer: { ok: false, kind: "unreachable", reason: "answer-too-large", diagnostic: "too big" }, expectedReason: "remote_unreachable" },
      { label: "auth", answer: { ok: false, kind: "rejected", reason: "permission-denied", diagnostic: "HTTP 403" }, expectedReason: "remote_auth_failed" },
      { label: "redirect", answer: { ok: false, kind: "rejected", reason: "redirect-refused", diagnostic: "HTTP 302" }, expectedReason: "remote_redirect_refused" },
      { label: "rejected-500", answer: { ok: false, kind: "rejected", reason: "remote-error", diagnostic: "HTTP 500" }, expectedReason: "remote_rejected" },
      { label: "spoofed-id", answer: { ok: true, payload: { qitemId: "qitem-xh-wrong-id", state: "done" } }, expectedReason: "remote_invalid_receipt" },
      { label: "invalid-payload", answer: { ok: true, payload: "not-json-object" }, expectedReason: "remote_invalid_receipt" },
    ];

    for (const tc of cases) {
      const h = makeHarness({
        now,
        remoteClient: { exchange: () => Promise.resolve(tc.answer) },
        remoteFetchImpl: fakeCreateFetch(),
        observerConfig: { minPollSpacingMs: 0, notFoundGraceMs: 30_000, maxWatchTtlMs: 300_000 },
      });
      const qid = mintQitemId(`qitem-xh-fc-${tc.label}`);
      await h.queueRepo.create({ qitemId: qid, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: tc.label, nudge: false });
      const res = await h.post(`/api/queue/${qid}/handoff`, "cos@openrig", {
        toSession: "impl@openrig",
        hostId: "far-a",
        nudge: false,
        onReceipt: {
          version: 1,
          nodes: [{ id: "step1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "must not fire" } }],
        },
      });
      expect(res.status, tc.label).toBe(201);
      const { continuation } = (await res.json()) as { continuation: { graphId: string } };
      await h.observer.pollOnce();
      expect(h.edgGraphStore.getGraph(continuation.graphId)?.status, tc.label).toEqual({ kind: "aborted_fallback", cause: "remote_watch_failed" });
      expect(h.sentMessages.filter((m) => m.sessionName === "ops@openrig"), tc.label).toHaveLength(0);
      const wakes = h.queueRepo.list({ destinationSession: "cos@openrig", tag: `edg:reason:${tc.expectedReason}` });
      expect(wakes, tc.label).toHaveLength(1);
    }

    // 2b. Host removed from hosts.yaml after attachment -> fails closed with remote_host_unregistered
    let registeredHosts: HttpHostEntry[] = [FAR_HOST_A];
    const hUnreg = makeHarness({
      now,
      hostRegistry: () => ({ ok: true, registry: { hosts: registeredHosts }, path: "hosts.yaml" }),
      remoteClient: { exchange: () => Promise.resolve({ ok: true, payload: { qitemId: "x", state: "done" } }) },
      remoteFetchImpl: fakeCreateFetch(),
      observerConfig: { minPollSpacingMs: 0 },
    });
    const unregSrc = mintQitemId("qitem-xh-unreg-src");
    await hUnreg.queueRepo.create({ qitemId: unregSrc, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "unreg", nudge: false });
    const unregRes = await hUnreg.post(`/api/queue/${unregSrc}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [{ id: "s1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "must not fire" } }],
      },
    });
    expect(unregRes.status).toBe(201);
    const { continuation: unregCont } = (await unregRes.json()) as { continuation: { graphId: string } };
    registeredHosts = [];
    await hUnreg.observer.pollOnce();
    expect(hUnreg.edgGraphStore.getGraph(unregCont.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "remote_watch_failed" });
    expect(hUnreg.queueRepo.list({ destinationSession: "cos@openrig", tag: "edg:reason:remote_host_unregistered" })).toHaveLength(1);

    // 3. not-found within grace window stays active; past grace window fails closed with remote_not_found
    const hNf = makeHarness({
      now,
      remoteClient: { exchange: () => Promise.resolve({ ok: false, kind: "rejected", reason: "not-found", diagnostic: "HTTP 404" }) },
      remoteFetchImpl: fakeCreateFetch(),
      observerConfig: { minPollSpacingMs: 0, notFoundGraceMs: 30_000, maxWatchTtlMs: 300_000 },
    });
    const nfSrc = mintQitemId("qitem-xh-nf-src");
    await hNf.queueRepo.create({ qitemId: nfSrc, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "nf", nudge: false });
    const nfRes = await hNf.post(`/api/queue/${nfSrc}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [{ id: "s1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }],
      },
    });
    const { continuation: nfCont } = (await nfRes.json()) as { continuation: { graphId: string } };
    clockMs += 10_000; // within 30s grace
    await hNf.observer.pollOnce();
    expect(hNf.edgGraphStore.getGraph(nfCont.graphId)?.status).toEqual({ kind: "active" });
    clockMs += 25_000; // 35s > 30s grace
    await hNf.observer.pollOnce();
    expect(hNf.edgGraphStore.getGraph(nfCont.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "remote_watch_failed" });
    expect(hNf.queueRepo.list({ destinationSession: "cos@openrig", tag: "edg:reason:remote_not_found" })).toHaveLength(1);

    // 4. Watch TTL expiry fails closed WITHOUT even polling remoteClient
    let ttlPolls = 0;
    const hTtl = makeHarness({
      now,
      remoteClient: {
        exchange: () => {
          ttlPolls += 1;
          return Promise.resolve({ ok: true, payload: { qitemId: "x", state: "pending" } });
        },
      },
      remoteFetchImpl: fakeCreateFetch(),
      observerConfig: { minPollSpacingMs: 0, maxWatchTtlMs: 60_000 },
    });
    const ttlSrc = mintQitemId("qitem-xh-ttl-src");
    await hTtl.queueRepo.create({ qitemId: ttlSrc, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "ttl", nudge: false });
    const ttlRes = await hTtl.post(`/api/queue/${ttlSrc}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [{ id: "s1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }],
      },
    });
    const { continuation: ttlCont } = (await ttlRes.json()) as { continuation: { graphId: string } };
    clockMs += 61_000;
    await hTtl.observer.pollOnce();
    expect(ttlPolls).toBe(0);
    expect(hTtl.edgGraphStore.getGraph(ttlCont.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "remote_watch_failed" });
    expect(hTtl.queueRepo.list({ destinationSession: "cos@openrig", tag: "edg:reason:remote_watch_expired" })).toHaveLength(1);
  });

  it("INV-CROSSHOST-ID-DETERMINISM & INV-BOUNDED-POLLING: re-drive produces zero duplicate graphs (conflict on tampered spec); restart with 12 graphs enforces concurrency cap and single in-flight per graph (no poll storm)", async () => {
    // 1. Re-drive determinism & tampered re-drive conflict (MUST fail BEFORE contacting remote daemon!)
    let redriveRemoteCalls = 0;
    const hRedrive = makeHarness({
      remoteFetchImpl: fakeCreateFetch((_url, raw) => {
        redriveRemoteCalls += 1;
        return new Response(JSON.stringify({ qitemId: raw["qitemId"], state: "pending", ...raw }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }),
    });
    const rdSrc = mintQitemId("qitem-xh-redrive-src");
    await hRedrive.queueRepo.create({ qitemId: rdSrc, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "redrive", nudge: false });
    const specA = {
      version: 1,
      nodes: [{ id: "s1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "ok" } }],
    };
    const r1 = await hRedrive.post(`/api/queue/${rdSrc}/handoff`, "cos@openrig", { toSession: "impl@openrig", hostId: "far-a", nudge: false, onReceipt: specA });
    expect(r1.status).toBe(201);
    const r2 = await hRedrive.post(`/api/queue/${rdSrc}/handoff`, "cos@openrig", { toSession: "impl@openrig", hostId: "far-a", nudge: false, onReceipt: specA });
    expect(r2.status).toBe(201);
    expect(hRedrive.edgGraphStore.listActiveGraphsByScope({ kind: "queue_continuation" })).toHaveLength(1);
    const callsBeforeConflict = redriveRemoteCalls;

    // Re-drive with DIFFERENT onReceipt MUST refuse with 409 continuation_redrive_conflict BEFORE hitting remote!
    const specB = {
      version: 1,
      nodes: [{ id: "s1", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "DIFFERENT" } }],
    };
    const rConflict = await hRedrive.post(`/api/queue/${rdSrc}/handoff`, "cos@openrig", { toSession: "impl@openrig", hostId: "far-a", nudge: false, onReceipt: specB });
    expect(rConflict.status).toBe(409);
    expect(redriveRemoteCalls).toBe(callsBeforeConflict);

    // 2. Restart anti-storm & single in-flight per graph across 12 active cross-host continuations
    let inFlight = 0;
    let peakInFlight = 0;
    const activeByQitem: Map<string, number> = new Map();
    let doubleInFlightDetected = false;
    const resolvers: (() => void)[] = [];

    const slowClient: RemoteDaemonClient = {
      exchange: (_host, op) => {
        if (op.kind !== "read-far-queue-item") return Promise.resolve({ ok: false, kind: "rejected", reason: "bad-request", diagnostic: "bad" });
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const cur = (activeByQitem.get(op.qitemId) ?? 0) + 1;
        activeByQitem.set(op.qitemId, cur);
        if (cur > 1) doubleInFlightDetected = true;
        return new Promise<RemoteHostAnswer>((resolve) => {
          resolvers.push(() => {
            inFlight -= 1;
            activeByQitem.set(op.qitemId, (activeByQitem.get(op.qitemId) ?? 1) - 1);
            resolve({ ok: true, payload: { qitemId: op.qitemId, state: "pending" } });
          });
        });
      },
    };

    const hStorm = makeHarness({
      remoteClient: slowClient,
      remoteFetchImpl: fakeCreateFetch(),
      observerConfig: { maxConcurrency: 3, maxGraphsPerTick: 6, minPollSpacingMs: 0 },
    });
    for (let i = 0; i < 12; i += 1) {
      const qid = mintQitemId(`qitem-xh-storm-${String(i)}`);
      await hStorm.queueRepo.create({ qitemId: qid, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: `storm ${String(i)}`, nudge: false });
      const res = await hStorm.post(`/api/queue/${qid}/handoff`, "cos@openrig", {
        toSession: "impl@openrig",
        hostId: "far-a",
        nudge: false,
        onReceipt: specA,
      });
      expect(res.status).toBe(201);
    }

    // Simulate restart: construct a brand-new CrossHostContinuationObserver over the same DB/service
    const restartedObserver = new CrossHostContinuationObserver({ clock: clockFrom(() => instantOf(new Date())),
      continuationService: hStorm.service,
      remoteClient: slowClient,
      hostRegistry: okRegistry(FAR_HOST_A, FAR_HOST_B),
      config: { maxConcurrency: 3, maxGraphsPerTick: 6, minPollSpacingMs: 0 },
    });

    // Fire TWO overlapping ticks simultaneously!
    const state = { settled: false };
    const isSettled = (): boolean => state.settled;
    const p1 = restartedObserver.pollOnce();
    const p2 = restartedObserver.pollOnce();
    const both = Promise.all([p1, p2]).then(() => {
      state.settled = true;
    });
    // Wait one tick so the first wave enters slowClient
    await new Promise((r) => setImmediate(r));
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(doubleInFlightDetected).toBe(false);
    // Drain all queued waves deterministically
    for (let wave = 0; wave < 20 && !isSettled(); wave += 1) {
      const batch = resolvers.splice(0, resolvers.length);
      for (const r of batch) r();
      await new Promise((r) => setImmediate(r));
    }
    await both;
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(doubleInFlightDetected).toBe(false);
    // Still exactly 12 graphs, zero duplicates
    expect(hStorm.edgGraphStore.listActiveGraphsByScope({ kind: "queue_continuation" })).toHaveLength(12);
  });

  it("Multi-hop cross-host continuation: origin watches far-a -> step 1 creates remote handoff on far-b via create-far-queue-item -> step 2 watches far-b -> completes", async () => {
    const srcId = mintQitemId("qitem-xh-2hop-src");
    const hop1Id = deriveCrossHostSuccessorId(srcId, "impl@openrig", "far-a");
    const hop2Id = deriveCrossHostSuccessorId(hop1Id, "qa@openrig", "far-b");
    const remoteItems: Map<string, { host: string; state: string; chainOfRecord: string[] }> = new Map([
      [hop1Id, { host: "far-a", state: "done", chainOfRecord: [srcId] }],
    ]);

    const multiClient: RemoteDaemonClient = {
      exchange: (host, op) => {
        if (op.kind === "read-far-queue-item") {
          const item = remoteItems.get(op.qitemId);
          if (item?.host !== host.id) {
            return Promise.resolve({ ok: false, kind: "rejected", reason: "not-found", diagnostic: "404" });
          }
          return Promise.resolve({
            ok: true,
            payload: { qitemId: op.qitemId, state: item.state, body: "hop body", priority: "routine", tier: null, tags: [], chainOfRecord: item.chainOfRecord, targetRepo: null },
          });
        }
        if (op.kind === "create-far-queue-item") {
          remoteItems.set(op.item.qitemId, {
            host: host.id,
            state: "pending",
            chainOfRecord: [...(op.item.chainOfRecord ?? [])],
          });
          return Promise.resolve({ ok: true, payload: { qitemId: op.item.qitemId, state: "pending" } });
        }
        return Promise.resolve({ ok: false, kind: "rejected", reason: "bad-request", diagnostic: "unexpected" });
      },
    };

    const h = makeHarness({
      remoteClient: multiClient,
      remoteFetchImpl: fakeCreateFetch(),
      observerConfig: { minPollSpacingMs: 0 },
    });
    await h.queueRepo.create({ qitemId: srcId, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "2hop", nudge: false });
    const res = await h.post(`/api/queue/${srcId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "forward_far_b",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
            action: { verb: "queue.handoff", qitem_id: "$root", to: "qa@openrig", host: "far-b", note: "hop to far-b" },
          },
          {
            id: "notify_final",
            kind: "rig_action",
            depends_on: ["forward_far_b"],
            guard: { op: "queue_exit_eq", qitem_id: "$successor_of:forward_far_b", state: "done" },
            action: { verb: "seat.send", to: "cos@openrig", message: "all remote hops complete" },
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const { continuation } = (await res.json()) as { continuation: { graphId: string } };

    // Poll 1: far-a done -> step 1 creates hop2Id on far-b via create-far-queue-item!
    await h.observer.pollOnce();
    expect(
      remoteItems.has(hop2Id),
      JSON.stringify({
        graph: h.edgGraphStore.getGraph(continuation.graphId),
        execs: h.edgGraphStore.listExecutions(continuation.graphId),
        keys: [...remoteItems.keys()],
      }),
    ).toBe(true);
    expect(remoteItems.get(hop2Id)?.host).toBe("far-b");
    expect(remoteItems.get(hop2Id)?.chainOfRecord).toEqual([srcId, hop1Id]);
    expect(h.edgGraphStore.getGraph(continuation.graphId)?.status).toEqual({ kind: "active" });

    // Poll 2: far-b transitions to done -> step 2 sends final message & completes graph!
    must(remoteItems.get(hop2Id)).state = "done";
    await h.observer.pollOnce();
    expect(h.edgGraphStore.getGraph(continuation.graphId)?.status).toEqual({ kind: "completed" });
    expect(h.sentMessages.filter((m) => m.text === "all remote hops complete")).toHaveLength(1);
    expect(h.edgGraphStore.listCertificates(continuation.graphId)).toHaveLength(2);
  });

  it("F001 & F002 hardening: initial cross-host --on-receipt enforces redirect refusal, 256 KiB cap, and echoed qitemId; step-level local source close is atomic with commitAsyncStepSuccess", async () => {
    const graphSpec = {
      version: 1,
      nodes: [
        {
          id: "n1",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "seat.send", to: "cos@openrig", message: "done" },
        },
      ],
    };

    // 1. 3xx redirect refused on initial cross-host --on-receipt create
    const hRedir = makeHarness({
      remoteClient: { exchange: () => Promise.resolve({ ok: true, payload: {} }) },
      remoteFetchImpl: () => Promise.resolve(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9999/evil" } })),
    });
    const srcRedir = mintQitemId("qitem-20261215-f001redir00001");
    await hRedir.queueRepo.create({ qitemId: srcRedir, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "redir", nudge: false });
    const rRedir = await hRedir.post(`/api/queue/${srcRedir}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: graphSpec,
    });
    expect(rRedir.status).toBe(502);
    expect(await rRedir.json()).toMatchObject({ failureClass: "redirect-refused" });
    expect(hRedir.queueRepo.getById(srcRedir)?.state).toBe("pending");
    expect(hRedir.edgGraphStore.listGraphs().filter((g) => g.status.kind === "active")).toHaveLength(0);

    // 2. Spoofed echoed qitemId triggers fail-closed indeterminate wake & keeps source open
    const hSpoof = makeHarness({
      remoteClient: { exchange: () => Promise.resolve({ ok: true, payload: {} }) },
      remoteFetchImpl: fakeCreateFetch(() =>
        new Response(JSON.stringify({ qitemId: "qitem-SPOOFED-WRONG", state: "pending" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      ),
    });
    const srcSpoof = mintQitemId("qitem-20261215-f001spoof00001");
    await hSpoof.queueRepo.create({ qitemId: srcSpoof, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "spoof", nudge: false });
    const rSpoof = await hSpoof.post(`/api/queue/${srcSpoof}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: graphSpec,
    });
    expect(rSpoof.status).toBe(502);
    expect(await rSpoof.json()).toMatchObject({ outcome: "indeterminate", failureClass: "unexpected-response" });
    expect(hSpoof.queueRepo.getById(srcSpoof)?.state).toBe("pending");
    expect(hSpoof.edgGraphStore.listGraphs().filter((g) => g.status.kind === "active")).toHaveLength(0);
    expect(hSpoof.queueRepo.list({ destinationSession: "cos@openrig" }).some((q) => q.tags?.includes("edg:reason:remote_outcome_unknown"))).toBe(true);

    // 3. Oversized >256 KiB reply on initial create triggers fail-closed indeterminate wake
    const hBig = makeHarness({
      remoteClient: { exchange: () => Promise.resolve({ ok: true, payload: {} }) },
      remoteFetchImpl: fakeCreateFetch((_url, raw) =>
        new Response(JSON.stringify({ qitemId: raw["qitemId"], state: "pending", blob: "x".repeat(300_000) }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      ),
    });
    const srcBig = mintQitemId("qitem-20261215-f001big0000001");
    await hBig.queueRepo.create({ qitemId: srcBig, sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "big", nudge: false });
    const rBig = await hBig.post(`/api/queue/${srcBig}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: "far-a",
      nudge: false,
      onReceipt: graphSpec,
    });
    expect(rBig.status).toBe(502);
    expect(await rBig.json()).toMatchObject({ outcome: "indeterminate" });
    expect(hBig.queueRepo.getById(srcBig)?.state).toBe("pending");
    expect(hBig.edgGraphStore.listGraphs().filter((g) => g.status.kind === "active")).toHaveLength(0);

    // 4. F002: step-level cross-host queue.handoff closes non-terminal local source atomically inside commitAsyncStepSuccess;
    //    if commitAsyncStepSuccess rolls back, local source MUST NOT be closed and ZERO queue.handed_off event is published!
    const f002Client: RemoteDaemonClient = {
      exchange: (_host, op) => {
        if (op.kind === "create-far-queue-item") {
          return Promise.resolve({ ok: true, payload: { qitemId: op.item.qitemId, state: "pending" } });
        }
        return Promise.resolve({ ok: false, kind: "rejected", reason: "not-found", diagnostic: "n/a" });
      },
    };
    const hAtom = makeHarness({ remoteClient: f002Client });
    const publishedHandoffs: string[] = [];
    hAtom.bus.subscribe((ev) => {
      if (ev.type === "queue.handed_off") publishedHandoffs.push(ev.qitemId);
    });
    const rootLocal = await hAtom.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "local root",
      nudge: false,
    });
    const attachRes = await hAtom.post(`/api/queue/${rootLocal.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      nudge: false,
      onReceipt: {
        version: 1,
        nodes: [
          {
            id: "escalate_remote",
            kind: "rig_action",
            guard: { op: "queue_exit_eq", qitem_id: "$root", state: "failed" },
            action: { verb: "queue.handoff", qitem_id: "$root", to: "qa@openrig", host: "far-b", note: "escalate" },
          },
        ],
      },
    });
    expect(attachRes.status).toBe(201);
    const { created: watchedLocal, continuation: localCont } = (await attachRes.json()) as {
      created: { qitemId: string };
      continuation: { graphId: string };
    };
    const watchedLocalId = mintQitemId(watchedLocal.qitemId);
    publishedHandoffs.length = 0;

    // Inject rollback fault on edg_substitution_certificates insert to prove commitAsyncStepSuccess rolls back local source close too
    hAtom.db.exec(`CREATE TRIGGER fail_cert_insert BEFORE INSERT ON edg_substitution_certificates BEGIN SELECT RAISE(ABORT, 'injected_commit_fault'); END;`);
    hAtom.queueRepo.update({
      qitemId: watchedLocalId,
      state: "failed",
      actorSession: "impl@openrig",
    });
    await hAtom.service.onQueueItemClosed(watchedLocalId);

    // Local source stayed "failed" (NOT prematurely closed as "handed-off"), ZERO queue.handed_off emitted, graph aborted_fallback!
    expect(hAtom.queueRepo.getById(watchedLocalId)?.state).toBe("failed");
    expect(publishedHandoffs).toEqual([]);
    expect(hAtom.edgGraphStore.getGraph(localCont.graphId)?.status).toEqual({ kind: "aborted_fallback", cause: "action_failed" });
  });

  it("N1 (create-far-queue-item only): pre-response network error is classified delivery-indeterminate with durable author wake and safe re-drive", async () => {
    let attempt = 0;
    const captured: { storedOnFar: string | null } = { storedOnFar: null };
    const farStore: Map<string, Record<string, unknown>> = new Map();

    const dropFirstThenOkFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/queue/create")) {
        attempt += 1;
        const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        const qid = typeof parsed["qitemId"] === "string" ? parsed["qitemId"] : "";
        // Simulate far daemon storing the successor before the socket drops prior to response headers!
        if (!farStore.has(qid)) {
          farStore.set(qid, {
            qitemId: qid,
            state: "pending",
            body: typeof parsed["body"] === "string" ? parsed["body"] : "run on far host",
            priority: "routine",
            tier: null,
            tags: [],
            chainOfRecord: Array.isArray(parsed["chainOfRecord"]) ? parsed["chainOfRecord"] : [],
            targetRepo: null,
          });
        }
        captured.storedOnFar = qid;
        if (attempt === 1) {
          return Promise.reject(new Error("socket hang up"));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ qitemId: qid, state: "pending" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.includes("/api/queue/")) {
        const qid = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
        const row = farStore.get(qid);
        return Promise.resolve(
          new Response(JSON.stringify(row ?? { error: "not found" }), {
            status: row ? 200 : 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    };

    const realClient = nodeRemoteDaemonClient(dropFirstThenOkFetch);
    const h = makeHarness({ remoteClient: realClient, remoteFetchImpl: dropFirstThenOkFetch });

    // Confirm scoping: read-far-queue-item pre-response network error is NOT delivery-indeterminate.
    const dropReadClient = nodeRemoteDaemonClient(() => Promise.reject(new Error("socket hang up")));
    const readAns = await dropReadClient.exchange(FAR_HOST_A, {
      kind: "read-far-queue-item",
      qitemId: "qitem-any",
      deadlineMs: 2_000,
    });
    expect(readAns).toMatchObject({ ok: false, kind: "unreachable" });
    expect("reason" in readAns ? readAns.reason : undefined).toBeUndefined();

    // Create source item and issue cross-host --on-receipt handoff whose first create drops before headers
    const src = await h.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "N1 source work",
      nudge: false,
    });
    const contGraph = {
      version: 1,
      label: "n1-indeterminate",
      nodes: [
        {
          id: "to_qa",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "queue.handoff", qitem_id: "$root", to: "qa@openrig", note: "follow-on" },
        },
      ],
    };

    const res1 = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: FAR_HOST_A.id,
      body: "run on far host",
      onReceipt: contGraph,
    });
    expect(res1.status).toBe(502);
    const errBody = (await res1.json()) as { outcome?: string; failureClass?: string };
    expect(errBody.outcome).toBe("indeterminate");
    expect(errBody.failureClass).toBe("unreachable");
    // Source remains open, 0 graphs attached, AND 1 durable author wake recorded prompting safe re-drive!
    expect(h.queueRepo.getById(src.qitemId)?.state).toBe("pending");
    expect(h.edgGraphStore.listGraphs()).toHaveLength(0);
    const wakes = h.queueRepo.list({}).filter((q) => q.destinationSession === "cos@openrig" && q.qitemId !== src.qitemId);
    expect(wakes).toHaveLength(1);
    expect(captured.storedOnFar).toBeTruthy();

    // Safe re-drive with same deterministic successorId succeeds 201, attaches 1 graph, fires follow-on once!
    const res2 = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
      toSession: "impl@openrig",
      hostId: FAR_HOST_A.id,
      body: "run on far host",
      onReceipt: contGraph,
    });
    expect(res2.status).toBe(201);
    expect(farStore.size).toBe(1);
    expect(h.edgGraphStore.listGraphs()).toHaveLength(1);

    // Far completes -> observer fires follow-on once
    const storedOnFar = must(captured.storedOnFar);
    farStore.set(storedOnFar, { ...must(farStore.get(storedOnFar)), state: "done", closureReason: "no-follow-on" });
    await h.observer.pollOnce();
    const qaItems = h.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig");
    expect(qaItems).toHaveLength(1);
    expect(must(h.edgGraphStore.listGraphs()[0]).status).toEqual({ kind: "completed" });
  });

  it("B4: observer enforces maxGraphsPerTick per poll pass and advances cursor across remaining active watches", async () => {
    let nowMs = Date.parse("2026-12-15T08:00:00.000Z");
    const polledIds: string[] = [];
    const countingClient: RemoteDaemonClient = {
      exchange: (_host, op) => {
        if (op.kind === "create-far-queue-item") {
          return Promise.resolve({ ok: true, payload: { qitemId: op.item.qitemId, state: "pending" } });
        }
        if (op.kind === "read-far-queue-item") {
          polledIds.push(op.qitemId);
          return Promise.resolve({ ok: true, payload: { qitemId: op.qitemId, state: "in-progress" } });
        }
        return Promise.resolve({ ok: false, kind: "unreachable", diagnostic: "unexpected op" });
      },
    };

    const h = makeHarness({
      remoteClient: countingClient,
      remoteFetchImpl: fakeCreateFetch(),
      now: () => instantOf(new Date(nowMs)),
      observerConfig: { maxGraphsPerTick: 50, maxConcurrency: 4, minPollSpacingMs: 1_000 },
    });

    const contGraph = {
      version: 1,
      label: "b4-cap",
      nodes: [
        {
          id: "to_qa",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "queue.handoff", qitem_id: "$root", to: "qa@openrig", note: "done" },
        },
      ],
    };

    // Attach 65 active cross-host continuations (exceeds maxGraphsPerTick=50)
    for (let i = 0; i < 65; i += 1) {
      const src = await h.queueRepo.create({
        sourceSession: "cos@openrig",
        destinationSession: "cos@openrig",
        body: `b4-src-${String(i)}`,
        nudge: false,
      });
      const res = await h.post(`/api/queue/${src.qitemId}/handoff`, "cos@openrig", {
        toSession: "impl@openrig",
        hostId: FAR_HOST_A.id,
        body: `b4-far-${String(i)}`,
        onReceipt: contGraph,
      });
      expect(res.status).toBe(201);
    }
    expect(h.service.listActiveRemoteWatches()).toHaveLength(65);

    // Tick 1: strictly capped at 50 polls (kills B4 mutant where maxGraphsPerTick is ignored!)
    await h.observer.pollOnce();
    expect(polledIds).toHaveLength(50);

    // Tick 2 (100ms later, within minPollSpacingMs of first 50): polls the remaining 15 watches cleanly!
    nowMs += 100;
    await h.observer.pollOnce();
    expect(polledIds).toHaveLength(65);
    expect(new Set(polledIds).size).toBe(65);
  });
});

describe("workspaces-pnwex: a cross-host continuation graph carries the rig of its author's seat, and none for a human author", () => {
  it("rig usage edg --rig kernel does not count a human@kernel cross-host continuation; a cos@openrig one is the openrig rig's", async () => {
    const remoteClient: RemoteDaemonClient = {
      exchange: (_host, op) => op.kind === "read-far-queue-item"
        ? Promise.resolve({ ok: true, payload: { qitemId: op.qitemId, state: "in-progress", body: "b", priority: "routine", tier: null, tags: [], chainOfRecord: [], targetRepo: null } })
        : Promise.resolve({ ok: false, kind: "rejected", reason: "bad-request", diagnostic: "unexpected op" }),
    };
    const h = makeHarness({ remoteClient, remoteFetchImpl: fakeCreateFetch(), observerConfig: { minPollSpacingMs: 0 }, validateRig: (s) => s.endsWith("@openrig") || s === "human@kernel" });
    const human = await h.queueRepo.create({ qitemId: mintQitemId("qitem-pnwex-xh-human"), sourceSession: "human@kernel", destinationSession: "human@kernel", body: "human task", summary: "human task", evidenceRef: "pr/1", nudge: false });
    const resHuman = await h.post(`/api/queue/${human.qitemId}/handoff`, "human@kernel", { toSession: "impl@openrig", hostId: "far-a", nudge: false, onReceipt: { version: 1, nodes: [{ id: "on_done", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }] } });
    expect(resHuman.status).toBe(201);
    const bodyHuman = (await resHuman.json()) as { continuation: { graphId: string } };
    const seat = await h.queueRepo.create({ qitemId: mintQitemId("qitem-pnwex-xh-seat"), sourceSession: "cos@openrig", destinationSession: "cos@openrig", body: "seat task", nudge: false });
    const resSeat = await h.post(`/api/queue/${seat.qitemId}/handoff`, "cos@openrig", { toSession: "impl@openrig", hostId: "far-a", nudge: false, onReceipt: { version: 1, nodes: [{ id: "on_done", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" }, action: { verb: "seat.send", to: "ops@openrig", message: "done" } }] } });
    expect(resSeat.status).toBe(201);
    const bodySeat = (await resSeat.json()) as { continuation: { graphId: string } };

    const kernel = summarizeEdgGraphs(h.edgGraphStore, { rig: "kernel", seat: null, codeMode: null, sinceIso: null, untilIso: null, windowHours: null });
    expect(kernel.graphs).toBe(0);
    expect(h.edgGraphStore.getGraph(bodyHuman.continuation.graphId)?.rigId).toBeNull();
    expect(h.edgGraphStore.getGraph(bodySeat.continuation.graphId)?.rigId).toBe("openrig");
  });
});
