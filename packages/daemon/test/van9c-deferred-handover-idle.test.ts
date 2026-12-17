import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { requirePresent } from "./helpers/require-present.js";
// workspaces-van9c (+ workspaces-au7ty): a deferred handover (`rig seat handover --when-idle`) must
// fire for an `agy` seat with resolved occupant generation and no turn hooks yet (e.g. a kernel `agy`
// seat with `SessionStart` only and an empty idle prompt, where `status.json` self-report is absent or
// agrees idle), while:
//   - failing closed on ANY degraded history provenance (unresolvable, unverifiable, mismatch, resolver error)
//   - keeping exact base refusal ("no idle spell on record yet") for claude-code, codex, and non-agy runtimes
//   - refusing when `agy` self-report (`status.json`) reports busy, error, or is unreadable
//   - classifying framed `agy` numbered selectors (`> 1. ...`) as attention/selection_prompt (workspaces-au7ty).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import {
  PendingRenewalSweep,
  renewalWaitReason,
  type PendingRenewal,
  type RenewalObservation,
  type RenewalSelfReport,
} from "../src/domain/seat-pending-renewal.js";
import {
  AgentActivityStore,
  type ActivityHistoryProvenance,
} from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { classifyAgyPaneActivity, parseAgyPaneComposer } from "../src/domain/provider/agy/agy-pane-patterns.js";
import {
  AGY_STATUS_STALE_MS,
  agySeatPaths,
  buildAgyLaunchState,
  type AgyLaunchState,
  type AgyStatusState,
} from "../src/adapters/agy-protocol.js";
import { classifyAgySelfReport, readAgySelfReportForRenewal } from "../src/adapters/runner-self-report.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import type { LiveSeatState } from "../src/domain/idle-seat-alert.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";

const REAL_AGY_IDLE_PANE = [
  "      ▄▀▀▄        Antigravity CLI 1.5.31",
  "     ▀▀▀▀▀▀       operator@example.com (Google AI Ultra)",
  "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
  "   ▄▀▀    ▀▀▄     ~/.openrig/workspace",
  "  ▄▀▀      ▀▀▄",
  "───────────────────────────────────────────────────────────────────────",
  ">",
  "───────────────────────────────────────────────────────────────────────",
  "? for shortcuts                                    Gemini 4 Neon · high",
].join("\n");

const AGY_NUMBERED_SELECTOR_PANE = [
  "Run bash command?",
  "───────────────────────────────────────────────────────────────────────",
  "> 1. Allow once",
  "───────────────────────────────────────────────────────────────────────",
  "? for shortcuts                                    Gemini 4 Neon · high",
].join("\n");

const AGY_MULTILINE_SELECTOR_PANE = [
  "Choose an option:",
  "───────────────────────────────────────────────────────────────────────",
  "> 1. Allow once",
  "  2. Allow always",
  "  3. Deny",
  "───────────────────────────────────────────────────────────────────────",
  "? for shortcuts                                    Gemini 4 Neon · high",
].join("\n");

const CODEX_EMPTY_COMPOSER_PANE = [
  "• Streaming tool result above the viewport...",
  "› Ask Codex to do anything",
  "  ? for shortcuts",
].join("\n");

const KERNEL_SEAT = sessionName("operator-agent@kernel");
const BASE_NOW = new Date("2026-12-15T22:00:00.000Z");

function detailOf(row: PendingRenewal | undefined): string {
  return row && "detail" in row && typeof row.detail === "string" ? row.detail : "";
}

function makeTempOpenrigHome(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "van9c-openrig-home-"));
  return {
    dir,
    cleanup: () => { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function writeAgySidecars(
  openrigHome: string,
  seat: string,
  launchId: string,
  statusPayload: string | Record<string, unknown>,
  nowMs: number,
): void {
  const { daemonDir, launchPath, statusPath } = agySeatPaths(path.join(openrigHome, "state", "agy"), seat);
  fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(launchPath, JSON.stringify(buildAgyLaunchState(launchId, seat, nowMs)), "utf8");
  fs.writeFileSync(
    statusPath,
    typeof statusPayload === "string" ? statusPayload : JSON.stringify(statusPayload),
    "utf8",
  );
}

function hookActivity(
  rawEvent: string,
  state: AgentActivity["state"],
  offsetMs: number,
  opts: { rawSubtype?: string | null; runtime?: string } = {},
): AgentActivity {
  const at = instantOf(new Date(BASE_NOW.getTime() + offsetMs));
  return {
    state,
    reason: rawEvent.toLowerCase(),
    evidenceSource: "runtime_hook",
    sampledAt: at,
    eventAt: at,
    evidence: opts.rawSubtype ?? rawEvent,
    rawEvent,
    rawSubtype: opts.rawSubtype ?? null,
    runtime: opts.runtime ?? "agy",
    fallback: false,
    stale: false,
    generation: "gen-van9c-1",
  };
}

function unitFixture(opts: {
  runtime?: string;
  history?: readonly AgentActivity[];
  historyProvenance?: ActivityHistoryProvenance | undefined;
  selfReport?: RenewalSelfReport | undefined;
  liveState?: LiveSeatState;
  backgroundEvidence?: RenewalObservation["backgroundEvidence"];
  backgroundJobs?: number | null;
} = {}) {
  let clock = new Date(BASE_NOW.getTime() + 60_000);
  const row: PendingRenewal = {
    id: "7f8d3906",
    seat: KERNEL_SEAT,
    requestedAt: BASE_NOW.toISOString(),
    expiresAt: new Date(BASE_NOW.getTime() + 30 * 60_000).toISOString(),
    source: "rebuild",
    reason: "x0hp3 bash-guard",
    requestedBy: "verify-ops@openrig",
    state: "pending",
  };
  let history: readonly AgentActivity[] = opts.history ?? [];
  let historyProvenance: ActivityHistoryProvenance | undefined = "historyProvenance" in opts ? opts.historyProvenance : "resolved";
  let selfReport: RenewalSelfReport | undefined = opts.selfReport;
  let liveState: LiveSeatState = opts.liveState ?? "idle";
  let backgroundEvidence: RenewalObservation["backgroundEvidence"] = opts.backgroundEvidence ?? "unsupported";
  let backgroundJobs: number | null = opts.backgroundJobs ?? null;
  const runtime = opts.runtime ?? "agy";
  const calls: string[] = [];
  const details: string[] = [];
  let state: string = row.state;

  const makeObservation = (): RenewalObservation => ({
    facts: {
      seat: { sessionName: KERNEL_SEAT, logicalId: logicalId("operator.agent"), runtime, running: true },
      history,
      ownedWork: 0,
      liveState,
      backgroundJobs,
      orchestrator: null,
      now: clock,
      thresholdMinutes: 0,
    },
    backgroundEvidence,
    ...(historyProvenance !== undefined ? { historyProvenance } : {}),
    ...(selfReport !== undefined ? { selfReport } : {}),
  });

  const ports = {
    pending: (): readonly PendingRenewal[] => (state === "pending" ? [{ ...row, state }] : []),
    clock: { now: () => instantOf(clock) },
    expireDue: (at: string): void => {
      if (state === "pending" && row.expiresAt <= at) state = "expired";
    },
    observe: (): Promise<RenewalObservation | null> => Promise.resolve(makeObservation()),
    hold: (): Promise<string | null> => Promise.resolve(null),
    claim: (id: string, at: string): boolean => {
      if (id !== row.id || state !== "pending" || row.expiresAt <= at) return false;
      state = "claimed";
      return true;
    },
    handover: async (_r: PendingRenewal, beforeCutover: () => Promise<boolean>): Promise<{ ok: boolean }> => {
      if (!(await beforeCutover())) return { ok: false };
      calls.push(row.id);
      return { ok: true };
    },
    defer: (_id: string, detail: string): void => { details.push(detail); },
    failPending: (_id: string, detail: string): void => { state = "failed"; details.push(detail); },
    finish: (_id: string, nextState: "completed" | "failed", detail?: string | null): void => {
      state = nextState;
      if (detail) details.push(detail);
    },
  };

  return {
    calls,
    details,
    ports,
    sweep: new PendingRenewalSweep(ports),
    getState: (): string => state,
    setClock: (next: Date): void => { clock = next; },
    setHistory: (next: readonly AgentActivity[]): void => { history = next; },
    setHistoryProvenance: (next: ActivityHistoryProvenance | undefined): void => { historyProvenance = next; },
    setSelfReport: (next: RenewalSelfReport | undefined): void => { selfReport = next; },
    setLiveState: (next: LiveSeatState): void => { liveState = next; },
    setBackgroundEvidence: (next: RenewalObservation["backgroundEvidence"]): void => { backgroundEvidence = next; },
    setBackgroundJobs: (next: number | null): void => { backgroundJobs = next; },
    makeObservation,
  };
}

describe("workspaces-van9c: private daemon repro & round-2 F1/F2/au7ty probes", () => {
  it("fires deferred handover for kernel-shaped agy seat (resolved gen-2 after prior gen-1, SessionStart only, stale SessionStart status.json, idle pane)", async () => {
    const tmpHome = makeTempOpenrigHome();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_HOME", tmpHome.dir);
    const daemon = await createDaemon({
      dbPath: ":memory:",
      tmuxExec: (cmd) => {
        if (cmd.includes("has-session")) return Promise.resolve("");
        if (cmd.includes("capture-pane")) return Promise.resolve(REAL_AGY_IDLE_PANE);
        if (cmd.includes("pane_current_command")) return Promise.resolve("agy\n");
        return Promise.resolve("");
      },
      pluginReleaseClient: null,
    });
    try {
      const { deps, app } = daemon;
      const runner = deps.pendingRenewalRunner;
      const store = deps.pendingRenewals;
      const activity = deps.agentActivityStore;
      const structural = deps.seatStructuralActivityService;
      if (!runner || !store || !activity || !structural) throw new Error("required daemon dependencies not wired");

      const rig = deps.rigRepo.createRig("kernel");
      const node = deps.rigRepo.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
      // Prior tenure (gen-1) had a Stop hook; current tenure (gen-2) posted only SessionStart.
      const priorSession = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT, "initial", "gen-kernel-agy-1");
      forceSessionStatus(deps.sessionRegistry, priorSession.id, "exited");
      expect(activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "Stop",
        generation: "gen-kernel-agy-1",
      }).ok).toBe(true);

      const session = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT, "handover", "gen-kernel-agy-2");
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: KERNEL_SEAT });
      expect(deps.sessionRecords.currentTenureOf(node.id)?.generationUuid).toBe("gen-kernel-agy-2");

      expect(activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "SessionStart",
        generation: "gen-kernel-agy-2",
      }).ok).toBe(true);

      // Quiet kernel seat: SessionStart status.json written >10 min ago (expired, no turn ever ran).
      const staleStartMs = Date.now() - AGY_STATUS_STALE_MS - 60_000;
      writeAgySidecars(tmpHome.dir, KERNEL_SEAT, "launch-kernel-2", {
        version: 1,
        sessionName: KERNEL_SEAT,
        launchId: "launch-kernel-2",
        ready: true,
        event: "SessionStart",
        state: "busy",
        busy: true,
        updatedAt: new Date(staleStartMs).toISOString(),
        statusUpdatedAt: staleStartMs,
      }, staleStartMs);

      const polled = await structural.pollSeat(KERNEL_SEAT, undefined, "agy");
      expect(polled?.state).toBe("agent_idle");

      const nodesRes = await app.request(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
      expect(nodesRes.status).toBe(200);
      const nodesRaw: unknown = await nodesRes.json();
      const nodeList = Array.isArray(nodesRaw)
        ? (nodesRaw as { nodeId?: string; id?: string; agentActivity?: { state: string; evidenceSource: string } | null }[])
        : ((nodesRaw as { nodes?: { nodeId?: string; id?: string; agentActivity?: { state: string; evidenceSource: string } | null }[] }).nodes ?? []);
      const opNode = nodeList.find((n) => (n.nodeId ?? n.id) === node.id);
      expect(opNode?.agentActivity).toMatchObject({ state: "idle", evidenceSource: "pane_heuristic" });

      const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({
        ok: await beforeCutover(),
      }));
      runner.bind({ hold: () => Promise.resolve(null), handover });

      const reqRes = await app.request(`/api/seat/handover/${encodeURIComponent(KERNEL_SEAT)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "x0hp3 bash-guard" }),
      });
      expect(reqRes.status).toBe(202);

      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(store.list(KERNEL_SEAT)[0]?.state).toBe("pending");
      expect(detailOf(store.list(KERNEL_SEAT)[0])).toContain("idle once; waiting for a second idle sweep");

      await runner.tick();
      expect(handover).toHaveBeenCalledTimes(1);
      expect(store.list(KERNEL_SEAT)[0]).toMatchObject({ state: "completed" });
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      tmpHome.cleanup();
    }
  }, 60_000);

  it("F1 Probe 1a: refuses deferred handover when occupant generation is unresolvable (live === null) with recorded PermissionRequest on agy", async () => {
    const tmpHome = makeTempOpenrigHome();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_HOME", tmpHome.dir);
    const daemon = await createDaemon({
      dbPath: ":memory:",
      tmuxExec: (cmd) => {
        if (cmd.includes("has-session")) return Promise.resolve("");
        if (cmd.includes("capture-pane")) return Promise.resolve(REAL_AGY_IDLE_PANE);
        if (cmd.includes("pane_current_command")) return Promise.resolve("agy\n");
        return Promise.resolve("");
      },
      pluginReleaseClient: null,
    });
    try {
      const { deps, app } = daemon;
      const runner = requirePresent(deps.pendingRenewalRunner);
      const store = requirePresent(deps.pendingRenewals);
      const activity = requirePresent(deps.agentActivityStore);
      const structural = requirePresent(deps.seatStructuralActivityService);

      const rig = deps.rigRepo.createRig("kernel");
      const node = deps.rigRepo.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
      const session = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT);
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: KERNEL_SEAT });
      // Simulate pre-tenure / adopted seat where occupant_tenures has no row (live === null).
      daemon.db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(node.id);
      expect(deps.sessionRecords.currentTenureOf(node.id)).toBeNull();

      expect(activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "PermissionRequest",
        subtype: "Bash",
      }).ok).toBe(true);
      expect(activity.historyProvenance(node.id)).toBe("unresolvable");

      await structural.pollSeat(KERNEL_SEAT, undefined, "agy");
      const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
      runner.bind({ hold: () => Promise.resolve(null), handover });

      expect((await app.request(`/api/seat/handover/${encodeURIComponent(KERNEL_SEAT)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "F1 probe 1a" }),
      })).status).toBe(202);

      await runner.tick();
      await runner.tick();
      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(store.list(KERNEL_SEAT)[0]?.state).toBe("pending");
      expect(detailOf(store.list(KERNEL_SEAT)[0])).toMatch(/provenance.*unresolvable/i);
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      tmpHome.cleanup();
    }
  }, 60_000);

  it("F1 Probe 1b (agy): refuses deferred handover when an untagged (generation: null) open-turn hook is recorded on a generation-resolved agy seat", async () => {
    const tmpHome = makeTempOpenrigHome();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_HOME", tmpHome.dir);
    const daemon = await createDaemon({
      dbPath: ":memory:",
      tmuxExec: (cmd) => {
        if (cmd.includes("has-session")) return Promise.resolve("");
        if (cmd.includes("capture-pane")) return Promise.resolve(REAL_AGY_IDLE_PANE);
        if (cmd.includes("pane_current_command")) return Promise.resolve("agy\n");
        return Promise.resolve("");
      },
      pluginReleaseClient: null,
    });
    try {
      const { deps, app } = daemon;
      const runner = requirePresent(deps.pendingRenewalRunner);
      const store = requirePresent(deps.pendingRenewals);
      const activity = requirePresent(deps.agentActivityStore);
      const structural = requirePresent(deps.seatStructuralActivityService);

      const rig = deps.rigRepo.createRig("kernel");
      const node = deps.rigRepo.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
      const session = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT, "initial", "gen-agy-1b");
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: KERNEL_SEAT });

      // Untagged open-turn hook (generation: null) -> recentRecorded returns [], provenance must be unverifiable.
      expect(activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "active",
        subtype: "PreInvocation",
        generation: null,
      }).ok).toBe(true);
      expect(activity.recentRecorded(node.id)).toEqual([]);
      expect(activity.historyProvenance(node.id)).toBe("unverifiable");

      await structural.pollSeat(KERNEL_SEAT, undefined, "agy");
      const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
      runner.bind({ hold: () => Promise.resolve(null), handover });

      expect((await app.request(`/api/seat/handover/${encodeURIComponent(KERNEL_SEAT)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "F1 probe 1b" }),
      })).status).toBe(202);

      await runner.tick();
      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(store.list(KERNEL_SEAT)[0]?.state).toBe("pending");
      expect(detailOf(store.list(KERNEL_SEAT)[0])).toMatch(/provenance.*unverifiable/i);
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      tmpHome.cleanup();
    }
  }, 60_000);

  it("F2 Probe 2a (workspaces-au7ty): refuses deferred handover when agy pane shows a framed numbered selector (> 1. Allow once) with SessionStart only", async () => {
    const tmpHome = makeTempOpenrigHome();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_HOME", tmpHome.dir);
    const daemon = await createDaemon({
      dbPath: ":memory:",
      tmuxExec: (cmd) => {
        if (cmd.includes("has-session")) return Promise.resolve("");
        if (cmd.includes("capture-pane")) return Promise.resolve(AGY_NUMBERED_SELECTOR_PANE);
        if (cmd.includes("pane_current_command")) return Promise.resolve("agy\n");
        return Promise.resolve("");
      },
      pluginReleaseClient: null,
    });
    try {
      const { deps, app } = daemon;
      const runner = requirePresent(deps.pendingRenewalRunner);
      const store = requirePresent(deps.pendingRenewals);
      const activity = requirePresent(deps.agentActivityStore);
      const structural = requirePresent(deps.seatStructuralActivityService);

      const rig = deps.rigRepo.createRig("kernel");
      const node = deps.rigRepo.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
      const session = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT, "initial", "gen-agy-2a");
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: KERNEL_SEAT });

      expect(activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "SessionStart",
        generation: "gen-agy-2a",
      }).ok).toBe(true);

      const polled = await structural.pollSeat(KERNEL_SEAT, undefined, "agy");
      expect(polled).toMatchObject({ state: "attention", reason: "selection_prompt" });

      const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
      runner.bind({ hold: () => Promise.resolve(null), handover });

      expect((await app.request(`/api/seat/handover/${encodeURIComponent(KERNEL_SEAT)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "F2 probe 2a" }),
      })).status).toBe(202);

      await runner.tick();
      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(store.list(KERNEL_SEAT)[0]?.state).toBe("pending");
      expect(detailOf(store.list(KERNEL_SEAT)[0])).toContain("needs input");
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      tmpHome.cleanup();
    }
  }, 60_000);

  it("F2 Probe 2b (codex): keeps base refusal when codex seat has only SessionStart and an empty composer pane", async () => {
    const tmpHome = makeTempOpenrigHome();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_HOME", tmpHome.dir);
    const codexSeat = sessionName("build-impl2@openrig");
    const daemon = await createDaemon({
      dbPath: ":memory:",
      tmuxExec: (cmd) => {
        if (cmd.includes("has-session")) return Promise.resolve("");
        if (cmd.includes("capture-pane")) return Promise.resolve(CODEX_EMPTY_COMPOSER_PANE);
        if (cmd.includes("pane_current_command")) return Promise.resolve("codex\n");
        return Promise.resolve("");
      },
      pluginReleaseClient: null,
    });
    try {
      const { deps, app } = daemon;
      const runner = requirePresent(deps.pendingRenewalRunner);
      const store = requirePresent(deps.pendingRenewals);
      const activity = requirePresent(deps.agentActivityStore);
      const structural = requirePresent(deps.seatStructuralActivityService);

      const rig = deps.rigRepo.createRig("openrig");
      const node = deps.rigRepo.addNode(rig.id, logicalId("build.impl2"), { runtime: "codex" });
      const session = deps.sessionRegistry.registerSession(node.id, codexSeat, "initial", "gen-codex-2b");
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: codexSeat });

      expect(activity.recordHookEvent({
        runtime: "codex",
        sessionName: codexSeat,
        nodeId: node.id,
        hookEvent: "SessionStart",
        generation: "gen-codex-2b",
      }).ok).toBe(true);

      const polled = await structural.pollSeat(codexSeat, undefined, "codex");
      expect(polled?.state).toBe("agent_idle");

      const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
      runner.bind({ hold: () => Promise.resolve(null), handover });

      expect((await app.request(`/api/seat/handover/${encodeURIComponent(codexSeat)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "F2 probe 2b" }),
      })).status).toBe(202);

      await runner.tick();
      await runner.tick();
      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(store.list(codexSeat)[0]?.state).toBe("pending");
      expect(detailOf(store.list(codexSeat)[0])).toContain("no idle spell on record yet");
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      tmpHome.cleanup();
    }
  }, 60_000);

  it("F2 agy self-report (status.json): refuses when status.json reports PreInvocation busy (even if HTTP hook POST failed open), then fires once status.json reports idle", async () => {
    const tmpHome = makeTempOpenrigHome();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_HOME", tmpHome.dir);
    const daemon = await createDaemon({
      dbPath: ":memory:",
      tmuxExec: (cmd) => {
        if (cmd.includes("has-session")) return Promise.resolve("");
        if (cmd.includes("capture-pane")) return Promise.resolve(REAL_AGY_IDLE_PANE);
        if (cmd.includes("pane_current_command")) return Promise.resolve("agy\n");
        return Promise.resolve("");
      },
      pluginReleaseClient: null,
    });
    try {
      const { deps, app } = daemon;
      const runner = requirePresent(deps.pendingRenewalRunner);
      const store = requirePresent(deps.pendingRenewals);
      const activity = requirePresent(deps.agentActivityStore);
      const structural = requirePresent(deps.seatStructuralActivityService);

      const rig = deps.rigRepo.createRig("kernel");
      const node = deps.rigRepo.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
      const session = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT, "initial", "gen-agy-sr");
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: KERNEL_SEAT });
      expect(activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "SessionStart",
        generation: "gen-agy-sr",
      }).ok).toBe(true);

      const nowMs = Date.now();
      writeAgySidecars(tmpHome.dir, KERNEL_SEAT, "launch-sr-1", {
        version: 1,
        sessionName: KERNEL_SEAT,
        launchId: "launch-sr-1",
        ready: true,
        event: "PreInvocation",
        state: "busy",
        busy: true,
        updatedAt: new Date(nowMs).toISOString(),
        statusUpdatedAt: nowMs,
      }, nowMs);

      await structural.pollSeat(KERNEL_SEAT, undefined, "agy");
      const handover = vi.fn(async (_row: PendingRenewal, beforeCutover: () => Promise<boolean>) => ({ ok: await beforeCutover() }));
      runner.bind({ hold: () => Promise.resolve(null), handover });

      expect((await app.request(`/api/seat/handover/${encodeURIComponent(KERNEL_SEAT)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "F2 status.json busy" }),
      })).status).toBe(202);

      await runner.tick();
      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(detailOf(store.list(KERNEL_SEAT)[0])).toMatch(/self-report.*busy/i);

      // Once Stop updates status.json to idle (even without daemon HTTP POST), two consecutive idle sweeps execute.
      const idleMs = Date.now();
      writeAgySidecars(tmpHome.dir, KERNEL_SEAT, "launch-sr-1", {
        version: 1,
        sessionName: KERNEL_SEAT,
        launchId: "launch-sr-1",
        ready: true,
        event: "Stop",
        state: "idle",
        busy: false,
        updatedAt: new Date(idleMs).toISOString(),
        statusUpdatedAt: idleMs,
      }, nowMs);

      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      await runner.tick();
      expect(handover).toHaveBeenCalledTimes(1);
      expect(store.list(KERNEL_SEAT)[0]).toMatchObject({ state: "completed" });
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      tmpHome.cleanup();
    }
  }, 60_000);
});

describe("workspaces-van9c: AgentActivityStore.historyProvenance degradation pins (F1)", () => {
  function setupStore(opts: {
    resolveOccupantGeneration?: ((nodeId: ReturnType<typeof composeRigRepository>["repository"]["addNode"] extends (...args: never[]) => infer R ? R extends { id: infer I } ? I : never : never) => string | null) | undefined;
    isRegisteredOccupantGeneration?: ((nodeId: ReturnType<typeof composeRigRepository>["repository"]["addNode"] extends (...args: never[]) => infer R ? R extends { id: infer I } ? I : never : never, gen: string) => boolean) | undefined;
  } = {}) {
    const db = createFullTestDb();
    const composed = composeRigRepository(db);
    const rig = composed.repository.createRig("prov-rig");
    const node = composed.repository.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
      eventBus,
      ...("resolveOccupantGeneration" in opts
        ? (opts.resolveOccupantGeneration ? { resolveOccupantGeneration: opts.resolveOccupantGeneration } : {})
        : { resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null }),
      ...("isRegisteredOccupantGeneration" in opts
        ? (opts.isRegisteredOccupantGeneration ? { isRegisteredOccupantGeneration: opts.isRegisteredOccupantGeneration } : {})
        : { isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen) }),
    });
    return { db, node, sessionRegistry, store };
  }

  it("reports unresolvable when no resolver is injected or live generation is null", () => {
    const noResolver = setupStore({ resolveOccupantGeneration: undefined });
    try {
      expect(noResolver.store.historyProvenance(noResolver.node.id)).toBe("unresolvable");
    } finally {
      noResolver.db.close();
    }

    const nullLive = setupStore({ resolveOccupantGeneration: () => null });
    try {
      expect(nullLive.store.historyProvenance(nullLive.node.id)).toBe("unresolvable");
    } finally {
      nullLive.db.close();
    }
  });

  it("reports resolver_error (and recentRecorded returns []) when resolveOccupantGeneration or isRegisteredOccupantGeneration throws", () => {
    const throwingLive = setupStore({
      resolveOccupantGeneration: () => { throw new Error("sqlite busy"); },
    });
    try {
      expect(throwingLive.store.recentRecorded(throwingLive.node.id)).toEqual([]);
      expect(throwingLive.store.historyProvenance(throwingLive.node.id)).toBe("resolver_error");
    } finally {
      throwingLive.db.close();
    }

    const throwingReg = setupStore({
      resolveOccupantGeneration: () => "gen-live",
      isRegisteredOccupantGeneration: () => { throw new Error("tenure ledger error"); },
    });
    try {
      throwingReg.sessionRegistry.registerSession(throwingReg.node.id, KERNEL_SEAT, "initial", "gen-live");
      throwingReg.store.recordHookEvent({ runtime: "agy", sessionName: KERNEL_SEAT, nodeId: throwingReg.node.id, hookEvent: "Stop", generation: "gen-other" });
      expect(throwingReg.store.historyProvenance(throwingReg.node.id)).toBe("resolver_error");
    } finally {
      throwingReg.db.close();
    }
  });

  it("reports unverifiable for untagged (generation: null) hooks and corrupt payloads", () => {
    const ctx = setupStore();
    try {
      ctx.sessionRegistry.registerSession(ctx.node.id, KERNEL_SEAT, "initial", "gen-live-1");
      expect(ctx.store.historyProvenance(ctx.node.id)).toBe("resolved");

      ctx.store.recordHookEvent({ runtime: "agy", sessionName: KERNEL_SEAT, nodeId: ctx.node.id, hookEvent: "active", subtype: "PreInvocation", generation: null });
      expect(ctx.store.historyProvenance(ctx.node.id)).toBe("unverifiable");
    } finally {
      ctx.db.close();
    }

    const corrupt = setupStore();
    try {
      corrupt.sessionRegistry.registerSession(corrupt.node.id, KERNEL_SEAT, "initial", "gen-live-2");
      corrupt.db.prepare(
        `INSERT INTO events (rig_id, node_id, type, payload)
         VALUES ((SELECT rig_id FROM nodes WHERE id = ?), ?, 'agent.activity', '{not-json')`,
      ).run(corrupt.node.id, corrupt.node.id);
      expect(corrupt.store.historyProvenance(corrupt.node.id)).toBe("unverifiable");
    } finally {
      corrupt.db.close();
    }
  });

  it("reports unresolvable for an unregistered generation, generation_mismatch when only prior registered tenure posted hooks, and resolved once current tenure posts SessionStart", () => {
    const ctx = setupStore();
    try {
      const s1 = ctx.sessionRegistry.registerSession(ctx.node.id, KERNEL_SEAT, "initial", "gen-prior-1");
      forceSessionStatus(ctx.sessionRegistry, s1.id, "exited");
      ctx.store.recordHookEvent({ runtime: "agy", sessionName: KERNEL_SEAT, nodeId: ctx.node.id, hookEvent: "Stop", generation: "gen-prior-1" });

      ctx.sessionRegistry.registerSession(ctx.node.id, KERNEL_SEAT, "handover", "gen-current-2");
      expect(ctx.store.historyProvenance(ctx.node.id)).toBe("generation_mismatch");

      // Current tenure posts SessionStart -> older prior-tenure hook no longer degrades provenance.
      ctx.store.recordHookEvent({ runtime: "agy", sessionName: KERNEL_SEAT, nodeId: ctx.node.id, hookEvent: "SessionStart", generation: "gen-current-2" });
      expect(ctx.store.historyProvenance(ctx.node.id)).toBe("resolved");

      // Unregistered foreign generation arriving after current SessionStart degrades to unresolvable.
      ctx.store.recordHookEvent({ runtime: "agy", sessionName: KERNEL_SEAT, nodeId: ctx.node.id, hookEvent: "active", subtype: "PreInvocation", generation: "gen-unregistered-rogue" });
      expect(ctx.store.historyProvenance(ctx.node.id)).toBe("unresolvable");
    } finally {
      ctx.db.close();
    }
  });
});

describe("workspaces-van9c + workspaces-au7ty: agy numbered selector & self-report classifiers", () => {
  it("classifies single-line and multi-line framed agy numbered selectors as attention/selection_prompt (never idle or prompt_draft)", () => {
    for (const pane of [AGY_NUMBERED_SELECTOR_PANE, AGY_MULTILINE_SELECTOR_PANE]) {
      expect(parseAgyPaneComposer(pane)).toBeNull();
      expect(classifyAgyPaneActivity(pane)).toMatchObject({
        state: "attention",
        reason: "selection_prompt",
        evidence: "> 1. Allow once",
      });
    }
    expect(classifyAgyPaneActivity(REAL_AGY_IDLE_PANE)).toMatchObject({
      state: "agent_idle",
      reason: "idle_status_bar",
    });
  });

  it("classifies agy status.json self-report accurately across absent, idle, fresh/stale busy, error, and corrupt files", () => {
    const nowMs = BASE_NOW.getTime();
    const launch: AgyLaunchState = buildAgyLaunchState("launch-1", KERNEL_SEAT, nowMs - 1_000);
    const makeStatus = (overrides: Partial<AgyStatusState>): AgyStatusState => ({
      version: 1,
      sessionName: KERNEL_SEAT,
      launchId: "launch-1",
      ready: true,
      conversationId: null,
      transcriptPath: null,
      modelName: null,
      updatedAt: new Date(nowMs - 1_000).toISOString(),
      statusUpdatedAt: nowMs - 1_000,
      ...overrides,
    });

    expect(classifyAgySelfReport({ state: null, launch, sessionName: KERNEL_SEAT, nowMs })).toBe("absent");
    expect(classifyAgySelfReport({ state: makeStatus({ pending: true, ready: false }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("absent");
    expect(classifyAgySelfReport({ state: makeStatus({ event: "Stop", state: "idle", busy: false }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("idle");
    expect(classifyAgySelfReport({ state: makeStatus({ event: "PreInvocation", state: "busy", busy: true }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("busy");
    expect(classifyAgySelfReport({ state: makeStatus({ event: "PostInvocation", state: "busy", busy: true, statusUpdatedAt: nowMs - AGY_STATUS_STALE_MS - 60_000 }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("busy");
    expect(classifyAgySelfReport({ state: makeStatus({ event: "SessionStart", state: "busy", busy: true }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("busy");
    expect(classifyAgySelfReport({ state: makeStatus({ event: "SessionStart", state: "busy", busy: true, statusUpdatedAt: nowMs - AGY_STATUS_STALE_MS - 60_000 }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("absent");
    expect(classifyAgySelfReport({ state: makeStatus({ event: "Stop", state: "error", busy: false }), launch, sessionName: KERNEL_SEAT, nowMs })).toBe("error");

    const tmpHome = makeTempOpenrigHome();
    try {
      expect(readAgySelfReportForRenewal(tmpHome.dir, KERNEL_SEAT, nowMs)).toBe("absent");
      writeAgySidecars(tmpHome.dir, KERNEL_SEAT, "launch-1", "{not-json", nowMs);
      expect(readAgySelfReportForRenewal(tmpHome.dir, KERNEL_SEAT, nowMs)).toBe("unreadable");
    } finally {
      tmpHome.cleanup();
    }
  });
});

describe("workspaces-van9c: renewalWaitReason and PendingRenewalSweep pins (F1 provenance, F2 runtime scope & agy self-report)", () => {
  it("allows an idle agy seat with resolved provenance and empty or SessionStart-only history on its second consecutive idle sweep, resetting if work intervenes", async () => {
    const f = unitFixture({
      runtime: "agy",
      history: [hookActivity("SessionStart", "unknown", 0)],
      historyProvenance: "resolved",
      selfReport: "absent",
      backgroundEvidence: "unsupported",
    });
    expect(renewalWaitReason(f.makeObservation())).toBeNull();

    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details[0]).toContain("idle once; waiting for a second idle sweep");

    // Work intervenes -> resets consecutive idle count.
    f.setLiveState("working");
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);

    f.setLiveState("idle");
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    f.setClock(new Date(BASE_NOW.getTime() + 120_000));
    await f.sweep.sweep();
    expect(f.calls).toEqual(["7f8d3906"]);
    expect(f.getState()).toBe("completed");
  });

  it.each(["claude-code", "codex", "pi"] as const)(
    "F2 scope ruling: keeps exact base refusal ('no idle spell on record yet') for %s when no idle spell is on record even with resolved provenance",
    async (runtime) => {
      const f = unitFixture({
        runtime,
        history: [hookActivity("SessionStart", "unknown", 0, { runtime })],
        historyProvenance: "resolved",
        backgroundEvidence: runtime === "claude-code" ? "observed" : "unsupported",
        backgroundJobs: runtime === "claude-code" ? 0 : null,
      });
      expect(renewalWaitReason(f.makeObservation())).toBe("no idle spell on record yet");

      await f.sweep.sweep();
      await f.sweep.sweep();
      expect(f.calls).toEqual([]);
      expect(f.getState()).toBe("pending");
      expect(f.details.at(-1)).toContain("no idle spell on record yet");
    },
  );

  it.each(["unresolvable", "unverifiable", "generation_mismatch", "resolver_error"] as const)(
    "F1 provenance ruling: fails closed when historyProvenance is %s (even on agy with empty history or recorded Stop)",
    async (provenance) => {
      const empty = unitFixture({ runtime: "agy", history: [], historyProvenance: provenance, backgroundEvidence: "unsupported" });
      expect(renewalWaitReason(empty.makeObservation())).toMatch(/provenance/i);
      await empty.sweep.sweep();
      await empty.sweep.sweep();
      expect(empty.calls).toEqual([]);

      const withStop = unitFixture({
        runtime: "claude-code",
        history: [hookActivity("Stop", "idle", 1_000, { runtime: "claude-code" })],
        historyProvenance: provenance,
        backgroundEvidence: "observed",
        backgroundJobs: 0,
      });
      expect(renewalWaitReason(withStop.makeObservation())).toMatch(/provenance/i);
    },
  );

  it("F1 fail-closed default: refuses agy with empty history when historyProvenance is omitted (undefined)", () => {
    const f = unitFixture({ runtime: "agy", history: [], historyProvenance: undefined, backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toBe("no idle spell on record yet");
  });

  it.each(["busy", "error", "unreadable"] as const)(
    "F2 agy self-report ruling: refuses agy handover when selfReport is %s",
    async (selfReport) => {
      const f = unitFixture({
        runtime: "agy",
        history: [hookActivity("SessionStart", "unknown", 0)],
        historyProvenance: "resolved",
        selfReport,
        backgroundEvidence: "unsupported",
      });
      expect(renewalWaitReason(f.makeObservation())).toMatch(/self-report/i);
      await f.sweep.sweep();
      await f.sweep.sweep();
      expect(f.calls).toEqual([]);
    },
  );

  it.each([
    ["active/PreInvocation (agy)", [hookActivity("active", "running", 1_000, { rawSubtype: "PreInvocation" })]],
    ["UserPromptSubmit (claude)", [hookActivity("UserPromptSubmit", "running", 1_000, { runtime: "claude-code" })]],
    ["PreToolUse after Stop", [
      hookActivity("PreToolUse", "running", 2_000, { rawSubtype: "Bash", runtime: "claude-code" }),
      hookActivity("Stop", "idle", 1_000, { runtime: "claude-code" }),
    ]],
  ])("refuses to hand over when recorded history has an open turn (%s) even if liveState reads idle", async (_label, openTurnHistory) => {
    const f = unitFixture({ runtime: "agy", history: openTurnHistory, historyProvenance: "resolved", liveState: "idle", backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toMatch(/open turn/i);

    await f.sweep.sweep();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
  });

  it.each([
    ["PermissionRequest", [hookActivity("PermissionRequest", "needs_input", 1_000, { rawSubtype: "Bash", runtime: "claude-code" })]],
    ["Notification/permission_prompt", [hookActivity("Notification", "needs_input", 1_000, { rawSubtype: "permission_prompt", runtime: "claude-code" })]],
  ])("refuses to hand over when recorded history has an open prompt (%s) even if liveState reads idle", async (_label, promptHistory) => {
    const f = unitFixture({ runtime: "claude-code", history: promptHistory, historyProvenance: "resolved", liveState: "idle", backgroundEvidence: "observed", backgroundJobs: 0 });
    expect(renewalWaitReason(f.makeObservation())).toMatch(/prompt.*open|waiting on a person/i);

    await f.sweep.sweep();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
  });

  it.each([
    ["SessionEnd", [hookActivity("SessionEnd", "idle", 1_000, { runtime: "claude-code" })]],
    ["Stop/pi_exited", [hookActivity("Stop", "idle", 1_000, { rawSubtype: "pi_exited", runtime: "pi" })]],
  ])("refuses to hand over when latest recorded hook reported exit (%s)", async (_label, exitHistory) => {
    const f = unitFixture({ runtime: "pi", history: exitHistory, historyProvenance: "resolved", liveState: "idle", backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toMatch(/exit/i);

    await f.sweep.sweep();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
  });

  it("respects async ordering: a late-arriving PostToolUse stamped before Stop does not block idle", () => {
    const f = unitFixture({
      runtime: "claude-code",
      history: [
        hookActivity("PostToolUse", "running", 1_000, { rawSubtype: "Bash", runtime: "claude-code" }),
        hookActivity("Stop", "idle", 2_000, { runtime: "claude-code" }),
      ],
      historyProvenance: "resolved",
      liveState: "idle",
      backgroundEvidence: "observed",
      backgroundJobs: 0,
    });
    expect(renewalWaitReason(f.makeObservation())).toBeNull();
  });

  it("still refuses when liveState is unknown and history is empty", async () => {
    const f = unitFixture({ runtime: "agy", history: [], historyProvenance: "resolved", liveState: "unknown", backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toBe("the seat's live state is unknown");

    await f.sweep.sweep();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
  });

  it("aborts cutover inside beforeCutover if an open turn hook arrives or provenance degrades or selfReport turns busy before the final check", async () => {
    for (const [label, mutate, expected] of [
      ["open turn", (f: ReturnType<typeof unitFixture>) => { f.setHistory([hookActivity("active", "running", 5_000, { rawSubtype: "PreInvocation" })]); }, /final check:.*open turn/i],
      ["provenance degrades", (f: ReturnType<typeof unitFixture>) => { f.setHistoryProvenance("unverifiable"); }, /final check:.*provenance/i],
      ["selfReport busy", (f: ReturnType<typeof unitFixture>) => { f.setSelfReport("busy"); }, /final check:.*self-report/i],
    ] as const) {
      const f = unitFixture({ runtime: "agy", history: [], historyProvenance: "resolved", selfReport: "idle", liveState: "idle", backgroundEvidence: "unsupported" });
      await f.sweep.sweep();
      expect(f.calls, label).toEqual([]);
      f.ports.handover = async (_r, beforeCutover) => {
        mutate(f);
        return { ok: await beforeCutover() };
      };
      await f.sweep.sweep();
      expect(f.calls, label).toEqual([]);
      expect(f.getState(), label).toBe("pending");
      expect(f.details.at(-1), label).toMatch(expected);
    }
  });

  it("aborts single-sweep observed cutover inside beforeCutover if its recorded idle spell disappears before final check", async () => {
    const f = unitFixture({
      runtime: "claude-code",
      history: [hookActivity("Stop", "idle", 1_000, { runtime: "claude-code" })],
      historyProvenance: "resolved",
      liveState: "idle",
      backgroundEvidence: "observed",
      backgroundJobs: 0,
    });
    f.ports.handover = async (_r, beforeCutover) => {
      f.setHistory([]);
      return { ok: await beforeCutover() };
    };
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details.at(-1)).toMatch(/final check:.*no idle spell/i);
  });
});
