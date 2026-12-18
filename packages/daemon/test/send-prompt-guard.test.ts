import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// OPR.0.4.1.10 — rig send interactive-prompt / permission-block guard: KEYSTONE regression.
// Reproduces the 2026-06-20 footgun (a peer rig-send submitted an open AskUserQuestion default and
// shipped a release) and proves it is impossible by default. K-1..K-6 from the impl-prd plus the
// guard-required amendment tests (audit all-or-nothing, danger+wait rejection, send-readiness
// freshness fallback). Detector covered on BOTH the fresh-runtime-hook path and the capture-pane
// fallback (Codex's sole prompt guard — exact render from qa-codex-approval-render-research-20260627).
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, classifyPaneActivity, paneReadClause } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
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
// The open ship-authorizing AskUserQuestion from the 2026-06-20 incident (highlighted default first).
const SHIP_PROMPT = [
  "Authorize the 0.4.0 release?",
  "",
  "❯ 1. Authorize publish → @latest (Recommended)",
  "  2. Roll back",
  "  3. Hold",
].join("\n");

// Exact Codex v0.139.0 command-approval render (qa research). Codex does NOT emit a needs_input hook,
// so the capture-pane fallback is its only guard.
const CODEX_APPROVAL = [
  "  Would you like to run the following command?",
  "",
  "  Reason: Do you want to allow running exactly `touch /tmp/x`?",
  "",
  "  $ touch /tmp/x",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
].join("\n");

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendMessage: (target: string, text: string) => Promise<TmuxResult>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  submitInput: (target: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (paneId: string, lines?: number) => Promise<string | null>;
  getPaneCommand: (paneId: string) => Promise<string | null>;
}>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hasSession: overrides?.hasSession ?? (() => Promise.resolve(true)),
    probeSession: async (name: string) =>
      (await (overrides?.hasSession ?? (() => Promise.resolve(true)))(name))
        ? { state: "present" as const }
        : { state: "absent" as const },
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: overrides?.sendText ?? (() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: overrides?.sendKeys ?? (() => Promise.resolve({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (() => Promise.resolve("idle\n❯ ")),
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

describe("OPR.0.4.1.10 rig send prompt/permission guard (keystone)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let agentActivityStore: AgentActivityStore;
  let rigId: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    const rig = rigRepo.createRig("my-rig");
    rigId = rig.id;
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@my-rig" });
  });

  // Seed a Codex seat (Codex emits no needs_input Notification — its guard is the PermissionRequest
  // hook (hook-primary) + the capture-pane fallback).
  function seedCodexSeat(name = "dev-qa@my-rig") {
    const node = rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.qa"), { role: "worker", runtime: "codex" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name });
    return name;
  }
  afterEach(() => db.close());

  function makeTransport(tmux: TmuxAdapter, opts?: {
    withBus?: boolean;
    now?: () => Date;
    activityEndpointFile?: () => { baseUrl: string } | null;
  }) {
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, agentActivityStore,
      ...(opts?.withBus === false ? {} : { eventBus }),
      ...(opts?.now ? { clock: clockFromDate(opts.now) } : {}),
      ...(opts?.activityEndpointFile ? { activityEndpointFile: opts.activityEndpointFile } : {}),
    });
  }

  function spies() {
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    return { sendText, sendKeys };
  }

  function overrideEvents(): Record<string, unknown>[] {
    const rows = db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override' ORDER BY seq").all() as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  }

  it("allows an audited bare Enter to the Claude in Chrome introduction", async () => {
    const pane = "Claude in Chrome\nClaude can use Chrome through its extension: open sites\nRequires the Chrome extension\nenter to continue · esc to close";
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(pane), sendText, sendKeys }));
    expect((await t.send("dev-impl@my-rig", "hello")).reason).toBe("target_needs_input");
    const result = await t.send("dev-impl@my-rig", "\r", { dangerouslyInteract: true, reason: "acknowledge intro" });
    expect(result.ok).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).toHaveBeenCalledExactlyOnceWith("dev-impl@my-rig", ["Enter"], undefined, { blocked: "allow" });
    expect(overrideEvents()).toHaveLength(1);
  });

  // K-1: default send to a pane at an interactive prompt → refused, nothing typed/submitted.
  it("K-1: default send to an AskUserQuestion refuses (target_needs_input) and never types or submits", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "STAND DOWN, do not ship");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity?.state).toBe("needs_input");
    // OF-288: the override command is set off (in backticks: it holds '), so the "." after it is not pasted with it.
    expect(setOffCommands(must(r.error)).map(rigWords)).toEqual([["send", "dev-impl@my-rig", "<text>", "--dangerously-interact", "--reason", "<why>"]]);
    expect(closesCleanly(must(r.error), must(setOffCommands(must(r.error))[0]))).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // K-1 via fresh runtime hook (Claude permission_prompt) — primary detector path.
  it("K-1(hook): default send refuses on a fresh permission_prompt hook, no type/submit", async () => {
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Notification", subtype: "permission_prompt" });
    const { sendText, sendKeys } = spies();
    // Pane looks idle, but the fresh hook is authoritative → still refuses.
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("❯ \n  ⏵⏵ accept edits on"), sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity?.evidenceSource).toBe("runtime_hook");
    expect(sendText).not.toHaveBeenCalled();
  });

  // K-3 (footgun separation): --force does NOT bypass the prompt guard.
  it("K-3: --force to an interactive prompt is STILL refused (force does not bypass the prompt guard)", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "STAND DOWN", { force: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // K-4: only --dangerously-interact --reason drives the prompt, and it writes the audit record.
  it("K-4: --dangerously-interact --reason drives the prompt AND writes a transport.prompt_override audit", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "1", {
      dangerouslyInteract: true, reason: "unblock stuck release prompt", actorSession: "orch-lead@my-rig",
    });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith("dev-impl@my-rig", "1", undefined, { bracketed: false, blocked: "allow" });
    expect(sendKeys).not.toHaveBeenCalled(); // A numbered choice may already have submitted.
    const events = overrideEvents();
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({
      type: "transport.prompt_override",
      sessionName: "dev-impl@my-rig",
      actorSession: "orch-lead@my-rig",
      detectedState: "needs_input",
      overrideReason: "unblock stuck release prompt",
    });
    // overrideReason (caller) is distinct from detectedReason (classifier) — not overloaded.
    expect(typeof must(events[0])["detectedReason"]).toBe("string");
    expect(must(events[0])["detectedReason"]).not.toBe(must(events[0])["overrideReason"]);
  });

  // K-5: Codex approval prompt via the capture-pane fallback (Codex has no needs_input hook).
  it("K-5: a Codex command-approval render is detected via the capture-pane fallback and blocks default/force", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(CODEX_APPROVAL), sendText }));
    const def = await t.send("dev-impl@my-rig", "hi");
    expect(def.ok).toBe(false);
    expect(def.reason).toBe("target_needs_input");
    expect(def.activity?.evidenceSource).toBe("pane_heuristic");
    const forced = await t.send("dev-impl@my-rig", "hi", { force: true });
    expect(forced.ok).toBe(false);
    expect(forced.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("a current Codex usage limit allows an ordinary send without a prompt override", async () => {
    const seat = seedCodexSeat();
    agentActivityStore.recordHookEvent({ runtime: "codex", sessionName: seat, hookEvent: "at_limit" });
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({
      capturePaneContent: () => Promise.resolve("■ You've hit your usage limit.\n› "),
      sendText, sendKeys,
    }));
    expect((await transport.send(seat, "continue when ready")).ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith(seat, "continue when ready");
    expect(sendKeys).toHaveBeenCalledWith(seat, ["Enter"]);
    expect(overrideEvents()).toEqual([]);
  });

  // K-5 HOOK-PRIMARY (founder expansion): a fresh Codex PermissionRequest hook is the PRIMARY signal —
  // it blocks default/raw/force even when the pane looks idle (a high-stakes guard must not depend on
  // screen-scraping). Only --dangerously-interact --reason drives it (+ audit).
  it("K-5(hook): a Codex PermissionRequest hook is HOOK-PRIMARY — default/raw/force refused, only --dangerously-interact drives + audits", async () => {
    const seat = seedCodexSeat();
    agentActivityStore.recordHookEvent({ runtime: "codex", sessionName: seat, hookEvent: "PermissionRequest", subtype: "Bash" });
    const { sendText, sendKeys } = spies();
    // Pane looks idle, but the fresh hook is authoritative.
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("› ready\n\n  gpt-5.5 xhigh fast · Context [████ ] · ~/code"), sendText, sendKeys }));

    const def = await t.send(seat, "hi");
    expect(def.ok).toBe(false);
    expect(def.reason).toBe("target_needs_input");
    expect(def.activity?.evidenceSource).toBe("runtime_hook"); // HOOK-PRIMARY, not screen-scrape
    expect(def.activity?.reason).toBe("permission_request");

    const raw = await t.send(seat, "/compact", {});
    expect(raw.ok).toBe(false);
    expect(raw.reason).toBe("target_needs_input");

    const forced = await t.send(seat, "hi", { force: true });
    expect(forced.ok).toBe(false);
    expect(forced.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();

    const drive = await t.send(seat, "1", { dangerouslyInteract: true, reason: "approve the blocked command", actorSession: "orch-lead@my-rig" });
    expect(drive.ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith(seat, "1", undefined, { bracketed: false, blocked: "allow" });
    const ev = overrideEvents();
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ detectedState: "needs_input", detectedReason: "permission_request", overrideReason: "approve the blocked command" });
  });

  // BOTH PATHS: when the hook is ABSENT (or stale), the capture-pane fallback still catches a Codex
  // approval render — so the guard holds via EITHER path.
  it("K-5(both-paths): with NO hook, a Codex approval render is still caught by the capture-pane fallback", async () => {
    const seat = seedCodexSeat("dev-qa2@my-rig");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(CODEX_APPROVAL), sendText }));
    const def = await t.send(seat, "hi");
    expect(def.ok).toBe(false);
    expect(def.reason).toBe("target_needs_input");
    expect(def.activity?.evidenceSource).toBe("pane_heuristic"); // fell back to the scan
    expect(sendText).not.toHaveBeenCalled();
  });

  // K-6 (the headline): a stand-down peer message to a ship-authorizing prompt cannot ship the release.
  it("K-6: a stand-down message to a ship-authorizing AskUserQuestion does NOT submit it", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText, sendKeys }));
    const r = await t.send("advisor@my-rig".replace("advisor@my-rig", "dev-impl@my-rig"), "STAND DOWN, brief-gated, do not ship");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    // The release-authorizing default was NEVER selected/submitted.
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Amendment 1: audit all-or-nothing — no eventBus → dangerous override refuses without sending.
  it("AMEND: --dangerously-interact with no audit sink refuses (prompt_override_audit_unavailable), no send", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText, sendKeys }), { withBus: false });
    const r = await t.send("dev-impl@my-rig", "1", { dangerouslyInteract: true, reason: "x" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("prompt_override_audit_unavailable");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Amendment: --dangerously-interact without a reason refuses (domain belt; route/CLI also reject).
  it("AMEND: --dangerously-interact without --reason refuses, no send", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText }));
    const r = await t.send("dev-impl@my-rig", "1", { dangerouslyInteract: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("dangerously_interact_requires_reason");
    expect(sendText).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.28 Part A — REVERSES the pre-slice-28 behavior: a stale-but-latest
  // `idle` hook (display-fresh <5min, but >15s send window) is now SENDABLE. The
  // latest-by-seq idle proves no newer activity exists (had the seat started
  // work, the newest hook would be UserPromptSubmit/PermissionRequest, not idle),
  // so the send trusts the hook ordering over the flaky real-time pane that Codex
  // cannot reliably parse (the original no_activity_signal regression). Ratified:
  // IMPL-SPEC §2.1 + orch-advisor checkpoint 4 (residual hook-didn't-fire risk is
  // bounded/recoverable — a text paste to a working seat, not prompt-driving —
  // and Part B makes the hook reliable). Fresh non-idle hooks + fresh
  // PermissionRequest still block (K-5 tests :178-237, unchanged).
  function seedStaleIdleHook(fixedNow: Date) {
    // Hook says idle, recorded 90s ago: display-fresh (<5min) but send-stale (>15s).
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop",
      occurredAt: new Date(fixedNow.getTime() - 90_000).toISOString(),
    });
  }

  it("Part A: a send-stale IDLE hook + a CLEAN pane sends (the unblock)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("idle\n❯ "), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("Part A: a send-stale IDLE hook + an UNPARSEABLE pane still sends (flaky-Codex case)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true); // unknown pane does NOT veto → trust the stale-idle hook
    expect(sendText).toHaveBeenCalled();
  });

  // Guard code-review Blocker 1: the narrow picker/permission veto — a stale-idle
  // hook must NOT paste+Enter onto an actually-visible picker/permission prompt.
  it("Part A: a send-stale IDLE hook is VETOED by a visible AskUserQuestion picker (refused, nothing typed)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("Part A: a send-stale IDLE hook is VETOED by a visible Codex approval prompt (refused)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(CODEX_APPROVAL), sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
  });

  // workspaces-i7zx4: a Claude composer of faint words around a PLAIN space cannot be told from a person's draft. The plain read
  // says "draft"; the styled recheck must keep it one (only the separator after the glyph is exempt), so no site sends onto it.
  const claudeLayout = (prompt: string) => ["● Done.", "", "─".repeat(40), prompt, "─".repeat(40), "", "  ⏵⏵ accept edits on (shift+tab to cycle)", ""].join("\n");
  const composerPane = (styledPrompt: string) => (_pane: string, _lines?: number, opts?: { escapeSequences?: boolean }) =>
    Promise.resolve(opts?.escapeSequences ? claudeLayout(styledPrompt) : claudeLayout("❯\u00a0yes run"));
  const FAINT_COMPOSER = "❯\u00a0\x1b[2myes run\x1b[0m";
  const PLAIN_COMPOSER = "❯\u00a0yes run";
  const MIXED_COMPOSER = "❯\u00a0\x1b[2myes\x1b[0m \x1b[2mrun\x1b[0m";

  it("i7zx4: a send-stale IDLE hook is VETOED by a composer of faint words around a plain space (refused, nothing typed)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const run = async (styledPrompt: string) => {
      const { sendText, sendKeys } = spies();
      const t = makeTransport(mockTmux({ capturePaneContent: composerPane(styledPrompt), sendText, sendKeys }), { now: () => fixedNow });
      const r = await t.send("dev-impl@my-rig", "hi");
      return { r, typed: sendText.mock.calls.length + sendKeys.mock.calls.length };
    };
    expect((await run(FAINT_COMPOSER)).r.ok).toBe(true); // control: Claude's all-faint suggestion does not veto
    const plain = await run(PLAIN_COMPOSER);
    expect(plain.r.reason).toBe("target_needs_input"); // control: a plain draft vetoes
    expect(plain.typed).toBe(0);
    const mixed = await run(MIXED_COMPOSER);
    expect(mixed.r.reason).toBe("target_needs_input");
    expect(mixed.typed).toBe(0);
  });

  it("i7zx4: a nudge behind a FRESH idle hook refuses a composer of faint words around a plain space (the nudge guard)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    // Fresh (1s, inside the 15s send window): readiness trusts the hook, so only the nudge guard's own pane read can refuse.
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop",
      occurredAt: new Date(fixedNow.getTime() - 1_000).toISOString(),
    });
    const run = async (styledPrompt: string) => {
      const { sendText, sendKeys } = spies();
      const t = makeTransport(mockTmux({ capturePaneContent: composerPane(styledPrompt), sendText, sendKeys }), { now: () => fixedNow });
      const r = await t.send("dev-impl@my-rig", "nudge", { messageClass: "nudge" });
      return { r, typed: sendText.mock.calls.length };
    };
    expect((await run(FAINT_COMPOSER)).typed).toBe(1); // control: a nudge goes past Claude's all-faint suggestion
    const plain = await run(PLAIN_COMPOSER);
    expect(plain.r.reason).toBe("target_needs_input"); // control: a plain draft refuses the nudge
    expect(plain.typed).toBe(0);
    const mixed = await run(MIXED_COMPOSER);
    expect(mixed.r.reason).toBe("target_needs_input");
    expect(mixed.typed).toBe(0);
  });

  // OPR.0.4.3.28 Part A — a stale NON-idle (running) hook is NOT trusted; it
  // falls through to the real-time pane probe (unchanged; only stale-idle is new).
  it("Part A: a stale NON-idle (running) hook falls through to the pane probe", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date(fixedNow.getTime() - 90_000).toISOString(), // stale + running
    });
    const { sendText } = spies();
    // Pane is idle: the stale running hook did NOT block; the send proceeds via the pane.
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("idle\n❯ "), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    // Had the stale running hook been trusted, the send would refuse (mid_work).
    // It proceeded → the stale non-idle hook fell through to the pane (not trusted).
    expect(r.ok).toBe(true);
    expect(r.activity?.evidenceSource).not.toBe("runtime_hook");
    expect(sendText).toHaveBeenCalled();
  });

  // A latest hook that says the seat waits on a person stays authoritative past the send window when
  // the pane cannot be read. 2026-10-08: a Claude AskUserQuestion with option previews read unknown,
  // its permission_prompt hook was 36 s old, and a watchdog wake's Enter chose the first option.
  // No capture of that render exists, so these use a pane the classifier cannot parse.
  const UNRECOGNIZED_PANE = "xyzzy no prompt here";
  function seedPersonWaitingHook(fixedNow: Date, ageMs: number) {
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Notification", subtype: "permission_prompt",
      occurredAt: new Date(fixedNow.getTime() - ageMs).toISOString(),
    });
  }

  it.each([
    ["36 s old (past the send window)", 36_000],
    ["10 min old (past the store's freshness window)", 600_000],
  ])("a latest permission_prompt hook %s + an unrecognized pane refuses, nothing typed", async (_label, ageMs) => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, ageMs);
    expect(classifyPaneActivity(UNRECOGNIZED_PANE).state).toBe("unknown");
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(UNRECOGNIZED_PANE), sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "You are parked while holding 1 open obligation");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity).toMatchObject({ state: "needs_input", evidenceSource: "runtime_hook" });
    // The watchdog's parked-owner policy records this exact shape as an interactive refusal.
    expect(r.error).toMatch(/^Refused: .* is at an interactive prompt \(permission_prompt; latest hook, pane read as unknown \(no_activity_signal\)\)/);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Native comms step 2 (design-native-comms-20261030 §7 F1): a prompt answered YES is followed by PostToolUse
  // (measured on Claude Code 2.1.314), so the guard no longer holds the seat at the prompt.
  it.each([
    ["2 s", 2_000],
    ["30 s", 30_000],
  ])("a permission_prompt hook followed by PostToolUse %s ago + an unrecognized pane is NOT refused as an interactive prompt", async (_label, postAgeMs) => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "PostToolUse", subtype: "Bash",
      occurredAt: new Date(fixedNow.getTime() - postAgeMs).toISOString(),
    });
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(UNRECOGNIZED_PANE), sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "You are parked while holding 1 open obligation");
    expect(r.ok).toBe(true);
    expect(r.reason).not.toBe("target_needs_input");
    expect(sendText).toHaveBeenCalled();
  });

  // Step-2 review F1: PostToolUse is relayed async, so it can ARRIVE after a newer prompt. The prompt at -30 s is the seat's
  // state; a PostToolUse that arrives later but happened at -34 s must not clear it.
  it("a PostToolUse that arrives after a newer permission_prompt (its eventAt older) does not clear it: refused, nothing typed", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 30_000);
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "PostToolUse", subtype: "Bash",
      occurredAt: new Date(fixedNow.getTime() - 34_000).toISOString(),
    });
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(UNRECOGNIZED_PANE), sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "You are parked while holding 1 open obligation");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("a stale permission_prompt hook + an EMPTY pane refuses and names what was observed (empty_capture), not an unrecognized pane", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    expect(classifyPaneActivity("").reason).toBe("empty_capture");
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(""), sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.error).toContain("(permission_prompt; latest hook, pane read as unknown (empty_capture))");
    expect(r.error).not.toContain("unrecognized");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("a stale permission_prompt hook + a pane capture that throws refuses and says the pane not read (capture_failed), not that it was read", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => { return Promise.reject(new Error("capture boom")); }, sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.error).toContain("(permission_prompt; latest hook, pane not read (capture_failed))");
    expect(r.error).not.toContain("read as unknown");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Every unknown probe reason (census: the state:"unknown" sites of probeSessionActivity/classifyPaneActivity)
  // split by whether any pane content was captured. no_session is unreachable through send() (the session name is
  // always a string there), so it is pinned here at the wording function only.
  it.each([
    "capture_failed", "unsupported_attachment", "unsupported_runtime", "session_missing", "tmux_unavailable", "no_session",
  ])("the refusal wording says the pane was not read for %s", (reason) => {
    expect(paneReadClause(reason)).toBe(`pane not read (${reason})`);
  });

  it.each(["empty_capture", "no_activity_signal"])("the refusal wording says the pane was read as unknown for %s", (reason) => {
    expect(paneReadClause(reason)).toBe(`pane read as unknown (${reason})`);
  });

  it("a stale permission_prompt hook + a recognized empty composer sends (no new refusal at an idle prompt)", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("idle\n❯ "), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("a stale permission_prompt hook + a pane showing live work sends (an approved tool is running)", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    const pane = "⏺ Bash(npm test)\n✻ Running… (1m 2s · esc to interrupt)";
    expect(classifyPaneActivity(pane).state).toBe("agent_active");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(pane), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("a stale RUNNING hook + an unrecognized pane still sends (only a person-waiting hook holds)", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date(fixedNow.getTime() - 36_000).toISOString(),
    });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(UNRECOGNIZED_PANE), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // Codex 0.157: the empty-composer placeholder is on screen idle AND while Codex streams with its
  // Working row hidden. It may unlock a --wait-for-idle send once the hooks have aged out, never
  // while a display-fresh running hook says the turn is still in progress.
  const CODEX_PLACEHOLDER_PANE = [
    "› Ask Codex to do anything",
    "  GPT-5.5 medium · ~/code/projects/openrig · Verify assigned outcome",
    "  ← for agents · ? for shortcuts",
  ].join("\n");

  function seedCodexHook(fixedNow: Date, hookEvent: string, ageMs: number, name: string) {
    agentActivityStore.recordHookEvent({
      runtime: "codex", sessionName: name, hookEvent,
      occurredAt: new Date(fixedNow.getTime() - ageMs).toISOString(),
    });
  }

  it("Codex 0.157: --wait-for-idle does not treat the placeholder as idle while a running hook is display-fresh", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 90_000, seat); // send-stale, display-fresh
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(CODEX_PLACEHOLDER_PANE), sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wait_for_idle_timeout");
    expect(r.activity?.state).toBe("running");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("Codex 0.157: --wait-for-idle sends to the placeholder once the running hook has aged out", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat); // older than the 5-min store window
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(CODEX_PLACEHOLDER_PANE), sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(r.activity?.state).toBe("idle");
    expect(r.activity?.evidenceSource).toBe("pane_heuristic");
    expect(sendText).toHaveBeenCalled();
  });

  it("Codex 0.157: an unknown SessionStart hook does not block the placeholder idle verdict", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "SessionStart", 90_000, seat);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(CODEX_PLACEHOLDER_PANE), sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("Codex 0.158: --wait-for-idle does not send to the placeholder while a Working row sits far above it, hook aged out", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat);
    const busyPane = [
      "• Working (6m 02s • esc to interrupt)",
      ...Array.from({ length: 10 }, (_, i) => `  incoming message line ${String(i + 1)}`),
      "",
      CODEX_PLACEHOLDER_PANE,
    ].join("\n");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(busyPane), sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wait_for_idle_timeout");
    expect(r.activity?.state).toBe("running");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("Codex 0.158: completed 'Working tree is clean.' prose far above the placeholder does not block a send", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat);
    const idlePane = [
      "• Working tree is clean.",
      ...Array.from({ length: 10 }, (_, i) => `  summary line ${String(i + 1)}`),
      "",
      CODEX_PLACEHOLDER_PANE,
    ].join("\n");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(idlePane), sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("Claude Code is unchanged: a bare ❯ pane still sends past a send-stale running hook", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date(fixedNow.getTime() - 90_000).toISOString(),
    });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("idle\n❯ "), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // OPR.0.4.3.28 correction — INVERT fail-closed-on-unknown. `unknown` telemetry
  // (absent/failed, NOT positive picker evidence) now PROCEEDS with a non-blocking
  // advisory that still NAMES the failed producer link. Was: refused
  // target_activity_unknown. Hooks are advisory telemetry, not send authority.
  // B1 (honest seat status): no stored hook does not prove ingest rejected one — the relay may
  // never have posted. The advisory names the gap without blaming a link it did not observe.
  it("Part C (inverted): unknown PROCEEDS with an advisory that no hook is stored, without claiming ingest is DOWN, and names no token (06u5 D3)", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText }));
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("producer-link:");
    expect(r.warning).toContain("no activity hook is stored for this seat");
    expect(r.warning).toContain("which link failed is not identified");
    expect(r.warning, "06u5 D3: the relay needs no token, and ingest refuses for no token").not.toMatch(/token/i);
    expect(r.warning).not.toContain("daemon-ingest link DOWN");
    expect(sendText).toHaveBeenCalled();
  });

  // B1: only the tmux SESSION environment is inspected. Its absence alone does not establish
  // absence from an env-prefixed agent launch, so it is UNKNOWN — never DOWN, never a relaunch order.
  it("Part C (inverted): relay prerequisites absent from the tmux session env are UNKNOWN for the agent, never DOWN", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText });
    const tmux = Object.assign(base, { hasSessionEnv: () => Promise.resolve(false) });
    const t = makeTransport(tmux);
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("seat-env UNKNOWN — relay URL, OPENRIG_RUNTIME absent from the tmux session environment");
    expect(r.warning).toContain("the agent process environment was not inspected");
    expect(r.warning, "06u5 D3: a seat needs no activity token, so none is named missing").not.toContain("activity token");
    expect(r.warning).not.toContain("DOWN");
    expect(r.warning).not.toContain("Relaunch");
    expect(sendText).toHaveBeenCalled();
  });

  it("uses a valid activity-endpoint file for the URL; the runtime is still named (the file never carries it)", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText });
    const tmux = Object.assign(base, { hasSessionEnv: () => Promise.resolve(false) });
    const t = makeTransport(tmux, {
      activityEndpointFile: () => ({ baseUrl: "http://127.0.0.1:7433" }),
    });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("no activity hook is stored for this seat");
    expect(r.warning).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment");
    expect(r.warning).not.toContain("relay URL,");
    expect(r.warning).not.toContain("Relaunch");
    expect(r.warning).not.toContain("present-but-never-rendered");
    expect(sendText).toHaveBeenCalled();
  });

  it("reports tmux session-env lookup failure as unknown when no endpoint-file fallback is confirmed", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText });
    const tmux = Object.assign(base, { hasSessionEnv: () => Promise.resolve(null) });
    const t = makeTransport(tmux);
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("seat-env UNKNOWN — session-environment lookup failed for relay URL, OPENRIG_RUNTIME");
    expect(r.warning).not.toContain("absent from");
    expect(r.warning).not.toContain("Relaunch");
    expect(sendText).toHaveBeenCalled();
  });

  it("recognizes the relay's supported port plus legacy RIGGED_ runtime env route", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText });
    const tmux = Object.assign(base, {
      hasSessionEnv: (_sessionName: string, varName: string) =>
        Promise.resolve(varName === "OPENRIG_PORT" || varName === "RIGGED_RUNTIME"),
    });
    const t = makeTransport(tmux);
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("no activity hook is stored for this seat");
    expect(r.warning).not.toContain("seat-env");
    expect(r.warning).not.toContain("Relaunch");
    expect(sendText).toHaveBeenCalled();
  });

  it("B1: names a missing OPENRIG_RUNTIME (the relay posts nothing without it) when the URL is present", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText });
    const tmux = Object.assign(base, {
      hasSessionEnv: (_sessionName: string, varName: string) =>
        Promise.resolve(varName === "OPENRIG_URL"),
    });
    const r = await makeTransport(tmux).send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment");
    expect(r.warning).not.toContain("relay URL,");
    expect(sendText).toHaveBeenCalled();
  });

  describe("B1: a hook's age is checked before it is called recent; its generation verdict is kept", () => {
    const now = new Date("2026-10-03T06:00:00.000Z");
    function storeWith(opts: { generation: string | null; live: string | null; registered?: boolean; resolver?: boolean }) {
      return new AgentActivityStore({
        sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, clock: c5ClockFromDate(() => now),
        ...(opts.resolver === false ? {} : {
          resolveOccupantGeneration: () => opts.live,
          isRegisteredOccupantGeneration: () => opts.registered ?? true,
        }),
      });
    }
    async function adviseWith(store: AgentActivityStore, ageMs: number, generation: string | null,
      hasSessionEnv?: (sessionName: string, varName: string) => Promise<boolean | null>) {
      store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
        occurredAt: new Date(now.getTime() - ageMs).toISOString(), generation });
      const { sendText } = spies();
      const base = mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText });
      const tmuxAdapter = hasSessionEnv ? Object.assign(base, { hasSessionEnv }) : base;
      const t = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: store, clock: clockFromDate(() => now), tmuxAdapter });
      const r = await t.send("dev-impl@my-rig", "hi");
      expect(r.ok).toBe(true);
      expect(sendText).toHaveBeenCalled();
      return r.warning ?? "";
    }
    const FOUR_DAYS = 4 * 24 * 3600 * 1000;

    it("an OLD prior-generation hook is STALE with its mismatch kept — never 'a recent hook exists'", async () => {
      const w = await adviseWith(storeWith({ generation: "dead-gen", live: "live-gen" }), FOUR_DAYS, "dead-gen");
      expect(w).toContain("producer link STALE — the last activity hook arrived 345600s ago, beyond the 300s store window");
      expect(w).toContain("it belongs to a PRIOR occupant generation (a dead tenure)");
      expect(w).not.toContain("recent hook exists");
      expect(w).not.toContain("producer link OK");
    });

    it("a RECENT prior-generation hook keeps its generation-distinct verdict, never 'producer link OK'", async () => {
      const w = await adviseWith(storeWith({ generation: "dead-gen", live: "live-gen" }), 20_000, "dead-gen");
      expect(w).toContain("hook received from a prior occupant — a recent hook exists (20s ago) but it belongs to a PRIOR occupant generation");
      expect(w).not.toContain("producer link OK");
    });

    // review-r2's combined-condition regressions on #606 (66305b46): a recent hook that is not the
    // LIVE occupant's says nothing about this occupant's producer, so the env uncertainty stays.
    it("keeps missing-runtime uncertainty when a recent prior-generation hook is stored", async () => {
      const w = await adviseWith(storeWith({ generation: "dead-gen", live: "live-gen" }), 20_000, "dead-gen",
        (_s, name) => Promise.resolve(name === "OPENRIG_URL"));
      expect(w).toContain("PRIOR occupant generation");
      expect(w).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment");
      expect(w).not.toContain("producer link OK");
    });

    it("keeps environment-lookup uncertainty with a recent unresolved-generation hook", async () => {
      const w = await adviseWith(storeWith({ generation: "some-gen", live: null }), 20_000, "some-gen",
        () => { return Promise.reject(new Error("synthetic unavailable lookup")); });
      expect(w).toContain("generation UNRESOLVABLE");
      expect(w).toContain("seat-env UNKNOWN — session-environment lookup failed for relay URL, OPENRIG_RUNTIME");
      expect(w).toContain("the agent process environment was not inspected");
      expect(w).not.toContain("producer link OK");
    });

    it("an OLD hook with no carried generation is STALE and says so", async () => {
      const w = await adviseWith(storeWith({ generation: null, live: "live-gen" }), FOUR_DAYS, null);
      expect(w).toContain("producer link STALE");
      expect(w).toContain("it carried NO occupant generation");
      expect(w).not.toContain("recent hook exists");
    });

    it("an OLD hook with no generation gate is STALE, not 'producer link OK'", async () => {
      const w = await adviseWith(storeWith({ generation: null, live: null, resolver: false }), FOUR_DAYS, null);
      expect(w).toContain("producer link STALE — the last activity hook arrived 345600s ago (beyond the store window)");
      expect(w).not.toContain("producer link OK");
    });
  });

  // OPR.0.4.3.28 correction — --dangerously-interact no longer REQUIRES --reason for
  // `unknown` telemetry (it proceeds normally now); the reason gate scopes to the
  // positive-picker needs_input case only.
  it("correction: --dangerously-interact WITHOUT --reason PROCEEDS on unknown telemetry (no picker) AND still carries the advisory", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText }));
    const r = await t.send("dev-impl@my-rig", "hi", { dangerouslyInteract: true });
    expect(r.ok).toBe(true);
    // B1 code-review fix: the advisory attaches on unknown telemetry REGARDLESS of
    // --dangerously-interact — the override branch no longer bypasses unknown handling.
    expect(r.warning).toContain("producer-link:");
    expect(sendText).toHaveBeenCalled();
  });

  // OPR.0.4.3.28 B1 code-review regression — the exact bypass the reviewer caught:
  // --dangerously-interact WITH --reason on an actually-unknown pane must STILL return
  // ok:true WITH the advisory warning (previously the dangerouslyInteract branch skipped
  // the unknown handling and returned no warning).
  it("B1: --dangerously-interact + --reason on unknown telemetry returns ok:true WITH the advisory", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText }));
    const r = await t.send("dev-impl@my-rig", "hi", { dangerouslyInteract: true, reason: "driving anyway", actorSession: "orch-lead@my-rig" });
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("producer-link:");
    expect(sendText).toHaveBeenCalled();
  });

  // W2a-1 round-3 — the producer-link advisory must NOT collapse a FRESH generation verdict into a
  // false clock-stale/seat-quiet warning. A resolver-backed store + a hook that carried NO generation
  // ⇒ generation_unverifiable (state unknown, stale:true, but age ~0). The advisory must name the
  // generation cause honestly (UNVERIFIABLE — this emitting path carried none), never "beyond the
  // store window / seat quiet". This is the inert-visible differentiation at the SessionTransport seam.
  it("W2a-1: a FRESH generation_unverifiable read yields a generation-distinct advisory, NOT clock-stale/seat-quiet", async () => {
    const now = new Date("2026-06-27T12:00:00.000Z");
    // The seat HAS a tenure (registerSession minted one), so the live generation resolves; the hook
    // carries NO generation ⇒ generation_unverifiable (fresh, age ~0).
    const genStore = new AgentActivityStore({
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus,
      clock: c5ClockFromDate(() => now),
      resolveOccupantGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    });
    genStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@my-rig",
      hookEvent: "UserPromptSubmit",
      occurredAt: now.toISOString(),
      // deliberately NO generation carried ⇒ recorded null ⇒ unverifiable
    });
    const { sendText } = spies();
    const t = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),

      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter: mockTmux({ capturePaneContent: () => Promise.resolve("xyzzy no prompt here"), sendText }),
      agentActivityStore: genStore,
      clock: clockFromDate(() => now),
    });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("producer-link:");
    expect(r.warning).toContain("carried NO occupant generation"); // generation-distinct, not clock-stale
    expect(r.warning).toContain("the emitting launch path supplied NO occupant generation");
    expect(r.warning).toContain("UNVERIFIABLE, not a quiet seat");
    expect(r.warning).not.toContain("not yet wired");
    expect(r.warning).not.toContain("beyond the store window");
    expect(r.warning).not.toContain("gone quiet");
    expect(sendText).toHaveBeenCalled();
  });

  it("AMEND: a hook fresh within the send window (idle) is authoritative and the send proceeds", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop",
      occurredAt: new Date(fixedNow.getTime() - 10_000).toISOString(),
    });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(SHIP_PROMPT), sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.activity === undefined || r.activity.evidenceSource === "runtime_hook").toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // FR-1c: a permission question with no visible selector is still detected (Codex/Claude robustness).
  it("FR-1c: a permission question line with no selector in view is classified needs_input", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({
      capturePaneContent: () => Promise.resolve(["Do you want to proceed with this deploy?", "", "  gpt-5.5 · Context [████ ] · ~/code"].join("\n")),
      sendText,
    }));
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
  });

  // FORWARD-FIX 1 (research: ntm e28763e / AgentDeck) — a real prompt whose selector is pushed past
  // the bottom 8 lines by Claude Code's tall footer (status bar + permission hint + separators + input
  // box) must still be detected. With the old 8-line scan the selector here (9th non-blank from the
  // bottom) is missed and the ⏵⏵ idle bar on the last line FALSE-IDLES it → a send lands on the prompt.
  // The widened 12-line prompt scan catches it.
  const FOOTER_PUSHED_PROMPT = [
    "Allow this edit to session-transport.ts?",
    "",
    "❯ 1. Yes",
    "  2. Yes, allow all edits in domain/ this session",
    "  3. No, and tell Claude what to do differently",
    "  4. No, and keep this file read-only",
    "",
    "  Use ↑↓ to choose, enter to confirm",
    "",
    "──────────────── dev-impl@my-rig ────────────────",
    "❯ ",
    "──────────────────────────────────────────────────",
    "  ⏵⏵ accept edits on (shift+tab to cycle)",
  ].join("\n");

  it("FORWARD-FIX 1: a prompt pushed past the bottom 8 lines by a tall footer is still needs_input (not false-idle)", () => {
    const c = classifyPaneActivity(FOOTER_PUSHED_PROMPT);
    expect(c.state).toBe("attention");
    expect(c.reason).toBe("selection_prompt");
  });

  it("FORWARD-FIX 1: a default send to a footer-pushed prompt is refused (no false-idle send)", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve(FOOTER_PUSHED_PROMPT), sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "looks good");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Idle/busy activity does not establish native identity: this fixture has no bound pane or PID.
  it("idle activity sends with a runtime advisory; busy activity adds its advisory with or without force", async () => {
    const runtimeAdvisory = "runtime: Claude runtime observation or older launch binding is unavailable; delivery proceeds without verified native identity.";
    const idleSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const idle = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("Done.\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)"), sendText: idleSpy }));
    const idleRes = await idle.send("dev-impl@my-rig", "hi");
    expect(idleRes.ok).toBe(true);
    expect(idleRes.warning).toContain(runtimeAdvisory);
    expect(idleRes.warning).not.toContain("mid-task");
    expect(idleRes.warning).not.toContain("producer-link:");
    expect(idleSpy).toHaveBeenCalled();

    const runSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const running = makeTransport(mockTmux({ capturePaneContent: () => Promise.resolve("Working on task...\n⠋ Processing\nesc to interrupt"), sendText: runSpy }));
    // Default (non-force) send on a running/busy pane now PROCEEDS with a non-blocking advisory
    // (was: ok:false mid_work). The existing prompt refusal remains in force.
    const def = await running.send("dev-impl@my-rig", "hi");
    expect(def.ok).toBe(true);
    expect(def.warning).toContain(runtimeAdvisory);
    expect(def.warning).toContain("mid-task");
    expect(def.warning).toContain("busy is advisory");
    // --force is now a no-op on this path (kept for back-compat) — still delivers.
    const forced = await running.send("dev-impl@my-rig", "hi", { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.warning).toContain(runtimeAdvisory);
    expect(forced.warning).toContain("mid-task");
    expect(forced.warning).toContain("busy is advisory");
    expect(runSpy).toHaveBeenCalled();
  });
});
