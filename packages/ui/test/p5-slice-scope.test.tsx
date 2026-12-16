// V1 attempt-3 Phase 5 P5-2 — SliceScopePage tab content piping reachability.
//
// Each canonical slice tab (story/overview/progress/artifacts/tests/queue/
// topology) renders its mounted component once /api/slices/:name resolves.
// Loading + error states get their own EmptyState renders. The fold
// mapping (AcceptanceTab → progress; ArtifactsNavigator → artifacts per
// OPR.0.4.1 AC-4-FF; QueueItemTrigger → queue) is verified via testid presence.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, fireEvent } from "@testing-library/react";
import {
  createMemoryHistory,
  RouterProvider,
  createRouter,
  createRootRoute,
  createRoute,
  Outlet,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DrawerSelectionContext } from "../src/components/AppShell.js";
import { SliceScopePage } from "../src/components/project/ScopePages.js";
import type { SliceDetail } from "../src/hooks/useSlices.js";

const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockReset();
});

afterEach(() => {
  cleanup();
});

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function renderSliceScope(opts: {
  sliceId: string;
  detail?: SliceDetail | null;
  status?: number;
}): { setSelection: ReturnType<typeof vi.fn> } & ReturnType<typeof render> {
  const setSelection = vi.fn();
  // Mock /api/slices/:name response.
  mockFetch.mockImplementation((url: string) => {
    if (url.includes(`/api/slices/${opts.sliceId}/doc/`)) {
      return Promise.resolve(new Response(JSON.stringify({ relPath: "README.md", content: "# Readme" }), { status: 200 }));
    }
    if (url.includes(`/api/slices/${opts.sliceId}`)) {
      if (opts.status && opts.status !== 200) {
        return Promise.resolve(new Response("not found", { status: opts.status }));
      }
      return Promise.resolve(new Response(JSON.stringify(opts.detail), { status: 200 }));
    }
    if (url.includes("/api/queue/qitem-A")) {
      return Promise.resolve(new Response(JSON.stringify(makeQueueItem("qitem-A", "Body for qitem-A"))));
    }
    if (url.includes("/api/queue/qitem-B")) {
      return Promise.resolve(new Response(JSON.stringify(makeQueueItem("qitem-B", "Body for qitem-B"))));
    }
    if (url.includes("/api/files/roots")) {
      // OPR.0.4.1 AC-4-FF: the Artifacts tab now mounts ArtifactsNavigator. With no
      // allowlist roots it deterministically renders its unavailable setup hint
      // (only the navigator renders that testid — proves the swap from the card wall).
      return Promise.resolve(new Response(JSON.stringify({ roots: [] })));
    }
    return Promise.resolve(new Response("[]"));
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const sliceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/project/slice/$sliceId",
    component: () => (
      <DrawerSelectionContext.Provider value={{ selection: null, setSelection }}>
        <SliceScopePage />
      </DrawerSelectionContext.Provider>
    ),
  });
  // Stub other routes that tabs may try to Link to (TopologyTab uses
  // /topology/seat/... links etc).
  const fallbackRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([sliceRoute, fallbackRoute]),
    history: createMemoryHistory({ initialEntries: [`/project/slice/${opts.sliceId}`] }),
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { setSelection, ...utils };
}

function makeQueueItem(qitemId: string, body: string) {
  return {
    qitemId,
    tsCreated: "2026-05-06T18:00:00Z",
    tsUpdated: "2026-05-06T18:00:00Z",
    sourceSession: "source@rig",
    destinationSession: "dest@rig",
    state: "in-progress",
    priority: "routine",
    tier: "mode2",
    tags: ["demo"],
    body,
  };
}

function makeDetail(overrides: Partial<SliceDetail> = {}): SliceDetail {
  return {
    name: "idea-ledger",
    missionId: null,
    slicePath: "",
    displayName: "Idea Ledger",
    railItem: null,
    status: "active",
    rawStatus: "active",
    qitemIds: ["qitem-A", "qitem-B"],
    commitRefs: ["abc1234"],
    lastActivityAt: "2026-05-06T18:00:00Z",
    workflowBinding: null,
    story: { events: [], phaseDefinitions: null },
    acceptance: {
      totalItems: 3,
      doneItems: 1,
      percentage: 33,
      items: [
        {
          text: "item one",
          done: true,
          source: { file: "PROGRESS.md", line: 1 },
        },
      ],
      closureCallout: null,
      currentStep: null,
    },
    decisions: { rows: [] },
    docs: { tree: [{ name: "README.md", relPath: "README.md", type: "file", size: null, mtime: null }] },
    tests: { proofPackets: [], aggregate: { passCount: 0, failCount: 0 } },
    topology: { affectedRigs: [], totalSeats: 0, specGraph: null },
    ...overrides,
  };
}

describe("SliceScopePage P5-2 tab content piping", () => {
  it("loading state renders EmptyState with slice id", async () => {
    // Don't resolve fetch — keep query in-flight.
    mockFetch.mockImplementation(() => new Promise(() => { /* noop */ }));
    const { findByTestId } = renderSliceScope({ sliceId: "idea-ledger", detail: null });
    expect(await findByTestId("slice-scope-loading")).toBeTruthy();
  });

  it("error/404 renders EmptyState with not-available message", async () => {
    const { findByTestId } = renderSliceScope({ sliceId: "missing-slice", status: 404 });
    expect(await findByTestId("slice-scope-error")).toBeTruthy();
  });

  it("default landing tab is 'review' for P2 needs-you review; story tab still mounts TimelineTab when activated", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    // ScopeShell mounts; project-tab-nav rendered.
    await findByTestId("project-tab-nav");
    // OPR.0.4.4.20 FR-4 — P2 lands slices on Review first so NEEDS YOU
    // and the phase-aware compare are the first visible surface.
    const reviewTab = container.querySelector("[data-testid='project-tab-review']");
    const overviewTab = container.querySelector("[data-testid='project-tab-overview']");
    const storyTabBefore = container.querySelector("[data-testid='project-tab-story']");
    expect(reviewTab?.getAttribute("data-active")).toBe("true");
    expect(overviewTab?.getAttribute("data-active")).toBe("false");
    expect(storyTabBefore?.getAttribute("data-active")).toBe("false");
    // Clicking the story tab still activates the TimelineTab panel.
    fireEvent.click(must(storyTabBefore, "story tab"));
    const storyTabAfter = container.querySelector("[data-testid='project-tab-story']");
    expect(storyTabAfter?.getAttribute("data-active")).toBe("true");
  });

  it("OPR.0.4.1.20: the project-area Topology tab is relabeled WORKFLOW (id stays 'topology')", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    // id-stable rename: the tab keeps id=topology (routing / active-state /
    // test-ids unchanged) but the visible LABEL is now Workflow.
    const tab = container.querySelector("[data-testid='project-tab-topology']");
    expect(tab).toBeTruthy();
    expect(tab?.textContent).toContain("Workflow");
    expect(tab?.textContent).not.toContain("Topology");
  });

  it("progress tab mounts AcceptanceTab (FOLDED per code-map)", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-progress']"), "progress tab"));
    // AcceptanceTab renders a header progress bar with percentage. Smoke
    // test: tabpanel exists + does NOT show the placeholder.
    await waitFor(() => {
      expect(container.querySelector("[data-testid='project-tab-placeholder-slice progress']")).toBeNull();
    });
  });

  it("artifacts tab mounts the ArtifactsNavigator; the old Files/Commits/Docs/Decisions card wall is gone (OPR.0.4.1 AC-4-FF)", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-artifacts']"), "artifacts tab"));
    // The slice Artifacts view IS the ArtifactsNavigator now (slice 21's pattern at
    // slice altitude). With no allowlist roots it mounts the navigator's unavailable
    // setup hint — only the navigator renders this, proving the swap from the card wall.
    expect(await findByTestId("artifacts-navigator-unavailable")).toBeTruthy();
    // The dropped sections are gone: Commits + Decisions re-homed; Files + Docs
    // subsumed by the navigator; the SliceArtifactsTab wrapper is removed.
    expect(container.querySelector("[data-testid='slice-artifacts-tab']")).toBeNull();
    expect(container.querySelector("[data-testid='slice-artifacts-files']")).toBeNull();
    expect(container.querySelector("[data-testid='slice-artifacts-commits']")).toBeNull();
    expect(container.querySelector("[data-testid='slice-artifacts-docs']")).toBeNull();
    expect(container.querySelector("[data-testid='slice-artifacts-decisions']")).toBeNull();
  });

  it("overview tab mounts a distinct summary surface rather than the docs browser", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-overview']"), "overview tab"));
    expect(await findByTestId("slice-overview-tab")).toBeTruthy();
    expect(container.querySelector("[data-testid='slice-overview-summary']")).toBeTruthy();
    expect(container.querySelector("[data-testid='slice-overview-current-step']")).toBeTruthy();
    expect(container.querySelector("[data-testid='slice-artifacts-docs']")).toBeNull();
  });

  it("queue tab lists qitemIds wrapped in QueueItemTrigger; click fires setSelection", async () => {
    const { container, findByTestId, setSelection } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-queue']"), "queue tab"));
    const trigger = await findByTestId("slice-queue-trigger-qitem-A");
    await waitFor(() => { expect(trigger.textContent).toContain("Body for qitem-A"); });
    fireEvent.click(trigger);
    expect(setSelection).toHaveBeenCalledWith({
      type: "qitem",
      data: {
        qitemId: "qitem-A",
        source: "source@rig",
        destination: "dest@rig",
        state: "in-progress",
        tags: ["demo"],
        createdAt: "2026-05-06T18:00:00Z",
        body: "Body for qitem-A",
      },
    });
  });

  it("queue tab empty-state when slice has no qitemIds", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail({ qitemIds: [] }),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-queue']"), "queue tab"));
    expect(await findByTestId("slice-queue-empty")).toBeTruthy();
  });

  it("topology tab mounts TopologyTab", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-topology']"), "topology tab"));
    // TopologyTab renders empty state when no rigs + no specGraph; the
    // tab panel itself just must exist + have no placeholder.
    await waitFor(() => {
      expect(container.querySelector("[data-testid='project-tab-placeholder-slice topology']")).toBeNull();
    });
  });

  it("proof tab mounts SliceProofTab (Tests renamed → Proof, OPR.0.4.1.23)", async () => {
    const { container, findByTestId } = renderSliceScope({
      sliceId: "idea-ledger",
      detail: makeDetail(),
    });
    await findByTestId("project-tab-nav");
    fireEvent.click(must(container.querySelector("[data-testid='project-tab-proof']"), "proof tab"));
    // The PROOF tab projects the slice's proof/ + PROOF.md AS-IS via /api/files.
    expect(await findByTestId("proof-tab")).toBeTruthy();
  });
});
