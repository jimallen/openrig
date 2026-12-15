// workspaces-van9c: a deferred handover (`rig seat handover --when-idle`) must fire once a running,
// ready seat is confirmed idle (matching what `rig ps` reports), even when no `Stop` hook is on record
// yet in the current occupant generation (e.g. a kernel `agy` seat sitting at an empty prompt after
// boot/resume with zero hooks or only `SessionStart`), while still refusing when recorded history shows
// an open turn, a waiting prompt, or an exited runner.
import { describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import {
  PendingRenewalSweep,
  renewalWaitReason,
  type PendingRenewal,
  type RenewalObservation,
} from "../src/domain/seat-pending-renewal.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import type { LiveSeatState } from "../src/domain/idle-seat-alert.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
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

const KERNEL_SEAT = sessionName("operator-agent@kernel");
const BASE_NOW = new Date("2026-12-15T22:00:00.000Z");

function detailOf(row: PendingRenewal | undefined): string {
  return row && "detail" in row && typeof row.detail === "string" ? row.detail : "";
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
  });

  const ports = {
    pending: (): readonly PendingRenewal[] => (state === "pending" ? [{ ...row, state }] : []),
    now: (): Date => clock,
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
    setLiveState: (next: LiveSeatState): void => { liveState = next; },
    setBackgroundEvidence: (next: RenewalObservation["backgroundEvidence"]): void => { backgroundEvidence = next; },
    setBackgroundJobs: (next: number | null): void => { backgroundJobs = next; },
    makeObservation,
  };
}

describe("workspaces-van9c: private daemon repro — kernel agy seat idle in rig ps fires --when-idle without Stop hook", () => {
  it("fires deferred handover for operator-agent@kernel (agy) sitting at an empty prompt with only SessionStart recorded", async () => {
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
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
      if (!runner || !store || !activity || !structural) {
        throw new Error("required daemon dependencies not wired");
      }

      const rig = deps.rigRepo.createRig("kernel");
      const node = deps.rigRepo.addNode(rig.id, logicalId("operator.agent"), { runtime: "agy" });
      const session = deps.sessionRegistry.registerSession(node.id, KERNEL_SEAT);
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      daemon.db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
      seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: KERNEL_SEAT });
      const liveGen = deps.sessionRecords.currentTenureOf(node.id)?.generationUuid ?? "gen-kernel-agy-1";
      if (!deps.sessionRecords.currentTenureOf(node.id)) {
        daemon.db.prepare(
          `INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
           VALUES (?, ?, 1, ?, 'launch', ?)`,
        ).run("tenure-van9c", node.id, liveGen, new Date().toISOString());
      }

      // Seat booted / resumed and posted only SessionStart (no Stop hook yet in this occupant generation),
      // while its live agy pane shows the empty idle prompt.
      const recorded = activity.recordHookEvent({
        runtime: "agy",
        sessionName: KERNEL_SEAT,
        nodeId: node.id,
        hookEvent: "SessionStart",
        generation: liveGen,
      });
      expect(recorded.ok).toBe(true);

      // Populate SeatStructuralActivityService via a real poll of the idle agy pane (no mocks).
      const polled = await structural.pollSeat(KERNEL_SEAT, undefined, "agy");
      expect(polled?.state).toBe("agent_idle");

      // Confirm what `rig ps` reads (`GET /api/rigs/<id>/nodes`) reports the seat idle.
      const nodesRes = await app.request(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
      expect(nodesRes.status).toBe(200);
      const nodesRaw: unknown = await nodesRes.json();
      const nodeList = Array.isArray(nodesRaw)
        ? (nodesRaw as { nodeId?: string; id?: string; agentActivity?: { state: string; evidenceSource: string } | null }[])
        : ((nodesRaw as { nodes?: { nodeId?: string; id?: string; agentActivity?: { state: string; evidenceSource: string } | null }[] }).nodes ?? []);
      const opNode = nodeList.find((n) => (n.nodeId ?? n.id) === node.id);
      expect(opNode?.agentActivity).toMatchObject({
        state: "idle",
        evidenceSource: "pane_heuristic",
      });

      // Request deferred handover (--when-idle --source rebuild) and tick twice.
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

      // First idle sweep confirms idle once (agy background jobs cannot be observed).
      await runner.tick();
      expect(handover).not.toHaveBeenCalled();
      expect(store.list(KERNEL_SEAT)[0]?.state).toBe("pending");
      expect(detailOf(store.list(KERNEL_SEAT)[0])).toContain("idle once; waiting for a second idle sweep");

      // Second consecutive idle sweep executes the handover once and marks it completed.
      await runner.tick();
      expect(handover).toHaveBeenCalledTimes(1);
      expect(store.list(KERNEL_SEAT)[0]).toMatchObject({ state: "completed" });
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

describe("workspaces-van9c: renewalWaitReason and PendingRenewalSweep history-boundary pins", () => {
  it("allows an idle agy seat with empty history to execute on its second consecutive idle sweep", async () => {
    const f = unitFixture({ runtime: "agy", history: [], backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toBeNull();

    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details[0]).toContain("idle once; waiting for a second idle sweep");

    f.setClock(new Date(BASE_NOW.getTime() + 120_000));
    await f.sweep.sweep();
    expect(f.calls).toEqual(["7f8d3906"]);
    expect(f.getState()).toBe("completed");
  });

  it("allows an idle agy seat with only SessionStart in history to execute on its second consecutive idle sweep", async () => {
    const f = unitFixture({
      runtime: "agy",
      history: [hookActivity("SessionStart", "unknown", 0)],
      backgroundEvidence: "unsupported",
    });
    expect(renewalWaitReason(f.makeObservation())).toBeNull();

    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    await f.sweep.sweep();
    expect(f.calls).toEqual(["7f8d3906"]);
    expect(f.getState()).toBe("completed");
  });

  it("requires two consecutive idle sweeps when backgroundEvidence is observed (claude-code) but no idle spell is on record yet, and resets if work starts", async () => {
    const f = unitFixture({
      runtime: "claude-code",
      history: [],
      backgroundEvidence: "observed",
      backgroundJobs: 0,
    });
    expect(renewalWaitReason(f.makeObservation())).toBeNull();

    // Sweep 1 defers because no idle spell is on record yet.
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details[0]).toContain("idle once; waiting for a second idle sweep (no idle spell on record yet)");

    // Seat becomes working in between -> consecutive counter resets.
    f.setLiveState("working");
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);

    // Next idle sweep must wait again before firing on the following sweep.
    f.setLiveState("idle");
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    await f.sweep.sweep();
    expect(f.calls).toEqual(["7f8d3906"]);
    expect(f.getState()).toBe("completed");
  });

  it.each([
    ["active/PreInvocation (agy)", [hookActivity("active", "running", 1_000, { rawSubtype: "PreInvocation" })]],
    ["UserPromptSubmit (claude)", [hookActivity("UserPromptSubmit", "running", 1_000, { runtime: "claude-code" })]],
    ["PreToolUse after Stop", [
      hookActivity("PreToolUse", "running", 2_000, { rawSubtype: "Bash", runtime: "claude-code" }),
      hookActivity("Stop", "idle", 1_000, { runtime: "claude-code" }),
    ]],
  ])("refuses to hand over when recorded history has an open turn (%s) even if liveState reads idle", async (_label, openTurnHistory) => {
    const f = unitFixture({ runtime: "agy", history: openTurnHistory, liveState: "idle", backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toMatch(/open turn/i);

    await f.sweep.sweep();
    await f.sweep.sweep();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details.at(-1)).toMatch(/open turn/i);
  });

  it.each([
    ["PermissionRequest", [hookActivity("PermissionRequest", "needs_input", 1_000, { rawSubtype: "Bash", runtime: "claude-code" })]],
    ["Notification/permission_prompt", [hookActivity("Notification", "needs_input", 1_000, { rawSubtype: "permission_prompt", runtime: "claude-code" })]],
  ])("refuses to hand over when recorded history has an open prompt (%s) even if liveState reads idle", async (_label, promptHistory) => {
    const f = unitFixture({ runtime: "claude-code", history: promptHistory, liveState: "idle", backgroundEvidence: "observed", backgroundJobs: 0 });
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
    const f = unitFixture({ runtime: "pi", history: exitHistory, liveState: "idle", backgroundEvidence: "unsupported" });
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
        // Arrived newest (index 0), but its eventAt is BEFORE the synchronous Stop (index 1).
        hookActivity("PostToolUse", "running", 1_000, { rawSubtype: "Bash", runtime: "claude-code" }),
        hookActivity("Stop", "idle", 2_000, { runtime: "claude-code" }),
      ],
      liveState: "idle",
      backgroundEvidence: "observed",
      backgroundJobs: 0,
    });
    expect(renewalWaitReason(f.makeObservation())).toBeNull();
  });

  it("still refuses when liveState is unknown and history is empty", async () => {
    const f = unitFixture({ runtime: "agy", history: [], liveState: "unknown", backgroundEvidence: "unsupported" });
    expect(renewalWaitReason(f.makeObservation())).toBe("the seat's live state is unknown");

    await f.sweep.sweep();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
  });

  it("aborts cutover inside beforeCutover if an open turn hook arrives before the final check", async () => {
    const f = unitFixture({ runtime: "agy", history: [], liveState: "idle", backgroundEvidence: "unsupported" });
    await f.sweep.sweep(); // sweep 1 -> idle once
    expect(f.calls).toEqual([]);

    f.ports.handover = async (_r, beforeCutover) => {
      // A turn starts right before the final check inside the lifecycle lease.
      f.setHistory([hookActivity("active", "running", 5_000, { rawSubtype: "PreInvocation" })]);
      return { ok: await beforeCutover() };
    };
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details.at(-1)).toMatch(/final check:.*open turn/i);
  });

  it("aborts single-sweep observed cutover inside beforeCutover if its recorded idle spell disappears before final check", async () => {
    const f = unitFixture({
      runtime: "claude-code",
      history: [hookActivity("Stop", "idle", 1_000, { runtime: "claude-code" })],
      liveState: "idle",
      backgroundEvidence: "observed",
      backgroundJobs: 0,
    });
    f.ports.handover = async (_r, beforeCutover) => {
      // Occupant changed before cutover: no idle spell on record for the new generation.
      f.setHistory([]);
      return { ok: await beforeCutover() };
    };
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.getState()).toBe("pending");
    expect(f.details.at(-1)).toMatch(/final check:.*no idle spell/i);
  });
});
