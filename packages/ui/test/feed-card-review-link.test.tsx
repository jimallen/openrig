// workspaces-39r49 (L494, oi4t.4): FeedCard review Link omits hash when reviewAnchor is absent, and sets it when present.
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { FeedCard } from "../src/components/for-you/FeedCard.js";
import type { FeedCard as FeedCardModel } from "../src/lib/feed-classifier.js";

function makeCard(overrides: Partial<FeedCardModel> = {}): FeedCardModel {
  return {
    id: "review-card-1",
    kind: "progress",
    title: "Review item",
    body: "Body",
    receivedAt: 1234567890,
    createdAt: new Date(1234567890 * 1000).toISOString(),
    source: {
      seq: 1,
      type: "queue.enqueued",
      payload: {},
      createdAt: new Date(1234567890 * 1000).toISOString(),
      receivedAt: 1234567890,
    },
    ...overrides,
  };
}

function renderWithRouter(ui: React.ReactElement) {
  const rootRoute = createRootRoute({ component: () => ui });
  const sliceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/project/slice/$sliceId", component: () => null });
  const router = createRouter({
    routeTree: rootRoute.addChildren([sliceRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(<RouterProvider router={router} />);
}

afterEach(() => { cleanup(); });

describe("FeedCard review Link hash (workspaces-39r49, L494)", () => {
  it("omits hash when card.reviewAnchor is absent and includes it when present", async () => {
    renderWithRouter(
      <div>
        <FeedCard card={makeCard({ id: "no-anchor", reviewSlice: "slice-07" })} />
        <FeedCard card={makeCard({ id: "with-anchor", reviewSlice: "slice-07", reviewAnchor: "item-3" })} />
      </div>,
    );

    const noAnchorLink = await waitFor(() => screen.getByTestId("feed-card-review-link-no-anchor"));
    const withAnchorLink = screen.getByTestId("feed-card-review-link-with-anchor");

    expect(noAnchorLink.getAttribute("href")).toBe("/project/slice/slice-07");
    expect(withAnchorLink.getAttribute("href")).toBe("/project/slice/slice-07#needs-you-item-3");
  });
});
