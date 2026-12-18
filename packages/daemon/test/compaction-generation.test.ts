import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { instantOf } from "../src/domain/time-values.js";
import { nodeCompactionEnforcerFiles } from "../src/adapters/node-compaction-enforcer-files.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteManualCompactionSessions } from "../src/adapters/sqlite-manual-compaction-sessions.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { afterEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionReconciler } from "../src/domain/session-reconciler.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { compactionRoutes } from "../src/routes/compaction.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const seat = "writer@test-rig", node = "test-node";
const input = { sessionName: seat, runtime: "claude-code", usedPercentage: 90 };
const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture(kind: "legacy" | "fresh" | "adopt" = "legacy", primaryMiss = false) {
  const db = createDb();
  cleanup.push(() => db.close());
  // Seed a valid running session before migration 060, then migrate normally.
  // No deleted ledger rows, failed mint or null guard double creates the gap.
  migrate(db, ALL_MIGRATIONS.filter(m => m.name < "060"));
  db.prepare("INSERT INTO rigs (id,name) VALUES (?,?)").run("test-rig-id", "test-rig");
  db.prepare("INSERT INTO nodes (id,rig_id,logical_id,role,runtime) VALUES (?,?,?,?,?)")
    .run(node, "test-rig-id", "writer", "worker", "claude-code");
  if (kind === "legacy") db.prepare(`INSERT INTO sessions (id,node_id,session_name,status,origin,startup_status)
    VALUES (?,?,?,'running','launched','ready')`).run("000legacy-session", node, seat);
  migrate(db, ALL_MIGRATIONS);
  // The seat's binding is a tmux pane, seeded after every migration: migration 121 moves a tmux binding to hc (its pane id
  // becomes NULL), and this suite is about a seat bound to the pane "%1". Migration 060 never reads bindings.
  db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES (?,?,?,?,?)")
    .run("test-binding", node, "tmux", seat, "%1");
  const registry = new SessionRegistry(new SqliteSessionRecords(db)), rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  if (kind === "fresh") {
    const s = registry.registerSession(mintNodeId(node), mintSessionName(seat));
    forceSessionStatus(registry, s.id, "running");
  }
  if (kind === "adopt") registry.registerClaimedSession(mintNodeId(node), seat);
  const home = mkdtempSync(join(tmpdir(), "compaction-generation-"));
  cleanup.push(() => { rmSync(home, { recursive: true, force: true }); });
  const guard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
  guard.recoverActivation();
  const writes: string[] = [], keys: string[][] = [];
  let clock = Date.now(), onSleep: (() => Promise<void>) | undefined;
  const tmux = stubOf<TmuxAdapter>({
    deliveryGuard: guard,
    probeSession: vi.fn(() => Promise.resolve({ state: "present" as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listPanes: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%1" })])),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    markSeatIdentity: vi.fn(() => Promise.resolve()),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn((_: string, text: string) => { writes.push(text); return Promise.resolve({ ok: true as const }); }),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn((_: string, k: string[]) => { keys.push(k); return Promise.resolve({ ok: true as const }); }),
  });
  const transport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
     rigRepo, sessionRecords: registry.sessionRecords, tmuxAdapter: tmux,
    sleep: ms => { clock += ms; return Promise.resolve(); }, clock: clockFromDate(() => new Date(clock)), waitForIdlePollMs: 5,
  });
  // Physical input and native activity are offline boundaries. SQL metadata,
  // generation lookups, guarded transport, enforcer and both routes are real.
  Reflect.set(transport, "claudeDeliveryObservation", () => Promise.resolve({ state: "unknown", detail: "offline native boundary" }));
  Reflect.set(transport, "classifySendReadiness", () => Promise.resolve({ state: "idle", reason: "fixture idle", evidenceSource: "fixture" }));
  Reflect.set(transport, "diagnoseProducerLink", () => Promise.resolve("offline fixture"));
  const policy = { enabled: true, thresholdPercent: 80, preCompactInstruction: "Write a restore map.",
    compactInstruction: "", messageInline: "", messageFilePath: "", postRestoreAuditInstruction: "" };
  const enforcer = new ClaudeCompactionEnforcer(stubOf<SettingsStore>({ resolveClaudeCompactionPolicy: () => policy }), transport, fixedHostEnvironment(), { monotonicClock: { nowMs: () => clock },
    files: nodeCompactionEnforcerFiles,
    openrigHome: home, clock: clockFromDate(() => new Date((() => clock)())),
    sleep: async ms => { clock += ms; await onSleep?.(); },
    resolveOccupantGeneration: s => primaryMiss ? null : registry.currentOccupantGenerationForSession(s),
  });
  const claim = new SessionReconciler({ sessionNames: new SqliteSessionNameLookup(db), seatWriter: new SqliteSeatWriter(db, registry), host: fixedHostEnvironment(), storage: new SqliteSessionReconcilerStorage(db), rigRepo, sessionRecords: registry.sessionRecords,
    eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: tmux, clock: systemClock });
  const app = new Hono();
  app.use("*", async (c, next) => {
    setContextValue(c, "db", db);
    setContextValue(c, "compactionEnforcer", enforcer);
    setContextValue(c, "sessionTransport", transport);
    setContextValue(c, "contextUsageStore", { getForNode: () => ({ availability: "known", usedPercentage: 90 }) });
    setContextValue(c, "sessionReconciler", claim);
    // The reconcile converge operation uses SessionReconciler, never the launcher.
    setContextValue(c, "podInstantiator", {});
    await next();
  });
  app.route("/api/compaction", compactionRoutes({ sessions: new SqliteManualCompactionSessions(db, new SqliteSessionRecords(db)) }));
  app.route("/api/sessions", sessionAdminRoutes);
  const req = async (path: string, body?: unknown) => {
    const response = await app.request(path, body === undefined ? undefined : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { reason?: string; error?: string; preparation?: Record<string, unknown>; guidance?: string; ok?: boolean; stage?: string } };
  };
  return { db, registry, guard, transport, enforcer, writes, keys, req, clock: () => clock,
    onSleep: (fn: () => Promise<void>) => { onSleep = fn; } };
}

function publish(f: ReturnType<typeof fixture>, attempt = must(f.enforcer.getPreparationState(seat))) {
  mkdirSync(dirname(attempt.mapPath), { recursive: true });
  writeFileSync(attempt.mapPath + ".tmp", `# Restore map\nCurrent work and next action.\n${attempt.marker}\n`);
  renameSync(attempt.mapPath + ".tmp", attempt.mapPath);
}
function compacts(f: ReturnType<typeof fixture>) { return f.writes.filter(t => t.startsWith("/compact")); }
const trigger = "/api/compaction/trigger", state = "/api/compaction/state?session=" + encodeURIComponent(seat);
const reconcile = "/api/sessions/" + encodeURIComponent(seat) + "/reconcile";

it("missing generation fails at the public route before preparation and names explicit recovery", async () => {
  const f = fixture(), requestAt = f.clock();
  expect(f.db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(f.db.pragma("foreign_key_check")).toEqual([]);
  expect(f.registry.currentOccupantGenerationForSession(seat)).toBeNull();
  expect(f.guard.maybeTarget(seat)).toEqual({ nodeId: node, session: seat, pane: "%1", occupant: null });
  const result = await f.req(trigger, { session: seat });
  expect(result.status).toBe(409);
  expect(result.body.reason).toBe("occupant_generation_unavailable");
  expect(result.body.error).toContain(`rig reconcile-session ${shellQuote(seat)} --no-launch`);
  expect(result.body.error).toContain(`explicitly retry \`rig compact ${shellQuote(seat)}\``);
  // OF-288: both commands are set off, so the "," and "." after them are not pasted with them.
  expect(setOffCommands(must(result.body.error)).map(rigWords)).toEqual([["reconcile-session", seat, "--no-launch"], ["compact", seat]]);
  for (const command of setOffCommands(must(result.body.error))) expect(closesCleanly(must(result.body.error), command)).toBe(true);
  const current = await f.req(state);
  expect(current.body.preparation).toMatchObject({ status: "stopped", occupantGeneration: null,
    reason: "occupant_generation_unavailable" });
  expect(current.body.guidance).toBe(result.body.error);
  expect(f.clock()).toBe(requestAt);
  expect(f.writes).toEqual([]);
  expect(f.keys).toEqual([]);
});

it("missing generation disarms automatic preparation; public reconcile requires a new deliberate attempt", async () => {
  const f = fixture();
  const result = await f.enforcer.maybeAutoCompact(input);
  expect("reason" in result ? result.reason : undefined).toBe("occupant_generation_unavailable");
  expect(result.triggered).toBe(false);
  const stopped = must(f.enforcer.getPreparationState(seat));
  expect(stopped.status).toBe("stopped");
  expect((await f.req(state)).body.guidance).toContain("--no-launch");
  // Same API called by `rig reconcile-session <seat> --no-launch`, with no hidden
  // rig/node arguments needed for the persisted canonical binding.
  const recovered = await f.req(reconcile, {});
  expect(recovered).toMatchObject({ status: 200, body: { ok: true } });
  const generation = f.registry.currentOccupantGenerationForSession(seat);
  expect(generation).toMatch(/^[0-9a-f-]{36}$/i);
  expect(f.guard.maybeTarget(seat)?.occupant).toBe(generation);
  publish(f, stopped);
  await f.enforcer.maybeAutoCompact(input);
  expect(f.enforcer.getPreparationState(seat)?.attemptId).toBe(stopped.attemptId);
  expect(f.writes).toEqual([]);
  expect(f.keys).toEqual([]);
  f.onSleep(() => { publish(f); return Promise.resolve(); });
  expect(await f.req(trigger, { session: seat })).toMatchObject({ status: 200, body: { stage: "compact-sent" } });
  const next = must(f.enforcer.getPreparationState(seat));
  expect(next.attemptId).not.toBe(stopped.attemptId);
  expect(next.mapPath).not.toBe(stopped.mapPath);
  expect(next.occupantGeneration).toBe(generation);
  expect(compacts(f)).toHaveLength(1);
});

it("explicit skip-map refuses a missing generation before preparation", async () => {
  const f = fixture(), requestAt = f.clock();
  const result = await f.req(trigger, { session: seat, skipMap: true });
  expect(result).toMatchObject({ status: 409, body: { ok: false, reason: "target_unverified" } });
  // qat8 ruling 2 (exec-cos, 2026-11-28): the refusal names the same recovery as occupant_generation_unavailable, both commands set off (OF-288).
  const refusal = (result.body as { error: string }).error;
  expect(setOffCommands(refusal).map(rigWords)).toEqual([["reconcile-session", seat, "--no-launch"], ["compact", seat]]);
  for (const command of setOffCommands(refusal)) expect(closesCleanly(refusal, command)).toBe(true);
  expect(f.enforcer.getPreparationState(seat)).toMatchObject({ occupantGeneration: null, status: "stopped", reason: "target_unverified" });
  expect(((await f.req(state)).body as { guidance?: string }).guidance).toBe(refusal);
  expect(f.clock()).toBe(requestAt);
  expect(f.writes).toEqual([]);
  expect(f.keys).toEqual([]);
});

it("explicit skip-map with a generation uses the existing 120-second budget", async () => {
  const f = fixture("fresh"), requestAt = f.clock();
  const generation = f.registry.currentOccupantGenerationForSession(seat);
  expect(generation).not.toBeNull();
  expect(await f.req(trigger, { session: seat, skipMap: true })).toMatchObject({ status: 200, body: { ok: true } });
  expect(f.enforcer.getPreparationState(seat)).toMatchObject({ occupantGeneration: generation, deadlineAt: requestAt + 120000 });
  expect(f.writes).toHaveLength(2);
  expect(compacts(f)).toHaveLength(1);
});

it("skip-map cannot take over an active attempt or revive cancellation", async () => {
  const f = fixture("fresh");
  let release!: (value: Awaited<ReturnType<typeof f.transport.waitUntilIdle>>) => void;
  vi.spyOn(f.transport, "waitUntilIdle").mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = f.req(trigger, { session: seat, skipMap: true });
  await vi.waitFor(() => { expect(release).toBeTypeOf("function"); });
  const first = must(f.enforcer.getPreparationState(seat));
  expect((await f.req(trigger, { session: seat, skipMap: true })).body.reason).toBe("already_in_progress");
  await f.req("/api/compaction/cancel", { session: seat });
  release({ ok: true, activity: { state: "idle", reason: "fixture", evidenceSource: "runtime_hook", sampledAt: instantOf(new Date(f.clock())), evidence: null }, waitedMs: 0, attempts: 1 });
  expect((await pending).body.reason).toBe("preparation_cancelled");
  publish(f, first);
  await f.enforcer.maybeAutoCompact(input);
  expect(compacts(f)).toHaveLength(0);
  expect(f.enforcer.getPreparationState(seat)).toMatchObject({ attemptId: first.attemptId, status: "stopped" });
});

it("skip-map with a generation still refuses a positive input prompt", async () => {
  const f = fixture("fresh");
  Reflect.set(f.transport, "classifySendReadiness", () => Promise.resolve({ state: "needs_input", reason: "permission prompt", evidenceSource: "fixture" }));
  expect((await f.req(trigger, { session: seat, skipMap: true })).body).toMatchObject({ ok: false, reason: "target_needs_input" });
  expect(f.writes).toEqual([]);
  expect(compacts(f)).toHaveLength(0);
});

for (const kind of ["fresh", "adopt"] as const) for (const primaryMiss of [false, true]) {
  it(`${kind} registration supports a valid map (primary resolver missed: ${String(primaryMiss)})`, async () => {
    const f = fixture(kind, primaryMiss);
    const generation = f.registry.currentOccupantGenerationForSession(seat);
    expect(generation).toMatch(/^[0-9a-f-]{36}$/i);
    expect(f.guard.maybeTarget(seat)?.occupant).toBe(generation);
    f.onSleep(() => { publish(f); return Promise.resolve(); });
    expect(await f.req(trigger, { session: seat })).toMatchObject({ status: 200, body: { ok: true } });
    expect(f.enforcer.getPreparationState(seat)?.occupantGeneration).toBe(generation);
    expect(compacts(f)).toHaveLength(1);
  });
}
