import { clockFromDate } from "./helpers/clock-from-date.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { classifyPaneActivity, classifyStyledFrame, hasExpectedStagedText, inspectStartupStagedText, probeSessionActivity, promptContentIsAllFaint, SessionTransport } from "../src/domain/session-transport.js";
import { DeliveryGuardError, SeatDeliveryGuard, type GuardTarget } from "../src/domain/seat-delivery-guard.js";
import SqliteDatabase from "better-sqlite3";
import { OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { UnreadableRowError } from "../src/domain/unreadable-row.js";
import { composeSessionTransport, sqliteStoreFailureCode } from "../src/adapters/sqlite-session-transport-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxOutcomeLabelSchema } from "../src/db/migrations/117_outbox_outcome_label.js";
import { nativeInboxSchema } from "../src/db/migrations/118_native_inbox.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatHistoryFacts } from "../src/adapters/sqlite-seat-history-facts.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";


import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("agent pane activity classifier", () => {
  it("classifies active Working pane as agent_active", () => {
    const result = classifyPaneActivity("Working on task...\n⠋ Processing files\nesc to interrupt");

    expect(result.state).toBe("agent_active");
    expect(result.reason).toBe("mid_work_pattern");
  });

  it("classifies numbered runtime prompts as attention, not idle", () => {
    const result = classifyPaneActivity([
      "› 1. Yes, continue",
      "  2. No, cancel",
      "",
      "  Press enter to continue",
    ].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("selection_prompt");
  });

  it("classifies numbered runtime prompts with a Codex footer as attention, not idle", () => {
    const result = classifyPaneActivity([
      "Some runtime update requires a choice.",
      "",
      "› 1. Update now",
      "  2. Skip this version",
      "  3. Remind me later",
      "",
      "  gpt-5.5 xhigh fast · Context [████ ] · ~/code/projects/openrig",
    ].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("selection_prompt");
  });

  it("classifies idle Codex footer at the bottom as agent_idle", () => {
    const result = classifyPaneActivity([
      "› Summarize recent commits",
      "",
      "  gpt-5.5 xhigh fast · Context [████ ] · ~/code/projects/openrig",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_status_bar");
  });

  // Codex 0.157 (measured on 0.157.1): empty composer shows a fixed placeholder and the footer
  // is the same idle and mid-turn; the Working/esc-to-interrupt row tells them apart when shown
  // (Codex hides it while streaming — the send path guards that case, see send-prompt-guard tests).
  it("classifies an idle Codex 0.157 composer placeholder as agent_idle", () => {
    const result = classifyPaneActivity([
      "  Tip: You can resume a previous conversation by running codex resume",
      "› Ask Codex to do anything",
      "  GPT-5.5 medium · ~/code/projects/openrig · Verify assigned outcome",
      "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_prompt");
  });

  it("classifies an idle Codex 0.153 `»` composer placeholder as agent_idle", () => {
    const result = classifyPaneActivity([
      "  Tip: You can resume a previous conversation by running codex resume",
      "» Ask Codex to do anything",
      "  GPT-5.5 medium · ~/code/projects/openrig · Verify assigned outcome",
      "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_prompt");
  });

  it("keeps a working Codex 0.157 pane with the same placeholder and footer as agent_active", () => {
    const result = classifyPaneActivity([
      "◦ Working (11s • esc to interrupt) · 1 background terminal running · /ps to view",
      "› Ask Codex to do anything",
      "  GPT-5.5 medium · ~/code/projects/openrig · Verify assigned outcome",
      "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
    ].join("\n"));

    expect(result.state).toBe("agent_active");
    expect(result.reason).toBe("mid_work_pattern");
  });

  // Codex 0.158 (redacted live pane tails): same placeholder, footer is a status line plus
  // `? for shortcuts`. Its Working row can sit well above the composer, past the 8-line window,
  // when queued or incoming message blocks come in between.
  const CODEX_0158_FOOTER = [
    "› Ask Codex to do anything",
    "",
    "  gpt-6-sol high · ~/code/projects/openrig · Read the task",
    "  ? for shortcuts                                     ⚠ 3 warnings · f2 to view",
  ];

  it("classifies an idle Codex 0.158 composer placeholder as agent_idle", () => {
    const result = classifyPaneActivity([
      "• Done. The change is committed and the tests pass.",
      "",
      "  5:47 PM",
      "",
      "",
      ...CODEX_0158_FOOTER,
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_prompt");
  });

  it("keeps a working Codex 0.158 pane as agent_active", () => {
    const result = classifyPaneActivity([
      "• Working (1h 09m 39s • esc to interrupt)",
      "  └ Tip: Use /title to choose what appears in your terminal's title.",
      "",
      "",
      ...CODEX_0158_FOOTER,
    ].join("\n"));

    expect(result.state).toBe("agent_active");
    expect(result.reason).toBe("mid_work_pattern");
  });

  it("reads the Codex placeholder as active when its Working row sits more than 8 lines above it", () => {
    const result = classifyPaneActivity([
      "• Working (1h 09m 39s • esc to interrupt)",
      "  └ Tip: Use /title to choose what appears in your terminal's title.",
      "",
      ...Array.from({ length: 10 }, (_, i) => `  incoming message line ${String(i + 1)}`),
      "",
      ...CODEX_0158_FOOTER,
    ].join("\n"));

    expect(result.state).toBe("agent_active");
    expect(result.reason).toBe("mid_work_pattern");
    expect(result.evidence).toBe("• Working (1h 09m 39s • esc to interrupt)");
  });

  it("keeps completed Working prose more than 8 lines above the placeholder as history: idle", () => {
    for (const prose of ["• Working directory: /tmp/project", "• Working tree is clean."]) {
      const result = classifyPaneActivity([
        prose,
        ...Array.from({ length: 10 }, (_, i) => `  output line ${String(i + 1)}`),
        "",
        ...CODEX_0158_FOOTER,
      ].join("\n"));

      expect(result.state, prose).toBe("agent_idle");
      expect(result.reason, prose).toBe("idle_prompt");
    }
  });

  it("reads a far turn-status row with a reasoning-summary header as active", () => {
    const result = classifyPaneActivity([
      "• Exploring the test fixtures (2m 03s • esc to interrupt)",
      ...Array.from({ length: 10 }, (_, i) => `  incoming message line ${String(i + 1)}`),
      "",
      ...CODEX_0158_FOOTER,
    ].join("\n"));

    expect(result.state).toBe("agent_active");
    expect(result.evidence).toBe("• Exploring the test fixtures (2m 03s • esc to interrupt)");
  });

  it("still reads a bare prompt with stale Working text beyond the 8-line window as idle", () => {
    const result = classifyPaneActivity([
      "◦ Working (9m 26s • esc to interrupt)",
      ...Array.from({ length: 10 }, (_, i) => `  output line ${String(i + 1)}`),
      "❯ ",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_prompt");
  });

  it("does not treat typed Codex 0.157 composer text as the idle placeholder", () => {
    const result = classifyPaneActivity([
      "› run the test suite and report",
      "  GPT-5.5 medium · ~/code/projects/openrig · Verify assigned outcome",
      "  ← for agents · ? for shortcuts",
    ].join("\n"));

    expect(result.state).not.toBe("agent_idle");
  });

  it("classifies idle Claude edit-accept footer at the bottom as agent_idle", () => {
    const result = classifyPaneActivity([
      "❯ ",
      "  ⏵⏵ accept edits on (shift+tab to cycle)",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_status_bar");
  });

  it("classifies typed Claude prompt text above an idle footer as attention, not idle", () => {
    const result = classifyPaneActivity([
      "❯ I am still typing a message",
      "  ⏵⏵ accept edits on (shift+tab to cycle)",
    ].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("prompt_draft");
    expect(result.evidence).toContain("still typing");
  });

  it("classifies idle Claude auto mode footer (with vim prefix) as agent_idle (#808)", () => {
    const result = classifyPaneActivity([
      "❯ ",
      "  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_status_bar");
  });

  it("classifies idle Claude bypass permissions, plan mode, and shortcut footers as agent_idle (#808)", () => {
    for (const footer of [
      "  ⏵⏵ auto mode on (shift+tab to cycle)",
      "  -- NORMAL -- ⏵⏵ auto mode on (shift+tab to cycle)",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
      "  -- INSERT -- ⏵⏵ bypass permissions on (shift+tab to cycle)",
      "  ⏸ plan mode on (shift+tab to cycle)",
      "  -- INSERT -- ⏸ plan mode on (shift+tab to cycle)",
    ]) {
      const result = classifyPaneActivity([
        "❯ ",
        footer,
      ].join("\n"));
      expect(result.state).toBe("agent_idle");
      expect(result.reason).toBe("idle_status_bar");
    }
  });

  it("classifies typed Claude prompt text above an auto mode footer as attention, not idle (#808)", () => {
    const result = classifyPaneActivity([
      "❯ I am still typing a message",
      "  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("prompt_draft");
    expect(result.evidence).toContain("still typing");
  });

  it("does not classify working Claude seat in auto mode as idle when mid-work evidence is present (#808)", () => {
    const result = classifyPaneActivity([
      "✻ Thinking… (15s)",
      "❯ ",
      "  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n"));

    expect(result.state).toBe("agent_active");
    expect(result.reason).toBe("mid_work_pattern");
  });

  it("recognizes unframed idle Claude seat in auto mode with vim prefix (#808)", () => {
    const result = classifyPaneActivity([
      "● Ready.",
      "",
      "❯ ",
      "  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
  });

  it("classifies an earlier selection question above an empty composer with a suffixed shortcut footer as selection_prompt (#808)", () => {
    const result = classifyPaneActivity([
      "❯ 1. First option",
      "  2. Second option",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
      "────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────",
      "  ? for shortcuts · 2 shells",
    ].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("selection_prompt");
  });

  it("does not treat a prior submitted Codex prompt separated from the footer by a blank as a draft", () => {
    const result = classifyPaneActivity([
      "› Summarize recent commits",
      "",
      "  gpt-5.5 xhigh fast · Context [████ ] · ~/code/projects/openrig",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_status_bar");
  });

  it("does not classify stale active scrollback as active when current idle footer is below it", () => {
    const result = classifyPaneActivity([
      "◦ Working (9m 26s • esc to interrupt) · 6 background terminals running",
      "",
      "› Use /skills to list available skills",
      "",
      "  gpt-5.5 xhigh fast · Context [█▉   ] · ~/code/projects/openrig",
    ].join("\n"));

    expect(result.state).toBe("agent_idle");
  });

  it.each([
    "✶ Synthesizing… (6s · ↑ 284 tokens · thinking)",
    "✢ Reviewing... (3s · ↓ 107 tokens · thinking)",
  ])("classifies Claude Code thinking status as agent_active without depending on the status verb: %s", (statusLine) => {
    const result = classifyPaneActivity([
      "⏺ Skill(openrig-user)",
      "  ⎿  Successfully loaded skill",
      "",
      statusLine,
      "",
      "──────────────────────────────────────── dev-impl@implementation-pair-slice19 ──",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────",
      "  paste again to expand                                      ◉ xhigh · /effort",
    ].join("\n"));

    expect(result.state).toBe("agent_active");
    expect(result.reason).toBe("mid_work_pattern");
    expect(result.evidence).toContain("thinking");
  });

  it("does not classify tmux focus-events guidance as idle", () => {
    const result = classifyPaneActivity("tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach");

    expect(result.state).toBe("unknown");
    expect(result.reason).toBe("no_activity_signal");
  });

  it("does not classify stale idle footer as idle when current active work is below it", () => {
    const result = classifyPaneActivity([
      "  gpt-5.5 xhigh fast · Context [████ ] · ~/code/projects/openrig",
      "",
      "• Reading 1 file...",
      "",
      "◦ Working (0m 3s • esc to interrupt)",
    ].join("\n"));

    expect(result.state).toBe("agent_active");
  });

  it("classifies empty capture as unknown", () => {
    const result = classifyPaneActivity("\n\n");

    expect(result.state).toBe("unknown");
    expect(result.reason).toBe("empty_capture");
  });

  // #79 — Codex 0.153 variants draw the composer prompt as `»`. The shared
  // glyph set (composer-prompts.ts) must classify it exactly like `❯`/`›`.
  it("classifies a `»` composer as idle", () => {
    const result = classifyPaneActivity(["prior output", "» "].join("\n"));

    expect(result.state).toBe("agent_idle");
    expect(result.reason).toBe("idle_prompt");
  });

  it("classifies a `»` draft above the Codex footer as a prompt draft", () => {
    const result = classifyPaneActivity([
      "prior output",
      "» half typed input",
      "  gpt-5.5 xhigh fast · Context [████ ] · ~/code/projects/openrig",
    ].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("prompt_draft");
  });

  it("classifies a `»` numbered selection as attention", () => {
    const result = classifyPaneActivity(["» 1. Yes", "  2. No"].join("\n"));

    expect(result.state).toBe("attention");
    expect(result.reason).toBe("selection_prompt");
  });
});

describe("shared composer matchers", () => {
  it("hasExpectedStagedText matches Claude `❯` staged text", () => {
    expect(hasExpectedStagedText("prior\n❯ deploy the release\n────────────\nhint", "deploy the release", "claude-code")).toBe(true);
  });

  it("hasExpectedStagedText matches Codex `›` staged text", () => {
    expect(hasExpectedStagedText("prior\n› deploy the release\n", "deploy the release", "codex")).toBe(true);
  });

  it("hasExpectedStagedText matches Codex 0.153 `»` staged text", () => {
    expect(hasExpectedStagedText("prior\n» deploy the release\n", "deploy the release", "codex")).toBe(true);
  });

  it("hasExpectedStagedText reads a Claude draft whose continuation starts with a Codex glyph", () => {
    const pane = [
      "prior output",
      "❯ please check this:",
      "› run the tests",
      "────────────",
      "hint bar",
    ].join("\n");
    // Runtime-scoped markers: the `›` continuation is part of the Claude draft,
    // not a second composer. The union-only read would take the `›` line as the
    // input marker and lose the drafted head.
    expect(hasExpectedStagedText(pane, "please check this:\n› run the tests", "claude-code")).toBe(true);
  });

  it("hasExpectedStagedText never treats a numbered selection as staged input", () => {
    expect(hasExpectedStagedText("prior\n❯ 1. Yes\n", "Yes", "claude-code")).toBe(false);
    expect(hasExpectedStagedText("prior\n» 1. Yes\n", "Yes", "codex")).toBe(false);
    // The broad prefix exclusion also catches compact options (`1.Yes`), which
    // the draft/selection classifier's spaced pattern deliberately does not.
    expect(hasExpectedStagedText("prior\n❯ 1.Yes\n", "Yes", "claude-code")).toBe(false);
    expect(hasExpectedStagedText("prior\n› 2.No\n", "2.No", "codex")).toBe(false);
  });

  it("inspectStartupStagedText reads a `»` composer body", () => {
    const pane = [
      "Previous turn",
      "» hello world",
      "────────────",
      "shift+tab to cycle",
    ].join("\n");

    expect(inspectStartupStagedText(pane, "hello world", "codex")).toBe("staged");
    expect(inspectStartupStagedText(pane, "something else", "codex")).toBe("unverified");
  });

  it("inspectStartupStagedText excludes a compact numbered option", () => {
    const pane = ["Previous turn", "❯ 1.Yes", "────────────", "shift+tab to cycle"].join("\n");

    expect(inspectStartupStagedText(pane, "1.Yes", "claude-code")).toBe("unverified");
  });

  // Review round 2 (mvschwarz on #635): with no runtime there is no way to say
  // which mixed-glyph line is the live composer, so the union read must fail
  // closed exactly as the pre-shared-matcher check did.
  it("unknown runtime refuses a mixed-glyph composer block", () => {
    const separators: string[][] = [[], [""], ["────────────"]];
    for (const separator of separators) {
      for (const glyph of ["›", "»"]) {
        const pane = [
          "❯ unrelated first line",
          ...separator,
          `${glyph} expected text`,
          "────────────",
          "shift+tab to cycle",
        ].join("\n");

        expect(hasExpectedStagedText(pane, "expected text")).toBe(false);
        expect(inspectStartupStagedText(pane, "expected text")).toBe("unverified");
      }
    }
  });
});

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendMessage: (target: string, text: string) => Promise<TmuxResult>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  submitInput: (target: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (paneId: string, lines?: number, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }) => Promise<string | null>;
  getPaneCommand: (paneId: string) => Promise<string | null>;
}>): TmuxAdapter {
  const hasSession = overrides?.hasSession ?? (() => Promise.resolve(true));
  return stubOf<TmuxAdapter>({
    hasSession,
    // Derived classified probe (OPR.0.5.4.2): present/absent from the mock's
    // hasSession; a throwing hasSession propagates (the fail-closed class).
    probeSession: async (name: string) =>
      (await hasSession(name)) ? { state: "present" as const } : { state: "absent" as const },
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: overrides?.sendText ?? (() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: overrides?.sendKeys ?? (() => Promise.resolve({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (() => Promise.resolve("idle prompt\n❯ ")),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    startPipePane: () => Promise.resolve({ ok: true as const }),
    stopPipePane: () => Promise.resolve({ ok: true as const }),
    getPanePid: () => Promise.resolve(null),
    getPaneCommand: overrides?.getPaneCommand ?? (() => Promise.resolve(null)),
  });
}

describe("SessionTransport", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  });

  afterEach(() => {
    db.close();
  });

  function createTransport(tmux?: TmuxAdapter, overrides?: {
    wallClock?: Clock;
    agentActivityStore?: AgentActivityStore;
    sleep?: (ms: number) => Promise<void>;
    waitForIdlePollMs?: number;
    now?: () => Date;
    storeFailureCode?: (error: unknown) => string | null;
  }) {
    return new SessionTransport({ clock: overrides?.now ? clockFromDate(overrides.now) : systemClock, wallClock: systemClock, waitClock: { nowMs: () => Date.now() }, seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),

      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: tmux ?? mockTmux(),
      ...overrides,
      seatHistory: new SqliteSeatHistoryFacts(db),
    });
  }

  function seedCanonicalRig(runtime = "claude-code") {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      role: "worker", runtime,
    });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@my-rig" });
    return { rig, node, session };
  }

  function seedLegacyRig() {
    const rig = rigRepo.createRig("r00-legacy");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker-a"), {
      role: "worker", runtime: "claude-code",
    });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r00-legacy-worker-a"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "r00-legacy-worker-a" });
    return { rig, node, session };
  }

  function seedExternalCliRig() {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, mintLogicalId("orch1.lead"), {
      role: "orchestrator",
      runtime: "claude-code",
    });
    const session = sessionRegistry.registerClaimedSession(node.id, "orch1-lead@rigged-buildout");
    seedSeatBinding(sessionRegistry, node.id, {
      attachmentType: "external_cli",
      externalSessionName: mintSessionName("orch1-lead@rigged-buildout"),
    });
    return { rig, node, session };
  }

  // Test 1: send calls sendText -> delay -> sendKeys Enter
  it("send calls sendText then sendKeys Enter with delay", async () => {
    seedCanonicalRig();
    const callOrder: string[] = [];
    const tmux = mockTmux({
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => { callOrder.push("sendText"); return Promise.resolve({ ok: true }); },
      get submitInput() { return submitAlias(this); },
      sendKeys: (_t, keys) => { callOrder.push(`sendKeys:${keys.join(",")}`); return Promise.resolve({ ok: true }); },
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");
    expect(result.ok).toBe(true);
    expect(callOrder).toEqual(["sendText", "sendKeys:Enter"]);
  });

  it("i7zx4: a Claude composer of faint words split by a PLAIN space is a draft; the default send refuses and pastes nothing", async () => {
    seedCanonicalRig();
    const layout = (prompt: string) => ["● Done.", "", "─".repeat(40), prompt, "─".repeat(40), "", "  ⏵⏵ accept edits on (shift+tab to cycle)", ""].join("\n");
    const run = async (styledPrompt: string) => {
      const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({
        capturePaneContent: (_pane: string, _lines?: number, opts?: { escapeSequences?: boolean }) =>
          Promise.resolve(opts?.escapeSequences ? layout(styledPrompt) : layout("❯\u00a0yes run")),
        sendText,
      });
      const result = await createTransport(tmux).send("dev-impl@my-rig", "hello");
      return { result, pasted: sendText.mock.calls.length };
    };
    // Controls: an all-faint suggestion sends; an all-plain draft is refused.
    expect((await run("❯\u00a0\x1b[2myes run\x1b[0m")).pasted).toBe(1);
    const plain = await run("❯\u00a0yes run");
    expect(plain.result.reason).toBe("target_needs_input");
    expect(plain.pasted).toBe(0);
    // The mixed frame: faint "yes", one plain space, faint "run". Must be refused like a draft.
    const mixed = await run("❯\u00a0\x1b[2myes\x1b[0m \x1b[2mrun\x1b[0m");
    expect(mixed.result.reason).toBe("target_needs_input");
    expect(mixed.pasted).toBe(0);
  });

  it("i7zx4: send with wait-for-idle refuses a composer of faint words around a PLAIN space (the wait loop and its last recheck)", async () => {
    seedCanonicalRig();
    const layout = (prompt: string) => ["● Done.", "", "─".repeat(40), prompt, "─".repeat(40), "", "  ⏵⏵ accept edits on (shift+tab to cycle)", ""].join("\n");
    const run = async (styledPrompt: string) => {
      const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({
        capturePaneContent: (_pane: string, _lines?: number, opts?: { escapeSequences?: boolean }) =>
          Promise.resolve(opts?.escapeSequences ? layout(styledPrompt) : layout("❯\u00a0yes run")),
        sendText,
      });
      const transport = createTransport(tmux, { sleep: () => Promise.resolve(undefined), waitForIdlePollMs: 1 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      return { result, pasted: sendText.mock.calls.length };
    };
    expect((await run("❯\u00a0\x1b[2myes run\x1b[0m")).pasted).toBe(1); // control: an all-faint suggestion is idle
    const plain = await run("❯\u00a0yes run");
    expect(plain.result.reason).toBe("target_needs_input"); // control: a plain draft
    expect(plain.pasted).toBe(0);
    const mixed = await run("❯\u00a0\x1b[2myes\x1b[0m \x1b[2mrun\x1b[0m");
    expect(mixed.result.reason).toBe("target_needs_input");
    expect(mixed.pasted).toBe(0);
  });

  it("sends with a fixed delivery ID when the fixture has no outbox table", async () => {
    seedCanonicalRig();
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = createTransport(mockTmux({ sendText }));
    const result = await transport.send("dev-impl@my-rig", "hello", { deliveryId: "fixed-id" });
    expect(result.ok).toBe(true);
    expect(sendText).toHaveBeenCalledOnce();
  });

  // Test 2: send to canonical session name resolves correctly
  it("send to canonical session name resolves correctly", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ sendText: sendTextSpy });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "message");
    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalledWith("dev-impl@my-rig", "message");
  });

  // Test 3: send to legacy session name resolves correctly
  it("send to legacy session name resolves correctly", async () => {
    seedLegacyRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ sendText: sendTextSpy });
    const transport = createTransport(tmux);

    const result = await transport.send("r00-legacy-worker-a", "message");
    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalledWith("r00-legacy-worker-a", "message");
  });

  // Test 4: send to missing session returns error with guidance
  it("send to missing session returns error with guidance", async () => {
    const tmux = mockTmux({ hasSession: () => Promise.resolve(false) });
    const transport = createTransport(tmux);

    const result = await transport.send("nonexistent", "hello");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("session_missing");
    expect(result.error).toContain("not found");
    expect(result.error).toContain("rig ps");
  });

  // Test 5: send where sendKeys Enter fails returns "text visible but not submitted"
  it("send where Enter fails returns submit_failed with guidance", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => Promise.resolve({ ok: false, code: "session_not_found", message: "session died" }),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("submit_failed");
    expect(result.error).toContain("visible");
    expect(result.error).toContain("not submitted");
  });

  // Test 6: send with verify captures pane and checks for text
  it("send with verify checks pane for sent text", async () => {
    seedCanonicalRig();
    let captureCount = 0;
    const tmux = mockTmux({
      capturePaneContent: () => {
        captureCount++;
        return Promise.resolve(captureCount < 3 ? "some output\n❯ " : "some output\nhello\n❯ ");
      },
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello", { verify: true });
    expect(result.ok).toBe(true);
    expect(result.verified).toBe(true);
    // OPR.99.0.6.3: a confirmed render is the strong positive outcome.
    expect(result.outcome).toBe("delivered");
  });

  it.each(["new render", "unchanged render", "additional render", "indentation-only redraw", "different message"])(
    "send with verify compares indented multiline envelopes: %s",
    async (mode) => {
      seedCanonicalRig();
      const message = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 2026-10-11T05:00:00Z\n---\nPlease check this task.";
      // Claude renders submitted multiline messages with two-space continuation indentation.
      const rendered = "❯ " + message.split("\n").join("\n  ");
      let submitted = false;
      const prior = mode === "new render" || mode === "different message" ? "prior output"
        : mode === "indentation-only redraw" ? "❯ " + message : rendered;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => {
          if (submitted && mode === "indentation-only redraw") return Promise.resolve(rendered + "\n❯ ");
          const added = submitted && mode !== "unchanged render" ? "\n" + (
            mode === "different message" ? rendered.replace("To: dev-impl", "To: other-seat") : rendered
          ) : "";
          return Promise.resolve(prior + added + "\n❯ ");
        },
      });
      const transport = createTransport(tmux, { sleep: () => Promise.resolve(undefined) });

      const result = await transport.send("dev-impl@my-rig", message, { verify: true });

      expect(result.ok).toBe(true);
      const expectedVerified = mode === "new render" || mode === "additional render";
      expect(result.verified).toBe(expectedVerified);
      expect(result.outcome).toBe(expectedVerified ? "delivered" : "rendered-unconfirmed");
    },
  );

  it("send with verify does not false-positive on pre-existing pane content", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("prior output\nhello\n❯ "),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello", { verify: true });

    expect(result.ok).toBe(true);
    expect(result.verified).toBe(false);
    // OPR.99.0.6.3: text + Enter both succeeded, only the render re-confirm
    // missed — the honest middle, NOT a failure.
    expect(result.outcome).toBe("rendered-unconfirmed");
  });

  it.each(["same envelope, different body", "unsent composer", "old transcript plus unsent copy", "quoted prompt in composer"])(
    "send with verify rejects false confirmation: %s",
    async (mode) => {
      seedCanonicalRig();
      const message = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 10-11 05:00Z\n---\nPlease check this task.";
      const rendered = "❯ " + message.split("\n").join("\n  ");
      const composer = "────────────────────\n" + rendered +
        (mode === "quoted prompt in composer" ? "\n  ❯ quoted prompt" : "") + "\n────────────────────\n? for shortcuts";
      const prior = mode === "old transcript plus unsent copy" ? rendered + "\n" : "";
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve(prior + (submitted
          ? mode === "same envelope, different body"
            ? rendered.replace("Please check this task.", "Please check a different task.") + "\n❯ "
            : composer
          : "❯ ")),
      });
      const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
        .send("dev-impl@my-rig", message, { verify: true });
      expect(result).toMatchObject({ ok: true, verified: false, outcome: "rendered-unconfirmed" });
    },
  );

  it.each(["different tail", "full message", "truncated message"])(
    "send with verify compares the full envelope after a long shared opening: %s",
    async (mode) => {
      seedCanonicalRig();
      const message = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 10-11 05:00Z\n---\n" +
        "A shared opening longer than forty characters belongs to both messages.\nRequested tail.";
      const rendered = "❯ " + message.split("\n").join("\n  ");
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve(!submitted ? "❯ " :
          (mode === "different tail" ? rendered.replace("Requested tail.", "Other tail.")
            : mode === "truncated message" ? rendered.split("\n").slice(0, -1).join("\n") : rendered) + "\n❯ "),
      });
      const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
        .send("dev-impl@my-rig", message, { verify: true });
      expect(result).toMatchObject({ ok: true, verified: mode === "full message",
        outcome: mode === "full message" ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it.each(["wrapped full", "wrapped wrong tail", "wrapped staged", "wrapped redraw"])(
    "send with verify compares full envelopes across wrapping: %s",
    async (mode) => {
      seedCanonicalRig();
      const message = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 10-11 05:00Z\n---\n" +
        "This long shared opening exceeds forty characters and wraps at a word boundary. Requested tail.";
      const rendered = "❯ " + message.split("\n").join("\n  ");
      const wrapped = rendered.replace("and wraps", "and\n  wraps");
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve(!submitted
          ? (mode === "wrapped redraw" ? rendered + "\n❯ " : "❯ ")
          : (mode === "wrapped wrong tail" ? wrapped.replace("Requested tail.", "Other tail.") : wrapped) +
            (mode === "wrapped staged" ? "\n────────────────────\n? for shortcuts" : "\n❯ ")),
      });
      const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
        .send("dev-impl@my-rig", message, { verify: true });
      expect(result).toMatchObject({ ok: true, verified: mode === "wrapped full",
        outcome: mode === "wrapped full" ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it.each(["same-line suffix", "next-line suffix", "exact block", "canonical suffix", "canonical exact", "footer suffix"])(
    "send with verify counts complete envelope blocks: %s",
    async (mode) => {
      seedCanonicalRig();
      const header = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 10-11 05:00Z\n---\n";
      const footer = "\n---\n↩ Reply: rig send sender-agent@demo '...'";
      const canonical = mode.startsWith("canonical") || mode === "footer suffix";
      const message = header + "Requested body." + (canonical ? footer : "");
      let rendered = message;
      if (mode === "same-line suffix") rendered += " Extra body.";
      if (mode === "next-line suffix") rendered += "\nExtra body.";
      if (mode === "canonical suffix") rendered = rendered.replace("Requested body.", "Requested body. Extra body.");
      if (mode === "footer suffix") rendered += " Extra footer text.";
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve(!submitted ? "❯ " : "❯ " + rendered.split("\n").join("\n  ") + "\n❯ "),
      });
      const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
        .send("dev-impl@my-rig", message, { verify: true, actorSession: "sender-agent@demo" });
      const verified = mode === "exact block" || mode === "canonical exact";
      expect(result).toMatchObject({ ok: true, verified, outcome: verified ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it.each(["From suffix", "Claude quote suffix", "Codex quote suffix", "empty framed input", "quoted framed draft"])(
    "send with verify retains columns at envelope and composer boundaries: %s",
    async (mode) => {
      seedCanonicalRig();
      const message = "From: sender-agent@demo\nTo: dev-impl@my-rig\n---\nRequested body.\n---\n↩ Reply: rig send sender-agent@demo '...'";
      const suffix = mode === "From suffix" ? "\nFrom: extra body text"
        : mode === "Claude quote suffix" ? "\n❯ extra quoted body"
        : mode === "Codex quote suffix" ? "\n› extra quoted body" : "";
      const rendered = "❯ " + (message + suffix).split("\n").join("\n  ");
      const framed = "\n────────────────────\n❯ " + (mode === "quoted framed draft" ? "draft\n  ❯ quoted prompt" : "") +
        "\n────────────────────\n? for shortcuts";
      const verified = mode === "empty framed input" || mode === "quoted framed draft";
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve(!submitted ? "❯ " : rendered + (verified ? framed : "\n❯ ")),
      });
      const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
        .send("dev-impl@my-rig", message, { verify: true, actorSession: "sender-agent@demo" });
      expect(result).toMatchObject({ ok: true, verified, outcome: verified ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it.each(["Claude reply", "Claude status", "Claude spinner", "Claude dotted status", "Claude thinking", "Codex plain output", "blank-separated reply", "Codex reply", "Codex status", "quoted reply suffix", "quoted status suffix", "plain suffix", "assistant quotes envelope", "assistant quotes prompt then envelope", "next incoming after reply"])(
    "send with verify separates user envelopes from agent output: %s",
    async (mode) => {
      seedCanonicalRig();
      const message = "From: sender-agent@demo\nTo: dev-impl@my-rig\n---\nRequested body.\n---\n↩ Reply: rig send sender-agent@demo '...'";
      const render = (text: string) => "❯ " + text.split("\n").join("\n  ");
      const marker = mode === "Claude status" ? "✻ Working… (2s · thinking)"
        : mode === "Claude spinner" ? "⠋ Processing"
        : mode === "Claude dotted status" ? "· Working… (2s · thinking)"
        : mode === "Claude thinking" ? "✻ Thinking… (esc to interrupt)"
        : mode === "Codex plain output" ? "Assistant output without a role glyph"
        : mode === "Codex reply" ? "• Agent reply"
        : mode === "Codex status" ? "◦ Working (2s • esc to interrupt)" : "⏺ Agent reply";
      let output = render(message) + "\n" + marker;
      if (mode === "Codex plain output") output = output.replace(/^❯/, "›");
      if (mode === "Claude thinking" || mode === "blank-separated reply") output = render(message) + "\n\n" + marker + "\n";
      if (mode === "quoted reply suffix") output = render(message + "\n⏺ quoted reply");
      if (mode === "quoted status suffix") output = render(message + "\n◦ Working (2s • esc to interrupt)");
      if (mode === "plain suffix") output = message + "\n⏺ extra plain body";
      if (mode === "assistant quotes envelope") output = render(message.replace("Requested body.", "Other body.")) + "\n⏺ Agent reply\n" + message;
      if (mode === "assistant quotes prompt then envelope") output = render(message.replace("Requested body.", "Other body.")) + "\n⏺ Agent reply\n❯ example command\n" + message;
      if (mode === "next incoming after reply") output = render(message.replace("Requested body.", "Other body.")) + "\n⏺ Agent reply\n" + render(message);
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve(!submitted ? "❯ " : output + "\n────────────────────\n❯ \n────────────────────\n? for shortcuts"),
      });
      const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
        .send("dev-impl@my-rig", message, { verify: true, actorSession: "sender-agent@demo" });
      const verified = ["Claude reply", "Claude status", "Claude spinner", "Claude dotted status", "Claude thinking", "Codex plain output", "blank-separated reply", "Codex reply", "Codex status", "next incoming after reply"].includes(mode);
      expect(result).toMatchObject({ ok: true, verified, outcome: verified ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it("send with verify keeps raw multiline captures free of joined-line padding", async () => {
    seedCanonicalRig();
    const message = "First logical line.\nSecond logical line crosses forty characters.";
    let submitted = false;
    const captures: unknown[] = [];
    const tmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
      capturePaneContent: (_session, _lines, options) => {
        captures.push(options);
        const first = options?.joinWrappedLines ? "First logical line.          " : "First logical line.";
        return Promise.resolve(!submitted ? "❯ " : "❯ " + first + "\n  Second logical line crosses forty characters.\n❯ ");
      },
    });
    const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
      .send("dev-impl@my-rig", message, { verify: true });
    expect(result).toMatchObject({ ok: true, verified: true, outcome: "delivered" });
    expect(captures.every(options => options === undefined)).toBe(true);
  });

  it.each(["raw", "envelope without timestamp"])("send with verify excludes current input: %s", async (mode) => {
    seedCanonicalRig();
    const message = mode === "raw" ? "Please check this task."
      : "From: sender-agent@demo\nTo: dev-impl@my-rig\n---\nPlease check this task.";
    let submitted = false;
    const tmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
      capturePaneContent: () => Promise.resolve(submitted ? "❯ " + message.split("\n").join("\n  ") : "❯ "),
    });
    const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
      .send("dev-impl@my-rig", message, { verify: true });
    expect(result).toMatchObject({ ok: true, verified: false, outcome: "rendered-unconfirmed" });
  });

  it.each(["❯", "›", "»"].flatMap(glyph =>
    ["raw staged", "raw submitted", "envelope staged", "envelope submitted", "quoted draft", "quoted prompt in draft", "after reply", "flat transcript boundary"]
      .map(mode => [glyph, mode] as const),
  ))("send verification recognises composer %s: %s", async (glyph, mode) => {
    seedCanonicalRig(glyph === "❯" ? "claude-code" : "codex");
    const message = mode.startsWith("raw") ? "Please check this task."
      : "From: sender-agent@demo\nTo: dev-impl@my-rig\n---\nPlease check this task.";
    const render = (text: string) => glyph + " " + text.split("\n").join("\n  ");
    const verified = mode === "raw submitted" || mode === "envelope submitted" || mode === "after reply" || mode === "flat transcript boundary";
    let submitted = false;
    const tmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
      capturePaneContent: () => {
        if (!submitted) return Promise.resolve("Prior output\n" + glyph + " ");
        if (mode === "quoted draft") return Promise.resolve(glyph + " Check this envelope:\n  " + message.split("\n").join("\n  "));
        if (mode === "quoted prompt in draft") return Promise.resolve(render(message) + "\n  " + glyph + " quoted prompt");
        if (mode === "flat transcript boundary") return Promise.resolve(message + "\n" + glyph + " previous input\nAgent reply\n" + glyph + " ");
        const previous = mode === "after reply"
          ? render(message.replace("Please check this task.", "A different task.")) + "\nAgent reply\n" : "";
        return Promise.resolve(previous + render(message) + (verified ? "\n" + glyph + " " : ""));
      },
    });
    const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
      .send("dev-impl@my-rig", message, { verify: true });
    expect(result).toMatchObject({ ok: true, verified,
      outcome: verified ? "delivered" : "rendered-unconfirmed" });
  });

  it.each([
    ["raw", "same-column below draft"], ["raw", "below framed draft"],
    ["envelope", "same-column below draft"], ["envelope", "below framed draft"],
    ["envelope", "assistant quoted envelope"],
    ["envelope", "flat body »"], ["envelope", "flat body ›"], ["envelope", "flat body ❯"],
  ])("Claude verification keeps existing boundaries: %s %s", async (kind, shape) => {
    const rig = rigRepo.createRig("verification");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const address = "worker@verification";
    const session = sessionRegistry.registerSession(node.id, mintSessionName(address));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: address });
    let message = kind === "raw" ? "Check the blue ledger, then report its total."
      : `From: sender@fixture\nTo: ${address}\nSent: 10-13 10:00Z\n---\nCheck the blue ledger.\nReport its total.\n---\n↩ Reply: rig send sender@fixture '...'`;
    const render = (glyph: string, text: string) => glyph + " " + text.split("\n").join("\n  ");
    let post = render("❯", message) + "\n» reply quotation below live input";
    if (shape === "below framed draft") post = "────────────────────\n" + render("❯", message) + "\n────────────────────\n? for shortcuts\n» later quote";
    if (shape === "assistant quoted envelope") post = "❯ Different request\nAssistant reply with quotation:\n" + render("»", message) + "\n❯ ";
    if (shape.startsWith("flat body")) {
      message = message.replace("Check the blue ledger.", shape.slice(-1) + " Check the blue ledger.");
      post = message + "\n❯ ";
    }
    let submitted = false;
    const tmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
      capturePaneContent: () => Promise.resolve(submitted ? post : "❯ "),
    });
    const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) }).send(address, message, { verify: true, ...(kind === "envelope" ? { actorSession: "sender@fixture" } : {}) });
    const verified = shape === "flat body »";
    expect(result).toMatchObject({ ok: true, verified,
      outcome: verified ? "delivered" : "rendered-unconfirmed" });
  });

  it("unknown-runtime verification keeps existing boundaries", async () => {
    const { node } = seedCanonicalRig();
    db.prepare("UPDATE nodes SET runtime = NULL WHERE id = ?").run(node.id);
    expect(db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(node.id)).toEqual({ runtime: null });
    const message = "Check the blue ledger, then report its total.";
    let submitted = false;
    const tmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
      capturePaneContent: () => Promise.resolve(submitted ? "❯ " + message + "\n» reply quotation below live input" : "❯ "),
    });
    const result = await createTransport(tmux, { sleep: () => Promise.resolve(undefined) })
      .send("dev-impl@my-rig", message, { verify: true });
    expect(result).toMatchObject({ ok: true, verified: false, outcome: "rendered-unconfirmed" });
  });

  // OPR.99.0.6.3 — honest delivery-outcome vocabulary
  it("verify capture throwing after a successful send is the middle outcome, not a failure", async () => {
    seedCanonicalRig();
    let captureCount = 0;
    const tmux = mockTmux({
      capturePaneContent: () => {
        captureCount++;
        // Pre-verify + mid-work captures succeed; the post-send verify capture throws
        // (e.g. pane busy mid-redraw).
        if (captureCount >= 3) return Promise.reject(new Error("pane busy"));
        return Promise.resolve("some output\n❯ ");
      },
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello", { verify: true });
    expect(result.ok).toBe(true);
    expect(result.verified).toBe(false);
    expect(result.outcome).toBe("rendered-unconfirmed");
  });

  it("DISCRIMINATOR: a redraw-race send and a genuine transport failure surface differently", async () => {
    seedCanonicalRig();
    // Redraw-race: send + submit succeed, post-capture cannot re-confirm.
    const racyTmux = mockTmux({
      capturePaneContent: () => Promise.resolve("prior output\nhello\n❯ "),
    });
    const middle = await createTransport(racyTmux).send("dev-impl@my-rig", "hello", { verify: true });

    // Genuine transport failure: Enter does not land.
    const brokenTmux = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => Promise.resolve({ ok: false, code: "session_not_found", message: "session died" }),
    });
    const failure = await createTransport(brokenTmux).send("dev-impl@my-rig", "hello", { verify: true });

    // The acceptance criterion: the two states are NOT equal in surfaced outcome.
    expect(middle.ok).toBe(true);
    expect(middle.outcome).toBe("rendered-unconfirmed");
    expect(failure.ok).toBe(false);
    expect(failure.outcome).toBe("failed");
    expect(middle.outcome).not.toBe(failure.outcome);
  });

  it("send_failed and submit_failed carry outcome 'failed' (vocabulary symmetry, ok:false unchanged)", async () => {
    seedCanonicalRig();
    const noPaste = mockTmux({
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => Promise.resolve({ ok: false, code: "session_not_found", message: "gone" }),
    });
    const sendFailed = await createTransport(noPaste).send("dev-impl@my-rig", "hello");
    expect(sendFailed.ok).toBe(false);
    expect(sendFailed.reason).toBe("send_failed");
    expect(sendFailed.outcome).toBe("failed");

    const noEnter = mockTmux({
      get submitInput() { return submitAlias(this); },
      sendKeys: () => Promise.resolve({ ok: false, code: "session_not_found", message: "gone" }),
    });
    const submitFailed = await createTransport(noEnter).send("dev-impl@my-rig", "hello");
    expect(submitFailed.ok).toBe(false);
    expect(submitFailed.reason).toBe("submit_failed");
    expect(submitFailed.outcome).toBe("failed");
  });

  it("send without verify carries no outcome field (additive, verify-scoped)", async () => {
    seedCanonicalRig();
    const transport = createTransport(mockTmux());
    const result = await transport.send("dev-impl@my-rig", "hello");
    expect(result.ok).toBe(true);
    expect(result.outcome).toBeUndefined();
  });

  // Test 7: send with mid-work detected → DELIVER WITH ADVISORY (OPR.0.4.3.28 fast-follow —
  // mid_work downgraded from a hard refuse to a non-blocking advisory; busy is not a block).
  it("send with mid-work detected DELIVERS with a non-blocking advisory (not a refusal)", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("Working on task...\n⠋ Processing files\nesc to interrupt"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("mid-task");
    expect(result.warning).toContain("busy is advisory");
    expect(sendTextSpy).toHaveBeenCalled();
  });

  // Test 8: --force on a mid-work pane still sends (now a back-compat no-op — the default path
  // already delivers-with-advisory, so --force changes nothing but must not break).
  it("send with mid-work + force still sends anyway (--force is a back-compat no-op now)", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("Working on task...\n⠋ Processing\nesc to interrupt"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello", { force: true });
    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("send with wait-for-idle waits through running pane activity and sends after idle", async () => {
    seedCanonicalRig();
    const callOrder: string[] = [];
    let captureCount = 0;
    const sendTextSpy = vi.fn(() => {
      callOrder.push("sendText");
      return Promise.resolve({ ok: true as const });
    });
    const tmux = mockTmux({
      capturePaneContent: () => {
        callOrder.push("capture");
        captureCount++;
        return Promise.resolve(captureCount === 1
          ? "Working on task...\n⠋ Processing files\nesc to interrupt"
          : "› Use /skills to list available skills\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig");
      },
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
      get submitInput() { return submitAlias(this); },
      sendKeys: () => {
        callOrder.push("sendKeys");
        return Promise.resolve({ ok: true as const });
      },
    });
    const transport = createTransport(tmux, {
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.activity?.state).toBe("idle");
    expect(sendTextSpy).toHaveBeenCalledWith("dev-impl@my-rig", "hello");
    expect(callOrder).toEqual(["capture", "capture", "sendText", "sendKeys"]);
  });

  it("send with wait-for-idle waits through current Claude thinking evidence and sends after idle", async () => {
    seedCanonicalRig();
    const callOrder: string[] = [];
    let captureCount = 0;
    const sendTextSpy = vi.fn(() => {
      callOrder.push("sendText");
      return Promise.resolve({ ok: true as const });
    });
    const tmux = mockTmux({
      capturePaneContent: () => {
        callOrder.push("capture");
        captureCount++;
        return Promise.resolve(captureCount === 1
          ? [
              "⏺ Skill(openrig-user)",
              "  ⎿  Successfully loaded skill",
              "",
              "✶ Synthesizing… (6s · ↑ 284 tokens · thinking)",
              "",
              "──────────────────────────────────────── dev-impl@implementation-pair-slice19 ──",
              "❯ ",
              "────────────────────────────────────────────────────────────────────────────────",
              "  paste again to expand                                      ◉ xhigh · /effort",
            ].join("\n")
          : [
              "Ready for QA.",
              "",
              "──────────────────────────────────────── dev-impl@implementation-pair-slice19 ──",
              "❯ ",
              "────────────────────────────────────────────────────────────────────────────────",
              "  paste again to expand                                      ◉ xhigh · /effort",
            ].join("\n"));
      },
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
      get submitInput() { return submitAlias(this); },
      sendKeys: () => {
        callOrder.push("sendKeys");
        return Promise.resolve({ ok: true as const });
      },
    });
    const transport = createTransport(tmux, {
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.activity?.state).toBe("idle");
    expect(sendTextSpy).toHaveBeenCalledWith("dev-impl@my-rig", "hello");
    expect(callOrder).toEqual(["capture", "capture", "sendText", "sendKeys"]);
  });

  it.each([0, 5])("send with wait-for-idle times out on running activity without sending text (capture cost %ims)", async (captureCostMs) => {
    seedCanonicalRig();
    // These cases test expiry AFTER a running observation, not classification speed.
    // Freeze both the deadline clock and its race timer; advance only at the poll.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({
        capturePaneContent: () => {
          const end = performance.now() + captureCostMs;
          while (performance.now() < end) { /* controlled classification CPU cost */ }
          return Promise.resolve("Working on task...\n⠋ Processing files\nesc to interrupt");
        },
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
      });
      const sleep = vi.fn(async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); });
      const transport = createTransport(tmux, { sleep, waitForIdlePollMs: 1 });

      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 1 });

      expect(result.ok).toBe(false);
      expect(result.reason).toBe("wait_for_idle_timeout");
      expect(result.sent).toBe(false);
      expect(result.activity?.state).toBe("running");
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(result.attempts).toBe(2);
      expect(result.waitedMs).toBe(1);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 5])("send with wait-for-idle times out on persistent Claude thinking evidence without sending text (capture cost %ims)", async (captureCostMs) => {
    seedCanonicalRig();
    // These cases test expiry AFTER a running observation, not classification speed.
    // Freeze both the deadline clock and its race timer; advance only at the poll.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({
        capturePaneContent: () => {
          const end = performance.now() + captureCostMs;
          while (performance.now() < end) { /* controlled classification CPU cost */ }
          return Promise.resolve([
            "⏺ Skill(openrig-user)",
            "  ⎿  Initializing…",
            "",
            "✢ Reviewing... (3s · ↓ 107 tokens · thinking)",
            "",
            "──────────────────────────────────────── dev-impl@implementation-pair-slice19 ──",
            "❯ ",
            "────────────────────────────────────────────────────────────────────────────────",
            "  paste again to expand                                      ◉ xhigh · /effort",
          ].join("\n"));
        },
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
      });
      const sleep = vi.fn(async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); });
      const transport = createTransport(tmux, { sleep, waitForIdlePollMs: 1 });

      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 1 });

      expect(result.ok).toBe(false);
      expect(result.reason).toBe("wait_for_idle_timeout");
      expect(result.sent).toBe(false);
      expect(result.activity?.state).toBe("running");
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(result.attempts).toBe(2);
      expect(result.waitedMs).toBe(1);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("send with wait-for-idle hard-stops on attention prompts without sending text", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "Codex update available.",
        "",
        "› 1. Update now",
        "  2. Skip this version",
        "  3. Remind me later",
        "",
        "  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig",
      ].join("\n")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux, {
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.sent).toBe(false);
    expect(result.activity?.state).toBe("needs_input");
    expect(result.activity?.reason).toBe("selection_prompt");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  // D2: an UNKNOWN observation is retried within the caller's ONE deadline and never
  // authorizes the send. The wait loop reads Date.now(); a stepped clock makes the
  // deadline and the attempt count exact.
  function steppedClock() {
    let t = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => t);
    const slept: number[] = [];
    return { sleep: (ms: number) => { slept.push(ms); t += ms;  return Promise.resolve(); }, slept, restore: () => { spy.mockRestore(); } };
  }
  const IDLE_PANE = "› Use /skills to list available skills\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig";
  const BUSY_PANE = "Working on task...\n⠋ Processing files\nesc to interrupt";
  const MENU_PANE = ["Codex update available.", "", "› 1. Update now", "  2. Skip this version", "",
    "  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig"].join("\n");
  const UNREADABLE = Symbol("unreadable");
  function scriptedPanes(script: (string | typeof UNREADABLE)[]) {
    let i = 0;
    return () => {
      const step = must(script[Math.min(i++, script.length - 1)]);
      if (step === UNREADABLE) return Promise.reject(new Error("capture failed"));
      return Promise.resolve(step);
    };
  }

  it("send with wait-for-idle retries an unknown observation and sends once explicit idle arrives", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE, IDLE_PANE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: true, sent: true, attempts: 2, activity: { state: "idle" } });
      expect(clock.slept[0]).toBe(10); // one poll interval; the later sleep is the paste→Enter delay
      expect(sendTextSpy).toHaveBeenCalledTimes(1);
    } finally { clock.restore(); }
  });

  it("send with wait-for-idle still refuses a positive prompt that appears after an unknown observation", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE, MENU_PANE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: false, reason: "target_needs_input", sent: false, attempts: 2, activity: { state: "needs_input" } });
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });

  it("send with wait-for-idle on perpetual unknown keeps ONE deadline and reports the last unknown observation", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: false, reason: "target_activity_unknown", sent: false, attempts: 6, waitedMs: 50,
        activity: { state: "unknown", reason: "capture_failed" } });
      expect(result.error).toBe("Target activity could not be determined (capture_failed) when the 50ms wait ended (6 observations). No text was sent.");
      // The deadline is never renewed: total sleep equals the caller's timeout.
      expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(50);
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });

  it.each([
    ["busy then unknown", [BUSY_PANE, BUSY_PANE, BUSY_PANE, BUSY_PANE, BUSY_PANE, UNREADABLE], "target_activity_unknown", "unknown", /could not be determined \(capture_failed\) when the 50ms wait ended \(6 observations\)/],
    ["unknown then busy", [UNREADABLE, UNREADABLE, UNREADABLE, UNREADABLE, UNREADABLE, BUSY_PANE], "wait_for_idle_timeout", "running", /still busy \(.+\) when the 50ms wait ended \(6 observations\)/],
  ] as const)("send with wait-for-idle at the deadline names the LAST observation (%s)", async (_label, script, reason, state, message) => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([...script]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: false, reason, sent: false, attempts: 6, activity: { state } });
      expect(result.error).toMatch(message);
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });

  it("send with wait-for-idle refuses when the recipient binding changes during an unknown retry", async () => {
    const { node } = seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE, IDLE_PANE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, {
        sleep: async (ms) => { await clock.sleep(ms); seedSeatBinding(sessionRegistry, node.id, { tmuxPane: "%rebound" }); },
        waitForIdlePollMs: 10,
      });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: false, reason: "target_runtime_conflict", sent: false });
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });

  // review-r1's controls on #603 (bbf35f0a), kept verbatim in substance.
  it("R1-a: a deadline shorter than one poll still keeps ONE deadline (2 observations, total sleep = deadline)", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 5 });
      expect(result).toMatchObject({ ok: false, reason: "target_activity_unknown", sent: false, attempts: 2, waitedMs: 5 });
      expect(clock.slept).toEqual([5]);
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });

  it("R1-b: unknown up to the deadline, then explicit idle AT the deadline observation, sends exactly once", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE, UNREADABLE, UNREADABLE, UNREADABLE, UNREADABLE, IDLE_PANE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: true, sent: true, attempts: 6, activity: { state: "idle" } });
      expect(clock.slept.slice(0, 5).reduce((a, b) => a + b, 0)).toBe(50);
      expect(sendTextSpy).toHaveBeenCalledTimes(1);
    } finally { clock.restore(); }
  });

  it("R1-c: a positive prompt AT the deadline observation still refuses as needs-input, not as a timeout", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE, UNREADABLE, UNREADABLE, UNREADABLE, UNREADABLE, MENU_PANE]), sendText: sendTextSpy });
      const transport = createTransport(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: false, reason: "target_needs_input", sent: false, attempts: 6 });
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });

  it("R1-d: REAL timers: perpetual unknown never sends and returns within the deadline plus scheduling slack", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ capturePaneContent: scriptedPanes([UNREADABLE]), sendText: sendTextSpy });
    const transport = createTransport(tmux, { waitForIdlePollMs: 10 });
    // A starved event loop delays every timer at once. A 60 ms wait was consumed whole by one stall (the loop then
    // expires after ONE observation, correctly: none starts after the deadline), and the wall bound was a fixed 250 ms
    // of slack. So: a wait a stall does not swallow, and the overshoot measured against a control timer due at the same
    // instant, which is late by exactly the stall the loop suffered.
    const waitMs = 500;
    const t0 = performance.now();
    const control: Promise<number> = new Promise((resolve) => setTimeout(() => { resolve(performance.now() - t0); }, waitMs));
    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: waitMs });
    const wall = performance.now() - t0;
    const controlWall = await control;
    expect(result).toMatchObject({ ok: false, reason: "target_activity_unknown", sent: false });
    expect(must(result.waitedMs)).toBeGreaterThanOrEqual(waitMs);
    expect(must(result.attempts)).toBeGreaterThanOrEqual(2);
    expect(wall - controlWall).toBeLessThan(250);
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("R1-e: a non-positive or non-finite wait is still refused before any observation (no infinite loop)", async () => {
    seedCanonicalRig();
    const capture = vi.fn(() => Promise.reject(new Error("capture failed")));
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = createTransport(mockTmux({ capturePaneContent: capture, sendText: sendTextSpy }), { sleep: () => Promise.resolve(undefined), waitForIdlePollMs: 10 });
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: bad });
      expect(result.ok).toBe(false);
      expect(result.sent).toBe(false);
    }
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  // dev50-qa's deadline controls on #603 (ca840761): an observation that completes, or a poll
  // that wakes, after the deadline must never lead to paste or Enter. The capture "costs" time by
  // advancing the stepped clock; the sleep can oversleep.
  it.each([
    ["an overslept poll after an unknown", [UNREADABLE, IDLE_PANE], 0, 60],
    ["a slow idle capture after an unknown", [UNREADABLE, IDLE_PANE], 80, 0],
    ["a slow unreadable capture after an unknown", [UNREADABLE, UNREADABLE], 80, 0],
  ] as const)("QA603: %s never pastes or presses Enter after the 50ms deadline", async (_label, script, cost, oversleep) => {
    seedCanonicalRig();
    let t = 1_000_000;
    let captures = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => t);
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sendKeysSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy, sendKeys: sendKeysSpy,
        capturePaneContent: () => {
          const n = captures++;
          if (n > 0) t += cost;
          const step = must(script[Math.min(n, script.length - 1)]);
          if (step === UNREADABLE) return Promise.reject(new Error("controlled unreadable pane"));
          return Promise.resolve(step);
        },
      });
      const transport = createTransport(tmux, { waitForIdlePollMs: 10, sleep: (ms) => { t += oversleep || ms;  return Promise.resolve(); } });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });
      expect(result).toMatchObject({ ok: false, sent: false, reason: "target_activity_unknown", activity: { state: "unknown" } });
      expect(result.waitedMs).toBeLessThanOrEqual(50);
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(sendKeysSpy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("QA603_ASYNC: an unresolved retry observation cannot outlive the 50ms wait and later authorize input", async () => {
    seedCanonicalRig();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      let captures = 0;
      const sentAt: number[] = [];
      const tmux = mockTmux({
        capturePaneContent: async () => {
          if (captures++ === 0) throw new Error("first controlled unknown");
          await new Promise<void>((resolve) => setTimeout(resolve, 80));
          return IDLE_PANE;
        },
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: () => { sentAt.push(Date.now() - 1_000_000); return Promise.resolve({ ok: true as const }); },
      });
      const transport = createTransport(tmux, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), waitForIdlePollMs: 10 });
      let result: Awaited<ReturnType<typeof transport.send>> | null = null;
      const pending = transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 }).then((r) => { result = r; });
      await vi.advanceTimersByTimeAsync(51);
      expect(result).not.toBeNull();
      await vi.advanceTimersByTimeAsync(300);
      await pending;
      expect(sentAt).toEqual([]);
      expect(result).toMatchObject({ ok: false, sent: false, reason: "target_activity_unknown", waitedMs: 50, attempts: 2 });
    } finally { vi.useRealTimers(); }
  });

  it("D1 cancellation before waiting starts no observation or input", async () => {
    seedCanonicalRig();
    const controller = new AbortController();
    controller.abort();
    const capture = vi.fn(() => Promise.resolve(IDLE_PANE));
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = createTransport(mockTmux({ capturePaneContent: capture, sendText, sendKeys }));
    const result = await transport.waitUntilIdle("dev-impl@my-rig", 50, controller.signal);
    expect(result).toMatchObject({ ok: false, reason: "preparation_cancelled", attempts: 0 });
    expect(capture).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("D1 cancellation during an in-flight observation discards idle and never observes again", async () => {
    seedCanonicalRig();
    const controller = new AbortController();
    let entered!: () => void;
    const started: Promise<void> = new Promise((resolve) => { entered = resolve; });
    let release!: (text: string) => void;
    const captured: Promise<string> = new Promise((resolve) => { release = resolve; });
    const capture = vi.fn(async () => { entered(); return captured; });
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = createTransport(mockTmux({ capturePaneContent: capture, sendText, sendKeys }));
    const pending = transport.waitUntilIdle("dev-impl@my-rig", 1000, controller.signal);
    await started;
    controller.abort();
    release(IDLE_PANE);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, reason: "preparation_cancelled", attempts: 1 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("D1 cancellation between retries starts no second observation", async () => {
    seedCanonicalRig();
    const controller = new AbortController();
    const capture = vi.fn(() => Promise.reject(new Error("controlled unreadable pane")));
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = createTransport(mockTmux({ capturePaneContent: capture, sendText, sendKeys }), {
      waitForIdlePollMs: 10, sleep: () => { controller.abort();  return Promise.resolve(); },
    });
    const result = await transport.waitUntilIdle("dev-impl@my-rig", 1000, controller.signal);
    expect(result).toMatchObject({ ok: false, reason: "preparation_cancelled", attempts: 1 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("an ordinary send (no wait) is unchanged: one unknown observation proceeds with an advisory, no retry loop", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ capturePaneContent: () => Promise.reject(new Error("capture failed")), sendText: sendTextSpy });
    const transport = createTransport(tmux, { sleep: () => Promise.resolve(undefined), waitForIdlePollMs: 10 });
    const result = await transport.send("dev-impl@my-rig", "hello");
    expect(result.ok).toBe(true);
    expect(result.warning).toBeDefined();
    expect(result.attempts).toBeUndefined();
    expect(sendTextSpy).toHaveBeenCalledTimes(1);
  });

  it("send with wait-for-idle prefers fresh hook activity and waits for hook idle", async () => {
    seedCanonicalRig();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    agentActivityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@my-rig",
      hookEvent: "PreToolUse",
    });
    let sleepCount = 0;
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("Working on task...\n⠋ Processing\nesc to interrupt"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux, {
      agentActivityStore,
      sleep: () => {
        sleepCount++;
        if (sleepCount === 1) {
          agentActivityStore.recordHookEvent({
            runtime: "claude-code",
            sessionName: "dev-impl@my-rig",
            hookEvent: "Stop",
          });
        }
              return Promise.resolve();
      },
      waitForIdlePollMs: 1,
    });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.activity?.state).toBe("idle");
    expect(result.activity?.evidenceSource).toBe("runtime_hook");
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("send with wait-for-idle treats fresh UserPromptSubmit hook evidence as running", async () => {
    seedCanonicalRig();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    agentActivityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@my-rig",
      hookEvent: "UserPromptSubmit",
    });
    // This tests the classification of fresh hook evidence and expiry AFTER a running observation, not
    // classification speed: freeze the deadline clock and its race timer, and advance only at the poll,
    // as the 1 ms expiry tests above do. A real 1 ms wait discards a first observation that a slow runner
    // can't finish in time, and then reads target_activity_unknown.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({
        capturePaneContent: () => Promise.resolve("❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)"),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
      });
      const sleep = vi.fn(async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); });
      const transport = createTransport(tmux, {
        agentActivityStore,
        sleep,
        waitForIdlePollMs: 1,
      });

      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 1 });

      expect(result.ok).toBe(false);
      expect(result.reason).toBe("wait_for_idle_timeout");
      expect(result.sent).toBe(false);
      expect(result.activity?.state).toBe("running");
      expect(result.activity?.reason).toBe("user_prompt_submit");
      expect(result.activity?.evidenceSource).toBe("runtime_hook");
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(result.attempts).toBe(2);
      expect(result.waitedMs).toBe(1);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("send with wait-for-idle hard-stops on fresh permission prompt hook evidence", async () => {
    seedCanonicalRig();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    agentActivityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@my-rig",
      hookEvent: "Notification",
      subtype: "permission_prompt",
    });
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux, {
      agentActivityStore,
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.sent).toBe(false);
    expect(result.activity?.state).toBe("needs_input");
    expect(result.activity?.reason).toBe("permission_prompt");
    expect(result.activity?.evidenceSource).toBe("runtime_hook");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("send with wait-for-idle treats fresh unknown hook evidence as unknown and does not fall through to pane idle", async () => {
    seedCanonicalRig();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    agentActivityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@my-rig",
      hookEvent: "SessionStart",
    });
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("› idle\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux, {
      agentActivityStore,
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_activity_unknown");
    expect(result.sent).toBe(false);
    expect(result.activity?.evidenceSource).toBe("runtime_hook");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("send does not refuse on idle codex status lines truncated with unicode ellipsis", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "Lane closed.",
        "",
        "  2 background terminals running · /ps to view · /stop to close",
        "",
        "› Summarize recent commits",
        "",
        "  gpt-5.4 xhigh fast · Context [████ ] · ~/.openrig/shared-docs/rigs/kerne…",
      ].join("\n")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("send does not refuse on idle prompt lines ending in ascii ellipsis", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("ready prompt...\n❯ "),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("send does not refuse when Working text is stale scrollback above an idle Codex prompt", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "◦ Working (9m 26s • esc to interrupt) · 6 background terminals running",
        "",
        "› Use /skills to list available skills",
        "",
        "  gpt-5.4 xhigh fast · Context [█▉   ] · ~/code/projects/openrig-hub · Fas…",
      ].join("\n")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("send does not refuse when Working text is stale scrollback above an idle Claude Code prompt", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "✢ Working… (5m 9s · ↑ 4.4k tokens)",
        "  ⎿  Tip: Use /btw to ask a quick side question",
        "",
        "❯ ",
        "  ⏵⏵ accept edits on (shift+tab to cycle)",
      ].join("\n")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("send still refuses when prompt char line contains mid-work text (active Claude input)", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "❯ Working on a task.",
        "",
      ].join("\n")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true); // OPR.0.4.3.28 fast-follow — mid_work downgraded to deliver-with-advisory
    expect(result.warning).toContain("mid-task");
  });

  it("send refuses when Codex trust-prompt choice line is the active pane content", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "› 1. Yes, continue",
        "  2. Yes, allow all tools",
        "  3. No, cancel",
      ].join("\n")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    // OPR.0.4.1.10: an interactive prompt now refuses with the precise target_needs_input (not the
    // generic mid_work) so the prompt/permission guard is independent of --force.
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.activity?.state).toBe("needs_input");
  });

  it("send refuses when a full-screen Codex trust prompt has blank padding below it", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "> You are in /Users/admin/workspace",
        "",
        "  Do you trust the contents of this directory? Working with untrusted contents",
        "  comes with higher risk of prompt injection.",
        "",
        "› 1. Yes, continue",
        "  2. No, quit",
        "",
        "  Press enter to continue",
        "",
        "",
        "",
        "",
      ].join("\n")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    // OPR.0.4.1.10: trust prompt → target_needs_input (precise prompt/permission guard).
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.activity?.state).toBe("needs_input");
  });

  it("send refuses when Claude Code trust-prompt choice line is the active pane content", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "❯ 1. Yes",
        "  2. Yes, allow all edits in domain/ during this session",
        "  3. No",
      ].join("\n")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    // OPR.0.4.1.10: trust prompt → target_needs_input (precise prompt/permission guard).
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.activity?.state).toBe("needs_input");
  });

  it("send still refuses when Working footer is present with no idle prompt below it", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "Reading file…",
        "",
        "◦ Working (2m 3s • esc to interrupt)",
        "  ⎿  Processing 4 files",
        "",
      ].join("\n")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true); // OPR.0.4.3.28 fast-follow — mid_work downgraded to deliver-with-advisory
    expect(result.warning).toContain("mid-task");
  });

  it("send refuses when a Claude prompt draft is present above an idle footer", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve([
        "❯ I am typing a human message",
        "  ⏵⏵ accept edits on (shift+tab to cycle)",
      ].join("\n")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "/compact Preserve current task.");

    // OPR.0.4.1.10: a prompt draft above the idle footer is an interactive-prompt state →
    // target_needs_input (a stray send must not land on the human's in-progress input).
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.activity?.state).toBe("needs_input");
  });

  // --- Realistic pane-fixture tests (test-infrastructure lane) ---
  //
  // These use full-screen-shaped fixtures with blank padding, scrollback,
  // status bars, and separator lines to match real tmux capturePaneContent
  // output. Ensures the non-blank-window approach in looksLikeMidWork()
  // handles realistic rendering, not just compact hand-written snippets.

  /** Build a realistic pane fixture with terminal-geometry structure. */
  function buildPaneFixture(opts: {
    scrollback?: string[];
    content: string[];
    statusBar?: string[];
    trailingBlanks?: number;
  }): string {
    const lines: string[] = [];
    if (opts.scrollback) lines.push(...opts.scrollback, "");
    lines.push(...opts.content);
    if (opts.statusBar) lines.push("", ...opts.statusBar);
    if (opts.trailingBlanks) lines.push(...Array<string>(opts.trailingBlanks).fill(""));
    return lines.join("\n");
  }

  // NOTE: if the prior-idle Codex status bar ("gpt-5.4 ... Context [...]")
  // remains in the last 3 non-blank lines during active work, the idle
  // discriminator false-negatives (treats active-work as idle). In real
  // renders the status bar from a prior idle state is typically many lines
  // above the current working footer. This fixture models that realistic
  // distance. A fixture where the stale status bar is only 1-2 non-blank
  // lines above the working footer DOES expose a gap — filed as residual
  // in the return handoff.
  it("realistic: full-screen Codex active-working pane with scrollback + padding blocks", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve(buildPaneFixture({
        scrollback: [
          "• Ran npm test --workspace @openrig/daemon",
          "  └ 1784 tests passed",
          "",
          "  gpt-5.4 high · Context [████ ] · ~/code/projects/openrig-hub",
          "",
          "• I'll read the session-transport.ts file.",
          "",
          "• Ran cat packages/daemon/src/domain/session-transport.ts",
          "  └ import type Database from 'better-sqlite3';",
          "    … +54 lines (ctrl + t to view transcript)",
        ],
        content: [
          "• Reading 3 files…",
          "",
          "◦ Working (2m 41s • esc to interrupt) · 6 background terminals running · /…",
        ],
        trailingBlanks: 6,
      })),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true); // OPR.0.4.3.28 fast-follow — mid_work downgraded to deliver-with-advisory
    expect(result.warning).toContain("mid-task");
  });

  it("realistic: full-screen Codex idle-at-prompt with stale Working in scrollback + padding allows", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve(buildPaneFixture({
        scrollback: [
          "• Ran npm test --workspace @openrig/daemon",
          "  └ 1784 tests passed",
          "",
          "◦ Working (9m 26s • esc to interrupt) · 6 background terminals running",
          "",
          "✻ Worked for 9m 26s",
        ],
        content: [
          "› Use /skills to list available skills",
          "",
          "  gpt-5.4 xhigh fast · Context [█▉   ] · ~/code/projects/openrig-hub · Fast off",
        ],
        trailingBlanks: 4,
      })),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("realistic: full-screen Claude Code active-working pane with tool output + padding blocks", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve(buildPaneFixture({
        scrollback: [
          "⏺ I'll read the session-transport.ts file to understand the current",
          "  implementation.",
          "",
          "⏺ Reading 1 file…",
          "  ⎿  Read packages/daemon/src/domain/session-transport.ts",
        ],
        content: [
          "✢ Working… (5m 9s · ↑ 4.4k tokens)",
          "  ⎿  Tip: Use /btw to ask a quick side question without",
          "     interrupting Claude's current work",
        ],
        trailingBlanks: 5,
      })),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true); // OPR.0.4.3.28 fast-follow — mid_work downgraded to deliver-with-advisory
    expect(result.warning).toContain("mid-task");
  });

  it("realistic: full-screen Claude Code idle-at-prompt with stale Working in scrollback + edit-bar allows", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve(buildPaneFixture({
        scrollback: [
          "✢ Working… (5m 9s · ↑ 4.4k tokens)",
          "  ⎿  Tip: Use /btw to ask a quick side question without",
          "     interrupting Claude's current work",
          "",
          "⏺ Done. Committed as abc1234.",
        ],
        content: [
          "──────────────────────────────────────────────────────────────",
          "❯ ",
          "──────────────────────────────────────────────────────────────",
          "  ⏵⏵ accept edits on (shift+tab to cycle)",
        ],
        trailingBlanks: 3,
      })),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true);
    expect(sendTextSpy).toHaveBeenCalled();
  });

  it("realistic: full-screen Codex trust-prompt with multi-line instructions + heavy padding blocks", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve(buildPaneFixture({
        content: [
          "> You are in /Users/admin/workspace",
          "",
          "  Do you trust the contents of this directory? Working with untrusted",
          "  contents comes with higher risk of prompt injection.",
          "",
          "› 1. Yes, continue",
          "  2. No, quit",
          "",
          "  Press enter to continue",
        ],
        trailingBlanks: 8,
      })),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    // OPR.0.4.1.10: full-screen trust prompt → target_needs_input (precise prompt/permission guard).
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.activity?.state).toBe("needs_input");
  });

  it("realistic: short-burst Codex work with stale status bar in last 3 non-blank blocks", async () => {
    // Short work burst: the Codex status bar from a prior idle state is only
    // 2 non-blank lines above the active "Working" footer. Both appear in the
    // last 3 non-blank lines. Current code false-negatives (allows) because
    // the status bar matches IDLE_STATUS_BAR_PATTERNS. The fix should tighten
    // the status-bar check to last-non-blank-line only so stale bars above
    // active work don't override.
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve(buildPaneFixture({
        scrollback: [
          "› Use /skills to list available skills",
          "",
          "  gpt-5.4 high · Context [████ ] · ~/code/projects/openrig-hub",
        ],
        content: [
          "• Reading 1 file…",
          "",
          "◦ Working (0m 3s • esc to interrupt)",
        ],
        trailingBlanks: 4,
      })),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");

    expect(result.ok).toBe(true); // OPR.0.4.3.28 fast-follow — mid_work downgraded to deliver-with-advisory
    expect(result.warning).toContain("mid-task");
  });

  it("send to terminal session with foreground non-shell command refuses with mid_work", async () => {
    const rig = rigRepo.createRig("term-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("infra.ui"), {
      role: "ui", runtime: "terminal",
    });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("infra-ui@term-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "infra-ui@term-rig" });

    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("VITE ready\npress h + enter to show help"),
      getPaneCommand: () => Promise.resolve("node"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = createTransport(tmux);

    const result = await transport.send("infra-ui@term-rig", "printf 'hello\\n'");
    // OPR.0.4.3.28 fast-follow — a terminal foreground command maps to `running`, which now
    // delivers-with-advisory (was: mid_work refuse + no send). Busy is not a block.
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("mid-task");
    expect(sendTextSpy).toHaveBeenCalled();
  });

  // Test 9: an UNEXPECTED probe throw (the fail-closed class — not the
  // classified no-server path, which one-honest-resolution-path.test.ts covers
  // with the real adapter) still surfaces as tmux_unavailable, honestly worded.
  it("send when the probe throws unexpectedly returns tmux_unavailable with guidance", async () => {
    const tmux = mockTmux({
      hasSession: () => Promise.reject(new Error("no server running")),
    });
    const transport = createTransport(tmux);

    const result = await transport.send("dev-impl@my-rig", "hello");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("tmux_unavailable");
    expect(result.error).toContain("tmux");
  });

  it("send to external_cli target fails honestly before tmux transport", async () => {
    seedExternalCliRig();
    const hasSessionSpy = vi.fn(() => Promise.resolve(true));
    const transport = createTransport(mockTmux({ hasSession: hasSessionSpy }));

    const result = await transport.send("orch1-lead@rigged-buildout", "hello");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("transport_unavailable");
    expect(result.error).toContain("external CLI");
    expect(hasSessionSpy).not.toHaveBeenCalled();
  });

  // Test 10: capture returns pane content
  it("capture returns pane content for existing session", async () => {
    seedCanonicalRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("line1\nline2\nline3"),
    });
    const transport = createTransport(tmux);

    const result = await transport.capture("dev-impl@my-rig");
    expect(result.ok).toBe(true);
    expect(result.content).toContain("line1");
  });

  it("capture for external_cli target fails honestly before tmux transport", async () => {
    seedExternalCliRig();
    const hasSessionSpy = vi.fn(() => Promise.resolve(true));
    const transport = createTransport(mockTmux({ hasSession: hasSessionSpy }));

    const result = await transport.capture("orch1-lead@rigged-buildout");

    expect(result.ok).toBe(false);
    expect(result.error).toContain("external CLI");
    expect(hasSessionSpy).not.toHaveBeenCalled();
  });

  describe("resolveSessions by session name: archived rigs do not compete with a live rig", () => {
    const NAME = "exec-cos@eztrack";

    function seatIn(rigName: string, archive: boolean) {
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(node.id, mintSessionName(NAME));
      if (archive) expect(rigRepo.archiveRig(rig.id)).toBe(true);
      return { rig, node };
    }

    it("resolves to the live rig when an older archived rig has the same session name", async () => {
      seatIn("eztrack-old", true);
      seatIn("eztrack", false);

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result).toEqual({ ok: true, sessions: [{ sessionName: NAME, rigName: "eztrack", nodeLogicalId: "exec.cos" }] });
    });

    it("resolves to the live rig when the archived rig's session row is the newest", async () => {
      seatIn("eztrack", false);
      seatIn("eztrack-old", true);

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result).toEqual({ ok: true, sessions: [{ sessionName: NAME, rigName: "eztrack", nodeLogicalId: "exec.cos" }] });
    });

    it("names only the live rigs when two live rigs and an archived rig share the name", async () => {
      seatIn("eztrack-old", true);
      seatIn("eztrack-a", false);
      seatIn("eztrack-b", false);

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("ambiguous");
        expect(result.error).toContain("eztrack-a");
        expect(result.error).toContain("eztrack-b");
        expect(result.error).not.toContain("eztrack-old");
      }
    });

    it("refuses an archived-only seat when the recreated live rig never had it", async () => {
      seatIn("eztrack", true);
      const live = rigRepo.createRig("eztrack");
      rigRepo.addNode(live.id, mintLogicalId("dev.other"), { role: "worker", runtime: "claude-code" });

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("not_found");
        expect(result.error).toContain("only an archived rig of that name had it");
      }
    });

    it("keeps resolving the archived seat when it is the only match", async () => {
      seatIn("eztrack-old", true);

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result).toEqual({ ok: true, sessions: [{ sessionName: NAME, rigName: "eztrack-old", nodeLogicalId: "exec.cos" }] });
    });

    it("keeps reporting ambiguity when the only matches are in two archived rigs", async () => {
      seatIn("eztrack-old-1", true);
      seatIn("eztrack-old-2", true);

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("ambiguous");
    });

    // A session row whose node or rig row is gone belongs to no rig, so it neither answers for
    // the name nor counts toward ambiguity. Its id sorts newest so ordering cannot hide it.
    it.each(["node", "rig"] as const)("ignores a session whose %s row is gone beside an archived rig", async (gone) => {
      seatIn("eztrack-old", true);
      const ghostRig = rigRepo.createRig("ghost");
      const ghostNode = rigRepo.addNode(ghostRig.id, mintLogicalId("exec.ghost"), { role: "orchestrator", runtime: "claude-code" });
      db.pragma("foreign_keys = OFF");
      db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run("ZZZZZZZZZZZZZZZZZZZZZZZZZZ", ghostNode.id, NAME);
      if (gone === "node") db.prepare("DELETE FROM nodes WHERE id = ?").run(ghostNode.id);
      else db.prepare("DELETE FROM rigs WHERE id = ?").run(ghostRig.id);
      db.pragma("foreign_keys = ON");

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result).toEqual({ ok: true, sessions: [{ sessionName: NAME, rigName: "eztrack-old", nodeLogicalId: "exec.cos" }] });
    });
  });

  describe("resolveSessions by session name: rigs that share a rig NAME", () => {
    const NAME = "exec-cos@eztrack";

    // OF-1: ambiguity was counted over distinct rig NAMES, so two live rigs both named "eztrack"
    // collapsed to one and `rig send` silently picked one of them.
    it("refuses as ambiguous, naming each candidate rig id and node id, when two live rigs share a rig name", async () => {
      const rigA = rigRepo.createRig("eztrack");
      const nodeA = rigRepo.addNode(rigA.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(nodeA.id, mintSessionName(NAME));
      const rigB = rigRepo.createRig("eztrack");
      const nodeB = rigRepo.addNode(rigB.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(nodeB.id, mintSessionName(NAME));

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("ambiguous");
        for (const id of [rigA.id, rigB.id, nodeA.id, nodeB.id]) expect(result.error).toContain(id);
      }
    });

    // `rig archive` refuses a running or degraded rig (409) unless --force (routes/rigs.ts), and the
    // candidates here are live, so the advice must say to stop the rig first (or use --force).
    it("advises stopping then archiving when the candidates are live, and marks none archived", async () => {
      for (let i = 0; i < 2; i++) {
        const rig = rigRepo.createRig("eztrack");
        const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
        sessionRegistry.registerSession(node.id, mintSessionName(NAME));
      }

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("rig down <rigId>");
        // The stop-then-archive sequence, and the --force alternative, each on their own: a bare
        // "rig archive <rigId>" is also a prefix of the --force text and would pin nothing.
        expect(result.error).toContain("'rig down <rigId>', then archive it with 'rig archive <rigId>' (");
        expect(result.error).toContain("rig archive <rigId> --force");
        expect(result.error).not.toContain("unarchive");
        expect(result.error.split(", archived)").length - 1).toBe(0);
      }
    });

    it("marks every archived candidate and advises unarchive, not archive, when all candidates are archived", async () => {
      for (let i = 0; i < 2; i++) {
        const rig = rigRepo.createRig("eztrack");
        const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
        sessionRegistry.registerSession(node.id, mintSessionName(NAME));
        expect(rigRepo.archiveRig(rig.id)).toBe(true);
      }

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.split(", archived)").length - 1).toBe(2);
        expect(result.error).toContain("rig unarchive <rigId>");
        expect(result.error).not.toContain("rig down");
        expect(result.error).not.toContain("rig archive");
      }
    });

    it("does not call a live rig and its archived same-named predecessor ambiguous", async () => {
      const old = rigRepo.createRig("eztrack");
      const oldNode = rigRepo.addNode(old.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(oldNode.id, mintSessionName(NAME));
      expect(rigRepo.archiveRig(old.id)).toBe(true);
      const live = rigRepo.createRig("eztrack");
      const liveNode = rigRepo.addNode(live.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(liveNode.id, mintSessionName(NAME));

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result).toEqual({ ok: true, sessions: [{ sessionName: NAME, rigName: "eztrack", nodeLogicalId: "exec.cos" }] });
    });

    // Two nodes of one rig are ambiguous regardless of their session-row order.
    it("refuses two nodes of one rig sharing the session name", async () => {
      const rig = rigRepo.createRig("eztrack");
      const older = rigRepo.addNode(rig.id, mintLogicalId("exec.older"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(older.id, mintSessionName(NAME));
      const newer = rigRepo.addNode(rig.id, mintLogicalId("exec.newer"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(newer.id, mintSessionName(NAME));

      const result = await createTransport().resolveSessions({ session: NAME });

      expect(result).toMatchObject({ ok: false, code: "ambiguous" });
    });
  });

  // Test 11: resolveSessions by rig returns running sessions
  it("resolveSessions by rig returns running sessions", async () => {
    seedCanonicalRig();
    const transport = createTransport();

    const result = await transport.resolveSessions({ rig: "my-rig" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessions.length).toBe(1);
      expect(must(result.sessions[0]).sessionName).toBe("dev-impl@my-rig");
    }
  });

  // Test 12: resolveSessions global returns all running sessions across all rigs
  it("resolveSessions global returns all running sessions across all rigs", async () => {
    seedCanonicalRig(); // rig "my-rig" with dev-impl@my-rig
    seedLegacyRig();    // rig "r00-legacy" with r00-legacy-worker-a
    seedExternalCliRig();
    const transport = createTransport();

    const result = await transport.resolveSessions({ global: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessions.length).toBe(3);
      const names = result.sessions.map((s) => s.sessionName).sort();
      expect(names).toContain("dev-impl@my-rig");
      expect(names).toContain("r00-legacy-worker-a");
      expect(names).toContain("orch1-lead@rigged-buildout");
    }
  });

  // Test 13: resolveSessions by pod filters by logicalId prefix
  it("resolveSessions by pod filters by logicalId prefix", async () => {
    const rig = rigRepo.createRig("multi-rig");
    // dev pod
    const devNode = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const devSess = sessionRegistry.registerSession(devNode.id, mintSessionName("dev-impl@multi-rig"));
    forceSessionStatus(sessionRegistry, devSess.id, "running");
    seedSeatBinding(sessionRegistry, devNode.id, { tmuxSession: "dev-impl@multi-rig" });
    // orch pod
    const orchNode = rigRepo.addNode(rig.id, mintLogicalId("orch.lead"), { role: "orchestrator", runtime: "claude-code" });
    const orchSess = sessionRegistry.registerSession(orchNode.id, mintSessionName("orch-lead@multi-rig"));
    forceSessionStatus(sessionRegistry, orchSess.id, "running");
    seedSeatBinding(sessionRegistry, orchNode.id, { tmuxSession: "orch-lead@multi-rig" });

    const transport = createTransport();
    const result = await transport.resolveSessions({ pod: "dev", rig: "multi-rig" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessions.length).toBe(1);
      expect(must(result.sessions[0]).sessionName).toBe("dev-impl@multi-rig");
    }
  });

  it("broadcast includes external_cli targets as explicit transport_unavailable failures", async () => {
    seedCanonicalRig();
    seedExternalCliRig();
    const transport = createTransport();

    const result = await transport.broadcast({ global: true }, "hello", { force: true });

    expect(result.total).toBe(2);
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionName: "orch1-lead@rigged-buildout",
          ok: false,
          reason: "transport_unavailable",
        }),
      ]),
    );
  });

  // Send/broadcast header (ruling 03c35295) — the fan-out threads the scale scope + a Sent stamp
  // through the daemon-side wrap, so every recipient's header carries the same envelope facts.
  it("timestamps a broadcast from the injected wall clock", async () => {
    seedCanonicalRig();
    seedLegacyRig();
    const sent: string[] = [];
    const tmux = mockTmux({ sendText: (_target, text) => { sent.push(text); return Promise.resolve({ ok: true }); } });
    const transport = createTransport(tmux, { wallClock: { now: () => parseInstant("2001-02-03T04:05:06.000Z") } });
    await transport.broadcast({ sessions: ["dev-impl@my-rig", "r00-legacy-worker-a"] }, "status", { envelopeSender: "orch@my-rig" });
    expect(sent).toHaveLength(2);
    for (const text of sent) expect(text).toContain("Sent: 02-03 04:05Z");
  });

  it("multi-send fan-out renders the FULL recipient list + a Sent stamp on each recipient's To header", async () => {
    seedCanonicalRig(); // dev-impl@my-rig
    seedLegacyRig(); // r00-legacy-worker-a
    const sent: string[] = [];
    const tmux = mockTmux({ sendText: (_t, text) => { sent.push(text); return Promise.resolve({ ok: true }); } });
    const transport = createTransport(tmux);

    await transport.broadcast(
      { sessions: ["dev-impl@my-rig", "r00-legacy-worker-a"] },
      "status",
      { envelopeSender: "orch@my-rig", stampISO: "2026-08-06T17:42:09Z" },
    );

    expect(sent).toHaveLength(2);
    for (const text of sent) {
      expect(text).toContain("To: dev-impl@my-rig, r00-legacy-worker-a"); // full list (WHO got it)
      expect(text).toContain("Sent: 08-06 17:42Z"); // the transport stamp
      expect(text).toContain("status");
    }
  });

  // U12c-6b-3: the sender's occupant generation is read through the SessionRecords port, once per fan-out; a local sender's header carries
  // its generation, a sender that is no local session (a cross-host relay) carries none.
  it("broadcast header carries a local sender's occupant generation, and none for a sender that is not a local session", async () => {
    seedCanonicalRig(); // dev-impl@my-rig is a local session with a minted occupant generation
    seedLegacyRig(); // r00-legacy-worker-a
    const generation = sessionRegistry.currentOccupantGenerationForSession("dev-impl@my-rig");
    expect(generation, "positive control: the sender has a generation").toBeTruthy();
    const sent: string[] = [];
    const tmux = mockTmux({ sendText: (_t, text) => { sent.push(text); return Promise.resolve({ ok: true as const }); } });
    const transport = createTransport(tmux);

    await transport.broadcast({ sessions: ["r00-legacy-worker-a"] }, "from a local sender", { envelopeSender: "dev-impl@my-rig", stampISO: "2026-08-06T17:42:09Z" });
    await transport.broadcast({ sessions: ["r00-legacy-worker-a"] }, "from a foreign sender", { envelopeSender: "far@other-host", stampISO: "2026-08-06T17:42:09Z" });

    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(` · gen ${String(generation).slice(0, 8)}`);
    expect(sent[1]).not.toContain(" · gen ");
  });

  it("raw broadcast (no envelopeSender) is delivered unwrapped — no header change", async () => {
    seedCanonicalRig();
    const sent: string[] = [];
    const tmux = mockTmux({ sendText: (_t, text) => { sent.push(text); return Promise.resolve({ ok: true }); } });
    const transport = createTransport(tmux);

    await transport.broadcast({ rig: "my-rig" }, "raw ping", {});

    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe("raw ping"); // unchanged (the --raw carve-out)
  });

  // OF-156: `--rig` takes a rig id as well as a name (send and broadcast both resolve here). An id wins, as for every rig
  // ref (cli/src/rig-handle.ts); a name keeps reaching every rig that carries it, as before.
  describe("--rig by id (OF-156)", () => {
    function runningSeat(rigId: string, logicalId: string, sessionName: string) {
      const node = rigRepo.addNode(mintRigId(rigId), mintLogicalId(logicalId), { role: "worker", runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
      forceSessionStatus(sessionRegistry, session.id, "running");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName });
    }
    function twins() {
      const a = rigRepo.createRig("twin");
      runningSeat(a.id, "dev.a", "dev-a@twin");
      const b = rigRepo.createRig("twin");
      runningSeat(b.id, "dev.b", "dev-b@twin");
      return { a, b };
    }
    const names = (result: Awaited<ReturnType<ReturnType<typeof createTransport>["resolveSessions"]>>) =>
      result.ok ? result.sessions.map((s) => s.sessionName).sort() : result;

    it("an id reaches that rig alone; the shared name still reaches both", async () => {
      const { a, b } = twins();
      const transport = createTransport();
      expect(names(await transport.resolveSessions({ rig: a.id }))).toEqual(["dev-a@twin"]);
      expect(names(await transport.resolveSessions({ rig: b.id }))).toEqual(["dev-b@twin"]);
      expect(names(await transport.resolveSessions({ rig: "twin" }))).toEqual(["dev-a@twin", "dev-b@twin"]);
    });

    it("--pod with --rig <id> searches that rig alone", async () => {
      const { b } = twins();
      expect(names(await createTransport().resolveSessions({ pod: "dev", rig: b.id }))).toEqual(["dev-b@twin"]);
    });

    it("an id wins over a rig whose name is that id", async () => {
      const { a } = twins();
      const lookalike = rigRepo.createRig(a.id);
      runningSeat(lookalike.id, "dev.c", "dev-c@lookalike");
      expect(names(await createTransport().resolveSessions({ rig: a.id }))).toEqual(["dev-a@twin"]);
    });

    it.each([
      ["rig", "name"], ["pod", "name"], ["rig", "id"], ["pod", "id"],
    ] as const)("%s broadcast by %s excludes archived rigs", async (scope, reference) => {
      const archived = rigRepo.createRig("shared");
      runningSeat(archived.id, "dev.old", "dev-old@shared");
      expect(rigRepo.archiveRig(archived.id)).toBe(true);
      const live = rigRepo.createRig(reference === "name" ? "shared" : archived.id);
      runningSeat(live.id, "dev.live", "dev-live@shared");
      const sendText = vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const }));
      const transport = createTransport(mockTmux({ sendText }));
      const ref = reference === "name" ? "shared" : archived.id;
      const target = scope === "rig" ? { rig: ref } : { pod: "dev", rig: ref };
      const result = await transport.broadcast(target, "hello", {});
      if (reference === "name") {
        expect(result.total).toBe(1);
        expect(result.results.map((entry) => entry.sessionName)).toEqual(["dev-live@shared"]);
        expect(sendText).toHaveBeenCalledOnce();
      } else {
        expect(result.total).toBe(0);
        expect(result.results[0]?.reason).toBe("not_found");
        expect(sendText).not.toHaveBeenCalled();
      }
    });

    it("the broadcast header names the rig, not the id it was given", async () => {
      const { a } = twins();
      const sent: string[] = [];
      const transport = createTransport(mockTmux({ sendText: (_t, text) => { sent.push(text); return Promise.resolve({ ok: true }); } }));

      await transport.broadcast({ rig: a.id }, "status", { envelopeSender: "orch@my-rig", stampISO: "2026-08-06T17:42:09Z" });

      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("To: broadcast to twin (1 seats)");
      expect(sent[0]).not.toContain(a.id);
    });
  });

  // ── GHOST-STAGE (h): delivered-at latency stamped at the WRITE moment ──
  const H_ENVELOPE =
    'From: a@r\nTo: dev-impl@my-rig\nSent: 08-06 17:42Z\n---\nhi\n---\n↩ Reply: rig send a@r \'...\'';

  it("(h) send() flags a delayed delivery on the Sent: line when the compose→write gap exceeds 10s", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ sendText: sendTextSpy });
    // write-moment clock is 30s after the compose stamp (opts.stampISO)
    const transport = createTransport(tmux, { now: () => new Date("2026-08-06T17:42:39Z") });
    await transport.send("dev-impl@my-rig", H_ENVELOPE, { stampISO: "2026-08-06T17:42:09Z" });
    expect(sendTextSpy).toHaveBeenCalledTimes(1);
    expect(must(sendTextSpy.mock.calls[0])[1]).toContain("Sent: 08-06 17:42Z · delivered +30s");
  });

  it("(h) send() adds no delivered segment for a sub-threshold (3s) gap", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ sendText: sendTextSpy });
    const transport = createTransport(tmux, { now: () => new Date("2026-08-06T17:42:12Z") });
    await transport.send("dev-impl@my-rig", H_ENVELOPE, { stampISO: "2026-08-06T17:42:09Z" });
    expect(must(sendTextSpy.mock.calls[0])[1]).not.toContain(" · delivered ");
  });

  // ── #1084: --wait-for-idle must not hold the seat's serial lease ──
  function attachGuard(tmux: TmuxAdapter): SeatDeliveryGuard {
    db.exec(outboxEntriesSchema.sql);
    // The transport can only prove a row never entered native delivery when the current marker columns exist.
    db.exec(outboxOutcomeLabelSchema.sql);
    db.exec(nativeInboxSchema.sql);
    db.exec(seatDeliveryGuardSchema.sql);
    db.exec(outboxTargetNodeSchema.sql);
    const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
    tmux.deliveryGuard = guard;
    return guard;
  }

  function transportWithGuard(tmux: TmuxAdapter, overrides?: {
    sleep?: (ms: number) => Promise<void>;
    waitForIdlePollMs?: number;
  }) {
    // createFullTestDb predates the guard/outbox migrations; the guard's own
    // tests exec these schemas the same way.
    attachGuard(tmux);
    return createTransport(tmux, { sleep: () => Promise.resolve(undefined), waitForIdlePollMs: 1, ...overrides });
  }

  it("#1084: a wait-for-idle send does not hold the delivery lease while waiting", async () => {
    seedCanonicalRig();
    let bSent = false;
    const pollState = { waitPolling: false };
    const isWaitPolling = (): boolean => pollState.waitPolling;
    const order: string[] = [];
    const tmux = mockTmux({
      // Running until B's write lands, idle after: the wait can only resolve
      // once B has gone through, which requires the lease to be free.
      capturePaneContent: () => {
        pollState.waitPolling = true;
        return Promise.resolve(bSent ? IDLE_PANE : BUSY_PANE);
      },
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: (_t, text) => {
        order.push(text);
        if (text === "B") bSent = true;
        return Promise.resolve({ ok: true as const });
      },
    });
    const transport = createTransport(tmux, {
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      waitForIdlePollMs: 1,
    });
    attachGuard(tmux);

    const a = transport.send("dev-impl@my-rig", "A", { waitForIdleMs: 500 });
    while (!isWaitPolling()) await new Promise((resolve) => setTimeout(resolve, 1));
    const b = await transport.send("dev-impl@my-rig", "B");
    const aResult = await a;

    expect(b.ok).toBe(true);
    expect(aResult.ok).toBe(true);
    expect(aResult.sent).toBe(true);
    expect(aResult.activity?.state).toBe("idle");
    // B's write landed while A was still waiting — the lease was free.
    expect(order).toEqual(["B", "A"]);
  });

  it("#1084: a pre-waited send re-checks readiness just before typing and refuses a new prompt", async () => {
    seedCanonicalRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    // The wait sees busy then idle (resolves); the in-lease re-check sees a
    // freshly posted picker and must refuse with the existing reason.
    const tmux = mockTmux({
      capturePaneContent: scriptedPanes([BUSY_PANE, IDLE_PANE, MENU_PANE]),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = transportWithGuard(tmux);
    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.sent).toBe(false);
    expect(result.activity?.state).toBe("needs_input");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("#1084: a wait-mode send with the typing guard enabled retains immediately without waiting", async () => {
    const { node } = seedCanonicalRig();
    let captures = 0;
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => { captures++; return Promise.resolve(IDLE_PANE); },
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const guard = attachGuard(tmux);
    await guard.set(node.id, true, "test", "test holds the seat");
    const transport = createTransport(tmux, { sleep: () => Promise.resolve(undefined), waitForIdlePollMs: 1 });

    const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 50 });

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("retained");
    expect(result.reason).toBe("typing_guard_enabled");
    expect(captures).toBe(0);
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("#1084: a late wait failure surfaces instead of silently waiting twice", async () => {
    seedCanonicalRig();
    let sleeps = 0;
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const localTmux = mockTmux({
      capturePaneContent: () => Promise.resolve(BUSY_PANE),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    attachGuard(localTmux);
    const localTransport = createTransport(localTmux, {
      // Second poll sleep throws: a late failure inside the lease-free wait.
      sleep: () => { sleeps++; if (sleeps === 2) return Promise.reject(new Error("timer fault")); return Promise.resolve(); },
      waitForIdlePollMs: 1,
    });

    const result = await localTransport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 1000 });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("guard_unavailable");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  // workspaces-ca02.9: a throw before delivery refuses with a reason in the domain's words. The domain's own refusals keep
  // their code; a failure the store raised shows the code its adapter names; anything else is guard_unavailable.
  describe("workspaces-ca02.9: the reason a throw before delivery refuses with", () => {
    async function refusedBy(thrown: Error, build?: (tmux: TmuxAdapter, sleep: (ms: number) => Promise<void>) => SessionTransport) {
      seedCanonicalRig();
      let sleeps = 0;
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const localTmux = mockTmux({
        capturePaneContent: () => Promise.resolve(BUSY_PANE),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
      });
      attachGuard(localTmux);
      const sleep = () => { sleeps++; if (sleeps === 2) return Promise.reject(thrown); return Promise.resolve(); };
      const localTransport = build ? build(localTmux, sleep) : createTransport(localTmux, { sleep, waitForIdlePollMs: 1 });
      const result = await localTransport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 1000 });
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect({ ok: result.ok, sent: result.sent }).toEqual({ ok: false, sent: false });
      return result;
    }

    it("an error that is neither the domain's nor the store's is guard_unavailable, whatever code it carries", async () => {
      const result = await refusedBy(Object.assign(new Error("the platform said no"), { code: "ENOENT" }));
      expect({ reason: result.reason, error: result.error }).toEqual({ reason: "guard_unavailable", error: "the platform said no" });
    });

    it.each([
      ["the delivery guard's", new DeliveryGuardError("guard_target_changed", "Input target/occupant changed; no input written."), "guard_target_changed"],
      ["the outbox's", new OutboxHandlerError("retained_quota_full", "The seat holds too many retained messages."), "retained_quota_full"],
      ["a damaged saved row's", new UnreadableRowError("outbox_entries", "wake-1", ["tags"]), "saved_row_unreadable"],
    ])("%s refusal keeps its own code", async (_owner, thrown, reason) => {
      const result = await refusedBy(thrown);
      expect({ reason: result.reason, error: result.error }).toEqual({ reason, error: thrown.message });
    });

    it("a store failure shows the code the store's adapter names", async () => {
      const result = await refusedBy(new SqliteDatabase.SqliteError("database is locked", "SQLITE_BUSY"),
        (tmux, sleep) => createTransport(tmux, { sleep, waitForIdlePollMs: 1, storeFailureCode: sqliteStoreFailureCode }));
      expect({ reason: result.reason, error: result.error }).toEqual({ reason: "SQLITE_BUSY", error: "database is locked" });
    });

    it("a store failure with no store adapter is guard_unavailable", async () => {
      const result = await refusedBy(new SqliteDatabase.SqliteError("database is locked", "SQLITE_BUSY"));
      expect(result.reason).toBe("guard_unavailable");
    });

    it("the SQLite composition wires the store's adapter", async () => {
      const result = await refusedBy(new SqliteDatabase.SqliteError("database is locked", "SQLITE_BUSY"), (tmux, sleep) => composeSessionTransport(composeRigRepository(db), { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
        seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db),
        host: fixedHostEnvironment(), sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, sleep, waitForIdlePollMs: 1,
        seatHistory: new SqliteSeatHistoryFacts(db),
      }));
      expect(result.reason).toBe("SQLITE_BUSY");
    });
  });

  it("#1084: idle at a dead budget still sends via one unraced observation", async () => {
    seedCanonicalRig();
    const started = Date.now();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const localTmux = mockTmux({
      // Busy until the budget is nearly spent, then idle — but slow to read,
      // so a raced observation against the leftover budget would lose it.
      // Flip early enough that the slow read still resolves in-budget.
      capturePaneContent: async () =>
        Date.now() - started >= 2700
          ? new Promise<string>((resolve) => setTimeout(() => { resolve(IDLE_PANE); }, 200))
          : BUSY_PANE,
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    attachGuard(localTmux);
    const localTransport = createTransport(localTmux, {
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      waitForIdlePollMs: 300,
    });

    const result = await localTransport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 3000 });

    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
    expect(result.activity?.state).toBe("idle");
    expect(sendTextSpy).toHaveBeenCalledTimes(1);
  });

  it("#1103 follow-up: a rewait timeout names the original --wait-for-idle value, not the remaining budget", async () => {
    seedCanonicalRig();
    const clock = steppedClock();
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      // The pre-wait burns 20ms (two busy polls) then sees idle and resolves;
      // the seat is busy again at the re-check, so the remaining 80ms is
      // rewaited to expiry inside the lease. The timeout message must name the
      // configured 100ms, not the 80ms the second wait actually ran.
      const tmux = mockTmux({
        capturePaneContent: scriptedPanes([BUSY_PANE, BUSY_PANE, IDLE_PANE, BUSY_PANE]),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
      });
      const transport = transportWithGuard(tmux, { sleep: clock.sleep, waitForIdlePollMs: 10 });
      const result = await transport.send("dev-impl@my-rig", "hello", { waitForIdleMs: 100 });

      expect(result.ok).toBe(false);
      expect(result.reason).toBe("wait_for_idle_timeout");
      expect(result.error).toContain("when the 100ms wait ended");
      expect(result.waitedMs).toBe(100);
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally { clock.restore(); }
  });
});

// #1084/#1103 edge cases, contributed by z4cc in review (taken verbatim,
// credit theirs): a real SeatDeliveryGuard, a stub pane whose busy/idle
// state the test flips, and writes that call guard.checkInput() the way the
// real adapter does.
const LEASE_SEAT = "dev-impl@my-rig";
const LEASE_BUSY = "Working on task...\n⠋ Processing files\nesc to interrupt";
const LEASE_IDLE = "› Use /skills to list available skills\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig";

function leaseGate() {
  let open!: () => void;
  const opened: Promise<void> = new Promise((resolve) => { open = resolve; });
  return { opened, open };
}

async function leaseUntil(check: () => boolean, ms = 2000): Promise<void> {
  const bound = waitBound(ms);
  while (!check()) {
    if (bound.expired()) throw waitTimedOut("condition not reached in time", bound);
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe("wait-for-idle outside the seat delivery lease (review cases)", () => {
  let db: Database.Database;
  let busy: boolean;
  let writes: string[];
  let blockWrite: Map<string, Promise<void>>;
  let transport: SessionTransport;
  let sessionRegistry: SessionRegistry;
  let target: GuardTarget;
  let guard: SeatDeliveryGuard;
  let tmux: Record<string, unknown>;

  beforeEach(() => {
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(LEASE_SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: LEASE_SEAT });

    target = { nodeId: node.id, session: LEASE_SEAT, occupant: "g1", pane: "%1" };
    guard = composeSeatDeliveryGuard(db, (name) => (name === LEASE_SEAT || name === node.id ? { ...target } : null));
    busy = true;
    writes = [];
    blockWrite = new Map();
    tmux = {
      deliveryGuard: guard,
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" as const }),
      capturePaneContent: () => Promise.resolve((busy ? LEASE_BUSY : LEASE_IDLE)),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: async (_target: string, text: string) => {
        guard.checkInput(LEASE_SEAT);
        writes.push(`start ${text}`);
        await (blockWrite.get(text) ?? Promise.resolve());
        writes.push(`end ${text}`);
        return { ok: true as const };
      },
      get submitInput() { return submitAlias(this); },
      sendKeys: () => Promise.resolve({ ok: true as const }),
      getPaneCommand: () => Promise.resolve(null),
      getPanePid: () => Promise.resolve(null),
      listPanes: () => Promise.resolve([]),
    };
    transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: stubOf<TmuxAdapter>(tmux),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      waitForIdlePollMs: 5,
      seatHistory: new SqliteSeatHistoryFacts(db),
    });
  });

  afterEach(() => { db.close(); });

  it("re-checks a seat that turned busy again between the wait and the write", async () => {
    const blocker = leaseGate();
    blockWrite.set("blocker", blocker.opened);
    const holding = transport.send(LEASE_SEAT, "blocker");
    await leaseUntil(() => writes.includes("start blocker"));
    busy = false;
    const waiter = transport.send(LEASE_SEAT, "after idle", { waitForIdleMs: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    busy = true;
    blocker.open();
    await holding;
    await new Promise((r) => setTimeout(r, 50));
    expect(writes).toEqual(["start blocker", "end blocker"]);
    busy = false;
    const result = await waiter;
    expect(result).toMatchObject({ ok: true, sent: true });
    expect(writes).toEqual(["start blocker", "end blocker", "start after idle", "end after idle"]);
  });

  it("refuses with guard_target_changed when the occupant is replaced during the wait", async () => {
    const pending = transport.send(LEASE_SEAT, "for the old occupant", { waitForIdleMs: 3000 });
    await new Promise((r) => setTimeout(r, 40));
    target = { ...target, occupant: "g2", pane: "%9" };
    busy = false;
    const result = await pending;
    expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_changed" });
    expect(writes).toEqual([]);
  });

  it("refuses with guard_target_changed when the typing guard goes on and the occupant changes during the wait", async () => {
    const pending = transport.send(LEASE_SEAT, "for the old occupant", { waitForIdleMs: 3000 });
    await new Promise((r) => setTimeout(r, 40));
    await guard.set(target.nodeId, true, "person", "protect a draft");
    target = { ...target, occupant: "g2", pane: "%9" };
    busy = false;
    const result = await pending;
    expect(result).toMatchObject({ ok: false, sent: false, reason: "guard_target_changed" });
    expect(writes).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE delivery_state = 'retained'").get()).toEqual({ n: 0 });
  });

  it("refuses a missing session at once with session_missing", async () => {
    Reflect.set(tmux, "probeSession", () => Promise.resolve({ state: "absent" as const }));
    Reflect.set(tmux, "hasSession", () => Promise.resolve(false));
    const started = Date.now();
    const result = await transport.send(LEASE_SEAT, "hi", { waitForIdleMs: 1500 });
    expect(result).toMatchObject({ ok: false, reason: "session_missing" });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("retains a wait send to a guarded external_cli seat, as main does", async () => {
    seedSeatBinding(sessionRegistry, target.nodeId, { attachmentType: "external_cli", externalSessionName: mintSessionName("ext-1") });
    await guard.set(target.nodeId, true, "person", "protect a draft");
    const result = await transport.send(LEASE_SEAT, "hi", { waitForIdleMs: 1500 });
    expect(result).toMatchObject({ ok: true, outcome: "retained" });
  });

  it("retains a forced wait send to a guarded seat, as main does", async () => {
    await guard.set(target.nodeId, true, "person", "protect a draft");
    const result = await transport.send(LEASE_SEAT, "hi", { waitForIdleMs: 1500, force: true });
    expect(result).toMatchObject({ ok: true, outcome: "retained" });
  });
});

// Claude renders its prompt suggestion faint (SGR 2) in the composer. The shape follows a real Claude
// 2.1.282 capture: `❯` and a no-break space, then the faint text. A plain capture drops the styling.
describe("a Claude prompt suggestion is not a person's draft", () => {
  const BORDER = "─".repeat(60);
  const SUGGESTION = "yes run the tests and open the PR";
  const plainPrompt = `❯\u00a0${SUGGESTION}`;
  const faintPrompt = `\x1b[39m❯\u00a0\x1b[2m${SUGGESTION}\x1b[0m`;
  const PASTE = "❯\u00a0[Pasted text #2 +29 lines]";
  // The observed layout: a framed composer, a blank row, then the mode bar.
  const framedLayout = (prompt: string, history = "● Done.") => [history, "", "✻ Baked for 1m 18s", "", `${"─".repeat(40)} dev-build@starter ─`, prompt, BORDER, "",
    "  ⏵⏵ accept edits on (shift+tab to cycle)", ""].join("\n");
  // A warning row under the mode bar, as when Claude can't auto-update into a read-only npm prefix.
  const warningLayout = (prompt: string, status = "✻ Crunched for 2s", history = "● Ready.") => [history, "", status, "", BORDER, prompt, BORDER,
    "  ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents", "  ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor", ""].join("\n");
  // An unframed prompt directly above the mode bar.
  const unframedLayout = (prompt: string) => ["● Ready.", "", prompt, "  ⏵⏵ accept edits on (shift+tab to cycle)", ""].join("\n");
  const probe = (plain: string, styled: string, runtime = "claude-code") => probeSessionActivity({ clock: systemClock, host: fixedHostEnvironment(),
    sessionName: "dev-build@starter", runtime, attachmentType: "tmux",
    tmuxAdapter: mockTmux({ capturePaneContent: (_pane: string, _lines?: number, opts?: { escapeSequences?: boolean }) =>
      Promise.resolve(opts?.escapeSequences ? styled : plain) }),
  });

  it("strips hc private trailers while preserving an anchored warning footer", async () => {
    const warning = "You've used 42% of your weekly limit · resets 5pm (UTC)";
    const oldWarning = "  ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor";
    const plain = warningLayout(plainPrompt).replace(oldWarning, warning);
    const styled = warningLayout(faintPrompt).replace(oldWarning, `${warning}\x1b[>4;2m\x1b[66;4H\x1b[0m\x1b[=5;1u\x1b(B`);
    expect(await probe(plain, styled)).toMatchObject({ state: "idle" });
  });

  it.each(["\x1b[?4;2m", "\x1b[>4;2m", "\x1b[4;2 m"])("does not interpret private or intermediate CSI as faint", async (control) => {
    expect(promptContentIsAllFaint(`● Ready.\n${control}❯\u00a0typed\n  ⏵⏵ accept edits on (shift+tab to cycle)`)).toBe(false);
    expect(await probe(framedLayout("❯\u00a0typed"), framedLayout(`${control}❯\u00a0typed`))).toMatchObject({ state: "needs_input", reason: "prompt_draft" });
  });

  it("from a plain capture: framed, warning-row and unframed nonempty composers read as drafts", () => {
    expect(classifyPaneActivity(framedLayout(plainPrompt))).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(classifyPaneActivity(warningLayout(plainPrompt))).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(classifyPaneActivity(unframedLayout(plainPrompt))).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("promptContentIsAllFaint is true only when the last prompt line has text and all of it is faint", () => {
    expect(promptContentIsAllFaint(framedLayout(faintPrompt))).toBe(true);
    expect(promptContentIsAllFaint(framedLayout(plainPrompt))).toBe(false); // no styling never proves faint
    expect(promptContentIsAllFaint(framedLayout(PASTE))).toBe(false); // a pasted placeholder
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0owned\x1b[2m ghost suffix\x1b[22m"))).toBe(false); // typed text, then a suggestion
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0\x1b[2mghost\x1b[22m typed"))).toBe(false); // a reset mid-line
    expect(promptContentIsAllFaint(framedLayout(`❯\u00a0\x1b[38;5;2m${SUGGESTION}\x1b[39m`))).toBe(false); // a 256-colour value of 2
    expect(promptContentIsAllFaint(framedLayout(`❯\u00a0\x1b[38;2;2;2;2m${SUGGESTION}\x1b[39m`))).toBe(false); // an RGB colour of 2;2;2
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0"))).toBe(false); // an empty composer
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0", faintPrompt))).toBe(false); // an empty composer below an older faint prompt
  });

  it("promptContentIsAllFaint: every content cell faint, spaces included; only the separator after the glyph is exempt (6lw1, R61 F1)", () => {
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0\x1b[2mTry this\x1b[22m"))).toBe(true);
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0\x1b[2mTry\x1b[22m \x1b[2mthis\x1b[22m"))).toBe(false); // a plain interior space
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0\x1b[2mTry this\x1b[22m "))).toBe(false); // a plain trailing space
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0 \x1b[2mTry this\x1b[22m"))).toBe(false); // a plain space after the separator
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0\x1b[2m   \x1b[22m"))).toBe(false); // faint spaces only: no content
    expect(promptContentIsAllFaint(framedLayout("❯ \x1b[2mTry this\x1b[22m"))).toBe(true); // the plain-space separator (N1)
    expect(promptContentIsAllFaint(framedLayout("❯\t\x1b[2mTry this\x1b[22m"))).toBe(false); // a TAB is not a measured separator (R61b)
    expect(promptContentIsAllFaint(framedLayout("❯\u00a0"))).toBe(false); // an empty composer
    expect(promptContentIsAllFaint(framedLayout(plainPrompt))).toBe(false); // no styling never proves faint
  });

  it("classifyStyledFrame finds a suggestion only in its own frame's current composer", () => {
    expect(classifyStyledFrame(warningLayout(faintPrompt)).suggestion).toMatchObject({ state: "agent_idle" });
    // A faint prompt in scrollback above a typed composer proves nothing about the composer.
    expect(classifyStyledFrame(warningLayout("❯\u00a0typed by hand", undefined, faintPrompt)).suggestion).toBeNull();
    expect(classifyStyledFrame(warningLayout("❯\u00a0typed by hand")).suggestion).toBeNull();
    // An empty composer below an older faint prompt: the composer decides, not the scrollback line.
    expect(classifyStyledFrame(warningLayout("❯\u00a0", undefined, faintPrompt)).suggestion).toBeNull();
    expect(classifyStyledFrame(warningLayout(PASTE)).suggestion).toBeNull();
  });

  it.each([["framed", framedLayout], ["warning-row", warningLayout], ["unframed", unframedLayout]] as const)(
    "the %s layout: a faint suggestion reads idle; typed text and a pasted placeholder still need input", async (_label, layout) => {
      expect(await probe(layout(plainPrompt), layout(faintPrompt))).toMatchObject({ state: "idle" });
      expect(await probe(layout(plainPrompt), layout(plainPrompt))).toMatchObject({ state: "needs_input", reason: "prompt_draft" });
      expect(await probe(layout(PASTE), layout(PASTE))).toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    });

  it("between the two captures: a stable suggestion reads idle, a changed one stays a draft, newer attention or work is kept", async () => {
    expect(await probe(warningLayout(plainPrompt), warningLayout(faintPrompt))).toMatchObject({ state: "idle" });
    // The suggestion changed: the first capture's draft text isn't what the styled frame shows.
    expect(await probe(warningLayout(plainPrompt), warningLayout("\x1b[39m❯\u00a0\x1b[2mshow me the diff\x1b[0m")))
      .toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    // Evidence is compacted and truncated, so the full composer text is what must match: drafts that
    // differ only in internal spacing, or share their first 240 characters, are different text.
    expect(await probe(warningLayout("❯\u00a0yes run  the tests and open the PR"), warningLayout(faintPrompt)))
      .toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    const long = "word ".repeat(60);
    expect(await probe(warningLayout(`❯\u00a0${long}first`), warningLayout(`\x1b[39m❯\u00a0\x1b[2m${long}second\x1b[0m`)))
      .toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    // Typed text in the styled frame.
    expect(await probe(warningLayout(plainPrompt), warningLayout(plainPrompt))).toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    // The seat started work: its live status row in the styled frame is kept.
    expect(await probe(warningLayout(plainPrompt), warningLayout(faintPrompt, "✻ Onioning… (2m 38s · ↓ 10.9k tokens · thought for 8s)")))
      .toMatchObject({ state: "running" });
    // A permission prompt appeared: the styled frame's attention is kept.
    expect(await probe(warningLayout(plainPrompt), warningLayout(faintPrompt, "Do you want to proceed?")))
      .toMatchObject({ state: "needs_input", reason: "permission_prompt" });
  });

  it("only a Claude seat gets the styled check", async () => {
    const captures: boolean[] = [];
    await probeSessionActivity({ clock: systemClock, host: fixedHostEnvironment(),
      sessionName: "dev-build@starter", runtime: "codex", attachmentType: "tmux",
      tmuxAdapter: mockTmux({ capturePaneContent: (_pane: string, _lines?: number, opts?: { escapeSequences?: boolean }) => {
        captures.push(opts?.escapeSequences === true); return Promise.resolve(unframedLayout(plainPrompt)); } }),
    });
    expect(captures).toEqual([false]);
  });

  it("i7zx4/R61b: a composer after a plain TAB stays a draft through classifyStyledFrame and recheckClaudeDraft (the TAB is not a measured separator)", async () => {
    expect(classifyStyledFrame(framedLayout("❯\t\x1b[2myes run\x1b[0m")).suggestion).toBeNull();
    expect(await probe(framedLayout("❯\tyes run"), framedLayout("❯\t\x1b[2myes run\x1b[0m")))
      .toMatchObject({ state: "needs_input", reason: "prompt_draft" });
  });

  it("i7zx4: faint words split by a PLAIN space stay a draft for the probe", async () => {
    expect(await probe(framedLayout("❯\u00a0yes run"), framedLayout("❯\u00a0\x1b[2myes\x1b[0m \x1b[2mrun\x1b[0m")))
      .toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    expect(classifyStyledFrame(framedLayout("❯\u00a0\x1b[2myes\x1b[0m \x1b[2mrun\x1b[0m")).suggestion).toBeNull();
  });
});
