// workspaces-39r49 (L494, oi4t.4): RigGraph strips inherited edge.className when a non-animated edge renders.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Edge } from "@xyflow/react";
import { createMockEventSourceClass } from "./helpers/mock-event-source.js";

const capturedEdges: Edge[][] = [];

vi.mock("@xyflow/react", async () => {
  const actual = await vi.importActual<typeof import("@xyflow/react")>("@xyflow/react");
  return {
    ...actual,
    ReactFlow: ({ edges }: { edges?: Edge[] }) => {
      if (edges) capturedEdges.push(edges);
      return <div data-testid="rf-edge-capture" />;
    },
  };
});

import { RigGraph } from "../src/components/RigGraph.js";

function QueryWrapper({ children, client }: { children: React.ReactNode; client: QueryClient }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const mockFetch = vi.fn();
let OriginalEventSource: typeof EventSource | undefined;

beforeEach(() => {
  capturedEdges.length = 0;
  mockFetch.mockReset();
  globalThis.fetch = mockFetch;
  OriginalEventSource = globalThis.EventSource;
  globalThis.EventSource = createMockEventSourceClass();
});

afterEach(() => {
  if (OriginalEventSource) globalThis.EventSource = OriginalEventSource;
  cleanup();
});

describe("RigGraph non-animated edge className (workspaces-39r49, L494)", () => {
  it("strips inherited edge className on non-animated renders", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        nodes: [
          { id: "n1", type: "rigNode", position: { x: 0, y: 0 }, data: { logicalId: "lead", role: "orchestrator", runtime: "claude-code", model: null, status: "running", binding: null } },
          { id: "n2", type: "rigNode", position: { x: 0, y: 200 }, data: { logicalId: "worker", role: "worker", runtime: "codex", model: null, status: "running", binding: null } },
        ],
        edges: [
          { id: "e1", source: "n1", target: "n2", label: "delegates_to", className: "inherited-stale-edge-class" },
        ],
      }),
    });

    const { rerender } = render(<QueryWrapper client={client}><RigGraph rigId="rig-1" rigName="first" /></QueryWrapper>);

    await waitFor(() => {
      expect(capturedEdges.some((list) => list.length === 1)).toBe(true);
    });
    // First render animates (shouldAnimate=true) and its useEffect marks rig-1 animated.
    const animated = requirePresent(capturedEdges.find((list) => list.length === 1));
    expect(requirePresent(animated[0]).className).toBe("edge-draw-in");

    // Second render for the same rig has shouldAnimate=false; inherited className must stay deleted.
    capturedEdges.length = 0;
    rerender(<QueryWrapper client={client}><RigGraph rigId="rig-1" rigName="second" /></QueryWrapper>);
    await waitFor(() => {
      expect(capturedEdges.some((list) => list.length === 1)).toBe(true);
    });
    const nonAnimated = requirePresent(capturedEdges.at(-1));
    expect(requirePresent(nonAnimated[0]).className).toBeUndefined();
    expect("className" in requirePresent(nonAnimated[0])).toBe(false);
  });
});

function requirePresent<T>(value: T): NonNullable<T> {
  if (value === undefined || value === null) throw new Error("Expected fixture value to be present");
  return value;
}
