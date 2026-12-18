import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { nodeCompactionEnforcerFiles } from "../src/adapters/node-compaction-enforcer-files.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteManualCompactionSessions } from "../src/adapters/sqlite-manual-compaction-sessions.js";
// OPR.0.4.3.14 — manual compaction trigger route (POST /api/compaction/trigger).
//
// Proves: the route resolves the target + reads the EXISTING context-usage
// projection BEFORE calling the enforcer (known usage permits a manual request
// independently of the threshold); non-Claude → 422 runtime_filter; unknown usage → 409 no_usage_data
// (route passes null, never invents a value); ambiguous → 409; missing field →
// 400; enforcer-unwired → 503. Reuses the shipped SessionTransport + the SAME
// ClaudeCompactionEnforcer (no second path).

import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import type { ClaudeCompactionPolicy, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { ContextUsage } from "../src/domain/context-usage-types.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { compactionRoutes } from "../src/routes/compaction.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const POLICY: ClaudeCompactionPolicy = {
  enabled: true,
  thresholdPercent: 80,
  preCompactInstruction: "",
  compactInstruction: "",
  messageInline: "",
  messageFilePath: "",
  postRestoreAuditInstruction: "",
};

function makeSettings(): SettingsStore {
  return stubOf<SettingsStore>({ resolveClaudeCompactionPolicy: () => POLICY });
}

function idleTmux(sendText?: (target: string, text: string) => Promise<{ ok: true }>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hasSession: () => Promise.resolve(true),
    probeSession: () => Promise.resolve({ state: "present" as const }),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: sendText ?? (() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: () => Promise.resolve({ ok: true as const }),
    capturePaneContent: () => Promise.resolve("idle\n❯ "),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    startPipePane: () => Promise.resolve({ ok: true as const }),
    stopPipePane: () => Promise.resolve({ ok: true as const }),
    getPanePid: () => Promise.resolve(null),
    getPaneCommand: () => Promise.resolve(null),
  });
}

function knownUsage(sessionName: string, usedPercentage: number): ContextUsage {
  return {
    availability: "known",
    reason: null,
    source: "claude_statusline_json",
    usedPercentage,
    remainingPercentage: 100 - usedPercentage,
    contextWindowSize: 200_000,
    totalInputTokens: null,
    totalOutputTokens: null,
    currentUsage: null,
    transcriptPath: "/tmp/claude.jsonl",
    sessionId: "sid-123",
    sessionName,
    sampledAt: new Date().toISOString(),
    fresh: true,
  };
}

interface AppParts {
  app: Hono<{ Variables: Record<string, unknown> }>;
  sentTexts: string[];
  enforcer: ClaudeCompactionEnforcer;
}

describe("compaction routes — POST /api/compaction/trigger", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let usageStore: ContextUsageStore;
  let stateDir: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    stateDir = mkdtempSync(join(tmpdir(), "compaction-route-"));
    usageStore = testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir });
  });

  afterEach(() => {
    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function seed(): { claudeNodeId: string; codexNodeId: string } {
    const rig = rigRepo.createRig("my-rig");
    const claude = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const s1 = sessionRegistry.registerSession(claude.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, s1.id, "running");
    seedSeatBinding(sessionRegistry, claude.id, { tmuxSession: "dev-impl@my-rig" });

    const codex = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { role: "worker", runtime: "codex" });
    const s2 = sessionRegistry.registerSession(codex.id, mintSessionName("dev-qa@my-rig"));
    forceSessionStatus(sessionRegistry, s2.id, "running");
    seedSeatBinding(sessionRegistry, codex.id, { tmuxSession: "dev-qa@my-rig" });
    return { claudeNodeId: claude.id, codexNodeId: codex.id };
  }

  function buildApp(opts?: { wireEnforcer?: boolean; wireSessions?: boolean; completeMap?: boolean; omitSeatHistory?: boolean }): AppParts {
    const sentTexts: string[] = [];
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),

      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: idleTmux((_t, text) => {
        sentTexts.push(text);
        const marker = (/<!-- openrig-compaction-complete .*? -->/.exec(text))?.[0];
        const target = /Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/.exec(text);
        if (opts?.completeMap !== false && marker && target) { const file = JSON.parse(must(target[1])) as string; mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "# Fixture map\n" + marker); }
        return Promise.resolve({ ok: true as const });
      }),
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });
    if (opts?.omitSeatHistory) Reflect.deleteProperty(transport, "seatHistory");
    const enforcer = new ClaudeCompactionEnforcer(makeSettings(), transport, fixedHostEnvironment(), { monotonicClock: { nowMs: () => Date.now() }, clock: systemClock, files: nodeCompactionEnforcerFiles, openrigHome: stateDir, manualPrepWaitMs: 60_000, resolveOccupantGeneration: () => "fixture-generation" });
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    app.use("*", async (c, next) => {
      c.set("sessionTransport", transport);
      c.set("contextUsageStore", usageStore);
      if (opts?.wireEnforcer !== false) c.set("compactionEnforcer", enforcer);
      await next();
    });
    app.route("/api/compaction", compactionRoutes({ sessions: opts?.wireSessions === false ? undefined : new SqliteManualCompactionSessions(db, new SqliteSessionRecords(db)) }));
    return { app, sentTexts, enforcer };
  }

  it("known below-threshold usage permits manual preparation, then /compact follows", async () => {
    const { claudeNodeId } = seed();
    usageStore.persist(mintNodeId(claudeNodeId), knownUsage("dev-impl@my-rig", 42));
    const { app, sentTexts } = buildApp();

    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, session: "dev-impl@my-rig", stage: "compact-sent" });
    // The manual request does not claim that the threshold was reached.
    expect(sentTexts[0]).toContain("OpenRig manual compaction was requested");
    expect(sentTexts[0]).not.toContain("configured compaction threshold");
    // Phase 2 /compact followed.
    expect(sentTexts[1]).toContain("/compact");
    expect(sentTexts).toHaveLength(2);
  });

  it("an archived rig's newer session of the same name does not decide the runtime (OF-2)", async () => {
    // Live claude-code seat registered first; archived codex seat of the same name registered after, so
    // its session row has the newest id. Judged against the archived row the route would 422 runtime_filter.
    const liveRig = rigRepo.createRig("my-rig");
    const live = rigRepo.addNode(liveRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const s1 = sessionRegistry.registerSession(live.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, s1.id, "running");
    seedSeatBinding(sessionRegistry, live.id, { tmuxSession: "dev-impl@my-rig" });
    usageStore.persist(live.id, knownUsage("dev-impl@my-rig", 42));
    const oldRig = rigRepo.createRig("my-rig-old");
    const old = rigRepo.addNode(oldRig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
    sessionRegistry.registerSession(old.id, mintSessionName("dev-impl@my-rig"));
    expect(rigRepo.archiveRig(oldRig.id)).toBe(true);

    const { app } = buildApp();
    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, session: "dev-impl@my-rig", stage: "compact-sent" });
  });

  it("non-Claude seat → 422 runtime_filter (rejected, not silent no-op)", async () => {
    seed();
    const { app, sentTexts } = buildApp();
    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-qa@my-rig" }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { reason?: string }).reason).toBe("runtime_filter");
    expect(sentTexts).toHaveLength(0);
  });

  it("unknown usage (no sample persisted) → 409 no_usage_data (never triggers blind)", async () => {
    seed();
    const { app, sentTexts } = buildApp();
    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason?: string }).reason).toBe("no_usage_data");
    expect(sentTexts).toHaveLength(0);
  });

  it("reports unavailable history without starting or cancelling compaction", async () => {
    const old = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(old.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-01-01 00:00:00", old.id);
    rigRepo.createRig("my-rig");
    const { app, sentTexts } = buildApp({ omitSeatHistory: true });
    for (const verb of ["trigger", "cancel"]) {
      const res = await app.request(`/api/compaction/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: "dev-impl@my-rig" }) });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toContain("seatHistory unavailable");
    }
    expect(sentTexts).toEqual([]);
  });

  it("ambiguous session across rigs → 409", async () => {
    const rigA = rigRepo.createRig("rig-a");
    const nA = rigRepo.addNode(rigA.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(nA.id, mintSessionName("dev-impl@shared"));
    const rigB = rigRepo.createRig("rig-b");
    const nB = rigRepo.addNode(rigB.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(nB.id, mintSessionName("dev-impl@shared"));

    const { app } = buildApp();
    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@shared" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error?: string }).error).toContain("ambiguous");
  });

  it("missing session field → 400", async () => {
    seed();
    const { app } = buildApp();
    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("session lookup not wired preserves the unavailable response", async () => {
    const { app } = buildApp({ wireSessions: false });
    const res = await app.request("/api/compaction/trigger", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: "dev-impl@my-rig" }) });
    expect(res.status).toBe(503);
    expect((await res.json() as { reason: string }).reason).toBe("compaction_unavailable");
  });

  it("enforcer not wired → 503 compaction_unavailable", async () => {
    seed();
    const { app } = buildApp({ wireEnforcer: false });
    const res = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig" }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { reason?: string }).reason).toBe("compaction_unavailable");
  });
  it("an explicit skip-map uses the same route/enforcer without a published map", async () => {
    const { claudeNodeId } = seed();
    usageStore.persist(mintNodeId(claudeNodeId), knownUsage("dev-impl@my-rig", 42));
    const { app, sentTexts } = buildApp({ completeMap: false });
    const res = await app.request("/api/compaction/trigger", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", skipMap: true }),
    });
    expect(res.status).toBe(200);
    expect(sentTexts.filter(t => t.startsWith("/compact"))).toHaveLength(1);
    const state = await app.request("/api/compaction/state?session=dev-impl@my-rig");
    expect(((await state.json()) as { preparation: { status: string } }).preparation.status).toBe("compact-sent");
  });

  it("cancel disarms a waiting attempt; state reads do not submit compact", async () => {
    seed();
    const { app, sentTexts, enforcer } = buildApp({ completeMap: false });
    await enforcer.maybeAutoCompact({ sessionName: "dev-impl@my-rig", runtime: "claude-code", usedPercentage: 90 });
    const cancel = await app.request("/api/compaction/cancel", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig" }),
    });
    expect(((await cancel.json()) as { preparation: Record<string, unknown> }).preparation).toMatchObject({ status: "stopped", reason: "preparation_cancelled" });
    const state = await app.request("/api/compaction/state?session=dev-impl@my-rig");
    expect(((await state.json()) as { preparation: { status: string } }).preparation.status).toBe("stopped");
    expect(sentTexts.filter(t => t.startsWith("/compact"))).toHaveLength(0);
  });

  // workspaces-06u5: the route holds no bearer check (the /api peer-trust gate decides, server.ts); a malformed opt-in is still refused.
  it("skip-map rejects a malformed opt-in", async () => {
    seed();
    const { app, sentTexts } = buildApp();
    const malformed = await app.request("/api/compaction/trigger", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", skipMap: "yes" }),
    });
    expect(malformed.status).toBe(400);
    expect(sentTexts).toHaveLength(0);
  });

});
