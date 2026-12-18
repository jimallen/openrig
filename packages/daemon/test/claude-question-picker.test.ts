import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// Native Claude 2.1.289 at 160x40 and 100x40; only setup/history before the
// question or dismissed result is omitted. All combinations below are constructed.
const native = JSON.parse(readFileSync(new URL("./fixtures/claude-question-picker-2.1.289.json", import.meta.url), "utf8")) as Record<string, string>;
// Reporter capture and explicitly constructed variant from issue #728. Only the
// excerpt was posted; fixture metadata records its position in the 160x50 pane.
const reporter = JSON.parse(readFileSync(new URL("./fixtures/claude-question-picker-issue728.json", import.meta.url), "utf8")) as {
  rows: number;
  excerptStartLine: number;
  capturedExcerpt: string;
  constructedWrappedDescriptionExcerpt: string;
};
const footer = "Enter to select · ↑/↓ to navigate · Esc to cancel";
const border = "────────────────────────────────────────────";
const framed = (prompt: string) => ["● The earlier question is answered.", border, prompt, border,
  "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents"].join("\n");
const picker12 = ["Which region?", "❯ 1. us-east", "     First region description", "  2. us-west",
  "     Second region description", "  3. eu-west", "     Third region description", "  4. ap-south",
  "     Fourth region description", "     Description continuation A", "     Description continuation B",
  "     Description continuation C", footer].join("\n");
const picker13 = picker12.replace(footer, "     One extra description continuation\n" + footer);
const shapes: Record<string, { content: string; state: string }> = {
  picker160: { content: must(native["picker160"]), state: "attention" },
  picker100: { content: must(native["picker100"]), state: "attention" },
  dismissed100: { content: must(native["dismissed100"]), state: "agent_idle" },
  picker12: { content: picker12, state: "attention" },
  picker13: { content: picker13, state: "attention" },
  history_idle: { content: picker13 + "\n" + framed("❯ "), state: "agent_idle" },
  // A later nonempty composer is a draft even when the earlier picker is history.
  history_draft: { content: picker13 + "\n" + framed("❯ unfinished message"), state: "attention" },
  historical_short_picker: { content: ["Which region?", "❯ 1. us-east", "  2. us-west", footer, framed("❯ ")].join("\n"), state: "agent_idle" },
  unvalidated_history_frame: { content: ["Which region?", "❯ 1. us-east", "  2. us-west", footer,
    framed("❯ ").replace("⏵⏵ accept edits on (shift+tab to cycle) · ← for agents", "Not an input mode bar")].join("\n"), state: "attention" },
  footer_only: { content: footer, state: "unknown" },
  later_output: { content: picker13 + "\nLater unrelated output", state: "unknown" },
  // Preserve the existing short-window behavior; this change does not broaden draft parsing.
  footer_in_multiline_draft: { content: framed("❯ draft containing old question\n  Which region?\n  ❯ 1. us-east\n  " + footer), state: "attention" },
};
const hooks = [
  { name: "absent", event: null, age: 0 },
  { name: "fresh_permission", event: "PermissionRequest", age: 1_000 },
  { name: "fresh_running", event: "UserPromptSubmit", age: 1_000 },
  { name: "fresh_idle", event: "Stop", age: 1_000 },
  { name: "fresh_unknown", event: "SessionStart", age: 1_000 },
  { name: "send_stale_permission", event: "PermissionRequest", age: 90_000 },
  { name: "send_stale_idle", event: "Stop", age: 90_000 },
  { name: "display_stale_permission", event: "PermissionRequest", age: 330_000 },
] as const;

describe("current Claude question picker", () => {
  it.each([
    ["reporter's real macOS capture", reporter.capturedExcerpt, 12],
    ["reporter's constructed wrapped-description variant", reporter.constructedWrappedDescriptionExcerpt, 13],
  ] as const)("recognizes %s at its original pane position", (_name, excerpt, distance) => {
    // Unprovided banner/history above line 17 is blank padding, not invented
    // capture text. The reporter says the rows below the excerpt were blank.
    const before = reporter.excerptStartLine - 1;
    const lines = excerpt.split("\n");
    const pane = [...Array<string>(before).fill(""), ...lines,
      ...Array<string>(reporter.rows - before - lines.length).fill("")].join("\n");
    const nonblank = lines.filter(line => line.trim());
    expect(nonblank.length - nonblank.findIndex(line => line.startsWith("❯ 1."))).toBe(distance);
    expect(classifyPaneActivity(pane)).toEqual({
      state: "attention", reason: "selection_prompt", evidence: "❯ 1. us-east",
    });
  });

  it.each(Object.entries(shapes))("classifies %s", (_name, { content, state }) => {
    expect(classifyPaneActivity(content).state).toBe(state);
  });

  it("classifies a new draft below a historical picker as draft, not as the old picker", () => {
    expect(classifyPaneActivity(must(shapes["history_draft"]).content)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("keeps the selector guard across the former twelve-line boundary", () => {
    for (const [content, distance] of [[picker12, 12], [picker13, 13]] as const) {
      const lines = content.split("\n").filter(line => line.trim());
      expect(lines.length - lines.findIndex(line => line.startsWith("❯ 1."))).toBe(distance);
      expect(classifyPaneActivity(content)).toMatchObject({ state: "attention", reason: "selection_prompt" });
    }
  });

  it.each([
    "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents",
    "⏵⏵ bypass permissions on (shift+tab to cycle)",
    "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
    "⏸ plan mode on (shift+tab to cycle)",
    "? for shortcuts",
  ])("allows the history exemption under the recognized Claude bar: %s", bar => {
    const content = must(shapes["unvalidated_history_frame"]).content.replace("Not an input mode bar", bar);
    expect(classifyPaneActivity(content).state).toBe("agent_idle");
  });

  it.each([100, 160])("handles selection changes and rejects quoted or interrupted blocks at %i columns", width => {
    const content = must(native[`picker${String(width)}`]);
    for (const option of [2, 5, 6]) {
      const selected = content.replace("❯ 1.", "  1.").replace(`  ${String(option)}.`, `❯ ${String(option)}.`);
      expect(classifyPaneActivity(selected).reason).toBe("selection_prompt");
    }
    expect(classifyPaneActivity(content + "\n\n").reason).toBe("selection_prompt");
    expect(classifyPaneActivity(content + "\n" + framed("❯ ")).state).toBe("agent_idle");
    expect(classifyPaneActivity("❯ draft\n" + content.split("\n").map(line => "  " + line).join("\n")).state).toBe("unknown");
  });

  it("does not join a footer to an unrelated distant selector", () => {
    expect(classifyPaneActivity(picker13.replace("     First region description", "unrelated output")).state).toBe("unknown");
    expect(classifyPaneActivity(picker13.replace("❯ 1.", "  1.")).state).toBe("unknown");
    expect(classifyPaneActivity("❯ 1. Yes\n  2. No\n" + framed("❯ ")).reason).toBe("selection_prompt");
  });

  it("shares native picker recognition with the structural consumer", async () => {
    const service = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(must(native["picker100"])) }, c1SystemClock);
    expect(await service.pollSeat(mintSessionName("seat@rig"))).toMatchObject({ state: "attention", reason: "selection_prompt" });
  });
});

describe("ordinary transport under current and historical questions", () => {
  for (const [shape, { content, state }] of Object.entries(shapes)) {
    for (const hook of hooks) it(`${shape} / ${hook.name}`, async () => {
      const db = createFullTestDb();
      try {
        const repo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db)), rig = repo.createRig("picker-test");
        const node = repo.addNode(rig.id, mintLogicalId("worker.a"), { runtime: "claude-code", role: "worker" });
        const name = "worker-a@picker-test";
        const session = registry.registerSession(node.id, mintSessionName(name));
        forceSessionStatus(registry, session.id, "running");
        seedSeatBinding(registry, node.id, { tmuxSession: name });
        const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
        const now = new Date("2026-10-04T22:40:00Z");
        const store = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => now),
          resolveOccupantGeneration: id => registry.currentOccupantTenure(id)?.generationUuid ?? null,
          isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare(
            "SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?"
          ).get(id, g)),
        });
        if (hook.event) expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name,
          hookEvent: hook.event, generation, occurredAt: new Date(now.getTime() - hook.age).toISOString(),
        }).ok).toBe(true);
        const paste = vi.fn(() => Promise.resolve({ ok: true as const })), enter = vi.fn(() => Promise.resolve({ ok: true as const }));
        const capture = vi.fn(() => Promise.resolve(content));
        const adapter = stubOf<TmuxAdapter>({ hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }),
          getPaneCommand: () => Promise.resolve("claude"), getPanePid: () => Promise.resolve(null), listPanes: () => Promise.resolve([]),
          hasSessionEnv: () => Promise.resolve(false), capturePaneContent: capture, get sendMessage() { return senderAlias(this, "sendText"); }, sendText: paste, get submitInput() { return submitAlias(this); }, sendKeys: enter,
        });
        const transport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: repo, sessionRecords: registry.sessionRecords, tmuxAdapter: adapter,
          agentActivityStore: store, clock: clockFromDate(() => now), sleep: () => Promise.resolve(undefined), activityEndpointFile: () => null });
        const result = await transport.send(name, "Ordinary synthetic peer message");

        // A latest person-waiting hook keeps an UNREADABLE pane held past the send window (a watchdog
        // wake answered an unrecognized question menu, 2026-10-08); recognized idle or work still sends.
        const staleWaiting = hook.name === "send_stale_permission" || hook.name === "display_stale_permission";
        const sent = hook.name === "fresh_permission" ? false
          : hook.name.startsWith("fresh_") ? true : state !== "attention" && !(staleWaiting && state === "unknown");
        expect(result.ok).toBe(sent);
        expect(paste).toHaveBeenCalledTimes(sent ? 1 : 0);
        expect(enter).toHaveBeenCalledTimes(sent ? 1 : 0);
        if (!sent) expect(result.reason).toBe("target_needs_input");
        expect(capture).toHaveBeenCalledTimes(hook.name.startsWith("fresh_") ? 0 : shape === "history_draft" ? 2 : 1);
      } finally { db.close(); }
    });
  }
});
