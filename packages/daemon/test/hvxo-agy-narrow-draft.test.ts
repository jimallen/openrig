import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-hvxo: agy 1.5.25 narrow-pane empty prompt must not be read as prompt_draft,
// while real drafts in both narrow and wide agy panes must be refused as prompt_draft.
//
// Fixture provenance: all AGY_* captures below were captured verbatim on 2026-12-06 from a
// private throwaway tmux server (`tmux -L hvxo-cap-*`) running `agy 1.5.25` via
// `tmux capture-pane -p -t cap:0.0 -S -20` (matching packages/daemon/src/adapters/tmux.ts:1574).
// Only the operator email and temporary working-directory path were sanitized.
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
const RULE_40 = "─".repeat(40);
const RULE_33 = "─".repeat(33);
const RULE_24 = "─".repeat(24);

// Captured from agy 1.5.25 at 120x30 (empty prompt).
const AGY_WIDE_120_EMPTY = [
  "",
  "      ▄▀▀▄        Antigravity CLI 1.5.25",
  "     ▀▀▀▀▀▀       operator@example.com",
  "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
  "   ▄▀▀    ▀▀▄     /workspace/project",
  "  ▄▀▀      ▀▀▄",
  "",
  RULE_120,
  ">",
  RULE_120,
  "? for shortcuts                                                                                     Gemini 4 Neon · high",
  "",
].join("\n");

// Captured from agy 1.5.25 at 40x30 (empty prompt, model still fits).
const AGY_NARROW_40_EMPTY = [
  " ┃ modes, or change Agent Mode in",
  " ┃ /config.",
  " ┃ esc to dismiss",
  RULE_40,
  ">",
  RULE_40,
  "? for shortcuts     Gemini 4 Neon · high",
  "",
].join("\n");

// Captured from agy 1.5.25 at 33x30 (empty prompt; model dropped, bare "? for shortcuts").
const AGY_NARROW_33_EMPTY = [
  "  Antigravity CLI 1.5.25",
  "  operator@example.com (Google AI",
  "  Gemini 4 Neon (High)",
  "  /workspace/project",
  "",
  " ┃ Auto is now the default",
  " ┃ agent mode",
  " ┃ Press Shift+Tab to switch",
  " ┃ agent modes, or change Agent",
  " ┃ Mode in /config.",
  " ┃ esc to dismiss",
  RULE_33,
  ">",
  RULE_33,
  "? for shortcuts",
  "",
].join("\n");

// Captured from agy 1.5.25 at 24x30 (empty prompt, yolo posture).
const AGY_NARROW_24_EMPTY = [
  " ┃ default agent mode",
  " ┃ Press Shift+Tab to",
  " ┃ switch agent modes,",
  " ┃ or change Agent",
  " ┃ Mode in /config.",
  " ┃ esc to dismiss",
  RULE_24,
  ">",
  RULE_24,
  "? for shortcuts",
  "",
].join("\n");

// Captured from agy 1.5.25 at 33x30 with real draft "hello draft" typed (no Enter).
const AGY_NARROW_33_DRAFT = [
  " ┃ Press Shift+Tab to switch",
  " ┃ agent modes, or change Agent",
  " ┃ Mode in /config.",
  " ┃ esc to dismiss",
  RULE_33,
  "> hello draft",
  RULE_33,
  "             Gemini 4 Neon · high",
  "",
].join("\n");

// Captured from agy 1.5.25 at 33x30 with multi-line wrapped real draft typed (no Enter).
const AGY_NARROW_33_WRAPPED_DRAFT = [
  " ┃ Press Shift+Tab to switch",
  " ┃ agent modes, or change Agent",
  " ┃ Mode in /config.",
  " ┃ esc to dismiss",
  RULE_33,
  "> hello draft that wraps across",
  "  multiple lines in a narrow",
  "  pane",
  RULE_33,
  "             Gemini 4 Neon · high",
  "",
].join("\n");

// Captured from agy 1.5.25 at 120x30 with real draft "hello draft" typed (no Enter).
const AGY_WIDE_120_DRAFT = [
  " ┃ Auto is now the default agent mode",
  " ┃ Press Shift+Tab to switch agent modes, or change Agent Mode in /config.",
  " ┃ esc to dismiss",
  RULE_120,
  "> hello draft",
  RULE_120,
  "                                                                                                    Gemini 4 Neon · high",
  "",
].join("\n");

// Captured from agy 1.5.25 at 33x30 in accept-edits mode with real draft typed:
// the footer overflows 33 columns once "? for shortcuts" hides, leaving the lower rule last.
const AGY_NARROW_33_FOOTERLESS_DRAFT = [
  " ┃ Press Shift+Tab to switch",
  " ┃ agent modes, or change Agent",
  " ┃ Mode in /config.",
  " ┃ esc to dismiss",
  RULE_33,
  "> real draft here",
  RULE_33,
  "",
].join("\n");

// Captured from agy 1.5.25 at 24x30 in accept-edits mode with real draft typed.
const AGY_NARROW_24_FOOTERLESS_DRAFT = [
  " ┃ Mode in /config.",
  " ┃ esc to dismiss",
  RULE_24,
  "> real draft here",
  RULE_24,
  "",
].join("\n");

// Narrow 33-col multi-line draft where line 1 is bare ">" and draft text is on line 2.
const AGY_NARROW_33_SECOND_LINE_DRAFT = [
  RULE_33,
  ">",
  "  second line draft",
  RULE_33,
  "             Gemini 4 Neon · high",
  "",
].join("\n");

// Narrow empty agy composer with live work above it (must stay agent_active, never false-idle).
const AGY_NARROW_33_MID_WORK = [
  "⠋ Working (esc to interrupt)",
  RULE_33,
  ">",
  RULE_33,
  "? for shortcuts",
  "",
].join("\n");

// Narrow empty agy composer with a permission prompt above it (must stay permission_prompt).
const AGY_NARROW_33_PERMISSION = [
  "Do you want to proceed?",
  RULE_33,
  ">",
  RULE_33,
  "? for shortcuts",
  "",
].join("\n");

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

const AGY_COMPOSER_PARSERS = paneComposerParsersFromAdapters({
  agy: { parsePaneComposer: parseAgyPaneComposer },
});

// Live agy 1.5.25 model/effort/orchestrator footer variants (verify-qa F2: xhigh + Orchestrator).
const AGY_WIDE_120_XHIGH_EMPTY = [
  RULE_120,
  ">",
  RULE_120,
  "? for shortcuts                                                                                    Gemini 4 Neon · xhigh",
  "",
].join("\n");

const AGY_NARROW_33_XHIGH_DRAFT = [
  RULE_33,
  "> real draft at xhigh",
  RULE_33,
  "            Gemini 4 Neon · xhigh",
  "",
].join("\n");

const AGY_WIDE_120_XHIGH_DRAFT = [
  RULE_120,
  "> real draft at xhigh",
  RULE_120,
  "                                                                                                   Gemini 4 Neon · xhigh",
  "",
].join("\n");

const AGY_WIDE_120_ORCHESTRATOR_PAREN_EMPTY = [
  RULE_120,
  ">",
  RULE_120,
  "? for shortcuts                                                                                      Orchestrator (Neon)",
  "",
].join("\n");

const AGY_NARROW_33_ORCHESTRATOR_PAREN_DRAFT = [
  RULE_33,
  "> real orchestrator paren draft",
  RULE_33,
  "              Orchestrator (Neon)",
  "",
].join("\n");

const AGY_WIDE_120_ORCHESTRATOR_PAREN_DRAFT = [
  RULE_120,
  "> real orchestrator paren draft",
  RULE_120,
  "                                                                                                     Orchestrator (Neon)",
  "",
].join("\n");

const AGY_WIDE_120_ORCHESTRATOR_DOT_EMPTY = [
  RULE_120,
  ">",
  RULE_120,
  "? for shortcuts                                                                                      Orchestrator · neon",
  "",
].join("\n");

const AGY_NARROW_33_ORCHESTRATOR_DOT_DRAFT = [
  RULE_33,
  "> real orchestrator dot draft",
  RULE_33,
  "              Orchestrator · neon",
  "",
].join("\n");

const AGY_WIDE_120_ORCHESTRATOR_DOT_DRAFT = [
  RULE_120,
  "> real orchestrator dot draft",
  RULE_120,
  "                                                                                                     Orchestrator · neon",
  "",
].join("\n");

describe("workspaces-hvxo: classifyPaneActivity on real agy 1.5.25 captures", () => {
  it.each([
    ["wide 120 empty", AGY_WIDE_120_EMPTY],
    ["narrow 40 empty", AGY_NARROW_40_EMPTY],
    ["narrow 33 empty", AGY_NARROW_33_EMPTY],
    ["narrow 24 empty", AGY_NARROW_24_EMPTY],
    ["wide 120 xhigh empty", AGY_WIDE_120_XHIGH_EMPTY],
    ["wide 120 Orchestrator (Neon) empty", AGY_WIDE_120_ORCHESTRATOR_PAREN_EMPTY],
    ["wide 120 Orchestrator · neon empty", AGY_WIDE_120_ORCHESTRATOR_DOT_EMPTY],
  ])("does not classify %s agy prompt as prompt_draft", (_label, capture) => {
    const result = classifyPaneActivity(capture, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS });
    expect(result.reason).not.toBe("prompt_draft");
    expect(result.state).not.toBe("attention");
  });

  it.each([
    ["narrow 33 single-line draft", AGY_NARROW_33_DRAFT, "> hello draft"],
    ["narrow 33 wrapped draft", AGY_NARROW_33_WRAPPED_DRAFT, "> hello draft that wraps across"],
    ["narrow 33 second-line draft", AGY_NARROW_33_SECOND_LINE_DRAFT, "second line draft"],
    ["wide 120 draft", AGY_WIDE_120_DRAFT, "> hello draft"],
    ["narrow 33 footerless draft", AGY_NARROW_33_FOOTERLESS_DRAFT, "> real draft here"],
    ["narrow 24 footerless draft", AGY_NARROW_24_FOOTERLESS_DRAFT, "> real draft here"],
    ["narrow 33 xhigh draft", AGY_NARROW_33_XHIGH_DRAFT, "> real draft at xhigh"],
    ["wide 120 xhigh draft", AGY_WIDE_120_XHIGH_DRAFT, "> real draft at xhigh"],
    ["narrow 33 Orchestrator (Neon) draft", AGY_NARROW_33_ORCHESTRATOR_PAREN_DRAFT, "> real orchestrator paren draft"],
    ["wide 120 Orchestrator (Neon) draft", AGY_WIDE_120_ORCHESTRATOR_PAREN_DRAFT, "> real orchestrator paren draft"],
    ["narrow 33 Orchestrator · neon draft", AGY_NARROW_33_ORCHESTRATOR_DOT_DRAFT, "> real orchestrator dot draft"],
    ["wide 120 Orchestrator · neon draft", AGY_WIDE_120_ORCHESTRATOR_DOT_DRAFT, "> real orchestrator dot draft"],
  ])("classifies %s as attention / prompt_draft", (_label, capture, expectedFragment) => {
    const result = classifyPaneActivity(capture, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS });
    expect(result.state).toBe("attention");
    expect(result.reason).toBe("prompt_draft");
    expect(result.evidence).toContain(expectedFragment);
  });

  it("keeps live mid-work above an empty narrow agy prompt as agent_active", () => {
    expect(classifyPaneActivity(AGY_NARROW_33_MID_WORK, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "agent_active", reason: "mid_work_pattern" });
  });

  it("keeps a permission question above an empty narrow agy prompt as permission_prompt", () => {
    expect(classifyPaneActivity(AGY_NARROW_33_PERMISSION, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "permission_prompt" });
  });

  it("shares the agy 1.5.25 xhigh and Orchestrator footer grammar with isAgyPaneReady and AgyRuntimeAdapter.parsePaneComposer", () => {
    expect(isAgyPaneReady(AGY_WIDE_120_XHIGH_EMPTY)).toBe(true);
    expect(isAgyPaneReady(AGY_WIDE_120_ORCHESTRATOR_PAREN_EMPTY)).toBe(true);
    expect(isAgyPaneReady(AGY_WIDE_120_ORCHESTRATOR_DOT_EMPTY)).toBe(true);

    const adapter = new AgyRuntimeAdapter({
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
      stateRoot: "/tmp/unused-hvxo-state",
      statusHookPath: "/tmp/unused-hvxo-hook.mjs",
    });
    const wired = paneComposerParsersFromAdapters({ agy: adapter });
    expect(wired.runtimes.has("agy")).toBe(true);
    expect(wired.parse("agy", AGY_NARROW_33_EMPTY)).toEqual({ text: ">", hasDraft: false });
    expect(wired.parse("agy", AGY_NARROW_33_XHIGH_DRAFT)).toEqual({ text: "> real draft at xhigh", hasDraft: true });
    expect(wired.parse("agy", AGY_NARROW_33_ORCHESTRATOR_PAREN_DRAFT)).toEqual({ text: "> real orchestrator paren draft", hasDraft: true });
    expect(wired.parse(undefined, AGY_NARROW_33_EMPTY)).toBeNull();
    expect(wired.parse("claude-code", AGY_NARROW_33_EMPTY)).toBeNull();
  });
});

describe("workspaces-hvxo: other runtimes draft detection remains unchanged", () => {
  it("still detects a clipped Claude draft above bare '? for shortcuts'", () => {
    const clippedClaudeDraft = [
      "  wrapped continuation line of a tall Claude draft",
      "  second continuation line with no upper border visible",
      RULE_33,
      "? for shortcuts",
      "",
    ].join("\n");
    expect(classifyPaneActivity(clippedClaudeDraft, { paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(classifyPaneActivity(clippedClaudeDraft, { runtime: "claude-code", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("still detects a Claude draft and empty framed composer above '? for shortcuts'", () => {
    const claudeDraft = ["● Ready.", RULE_40, "❯ unfinished claude draft", RULE_40, "? for shortcuts", ""].join("\n");
    const claudeEmpty = ["● Ready.", RULE_40, "❯ ", RULE_40, "? for shortcuts", ""].join("\n");
    expect(classifyPaneActivity(claudeDraft, { runtime: "claude-code", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(classifyPaneActivity(claudeEmpty, { runtime: "claude-code", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
  });

  it("does not clear a Claude pane when runtime is claude-code or unset even if '>' appears between rules", () => {
    const claudeBlockquoteClipped = [
      "  clipped claude draft quoting a rule",
      RULE_33,
      ">",
      RULE_33,
      "? for shortcuts",
      "",
    ].join("\n");
    expect(classifyPaneActivity(claudeBlockquoteClipped, { runtime: "claude-code", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(classifyPaneActivity(claudeBlockquoteClipped, { paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("requires matching upper and lower rule widths and excludes numbered selectors from agy draft", () => {
    const mismatchedRules = [
      "───",
      ">",
      RULE_33,
      "? for shortcuts",
      "",
    ].join("\n");
    expect(classifyPaneActivity(mismatchedRules, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });

    const numberedSelector = [
      RULE_33,
      "> 1. Approve",
      RULE_33,
      "             Gemini 4 Neon · high",
      "",
    ].join("\n");
    expect(classifyPaneActivity(numberedSelector, { runtime: "agy", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "selection_prompt" });
    expect(parseAgyPaneComposer(numberedSelector)).toBeNull();
  });

  it("still detects a Codex draft and empty placeholder unchanged", () => {
    const codexDraft = ["› unfinished codex draft", "gpt-5.4 high · Context [██░░] 25%", ""].join("\n");
    const codexEmpty = ["› Ask Codex to do anything", ""].join("\n");
    expect(classifyPaneActivity(codexDraft, { runtime: "codex", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(classifyPaneActivity(codexEmpty, { runtime: "codex", paneComposerParsers: AGY_COMPOSER_PARSERS }))
      .toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
  });
});

describe("workspaces-hvxo: both production callers (SessionTransport.send and SeatStructuralActivityService)", () => {
  let db: Database.Database | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  function setupAgySeat(paneContent: string) {
    db = createFullTestDb();
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = repo.createRig("hvxo-rig");
    const node = repo.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "agy", role: "worker" });
    const name = "build-impl@hvxo-rig";
    const session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: name });
    const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
    const now = new Date("2026-12-06T17:21:00Z");
    const store = new AgentActivityStore({
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      clock: c5ClockFromDate(() => now),
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, value) => Boolean(must(db).prepare(
        "SELECT 1 FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ?",
      ).get(id, value)),
    });
    // Stale-idle hook (30s old, beyond 15s fresh window, within 5min display window): forces paneVeto check.
    expect(store.recordHookEvent({
      runtime: "agy",
      sessionName: name,
      hookEvent: "Stop",
      occurredAt: new Date(now.getTime() - 30_000).toISOString(),
      generation,
    }).ok).toBe(true);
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
    return { transport, tmux, name, sendMessage, submitInput };
  }

  it.each([
    ["narrow 33 empty", AGY_NARROW_33_EMPTY],
    ["wide 120 empty", AGY_WIDE_120_EMPTY],
    ["wide 120 xhigh empty", AGY_WIDE_120_XHIGH_EMPTY],
    ["wide 120 Orchestrator (Neon) empty", AGY_WIDE_120_ORCHESTRATOR_PAREN_EMPTY],
    ["wide 120 Orchestrator · neon empty", AGY_WIDE_120_ORCHESTRATOR_DOT_EMPTY],
  ])("SessionTransport.send delivers to an agy seat at %s prompt", async (_label, capture) => {
    const f = setupAgySeat(capture);
    const probe = await probeSessionActivity({ clock: systemClock,
      sessionName: f.name,
      runtime: "agy",
      attachmentType: "tmux",
      tmuxAdapter: f.tmux,
      host: fixedHostEnvironment(),
      paneComposerParsers: AGY_COMPOSER_PARSERS,
    });
    expect(probe.reason).not.toBe("prompt_draft");
    const result = await f.transport.send(f.name, "ping");
    expect(result.ok).toBe(true);
    expect(f.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["narrow 33 draft", AGY_NARROW_33_DRAFT],
    ["narrow 33 wrapped draft", AGY_NARROW_33_WRAPPED_DRAFT],
    ["narrow 33 footerless draft", AGY_NARROW_33_FOOTERLESS_DRAFT],
    ["wide 120 draft", AGY_WIDE_120_DRAFT],
    ["narrow 33 xhigh draft", AGY_NARROW_33_XHIGH_DRAFT],
    ["wide 120 xhigh draft", AGY_WIDE_120_XHIGH_DRAFT],
    ["narrow 33 Orchestrator (Neon) draft", AGY_NARROW_33_ORCHESTRATOR_PAREN_DRAFT],
    ["wide 120 Orchestrator · neon draft", AGY_WIDE_120_ORCHESTRATOR_DOT_DRAFT],
  ])("SessionTransport.send refuses an agy seat holding a real %s", async (_label, capture) => {
    const f = setupAgySeat(capture);
    const result = await f.transport.send(f.name, "ping");
    expect(result).toMatchObject({
      ok: false,
      reason: "target_needs_input",
      activity: { state: "needs_input", reason: "prompt_draft" },
    });
    expect(f.sendMessage).not.toHaveBeenCalled();
    expect(f.submitInput).not.toHaveBeenCalled();
  });

  it("SeatStructuralActivityService.pollSeat reads narrow empty agy as non-draft and narrow/wide drafts as prompt_draft", async () => {
    const emptySvc = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(AGY_NARROW_33_EMPTY) }, c1SystemClock);
    emptySvc.attachPaneComposerParsers(AGY_COMPOSER_PARSERS);
    const emptyObs = await emptySvc.pollSeat(mintSessionName("build-impl@hvxo-rig"), undefined, "agy");
    expect(emptyObs?.reason).not.toBe("prompt_draft");
    expect(emptyObs?.state).not.toBe("attention");

    for (const draftCapture of [
      AGY_NARROW_33_DRAFT,
      AGY_WIDE_120_DRAFT,
      AGY_NARROW_33_FOOTERLESS_DRAFT,
      AGY_NARROW_33_XHIGH_DRAFT,
      AGY_NARROW_33_ORCHESTRATOR_PAREN_DRAFT,
      AGY_WIDE_120_ORCHESTRATOR_DOT_DRAFT,
    ]) {
      const draftSvc = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(draftCapture) }, c1SystemClock);
      draftSvc.attachPaneComposerParsers(AGY_COMPOSER_PARSERS);
      const draftObs = await draftSvc.pollSeat(mintSessionName("build-impl@hvxo-rig"), undefined, "agy");
      expect(draftObs).toMatchObject({ state: "attention", reason: "prompt_draft" });
    }
  });

  it("probeSessionActivity and SeatStructuralActivityService pass runtime so non-agy seats stay on Claude rules", async () => {
    const claudeBlockquoteClipped = [
      "  clipped claude draft quoting a rule",
      RULE_33,
      ">",
      RULE_33,
      "? for shortcuts",
      "",
    ].join("\n");
    const tmux = fakeTerminal(
      claudeBlockquoteClipped,
      vi.fn<(target: string, text: string, options?: unknown) => void>(),
      vi.fn<(target: string, options?: unknown) => void>(),
    );
    const probe = await probeSessionActivity({ clock: systemClock,
      sessionName: "exec-cos@hvxo-rig",
      runtime: "claude-code",
      attachmentType: "tmux",
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      paneComposerParsers: AGY_COMPOSER_PARSERS,
    });
    expect(probe).toMatchObject({ state: "needs_input", reason: "prompt_draft" });

    const svc = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(claudeBlockquoteClipped) }, c1SystemClock);
    svc.attachPaneComposerParsers(AGY_COMPOSER_PARSERS);
    const obs = await svc.pollSeat(mintSessionName("exec-cos@hvxo-rig"), undefined, "claude-code");
    expect(obs).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
});
