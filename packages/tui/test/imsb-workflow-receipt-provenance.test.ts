// workspaces-imsb: TUI workflow detail (workflow-model.ts) marks relayed (relay:v1) actors as "(relayed, unverified)"
// and adds the provenance detail line using ztzw's shared helpers (words.ts), while leaving local actors unchanged.
import { describe, expect, it } from "vitest";
import { workflowDetail } from "../src/execution/workflow-model.js";
import type { ExecutionViewSnap } from "../src/execution/execution-model.js";
import { RELAYED_PROVENANCE_DETAIL } from "../src/words.js";

function makeExecution(opts: {
  receiptActor: string;
  receiptProvenance?: string | null;
  transitionActor?: string;
  transitionProvenance?: string | null;
}): ExecutionViewSnap {
  const receipt: Record<string, unknown> = {
    evidenceRef: "proof/release-boundary.md",
    actorSession: opts.receiptActor,
    closedAt: "2026-12-07T01:00:00.000Z",
    ...(opts.receiptProvenance !== undefined ? { identityProvenance: opts.receiptProvenance } : {}),
  };
  const latestTransition: Record<string, unknown> = {
    ts: "2026-12-07T01:05:00.000Z",
    state: "in-progress",
    transition_note: "step handoff",
    actor_session: opts.transitionActor ?? opts.receiptActor,
    ...(opts.transitionProvenance !== undefined ? { identity_provenance: opts.transitionProvenance } : {}),
  };
  return {
    mission: "harness-mission",
    derived_at: "2026-12-07T01:10:00.000Z",
    lifecycle_instances: [
      {
        instance_id: "wf-imsb-1",
        workflow_name: "project-release-profile",
        workflow_version: "1.0.0",
        description: "Release lifecycle",
        status: "active",
        operation_key: "op-imsb-1",
        compiled_input_digest: "digest-imsb-1",
        identity: { project: "harness-project", mission: "harness-mission" },
        graph_source: { mode: "project-profile", requiredSteps: ["release-boundary"] },
        steps: [{ id: "release-boundary", objective: "Close release boundary" }],
        boundary_obligations: [
          {
            stepId: "release-boundary",
            required: true,
            state: "closed",
            receiptState: "recorded",
            receipt,
          },
        ],
        frontier_packets: [
          {
            packet_id: "pkt-imsb-1",
            step_id: "release-boundary",
            owner: "orch@harness",
            queue_state: "in-progress",
            objective: "Close release boundary",
            summary: "Boundary receipt check",
            evidence_ref: "proof/release-boundary.md",
            latest_transition: latestTransition,
            targeted_action: "rig workflow project wf-imsb-1",
          },
        ],
        dependencies: [],
        sources: [],
        failure_occurrences: [],
        unknowns: [],
      },
    ],
  };
}

describe("workspaces-imsb: workflow-model renders relayed provenance via ztzw shared helper", () => {
  it("workflow receipt actor: marks relay:v1 as (relayed, unverified) and adds provenance line at both 80 and 120 cols", () => {
    const execution = makeExecution({
      receiptActor: "peer-op@peer-rig@sparky",
      receiptProvenance: "relay:v1",
    });
    for (const width of [80, 120]) {
      const rendered = workflowDetail(execution, "workflow:wf-imsb-1", width, "UTC")!
        .map((l) => l.text)
        .join("\n")
        .replace(/\s+/g, " ");
      expect(rendered, `width=${width}`).toContain("recorded by: peer-op@peer-rig@sparky (relayed, unverified)");
      expect(rendered, `width=${width}`).toContain(`provenance: ${RELAYED_PROVENANCE_DETAIL}`);
    }
  });

  it("workflow receipt actor: leaves transport:v1, seat-credential:v1, null, and absent provenance unchanged", () => {
    for (const provenance of ["transport:v1", "seat-credential:v1", null, undefined] as const) {
      const execution = makeExecution({
        receiptActor: "local-op@harness",
        receiptProvenance: provenance,
      });
      const rendered = workflowDetail(execution, "workflow:wf-imsb-1", 120, "UTC")!
        .map((l) => l.text)
        .join("\n")
        .replace(/\s+/g, " ");
      expect(rendered).toContain("recorded by: local-op@harness");
      expect(rendered).not.toContain("relayed");
      expect(rendered).not.toContain("unverified");
      expect(rendered).not.toContain("provenance:");
    }
  });

  it("packet latest_transition actor: marks relay:v1 as (relayed, unverified) and leaves local transitions unchanged", () => {
    const relayed = makeExecution({
      receiptActor: "local-op@harness",
      receiptProvenance: "transport:v1",
      transitionActor: "peer-op@peer-rig@sparky",
      transitionProvenance: "relay:v1",
    });
    const relayedText = workflowDetail(relayed, "packet:pkt-imsb-1", 120, "UTC")!
      .map((l) => l.text)
      .join("\n")
      .replace(/\s+/g, " ");
    expect(relayedText).toContain("recorded by: peer-op@peer-rig@sparky (relayed, unverified)");
    expect(relayedText).toContain(`provenance: ${RELAYED_PROVENANCE_DETAIL}`);

    const local = makeExecution({
      receiptActor: "local-op@harness",
      receiptProvenance: "transport:v1",
      transitionActor: "local-op@harness",
      transitionProvenance: "transport:v1",
    });
    const localText = workflowDetail(local, "packet:pkt-imsb-1", 120, "UTC")!
      .map((l) => l.text)
      .join("\n")
      .replace(/\s+/g, " ");
    expect(localText).toContain("recorded by: local-op@harness");
    expect(localText).not.toContain("relayed");
    expect(localText).not.toContain("unverified");
    expect(localText).not.toContain("provenance:");
  });
});
