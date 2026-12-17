import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import type Database from "better-sqlite3";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { AgentActivityStore, AGENT_ACTIVITY_FRESHNESS_MS } from "../src/domain/agent-activity-store.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { attachAgentActivity, attachTerminalActivityAndWork, type AssignedWorkCounts } from "../src/domain/node-inventory.js";
import { createSeatSelfReportReader } from "../src/adapters/runner-self-report.js";
import { PI_SIDECAR_ALIVE_WINDOW_MS, piSeatPaths, type PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { createCodexHcSelfReportReader } from "../src/adapters/codex-hc-self-report.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import type { HcView } from "../src/adapters/hc-core-watch.js";
import type { ActivityEvidence } from "../src/domain/activity-taxonomy.js";
import type { HostEnvironment } from "../src/domain/host-environment.js";
import type { StructuralObservation } from "../src/domain/seat-structural-activity-service.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { must } from "./helpers/must.js";

const RIG_ID = "rig-eb33";
const RIG_NAME = "eztrack";
const OPENRIG_HOME = "/fake-openrig-home";
const GEN_LIVE = "gen-live-eb33";
const GEN_PRIOR = "gen-prior-eb33";
const HC_HOST: Pick<HostEnvironment, "hostKind"> = { hostKind: () => "hc" };
const EMPTY_ASSIGNED = (): Map<string, AssignedWorkCounts> => new Map();

function seedSeat(
  db: Database.Database,
  opts: {
    nodeId: string;
    logicalId: string;
    runtime: string;
    sessionName: string;
    sessionStatus?: string;
    attachmentType?: string;
    terminalAddress?: string;
  },
): void {
  db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES (?, ?)").run(RIG_ID, RIG_NAME);
  db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-build", RIG_ID, "build", "Build");
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id, agent_ref, profile) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(opts.nodeId, RIG_ID, opts.logicalId, opts.runtime, "/project", "pod-build", "local:agents/impl", "default");
  db.prepare(
    "INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, ?, ?)",
  ).run(`sess-${opts.nodeId}`, opts.nodeId, opts.sessionName, opts.sessionStatus ?? "running", "ready");
  db.prepare(
    "INSERT OR REPLACE INTO bindings (id, node_id, tmux_session, attachment_type, terminal_address) VALUES (?, ?, ?, ?, ?)",
  ).run(`bind-${opts.nodeId}`, opts.nodeId, opts.sessionName, opts.attachmentType ?? "hc", opts.terminalAddress ?? `t-${opts.nodeId}`);
}

interface HarnessOptions {
  nodeId: string;
  logicalId: string;
  runtime: string;
  sessionName: string;
  sessionStatus?: string;
  sidecar?: PiRunnerState | null;
  nowMs?: number;
  windowActivityEpochSec?: number;
  claudeSelfReport?: ActivityEvidence | null;
  codexHcIdle?: boolean;
  structural?: StructuralObservation | null;
  resolveGeneration?: (nodeId: string) => string | null;
  registeredGenerations?: ReadonlySet<string>;
}

function buildHarness(db: Database.Database, opts: HarnessOptions) {
  const nowMs = opts.nowMs ?? Date.parse("2026-12-07T21:02:00.000Z");
  seedSeat(db, {
    nodeId: opts.nodeId,
    logicalId: opts.logicalId,
    runtime: opts.runtime,
    sessionName: opts.sessionName,
    sessionStatus: opts.sessionStatus ?? "running",
  });

  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const activityStore = new AgentActivityStore({
    sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
    eventBus,
    clock: c5ClockFromDate(() => new Date(nowMs)),
    ...(opts.resolveGeneration ? {
      resolveOccupantGeneration: (nid) => must(opts.resolveGeneration)(nid),
      isRegisteredOccupantGeneration: (_nid, gen) => opts.registeredGenerations?.has(gen) ?? true,
    } : {}),
  });

  const { runnerStatePath } = piSeatPaths(nodePath.join(OPENRIG_HOME, "state", "pi"), mintSessionName(opts.sessionName));
  const files: Map<string, string> = new Map();
  if (opts.sidecar !== undefined && opts.sidecar !== null) {
    files.set(runnerStatePath, JSON.stringify(opts.sidecar));
  }

  const codexView: HcView = {
    seq: 1,
    terminals: opts.codexHcIdle
      ? new Map([
        [`t-${opts.nodeId}`, {
          address: `t-${opts.nodeId}`,
          name: hcTerminalName(opts.sessionName),
          labels: { "openrig.seat": opts.sessionName },
          argv: ["codex"],
          cwd: "/project",
          state: "live",
          created_ms: 1_000,
          screen: "",
          cols: 120,
          rows: 40,
          reported: true,
          turn: 1,
          status: { state: "idle", kind: null },
          status_ms: nowMs - 10_000,
        }],
      ])
      : new Map(),
    stale: new Set(),
  };

  const seatActivity = new SeatActivityService({
    tmux: {
      readSessionWindowSnapshot: () => Promise.resolve({
        at: nowMs,
        sessions: new Set([opts.sessionName]),
        activity: opts.windowActivityEpochSec !== undefined
          ? new Map([[opts.sessionName, opts.windowActivityEpochSec]])
          : new Map<string, number>(),
        targets: new Map([[opts.sessionName, `t-${opts.nodeId}`]]),
      }),
      readPaneLastActivity: () => Promise.resolve(opts.windowActivityEpochSec ?? null),
    },
    defaultWindowSeconds: 3,
    eventBus,
    clock: { now: () => c1InstantOf((() => new Date(nowMs))()) },
    selfReportReader: createSeatSelfReportReader({
      openrigHome: OPENRIG_HOME,
      runtimeOf: (nid) => (nid === opts.nodeId ? opts.runtime : null),
      readFile: (p) => {
        const hit = files.get(p);
        if (hit === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return hit;
      },
      claude: () => opts.claudeSelfReport ?? null,
      codex: createCodexHcSelfReportReader(
        () => codexView,
        () => ({ attachmentType: "hc", terminalAddress: `t-${opts.nodeId}` }),
        () => nowMs,
      ),
      clock: { now: () => instantOf(new Date(nowMs)) },
    }),
  });

  const structuralActivity = opts.structural !== undefined
    ? { getStructuralActivity: () => opts.structural ?? null }
    : undefined;

  async function project(entryOverride?: Partial<NodeInventoryEntry>): Promise<NodeInventoryEntry> {
    await seatActivity.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const baseEntries = inventoryOver(db).ofRig(mintRigId(RIG_ID)).map((e) =>
      entryOverride ? { ...e, ...entryOverride } : e,
    );
    const withAgent = await attachAgentActivity(baseEntries, {
      tmuxAdapter: stubOf({}),
      host: HC_HOST,
      activityStore,
      seatActivity,
      ...(structuralActivity ? { structuralActivity } : {}),
      clock: { now: () => c1InstantOf(new Date(nowMs)) },
      captureFallback: false,
    });
    const withBoth = attachTerminalActivityAndWork(withAgent, {
      assignedWork: EMPTY_ASSIGNED,
      seatActivity,
      ...(structuralActivity ? { structuralActivity } : {}),
    });
    const found = withBoth.find((e) => e.nodeId === opts.nodeId);
    if (!found) throw new Error(`missing node ${opts.nodeId}`);
    return found;
  }

  return { nowMs, activityStore, seatActivity, project };
}

describe("workspaces-eb33: Pi runner self-report activity in attachAgentActivity", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createFullTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it("DEFINING: idle hc Pi seat past 5-min Stop hook window with live idle runner-state.json reports agentActivity.state='idle' via runner_sidecar", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const aliveAt = new Date(nowMs - 20_000).toISOString();
    const staleStopAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();
    const h = buildHarness(db, {
      nodeId: "node-pi-1",
      logicalId: "build.impl",
      runtime: "pi",
      sessionName: "build-impl@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
      resolveGeneration: () => GEN_LIVE,
      registeredGenerations: new Set([GEN_LIVE]),
    });

    h.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-impl@eztrack",
      hookEvent: "Stop",
      subtype: "agent_end",
      occurredAt: staleStopAt,
      generation: GEN_LIVE,
    });

    const entry = await h.project();
    expect(entry.activityState?.display).toBe("idle");
    expect(entry.activityState?.decidedBy).toBe("self-report");
    expect(entry.agentActivity?.state).toBe("idle");
    expect(entry.agentActivity?.reason).toBe("runner_sidecar_idle");
    expect(entry.agentActivity?.evidenceSource).toBe("runner_sidecar");
    expect(entry.agentActivity?.runtime).toBe("pi");
    expect(entry.agentActivity?.sampledAt).toBe(aliveAt);
  });

  it("reports idle for a running Pi seat with no prior hook when runner-state.json is live and idle", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const aliveAt = new Date(nowMs - 15_000).toISOString();
    const h = buildHarness(db, {
      nodeId: "node-pi-nohook",
      logicalId: "build.impl2",
      runtime: "pi",
      sessionName: "build-impl2@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
    });

    const entry = await h.project();
    expect(entry.agentActivity?.state).toBe("idle");
    expect(entry.agentActivity?.reason).toBe("runner_sidecar_idle");
    expect(entry.agentActivity?.evidenceSource).toBe("runner_sidecar");
  });

  it("reports running for a running Pi seat past 5-min hook window when runner-state.json is live and busy", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const aliveAt = new Date(nowMs - 10_000).toISOString();
    const staleHookAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();
    const h = buildHarness(db, {
      nodeId: "node-pi-busy",
      logicalId: "build.impl3",
      runtime: "pi",
      sessionName: "build-impl3@eztrack",
      nowMs,
      sidecar: { ready: true, busy: true, aliveAt, updatedAt: aliveAt },
    });

    h.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-impl3@eztrack",
      hookEvent: "PreToolUse",
      subtype: "bash",
      occurredAt: staleHookAt,
    });

    const entry = await h.project();
    expect(entry.agentActivity?.state).toBe("running");
    expect(entry.agentActivity?.reason).toBe("runner_sidecar_active");
    expect(entry.agentActivity?.evidenceSource).toBe("runner_sidecar");
  });

  it("fails closed to unknown when Pi runner-state.json is stale (>180s), exited, pending, or missing", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const staleStopAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();
    const staleAliveAt = new Date(nowMs - PI_SIDECAR_ALIVE_WINDOW_MS - 1_000).toISOString();
    const freshAt = new Date(nowMs - 10_000).toISOString();

    const cases: { label: string; sidecar: PiRunnerState | null }[] = [
      { label: "stale aliveAt", sidecar: { ready: true, busy: false, aliveAt: staleAliveAt, updatedAt: staleAliveAt } },
      { label: "exited", sidecar: { ready: false, busy: false, aliveAt: freshAt, updatedAt: freshAt, exited: { code: 0, at: freshAt } } },
      { label: "pending", sidecar: { ready: false, updatedAt: freshAt } },
      { label: "missing", sidecar: null },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = must(cases[i]);
      const nodeId = `node-pi-fc-${String(i)}`;
      const sessionName = `build-fc${String(i)}@eztrack`;
      const h = buildHarness(db, {
        nodeId,
        logicalId: `build.fc${String(i)}`,
        runtime: "pi",
        sessionName,
        nowMs,
        sidecar: c.sidecar,
      });
      h.activityStore.recordHookEvent({
        runtime: "pi",
        sessionName,
        hookEvent: "Stop",
        subtype: "agent_end",
        occurredAt: staleStopAt,
      });
      const entry = await h.project();
      expect(entry.agentActivity?.state, c.label).toBe("unknown");
      expect(entry.agentActivity?.reason, c.label).toBe("stale_runtime_hook");
    }
  });

  it("never lifts stopped, detached, session_missing, or generation_mismatch Pi seats from sidecar", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const aliveAt = new Date(nowMs - 10_000).toISOString();
    const freshStopAt = new Date(nowMs - 30_000).toISOString();

    // 1. sessionStatus !== "running" (stopped) — inject seatActivity already holding self-report
    const hStopped = buildHarness(db, {
      nodeId: "node-pi-stopped",
      logicalId: "build.stopped",
      runtime: "pi",
      sessionName: "build-stopped@eztrack",
      sessionStatus: "running",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
    });
    const stoppedEntry = await hStopped.project({ sessionStatus: "stopped" });
    expect(stoppedEntry.agentActivity?.state).toBe("unknown");

    // 2. session_missing identity verdict
    const hMissing = buildHarness(db, {
      nodeId: "node-pi-missing",
      logicalId: "build.missing",
      runtime: "pi",
      sessionName: "build-missing@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
    });
    const missingEntry = await hMissing.project({
      identityVerdict: {
        nodeId: mintNodeId("node-pi-missing"),
        verdict: "pane_missing",
        evidenceSource: "tmux_session",
        reason: "session_missing",
        evidence: { registeredPane: "t-node-pi-missing", observedPid: null, observedCommand: null, matchedLayer: null },
        sessionName: "build-missing@eztrack",
        observedAt: instantOf(new Date(aliveAt)),
      },
    });
    expect(missingEntry.agentActivity?.state).toBe("unknown");
    expect(missingEntry.agentActivity?.reason).toBe("session_missing");

    // 3. generation_mismatch hook must NOT be masked by sidecar
    const hMismatch = buildHarness(db, {
      nodeId: "node-pi-mismatch",
      logicalId: "build.mismatch",
      runtime: "pi",
      sessionName: "build-mismatch@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
      resolveGeneration: () => GEN_LIVE,
      registeredGenerations: new Set([GEN_LIVE, GEN_PRIOR]),
    });
    hMismatch.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-mismatch@eztrack",
      hookEvent: "Stop",
      subtype: "agent_end",
      occurredAt: freshStopAt,
      generation: GEN_PRIOR,
    });
    const mismatchEntry = await hMismatch.project();
    expect(mismatchEntry.agentActivity?.state).toBe("unknown");
    expect(mismatchEntry.agentActivity?.reason).toBe("generation_mismatch");
  });

  it("preserves fresh hook priority, needs_input precedence, and motion/background-job upgrades over sidecar idle", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const aliveAt = new Date(nowMs - 10_000).toISOString();
    const staleStopAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();

    // 1. Fresh positive hook keeps runtime_hook source
    const hFresh = buildHarness(db, {
      nodeId: "node-pi-fresh",
      logicalId: "build.fresh",
      runtime: "pi",
      sessionName: "build-fresh@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
    });
    hFresh.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-fresh@eztrack",
      hookEvent: "Notification",
      subtype: "permission_prompt",
      occurredAt: new Date(nowMs - 5_000).toISOString(),
    });
    const freshEntry = await hFresh.project();
    expect(freshEntry.agentActivity?.state).toBe("needs_input");
    expect(freshEntry.agentActivity?.evidenceSource).toBe("runtime_hook");

    // 2. Structural attention wins over sidecar idle
    const hAttention = buildHarness(db, {
      nodeId: "node-pi-attn",
      logicalId: "build.attn",
      runtime: "pi",
      sessionName: "build-attn@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
      structural: { state: "attention", reason: "permission_prompt", evidence: "Allow?", observedAt: aliveAt },
    });
    hAttention.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-attn@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const attnEntry = await hAttention.project();
    expect(attnEntry.agentActivity?.state).toBe("needs_input");
    expect(attnEntry.agentActivity?.evidenceSource).toBe("pane_heuristic");

    // 3. Oracle needsInput.count > 0 blocks sidecar idle lift
    const hOracleNeeds = buildHarness(db, {
      nodeId: "node-pi-oracle-needs",
      logicalId: "build.oneeds",
      runtime: "pi",
      sessionName: "build-oneeds@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
    });
    hOracleNeeds.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-oneeds@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    await hOracleNeeds.seatActivity.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    hOracleNeeds.seatActivity.reportEvidence({
      seatNodeId: mintNodeId("node-pi-oracle-needs"),
      sessionName: "build-oneeds@eztrack",
      rung: "lifecycle-hooks",
      sourceId: "pi:hooks",
      seq: 1,
      observedAt: aliveAt,
      needsInput: { count: 1, reason: "permission prompt" },
    });
    const oracleNeedsEntry = await hOracleNeeds.project();
    expect(oracleNeedsEntry.agentActivity?.state).toBe("unknown");

    // 4. Live terminal motion still upgrades sidecar idle -> running
    const hMotion = buildHarness(db, {
      nodeId: "node-pi-motion",
      logicalId: "build.motion",
      runtime: "pi",
      sessionName: "build-motion@eztrack",
      nowMs,
      windowActivityEpochSec: Math.floor((nowMs - 1_000) / 1000),
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
    });
    hMotion.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-motion@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const motionEntry = await hMotion.project();
    expect(motionEntry.agentActivity?.state).toBe("running");
    expect(motionEntry.agentActivity?.evidenceSource).toBe("terminal_activity");

    // 5. Background job still upgrades sidecar idle -> running
    const hBg = buildHarness(db, {
      nodeId: "node-pi-bg",
      logicalId: "build.bg",
      runtime: "pi",
      sessionName: "build-bg@eztrack",
      nowMs,
      sidecar: { ready: true, busy: false, aliveAt, updatedAt: aliveAt },
      structural: {
        state: "unknown",
        reason: "no_activity_signal",
        evidence: null,
        observedAt: aliveAt,
        backgroundJobs: { count: 1, evidence: "1 shell" },
      },
    });
    hBg.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-bg@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const bgEntry = await hBg.project();
    expect(bgEntry.agentActivity?.state).toBe("running");
    expect(bgEntry.agentActivity?.reason).toBe("background_job");
  });

  it("NON-ENTRY CONTROL: Claude and Codex seats never enter the Pi self-report branch even when SeatActivityService has decidedBy='self-report'", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const aliveAt = new Date(nowMs - 10_000).toISOString();
    const staleStopAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();

    // Claude with live self-report (claude:pid-json -> idle-at-prompt) + stale Stop hook
    const hClaude = buildHarness(db, {
      nodeId: "node-claude-ctrl",
      logicalId: "build.claude",
      runtime: "claude-code",
      sessionName: "build-claude@eztrack",
      nowMs,
      claudeSelfReport: {
        seatNodeId: mintNodeId("node-claude-ctrl"),
        sessionName: "build-claude@eztrack",
        rung: "self-report",
        sourceId: "claude:pid-json",
        seq: nowMs,
        observedAt: aliveAt,
        activity: "idle-at-prompt",
      },
    });
    hClaude.activityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "build-claude@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const claudeEntry = await hClaude.project();
    expect(claudeEntry.activityState?.display).toBe("idle");
    expect(claudeEntry.activityState?.decidedBy).toBe("self-report");
    expect(claudeEntry.agentActivity?.state).toBe("unknown");
    expect(claudeEntry.agentActivity?.reason).toBe("stale_runtime_hook");

    // Codex with live self-report (codex:hc-status -> idle-at-prompt) + stale Stop hook
    const hCodex = buildHarness(db, {
      nodeId: "node-codex-ctrl",
      logicalId: "build.codex",
      runtime: "codex",
      sessionName: "build-codex@eztrack",
      nowMs,
      codexHcIdle: true,
    });
    hCodex.activityStore.recordHookEvent({
      runtime: "codex",
      sessionName: "build-codex@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const codexEntry = await hCodex.project();
    expect(codexEntry.activityState?.display).toBe("idle");
    expect(codexEntry.activityState?.decidedBy).toBe("self-report");
    expect(codexEntry.agentActivity?.state).toBe("unknown");
    expect(codexEntry.agentActivity?.reason).toBe("stale_runtime_hook");
  });

  it("does not lift from window-sampling when Pi has no live self-report", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const staleStopAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();
    const h = buildHarness(db, {
      nodeId: "node-pi-sampling",
      logicalId: "build.sampling",
      runtime: "pi",
      sessionName: "build-sampling@eztrack",
      nowMs,
      // Quiet tmux window (decidedBy='window-sampling', activity='idle-at-prompt'), NO sidecar
      windowActivityEpochSec: Math.floor((nowMs - 60_000) / 1000),
      sidecar: null,
    });
    h.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-sampling@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const entry = await h.project();
    expect(entry.activityState?.decidedBy).toBe("window-sampling");
    expect(entry.agentActivity?.state).toBe("unknown");
    expect(entry.agentActivity?.reason).toBe("stale_runtime_hook");
  });

  it("stays backward-compatible when a partial seatActivity double omits getSeatStateBySession", async () => {
    const nowMs = Date.parse("2026-12-07T21:02:00.000Z");
    const staleStopAt = new Date(nowMs - AGENT_ACTIVITY_FRESHNESS_MS - 60_000).toISOString();
    const h = buildHarness(db, {
      nodeId: "node-pi-compat",
      logicalId: "build.compat",
      runtime: "pi",
      sessionName: "build-compat@eztrack",
      nowMs,
      sidecar: null,
    });
    h.activityStore.recordHookEvent({
      runtime: "pi",
      sessionName: "build-compat@eztrack",
      hookEvent: "Stop",
      occurredAt: staleStopAt,
    });
    const entries = inventoryOver(db).ofRig(mintRigId(RIG_ID));
    const [out] = await attachAgentActivity(entries, {
      tmuxAdapter: stubOf({}),
      host: HC_HOST,
      activityStore: h.activityStore,
      seatActivity: { getSeatActivity: () => null },
      clock: { now: () => c1InstantOf(new Date(nowMs)) },
      captureFallback: false,
    });
    expect(out?.agentActivity?.state).toBe("unknown");
    expect(out?.agentActivity?.reason).toBe("stale_runtime_hook");
  });
});
