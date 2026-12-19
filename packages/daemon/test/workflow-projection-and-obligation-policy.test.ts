// workspaces-43k2.81 (U5, F212 & F213): Pure-domain unit tests (zero SQLite) for
// workflow receipt provenance correlation & precedence (`domain/lifecycle-obligations.ts`)
// and workflow projection gate-park & failure-exception routing policy
// (`domain/workflow/workflow-projector.ts`), plus static adapter-purity guards on
// `adapters/sqlite-workflow-instances.ts` and `adapters/sqlite-workflow-composition.ts`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  matchesClosureQueueState,
  projectLifecycleObligations,
  resolveClosureIdentityProvenance,
} from "../src/domain/lifecycle-obligations.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import type {
  LifecycleObligationFacts,
  LifecycleQueueTransitionFact,
  LifecycleStepClosureFact,
} from "../src/domain/workflow/ports.js";
import { WORKFLOW_EXCEPTION_HUMAN_TIER } from "../src/domain/workflow/workflow-exception-router.js";
import {
  planFailureExceptionFallback,
  planGatePark,
  WORKFLOW_FAILURE_EXCEPTION_PRIORITY,
} from "../src/domain/workflow/workflow-projector.js";

const Q1 = qitemId("qitem-20261219-0001");
const Q2 = qitemId("qitem-20261219-0002");

function closureFact(over: Partial<LifecycleStepClosureFact> = {}): LifecycleStepClosureFact {
  return {
    stepId: "release-boundary",
    closureReason: "handoff",
    closureEvidenceJson: JSON.stringify({ evidence_ref: "proof/step.md" }),
    actorSession: "dev@rig",
    closedAt: storedTimeOf("2026-12-19T08:00:00.000Z"),
    priorQitemId: Q1,
    trailIdentityProvenance: { kind: "absent" },
    ...over,
  };
}

function transitionFact(over: Partial<LifecycleQueueTransitionFact> = {}): LifecycleQueueTransitionFact {
  return {
    transitionId: 10,
    qitemId: Q1,
    state: "handed-off",
    actorSession: "dev@rig",
    identityProvenance: "transport:v1",
    ...over,
  };
}

describe("F212: matchesClosureQueueState (pure domain)", () => {
  it("correlates every workflow closure reason to its exact queue-transition states", () => {
    expect(matchesClosureQueueState("handoff", "handed-off")).toBe(true);
    expect(matchesClosureQueueState("handoff", "done")).toBe(false);
    expect(matchesClosureQueueState("handoff", "blocked")).toBe(false);
    expect(matchesClosureQueueState("handoff", "canceled")).toBe(false);

    expect(matchesClosureQueueState("done", "done")).toBe(true);
    expect(matchesClosureQueueState("done", "handed-off")).toBe(false);
    expect(matchesClosureQueueState("done", "canceled")).toBe(false);

    expect(matchesClosureQueueState("waiting", "blocked")).toBe(true);
    expect(matchesClosureQueueState("waiting", "done")).toBe(false);
    expect(matchesClosureQueueState("waiting", "handed-off")).toBe(false);

    expect(matchesClosureQueueState("failed", "done")).toBe(true);
    expect(matchesClosureQueueState("failed", "canceled")).toBe(true);
    expect(matchesClosureQueueState("failed", "blocked")).toBe(false);
    expect(matchesClosureQueueState("failed", "handed-off")).toBe(false);

    expect(matchesClosureQueueState("unknown", "done")).toBe(false);
  });
});

describe("F212: resolveClosureIdentityProvenance & projectLifecycleObligations (pure domain)", () => {
  it("prefers direct valid trailIdentityProvenance over any queue transition fallback", () => {
    const closure = closureFact({ trailIdentityProvenance: { kind: "valid", value: "seat-credential:v1" } });
    const transitions = [transitionFact({ transitionId: 99, identityProvenance: "relay:v1" })];
    expect(resolveClosureIdentityProvenance(closure, transitions)).toBe("seat-credential:v1");
  });

  it("blocks queue transition fallback when trailIdentityProvenance is invalid (non-null damaged trail value)", () => {
    const closure = closureFact({ trailIdentityProvenance: { kind: "invalid" } });
    const transitions = [transitionFact({ transitionId: 99, identityProvenance: "transport:v1" })];
    expect(resolveClosureIdentityProvenance(closure, transitions)).toBeNull();
  });

  it("falls back to the highest-transitionId matching queue transition regardless of input order", () => {
    const closure = closureFact({ closureReason: "handoff", actorSession: "dev@rig", priorQitemId: Q1 });
    const transitions: LifecycleQueueTransitionFact[] = [
      // Wrong state (earlier waiting transition) even with higher id: ignored.
      transitionFact({ transitionId: 50, state: "blocked", identityProvenance: "seat-credential:v1" }),
      // Wrong actor with higher id: ignored.
      transitionFact({ transitionId: 40, actorSession: "other@rig", state: "handed-off", identityProvenance: "seat-credential:v1" }),
      // Wrong qitem with higher id: ignored.
      transitionFact({ transitionId: 35, qitemId: Q2, state: "handed-off", identityProvenance: "seat-credential:v1" }),
      // Matching older transition:
      transitionFact({ transitionId: 10, state: "handed-off", identityProvenance: "transport:v1" }),
      // Matching newer transition placed after older in input array: must win.
      transitionFact({ transitionId: 25, state: "handed-off", identityProvenance: "relay:v1" }),
    ];
    expect(resolveClosureIdentityProvenance(closure, transitions)).toBe("relay:v1");
  });

  it("returns null when the latest matching transition has null provenance (never inherits an older transition)", () => {
    const closure = closureFact({ closureReason: "handoff", actorSession: "dev@rig", priorQitemId: Q1 });
    const transitions: LifecycleQueueTransitionFact[] = [
      transitionFact({ transitionId: 10, state: "handed-off", identityProvenance: "relay:v1" }),
      transitionFact({ transitionId: 20, state: "handed-off", identityProvenance: null }),
    ];
    expect(resolveClosureIdentityProvenance(closure, transitions)).toBeNull();
  });

  it("returns null when trailIdentityProvenance is absent and priorQitemId is null", () => {
    const closure = closureFact({ priorQitemId: null, trailIdentityProvenance: { kind: "absent" } });
    expect(resolveClosureIdentityProvenance(closure, [transitionFact()])).toBeNull();
  });

  it("supports failed closure matching both done and canceled queue transitions", () => {
    const failed = closureFact({ closureReason: "failed" });
    expect(
      resolveClosureIdentityProvenance(failed, [
        transitionFact({ transitionId: 1, state: "canceled", identityProvenance: "transport:v1" }),
      ]),
    ).toBe("transport:v1");
    expect(
      resolveClosureIdentityProvenance(failed, [
        transitionFact({ transitionId: 1, state: "canceled", identityProvenance: "transport:v1" }),
        transitionFact({ transitionId: 2, state: "done", identityProvenance: "relay:v1" }),
      ]),
    ).toBe("relay:v1");
  });

  it("projectLifecycleObligations projects resolved provenance onto receipts and omits key when null", () => {
    const facts: LifecycleObligationFacts = {
      closures: [
        closureFact({ stepId: "step-a", closureReason: "handoff", priorQitemId: Q1, trailIdentityProvenance: { kind: "absent" } }),
        closureFact({ stepId: "step-b", closureReason: "done", priorQitemId: Q2, trailIdentityProvenance: { kind: "absent" } }),
      ],
      transitions: [
        transitionFact({ transitionId: 11, qitemId: Q1, state: "handed-off", actorSession: "dev@rig", identityProvenance: "relay:v1" }),
        transitionFact({ transitionId: 12, qitemId: Q2, state: "done", actorSession: "dev@rig", identityProvenance: null }),
      ],
      packets: [],
    };
    const out = projectLifecycleObligations(
      facts,
      { graphSource: { requiredSteps: ["step-a", "step-b", "step-missing"] } },
      [{ id: "step-a" }, { id: "step-b" }],
      [],
    );
    expect(out.find((o) => o.stepId === "step-a")?.receipt).toEqual({
      evidenceRef: "proof/step.md",
      actorSession: "dev@rig",
      closedAt: "2026-12-19T08:00:00.000Z",
      identityProvenance: "relay:v1",
    });
    const receiptB = out.find((o) => o.stepId === "step-b")?.receipt ?? null;
    expect(receiptB).toEqual({
      evidenceRef: "proof/step.md",
      actorSession: "dev@rig",
      closedAt: "2026-12-19T08:00:00.000Z",
    });
    expect(receiptB !== null && "identityProvenance" in receiptB).toBe(false);
    expect(out.find((o) => o.stepId === "step-missing")).toMatchObject({
      required: true,
      state: "missing-step",
      receiptState: "missing",
      receipt: null,
    });
  });
});

describe("F213: planGatePark & planFailureExceptionFallback (pure domain)", () => {
  it("planGatePark decides blocked state, blocked_on closure reason, target, and sign-off note", () => {
    expect(planGatePark("gate:release-signoff")).toEqual({
      packetState: "blocked",
      closureReason: "blocked_on",
      blockedOn: "gate:release-signoff",
      transitionNote: "workflow gate: parked on gate:release-signoff pending sign-off",
    });
  });

  it("WORKFLOW_FAILURE_EXCEPTION_PRIORITY is urgent", () => {
    expect(WORKFLOW_FAILURE_EXCEPTION_PRIORITY).toBe("urgent");
  });

  it("planFailureExceptionFallback returns null for human-routed exceptions and lazy human-gate fallback for orchestrator-routed exceptions", () => {
    // Human-routed: no fallback and never eagerly evaluates human destination.
    expect(planFailureExceptionFallback({ humanRouted: true }, undefined)).toBeNull();

    // Orchestrator-routed: returns lazy fallback carrying WORKFLOW_EXCEPTION_HUMAN_TIER ("human-gate").
    const fallback = planFailureExceptionFallback({ humanRouted: false }, "jim@human");
    expect(fallback).not.toBeNull();
    expect(fallback?.tier).toBe(WORKFLOW_EXCEPTION_HUMAN_TIER);
    expect(fallback?.tier).toBe("human-gate");
    expect(fallback?.resolveDestination()).toBe("jim@human");

    // Laziness: creating the fallback with no configured human seat does NOT throw until invoked.
    const unconfigured = planFailureExceptionFallback({ humanRouted: false }, undefined);
    expect(unconfigured?.tier).toBe("human-gate");
    expect(() => unconfigured?.resolveDestination()).toThrow();
  });
});

describe("F212 & F213 adapter purity: SQLite adapters carry zero moved workflow policy", () => {
  it("sqlite-workflow-instances.ts holds no closure-reason-to-queue-state SQL or COALESCE provenance fallback", () => {
    const adapterPath = resolve(import.meta.dirname, "../src/adapters/sqlite-workflow-instances.ts");
    const source = readFileSync(adapterPath, "utf8");
    expect(source).not.toContain("closure_reason = 'handoff'");
    expect(source).not.toContain("closure_reason = 'done'");
    expect(source).not.toContain("closure_reason = 'waiting'");
    expect(source).not.toContain("closure_reason = 'failed'");
    expect(source).not.toContain("COALESCE(t.identity_provenance");
  });

  it("sqlite-workflow-composition.ts hardcodes no gate-park states, exception priority, or human-gate fallback tier", () => {
    const adapterPath = resolve(import.meta.dirname, "../src/adapters/sqlite-workflow-composition.ts");
    const source = readFileSync(adapterPath, "utf8");
    expect(source).not.toMatch(/\bstate:\s*"blocked"/);
    expect(source).not.toMatch(/\bclosureReason:\s*"blocked_on"/);
    expect(source).not.toMatch(/\bpriority:\s*"urgent"/);
    expect(source).not.toContain('"human-gate"');
  });
});
