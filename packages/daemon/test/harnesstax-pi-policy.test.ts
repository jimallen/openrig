import { describe, expect, it } from "vitest";
import { classifyPiAssistantMessage, isProviderPolicyRefusal } from "../src/domain/model-error-loop-rule.js";
import { PI_HARNESS_GUARD_POLICY_FILENAME, piHarnessGuardPolicyPath, resolvePiExtensions } from "../src/domain/provider/pi/pi-extension-policy.js";
import { ModelErrorLoopTracker } from "../src/adapters/pi-model-error-loop.js";
import { instantOf } from "../src/domain/time-values.js";
import { RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";
import type { PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { PI_INCOMPLETE_CONTINUE_PROMPT, PI_TRANSPORT_CONTINUE_PROMPT, transportRecoveryFor } from "../src/adapters/pi-transport-recovery.js";

describe("HarnessTax 2A — independent Pi extension resolution (domain/provider/pi/pi-extension-policy)", () => {
  const specs = [
    { id: "rig-body-guard", path: "/ext/rig-body-guard.cjs", required: true, missingReason: "security guard missing" },
    { id: "killed-command-note", path: "/ext/killed-command-note.cjs", required: true, missingReason: "killed note missing" },
    { id: "harness-guard", path: "/ext/harness-guard.cjs", required: false, missingReason: "optional harness guard missing" },
  ] as const;

  it("loads all present extensions in order with no warnings", () => {
    const res = resolvePiExtensions(specs, () => true);
    expect(res).toEqual({
      ok: true,
      paths: ["/ext/rig-body-guard.cjs", "/ext/killed-command-note.cjs", "/ext/harness-guard.cjs"],
      warnings: [],
    });
  });

  it("never drops required security guards when an optional extension is missing", () => {
    const res = resolvePiExtensions(specs, (f) => f !== "/ext/harness-guard.cjs");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.paths).toEqual(["/ext/rig-body-guard.cjs", "/ext/killed-command-note.cjs"]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("harness-guard");
  });

  it("fails closed when any required extension is missing, even if optional ones exist", () => {
    const res = resolvePiExtensions(specs, (f) => f !== "/ext/rig-body-guard.cjs");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.missingId).toBe("rig-body-guard");
    expect(res.error).toContain("not starting Pi without it");
  });

  it("computes seat-scoped policy path inside agentDir", () => {
    expect(piHarnessGuardPolicyPath("/state/seat/agent")).toBe(`/state/seat/agent/${PI_HARNESS_GUARD_POLICY_FILENAME}`);
  });
});

describe("HarnessTax 2D — domain StopReason classifier (domain/model-error-loop-rule)", () => {
  it("classifies every normalized Pi-ai 1.4/1.5 stopReason honestly", () => {
    expect(classifyPiAssistantMessage({ stopReason: "stop", content: [{ type: "text", text: "done" }] })).toBe("answer");
    expect(classifyPiAssistantMessage({ stopReason: "toolUse", content: [] })).toBe("answer");
    expect(classifyPiAssistantMessage({ stopReason: "length", content: [{ type: "text", text: "partial" }] })).toBe("incomplete");
    expect(classifyPiAssistantMessage({ stopReason: "stop", content: [] })).toBe("incomplete");
    expect(classifyPiAssistantMessage({ stopReason: "stop", content: [{ type: "text", text: "   " }] })).toBe("incomplete");
    expect(classifyPiAssistantMessage({ stopReason: "pending" })).toBe("non_terminal");
    expect(classifyPiAssistantMessage({ stopReason: "deferred" })).toBe("non_terminal");
    expect(classifyPiAssistantMessage({ stopReason: "aborted" })).toBe("aborted");
    expect(classifyPiAssistantMessage({ stopReason: "error", errorText: "terminated" })).toBe("error");
    expect(classifyPiAssistantMessage({ stopReason: "error", errorText: "Anthropic refusal: sensitive content" })).toBe("refusal");
    expect(classifyPiAssistantMessage({ stopReason: "error", errorText: "OpenAI content_filter triggered" })).toBe("refusal");
    expect(classifyPiAssistantMessage({ stopReason: "unknown_future_reason" })).toBe("non_terminal");
  });

  it("does not accept raw provider stopReason 'max_tokens' as normalized 'incomplete' (workspaces-39r49 L291)", () => {
    expect(classifyPiAssistantMessage({ stopReason: "max_tokens", content: [{ type: "text", text: "partial" }] })).toBe("non_terminal");
  });

  it("never triggers transport recovery for provider policy refusals", () => {
    expect(isProviderPolicyRefusal("content_filter")).toBe(true);
    expect(transportRecoveryFor("content_filter: 400 Bad Request", true)).toBeNull();
  });
});

describe("HarnessTax 2D — ModelErrorLoopTracker & RunnerCore single-arm recovery", () => {
  const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);

  function makeRunner() {
    const rpc: Record<string, unknown>[] = [];
    const activity: Record<string, unknown>[] = [];
    const sidecars: PiRunnerState[] = [];
    const lines: string[] = [];
    let clock = T0;
    const io: RunnerIo = {
      sendRpc: (msg) => { rpc.push(msg); },
      mirrorLine: (line) => { lines.push(line); },
      mirrorAppend: () => undefined,
      postActivity: (p) => { activity.push(p); },
      writeSidecar: (s) => { sidecars.push(s); },
      sessionFileExists: () => true,
      clock: { now: () => instantOf(new Date(clock)) },
    };
    const core = new RunnerCore(io, { sessionName: "dev@rig", nodeId: "n1", generation: "g1", launchId: "l1" }, { runtime: "pi" });
    core.start();
    core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", data: { sessionFile: "/state/s.jsonl", sessionId: "s1" } }));
    rpc.length = 0;
    activity.length = 0;
    sidecars.length = 0;
    lines.length = 0;
    const feed = (...events: Record<string, unknown>[]) => {
      clock += 1000;
      for (const e of events) core.handlePiLine(JSON.stringify(e));
    };
    return { core, rpc, activity, sidecars, lines, feed };
  }

  it("length, empty stop, pending, and deferred never clear an active modelErrorLoop", () => {
    let t = T0;
    const tracker = new ModelErrorLoopTracker("pi", { now: () => { t += 1000; return instantOf(new Date(t)); } });
    const failEvent = { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "terminated", content: [] } };
    for (let i = 0; i < 3; i++) {
      tracker.observe({ type: "agent_start" });
      tracker.observe(failEvent);
      tracker.observe({ type: "agent_end", messages: [] });
    }
    expect(tracker.current).not.toBeNull();

    for (const nonAnswer of [
      { role: "assistant", stopReason: "length", content: [{ type: "text", text: "half" }] },
      { role: "assistant", stopReason: "stop", content: [] },
      { role: "assistant", stopReason: "pending", content: [] },
      { role: "assistant", stopReason: "deferred", content: [] },
    ]) {
      tracker.observe({ type: "agent_start" });
      tracker.observe({ type: "message_end", message: nonAnswer });
      tracker.observe({ type: "agent_end", messages: [] });
      expect(tracker.current, `stopReason=${nonAnswer.stopReason} must not clear loop`).not.toBeNull();
    }

    tracker.observe({ type: "agent_start" });
    tracker.observe({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "real answer" }] } });
    tracker.observe({ type: "agent_end", messages: [] });
    expect(tracker.current).toBeNull();
  });

  it("shares the single recoveryArmed arm between incomplete_continue and connection_cap_continue (Jim 2026-11-16 rule)", () => {
    const { rpc, activity, sidecars, feed } = makeRunner();
    // First truncated turn: armed -> sends one incomplete_continue prompt.
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "cut off" }] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    const prompts1 = rpc.filter((r) => r["type"] === "prompt");
    expect(prompts1).toHaveLength(1);
    expect(prompts1[0]?.["message"]).toBe(PI_INCOMPLETE_CONTINUE_PROMPT);
    expect(sidecars.at(-1)?.transportRecovery?.kind).toBe("incomplete_continue");

    // Second turn hits 60-minute cap BEFORE any clean answer: single arm is spent -> NO second auto-continue!
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Responses websocket connection limit reached (60 minutes)", content: [] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    expect(rpc.filter((r) => r["type"] === "prompt")).toHaveLength(1);
    expect(activity.at(-1)).toMatchObject({ hookEvent: "Notification", subtype: "runtime_error" });

    // A clean answer re-arms the single arm; a later connection cap can recover once.
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "back on track" }] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Responses websocket connection limit reached (60 minutes)", content: [] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    const prompts2 = rpc.filter((r) => r["type"] === "prompt");
    expect(prompts2).toHaveLength(2);
    expect(prompts2[1]?.["message"]).toBe(PI_TRANSPORT_CONTINUE_PROMPT);
  });

  it("raises runtime_error attention on a second consecutive incomplete turn (arm spent) and never retries policy refusals", () => {
    const { rpc, activity, feed } = makeRunner();
    // Spend arm on first empty stop.
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    expect(rpc.filter((r) => r["type"] === "prompt")).toHaveLength(1);

    // Second empty stop: arm spent -> raises Notification/runtime_error instead of silent Stop.
    activity.length = 0;
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    expect(rpc.filter((r) => r["type"] === "prompt")).toHaveLength(1);
    expect(activity.at(-1)).toMatchObject({ hookEvent: "Notification", subtype: "runtime_error" });
    expect(activity.some((a) => a["hookEvent"] === "Stop")).toBe(false);

    // Policy refusal after a clean answer: NEVER auto-retried, raises runtime_error.
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    activity.length = 0;
    feed(
      { type: "agent_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Anthropic refusal: sensitive content", content: [] } },
      { type: "agent_end", messages: [] },
      { type: "agent_settled" },
    );
    expect(rpc.filter((r) => r["type"] === "prompt")).toHaveLength(1);
    expect(activity.at(-1)).toMatchObject({ hookEvent: "Notification", subtype: "runtime_error" });
  });
});
