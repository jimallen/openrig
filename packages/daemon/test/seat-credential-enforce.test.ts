import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
// workspaces-8en0 §7 (as changed after the design review, 2026-11-28) and §9.2: on an enforcing acting route, a request whose X-OpenRig-Session
// names a seat of this host is refused (403 seat_credential_required) unless its launch credential proves that seat. One red row per acting
// route, plus the controls the CoS asked for: a plain shell (no session header) and a foreign-qualified sender are unchanged, and so is a
// route the setting does not name. Driven through the full app, so the server middleware and each route's own call are what is tested.
import { afterEach, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import type Database from "better-sqlite3";
import { createTestApp } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { SEAT_ACTING_ROUTES, type SeatActingRoute } from "../src/domain/seat-identity/seat-acting-routes.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { FileWriteService } from "../src/domain/files/file-write-service.js";
import { PathSafety, NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";


const open: Database.Database[] = [];
const scratch: string[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** One request per acting route: method, path, body. The ids name nothing; the refusal comes before any read. */
const REQUESTS: Record<SeatActingRoute, { method: "GET" | "POST"; path: string; body?: Record<string, unknown> }> = {
  "queue.claim": { method: "POST", path: "/api/queue/q-none/claim", body: { destinationSession: "me@rig" } },
  "queue.unclaim": { method: "POST", path: "/api/queue/q-none/unclaim", body: { destinationSession: "me@rig" } },
  "queue.update": { method: "POST", path: "/api/queue/q-none/update", body: { actorSession: "me@rig", note: "n" } },
  "queue.handoff": { method: "POST", path: "/api/queue/q-none/handoff", body: { fromSession: "me@rig", toSession: "dest@rig" } },
  "queue.handoff-and-complete": { method: "POST", path: "/api/queue/q-none/handoff-and-complete", body: { fromSession: "me@rig", toSession: "dest@rig" } },
  "queue.fallback": { method: "POST", path: "/api/queue/q-none/fallback", body: { actorSession: "me@rig", fallbackDestination: "dest@rig" } },
  "inbox.absorb": { method: "POST", path: "/api/queue/inbox/i-none/absorb", body: { receiverSession: "me@rig" } },
  "inbox.deny": { method: "POST", path: "/api/queue/inbox/i-none/deny", body: { receiverSession: "me@rig", reason: "r" } },
  "scope.approve": { method: "POST", path: "/api/scope/approve", body: { actorSession: "me@rig", scopeTier: "slice", scopePath: "fixture" } },
  "proof.judge": { method: "POST", path: "/api/proof/judge", body: { actorSession: "me@rig", scope: "fixture", item: "i", expectedRevision: "r", expectedPrevious: null, reason: "reason" } },
  "projects.classify": { method: "POST", path: "/api/projects/lease/acquire", body: { classifierSession: "me@rig" } },
  "transport.cancel-message": { method: "POST", path: "/api/transport/cancel-message/dest@rig/m-none", body: { reason: "r" } },
  "transport.cancel-redeliveries": { method: "POST", path: "/api/transport/cancel-redeliveries/dest@rig", body: { reason: "r" } },
  "seat.queued-body": { method: "GET", path: "/api/seat/queued/dest@rig?id=m-none" },
  "workflow.project": { method: "POST", path: "/api/workflow/project", body: { instanceId: "i", currentPacketId: "q", exit: "done", actorSession: "me@rig" } },
  "workflow.route": { method: "POST", path: "/api/workflow/i/route", body: { toSession: "other@rig", actorSession: "me@rig" } },
  "workflow.resume": { method: "POST", path: "/api/workflow/i/resume", body: { actorSession: "me@rig" } },
  "workflow.abort": { method: "POST", path: "/api/workflow/i/abort", body: { reason: "r", actorSession: "me@rig" } },
  "workflow.instantiate": { method: "POST", path: "/api/workflow/instantiate", body: { specPath: "p", rootObjective: "goal", createdBySession: "me@rig" } },
  "workflow.instantiate-lifecycle": { method: "POST", path: "/api/workflow/instantiate-lifecycle", body: { missionPath: "p", operationKey: "key", rootObjective: "goal", createdBySession: "me@rig" } },
  "workflow.revision": { method: "POST", path: "/api/workflow/i/revision", body: { actorSession: "me@rig", operationKey: "key", expectedVersion: 1, expectedDigest: "d", reason: "r" } },
  "files.write": { method: "POST", path: "/api/files/write", body: { root: "none", path: "none", content: "x", expectedMtime: "x", expectedContentHash: "x", actor: "me@rig" } },
  "review.freeze": { method: "POST", path: "/api/review/freeze", body: { scope: "slice", name: "none", actor: "me@rig" } },
  "mission-control.action": { method: "POST", path: "/api/mission-control/action", body: { verb: "resolve", qitemId: "q", actorSession: "me@rig", decision: "yes" } },
};

function world(enforce: ReadonlySet<SeatActingRoute>) {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("rig").id;
  const me = rigRepo.addNode(rig, mintLogicalId("me")).id;
  const other = rigRepo.addNode(rig, mintLogicalId("other")).id;
  const foreignRig = rigRepo.createRig("foreign").id;
  const outsider = rigRepo.addNode(foreignRig, mintLogicalId("outsider")).id;
  const staleSeat = rigRepo.addNode(rig, mintLogicalId("stale")).id;
  const revokedSeat = rigRepo.addNode(rig, mintLogicalId("revoked")).id;
  const records = new SqliteSessionRecords(db);
  const creds = new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records });
  const launch = (seat: typeof me, name: string, generation: string) => {
    const minted = must(creds.mint(seat, generation, "launch"));
    records.registerSession(seat, mintSessionName(name), { reservedGeneration: generation });
    return minted.credential.reveal();
  };
  const mine = launch(me, "me@rig", "g-me");
  const theirs = launch(other, "other@rig", "g-other");
  const foreign = launch(outsider, "outsider@foreign", "g-foreign");
  const stale = launch(staleSeat, "stale@rig", "g-stale-1");
  launch(staleSeat, "stale@rig", "g-stale-2");
  const revoked = launch(revokedSeat, "revoked@rig", "g-revoked");
  creds.revoke(revokedSeat, "operator");
  const messages = new MessageStore(db);
  const queuedMessages = new SqliteQueuedMessages(db);
  const outboxHandler = new OutboxHandler(db);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const inboxHandler = new InboxHandler(new SqliteInboxEntries(db, bus, composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock })), systemClock);
  const directory = new DbSeatDirectory(db, records);
  const dir = mkdtempSync(join(tmpdir(), "5oqa-credentials-"));
  scratch.push(dir);
  const fileIo = createNodeFileIo();
  const fileWriteService = new FileWriteService({ pathSafety: new PathSafety([], fileIo.reader, NO_PROTECTED_PATHS), io: fileIo, auditFilePath: join(dir, "audit.jsonl"), clock: systemClock });
  const indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: dir, additionalSliceRoots: [], dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });
  const reviewGatherer = new ReviewGatherer({ files: nodeReviewFiles, queueTransitions: new SqliteQueueTransitions(db), queueItems: new SqliteQueueItems(db), repository: createNodeWorkspaceRepository(), records: new SqliteReviewRecords(db), indexer, actionQuestions: new SqliteMissionControlAuditSearch(db), clock: systemClock });
  const { app } = createTestApp(db, { seatCredentials: creds, seatCredentialEnforce: enforce, appDeps: { seatMessages: messages, queuedMessages, outboxHandler, inboxHandler, fileWriteService, filesAllowlist: [], reviewGatherer } });
  const call = async (route: SeatActingRoute, headers: Record<string, string>) => {
    const r = REQUESTS[route];
    const res = await app.request(r.path, { method: r.method, headers: { "Content-Type": "application/json", ...headers }, ...(r.body ? { body: JSON.stringify(r.body) } : {}) });
    const text = await res.text();
    let error: unknown = null;
    try { error = (JSON.parse(text) as { error?: unknown }).error ?? null; } catch { /* not JSON */ }
    return { status: res.status, error, text };
  };
  return { call, mine, theirs, foreign, stale, revoked, app, db, messages, directory };
}

const REFUSED = { status: 403, error: "seat_credential_required" };

it("an enforcing app without a resolver refuses a presented credential rather than treating it as absent", async () => {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db);
  const { app } = createTestApp(db, { seatCredentialEnforce: new Set(["queue.claim"]) });
  const response = await app.request("/api/queue/q-none/claim", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Seat-Credential": "invalid" }, body: JSON.stringify({ destinationSession: "me@rig" }) });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: "seat_credential_required" });
});

it("a tailnet peer cannot claim a local seat's work by naming that seat", async () => {
  const w = world(new Set());
  const created = await w.app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "other@rig" }, body: JSON.stringify({ destinationSession: "me@rig", body: "work", nudge: false }) });
  expect(created.status).toBe(201);
  const item = await created.json() as { qitemId: string };
  const headers = { "Content-Type": "application/json", "X-OpenRig-Session": "me@rig" };
  const remote = { incoming: { socket: { remoteAddress: "100.64.0.9", localAddress: "100.64.7.8" } }, outgoing: {} };
  const denied = await w.app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers, body: "{}" }, remote);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "seat_credential_required" });
  const wrong = await w.app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers: { ...headers, "X-OpenRig-Seat-Credential": w.theirs }, body: "{}" }, remote);
  expect(wrong.status).toBe(403);
  const proven = await w.app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers: { ...headers, "X-OpenRig-Seat-Credential": w.mine }, body: "{}" }, remote);
  expect(proven.status).toBe(200);
});

it("a tailnet peer's unproved local header does not become the transport sender on an attribution route", async () => {
  const w = world(new Set());
  const response = await w.app.request("/api/queue/create", {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "me@rig" },
    body: JSON.stringify({ sourceSession: "sender@other@far", destinationSession: "other@rig", body: "work", nudge: false }),
  }, { incoming: { socket: { remoteAddress: "100.64.0.9", localAddress: "100.64.7.8" } }, outgoing: {} });
  expect(response.status).toBe(201);
  const item = await response.json() as { qitemId: string; sourceSession: string };
  expect(item.sourceSession).toBe("sender@other@far");
  expect(w.db.prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1").get(item.qitemId)).toEqual({ identity_provenance: "claimed:v1" });
});

const BODY_ACTOR_ROUTES: SeatActingRoute[] = ["queue.claim", "queue.unclaim", "queue.update", "queue.handoff", "queue.handoff-and-complete", "queue.fallback", "inbox.absorb", "inbox.deny", "scope.approve", "proof.judge", "projects.classify", "workflow.project", "workflow.route", "workflow.resume", "workflow.abort", "workflow.instantiate", "workflow.instantiate-lifecycle", "workflow.revision", "mission-control.action", "files.write", "review.freeze"];

it("label mode keeps the headerless body actor with bad and live credentials", async () => {
  const w = world(new Set());
  for (const credential of ["invalid", w.theirs]) {
    const created = await w.app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Session": "other@rig" }, body: JSON.stringify({ destinationSession: "me@rig", body: "work", nudge: false }) });
    const item = await created.json() as { qitemId: string };
    const claimed = await w.app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Seat-Credential": credential }, body: JSON.stringify({ destinationSession: "me@rig" }) });
    expect(claimed.status).toBe(200);
    expect(w.db.prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1").get(item.qitemId)).toEqual({ identity_provenance: "claimed:v1" });
  }
});

it("accepts a host-qualified body actor naming the credential's own seat", async () => {
  const prior = getSelfHostId();
  setSelfHostId("local-host");
  try {
    const w = world(new Set(["queue.claim"]));
    const created = await w.app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Session": "other@rig" }, body: JSON.stringify({ destinationSession: "me@rig", body: "work", nudge: false }) });
    const item = await created.json() as { qitemId: string };
    const claimed = await w.app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Seat-Credential": w.mine }, body: JSON.stringify({ destinationSession: "me@rig@local-host" }) });
    expect(claimed.status).toBe(200);
    expect(w.db.prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1").get(item.qitemId)).toEqual({ identity_provenance: "seat-credential:v1" });
  } finally { setSelfHostId(prior); }
});

describe.each(BODY_ACTOR_ROUTES)("headerless credential on %s", (route) => {
  it("refuses a body actor different from the credential's seat", async () => {
    const w = world(new Set([route]));
    const response = await w.call(route, { "X-OpenRig-Seat-Credential": w.theirs });
    expect(response.status).toBe(403);
  });
});

it("the real CLI cannot absorb or deny another seat's inbox when only its credential remains", async () => {
  const w = world(new Set(["inbox.absorb", "inbox.deny"]));
  const root = mkdtempSync(join(tmpdir(), "8en0-cli-f1-"));
  const server = serve({ fetch: w.app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolveListen) => server.once("listening", resolveListen));
  try {
    const port = (server.address() as { port: number }).port;
    for (const verb of ["inbox-absorb", "inbox-deny"]) {
      const id = `f1-${verb}`;
      const dropped = await w.app.request("/api/queue/inbox/drop", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Session": "me@rig" }, body: JSON.stringify({ inboxId: id, destinationSession: "me@rig", body: "work" }) });
      expect(dropped.status, await dropped.text()).toBe(201);
      const args = [resolve("../cli/dist/index.js"), "queue", verb, id, "--receiver", "me@rig", "--json", ...(verb === "inbox-deny" ? ["--reason", "test"] : [])];
      const result = await new Promise<{ code: number | null; output: string }>((done) => execFile(process.execPath, args, { timeout: 15000, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, OPENRIG_HOME: join(root, ".openrig"), OPENRIG_URL: `http://127.0.0.1:${String(port)}`, OPENRIG_TEST_LISTENER: "loopback", OPENRIG_SEAT_CREDENTIAL: w.theirs } }, (error, stdout, stderr) => { done({ code: error && "code" in error && typeof error.code === "number" ? error.code : error ? null : 0, output: stdout + stderr }); }));
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("seat_credential_mismatch");
      expect(w.db.prepare("SELECT state FROM inbox_entries WHERE inbox_id = ?").get(id)).toEqual({ state: "pending" });
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => { resolveClose(); }));
    rmSync(root, { recursive: true, force: true });
  }
}, 40000);

it("a headerless credential claims its own work and records credential provenance", async () => {
  const w = world(new Set(["queue.claim"]));
  const created = await w.app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Session": "other@rig" }, body: JSON.stringify({ destinationSession: "me@rig", body: "work", nudge: false }) });
  const item = await created.json() as { qitemId: string };
  const claimed = await w.app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Seat-Credential": w.mine }, body: JSON.stringify({ destinationSession: "me@rig" }) });
  expect(claimed.status).toBe(200);
  expect(w.db.prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1").get(item.qitemId)).toEqual({ identity_provenance: "seat-credential:v1" });
});

it.each(["/api/projects/lease/acquire", "/api/projects/lease/heartbeat", "/api/projects/reclaim-classifier", "/api/projects/project", "/api/projects/attempts/begin"])("headerless credentials cannot impersonate a classifier at %s", async (path) => {
  const w = world(new Set(["projects.classify"]));
  const response = await w.app.request(path, { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Seat-Credential": w.theirs }, body: JSON.stringify({ classifierSession: "me@rig", byClassifierSession: "me@rig", leaseId: "lease", streamItemId: "item" }) });
  expect(response.status).toBe(403);
});

it.each(["transport.cancel-message", "transport.cancel-redeliveries", "seat.queued-body"] as const)("headerless outsider cannot use the plain-shell privilege on %s", async (route) => {
  const w = world(new Set([route]));
  w.messages.accept({ messageClass: "content", id: messageId("held-f1"), seat: "me@rig", sender: "other@rig", body: "private body" }, targetNodeAtAdmission(w.directory, "me@rig"));
  const headers = { "content-type": "application/json", "X-OpenRig-Seat-Credential": w.foreign };
  const path = route === "transport.cancel-message" ? "/api/transport/cancel-message/me@rig/held-f1" : route === "transport.cancel-redeliveries" ? "/api/transport/cancel-redeliveries/me@rig" : "/api/seat/queued/me@rig?id=held-f1";
  const response = await w.app.request(path, { method: route === "seat.queued-body" ? "GET" : "POST", headers, ...(route === "seat.queued-body" ? {} : { body: JSON.stringify({ reason: "r" }) }) });
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("private body");
});

describe.each([...SEAT_ACTING_ROUTES])("workspaces-8en0 enforcement on %s", (route) => {
  it("refuses a local seat name with no credential, or with another seat's credential, and names the seat and the route", async () => {
    const w = world(new Set([route]));
    const bare = await w.call(route, { "X-OpenRig-Session": "me@rig" });
    expect(bare).toMatchObject(REFUSED);
    expect(bare.text).toContain("me@rig cannot act here");
    expect(bare.text).toContain(route);
    expect(await w.call(route, { "X-OpenRig-Session": "me@rig", "X-OpenRig-Seat-Credential": w.theirs })).toMatchObject(REFUSED);
  });

  it("refuses stale, revoked or unknown credentials even without a session header", async () => {
    const w = world(new Set([route]));
    for (const value of [w.stale, w.revoked, `orseat1_${"z".repeat(43)}`]) {
      expect(await w.call(route, { "X-OpenRig-Seat-Credential": value })).toMatchObject(REFUSED);
    }
  });

  it("refuses a stale, revoked, or unknown credential", async () => {
    const w = world(new Set([route]));
    for (const [session, value] of [["stale@rig", w.stale], ["revoked@rig", w.revoked], ["me@rig", `orseat1_${"z".repeat(43)}`]] as const) {
      expect(await w.call(route, { "X-OpenRig-Session": session, "X-OpenRig-Seat-Credential": value })).toMatchObject(REFUSED);
    }
  });

  it("the seat's own credential is not refused for it", async () => {
    const w = world(new Set([route]));
    expect((await w.call(route, { "X-OpenRig-Session": "me@rig", "X-OpenRig-Seat-Credential": w.mine })).error).not.toBe("seat_credential_required");
  });

  it("controls: a plain shell (no session header), a foreign-qualified sender, and the same route not enforced are unchanged", async () => {
    const enforced = world(new Set([route]));
    expect((await enforced.call(route, {})).error).not.toBe("seat_credential_required");
    expect((await enforced.call(route, { "X-OpenRig-Session": "me@rig@far-host" })).error).not.toBe("seat_credential_required");
    const off = world(new Set());
    expect((await off.call(route, { "X-OpenRig-Session": "me@rig" })).error).not.toBe("seat_credential_required");
  });
});
