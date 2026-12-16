// workspaces-oi4t.21.4: the edges an instance has taken are consecutive steps of its trail, plus the hop into the current
// step. A mutation of this derivation left every earlier test green.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../src/hooks/useWorkflow.js", () => ({
  useWorkflowTrace: () => ({
    isLoading: false,
    error: null,
    data: {
      instance: { instanceId: "01W", workflowName: "w", workflowVersion: "1", status: "active", currentStepId: "ship", hopCount: 3,
        resumeCount: 0, createdBySession: "lead@rig", createdAt: "2026-12-01T10:00:00Z", completedAt: null, deadline: { state: "healthy" } },
      trail: [{ stepId: "plan" }, { stepId: "build" }, { stepId: "build" }, { stepId: "review" }],
    },
  }),
}));
vi.mock("../src/hooks/useSpecLibrary.js", () => ({ useLibraryReview: () => ({ data: { kind: "workflow", topology: {} } }) }));
vi.mock("../src/components/workflow/WorkflowTopologyGraph.js", () => ({
  WorkflowTopologyGraph: ({ takenEdgeKeys }: { takenEdgeKeys: string[] }) => <output data-testid="taken">{takenEdgeKeys.join(" ")}</output>,
}));
vi.mock("../src/components/workflow/InstanceTrailTimeline.js", () => ({ InstanceTrailTimeline: () => null }));

import { WorkflowInstancePage } from "../src/components/workflow/WorkflowInstancePage.js";

afterEach(() => { cleanup(); });

describe("workflow instance: taken edges", () => {
  it("joins each step to the next, skips a repeat, and ends on the current step", () => {
    render(<QueryClientProvider client={new QueryClient()}><WorkflowInstancePage instanceId="01W" /></QueryClientProvider>);
    expect(screen.getByTestId("taken").textContent).toBe("plan→build build→review review→ship");
  });
});
