import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { labelForTmuxSend } from "../src/domain/outbox-handler.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { CLAUDE_RESUME_ROTATION_COLUMNS, SessionRegistry, claudeResumeRotation } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { observeClaudeDelivery, verifyClaudePaneProcess } from "../src/domain/native-process-lineage.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteGuardNodeTargets } from "../src/adapters/sqlite-guard-node-targets.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { processStart } from "./helpers/process-start-stamp.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const original = "00000000-0000-4000-8000-000000000596";
const rotated = "00000000-0000-4000-8000-000000000597";
const third = "00000000-0000-4000-8000-000000000598";
const name = "test-c@rotation";
const screen = "─────────\n❯\u00a0\n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n";

type Mode = "unchanged" | "rotation" | "duplicate-hook" | "delayed-hook" | "shim"
  | "unknown" | "foreign-runtime" | "changed-process" | "changed-occupant"
  | "changed-pane" | "changed-after-paste" | "stale-hook-foreign-runtime"
  | "N1-settings-before" | "settings-after" | "plain-wrong-token" | "lone-wrong-shim"
  | "delayed-rotated-hook" | "probe-refresh"
  | SourcedMode;
// #1077 — the hook also reports SessionStart's source and the seat's occupant generation.
// It also forwards OPENRIG_RESUME_LAUNCH, which only the command OpenRig sent carries.
const sourcedModes = ["resume-rotation", "resume-then-clear", "clear-sourced", "startup-sourced",
  "compact-sourced", "resume-stale-generation", "resume-no-source",
  "resume-no-marker", "resume-other-marker", "resume-after-launch-hook", "resume-clear-resume",
  "resume-child-missed-parent", "resume-in-process-missed-first"] as const;
type SourcedMode = typeof sourcedModes[number];
const tokenOnlyModes = ["N1-settings-before", "settings-after", "plain-wrong-token", "lone-wrong-shim"] as const;

// The hook, SQLite registry and transport are real. Only process/tmux observations
// and writes are substituted: this does not claim to execute native Claude /clear.
async function sendAfterHook(mode: Mode, consumer: "send" | "wake" | "handoff" = "send") {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("rotation");
    const node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code" });
    const session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    // OpenRig launched this seat with `--resume original`.
    registry.recordResumeLaunch(session.id, original);
    // ... and observed the process it started (102 below) right after the launch.
    registry.recordResumeLaunchProcess(session.id, original, { pid: 102, startedAt: processStart("Sat Oct  3 01:00:00 2026") });
    const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    const app = new Hono();
    // The process table while a SessionStart hook runs: the pane's launched Claude (102) ran the
    // relay through a shell (110 -> 111); a `claude -p --resume` its Bash tool started (120, own
    // process group) ran its own relay (121 -> 122), inheriting the launch environment.
    // The same processes the delivery checks below observe (102 keeps its start time).
    const hookStartedAt = "Sat Oct  3 01:00:00 2026";
    const hookRows: NativeProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt: hookStartedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /fixture/launch", startedAt: hookStartedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude --resume ${original}`, startedAt: hookStartedAt },
      { pid: 110, ppid: 102, pgid: 110, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt: hookStartedAt },
      { pid: 111, ppid: 110, pgid: 110, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt: hookStartedAt },
      { pid: 115, ppid: 102, pgid: 115, tpgid: 101, executableName: "bash", command: "/bin/bash -c claude -p --resume", startedAt: hookStartedAt },
      { pid: 120, ppid: 115, pgid: 115, tpgid: 101, executableName: "claude", command: `/opt/claude -p --resume ${original}`, startedAt: hookStartedAt },
      { pid: 121, ppid: 120, pgid: 115, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt: hookStartedAt },
      { pid: 122, ppid: 121, pgid: 115, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt: hookStartedAt },
    ];
    app.use("*", sessionRecordsContext(new SqliteSessionRecords(db)));
    app.use("*", async (c, next) => {
      setContextValue(c, "tmuxAdapter", { getPanePid: () => Promise.resolve(100) });
      setContextValue(c, "listProcesses", () => hookRows);
      setContextValue(c, "agentActivityStore", store);
      setContextValue(c, "activityHookToken", "fixture");
      setContextValue(c, "sessionRegistry", registry);
      setContextValue(c, "eventBus", eventBus);
      await next();
    });
    app.route("/api/activity", activityRoutes);
    const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
    const hook = async (token: string, occurredAt?: string, evidence: { source?: string | undefined; generation?: string; resumeLaunch?: string | undefined; hookPid?: number; resumeLaunchFirst?: boolean } = {}, persisted = true) => {
      const response = await app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
        body: JSON.stringify({ eventFamily: "session_identity", sessionName: name, runtime: "claude-code", sessionId: token, occurredAt, hookPid: 111, ...evidence }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ tokenPersisted: persisted });
    };
    await hook(original);
    // These mismatched fixtures never rotate: even an initial hook is not proof
    // of a later conversation transition. Their ordinary delivery is unverified.
    const tokenOnly = tokenOnlyModes.some(value => value === mode) || mode === "probe-refresh";
    const sourced = sourcedModes.some(value => value === mode);
    if (sourced) {
      const source = mode === "clear-sourced" ? "clear" : mode === "startup-sourced" ? "startup"
        : mode === "compact-sourced" ? "compact" : mode === "resume-no-source" ? undefined : "resume";
      // A Claude started by hand in the pane carries no marker; a stale one names another launch.
      const resumeLaunch = mode === "resume-no-marker" ? undefined : mode === "resume-other-marker" ? third : original;
      // The launched process's own first hook kept its id. What follows is an in-process /resume,
      // or a child `claude -p --resume` that inherited the seat's environment, marker included.
      if (mode === "resume-after-launch-hook") await hook(original, undefined, { source: "resume", generation, resumeLaunch });
      // resume-child-missed-parent: the launched process's own hook never reached the daemon; the
      // first one to arrive is the child's, with the inherited marker and generation.
      const hookPid = mode === "resume-after-launch-hook" || mode === "resume-child-missed-parent" ? 122 : 111;
      // The relay claims the launch's first SessionStart on disk before posting, so a later hook
      // finds it claimed: resume-in-process-missed-first is the launched process's in-process /resume
      // after its own first hook was lost in delivery. resume-child-missed-parent takes the worst
      // case, a parent whose relay never ran, so the child claims first and only process binding
      // refuses it.
      const resumeLaunchFirst = !(mode === "resume-after-launch-hook" || mode === "resume-in-process-missed-first");
      // workspaces-sl1: a generation this node never registered, while it has a current tenure, is not this occupant's: its id is
      // refused (resume-identity attribution), so the seat keeps the conversation it has.
      const stale = mode === "resume-stale-generation";
      await hook(rotated, undefined, { source, generation: stale ? "an-earlier-generation" : generation, resumeLaunch, hookPid, resumeLaunchFirst }, !stale);
      if (mode === "resume-then-clear" || mode === "resume-clear-resume") await hook(third, undefined, { source: "clear", generation });
      if (mode === "resume-clear-resume") await hook(rotated, undefined, { source: "resume", generation, resumeLaunch });
    } else if (mode !== "unchanged" && !tokenOnly) {
      await hook(rotated, mode === "delayed-rotated-hook" ? "2000-01-01T00:00:00Z" : undefined);
    }
    if (mode === "duplicate-hook") await hook(rotated);
    if (mode === "probe-refresh") {
      db.prepare("UPDATE sessions SET resume_last_verified = ? WHERE id = ?").run("2000-01-01 00:00:00", session.id);
      registry.markResumeProbeResult(session.id, "resumable");
      expect(db.prepare("SELECT resume_token, resume_provenance, resume_last_verified FROM sessions WHERE id = ?").get(session.id))
        .toMatchObject({ resume_token: original, resume_provenance: "hook", resume_last_verified: expect.not.stringContaining("2000-01-01") as string });
    }
    // Equal-rank hooks can arrive late today. This patch must not treat their
    // arrival as evidence that overrides an independently observed conflict.
    if (mode === "delayed-hook" || mode === "stale-hook-foreign-runtime") await hook(original);

    const foreign = mode === "foreign-runtime" || mode === "stale-hook-foreign-runtime";
    const startedAt = "Sat Oct  3 01:00:00 2026";
    const rows: NativeProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /fixture/launch", startedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: foreign ? "codex" : "claude",
        command: foreign ? "codex resume other" : `/opt/claude --session-id ${original}`, startedAt },
    ];
    if (mode === "shim") rows.push({ ...must(rows[2]), pid: 103, ppid: 102,
      command: `/child/claude --session-id ${original} --settings /fixture/settings.json` });
    if (tokenOnly) {
      must(rows[2]).command = `/opt/claude ${mode === "N1-settings-before" ? "--settings /fixture/settings.json " : ""}--session-id ${rotated}${mode === "settings-after" ? " --settings /fixture/settings.json" : ""}`;
      if (mode === "lone-wrong-shim") rows.push({ ...must(rows[2]), pid: 103, ppid: 102,
        command: "/child/claude --settings /fixture/settings.json" });
    }
    let reads = 0;
    const calls: string[] = [];
    const tmux = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" }),
      getPanePid: () => Promise.resolve(100),
      getPaneCommand: () => Promise.resolve("sh"),
      listPanes: () => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: mode === "changed-pane" ? "%2" : "%1" })]),
      capturePaneContent: () => Promise.resolve(screen),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => {
        calls.push("text");
        if (mode === "changed-after-paste") seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%2" });
        return Promise.resolve({ ok: true });
      },
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true }); },
    });
    const targets = new SqliteGuardNodeTargets(db, new SqliteSessionRecords(db));
    tmux.deliveryGuard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), (id) => targets.targetOfNode(id), (id, address) => targets.terminalAddressIsUnique(id, address));
    const listProcesses = () => {
      reads++;
      if (mode === "unknown") return Promise.reject(new Error("fixture unavailable"));
      if (mode === "changed-occupant" && reads === 1) registry.mintOccupantTenure(node.id, "fresh");
      return Promise.resolve(mode === "changed-process" && reads === 2
        ? rows.map(row => row.pid === 102 ? { ...row, startedAt: "replacement" } : row) : rows);
    };
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: registry.sessionRecords, eventBus,
      tmuxAdapter: tmux, listProcesses, sleep: async () => { await Promise.resolve(); } });
    const send = vi.spyOn(transport, "send"); // Call through the actual delivery path for every consumer.
    let wakeClassified: string | null = null;
    if (consumer === "send") await transport.send(name, "isolated rotation message");
    else {
      const queue = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
      if (consumer === "wake") {
        const performWakeSend = Reflect.get(queue, "performWakeSend") as (id: string, destination: string, sender: string) => Promise<{ classified: string }>;
        const wake = await performWakeSend.call(queue, "fixture-q596", name, "fixture-sender@rotation");
        wakeClassified = wake.classified;
      } else {
        queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
        const source = await queue.create({ sourceSession: "orch@rotation", destinationSession: "owner@rotation", body: "review", nudge: false });
        const { created } = await queue.handoff({ qitemId: source.qitemId, fromSession: "owner@rotation", toSession: name });
        expect(queue.getById(source.qitemId)?.state).toBe("handed-off");
        await vi.waitFor(() => { expect(queue.getById(created.qitemId)?.lastNudgeResult).toBe("delivered-ack-pending"); });
      }
    }
    expect(send).toHaveBeenCalledTimes(1);
    const result = (await must(send.mock.results[0]).value) as Awaited<ReturnType<SessionTransport["send"]>>;
    const stored = db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id) as { resume_token: string };
    const rotation = db.prepare(`SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ?`)
      .get(session.id) as Parameters<typeof claudeResumeRotation>[0];
    // Independent of delivery effects: strict identity stays unproved for a mismatch.
    const input = { target: "%1", tmux, listProcesses: () => Promise.resolve(rows), expectedToken: stored.resume_token,
      rotation: claudeResumeRotation(rotation) };
    const observed = await observeClaudeDelivery(input);
    const strict = await verifyClaudePaneProcess(input);
    const outboxRows = db.prepare("SELECT delivery_state, delivery_path, ack_evidence, ack_detail FROM outbox_entries ORDER BY rowid")
      .all() as { delivery_state: string; delivery_path: string | null; ack_evidence: string | null; ack_detail: string | null }[];
    return { result, calls, stored, observed, strict, outboxRows, wakeClassified };
  } finally { db.close(); }
}

describe("ordinary Claude delivery after an in-process conversation change (#596)", () => {
  describe.each(["send", "wake", "handoff"] as const)("%s with token-only uncertainty", consumer => {
    it.each([...tokenOnlyModes, "rotation"] as const)("%s warns and delivers without proving conversation identity", async mode => {
      const { result, calls, stored, observed, strict, wakeClassified } = await sendAfterHook(mode, consumer);
      if (consumer === "wake") expect(wakeClassified).toBe("indeterminate");
      expect(stored.resume_token).toBe(mode === "rotation" ? rotated : original);
      expect(observed.state).toBe("unknown");
      expect(strict).toBeNull();
      expect(result.ok).toBe(true);
      expect(result.warning).toContain("without verified native identity");
      expect(result.warning).toContain("current conversation is unverified");
      expect(result.warning).not.toMatch(/\/clear|rotation/i);
      expect(calls).toEqual(["text", "enter"]);
    });
  });

  it.each(["delayed-rotated-hook", "probe-refresh"] as const)("%s is not conversation-transition proof", async mode => {
    const { result, calls, observed, strict } = await sendAfterHook(mode);
    expect(observed.state).toBe("unknown");
    expect(strict).toBeNull();
    expect(result.warning).toContain("current conversation is unverified");
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["text", "enter"]);
  });

  it.each(["rotation", "duplicate-hook", "shim", "unknown"] as const)("%s delivers once with uncertainty, not a false identity claim", async mode => {
    const { result, calls, stored } = await sendAfterHook(mode);
    expect(stored).toEqual({ resume_token: rotated });
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("without verified native identity");
    expect(calls).toEqual(["text", "enter"]);
  });

  it.each(["unchanged", "delayed-hook"] as const)("%s retains existing hook storage and send behavior", async mode => {
    const { result, calls, stored } = await sendAfterHook(mode);
    expect(stored).toEqual({ resume_token: original });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["text", "enter"]);
  });

  it.each(["foreign-runtime", "stale-hook-foreign-runtime", "changed-occupant", "changed-process", "changed-pane"] as const)("%s still refuses before writing", async mode => {
    const { result, calls } = await sendAfterHook(mode);
    expect(result).toMatchObject({ ok: false, sent: false, reason: "target_runtime_conflict" });
    expect(calls).toEqual([]);
  });

  it("a recipient change after paste still prevents Enter", async () => {
    const { result, calls } = await sendAfterHook("changed-after-paste");
    expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
    expect(calls).toEqual(["text"]);
  });
});

describe("a resumed conversation that changed its id, with the hook's evidence (#1077)", () => {
  it("resume-rotation: the hook said resume for this generation, so send verifies the seat", async () => {
    const { result, calls, stored, observed, strict } = await sendAfterHook("resume-rotation");
    expect(stored.resume_token).toBe(rotated);
    expect(observed.state).toBe("verified");
    expect(strict).not.toBeNull();
    expect(result.ok).toBe(true);
    expect(result.warning ?? "").not.toContain("without verified native identity");
    expect(calls).toEqual(["text", "enter"]);
  });

  it("workspaces-sl1: resume-stale-generation: the stale generation's id is refused, the seat keeps its own, and delivery says so", async () => {
    // Before sl1 the stale generation's rotated id was written, so delivery found an unverified conversation; now the id is refused
    // and the seat's own conversation is the one in the bound foreground (measured 2026-11-20).
    const delivered = await sendAfterHook("resume-stale-generation");
    expect(delivered.observed.state).toBe("verified");
    expect(delivered.result).toMatchObject({ ok: true });
    expect(JSON.stringify(delivered.result)).not.toContain("unverified");
    expect(delivered.calls).toEqual(["text", "enter"]);
  });

  it.each(["clear-sourced", "resume-then-clear", "startup-sourced", "compact-sourced", "resume-no-source",
    "resume-no-marker", "resume-other-marker", "resume-after-launch-hook", "resume-clear-resume", "resume-child-missed-parent",
    "resume-in-process-missed-first"] as const)(
    "%s keeps today's warning: the conversation is unverified", async mode => {
      const { result, calls, observed, strict } = await sendAfterHook(mode);
      expect(observed.state).toBe("unknown");
      expect(strict).toBeNull();
      expect(result.ok).toBe(true);
      expect(result.warning).toContain("current conversation is unverified");
      expect(calls).toEqual(["text", "enter"]);
    });
});

// workspaces-msug (hkrk review F2): a recipient change after the paste leaves the text in the pane. The transport says so
// (`sent: true`); the row's evidence must not claim a failed send, and the wake must not be retried, which would paste it again.
describe("workspaces-msug: a recipient change after the paste is not a failed send", () => {
  it("send: the row is unconfirmed, not send_failed", async () => {
    const run = await sendAfterHook("changed-after-paste");
    expect(run.result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
    expect(run.calls).toEqual(["text"]);
    expect(run.outboxRows).toEqual([{ delivery_state: "indeterminate", delivery_path: "tmux", ack_evidence: "render_unconfirmed", ack_detail: "target_runtime_conflict" }]);
  });

  it("control: a recipient change before the paste is still send_failed", async () => {
    const run = await sendAfterHook("changed-pane");
    expect(run.result).toMatchObject({ ok: false, sent: false, reason: "target_runtime_conflict" });
    expect(run.calls).toEqual([]);
    expect(run.outboxRows).toEqual([{ delivery_state: "failed", delivery_path: "tmux", ack_evidence: "send_failed", ack_detail: "target_runtime_conflict" }]);
  });

  it("wake: the attempt is indeterminate, so the ladder never re-nudges it", async () => {
    const run = await sendAfterHook("changed-after-paste", "wake");
    expect(run.result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
    expect(run.calls).toEqual(["text"]);
    expect(run.wakeClassified).toBe("indeterminate");
  });

  it("wake control: a recipient change before the paste stays failed, so it may be retried", async () => {
    const run = await sendAfterHook("changed-pane", "wake");
    expect(run.calls).toEqual([]);
    expect(run.wakeClassified).toBe("failed");
  });

  it("the label reads the transport's sent fact, whatever the reason", () => {
    expect(labelForTmuxSend({ ok: false, sent: true, reason: "some_future_reason" })).toEqual({ path: "tmux", evidence: "render_unconfirmed", detail: "some_future_reason" });
    expect(labelForTmuxSend({ ok: false, sent: false, reason: "some_future_reason" })).toEqual({ path: "tmux", evidence: "send_failed", detail: "some_future_reason" });
    expect(labelForTmuxSend({ ok: false, reason: "some_future_reason" })).toEqual({ path: "tmux", evidence: "send_failed", detail: "some_future_reason" });
  });
});
