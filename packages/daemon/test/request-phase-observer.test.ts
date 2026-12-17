import { systemClock } from "../src/adapters/system-clock.js";
import { parseInstant } from "../src/domain/time-values.js";
// workspaces-egy6.2: the recorder's behaviour, driven through its own port (ArrivingRequest, InventoryRequestObservation) with plain fakes.
// No HTTP framework and no HTTP server is imported here; the Hono and Node edges are proved in request-phase-http.test.ts.
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  RequestPhaseObserver, inventoryAttemptId, inventoryDiagnosticRoute,
  type ArrivingRequest, type RequestLifecycle, type ResponseState,
} from "../src/domain/request-phase-observer.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { EventLoopMonitor } from "../src/domain/event-loop-monitor.js";
import { scanImports } from "./helpers/fork-hexagonal-boundary.js";
import { must } from "./helpers/must.js";

const token = "11111111-1111-4111-8111-111111111111";
const header = "X-OpenRig-Diagnostic-Attempt";

function recorder() { const records: Record<string, unknown>[] = []; return { records, sink: { recordDiagnostic: (r: Record<string, unknown>) => { records.push(r); return true; } } }; }
function fixedClock(nowMs = 1_000): MonotonicClock { return { nowMs: () => nowMs }; }

/** A request the fake edge hands the observer, with the callbacks it registered and a switch for each lifecycle event. */
function arrival(id = token, extra: (readonly [string, string])[] = [], url = "/api/rigs") {
  let lifecycle: RequestLifecycle | undefined; let watching = 0;
  const state: ResponseState = { status: 200, headSent: true, fullyWritten: true };
  const request: ArrivingRequest = {
    method: "GET", url, headers: [[header, id], ...extra], handle: {},
    responseState: () => ({ ...state }),
    watch: (callbacks) => { lifecycle = callbacks; watching++; return () => { watching--; lifecycle = undefined; }; },
  };
  return {
    request, state,
    watching: () => watching,
    abandon: () => lifecycle?.abandoned(), complete: () => lifecycle?.responseCompleted(), end: () => lifecycle?.responseEnded(),
  };
}

it("the domain observer names no node:perf_hooks", () => {
  const observerPath = path.resolve(import.meta.dirname, "../src/domain/request-phase-observer.ts");
  const source = fs.readFileSync(observerPath, "utf8");
  const { edges, unresolved } = scanImports("src/domain/request-phase-observer.ts", source);
  expect(unresolved).toEqual([]);
  expect(edges.filter((e) => e.specifier === "node:perf_hooks" || e.specifier === "perf_hooks")).toEqual([]);
  expect(source).not.toMatch(/require\(\s*["'](?:node:)?perf_hooks["']\s*\)/);
});

it("accepts one bounded token only on the inventory routes; malformed diagnostics cannot gate a request", () => {
  expect(inventoryAttemptId([[header, token]])).toBe(token);
  for (const headers of [[[header, token], [header, token]], [[header, token.toUpperCase().replace("1111", "AAAA")]], [[header, "x".repeat(10000)]], [[header, ""]], [[header, token + " "]]] as (readonly [string, string])[][]) expect(inventoryAttemptId(headers)).toBeUndefined();
  expect(inventoryDiagnosticRoute("GET", "/api/rigs?includeArchived=true")).toBe("rigs_list");
  expect(inventoryDiagnosticRoute("GET", "/api/rigs/private-name/nodes")).toBe("rig_nodes");
  for (const [method, url] of [["POST", "/api/rigs"], ["GET", "/healthz"], ["GET", "/api/rigs/a/nodes/b"], ["GET", "/api/ps"]]) expect(inventoryDiagnosticRoute(method, url)).toBeNull();
});

it("bounds concurrent traces, expires observation only, distinguishes duplicate tokens, and omits private fields", () => {
  let mono = 100; let wall = "2026-01-01T00:00:00.000Z";
  const clock: MonotonicClock = { nowMs: () => mono };
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, clock, { now: () => parseInstant(wall) });
  const arrivals = Array.from({ length: 129 }, (_, i) => i === 0
    ? arrival(token, [["Authorization", "private-marker"], ["X-OpenRig-Session", "private-marker"]], "/api/rigs?private=private-marker")
    : arrival());
  for (const a of arrivals) observer.observeArrival(a.request);
  expect(records.filter(r => r["phase"] === "node_arrival")).toHaveLength(128);
  expect(new Set(records.filter(r => r["phase"] === "node_arrival").map(r => r["serverRequestId"])).size).toBe(128);
  mono += 60_001; wall = "2000-01-01T00:00:00.000Z"; observer.tick(mono, 100);
  expect(records.filter(r => r["phase"] === "trace_expired")).toHaveLength(128);
  expect(must(arrivals[0]).watching(), "an expired trace stops watching its request").toBe(0);
  expect(records.at(-1)).toMatchObject({ expired: 128, rejected: 1, elapsedMs: 60_001, requestElapsedMs: 60_001 });
  expect(records.find(r => r["phase"] === "event_loop_gap")).toMatchObject({ gapMs: 60_001, utc: wall });
  expect(records.filter(r => r["requestElapsedMs"] !== undefined).every(r => typeof r["requestElapsedMs"] === "number" && r["requestElapsedMs"] >= 0)).toBe(true);
  mono += 25;
  observer.observeArrival(must(arrivals[128]).request);
  expect(records.filter(r => r["phase"] === "node_arrival")).toHaveLength(129);
  expect(records.at(-1)).toMatchObject({
    phase: "node_arrival",
    elapsedMs: 60_026,
    requestElapsedMs: 0,
    loop: { sampledAtMs: 60_001, lastTickAgeMs: 25, windowStartMs: 0, maxGapMs: 60_001, samples: 1 },
  });
  mono += 15;
  must(arrivals[128]).complete(); must(arrivals[128]).end();
  expect(records.find(r => r["phase"] === "response_finish")).toMatchObject({ requestElapsedMs: 15, elapsedMs: 60_041 });
  expect(JSON.stringify(records)).not.toContain("private-marker");
  observer.close(); expect(records.at(-1)).toMatchObject({ phase: "stopped", incompleteActive: 0 });
});

it("uses the existing event-loop tick without changing health snapshot semantics", () => {
  let mono = 0; let wall = 1000; const tick = vi.fn(() => { throw Error("sink failure"); });
  const monitor = new EventLoopMonitor({
    probe: { start() { return; }, stop() { return; }, readDelay: () => ({ meanMs: 0, p99Ms: 0 }), readUtilization: () => 0 },
    monotonicClock: { nowMs: () => mono },
    autoStart: false,
    clock: { now: () => instantOf(new Date(wall)) },
    onTick: tick,
  });
  mono = 700; wall = 800; monitor.recordTick();
  expect(tick).toHaveBeenCalledWith(700, 0); expect(monitor.snapshot().lastTickAgeMs).toBe(0); monitor.stop();
});

it("begin answers undefined for a request the edge did not admit, and the admitted one records the phases it is driven through", () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, fixedClock(), systemClock);
  const a = arrival();
  expect(observer.begin(a.request.handle)).toBeUndefined();
  observer.observeArrival(a.request);
  const observation = observer.begin(a.request.handle);
  expect(observation).toBeDefined();
  must(observation).enter(); must(observation).handlerEnter(); must(observation).query("begin"); must(observation).query("end", true);
  must(observation).handlerExit({ status: 200, failed: false }); must(observation).exit({ status: 200, failed: false });
  a.complete(); a.end();
  expect(records.filter(r => r["attemptId"] === token).map(r => r["phase"])).toEqual(["node_arrival", "hono_enter", "handler_enter", "sql_begin", "sql_end", "handler_exit", "hono_exit", "response_finish", "response_close"]);
  expect(records.find(r => r["phase"] === "sql_end")).toMatchObject({ failed: true });
  expect(records.find(r => r["phase"] === "response_close")).toMatchObject({ status: 200, headersSent: true, writableFinished: true });
  observer.close();
});

it("an abandoned request and a response that ended before it completed are recorded as such, not as a finished response", () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, fixedClock(), systemClock);
  const a = arrival(); a.state.headSent = false; a.state.fullyWritten = false;
  observer.observeArrival(a.request);
  a.abandon(); a.end();
  expect(records.filter(r => r["attemptId"] === token).map(r => r["phase"])).toEqual(["node_arrival", "request_aborted", "response_close"]);
  expect(records.find(r => r["phase"] === "response_close")).toMatchObject({ writableFinished: false, headersSent: false });
  expect(a.watching(), "a closed response with no framework entry retires and stops watching").toBe(0);
  observer.close();
});

it("a response that ended before the framework exited retires the trace at exit: nothing is recorded after it", () => {
  const { records, sink } = recorder(); const observer = new RequestPhaseObserver(sink, fixedClock(), systemClock);
  const a = arrival();
  observer.observeArrival(a.request);
  const observation = must(observer.begin(a.request.handle));
  observation.enter(); a.end(); observation.exit({ status: 200, failed: false });
  const before = records.length;
  observation.handlerExit({ status: 200, failed: false });
  expect(records.length, "a retired trace records nothing more").toBe(before);
  expect(records.some(r => r["phase"] === "hono_exit")).toBe(true);
  expect(a.watching()).toBe(0);
  observer.close();
});

it("a sink that throws never reaches the caller of the observation", () => {
  const observer = new RequestPhaseObserver({ recordDiagnostic: () => { throw Error("diagnostic unavailable"); } }, fixedClock(), systemClock);
  const a = arrival();
  expect(() => { observer.observeArrival(a.request); }).not.toThrow();
  const observation = observer.begin(a.request.handle);
  expect(() => { observation?.enter(); observation?.exit({ status: 200, failed: false }); a.end(); }).not.toThrow();
});
