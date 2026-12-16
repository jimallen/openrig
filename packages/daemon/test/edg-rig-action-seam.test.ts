// workspaces-q0ygw.3.1 (EDG P3a): domain seam tests for rig_action, Phase 3 guards, $successor_of:<node_id>,
// validateContinuationGraph, validateGuardedExecGuard, widened BypassedBoundary, RigActionExecutor port,
// and Phase 1 wire/codec backwards compatibility.
import { describe, expect, it } from "vitest";
import {
  EdgRunner,
  SELF_STEP_ID,
  canonicalHash,
  certificateFor,
  decideNext,
  evaluateGuard,
  resolveQueueItemTarget,
  resolveRigAction,
  runFromDocument,
  runToDocument,
  validateContinuationGraph,
  validateGraph,
  validateGuardedExecGuard,
  type BypassedBoundary,
  type EdgGuard,
  type EdgRefusalCode,
  type GraphId,
  type GuardView,
  type QueueReceiptObservation,
  type ResolvedRigAction,
  type RigActionContext,
  type RigActionExecutor,
  type RigActionObservation,
  type RunnerResult,
  type StepId,
  type StepReceipt,
} from "../src/domain/edg/ports.js";
import { instantOf } from "../src/domain/time-values.js";
import { FakeExecutor, FakeSeatGuard, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock } from "./helpers/edg-fakes.js";
import { must } from "./helpers/must.js";

const id = (text: string): StepId => text as StepId;
const gid = (text: string): GraphId => text as GraphId;
const at = instantOf(new Date("2026-12-15T00:00:00.000Z"));

/** RFC 5.2 canonical continuation example. */
function rfcContinuationWire(): Record<string, unknown> {
  return {
    version: 1,
    label: "cos-auto-route-q42",
    nodes: [
      {
        id: "send_to_qa",
        kind: "rig_action",
        guard: { op: "queue_exit_eq", qitem_id: "qitem-42", state: "done" },
        action: {
          verb: "queue.handoff",
          qitem_id: "qitem-42",
          to: "verify-qa@jims-team",
          note: "Builder completed qitem-42; run verification checklist.",
        },
      },
      {
        id: "notify_cos_green",
        kind: "rig_action",
        depends_on: ["send_to_qa"],
        guard: {
          op: "acceptance_verdict_in",
          qitem_id: "$successor_of:send_to_qa",
          verdicts: ["PASS", "PASS-WITH-NITS"],
        },
        action: {
          verb: "seat.send",
          to: "cos@jims-team",
          message: "qitem-42 passed verify-qa; ready for merge decision.",
        },
      },
    ],
  };
}

function refusalCodes(result: { readonly ok: boolean; readonly refusals?: readonly { readonly code: EdgRefusalCode }[] }): EdgRefusalCode[] {
  return result.ok ? [] : (result.refusals ?? []).map((r) => r.code);
}

class FakeRigActionExecutor implements RigActionExecutor {
  readonly calls: { action: ResolvedRigAction; context: RigActionContext }[] = [];
  private readonly handler: (action: ResolvedRigAction, context: RigActionContext) => Omit<RigActionObservation, "startedAt" | "finishedAt">;
  private readonly clock: SteppingClock;

  constructor(
    clock: SteppingClock,
    handler: (action: ResolvedRigAction, context: RigActionContext) => Omit<RigActionObservation, "startedAt" | "finishedAt">,
  ) {
    this.clock = clock;
    this.handler = handler;
  }

  executeAction(action: ResolvedRigAction, context: RigActionContext): Promise<RigActionObservation> {
    this.calls.push({ action, context });
    const startedAt = this.clock.now();
    const res = this.handler(action, context);
    const finishedAt = this.clock.now();
    return Promise.resolve({ ...res, startedAt, finishedAt });
  }
}

function finished(result: RunnerResult): Extract<RunnerResult, { kind: "finished" }> {
  if (result.kind !== "finished") throw new Error(`expected finished run: ${JSON.stringify(result)}`);
  return result;
}

describe("EDG P3a — INV-SCHEMA & rig_action validation", () => {
  it("accepts all four rig_action verbs with closed field sets and $successor_of chaining", () => {
    const wire = {
      version: 1,
      label: "all-four-verbs",
      nodes: [
        {
          id: "handoff_step",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "qitem-root", state: "done" },
          action: {
            verb: "queue.handoff",
            qitem_id: "qitem-root",
            to: "verify-qa@openrig",
            note: "ready",
            priority: "high",
            tags: ["edg", "phase3"],
            host: "sparky",
            complete_source: true,
          },
        },
        {
          id: "project_step",
          kind: "rig_action",
          depends_on: ["handoff_step"],
          guard: { op: "acceptance_verdict_in", qitem_id: "$successor_of:handoff_step", verdicts: ["PASS"] },
          action: {
            verb: "workflow.project",
            workflow_instance_id: "wfi-1",
            qitem_id: "$successor_of:handoff_step",
            exit: "handoff",
            summary: "verified",
            evidence_ref: "logs/pass.txt",
          },
        },
        {
          id: "close_step",
          kind: "rig_action",
          depends_on: ["project_step"],
          guard: { op: "always" },
          action: {
            verb: "queue.close",
            qitem_id: "$successor_of:handoff_step",
            state: "done",
            closure_reason: "no-follow-on",
            note: "closed",
          },
        },
        {
          id: "notify_step",
          kind: "rig_action",
          depends_on: ["close_step"],
          guard: { op: "always" },
          action: {
            verb: "seat.send",
            to: "cos@openrig",
            message: "all done",
            urgency: "urgent",
          },
        },
      ],
    };
    const res = validateGraph(wire);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.spec.steps).toHaveLength(4);
    expect(res.spec.steps.every((s) => s.kind === "rig_action")).toBe(true);
    const project = res.spec.steps[1];
    expect(project?.kind).toBe("rig_action");
    if (project?.kind === "rig_action" && project.action.verb === "workflow.project") {
      expect(project.action.qitem).toEqual({ kind: "successor_of", step: id("handoff_step") });
    }
    const close = res.spec.steps[2];
    if (close?.kind === "rig_action" && close.action.verb === "queue.close") {
      expect(close.action.qitem).toEqual({ kind: "successor_of", step: id("handoff_step") });
    }
  });

  const invalidCases: readonly [string, unknown, EdgRefusalCode][] = [
    ["workflow_route stays deferred", { version: 1, nodes: [{ id: "w", kind: "workflow_route" }] }, "unsupported_kind"],
    [
      "rig_action forbids argv field",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", argv: ["echo"], action: { verb: "seat.send", to: "x", message: "hi" } }] },
      "unknown_field",
    ],
    [
      "rig_action forbids cwd field",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", cwd: "sub", action: { verb: "seat.send", to: "x", message: "hi" } }] },
      "unknown_field",
    ],
    [
      "rig_action forbids env_allowlist field",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", env_allowlist: ["PATH"], action: { verb: "seat.send", to: "x", message: "hi" } }] },
      "unknown_field",
    ],
    [
      "exec forbids action field",
      { version: 1, nodes: [{ id: "a", kind: "exec", argv: ["true"], action: { verb: "seat.send", to: "x", message: "hi" } }] },
      "unknown_field",
    ],
    [
      "rig_action missing action object",
      { version: 1, nodes: [{ id: "a", kind: "rig_action" }] },
      "action",
    ],
    [
      "rig_action unknown verb",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", action: { verb: "shell.exec" } }] },
      "action",
    ],
    [
      "queue.handoff unknown field",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", action: { verb: "queue.handoff", qitem_id: "q1", to: "s", extra: 1 } }] },
      "unknown_field",
    ],
    [
      "queue.handoff NUL byte in to",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", action: { verb: "queue.handoff", qitem_id: "q1", to: "s\0x" } }] },
      "action",
    ],
    [
      "queue.close invalid state",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", action: { verb: "queue.close", qitem_id: "q1", state: "pending" } }] },
      "action",
    ],
    [
      "workflow.project invalid exit",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", action: { verb: "workflow.project", workflow_instance_id: "w1", qitem_id: "q1", exit: "skipped" } }] },
      "action",
    ],
    [
      "seat.send invalid urgency",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", action: { verb: "seat.send", to: "cos", message: "hi", urgency: "critical" } }] },
      "action",
    ],
    [
      "queue_exit_eq unknown queue state",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "q1", state: "bogus" }, action: { verb: "seat.send", to: "cos", message: "hi" } }] },
      "guard_shape",
    ],
    [
      "acceptance_verdict_in empty verdicts",
      { version: 1, nodes: [{ id: "a", kind: "rig_action", guard: { op: "acceptance_verdict_in", qitem_id: "q1", verdicts: [] }, action: { verb: "seat.send", to: "cos", message: "hi" } }] },
      "guard_shape",
    ],
  ];

  for (const [label, wire, expectedCode] of invalidCases) {
    it(`refuses ${label} with "${expectedCode}"`, () => {
      expect(refusalCodes(validateGraph(wire))).toContain(expectedCode);
    });
  }
});

describe("EDG P3a — INV-LITERAL-CLOSURE ($successor_of)", () => {
  it("refuses $successor_of: anywhere in exec argv while preserving literal $HOME / ${X}", () => {
    const blocked = validateGraph({
      version: 1,
      nodes: [
        { id: "h", kind: "rig_action", action: { verb: "queue.handoff", qitem_id: "q1", to: "qa@r" } },
        { id: "bad", kind: "exec", depends_on: ["h"], argv: ["rig", "queue", "show", "$successor_of:h"] },
      ],
    });
    expect(refusalCodes(blocked)).toContain("argv");

    const embedded = validateGraph({
      version: 1,
      nodes: [
        { id: "bad", kind: "exec", argv: ["echo", "prefix-$successor_of:h-suffix"] },
      ],
    });
    expect(refusalCodes(embedded)).toContain("argv");

    const okLiteral = validateGraph({
      version: 1,
      nodes: [{ id: "ok", kind: "exec", argv: ["sh", "-c", "echo $HOME ${X}"] }],
    });
    expect(okLiteral.ok).toBe(true);
  });

  it("refuses $successor_of naming self, sibling, descendant, unknown step, exec ancestor, or non-handoff rig_action", () => {
    const cases: readonly [string, Record<string, unknown>][] = [
      [
        "self reference",
        {
          version: 1,
          nodes: [{ id: "a", kind: "rig_action", action: { verb: "queue.close", qitem_id: "$successor_of:a", state: "done" } }],
        },
      ],
      [
        "sibling (not in depends_on)",
        {
          version: 1,
          nodes: [
            { id: "h", kind: "rig_action", action: { verb: "queue.handoff", qitem_id: "q1", to: "qa@r" } },
            { id: "sib", kind: "rig_action", action: { verb: "queue.close", qitem_id: "$successor_of:h", state: "done" } },
          ],
        },
      ],
      [
        "descendant",
        {
          version: 1,
          nodes: [
            { id: "first", kind: "rig_action", action: { verb: "queue.close", qitem_id: "$successor_of:later", state: "done" } },
            { id: "later", kind: "rig_action", depends_on: ["first"], action: { verb: "queue.handoff", qitem_id: "q1", to: "qa@r" } },
          ],
        },
      ],
      [
        "unknown step",
        {
          version: 1,
          nodes: [{ id: "a", kind: "rig_action", action: { verb: "queue.close", qitem_id: "$successor_of:missing", state: "done" } }],
        },
      ],
      [
        "exec ancestor (not queue.handoff)",
        {
          version: 1,
          nodes: [
            { id: "run", kind: "exec", argv: ["true"] },
            { id: "close", kind: "rig_action", depends_on: ["run"], action: { verb: "queue.close", qitem_id: "$successor_of:run", state: "done" } },
          ],
        },
      ],
      [
        "seat.send ancestor (not queue.handoff)",
        {
          version: 1,
          nodes: [
            { id: "ping", kind: "rig_action", action: { verb: "seat.send", to: "qa@r", message: "hi" } },
            { id: "close", kind: "rig_action", depends_on: ["ping"], guard: { op: "queue_exit_eq", qitem_id: "$successor_of:ping", state: "done" }, action: { verb: "seat.send", to: "cos@r", message: "ok" } },
          ],
        },
      ],
      [
        "queue.close ancestor (not queue.handoff)",
        {
          version: 1,
          nodes: [
            { id: "c", kind: "rig_action", action: { verb: "queue.close", qitem_id: "q1", state: "done" } },
            { id: "next", kind: "rig_action", depends_on: ["c"], guard: { op: "acceptance_verdict_in", qitem_id: "$successor_of:c", verdicts: ["PASS"] }, action: { verb: "seat.send", to: "cos@r", message: "ok" } },
          ],
        },
      ],
      [
        "malformed $successor_of: with bad step id",
        {
          version: 1,
          nodes: [{ id: "a", kind: "rig_action", action: { verb: "queue.close", qitem_id: "$successor_of:BAD!", state: "done" } }],
        },
      ],
    ];
    for (const [label, wire] of cases) {
      expect(refusalCodes(validateGraph(wire)), label).toContain("successor_ref");
    }
  });
});

describe("EDG P3a — INV-CONTINUATION-PROFILE (validateContinuationGraph)", () => {
  it("accepts the RFC 5.2 continuation graph", () => {
    const res = validateContinuationGraph(rfcContinuationWire());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.spec.steps.map((s) => s.id)).toEqual(["send_to_qa", "notify_cos_green"]);
    expect(res.spec.steps.every((s) => s.kind === "rig_action")).toBe(true);
  });

  it("refuses any exec step and exec-only guards in continuation graphs", () => {
    const withExec = validateContinuationGraph({
      version: 1,
      nodes: [
        { id: "build", kind: "exec", argv: ["npm", "run", "build"] },
        { id: "notify", kind: "rig_action", depends_on: ["build"], guard: { op: "always" }, action: { verb: "seat.send", to: "cos@r", message: "ok" } },
      ],
    });
    expect(refusalCodes(withExec)).toContain("unsupported_kind");

    const withExecGuard = validateContinuationGraph({
      version: 1,
      nodes: [
        { id: "a", kind: "rig_action", guard: { op: "queue_exit_eq", qitem_id: "q1", state: "done" }, action: { verb: "queue.handoff", qitem_id: "q1", to: "qa@r" } },
        { id: "b", kind: "rig_action", depends_on: ["a"], guard: { op: "exit_code", node: "a", eq: 0 }, action: { verb: "seat.send", to: "cos@r", message: "ok" } },
      ],
    });
    expect(refusalCodes(withExecGuard)).toContain("guard_scope");

    const withImplicitAllDeps = validateContinuationGraph({
      version: 1,
      nodes: [
        { id: "a", kind: "rig_action", action: { verb: "queue.handoff", qitem_id: "q1", to: "qa@r" } },
        { id: "b", kind: "rig_action", depends_on: ["a"], action: { verb: "seat.send", to: "cos@r", message: "ok" } },
      ],
    });
    expect(refusalCodes(withImplicitAllDeps)).toContain("guard_scope");
  });
});

describe("EDG P3a — INV-SELF-GUARD-PROFILE (validateGuardedExecGuard)", () => {
  it("accepts self-scoped receipt guards and boolean compositions", () => {
    const valid: unknown[] = [
      { op: "always" },
      { op: "exit_code", node: "self", eq: 0 },
      { op: "exit_code_not", node: "self", neq: 0 },
      { op: "stdout_matches", node: "self", regex: "PASS", max_bytes: 1024 },
      { op: "stderr_matches", node: "self", regex: "ERR" },
      { op: "stdout_not_matches", node: "self", regex: "FAIL" },
      { op: "json_field_eq", node: "self", path: ["ok"], value: true },
      { op: "json_field_in", node: "self", path: ["verdict"], values: ["PASS", "WARN"] },
      {
        op: "and",
        guards: [
          { op: "exit_code", node: "self", eq: 0 },
          { op: "not", guard: { op: "stdout_matches", node: "self", regex: "FLAKY" } },
        ],
      },
    ];
    for (const raw of valid) {
      const res = validateGuardedExecGuard(raw);
      expect(res.ok, JSON.stringify(raw)).toBe(true);
    }
    const eqRes = validateGuardedExecGuard({ op: "exit_code", node: "self", eq: 0 });
    expect(eqRes.ok && eqRes.guard).toEqual({ op: "exit_code", step: SELF_STEP_ID, eq: 0 });
  });

  it("refuses non-self node refs, all_deps_exit_code, queue guards, and invalid regex/fields", () => {
    const cases: readonly [string, unknown, EdgRefusalCode][] = [
      ["other node", { op: "exit_code", node: "build", eq: 0 }, "guard_scope"],
      ["nested other node", { op: "or", guards: [{ op: "exit_code", node: "self", eq: 0 }, { op: "stdout_matches", node: "other", regex: "ok" }] }, "guard_scope"],
      ["all_deps_exit_code", { op: "all_deps_exit_code", eq: 0 }, "guard_scope"],
      ["queue_exit_eq", { op: "queue_exit_eq", qitem_id: "q1", state: "done" }, "guard_scope"],
      ["acceptance_verdict_in", { op: "acceptance_verdict_in", qitem_id: "q1", verdicts: ["PASS"] }, "guard_scope"],
      ["bad regex", { op: "stdout_matches", node: "self", regex: "(" }, "regex"],
      ["unknown field", { op: "exit_code", node: "self", eq: 0, extra: true }, "unknown_field"],
    ];
    for (const [label, raw, code] of cases) {
      expect(refusalCodes(validateGuardedExecGuard(raw)), label).toContain(code);
    }
  });
});

describe("EDG P3a — INV-GUARD-FAIL-CLOSED (queue_exit_eq & acceptance_verdict_in)", () => {
  const mkView = (
    receipts: readonly StepReceipt[],
    queueMap?: Record<string, QueueReceiptObservation>,
  ): GuardView => {
    const byStep = new Map(receipts.map((r) => [r.stepId, r]));
    return {
      receiptOf: (step) => byStep.get(step),
      dependencies: [],
      ...(queueMap ? { queueReceiptOf: (qitemId) => queueMap[qitemId] } : {}),
    };
  };

  it("queue_exit_eq matches observed state and fails closed when missing or unresolved", () => {
    const lit: EdgGuard = { op: "queue_exit_eq", qitem: { kind: "literal", qitemId: "q42" }, state: "done" };
    expect(evaluateGuard(lit, mkView([], { q42: { state: "done" } }))).toBe(true);
    expect(evaluateGuard(lit, mkView([], { q42: { state: "failed" } }))).toBe(false);
    expect(evaluateGuard(lit, mkView([], {}))).toBe(false);
    expect(evaluateGuard(lit, mkView([]))).toBe(false);

    const succ: EdgGuard = { op: "queue_exit_eq", qitem: { kind: "successor_of", step: id("h") }, state: "done" };
    const handoffOk: StepReceipt = {
      stepId: id("h"), attempt: 1, outcome: { kind: "action_completed", successorQitemId: "q99" },
      stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true,
    };
    const handoffMissingId: StepReceipt = {
      stepId: id("h"), attempt: 1, outcome: { kind: "action_completed" },
      stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true,
    };
    expect(evaluateGuard(succ, mkView([handoffOk], { q99: { state: "done" } }))).toBe(true);
    expect(evaluateGuard(succ, mkView([handoffOk], { q99: { state: "in-progress" } }))).toBe(false);
    expect(evaluateGuard(succ, mkView([handoffMissingId], { q99: { state: "done" } }))).toBe(false);
    expect(evaluateGuard(succ, mkView([], { q99: { state: "done" } }))).toBe(false);
  });

  it("acceptance_verdict_in evaluates only an observed verdict; missing or empty verdict is always false", () => {
    const g: EdgGuard = {
      op: "acceptance_verdict_in",
      qitem: { kind: "successor_of", step: id("send_to_qa") },
      verdicts: ["PASS", "PASS-WITH-NITS"],
    };
    const handoffOk: StepReceipt = {
      stepId: id("send_to_qa"), attempt: 1, outcome: { kind: "action_completed", successorQitemId: "q-qa" },
      stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true,
    };
    expect(evaluateGuard(g, mkView([handoffOk], { "q-qa": { state: "done", acceptanceVerdict: "PASS" } }))).toBe(true);
    expect(evaluateGuard(g, mkView([handoffOk], { "q-qa": { state: "done", acceptanceVerdict: "PASS-WITH-NITS" } }))).toBe(true);
    expect(evaluateGuard(g, mkView([handoffOk], { "q-qa": { state: "done", acceptanceVerdict: "FAIL" } }))).toBe(false);
    // Missing verdict on a done item MUST fail closed (closure != acceptance).
    expect(evaluateGuard(g, mkView([handoffOk], { "q-qa": { state: "done" } }))).toBe(false);
    expect(evaluateGuard(g, mkView([handoffOk], { "q-qa": { state: "done", acceptanceVerdict: "" } }))).toBe(false);
    expect(evaluateGuard(g, mkView([handoffOk], {}))).toBe(false);
    expect(evaluateGuard(g, mkView([handoffOk]))).toBe(false);
  });

  it("resolveQueueItemTarget and resolveRigAction fail closed when ancestor has no successorQitemId", () => {
    const res = validateContinuationGraph(rfcContinuationWire());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const step0 = must(res.spec.steps[0]);
    const resolved0 = resolveRigAction(step0.action, () => undefined);
    expect(resolved0).toEqual({
      ok: true,
      action: {
        verb: "queue.handoff",
        qitemId: "qitem-42",
        to: "verify-qa@jims-team",
        note: "Builder completed qitem-42; run verification checklist.",
      },
    });
    expect(resolveQueueItemTarget({ kind: "successor_of", step: id("send_to_qa") }, () => undefined)).toBeUndefined();
  });
});

describe("EDG P3a — INV-CCS-BOUNDARY, RigActionExecutor & EdgRunner", () => {
  it("runs RFC 5.2 continuation end-to-end on in-memory RigActionExecutor, resolves $successor_of, and writes seat_wakeup CCS", async () => {
    const clock = new SteppingClock();
    const queueReceipts: Record<string, QueueReceiptObservation> = {
      "qitem-42": { state: "done" },
    };
    const actionExecutor = new FakeRigActionExecutor(clock, (action) => {
      if (action.verb === "queue.handoff") {
        // Simulate QA finishing the newly minted successor with PASS verdict.
        queueReceipts["qitem-qa-77"] = { state: "done", acceptanceVerdict: "PASS" };
        return { outcome: { kind: "action_completed", successorQitemId: "qitem-qa-77" } };
      }
      return { outcome: { kind: "action_completed" } };
    });
    const store = new MemoryStore();
    const runner = new EdgRunner({
      executor: new FakeExecutor({}, clock),
      store,
      workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
      clock,
      ids: new SequenceIds(),
      actionExecutor,
      queueReceiptOf: (qitemId) => queueReceipts[qitemId],
      bypassedBoundary: "seat_wakeup",
    });

    const result = finished(await runner.run(rfcContinuationWire()));
    expect(result.run.status).toBe("complete");
    expect(actionExecutor.calls.map((c) => c.action)).toEqual([
      {
        verb: "queue.handoff",
        qitemId: "qitem-42",
        to: "verify-qa@jims-team",
        note: "Builder completed qitem-42; run verification checklist.",
      },
      {
        verb: "seat.send",
        to: "cos@jims-team",
        message: "qitem-42 passed verify-qa; ready for merge decision.",
      },
    ]);
    expect(result.run.certificates).toHaveLength(1);
    expect(result.run.certificates[0]).toMatchObject({
      stepId: "notify_cos_green",
      bypassedBoundary: "seat_wakeup",
      selectorKind: "deterministic",
      selectorTokens: 0,
      exactArgsHash: canonicalHash({
        kind: "rig_action",
        action: {
          verb: "seat.send",
          to: "cos@jims-team",
          message: "qitem-42 passed verify-qa; ready for merge decision.",
        },
      }),
    });

    // Stored run round-trips through runToDocument / runFromDocument and inspect().
    const roundTripped = runFromDocument(runToDocument(result.run));
    expect(roundTripped).toEqual(result.run);
    expect(finished(runner.inspect(result.graphId)).run).toEqual(result.run);
  });

  it("halts fail-closed when actionExecutor is absent, when action_failed occurs, or when successorQitemId is missing", async () => {
    const clock = new SteppingClock();
    const noPortRunner = new EdgRunner({
      executor: new FakeExecutor({}, clock),
      store: new MemoryStore(),
      workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
      clock,
      ids: new SequenceIds(),
      queueReceiptOf: () => ({ state: "done" }),
    });
    const noPort = finished(await noPortRunner.run(rfcContinuationWire()));
    expect(noPort.run.status).toBe("halted");
    expect(noPort.run.halt).toEqual({ kind: "action_executor_unavailable", step: "send_to_qa" });

    const failingAction = new FakeRigActionExecutor(clock, () => ({
      outcome: { kind: "action_failed", reason: "target seat offline" },
    }));
    const failRunner = new EdgRunner({
      executor: new FakeExecutor({}, clock),
      store: new MemoryStore(),
      workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
      clock,
      ids: new SequenceIds(),
      actionExecutor: failingAction,
      queueReceiptOf: () => ({ state: "done" }),
    });
    const failed = finished(await failRunner.run(rfcContinuationWire()));
    expect(failed.run.status).toBe("halted");
    expect(failed.run.halt).toEqual({ kind: "action_failed", step: "send_to_qa", detail: "target seat offline" });
    expect(failingAction.calls).toHaveLength(1);

    const noSuccessorId = new FakeRigActionExecutor(clock, () => ({
      outcome: { kind: "action_completed" },
    }));
    const missingSuccRunner = new EdgRunner({
      executor: new FakeExecutor({}, clock),
      store: new MemoryStore(),
      workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
      clock,
      ids: new SequenceIds(),
      actionExecutor: noSuccessorId,
      queueReceiptOf: (q) => (q === "qitem-42" ? { state: "done" } : { state: "done", acceptanceVerdict: "PASS" }),
    });
    const miss = finished(await missingSuccRunner.run(rfcContinuationWire()));
    expect(miss.run.status).toBe("halted");
    expect(miss.run.halt).toEqual({ kind: "guard_miss", step: "notify_cos_green" });
  });

  it("certificateFor supports all 3 BypassedBoundary values and refuses unresolved $successor_of rig_action", () => {
    const checked = validateContinuationGraph({
      version: 1,
      nodes: [
        { id: "h", kind: "rig_action", action: { verb: "queue.handoff", qitem_id: "q1", to: "qa@r" } },
        { id: "c", kind: "rig_action", depends_on: ["h"], guard: { op: "always" }, action: { verb: "queue.close", qitem_id: "$successor_of:h", state: "done" } },
      ],
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const closeStep = must(checked.spec.steps[1]);
    const receipt: StepReceipt = {
      stepId: closeStep.id, attempt: 1, outcome: { kind: "action_completed" },
      stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true,
    };
    // Unresolved $successor_of without resolvedAction MUST throw.
    expect(() =>
      certificateFor({
        graphId: gid("g1"),
        graphHash: checked.spec.graphHash,
        step: closeStep,
        attempt: 1,
        receipt,
        predecessorReceipts: [],
        selectorKind: "deterministic",
        createdAt: at,
      }),
    ).toThrow(/resolvedAction/);

    const boundaries: readonly BypassedBoundary[] = ["in_seat_turn", "daemon_workflow_step", "seat_wakeup"];
    for (const boundary of boundaries) {
      const cert = certificateFor({
        graphId: gid("g1"),
        graphHash: checked.spec.graphHash,
        step: closeStep,
        resolvedAction: { verb: "queue.close", qitemId: "q-resolved", state: "done" },
        attempt: 1,
        receipt,
        predecessorReceipts: [],
        bypassedBoundary: boundary,
        selectorKind: "deterministic",
        createdAt: at,
      });
      expect(cert.bypassedBoundary).toBe(boundary);
      expect(cert.exactArgsHash).toBe(
        canonicalHash({ kind: "rig_action", action: { verb: "queue.close", qitemId: "q-resolved", state: "done" } }),
      );
    }
  });

  it("decideNext forwards queueReceiptOf to Phase 3 guards", () => {
    const checked = validateContinuationGraph(rfcContinuationWire());
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const runDoc = runFromDocument(
      JSON.stringify({
        edgRun: 1,
        graphId: "g-cont",
        graphHash: checked.spec.graphHash,
        attempt: 1,
        status: "running",
        attemptStartedAt: "2026-12-15T00:00:00.000Z",
        steps: [
          { stepId: "send_to_qa", state: "pending" },
          { stepId: "notify_cos_green", state: "pending" },
        ],
        certificates: [],
      }),
    );
    expect(runDoc).not.toBeNull();
    if (!runDoc) return;
    expect(decideNext(checked.spec, runDoc)).toEqual({ kind: "halt", reason: { kind: "guard_miss", step: "send_to_qa" } });
    expect(decideNext(checked.spec, runDoc, (q) => (q === "qitem-42" ? { state: "done" } : undefined))).toEqual({
      kind: "dispatch",
      steps: ["send_to_qa"],
    });
  });

  it("preserves Phase 1 stored edgRun: 1 codec round-trip and refuses unknown bypassedBoundary", () => {
    const phase1Json = JSON.stringify({
      edgRun: 1,
      graphId: "g-phase1",
      graphHash: "a".repeat(64),
      attempt: 1,
      status: "complete",
      attemptStartedAt: "2026-12-14T12:00:00.000Z",
      steps: [
        {
          stepId: "build",
          state: "ran",
          receipt: {
            stepId: "build",
            attempt: 1,
            outcome: { kind: "exited", code: 0 },
            stdoutTail: "ok\n",
            stderrTail: "",
            stdoutComplete: true,
            stderrComplete: true,
          },
          startedAt: "2026-12-14T12:00:00.000Z",
          finishedAt: "2026-12-14T12:00:01.000Z",
          spill: { stdoutPath: "/s/build.out", stderrPath: "/s/build.err" },
          stdoutBytes: 3,
          stderrBytes: 0,
        },
        {
          stepId: "test",
          state: "ran",
          receipt: {
            stepId: "test",
            attempt: 1,
            outcome: { kind: "exited", code: 0 },
            stdoutTail: "pass\n",
            stderrTail: "",
            stdoutComplete: true,
            stderrComplete: true,
          },
          startedAt: "2026-12-14T12:00:01.000Z",
          finishedAt: "2026-12-14T12:00:02.000Z",
          spill: { stdoutPath: "/s/test.out", stderrPath: "/s/test.err" },
          stdoutBytes: 5,
          stderrBytes: 0,
        },
      ],
      certificates: [
        {
          certId: "b".repeat(64),
          graphId: "g-phase1",
          graphHash: "a".repeat(64),
          stepId: "test",
          attempt: 1,
          predReceiptHashes: ["c".repeat(64)],
          exactArgsHash: "d".repeat(64),
          receiptHash: "e".repeat(64),
          bypassedBoundary: "in_seat_turn",
          selectorKind: "deterministic",
          selectorTokens: 0,
          createdAt: "2026-12-14T12:00:02.000Z",
        },
      ],
    });
    const parsed = runFromDocument(phase1Json);
    expect(parsed).not.toBeNull();
    expect(JSON.parse(runToDocument(must(parsed)))).toEqual(JSON.parse(phase1Json));

    // Also accepts daemon_workflow_step and seat_wakeup, refuses unknown boundary.
    for (const boundary of ["daemon_workflow_step", "seat_wakeup"]) {
      const mod = phase1Json.replace('"in_seat_turn"', `"${boundary}"`);
      expect(runFromDocument(mod)?.certificates[0]?.bypassedBoundary).toBe(boundary);
    }
    expect(runFromDocument(phase1Json.replace('"in_seat_turn"', '"invented_boundary"'))).toBeNull();
  });

  it("pins byte-identical Phase 1 exec certificate exactArgsHash and certId computed at base 29f69b949", () => {
    // Golden hashes computed directly from base 29f69b94905b3c800f6251e111f3960f608bb69d
    // packages/daemon/src/domain/edg/edg-certificate.ts (kills M13: adding kind:"exec" to actionOf).
    const fullExecCert = certificateFor({
      graphId: gid("g-phase1-golden"),
      graphHash: "1".repeat(64),
      step: {
        id: id("test"),
        kind: "exec",
        argv: ["npm", "test", "--", "--run"],
        cwd: "packages/daemon",
        envAllowlist: ["NODE_ENV", "PATH"],
        dependsOn: [id("build")],
        guard: { op: "exit_code", step: id("build"), eq: 0 },
        parallelSafe: false,
        timeoutMs: 30_000,
      },
      attempt: 1,
      receipt: {
        stepId: id("test"),
        attempt: 1,
        outcome: { kind: "exited", code: 0 },
        stdoutTail: "pass\n",
        stderrTail: "",
        stdoutComplete: true,
        stderrComplete: true,
      },
      predecessorReceipts: [
        {
          stepId: id("build"),
          attempt: 1,
          outcome: { kind: "exited", code: 0 },
          stdoutTail: "ok\n",
          stderrTail: "",
          stdoutComplete: true,
          stderrComplete: true,
        },
      ],
      selectorKind: "deterministic",
      createdAt: instantOf(new Date("2026-12-14T12:00:00.000Z")),
    });
    expect(fullExecCert.exactArgsHash).toBe("7c0a9d4816ea05693c75575cfe5b72628795fc907c2d569aa713031bb6626159");
    expect(fullExecCert.certId).toBe("f8964eca436cc2d9aad13388b2c7ea03dfa0b15a6c0801ae66a0084ae5cc840f");
    expect(fullExecCert.bypassedBoundary).toBe("in_seat_turn");

    const minimalExecCert = certificateFor({
      graphId: gid("g-phase1-minimal"),
      graphHash: "2".repeat(64),
      step: {
        id: id("lint"),
        kind: "exec",
        argv: ["npm", "run", "lint"],
        dependsOn: [],
        guard: { op: "always" },
        parallelSafe: true,
        timeoutMs: 30_000,
      },
      attempt: 1,
      receipt: {
        stepId: id("lint"),
        attempt: 1,
        outcome: { kind: "exited", code: 0 },
        stdoutTail: "",
        stderrTail: "",
        stdoutComplete: true,
        stderrComplete: true,
      },
      predecessorReceipts: [],
      selectorKind: "jev",
      createdAt: instantOf(new Date("2026-12-14T12:05:00.000Z")),
    });
    expect(minimalExecCert.exactArgsHash).toBe("841898e644e47c2905b952eab51081e36c3583583c04e2916d66365b7aa844ac");
    expect(minimalExecCert.certId).toBe("8de3f9dbdcd9472383c83197cf2a7f0cf96d4dd0d8e39126eeb621cecfed6e9a");
    expect(minimalExecCert.selectorTokens).toBe("unmeasured");
  });
});
