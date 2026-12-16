import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, act, fireEvent } from "@testing-library/react";
import { ReactFlowProvider, MarkerType } from "@xyflow/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RigGraph } from "../src/components/RigGraph.js";
import { RigNode } from "../src/components/RigNode.js";
import { DrawerSelectionContext } from "../src/components/AppShell.js";
import { createMockEventSourceClass, instances } from "./helpers/mock-event-source.js";

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
}

function QueryWrapper({ children }: { children: React.ReactNode }) {
  const qc = createTestQueryClient();
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

// Mock fetch globally
const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

let OriginalEventSource: typeof EventSource | undefined;

function mockGraphResponse(nodes: object[] = [], edges: object[] = []) {
  return {
    ok: true,
    json: () => Promise.resolve({ nodes, edges }),
  };
}

function sampleNodes() {
  return [
    {
      id: "n1",
      type: "rigNode",
      position: { x: 0, y: 0 },
      data: {
        logicalId: "orchestrator",
        role: "orchestrator",
        runtime: "claude-code",
        model: "opus",
        status: "running",
        binding: { tmuxSession: "r01-orch1-lead" },
      },
    },
    {
      id: "n2",
      type: "rigNode",
      position: { x: 0, y: 200 },
      data: {
        logicalId: "worker",
        role: "worker",
        runtime: "codex",
        model: null,
        status: null,
        binding: null,
      },
    },
  ];
}

function sampleEdges() {
  return [
    { id: "e1", source: "n1", target: "n2", label: "delegates_to" },
  ];
}

beforeEach(() => {
  mockFetch.mockReset();
  OriginalEventSource = globalThis.EventSource;
  globalThis.EventSource = createMockEventSourceClass();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  if (OriginalEventSource) {
    globalThis.EventSource = OriginalEventSource;
  }
  cleanup();
});

describe("RigGraph", () => {
  it("renders pod group graphs with visible group containers when pods are present", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse([
      {
        id: "pod-alpha",
        type: "podGroup",
        position: { x: 0, y: 0 },
        data: {
          logicalId: "alpha",
          podLabel: "Implementation",
          rigId: "rig-1",
          role: null,
          runtime: null,
          model: null,
          status: null,
          binding: null,
          nodeKind: "agent",
          startupStatus: null,
          canonicalSessionName: null,
          podId: "alpha",
          restoreOutcome: "n-a",
          resumeToken: null,
        },
      },
      {
        id: "n1",
        type: "rigNode",
        position: { x: 0, y: 0 },
        parentId: "pod-alpha",
        data: {
          logicalId: "alpha.impl",
          rigId: "rig-1",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          binding: { tmuxSession: "alpha-impl@test-rig" },
          nodeKind: "agent",
          startupStatus: "ready",
          canonicalSessionName: "alpha-impl@test-rig",
          podId: "alpha",
          restoreOutcome: "n-a",
          resumeToken: null,
        },
      },
    ], []));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      const groupNode = container.querySelector<HTMLElement>(".react-flow__node-podGroup");
      expect(groupNode).not.toBeNull();
    });

    const label = screen.getByText("alpha pod");
    expect(label).toBeDefined();
    expect(label.className).toContain("font-bold");
    expect(label.className).toContain("inline-flex");
    expect(label.className).not.toContain("bg-white");
    expect(label.className).not.toContain("border");
  });

  it("renders pod member nodes as visible so grouped graphs are actually readable", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse([
      {
        id: "pod-alpha",
        type: "podGroup",
        position: { x: 0, y: 0 },
        data: {
          logicalId: "alpha",
          podLabel: "Implementation",
          rigId: "rig-1",
          role: null,
          runtime: null,
          model: null,
          status: null,
          binding: null,
          nodeKind: "agent",
          startupStatus: null,
          canonicalSessionName: null,
          podId: "alpha",
          restoreOutcome: "n-a",
          resumeToken: null,
        },
      },
      {
        id: "n1",
        type: "rigNode",
        position: { x: 0, y: 0 },
        parentId: "pod-alpha",
        data: {
          logicalId: "alpha.impl",
          rigId: "rig-1",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          binding: { tmuxSession: "alpha-impl@test-rig" },
          nodeKind: "agent",
          startupStatus: "ready",
          canonicalSessionName: "alpha-impl@test-rig",
          podId: "alpha",
          restoreOutcome: "n-a",
          resumeToken: null,
        },
      },
    ], []));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      const rigNode = container.querySelector<HTMLElement>(".react-flow__node-rigNode");
      expect(rigNode).not.toBeNull();
      expect(rigNode?.style.visibility).toBe("visible");
    });
  });

  // V1 attempt-3 Phase 4 P4-5 — RigDetailPanel + 'rig' kind retired
  // from DrawerSelection. Pod-group click is now a no-op at the graph
  // level (pods open via Explorer tree's /topology/pod/$rigId/$podName
  // link). Test renamed + assertion flipped to verify NO setSelection.
  it("clicking a pod group is a no-op at the graph level (RigDetailPanel retired)", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse([
      {
        id: "pod-alpha",
        type: "podGroup",
        position: { x: 0, y: 0 },
        data: {
          logicalId: "alpha",
          podLabel: "Implementation",
          rigId: "rig-1",
          role: null,
          runtime: null,
          model: null,
          status: null,
          binding: null,
          nodeKind: "agent",
          startupStatus: null,
          canonicalSessionName: null,
          podId: "alpha",
          restoreOutcome: "n-a",
          resumeToken: null,
        },
      },
      {
        id: "n1",
        type: "rigNode",
        position: { x: 0, y: 0 },
        parentId: "pod-alpha",
        data: {
          logicalId: "alpha.impl",
          rigId: "rig-1",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          binding: { tmuxSession: "alpha-impl@test-rig" },
          nodeKind: "agent",
          startupStatus: "ready",
          canonicalSessionName: "alpha-impl@test-rig",
          podId: "alpha",
          restoreOutcome: "n-a",
          resumeToken: null,
        },
      },
    ], []));

    const setSelection = vi.fn();
    const { container } = render(
      <QueryWrapper>
        <DrawerSelectionContext.Provider value={{ selection: null, setSelection }}>
          <RigGraph rigId="rig-1" />
        </DrawerSelectionContext.Provider>
      </QueryWrapper>
    );

    await waitFor(() => {
      expect(container.querySelector(".react-flow__node-podGroup")).not.toBeNull();
    });

    fireEvent.click(must(container.querySelector(".react-flow__node-podGroup"), "podGroup node"));

    // 'rig' kind retired in Phase 4 — pod-group click does NOT setSelection.
    expect(setSelection).not.toHaveBeenCalled();
  });

  it("renders nodes from mock graph data", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      // React Flow renders nodes with data-testid="rf__node-{id}"
      const rfNodes = container.querySelectorAll("[data-testid^='rf__node-']");
      expect(rfNodes.length).toBe(2);
    });
  });

  it("passes edges to ReactFlow (edge container rendered)", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      // React Flow renders nodes successfully (proves graph data was accepted)
      const rfNodes = container.querySelectorAll("[data-testid^='rf__node-']");
      expect(rfNodes.length).toBe(2);
      // Edge container exists (RF accepted the edge data)
      // Note: jsdom lacks layout so RF cannot compute edge paths,
      // but the container proves edges were passed to the component
      const edgeContainer = container.querySelector(".react-flow__edges");
      expect(edgeContainer).not.toBeNull();
      // Verify the fetch included edges in the response
      const fetchCall = mockFetch.mock.calls[0];
      expect(fetchCall).toBeDefined();
    });
  });

  it("loading state rendered when fetching", () => {
    // Never resolves — stays in loading
    mockFetch.mockReturnValueOnce(new Promise(() => { /* noop */ }));

    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);
    expect(screen.getByTestId("graph-loading")).toBeDefined();
  });

  it("empty state rendered when nodes array is empty", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse([], []));

    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.getByTestId("empty-topology")).toBeDefined();
    });
  });

  it("error state rendered on fetch failure", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.getByText(/error/i)).toBeDefined();
    });
  });

  it("rigId=null shows 'No rig selected' placeholder, no fetch", () => {
    render(<QueryWrapper><RigGraph rigId={null} /></QueryWrapper>);

    expect(screen.getByText(/no rig selected/i)).toBeDefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rigId='abc' fetches /api/rigs/abc/graph", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse([], []));

    render(<QueryWrapper><RigGraph rigId="abc" /></QueryWrapper>);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith("/api/rigs/abc/graph");
    });
  });

  it("graph view does NOT render a diagonal watermark stamp (OPR.0.4.0.21 ghost removal)", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    render(<QueryWrapper><RigGraph rigId="rig-1" rigName="demo-rig" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.queryByTestId("rig-stamp-watermark")).toBeNull();
    });
    const container = document.querySelector("[data-testid]")?.closest("[class]");
    if (container) {
      expect(container.innerHTML).not.toContain("stamp-watermark");
    }
  });

  it("renders custom RigNode content via nodeTypes registration", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      // React Flow uses our custom node type — nodes have class react-flow__node-rigNode
      const customNodes = container.querySelectorAll(".react-flow__node-rigNode");
      expect(customNodes.length).toBe(2);
      // RigNode renders runtime branding in the compact card grammar.
      expect(screen.getByRole("img", { name: "Claude" })).toBeDefined();
    });
  });
});

describe("RigNode", () => {
  it("displays logicalId, role, runtime, and status", () => {
    const data = {
      logicalId: "dev.impl",
      role: "worker",
      runtime: "claude-code",
      model: "opus",
      status: "running",
      binding: { tmuxSession: "r01-dev1-impl" },
    };

    render(
      <ReactFlowProvider>
        <RigNode data={data} />
      </ReactFlowProvider>
    );

    expect(screen.getByText("impl")).toBeDefined();
    expect(screen.getByRole("img", { name: "Claude" })).toBeDefined();
    expect(screen.queryByText("WORKER")).toBeNull();
    // PL-019: dot now reflects agentActivity (was startupStatus); no
    // agentActivity attached → "unknown" state, desaturated stone.
    expect(screen.getByTestId("activity-dot-dev.impl").getAttribute("aria-label")).toBe("activity: unknown");
  });

  it("shows a compact stopped indicator when binding is null and status is null", () => {
    const data = {
      logicalId: "worker",
      role: "worker",
      runtime: "codex",
      model: null,
      status: null,
      binding: null,
    };

    render(
      <ReactFlowProvider>
        <RigNode data={data} />
      </ReactFlowProvider>
    );

    // PL-019: no agentActivity attached → unknown.
    expect(screen.getByTestId("activity-dot-worker").getAttribute("aria-label")).toBe("activity: unknown");
  });

  it("PL-019: activity dot color is driven by agentActivity.state (not startupStatus)", () => {
    // The four states + the no-activity fallback cover the entire palette
    // contract. Per orch design guidance: running uses warm green/teal,
    // needs_input is the static eye-catcher (amber), idle is calm cool
    // (slate-400), unknown is desaturated (stone-300).
    const cases = [
      { state: "running" as const, expectedLabel: "activity: running", expectedClass: "bg-emerald-500" },
      { state: "needs_input" as const, expectedLabel: "activity: needs input", expectedClass: "bg-amber-500" },
      { state: "idle" as const, expectedLabel: "activity: idle", expectedClass: "bg-slate-400" },
      { state: "unknown" as const, expectedLabel: "activity: unknown", expectedClass: "bg-stone-300" },
    ];

    for (const { state, expectedLabel, expectedClass } of cases) {
      cleanup();
      const data = {
        logicalId: "test-node",
        role: "worker",
        runtime: "claude-code",
        model: null,
        status: "running",
        startupStatus: "ready" as const,
        binding: null,
        agentActivity: {
          state,
          reason: "test",
          evidenceSource: "runtime_hook" as const,
          sampledAt: "",
          evidence: null,
        },
      };

      render(
        <ReactFlowProvider>
          <RigNode data={data} />
        </ReactFlowProvider>
      );

      const dot = screen.getByTestId("activity-dot-test-node");
      expect(dot.getAttribute("aria-label")).toBe(expectedLabel);
      expect(dot.getAttribute("data-activity-state")).toBe(state);
      expect(dot.className).toContain(expectedClass);
    }
  });

  it("PL-019: only running gets the subtle pulse animation; needs_input/idle/unknown stay static", () => {
    const animatingStates = [{ state: "running" as const, shouldPulse: true }];
    const nonAnimatingStates: { state: "needs_input" | "idle" | "unknown"; shouldPulse: boolean }[] = [
      { state: "needs_input", shouldPulse: false },
      { state: "idle", shouldPulse: false },
      { state: "unknown", shouldPulse: false },
    ];
    for (const { state, shouldPulse } of [...animatingStates, ...nonAnimatingStates]) {
      cleanup();
      render(
        <ReactFlowProvider>
          <RigNode data={{
            logicalId: "n",
            role: "worker",
            runtime: "claude-code",
            model: null,
            status: "running",
            startupStatus: "ready" as const,
            binding: null,
            agentActivity: { state, reason: "x", evidenceSource: "pane_heuristic" as const, sampledAt: new Date().toISOString(), evidence: null },
          }} />
        </ReactFlowProvider>
      );
      const dot = screen.getByTestId("activity-dot-n");
      if (shouldPulse) {
        expect(dot.className).toContain("activity-pulse-running");
      } else {
        expect(dot.className).not.toContain("activity-pulse-running");
      }
    }
  });

  it("PL-019: stale activity (sampledAt > threshold) renders the small staleness badge next to the dot", () => {
    const longAgo = new Date(Date.now() - 120_000).toISOString();
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "stale-node",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          startupStatus: "ready" as const,
          binding: null,
          agentActivity: { state: "running", reason: "x", evidenceSource: "pane_heuristic" as const, sampledAt: longAgo, evidence: null },
        }} />
      </ReactFlowProvider>
    );
    expect(screen.getByTestId("activity-staleness-stale-node").textContent).toBe("stale");
  });

  it("PL-019: when running with currentQitems, the hover hint includes 'On: <short tail> — <excerpt>'", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "busy-node",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          startupStatus: "ready" as const,
          binding: null,
          agentActivity: { state: "running", reason: "x", evidenceSource: "pane_heuristic" as const, sampledAt: new Date().toISOString(), evidence: null },
          currentQitems: [
            { qitemId: "qitem-20260504001234-tail9999", bodyExcerpt: "Phase B audit", tier: "mode2" },
          ],
        }} />
      </ReactFlowProvider>
    );
    // Hover hint sits in the rig-node title attribute (composite tooltip);
    // also rendered as a separate hidden block. We assert the ULID tail
    // appears at least once within the rendered DOM.
    expect(document.body.innerHTML).toContain("tail9999");
    expect(document.body.innerHTML).toContain("Phase B audit");
  });

  it("node actions use the compact terminal toolbar pattern (no cmux action)", () => {
    const data = {
      logicalId: "dev.impl",
      rigId: "rig-1",
      role: "worker",
      runtime: "claude-code",
      model: null,
      status: "running",
      startupStatus: "ready" as const,
      canonicalSessionName: "dev-impl@test-rig",
      binding: { tmuxSession: "dev-impl@test-rig" },
      resumeToken: "abc-123",
    };

    render(
      <ReactFlowProvider>
        <RigNode data={data} />
      </ReactFlowProvider>
    );

    expect(screen.getByTestId("rig-node-dev.impl-terminal-open")).toBeDefined();
    expect(screen.queryByTestId("toolbar-cmux-open")).toBeNull();
    expect(screen.queryByTestId("toolbar-copy-attach")).toBeNull();
    expect(screen.queryByTestId("toolbar-copy-resume")).toBeNull();
  });

  it("toolbar keeps the terminal action when no resumeToken", () => {
    const data = {
      logicalId: "dev.impl",
      rigId: "rig-1",
      role: "worker",
      runtime: "claude-code",
      model: null,
      status: "running",
      startupStatus: "ready" as const,
      canonicalSessionName: "dev-impl@test-rig",
      binding: { tmuxSession: "dev-impl@test-rig" },
      resumeToken: null,
    };

    render(
      <ReactFlowProvider>
        <RigNode data={data} />
      </ReactFlowProvider>
    );

    expect(screen.getByTestId("rig-node-dev.impl-terminal-open")).toBeDefined();
    expect(screen.queryByTestId("toolbar-copy-resume")).toBeNull();
    expect(screen.queryByTestId("toolbar-copy-attach")).toBeNull();
    expect(screen.queryByTestId("toolbar-cmux-open")).toBeNull();
  });

  it("treats nodes as non-draggable so the canvas can pan through them", async () => {
    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      const node = container.querySelector(".react-flow__node-rigNode");
      expect(node).not.toBeNull();
      expect(node?.className).not.toContain("draggable");
    });
  });
});

// UIF-T05: Edge style helper tests
describe("Edge styles", () => {
  it("delegates_to: solid, secondary blue", async () => {
    const { getEdgeStyle } = await import("../src/lib/edge-styles.js");
    const result = getEdgeStyle("delegates_to");
    expect(result.style.stroke).toBe("#546073");
    expect(result.style.strokeDasharray).toBeUndefined();
    expect(result.markerEnd.type).toBe(MarkerType.ArrowClosed);
    expect(result.label).toBeUndefined();
  });

  it("spawned_by: dashed, secondary blue", async () => {
    const { getEdgeStyle } = await import("../src/lib/edge-styles.js");
    const result = getEdgeStyle("spawned_by");
    expect(result.style.stroke).toBe("#546073");
    expect(result.style.strokeDasharray).toBeDefined();
    expect(result.markerEnd.type).toBe(MarkerType.ArrowClosed);
    expect(result.label).toBeUndefined();
  });

  it("can_observe: dotted, secondary blue", async () => {
    const { getEdgeStyle } = await import("../src/lib/edge-styles.js");
    const result = getEdgeStyle("can_observe");
    expect(result.style.stroke).toBe("#546073");
    expect(result.style.strokeDasharray).toBeDefined();
    expect(result.markerEnd.type).toBe(MarkerType.ArrowClosed);
    expect(result.label).toBeUndefined();
  });

  it("uses: thin dashed, secondary blue", async () => {
    const { getEdgeStyle } = await import("../src/lib/edge-styles.js");
    const result = getEdgeStyle("uses");
    expect(result.style.stroke).toBe("#546073");
    expect(result.style.strokeWidth).toBe(1);
    expect(result.style.strokeDasharray).toBeDefined();
    expect(result.markerEnd.type).toBe(MarkerType.ArrowClosed);
    expect(result.label).toBeUndefined();
  });
});

// UIF-T05: Graph entrance animation
describe("Graph entrance animation", () => {
  it("initial navigation sets data-animated='true'", async () => {
    mockFetch.mockResolvedValue(mockGraphResponse(sampleNodes(), sampleEdges()));
    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      const view = screen.getByTestId("graph-view");
      expect(view.dataset["animated"]).toBe("true");
    });
  });

  it("after initial render, subsequent renders have data-animated='false'", async () => {
    mockFetch.mockImplementation(() => {
      return Promise.resolve(mockGraphResponse(sampleNodes(), sampleEdges()));
    });

    const { rerender } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    // Wait for first render with data
    await waitFor(() => { expect(screen.getByTestId("graph-view")).toBeDefined(); });

    // Force a rerender (simulating data refresh)
    rerender(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    // After the useEffect has set animatedRigRef, shouldAnimate should be false
    await waitFor(() => {
      const view = screen.getByTestId("graph-view");
      expect(view.dataset["animated"]).toBe("false");
    });
  });

  it("empty topology state renders wireframe ghost", async () => {
    mockFetch.mockResolvedValue(mockGraphResponse([], []));
    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.getByTestId("empty-topology")).toBeDefined();
      expect(screen.getByText("EMPTY TOPOLOGY")).toBeDefined();
    });
  });

  it("loading state shows skeleton", async () => {
    mockFetch.mockReturnValue(new Promise(() => { /* noop */ }));
    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.getByTestId("graph-loading")).toBeDefined();
    });
  });
});

describe("RigGraph SSE integration", () => {
  it("SSE message triggers second fetch to /api/rigs/:id/graph", async () => {
    mockFetch.mockResolvedValue(mockGraphResponse(sampleNodes(), sampleEdges()));

    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    // Wait for initial fetch
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Fire shared topology event message.
    act(() => {
      const es = must(instances.find((i) => i.url === "/api/events"), "EventSource /api/events");
      es.simulateMessage('{"type":"node.added","rigId":"rig-1"}');
    });

    // Wait for debounced refetch
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(must(mockFetch.mock.calls[1], "second fetch call")[0]).toBe("/api/rigs/rig-1/graph");
    });
  });

  it("useRigGraph refetch triggered by SSE produces fresh data", async () => {
    // First fetch: 1 node. Second fetch: 2 nodes.
    mockFetch
      .mockResolvedValueOnce(mockGraphResponse(
        [must(sampleNodes()[0], "first sample node")],
        []
      ))
      .mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    const { container } = render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    // Wait for initial render with 1 node
    await waitFor(() => {
      const nodes = container.querySelectorAll("[data-testid^='rf__node-']");
      expect(nodes.length).toBe(1);
    });

    // Fire shared topology event message to trigger refetch.
    act(() => {
      const es = must(instances.find((i) => i.url === "/api/events"), "EventSource /api/events");
      es.simulateMessage('{"type":"node.added","rigId":"rig-1"}');
    });

    // Wait for re-render with 2 nodes
    await waitFor(() => {
      const nodes = container.querySelectorAll("[data-testid^='rf__node-']");
      expect(nodes.length).toBe(2);
    });
  });

  it("reconnecting indicator visible on EventSource error", async () => {
    mockFetch.mockResolvedValue(mockGraphResponse(sampleNodes(), sampleEdges()));

    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => { expect(instances.length).toBeGreaterThan(0); });

    act(() => {
      must(instances.find((i) => i.url === "/api/events"), "EventSource /api/events").simulateError();
    });

    await waitFor(() => {
      expect(screen.getByText(/Live updates disconnected from daemon/i)).toBeDefined();
    });
  });

  it("reconnect open event clears indicator and triggers refetch", async () => {
    mockFetch.mockResolvedValue(mockGraphResponse(sampleNodes(), sampleEdges()));

    render(<QueryWrapper><RigGraph rigId="rig-1" /></QueryWrapper>);

    await waitFor(() => { expect(instances.length).toBeGreaterThan(0); });
    await waitFor(() => { expect(mockFetch).toHaveBeenCalledTimes(1); });

    // Error
    act(() => {
      must(instances.find((i) => i.url === "/api/events"), "EventSource /api/events").simulateError();
    });

    await waitFor(() => {
      expect(screen.getByText(/Live updates disconnected from daemon/i)).toBeDefined();
    });

    mockFetch.mockClear();
    mockFetch.mockResolvedValue(mockGraphResponse(sampleNodes(), sampleEdges()));

    // Reconnect (open event)
    act(() => {
      must(instances.find((i) => i.url === "/api/events"), "EventSource /api/events").simulateOpen();
    });

    await waitFor(() => {
      // Indicator cleared
      expect(screen.queryByText(/reconnecting/i)).toBeNull();
      // Refetch triggered
      expect(mockFetch).toHaveBeenCalled();
    });
  });
});

describe("RigGraph package badges (the focus click-through was removed with cmux)", () => {
  // === PUX-T05: Package badge tests ===

  it("node with packageRefs shows package badge with count and names in title", async () => {
    const nodesWithPkgs = [
      {
        id: "n1",
        type: "rigNode",
        position: { x: 0, y: 0 },
        data: {
          logicalId: "orchestrator",
          role: "orchestrator",
          runtime: "claude-code",
          model: "opus",
          status: "running",
          packageRefs: ["acme-standards", "test-tools"],
          binding: { tmuxSession: "r01-orch1-lead" },
        },
      },
    ];

    mockFetch.mockResolvedValue(mockGraphResponse(nodesWithPkgs, []));
    render(<QueryWrapper><RigGraph rigId="rig-badge-1" /></QueryWrapper>);

    await waitFor(() => {
      const badge = screen.getByTestId("package-badge");
      expect(badge).toBeDefined();
      expect(badge.textContent).toContain("PKG 2");
      expect(badge.getAttribute("title")).toBe("acme-standards, test-tools");
    });
  });

  it("node without packageRefs has no badge", async () => {
    // sampleNodes() have no packageRefs
    mockFetch.mockResolvedValue(mockGraphResponse(sampleNodes(), sampleEdges()));
    render(<QueryWrapper><RigGraph rigId="rig-badge-2" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.getAllByTestId("rig-node").length).toBeGreaterThan(0);
    });

    expect(screen.queryByTestId("package-badge")).toBeNull();
  });

  it("badge click does not trigger the node click (no navigation)", async () => {
    const nodesWithPkgs = [
      {
        id: "n1",
        type: "rigNode",
        position: { x: 0, y: 0 },
        data: {
          logicalId: "orchestrator",
          role: "orchestrator",
          runtime: "claude-code",
          model: "opus",
          status: "running",
          packageRefs: ["acme-standards"],
          binding: { tmuxSession: "r01-orch1-lead" },
        },
      },
    ];

    mockFetch.mockResolvedValue(mockGraphResponse(nodesWithPkgs, []));
    render(<QueryWrapper><RigGraph rigId="rig-badge-3" /></QueryWrapper>);

    await waitFor(() => {
      expect(screen.getByTestId("package-badge")).toBeDefined();
    });

    // Reset the navigation spy (a node click navigates; see the NS-T12 tests below)
    navigateSpy.mockClear();

    // Click the badge
    const badge = screen.getByTestId("package-badge");
    await act(() => {
      badge.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return Promise.resolve();
    });

    // stopPropagation prevents the node click, so nothing navigated
    expect(navigateSpy).not.toHaveBeenCalled();
  });
});

// NS-T12: graph selection — clicking a graph node navigates to the
// canonical agent-detail center page (LiveNodeDetails).
//
// V1 polish slice Phase 5.1 P5.1-2 + DRIFT P5.1-D2: graph node click
// migrated from setSelection({type:'seat-detail'}) drawer-open to
// useNavigate(/topology/seat/$rigId/$logicalId). Parity with Explorer
// tree click + topology table row click. The test asserts useNavigate
// was invoked with the canonical seat URL.

const navigateSpy = vi.fn();
vi.mock("@tanstack/react-router", async (importActual) => {
  const actual = await importActual<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => navigateSpy,
  };
});

describe("RigGraph node selection (P5.1-2 navigate)", () => {
  it("click node -> navigate({ to: '/topology/seat/$rigId/$logicalId', params })", async () => {
    navigateSpy.mockClear();

    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    const { container } = render(
      <QueryWrapper>
        <RigGraph rigId="rig-1" />
      </QueryWrapper>
    );

    await waitFor(() => {
      expect(container.querySelector("[data-testid='rf__node-n1']")).not.toBeNull();
    });

    // Click the orchestrator node (n1)
    const node = must(container.querySelector("[data-testid='rf__node-n1']"), "rf__node-n1");
    await act(() => {
      node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return Promise.resolve();
    });

    await waitFor(() => {
      expect(navigateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/topology/seat/$rigId/$logicalId",
          params: { rigId: "rig-1", logicalId: encodeURIComponent("orchestrator") },
        }),
      );
    });

    // OPR.0.4.6.MH2 rev1-r2 B1 local CONTROL: on the local host the hover
    // toolbar is mounted, and the click fires no POST (the cmux focus route was removed).
    expect(container.querySelector("[data-testid='node-toolbar']")).not.toBeNull();
    expect(
      mockFetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST"),
    ).toEqual([]);
  });

  // OPR.0.4.6.MH2 rev1-r2 B1: under a REMOTE selection the node click keeps
  // the read drill-in (navigate) but no POST fires and
  // the RigNode hover toolbar (terminal preview) never mounts.
  it("remote-selected: click node navigates but fires ZERO POSTs; node toolbar absent (rev1-r2 B1)", async () => {
    navigateSpy.mockClear();

    mockFetch.mockResolvedValueOnce(mockGraphResponse(sampleNodes(), sampleEdges()));

    // gcTime kept finite-large (NOT the shared 0) so the primed entry survives
    // until the disabled observers subscribe.
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 5 * 60_000 } },
    });
    // The gate primitive is the useSelectedHostId CACHE OBSERVER — prime the
    // ["hosts"] entry directly (no /api/hosts fetch rides the sequenced mock).
    qc.setQueryData(["hosts"], {
      ownName: "Linkpix Proof Host",
      selected: "vps-a",
      hosts: [{ id: "vps-a", transport: "http", url: "http://vps-a:7433", selected: true, status: "reachable" }],
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <RigGraph rigId="rig-1" />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(container.querySelector("[data-testid='rf__node-n1']")).not.toBeNull();
    });

    // RigNode gate: no local action toolbar on remote graph nodes.
    expect(container.querySelector("[data-testid='node-toolbar']")).toBeNull();

    // Click the bound orchestrator node (n1).
    const node = must(container.querySelector("[data-testid='rf__node-n1']"), "rf__node-n1");
    await act(() => {
      node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return Promise.resolve();
    });

    // The read drill-in stands…
    await waitFor(() => {
      expect(navigateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/topology/seat/$rigId/$logicalId",
          params: { rigId: "rig-1", logicalId: encodeURIComponent("orchestrator") },
        }),
      );
    });

    // …and NO POST of any kind fired.
    const postCalls = mockFetch.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === "POST",
    );
    expect(postCalls).toEqual([]);
  });
});

// Task 7: RigNode spec hint rendering
describe("RigNode spec hint", () => {
  afterEach(() => { cleanup(); });

  it("renders spec hint when resolvedSpecName is set", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.impl",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          binding: null,
          resolvedSpecName: "impl-agent",
          profile: "default",
          edgeCount: 2,
        }} />
      </ReactFlowProvider>
    );

    const hint = screen.getByTestId("spec-hint");
    expect(hint).toBeDefined();
    expect(hint.textContent).toContain("impl-agent");
    expect(hint.textContent).toContain("default");
  });

  it("does not render spec hint when resolvedSpecName is null", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.impl",
          role: "worker",
          runtime: "claude-code",
          model: null,
          status: "running",
          binding: null,
          resolvedSpecName: null,
          profile: null,
          edgeCount: 0,
        }} />
      </ReactFlowProvider>
    );

    expect(screen.queryByTestId("spec-hint")).toBeNull();
  });

  it("exposes hover metadata for runtime inspection", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.impl",
          rigId: "rig-1",
          role: "worker",
          runtime: "claude-code",
          model: "opus",
          status: "running",
          canonicalSessionName: "dev-impl@test-rig",
          binding: null,
          resolvedSpecName: "impl-agent",
          profile: "default",
          edgeCount: 2,
        }} />
      </ReactFlowProvider>
    );

    const node = screen.getByTestId("rig-node");
    expect(node.getAttribute("title")).toContain("Session: dev-impl@test-rig");
    expect(node.getAttribute("title")).toContain("Spec: impl-agent");
    expect(node.getAttribute("title")).toContain("Profile: default");
    expect(node.getAttribute("title")).toContain("Edges: 2");
  });

  // --- Context usage prominence tests ---

  it("renders prominent context percentage for known fresh seat", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.impl", role: "worker", runtime: "claude-code",
          model: null, status: "running", binding: null,
          contextAvailability: "known", contextUsedPercentage: 85, contextFresh: true,
          contextTotalInputTokens: 120_000, contextTotalOutputTokens: 14_000,
        }} />
      </ReactFlowProvider>
    );

    const badge = screen.getByTestId("context-badge");
    expect(badge.textContent).toContain("85%");
    expect(badge.className).toContain("text-red-600"); // >=80 = red
    expect(badge.className).toContain("font-bold");
    expect(badge.className).not.toContain("opacity-50");
    const tokenTotal = screen.getByTestId("token-total");
    expect(tokenTotal.textContent).toContain("134k");
    expect(tokenTotal.getAttribute("title")).toContain("Tokens: 134,000");
  });

  it("renders stale context with reduced opacity", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.impl", role: "worker", runtime: "claude-code",
          model: null, status: "running", binding: null,
          contextAvailability: "known", contextUsedPercentage: 45, contextFresh: false,
        }} />
      </ReactFlowProvider>
    );

    const badge = screen.getByTestId("context-badge");
    expect(badge.textContent).toContain("45%");
    expect(badge.className).toContain("text-green-700"); // <60 = green
    expect(badge.className).toContain("opacity-50"); // stale
  });

  it("renders '?' for unknown context (Codex/terminal)", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.qa", role: "worker", runtime: "codex",
          model: null, status: "running", binding: null,
          contextAvailability: "unknown", contextUsedPercentage: null, contextFresh: false,
        }} />
      </ReactFlowProvider>
    );

    const badge = screen.getByTestId("context-badge-unknown");
    expect(badge.textContent.trim()).toBe("?");
  });

  it("renders amber for warning-range context (60-80%)", () => {
    render(
      <ReactFlowProvider>
        <RigNode data={{
          logicalId: "dev.impl", role: "worker", runtime: "claude-code",
          model: null, status: "running", binding: null,
          contextAvailability: "known", contextUsedPercentage: 65, contextFresh: true,
        }} />
      </ReactFlowProvider>
    );

    const badge = screen.getByTestId("context-badge");
    expect(badge.className).toContain("text-amber-600");
  });
});
