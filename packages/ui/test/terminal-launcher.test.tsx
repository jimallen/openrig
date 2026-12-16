// OPR.0.4.6.2 (FR-5) — TerminalLauncher. The view-library builder + layout math
// are unit-tested purely (the load-bearing logic); the interactive open-flow +
// pixel fidelity are covered by VM proof leg 9 (built-UI screenshots vs the 5
// locked frames + a real launch), so this file does not fight the Radix dialog
// in jsdom.

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { NodeInventoryEntry } from "../src/hooks/useNodeInventory.js";

// ── Mocks for the closed-dialog render test (the pure-fn tests need none). ──
// Node data is inlined INSIDE the factory: vitest hoists vi.mock above the file
// body, so a factory must not reference an outer const.
vi.mock("../src/hooks/useHosts.js", () => ({ useSelectedHostId: () => "local" }));
vi.mock("../src/hooks/useNodeInventory.js", () => ({
  useNodeInventory: () => ({
    data: [
      { rigId: "00000000-0000-4000-8000-000000000042", rigName: "v-openrig-build", logicalId: "orch.lead", canonicalSessionName: "orch-lead@acme-build", nodeKind: "agent", podNamespace: "orch", agentActivity: { state: "running" } },
      { rigId: "00000000-0000-4000-8000-000000000042", rigName: "v-openrig-build", logicalId: "dev.d1", canonicalSessionName: "dev-d1@acme-build", nodeKind: "agent", podNamespace: "dev", agentActivity: { state: "idle" } },
      { rigId: "00000000-0000-4000-8000-000000000042", rigName: "v-openrig-build", logicalId: "infra.daemon", canonicalSessionName: "infra@acme-build", nodeKind: "infrastructure", podNamespace: null },
    ],
  }),
}));
vi.mock("../src/hooks/useSlices.js", () => ({
  useSlices: () => ({ data: { slices: [{ name: "02-ride", missionId: "release-0.4.6", displayName: "02 ride" }] } }),
}));
vi.mock("../src/hooks/useTerminalViews.js", () => ({
  useTerminalViews: () => ({ data: { saved: [{ id: "watchtower", name: "Watchtower", members: [{ seat: "lead@acme-ops", readOnly: true }] }], rigs: ["acme-build"] } }),
}));
vi.mock("../src/hooks/useReviewAgents.js", () => ({ useReviewAgents: () => ({ data: undefined }) }));

import {
  TerminalLauncher,
  buildLauncherViews,
  suggestLayout,
  describeOpenResult,
  type OpenViewResult,
} from "../src/components/topology/TerminalLauncher.js";

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

const node = (partial: Partial<NodeInventoryEntry>): NodeInventoryEntry => ({
  rigId: "rig-1",
  rigName: "acme",
  nodeKind: "agent",
  podId: null,
  canonicalSessionName: null,
  logicalId: "x",
  podNamespace: null,
  runtime: null,
  sessionStatus: null,
  startupStatus: null,
  restoreOutcome: "",
  tmuxAttachCommand: null,
  resumeCommand: null,
  latestError: null,
  ...partial,
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
});

describe("buildLauncherViews — the view library", () => {
  const slices = [{ name: "02-ride", missionId: "release-0.4.6", displayName: "02 ride" }];
  const saved = [{ id: "watchtower", name: "Watchtower", members: [{ seat: "a@r", readOnly: true }, { seat: "b@r", readOnly: true }] }];

  it("puts the rig first, interactive, with all agent seats (infra excluded)", () => {
    const views = buildLauncherViews({
      nodes: [node({ logicalId: "orch.lead", canonicalSessionName: "orch-lead@acme", podNamespace: "orch" }), node({ nodeKind: "infrastructure", canonicalSessionName: "infra@acme" })],
      rigId: "rig-1",
      rigName: "acme",
      slices: [],
      savedViews: [],
    });
    const firstView = must(views[0], "views[0]");
    expect(firstView).toMatchObject({ id: "rig:rig-1", kind: "rig", label: "acme" });
    expect(firstView.crossRig).toBeUndefined(); // a rig view is interactive
    expect(firstView.seats).toHaveLength(1); // infra excluded
  });

  it.each([null, ""])(
    "resolves a missing caller name from the matching node and never labels the rig with its UUID (%j)",
    (rigName) => {
      const rigId = "00000000-0000-4000-8000-000000000042";
      const views = buildLauncherViews({
        nodes: [node({ rigId, rigName: "v-openrig-build" })],
        rigId,
        rigName,
        slices: [],
        savedViews: [],
      });

      const firstView = must(views[0], "views[0]");
      expect(firstView.label).toBe("v-openrig-build");
      expect(firstView.label).not.toContain(rigId);
    },
  );

  it("keeps an explicit nonblank caller name ahead of the node fallback", () => {
    const rigId = "00000000-0000-4000-8000-000000000042";
    const views = buildLauncherViews({
      nodes: [node({ rigId, rigName: "node-name" })],
      rigId,
      rigName: "summary-name",
      slices: [],
      savedViews: [],
    });

    expect(must(views[0], "views[0]").label).toBe("summary-name");
  });

  it("uses the exact honest unavailable label for mismatched or blank node names", () => {
    const rigId = "00000000-0000-4000-8000-000000000042";
    const views = buildLauncherViews({
      nodes: [
        node({ rigId: "00000000-0000-4000-8000-000000000099", rigName: "another-rig" }),
        node({ rigId, rigName: "   " }),
      ],
      rigId,
      rigName: " ",
      slices: [],
      savedViews: [],
    });

    expect(must(views[0], "views[0]").label).toBe("Rig name unavailable");
  });

  it("groups agents into pod views by podNamespace and names absent seats", () => {
    const views = buildLauncherViews({
      nodes: [
        node({ logicalId: "dev.d1", canonicalSessionName: "dev-d1@acme", podNamespace: "dev" }),
        node({ logicalId: "dev.d2", canonicalSessionName: null, podNamespace: "dev" }),
        node({ logicalId: "orch.lead", canonicalSessionName: "orch-lead@acme", podNamespace: "orch" }),
      ],
      rigId: "rig-1",
      slices: [],
      savedViews: [],
    });
    const dev = must(views.find((v) => v.id === "pod:rig-1/dev"), "pod:rig-1/dev view");
    const devSeats = must(dev.seats, "pod:rig-1/dev seats");
    expect(devSeats).toHaveLength(2);
    expect(devSeats.filter((s) => s.live)).toHaveLength(1); // d2 has no session → absent
    expect(must(devSeats.find((s) => !s.live), "absent seat").reason).toBe("not launched");
    expect(views.some((v) => v.id === "pod:rig-1/orch")).toBe(true);
  });

  it("adds derived mission + slice views (seats null, read-only by construction)", () => {
    const views = buildLauncherViews({ nodes: [], rigId: "rig-1", slices, savedViews: [] });
    const mission = views.find((v) => v.id === "mission:release-0.4.6");
    const slice = views.find((v) => v.id === "slice:02-ride");
    expect(mission).toMatchObject({ kind: "mission", seats: null, crossRig: true });
    expect(slice).toMatchObject({ kind: "slice", seats: null, crossRig: true });
  });

  it("marks a fully read-only saved view as read-only (crossRig)", () => {
    const views = buildLauncherViews({ nodes: [], rigId: "rig-1", slices: [], savedViews: saved });
    expect(views.find((v) => v.id === "watchtower")).toMatchObject({ kind: "saved", crossRig: true });
  });

  it("a saved view with an interactive member is NOT read-only", () => {
    const mixed = [{ id: "mix", name: "Mix", members: [{ seat: "a@r", readOnly: true }, { seat: "b@r" }] }];
    const views = buildLauncherViews({ nodes: [], rigId: "rig-1", slices: [], savedViews: mixed });
    expect(must(views.find((v) => v.id === "mix"), "mix view").crossRig).toBe(false);
  });
});

describe("suggestLayout — grid math + paging cap", () => {
  it("caps shown panes at 9 and reports the overflow", () => {
    expect(suggestLayout(12)).toMatchObject({ shown: 9, cols: 3, rows: 3, paged: 3 });
  });
  it("no paging under the cap", () => {
    expect(suggestLayout(4)).toMatchObject({ shown: 4, cols: 2, rows: 2, paged: 0 });
  });
  it("one pane is a 1×1 grid", () => {
    expect(suggestLayout(1)).toMatchObject({ shown: 1, cols: 1, rows: 1, paged: 0 });
  });
});

describe("describeOpenResult — Guard G2: a 200 body is authoritative, not auto-green", () => {
  const base = (over: Partial<OpenViewResult>): OpenViewResult => ({
    provider: "herdr", ok: true, opened: [], absent: [], degraded: [], pages: 0, ...over,
  });

  it("200 provider-failure (ok:false, opened:[], code herdr_unavailable) → NOT success", () => {
    const d = describeOpenResult(base({ ok: false, opened: [], code: "herdr_unavailable", error: "no binary" }));
    expect(d.ok).toBe(false);
    expect(d.headline).toContain("No tiles opened");
    expect(d.headline).toContain("herdr_unavailable");
    expect(d.headline).toContain("no binary");
  });

  it("200 zero-pane with absent/degraded → failure, seats NAMED with reasons (not a count)", () => {
    const d = describeOpenResult(
      base({
        ok: false,
        opened: [],
        absent: [{ seat: "a@r", host: null, reason: "not alive" }],
        degraded: [{ seat: "b@r", host: "front-door", reason: "host front-door is http-registered; tiles need ssh" }],
      }),
    );
    expect(d.ok).toBe(false);
    expect(d.disclosure).toContain("a@r: not alive");
    expect(d.disclosure).toContain("b@r (front-door): host front-door is http-registered; tiles need ssh");
  });

  it("200 partial success (>=1 opened) → success PLUS named absent/degraded disclosure", () => {
    const d = describeOpenResult(
      base({ ok: true, opened: ["x@r"], absent: [{ seat: "y@r", host: null, reason: "not alive" }] }),
    );
    expect(d.ok).toBe(true);
    expect(d.headline).toBe("Opened 1 in herdr");
    expect(d.disclosure).toContain("y@r: not alive");
  });
});

describe("TerminalLauncher — mounts with its live hooks (collapsed)", () => {
  it("shows outside-tailnet on a 403 instead of throwing (workspaces-06u5)", async () => {
    window.history.replaceState({}, "", "/topology/rig/rig-1?launcher=open&provider=herdr&view=rig%3Arig-1");
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{}', { status: 403 }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(<QueryClientProvider client={qc}><TerminalLauncher rigId="rig-1" rigName="acme" /></QueryClientProvider>);
    fireEvent.click(screen.getByTestId("launcher-open"));
    await waitFor(() => { expect(screen.getByTestId("launcher-open-zero").textContent).toMatch(/not on the daemon's tailnet/i); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockRestore();
  });
  it("renders the collapsed trigger button", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={qc}>
        <TerminalLauncher rigId="rig-1" rigName="acme-build" />
      </QueryClientProvider>,
    );
    const btn = screen.getByTestId("terminal-launcher-button");
    expect(btn.textContent).toContain("Open in terminal");
  });

  it("uses one resolved canonical label in the deep-linked header and rig row without exposing the UUID", () => {
    const rigId = "00000000-0000-4000-8000-000000000042";
    window.history.replaceState(
      {},
      "",
      `/topology/rig/${rigId}?launcher=open&provider=herdr&view=${encodeURIComponent(`rig:${rigId}`)}`,
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });

    render(
      <QueryClientProvider client={qc}>
        <TerminalLauncher rigId={rigId} rigName={null} />
      </QueryClientProvider>,
    );

    const dialog = screen.getByTestId("terminal-launcher-dialog");
    const rigRow = screen.getByTestId(`launcher-view-rig:${rigId}`);
    expect(dialog.textContent).toContain("v-openrig-build · topology");
    expect(rigRow.textContent).toContain("v-openrig-build");
    expect(dialog.textContent).not.toContain(rigId);
  });

  it("keeps the deep-linked dialog inside a one-rem viewport inset with vertically reachable content", () => {
    window.history.replaceState({}, "", "/topology/rig/rig-1?launcher=open");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });

    render(
      <QueryClientProvider client={qc}>
        <TerminalLauncher rigId="rig-1" rigName="acme-build" />
      </QueryClientProvider>,
    );

    const classes = screen.getByTestId("terminal-launcher-dialog").className;
    expect(classes).toContain("w-[calc(100vw-2rem)]");
    expect(classes).toContain("max-h-[calc(100vh-2rem)]");
    expect(classes).toContain("overflow-y-auto");
    expect(classes).not.toContain("overflow-hidden");
  });
});
