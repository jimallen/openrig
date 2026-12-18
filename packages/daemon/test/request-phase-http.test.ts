import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, expect, it, vi } from "vitest";
import { createServer, get } from "node:http";
import { EventEmitter, once } from "node:events";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { getRequestListener } from "@hono/node-server";
import Database from "better-sqlite3";
import { RequestPhaseObserver } from "../src/domain/request-phase-observer.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { arrivalOfNodeRequest, nodeRequestListener, requestPhaseHandleFor } from "../src/adapters/node-request-arrival.js";
import { observeInventoryHandler, requestPhaseMiddleware } from "../src/middleware/request-phase.js";
import { trackHttpServerResponses } from "../src/daemon-shutdown.js";
import { rigsRoutes } from "../src/routes/rigs.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

function setContextValue(c: { set(key: string, value: unknown): void }, key: string, value: unknown) { c.set(key, value); }

const token = "11111111-1111-4111-8111-111111111111";
const header = "X-OpenRig-Diagnostic-Attempt";
const dirs: string[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); vi.restoreAllMocks(); for (const p of dirs.splice(0)) fs.rmSync(p, { recursive: true, force: true }); });
const deferred = () => { let resolve!: () => void; const promise: Promise<void> = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function scratch() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-observer-")); dirs.push(dir); return dir; }
function recorder() { const records: Record<string, unknown>[] = []; return { records, sink: { recordDiagnostic: (r: Record<string, unknown>) => { records.push(r); return true; } } }; }
async function listen(app: Pick<Hono, "fetch">, observer: RequestPhaseObserver) {
  const listener = getRequestListener(app.fetch, { overrideGlobalObjects: false });
  const server = createServer((req, res) => { void listener(req, res); });
  trackHttpServerResponses(server, nodeRequestListener(observer));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanups.push(async () => { observer.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => { r(); })); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP listener");
  return `http://127.0.0.1:${String(address.port)}`;
}
function database(file = ":memory:") {
  const db = new Database(file, { timeout: 2000 });
  db.exec("CREATE TABLE rigs(id TEXT PRIMARY KEY,name TEXT,created_at TEXT,updated_at TEXT,archived_at TEXT); INSERT INTO rigs VALUES('r','fixture','2026-01-01','2026-01-01',NULL)");
  cleanups.push(() => { if (db.open) db.close(); }); return db;
}
it("observes actual root handler and SQLite boundaries, response finish, and normal close separately", async () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, nodeMonotonicClock, systemClock);
  const app: Hono<{ Variables: { rigRepo: RigRepository } }> = new Hono(); app.use("*", requestPhaseMiddleware(observer));
  const db = createFullTestDb();
  cleanups.push(() => { if (db.open) db.close(); });
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  repo.createRig("fixture");
  const { rigEdges } = createTestApp(db);
  app.use("*", async (c, next) => { c.set("rigRepo", repo); setContextValue(c, "rigEdges", rigEdges); await next(); }); app.route("/api/rigs", rigsRoutes);
  const url = await listen(app, observer);
  const edge = await fetch(url + "/api/rigs/r/edges", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
  expect(edge.status).toBe(400);
  expect(await edge.json()).toMatchObject({ code: "validation_failed" });
  const response = await fetch(url + "/api/rigs", { headers: { [header]: token } });
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject([{ name: "fixture" }]);
  await vi.waitFor(() => { expect(records.some(r => r["phase"] === "response_close")).toBe(true); });
  const joined = records.filter(r => r["attemptId"] === token);
  expect(joined.map(r => r["phase"])).toEqual(["node_arrival", "hono_enter", "handler_enter", "sql_begin", "sql_end", "handler_exit", "hono_exit", "response_finish", "response_close"]);
  expect(new Set(joined.map(r => r["serverRequestId"])).size).toBe(1);
  expect(joined.at(-1)).toMatchObject({ status: 200, headersSent: true, writableFinished: true });
  expect(joined.every(r => Number(r["requestElapsedMs"]) >= 0)).toBe(true);
  const count = records.length;
  expect((await fetch(url + "/api/rigs")).status).toBe(200);
  expect(records.length).toBe(count); // Untokened traffic produces no detailed records.
});

it("distinguishes a pre-handler barrier from a handler barrier without changing the returned body", async () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, nodeMonotonicClock, systemClock);
  const pre = deferred(), entered = deferred(), handler = deferred(), inHandler = deferred();
  cleanups.push(() => { pre.resolve(); handler.resolve(); });
  const app = new Hono(); app.use("*", requestPhaseMiddleware(observer));
  app.use("*", async (_c, next) => { entered.resolve(); await pre.promise; await next(); });
  app.get("/api/rigs", observeInventoryHandler, async c => { inHandler.resolve(); await handler.promise; return c.json(["unchanged"]); });
  const url = await listen(app, observer);
  const response = fetch(url + "/api/rigs", { headers: { [header]: token } });
  await entered.promise;
  expect(records.filter(r => r["attemptId"]).map(r => r["phase"])).toEqual(["node_arrival", "hono_enter"]);
  pre.resolve(); await inHandler.promise;
  expect(records.at(-1)?.["phase"]).toBe("handler_enter");
  handler.resolve(); expect(await (await response).json()).toEqual(["unchanged"]);
});

it("places a real private SQLite lock wait inside the root query span", async () => {
  const file = path.join(scratch(), "locked.sqlite"); const handle = database(file); const repo = new RigRepository(new SqliteRigRepositoryRecords(handle));
  const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads'); const DB=require(workerData.module); const db=new DB(workerData.file); db.exec('BEGIN EXCLUSIVE'); parentPort.postMessage('locked'); setTimeout(()=>{db.exec('COMMIT');db.close();},200);`, { eval: true, workerData: { file, module: createRequire(import.meta.url).resolve("better-sqlite3") } });
  cleanups.push(() => worker.terminate()); await once(worker, "message");
  const phases: { phase: string; at: number }[] = [];
  expect(repo.listRigs(undefined, phase => phases.push({ phase, at: performance.now() }))[0]?.name).toBe("fixture");
  expect(phases.map(p => p.phase)).toEqual(["begin", "end"]);
  expect(must(phases[1]).at - must(phases[0]).at).toBeGreaterThan(75);
  expect(repo.listRigs(undefined, () => { throw Error("observer"); })[0]?.name).toBe("fixture");
  handle.close(); // The original query error survives a throwing diagnostic callback.
  expect(() => repo.listRigs(undefined, () => { throw Error("observer"); })).toThrow();
});

it("records premature response close then late handler completion without calling it a finished response", async () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, nodeMonotonicClock, systemClock);
  const entered = deferred(), release = deferred(); cleanups.push(() => { release.resolve(); });
  const app = new Hono(); app.use("*", requestPhaseMiddleware(observer));
  app.get("/api/rigs", observeInventoryHandler, async c => { entered.resolve(); await release.promise; return c.json([]); });
  const url = await listen(app, observer);
  const request = get(url + "/api/rigs", { headers: { [header]: token } }); request.on("error", () => { return; });
  await entered.promise; request.destroy();
  await vi.waitFor(() => { expect(records.find(r => r["phase"] === "response_close")).toMatchObject({ writableFinished: false, headersSent: false }); });
  expect(records.some(r => r["phase"] === "response_finish")).toBe(false);
  release.resolve(); await vi.waitFor(() => { expect(records.some(r => r["phase"] === "handler_exit")).toBe(true); });
});

it("observes an abort during the body separately from headers and keeps the original status", async () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, nodeMonotonicClock, systemClock);
  const app = new Hono(); app.use("*", requestPhaseMiddleware(observer));
  app.get("/api/rigs", observeInventoryHandler, () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("[")); } }), { status: 202 }));
  const url = await listen(app, observer); const abort = new AbortController();
  const response = await fetch(url + "/api/rigs", { signal: abort.signal, headers: { [header]: token } });
  expect(response.status).toBe(202); const reader = must(response.body).getReader(); await reader.read(); abort.abort();
  await expect(reader.read()).rejects.toThrow();
  await vi.waitFor(() => { expect(records.find(r => r["phase"] === "response_close")).toMatchObject({ status: 202, headersSent: true, writableFinished: false }); });
});

it("isolates observer exceptions from gate, handler and query outcomes", async () => {
  const observer = new RequestPhaseObserver({ recordDiagnostic: () => { throw Error("diagnostic unavailable"); } }, nodeMonotonicClock, systemClock);
  const app = new Hono(); app.use("*", requestPhaseMiddleware(observer));
  app.use("*", async (c, next) => { if (c.req.query("deny")) return c.json({ denied: true }, 403); await next(); return undefined; });
  app.get("/api/rigs", observeInventoryHandler, () => { throw Error("handler failure"); });
  app.onError((_e, c) => c.json({ failed: true }, 503));
  const url = await listen(app, observer);
  expect((await fetch(url + "/api/rigs?deny=1", { headers: { [header]: token } })).status).toBe(403);
  const response = await fetch(url + "/api/rigs", { headers: { [header]: token } });
  expect(response.status).toBe(503); expect(await response.json()).toEqual({ failed: true });
});

// The Node edge's translation: Node's request and response become the observer's ArrivingRequest.
it("the Node edge reads Node's request and response into the observer's own words, and reports their events as lifecycle callbacks", () => {
  const req = Object.assign(new EventEmitter(), { method: "GET", url: "/api/rigs", rawHeaders: [header, token, "Host", "x"] });
  const res = Object.assign(new EventEmitter(), { statusCode: 202, headersSent: false, writableFinished: true });
  const arrival = must(arrivalOfNodeRequest(req, res));
  expect(arrival.method).toBe("GET"); expect(arrival.url).toBe("/api/rigs"); expect(arrival.handle).not.toBe(req);
  expect(requestPhaseHandleFor(req)).toBe(arrival.handle);
  expect(arrival.headers).toEqual([[header, token]]);
  expect(arrival.responseState()).toEqual({ status: 202, headSent: false, fullyWritten: true });
  const seen: string[] = [];
  const stop = arrival.watch({ abandoned: () => seen.push("abandoned"), responseCompleted: () => seen.push("completed"), responseEnded: () => seen.push("ended") });
  req.emit("aborted"); res.emit("finish"); res.emit("close");
  expect(seen).toEqual(["abandoned", "completed", "ended"]);
  stop(); expect(res.listenerCount("close") + res.listenerCount("finish") + req.listenerCount("aborted")).toBe(0);
  expect(arrivalOfNodeRequest({ method: "GET" }, res)).toBeUndefined();
});

it("the Node edge's unsubscribe removes every listener it added, before any event has consumed them", () => {
  const req = Object.assign(new EventEmitter(), { method: "GET", url: "/api/rigs", rawHeaders: [header, token] });
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: false, writableFinished: false });
  const seen: string[] = [];
  const stop = must(arrivalOfNodeRequest(req, res)).watch({ abandoned: () => seen.push("a"), responseCompleted: () => seen.push("c"), responseEnded: () => seen.push("e") });
  expect([res.listenerCount("finish"), res.listenerCount("close"), req.listenerCount("aborted")]).toEqual([1, 1, 1]);
  stop();
  expect([res.listenerCount("finish"), res.listenerCount("close"), req.listenerCount("aborted")]).toEqual([0, 0, 0]);
  req.emit("aborted"); res.emit("finish"); res.emit("close");
  expect(seen).toEqual([]);
});

it("keeps duplicate diagnostic headers, filters other headers, and gives each request its own opaque identity", () => {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: false, writableFinished: false });
  const request = () => Object.assign(new EventEmitter(), { method: "GET", url: "/api/rigs", rawHeaders: [
    "Authorization", "Bearer private", header, token, "Cookie", "private", header.toLowerCase(), token,
  ] });
  const first = request(), second = request();
  const a = must(arrivalOfNodeRequest(first, res)), b = must(arrivalOfNodeRequest(second, res));
  expect(a.headers).toEqual([[header, token], [header.toLowerCase(), token]]);
  expect(a.handle).not.toBe(first);
  expect(a.handle).not.toBe(b.handle);
  expect(requestPhaseHandleFor(first)).toBe(a.handle);
  expect(requestPhaseHandleFor(second)).toBe(b.handle);
  expect(requestPhaseHandleFor({})).toBeUndefined();
});
