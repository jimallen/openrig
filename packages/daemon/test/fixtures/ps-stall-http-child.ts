import { systemClock } from "../../src/adapters/system-clock.js";
import { c5ClockFromDate } from "../helpers/c5-real-clocks.js";
import { SqlitePsProjectionFacts } from "../../src/adapters/sqlite-ps-projection-facts.js";
import { SqliteAgentActivitySessions } from "../../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../../src/adapters/sqlite-session-name-lookup.js";
// Real-HTTP child fixture for the D2 event-loop regression (slice-04,
// qitem-20260721000001-ps-stall-driver).
//
// buildStallApp(db) is the SHARED wiring used both in-process (D1/D3 via
// app.request) and by the child `main()` (D2 via a real localhost listener).
// PsProjectionService is wired WITH AgentActivityStore (createTestApp omits it),
// so the attention fold is exercised. SeatActivityService is intentionally ABSENT
// (copied-state environmental caveat) — never synthesized.
//
// Run as a child: `node --import tsx ps-stall-http-child.ts` — it seeds a
// host-shaped synthetic DB (27/198, exactly 219,541 events), serves on an
// ephemeral loopback port, and prints EXACTLY one readiness line `READY <port>`.
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type Database from "better-sqlite3";
import { RigRepository } from "../../src/domain/rig-repository.js";
import { EventBus } from "../../src/domain/event-bus.js";
import { AgentActivityStore } from "../../src/domain/agent-activity-store.js";
import { PsProjectionService } from "../../src/domain/ps-projection.js";
import { psRoutes } from "../../src/routes/ps.js";
import { rigsRoutes } from "../../src/routes/rigs.js";
import { createMigratedDb, seedHostShaped } from "../helpers/seed-host-shaped.js";
import { SqliteRigEventLog } from "../../src/adapters/sqlite-rig-event-log.js";
import { createTestApp } from "../helpers/test-app.js";
import { inventoryOver, seatInventoryMiddleware } from "../helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../../src/adapters/sqlite-rig-repository-records.js";

function setContextValue(c: { set(key: string, value: unknown): void }, key: string, value: unknown) { c.set(key, value); }

export function buildStallApp(db: Database.Database): Hono<{ Variables: Record<string, unknown> }> {
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const agentActivity = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
  const inventory = inventoryOver(db);
  const psService = new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory, agentActivity }); // agentActivity REQUIRED; seatActivity ABSENT

  const { rigEdges } = createTestApp(db);
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", seatInventoryMiddleware(inventory));
  app.use("*", async (c, next) => {
    setContextValue(c, "rigEdges", rigEdges);
    c.set("psProjectionService", psService);
    c.set("rigRepo", repo);
    c.set("eventBus", eventBus);
    c.set("agentActivityStore", agentActivity);
    await next();
  });
  app.route("/api/ps", psRoutes);
  app.route("/api/rigs", rigsRoutes);
  // Trivial diagnostic /healthz — NOT daemon health semantics; it measures pure
  // event-loop availability (a synchronous ps/summary handler blocks even this).
  app.get("/healthz", (c) => c.json({ ok: true, diagnostic_stub: true }));
  return app;
}

// ---- child entrypoint ----
const runAsChild = Boolean(process.argv[1]?.includes("ps-stall-http-child"));
if (runAsChild) {
  // The child OWNS both the server and the db: every exit path — setup throw,
  // signal, or uncaught error — closes both before exiting, so no listener or
  // sqlite handle is ever leaked.
  let db: Database.Database | null = null;
  let server: { close: (cb?: () => void) => void } | null = null;
  let closing = false;
  const closeAll = (code: number) => {
    if (closing) return; // idempotent: duplicate signal/error paths cannot close/exit twice
    closing = true;
    const done = () => { try { db?.close(); } catch { /* noop */ } process.exit(code); };
    try { if (server) server.close(done); else done(); } catch { done(); }
  };
  process.on("SIGTERM", () => { closeAll(0); });
  process.on("SIGINT", () => { closeAll(0); });
  process.on("uncaughtException", (e) => { process.stderr.write(`child uncaught: ${(e).message}\n`); closeAll(1); });
  try {
    db = createMigratedDb();
    seedHostShaped(db);
    const app = buildStallApp(db);
    // Longest synchronous stall of this process's event loop, in CPU milliseconds. A handler that blocks the loop for S
    // ms of work shows up as ~S ms of CPU consumed between two consecutive ticks of this timer; a host that merely
    // deschedules the process (heavy load) stretches the wall-clock gap but consumes almost no CPU in it. The wall-clock
    // /healthz round trip cannot tell those apart: it read 375-1011 ms under host load against a 250 ms budget that
    // the same code meets with 25-40 ms on a quiet host.
    // The event loop's own thread (GC and pool threads would otherwise count against it).
    const cpuNow = (previous?: NodeJS.CpuUsage) => process.threadCpuUsage(previous);
    let lastTick = cpuNow();
    let worstCpuStallMs = 0;
    setInterval(() => {
      const delta = cpuNow(lastTick);
      lastTick = cpuNow();
      worstCpuStallMs = Math.max(worstCpuStallMs, (delta.user + delta.system) / 1000);
    }, 5).unref();
    const outer = new Hono();
    outer.get("/__worst-cpu-stall-ms", (c) => c.json({ worstCpuStallMs }));
    outer.route("/", app);
    server = serve({ fetch: outer.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      process.stdout.write(`READY ${String(info.port)}\n`);
    });
  } catch (e) {
    process.stderr.write(`child setup failed: ${(e as Error).message}\n`);
    closeAll(1); // setup failure still closes the db
  }
}
