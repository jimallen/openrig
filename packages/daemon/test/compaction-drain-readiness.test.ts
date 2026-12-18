import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5WallClock, c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { composeContextMonitor } from "../src/adapters/sqlite-context-monitor-composition.js";
import { nodeCompactionEnforcerFiles } from "../src/adapters/node-compaction-enforcer-files.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// A post-compact stage that drains without a usage sample must not trust the hook that came before
// /compact. Managed /compact relays no hook of its own, so until compaction ends the newest hook
// is the preparation turn's Stop (idle). These tests compose the real monitor, usage store,
// enforcer, activity store and SessionTransport over an inert tmux adapter.
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { ContextMonitor } from "../src/domain/context-monitor.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// A synthetic busy pane: proves the mechanism (an active pane blocks the drain), not Claude's screen.
const COMPACTING_PANE = "⠋ Compacting conversation\nesc to interrupt";
const IDLE_PANE = "Conversation compacted\n❯ ";
// Claude's real shape for a compaction's first seconds: the status row has no timer yet, a
// progress row sits below it, and the framed composer is empty.
const BORDER = "─".repeat(60);
const COMPACTION_START_PANE = [
  "⏺ The restore map is written.",
  "",
  "✻ Compacting conversation…",
  "  ▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱ 34%",
  "",
  BORDER,
  "❯ ",
  BORDER,
  "  ⏵⏵ accept edits on (shift+tab to cycle)",
].join("\n");
const COMPACTED_PANE = [
  "✻ Conversation compacted (ctrl+o for history)",
  "",
  BORDER,
  "❯ ",
  BORDER,
  "  ⏵⏵ accept edits on (shift+tab to cycle)",
].join("\n");

describe("post-compact drain readiness without a usage sample", () => {
  let db: Database.Database;
  let home: string;
  let monitor: ContextMonitor;
  let enforcer: ClaudeCompactionEnforcer;
  let activity: AgentActivityStore;
  let realTransport: SessionTransport;
  let tmux: {
    capturePaneContent: ReturnType<typeof vi.fn<TmuxAdapter["capturePaneContent"]>>;
    sendText: ReturnType<typeof vi.fn<TmuxAdapter["sendText"]>>;
    sendKeys: ReturnType<typeof vi.fn<TmuxAdapter["sendKeys"]>>;
  };
  let sessionName: string;
  let clock: number;
  let pane: string;
  let deliver: boolean;
  let preparation: string[];

  const sidecar = () => join(home, "state", "context-usage", `${sessionName}.json`);
  const usage = (value: number | null, ageMs = 0) => { writeFileSync(sidecar(), JSON.stringify({
    session_id: "fixture-session",
    session_name: sessionName,
    transcript_path: null,
    sampled_at: new Date(Date.now() - ageMs).toISOString(),
    context_window: { context_window_size: 200000, used_percentage: value, remaining_percentage: value == null ? null : 100 - value },
  })); };
  const hook = (event: string, ageMs = 0, subtype?: string) => {
    const result = activity.recordHookEvent({
      runtime: "claude-code", sessionName, hookEvent: event, subtype, generation: "gen-1",
      occurredAt: new Date(clock - ageMs).toISOString(),
    });
    expect(result.ok).toBe(true);
  };
  const boundaryWrites = () => tmux.sendText.mock.calls
    .map((call) => call[1])
    .filter((text) => text.includes("OpenRig post-compaction turn boundary."));

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    home = mkdtempSync(join(tmpdir(), "compaction-drain-readiness-"));
    mkdirSync(join(home, "state", "context-usage"), { recursive: true });
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("drain");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    sessionName = "worker@drain";
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName });
    clock = Date.now();
    pane = COMPACTING_PANE;
    deliver = false;
    preparation = [];
    activity = new AgentActivityStore({
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => new Date(clock)),
      resolveOccupantGeneration: () => "gen-1", isRegisteredOccupantGeneration: () => true,
    });
    const capturePaneContent = vi.fn<TmuxAdapter["capturePaneContent"]>(() => Promise.resolve(pane));
    const sendText = vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn<TmuxAdapter["sendKeys"]>(() => Promise.resolve({ ok: true as const }));
    tmux = { capturePaneContent, sendText, sendKeys };
    const tmuxAdapter = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" as const }),
      getPanePid: () => Promise.resolve(null),
      getPaneCommand: () => Promise.resolve(null),
      capturePaneContent,
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText,
      get submitInput() { return submitAlias(this); },
      sendKeys,
      listSessions: () => Promise.resolve([]),
      listWindows: () => Promise.resolve([]),
      listPanes: () => Promise.resolve([]),
    });
    realTransport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter, agentActivityStore: activity,
      clock: clockFromDate(() => new Date(clock)), sleep: (ms: number) => { clock += ms;  return Promise.resolve(); }, waitForIdlePollMs: 10,
    });
    // Preparation and /compact go to a recording fake; after /compact the real transport delivers.
    const transport = stubOf<SessionTransport>({
      send: async (name: string, text: string, opts?: Parameters<SessionTransport["send"]>[2]) => {
        if (deliver) return realTransport.send(name, text, opts);
        preparation.push(text);
        const marker = (/<!-- openrig-compaction-complete .*? -->/.exec(text))?.[0];
        const target = /Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/.exec(text);
        if (marker && target) {
          const file = JSON.parse(must(target[1])) as string;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `# Completed fixture map\n${marker}\n`);
        }
        return stubOf<Awaited<ReturnType<SessionTransport["send"]>>>({ ok: true });
      },
    });
    const settings = openSettingsStore(join(home, "settings.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    settings.set("policies.claude_compaction.threshold_percent", "80");
    enforcer = new ClaudeCompactionEnforcer(settings, transport, fixedHostEnvironment(), { monotonicClock: { nowMs: () => Date.now() }, clock: systemClock, files: nodeCompactionEnforcerFiles,
      openrigHome: home, resolveOccupantGeneration: () => "gen-1", postCompactSendWaitMs: 40,
    });
    monitor = composeContextMonitor(db, testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: home, codexHomeDir: home }), new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), new SqliteRigEventLog(db), new SqliteSeatStartupFacts(db), c5WallClock, undefined, enforcer);
  });

  afterEach(() => {
    monitor.stop();
    db.close();
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function compact() {
    usage(80);
    await monitor.pollOnce();
    await monitor.pollOnce();
    expect(preparation).toHaveLength(2);
    expect(preparation[1]).toMatch(/^\/compact/);
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName))).toBe(true);
    deliver = true;
  }

  it.each([
    ["a missing sidecar", "missing", 1_000],
    ["a malformed sidecar", "parse", 30_000],
    ["a null percentage", "null", 30_000],
  ])("with %s and the pre-compact idle hook, sends nothing while the pane is compacting, then drains once it is idle", async (_name, kind, hookAgeMs) => {
    await compact();
    hook("Stop", hookAgeMs);
    if (kind === "missing") rmSync(sidecar(), { force: true });
    else if (kind === "parse") writeFileSync(sidecar(), "{");
    else usage(null);
    expect(classifyPaneActivity(pane).state).toBe("agent_active");

    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName))).toBe(true);

    // Compaction finishes: the pane shows an empty composer. No new hook is needed.
    pane = IDLE_PANE;
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
  });

  it("Claude's timer-less compaction row reads as work only for pane-only readiness", () => {
    expect(classifyPaneActivity(COMPACTION_START_PANE).state).toBe("agent_idle");
    expect(classifyPaneActivity(COMPACTION_START_PANE, { timerlessStatusIsLive: true }).state).toBe("agent_active");
    expect(classifyPaneActivity(COMPACTION_START_PANE.replace("Compacting conversation…", "Running PreCompact hooks…"), { timerlessStatusIsLive: true }).state).toBe("agent_active");
    // A completed row has no trailing ellipsis, so the composer below it is still idle.
    expect(classifyPaneActivity(COMPACTED_PANE, { timerlessStatusIsLive: true }).state).toBe("agent_idle");
    expect(classifyPaneActivity(COMPACTED_PANE.replace("✻ Conversation compacted (ctrl+o for history)", "✻ Crunched for 2s"), { timerlessStatusIsLive: true }).state).toBe("agent_idle");
  });

  it("the real timer-less compaction screen sends nothing and keeps the stage pending, then drains once when the composer is alone", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = COMPACTION_START_PANE;

    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName))).toBe(true);

    pane = COMPACTED_PANE;
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
  });

  it("an ordinary send's readiness on the same timer-less frame is unchanged", async () => {
    pane = COMPACTION_START_PANE;
    const result = await realTransport.send(sessionName, "ordinary message", { waitForIdleMs: 40 });
    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
  });

  it("a fresh permission-prompt hook refuses the drain even when the pane reads idle, as it does an ordinary send", async () => {
    await compact();
    rmSync(sidecar(), { force: true });
    pane = COMPACTED_PANE;
    hook("Notification", 1_000, "permission_prompt");

    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName))).toBe(true);
    const ordinary = await realTransport.send(sessionName, "ordinary message", { waitForIdleMs: 40 });
    expect(ordinary.ok).toBe(false);
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("an unreadable pane with only the old idle hook keeps waiting", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = "";
    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName))).toBe(true);
  });

  it("ordinary wait-for-idle sends keep trusting a fresh idle hook", async () => {
    hook("Stop", 1_000);
    const result = await realTransport.send(sessionName, "ordinary message", { waitForIdleMs: 40 });
    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
  });
});
