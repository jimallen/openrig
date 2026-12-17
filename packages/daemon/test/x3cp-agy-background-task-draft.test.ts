import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-x3cp: agy 1.5.25 seat with a background task renders a framed task tray between
// the composer box and the footer (`... · N task(s) · /tasks`). An empty composer (`>`) above
// that tray MUST NOT be read as `prompt_draft`, while a real draft above the tray MUST still
// be read as `prompt_draft`.
import { systemClock } from "../src/adapters/system-clock.js";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAgyPaneReady, parseAgyPaneComposer } from "../src/adapters/agy-protocol.js";
import { AgyRuntimeAdapter } from "../src/adapters/agy-runtime-adapter.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { paneComposerParsersFromAdapters } from "../src/domain/runtime-adapter.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import {
  classifyPaneActivity,
  probeSessionActivity,
  SessionTransport,
  type SessionTransportTerminal,
} from "../src/domain/session-transport.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { createFullTestDb } from "./helpers/test-app.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const RULE_120 = "─".repeat(120);
const RULE_297 = "─".repeat(297);
const RULE_40 = "─".repeat(40);

// Sanitized verbatim shapes from verify-ops's live 49328e65d captures (.workspaces/verify-ops/evidence/hvxo-49328/).
const AGY_EMPTY_1_TASK_WIDE = [
  "  Fixed the typing errors and launched npm run lint (task-1951). Waiting for completion.",
  "",
  RULE_297,
  ">",
  RULE_297,
  "  ● [22:57:50] cd /workspace/project && heavy-run npm run lint running",
  RULE_297,
  "? for shortcuts                                                                                                                                                                                                                                                 Gemini 4 Neon · high · 1 task(s) · /tasks",
  "",
].join("\n");

const AGY_EMPTY_2_TASKS_WIDE = [
  "  Both background tasks running.",
  "",
  RULE_120,
  ">",
  RULE_120,
  "  ● [22:50:31] heavy-run npm run lint running",
  "  ● [22:56:52] npx vitest run packages/daemon/test/watchdog-pump.test.ts running",
  RULE_120,
  "? for shortcuts                                                            Gemini 4 Neon · high · 2 task(s) · /tasks",
  "",
].join("\n");

const AGY_EMPTY_1_TASK_ORCHESTRATOR = [
  "  Background task active.",
  "",
  RULE_120,
  ">",
  RULE_120,
  "  ● [22:56:22] npm run lint running",
  RULE_120,
  "? for shortcuts                                                          Orchestrator (Neon) · 1 task(s) · /tasks",
  "",
].join("\n");

const AGY_EMPTY_1_TASK_NARROW = [
  "  Running task...",
  RULE_40,
  ">",
  RULE_40,
  "  ● [22:56:22] npm run lint... running",
  RULE_40,
  "? for shortcuts · 1 task(s) · /tasks",
  "",
].join("\n");

const AGY_REAL_DRAFT_WITH_TASK_TRAY = [
  "  Background task active.",
  "",
  RULE_120,
  "> unfinished user draft above task tray",
  RULE_120,
  "  ● [22:56:22] npm run lint running",
  RULE_120,
  "                                                                           Gemini 4 Neon · high · 1 task(s) · /tasks",
  "",
].join("\n");

const AGY_MULTILINE_DRAFT_WITH_TASK_TRAY = [
  "  Background task active.",
  "",
  RULE_120,
  "> first line of draft",
  "  second line of draft",
  RULE_120,
  "  ● [22:56:22] npm run lint running",
  RULE_120,
  "                                                                           Gemini 4 Neon · high · 1 task(s) · /tasks",
  "",
].join("\n");

const AGY_ACTIVE_MID_WORK_NO_TASK_TRAY = [
  "⡿  0/4 steps · Running command...",
  RULE_297,
  ">",
  RULE_297,
  "esc to cancel                                                                                                                                                                                                                                                        Gemini 4 Neon · high",
  "",
].join("\n");

const AGY_COMPOSER_PARSERS = paneComposerParsersFromAdapters({
  agy: new AgyRuntimeAdapter({
      clock: systemClock,
    tmux: {
      sendShellCommand: () => Promise.resolve({ ok: true as const }),
      hasSession: () => Promise.resolve(true),
      getPaneCommand: () => Promise.resolve("node"),
      capturePaneContent: () => Promise.resolve(null),
    },
    fsOps: {
      exists: () => false,
      mkdirp: () => undefined,
      readFile: () => "",
      writeFile: () => undefined,
      lstat: () => null,
      mkdir0700: () => undefined,
      writeFileAtomic: () => undefined,
    },
    stateRoot: "/tmp/unused-x3cp-state",
    statusHookPath: "/tmp/unused-x3cp-hook.mjs",
  }),
});

function fakeTerminal(
  paneContent: string,
  sendMessage: (target: string, text: string, options?: unknown) => void,
  submitInput: (target: string, options?: unknown) => void,
): SessionTransportTerminal {
  return {
    probeSession: () => Promise.resolve({ state: "present" as const }),
    hasSessionEnv: () => Promise.resolve(false),
    getPaneCommand: () => Promise.resolve("node"),
    getPanePid: () => Promise.resolve(null),
    capturePaneContent: () => Promise.resolve(paneContent),
    capturePaneScreen: () => Promise.resolve(paneContent),
    listPanes: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    capturePanesContent: () => Promise.resolve(null),
    readsInCaptureBatch: () => true,
    readPaneLastActivity: () => Promise.resolve(null),
    readAllSessionWindowActivity: () => Promise.resolve(null),
    readSessionWindowSnapshot: () => Promise.resolve(null),
    readAllPaneProcesses: () => Promise.resolve(null),
    isPaneDead: () => Promise.resolve(false),
    capturePaneHistory: () => Promise.resolve(null),
    sendMessage: (target, text, beforeInput, options) => {
      beforeInput?.();
      sendMessage(target, text, options);
      return Promise.resolve({ ok: true as const });
    },
    submitInput: (target, beforeInput, options) => {
      beforeInput?.();
      submitInput(target, options);
      return Promise.resolve({ ok: true as const });
    },
  };
}

describe("workspaces-x3cp: agy composer parser with background task tray", () => {
  it.each([
    ["wide 297 empty with 1 task", AGY_EMPTY_1_TASK_WIDE],
    ["wide 120 empty with 2 tasks", AGY_EMPTY_2_TASKS_WIDE],
    ["wide 120 Orchestrator empty with 1 task", AGY_EMPTY_1_TASK_ORCHESTRATOR],
    ["narrow 40 empty with 1 task", AGY_EMPTY_1_TASK_NARROW],
  ])("parses %s as empty composer (hasDraft=false) and never prompt_draft", (_label, capture) => {
    const parsed = parseAgyPaneComposer(capture);
    expect(parsed).toEqual({ text: ">", hasDraft: false });
    const cls = classifyPaneActivity(capture, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS });
    expect(cls.reason).not.toBe("prompt_draft");
    expect(cls.state).not.toBe("attention");
  });

  it("still detects a real single-line or multi-line draft above the background task tray", () => {
    expect(parseAgyPaneComposer(AGY_REAL_DRAFT_WITH_TASK_TRAY)).toEqual({
      text: "> unfinished user draft above task tray",
      hasDraft: true,
    });
    expect(classifyPaneActivity(AGY_REAL_DRAFT_WITH_TASK_TRAY, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });

    expect(parseAgyPaneComposer(AGY_MULTILINE_DRAFT_WITH_TASK_TRAY)).toEqual({
      text: "> first line of draft\n  second line of draft",
      hasDraft: true,
    });
    expect(classifyPaneActivity(AGY_MULTILINE_DRAFT_WITH_TASK_TRAY, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("keeps isAgyPaneReady true on a loaded agy pane with N task(s) · /tasks footer and active mid-work pane unchanged", () => {
    expect(isAgyPaneReady(AGY_EMPTY_1_TASK_WIDE)).toBe(true);
    expect(isAgyPaneReady(AGY_EMPTY_2_TASKS_WIDE)).toBe(true);
    expect(isAgyPaneReady(AGY_EMPTY_1_TASK_ORCHESTRATOR)).toBe(true);
    expect(parseAgyPaneComposer(AGY_ACTIVE_MID_WORK_NO_TASK_TRAY)).toEqual({ text: ">", hasDraft: false });
  });

  it("handles wrapped task rows, tasks-only narrow draft footer, task-like text inside a real draft, and refuses spanning non-task boxes", () => {
    // Wrapped continuation inside a background task tray -> still empty composer
    const wrappedTask = [
      RULE_40,
      ">",
      RULE_40,
      "  ● [22:57:50] heavy-run npm run lint",
      "    --workspace daemon running",
      RULE_40,
      "? for shortcuts · 1 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(wrappedTask)).toEqual({ text: ">", hasDraft: false });

    // Narrow draft pane where only `1 task(s) · /tasks` fits on the footer line -> still detects draft
    const tasksOnlyFooterDraft = [
      RULE_40,
      "> real narrow draft",
      RULE_40,
      "  ● [22:57:50] npm run lint running",
      RULE_40,
      "1 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(tasksOnlyFooterDraft)).toEqual({ text: "> real narrow draft", hasDraft: true });

    // Real user draft whose second line resembles a task row (no intermediate rule) -> never dropped as tray
    const draftContainingTaskText = [
      RULE_120,
      "> please check this task line:",
      "  ● [22:57:50] npm run lint running",
      RULE_120,
      "                                                                                          Gemini 4 Neon · high",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(draftContainingTaskText)).toEqual({
      text: "> please check this task line:\n  ● [22:57:50] npm run lint running",
      hasDraft: true,
    });

    // Non-task framed box below an earlier scrollback `>` -> never spans across intermediate rule
    const nonTaskFramedBox = [
      RULE_40,
      ">",
      RULE_40,
      "  Approve destructive action? [y/N]",
      RULE_40,
      "? for shortcuts",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(nonTaskFramedBox)).toBeNull();
  });

  it("detects a real draft with an Orchestrator footer + N task(s) suffix (F1 / AGY_COMPOSER_ORCHESTRATOR_FOOTER_RE)", () => {
    // ? for shortcuts hidden while typing; right-aligned Orchestrator (<model>) · N task(s) · /tasks
    const orchestratorBareDraft = [
      RULE_120,
      "> unfinished orchestrator draft above task tray",
      RULE_120,
      "  ● [22:57:50] heavy-run npm run lint running",
      RULE_120,
      "                                                                        Orchestrator (Neon) · 1 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(orchestratorBareDraft)).toEqual({
      text: "> unfinished orchestrator draft above task tray",
      hasDraft: true,
    });
    expect(classifyPaneActivity(orchestratorBareDraft, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });

    // With leading mode prefix: auto · Orchestrator (Neon) · 2 task(s) · /tasks
    const orchestratorModeDraft = [
      RULE_120,
      "> unfinished auto orchestrator draft",
      RULE_120,
      "  ● [22:57:50] heavy-run npm run lint running",
      "  ● [22:57:55] vitest run running",
      RULE_120,
      "                                                                 auto · Orchestrator (Neon) · 2 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(orchestratorModeDraft)).toEqual({
      text: "> unfinished auto orchestrator draft",
      hasDraft: true,
    });
    expect(classifyPaneActivity(orchestratorModeDraft, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("rejects a lower box as a background-task tray when any line starts with `>` (F2)", () => {
    const trayWithIndentedPrompt = [
      RULE_40,
      ">",
      RULE_40,
      "  ● [22:57:50] npm run lint running",
      "  > nested prompt",
      RULE_40,
      "? for shortcuts · 1 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(trayWithIndentedPrompt)).toBeNull();

    const trayWithEmptyIndentedPrompt = [
      RULE_40,
      ">",
      RULE_40,
      "  ● [22:57:50] npm run lint running",
      "  >",
      RULE_40,
      "? for shortcuts · 1 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(trayWithEmptyIndentedPrompt)).toBeNull();
  });

  it.each([
    ["two-space indented overflow", "  … 2 more"],
    ["one-space indented overflow", " … 2 more"],
    ["unindented overflow", "… 2 more"],
  ])("accepts background-task tray with %s line as empty composer (F3 / AGY_TASK_TRAY_OVERFLOW_RE)", (_label, overflowLine) => {
    const pane = [
      RULE_120,
      ">",
      RULE_120,
      "  ● [22:57:50] heavy-run npm run lint running",
      "  ● [22:57:55] vitest run running",
      overflowLine,
      RULE_120,
      "? for shortcuts                                                               Gemini 4 Neon · high · 4 task(s) · /tasks",
      "",
    ].join("\n");
    expect(parseAgyPaneComposer(pane)).toEqual({ text: ">", hasDraft: false });
    const cls = classifyPaneActivity(pane, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS });
    expect(cls.reason).not.toBe("prompt_draft");
    expect(cls.state).not.toBe("attention");
  });
});

describe("workspaces-x3cp: delivery impact measurement on empty agy composer with background task tray", () => {
  let db: Database.Database | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  function setupSeat(paneContent: string, hookMode: "none" | "stale_30s" | "fresh_2s") {
    db = createFullTestDb();
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = repo.createRig("x3cp-rig");
    const node = repo.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "agy", role: "worker" });
    const name = "build-impl@x3cp-rig";
    const session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: name });
    const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
    const now = new Date("2026-12-06T22:58:00Z");
    const store = new AgentActivityStore({
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      clock: c5ClockFromDate(() => now),
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, value) => Boolean(must(db).prepare(
        "SELECT 1 FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ?",
      ).get(id, value)),
    });
    if (hookMode === "stale_30s") {
      store.recordHookEvent({ runtime: "agy", sessionName: name, hookEvent: "Stop", occurredAt: new Date(now.getTime() - 30_000).toISOString(), generation });
    } else if (hookMode === "fresh_2s") {
      store.recordHookEvent({ runtime: "agy", sessionName: name, hookEvent: "Stop", occurredAt: new Date(now.getTime() - 2_000).toISOString(), generation });
    }
    const sendMessage = vi.fn<(target: string, text: string, options?: unknown) => void>();
    const submitInput = vi.fn<(target: string, options?: unknown) => void>();
    const tmux = fakeTerminal(paneContent, sendMessage, submitInput);
    const transport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, registry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      rigRepo: repo,
      sessionRecords: new SqliteSessionRecords(db),
      tmuxAdapter: tmux,
      agentActivityStore: store,
      paneComposerParsers: AGY_COMPOSER_PARSERS,
      clock: clockFromDate(() => now),
      sleep: () => Promise.resolve(),
      waitForIdlePollMs: 1,
    });
    const structural = new SeatStructuralActivityService(tmux, c1SystemClock);
    structural.attachPaneComposerParsers(AGY_COMPOSER_PARSERS);
    return { transport, structural, tmux, name, sendMessage, submitInput };
  }

  it.each(["none", "stale_30s", "fresh_2s"] as const)(
    "delivers rig send to empty agy composer with background task tray (hookMode=%s)",
    async (hookMode) => {
      const f = setupSeat(AGY_EMPTY_1_TASK_WIDE, hookMode);
      const obs = await f.structural.pollSeat(mintSessionName(f.name), undefined, "agy");
      const probe = await probeSessionActivity({ clock: systemClock,
        sessionName: f.name,
        runtime: "agy",
        attachmentType: "tmux",
        tmuxAdapter: f.tmux,
        host: fixedHostEnvironment(),
        paneComposerParsers: AGY_COMPOSER_PARSERS,
      });
      const res = await f.transport.send(f.name, "delivery probe", { actorSession: "exec-cos@x3cp-rig" });
      expect(obs?.reason).not.toBe("prompt_draft");
      expect(probe.reason).not.toBe("prompt_draft");
      expect(res.ok).toBe(true);
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses rig send when a real user draft sits above the background task tray", async () => {
    const f = setupSeat(AGY_REAL_DRAFT_WITH_TASK_TRAY, "none");
    const res = await f.transport.send(f.name, "should refuse", { actorSession: "exec-cos@x3cp-rig" });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("target_needs_input");
    expect(f.sendMessage).not.toHaveBeenCalled();
  });
});
