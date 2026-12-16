import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { RigStatusCard } from "../src/components/RigStatusCard.js";
import { RigStatusControl } from "../src/components/RigStatusControl.js";
import { LaunchRecoveryModal } from "../src/components/LaunchRecoveryModal.js";
import { KernelStatusCard } from "../src/components/KernelStatusCard.js";
import { useStartRig, useLaunchRig } from "../src/hooks/mutations.js";

const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

function wrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

function renderWithClient(node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
}

// A mixed restore-original plan: 2 resumable + 1 missing-token (awaiting-decision)
// + 1 stale-token resumable — so the LOCK + honesty + stale-vs-missing are all provable.
const MIXED_PLAN = {
  status: "plan",
  mode: "restore",
  rigId: "rig1",
  rigName: "openrig-delivery",
  snapshot: null,
  wouldCaptureCurrentState: true,
  mutated: false,
  nodes: [
    { logicalId: "orch.advisor", intendedAction: "resume-original", tokenState: "present", freshRequired: false },
    { logicalId: "dev2.driver", intendedAction: "resume-original", tokenState: "stale", freshRequired: false },
    { logicalId: "dev1.guard", intendedAction: "awaiting-decision", tokenState: "missing", freshRequired: true, reason: "no token recorded" },
  ],
};

const ALL_FRESH_PLAN = {
  ...MIXED_PLAN,
  nodes: MIXED_PLAN.nodes.map((n) => ({ ...n, intendedAction: "fresh-primed" })),
};

describe("RigStatusCard — consumes the backend verdict in the render (19/21 lesson)", () => {
  afterEach(cleanup);

  it("renders a non-green verdict for a blocked rig (does not default to green)", () => {
    renderWithClient(
      <RigStatusCard
        rigId="rig1"
        rigName="openrig-delivery"
        status="blocked"
        seatsRunning={0}
        seatsTotal={5}
        recoverable={false}
        src={["ps: 0/5 running · lifecycle=recoverable", "restore-check: blocked"]}
        primaryLabel="Resolve & restore ▸"
      />,
    );
    const card = screen.getByTestId("rig-status-card-rig1");
    expect(card.getAttribute("data-status")).toBe("blocked");
    const badge = screen.getByTestId("rig-status-badge-rig1");
    expect(badge.textContent).toContain("blocked");
    // The verdict tone is the tertiary (error) tone, NOT the success/green tone.
    expect(badge.className).toContain("text-tertiary");
    expect(badge.className).not.toContain("text-success");
    // The composed provenance is visible.
    expect(screen.getByTestId("rig-status-src-rig1").textContent).toContain("restore-check: blocked");
  });

  it("an up rig disables the primary and shows RUNNING", () => {
    renderWithClient(
      <RigStatusCard
        rigId="rig1"
        rigName="r1"
        status="up"
        seatsRunning={3}
        seatsTotal={3}
        recoverable={false}
        src={["ps: 3/3 running · lifecycle=running"]}
        primaryLabel="Restore / launch ▸"
      />,
    );
    const primary = screen.getByTestId<HTMLButtonElement>("rig-primary-action-rig1");
    expect(primary.disabled).toBe(true);
    expect(primary.textContent).toContain("RUNNING");
  });
});

// OPR.0.4.7.1 — the topology control is a COMPACT badge + button that opens
// the launch/recovery modal; the giant inline card (obscured by the explorer
// overlay at /topology/rig/*) is gone from this surface. RigStatusCard itself
// is unchanged (dashboard kernel card still uses it — covered above).
describe("RigStatusControl — compact modal-launch button (no inline card)", () => {
  beforeEach(() => mockFetch.mockReset());
  afterEach(cleanup);

  const RIG_STATUS_UP = {
    rigId: "r9",
    rigName: "demo",
    isKernel: false,
    status: "up",
    seatsTotal: 7,
    seatsRunning: 7,
    recoverable: false,
    perSeat: [],
    src: ["ps: 7/7 running · lifecycle=running"],
  };

  function routeFetch(status: unknown) {
    mockFetch.mockImplementation((url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/launch-plan")) return jsonResponse(MIXED_PLAN);
      if (u.includes("/status")) return jsonResponse(status);
      if (u.endsWith("/up") && init?.method === "POST") return jsonResponse({ status: "restored" });
      return jsonResponse({});
    });
  }

  it("renders compact (no rig-status-card) with the verdict badge + seats + primary button", async () => {
    routeFetch({ ...RIG_STATUS_UP, status: "partial", seatsRunning: 5 });
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);

    await waitFor(() => expect(screen.getByTestId("rig-primary-action-r9")).toBeTruthy());
    // The compact contract: the giant card is GONE from this surface.
    expect(screen.queryByTestId("rig-status-card-r9")).toBeNull();
    const control = screen.getByTestId("rig-status-control-r9");
    expect(control.getAttribute("data-status")).toBe("partial");
    expect(screen.getByTestId("rig-status-badge-r9").textContent).toContain("partial");
    expect(screen.getByTestId("seats-r9").textContent).toBe("5/7");
  });

  // workspaces-o9o.113: the control's box was a hard-coded white, so in the dark theme its seat count and button read
  // light-on-light. It takes the theme's surface and text colours, in every state.
  it("the control's box follows the theme (surface token, never a hard-coded white), loading and loaded", async () => {
    let answer: (value: unknown) => void = () => {};
    mockFetch.mockImplementation((url: unknown) =>
      String(url).includes("/status") ? new Promise((resolve) => { answer = resolve; }) : jsonResponse({}));
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);
    const classesOf = () => screen.getByTestId("rig-status-control-r9").className.split(/\s+/);
    expect(classesOf()).toContain("bg-surface-lowest");
    expect(classesOf().filter((c) => c.startsWith("bg-white"))).toEqual([]);
    await act(() => { answer({ ok: true, status: 200, json: () => Promise.resolve({ ...RIG_STATUS_UP, status: "partial", seatsRunning: 5 }) });  return Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId("rig-primary-action-r9")).toBeTruthy());
    expect(classesOf()).toContain("bg-surface-lowest");
    expect(classesOf().filter((c) => c.startsWith("bg-white"))).toEqual([]);
  });

  it("clicking the primary action opens LaunchRecoveryModal (plan-before-mutation fetch fires)", async () => {
    routeFetch({ ...RIG_STATUS_UP, status: "down", seatsRunning: 0, recoverable: true });
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);

    await waitFor(() => expect(screen.getByTestId("rig-primary-action-r9")).toBeTruthy());
    fireEvent.click(screen.getByTestId("rig-primary-action-r9"));

    await waitFor(() => expect(screen.getByTestId("launch-recovery-modal")).toBeTruthy());
    const planCalls = mockFetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/launch-plan"));
    expect(planCalls.length).toBeGreaterThan(0);
  });

  it("stays a live button when status is up (opens the read-only modal, never a disabled RUNNING)", async () => {
    routeFetch(RIG_STATUS_UP);
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);

    await waitFor(() => expect(screen.getByTestId("rig-primary-action-r9")).toBeTruthy());
    const primary = screen.getByTestId<HTMLButtonElement>("rig-primary-action-r9");
    expect(primary.disabled).toBe(false);
    fireEvent.click(primary);
    await waitFor(() => expect(screen.getByTestId("launch-recovery-modal")).toBeTruthy());
  });

  // workspaces-o9o.114: a status request that fails used to leave the control on "Loading rig status…" for good (seen in the UI
  // twin: a 404). It says the status is unavailable, with the reason, and offers a retry.
  const statusCalls = () => mockFetch.mock.calls.filter(([u]) => String(u).includes("/status")).length;

  it("a failed status request (404) says the status is unavailable, with the reason and a retry, not 'Loading' for good", async () => {
    mockFetch.mockImplementation(() => jsonResponse({ error: "rig not found" }, 404));
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);
    await waitFor(() => expect(screen.getByTestId("rig-status-error-r9")).toBeTruthy());
    expect(screen.getByTestId("rig-status-error-r9").textContent).toContain("Rig status unavailable");
    expect(screen.getByTestId("rig-status-error-r9").textContent).toContain("HTTP 404");
    expect(screen.getByTestId("rig-status-control-r9").textContent).not.toContain("Loading");
    expect(screen.getByTestId("rig-status-retry-r9")).toBeTruthy();
    expect(screen.queryByTestId("rig-primary-action-r9")).toBeNull();
  });

  it("retry asks again: after a 500, a status that now answers renders the normal control", async () => {
    let answer: "fail" | "ok" = "fail";
    mockFetch.mockImplementation((url: unknown) => {
      if (String(url).includes("/status")) return answer === "fail" ? jsonResponse({}, 500) : jsonResponse(RIG_STATUS_UP);
      return jsonResponse({});
    });
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);
    await waitFor(() => expect(screen.getByTestId("rig-status-error-r9").textContent).toContain("HTTP 500"));
    const before = statusCalls();
    answer = "ok";
    fireEvent.click(screen.getByTestId("rig-status-retry-r9"));
    await waitFor(() => expect(screen.getByTestId("rig-primary-action-r9")).toBeTruthy());
    expect(statusCalls()).toBe(before + 1);
    expect(screen.queryByTestId("rig-status-error-r9")).toBeNull();
    expect(screen.getByTestId("seats-r9").textContent).toBe("7/7");
  });

  it("an answer that is not a rig status (a 200 with the wrong shape) is unavailable too, never a crash or 'Loading' for good", async () => {
    mockFetch.mockImplementation(() => jsonResponse({ unexpected: true }));
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);
    await waitFor(() => expect(screen.getByTestId("rig-status-error-r9")).toBeTruthy());
    expect(screen.getByTestId("rig-status-error-r9").textContent).toContain("not a rig status");
    expect(screen.getByTestId("rig-status-retry-r9")).toBeTruthy();
  });

  it("control: a request still in flight shows 'Loading rig status…' and no error, then the control once it answers", async () => {
    let answer: (value: unknown) => void = () => {};
    mockFetch.mockImplementation((url: unknown) =>
      String(url).includes("/status") ? new Promise((resolve) => { answer = resolve; }) : jsonResponse({}));
    renderWithClient(<RigStatusControl rigId="r9" rigName="demo" />);
    expect(screen.getByTestId("rig-status-control-r9").textContent).toContain("Loading rig status");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("rig-status-error-r9")).toBeNull();
    expect(screen.getByTestId("rig-status-control-r9").textContent).toContain("Loading rig status");
    await act(() => { answer({ ok: true, status: 200, json: () => Promise.resolve(RIG_STATUS_UP) });  return Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId("rig-primary-action-r9")).toBeTruthy());
  });
});

describe("LaunchRecoveryModal — plan-before-mutation + the LOCK + honesty", () => {
  beforeEach(() => mockFetch.mockReset());
  afterEach(cleanup);

  it("fetches the read-only plan on open; resumable seats stay resume-original while a missing-token seat is awaiting-decision + BLOCKS restore-original", async () => {
    mockFetch.mockImplementation((rawUrl?: unknown) => {
      const url = typeof rawUrl === "string" ? rawUrl : String((rawUrl as { url?: string })?.url ?? "");
      if (url.includes("/launch-plan")) return jsonResponse(MIXED_PLAN);
      return jsonResponse({});
    });

    renderWithClient(<LaunchRecoveryModal rigId="rig1" rigName="openrig-delivery" open onOpenChange={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("launch-plan-table")).toBeTruthy());

    // Plan-before-action: the fetch hit the read-only launch-plan route.
    expect(mockFetch.mock.calls.some((c) => String(c[0]).includes("/launch-plan"))).toBe(true);

    // The LOCK: resumable seats stay resume-original (not repainted to fresh).
    expect(screen.getByTestId("plan-verdict-orch.advisor").textContent).toContain("resume-original");
    expect(screen.getByTestId("plan-verdict-dev2.driver").textContent).toContain("resume-original");
    // The missing-token seat is awaiting-decision (NOT fresh).
    expect(screen.getByTestId("plan-verdict-dev1.guard").textContent).toContain("awaiting-decision");
    expect(screen.getByTestId("plan-verdict-dev1.guard").textContent).not.toContain("fresh");

    // stale token is DISTINCT from missing (FR-6).
    expect(screen.getByTestId("plan-token-dev2.driver").textContent).toContain("stale");
    expect(screen.getByTestId("plan-token-dev1.guard").textContent).toContain("missing");

    // restore-original is BLOCKED (honesty contract) — the primary is disabled.
    expect(screen.getByTestId("launch-blocked-banner")).toBeTruthy();
    const execute = screen.getByTestId<HTMLButtonElement>("launch-execute");
    expect(execute.disabled).toBe(true);
    expect(execute.textContent).toContain("Resolve blockers to restore");

    // No restore mutation was issued while previewing (read-only).
    expect(mockFetch.mock.calls.some((c) => String(c[0]).endsWith("/up"))).toBe(false);
  });

  // OF-44: the plan now lists a seat removed since the snapshot (restoreStatus failed). Restore goes on with the other seats and
  // reports that one failed, so it must not take "Restore original" away and leave only Fresh for ALL seats.
  const planWith = (second: Record<string, unknown>) => ({
    ...MIXED_PLAN,
    nodes: [MIXED_PLAN.nodes[0], second],
  });
  async function openWith(plan: unknown) {
    mockFetch.mockImplementation((rawUrl?: unknown) => {
      const url = typeof rawUrl === "string" ? rawUrl : String((rawUrl as { url?: string })?.url ?? "");
      return jsonResponse(url.includes("/launch-plan") ? plan : {});
    });
    renderWithClient(<LaunchRecoveryModal rigId="rig1" rigName="openrig-delivery" open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("launch-plan-table")).toBeTruthy());
  }

  it("a seat restore reports failed (removed since the snapshot) is listed as will-fail and leaves Restore original available", async () => {
    await openWith(planWith({ logicalId: "dev.gone", intendedAction: "awaiting-decision", restoreStatus: "failed", tokenState: "present", freshRequired: false, reason: "Node dev.gone not found in rig" }));
    const execute = screen.getByTestId<HTMLButtonElement>("launch-execute");
    expect(execute.disabled).toBe(false);
    expect(execute.textContent).toContain("Restore original");
    expect(screen.queryByTestId("launch-blocked-banner")).toBeNull();
    expect(screen.getByTestId("plan-verdict-dev.gone").textContent).toContain("will fail");
    expect(screen.getByTestId("launch-will-fail-note").textContent).toContain("dev.gone");
    expect(screen.getByTestId("plan-verdict-orch.advisor").textContent).toContain("resume-original");
  });

  // a2 (z6 review F4): a seat restore would bring back by reattaching its adopted session (rig down left it running) is
  // labelled as the reattach, not as a resume; it starts nothing and does not block Restore original.
  it("a seat that would be reattached is labelled reattach and leaves Restore original available", async () => {
    await openWith(planWith({ logicalId: "dev.adopted", intendedAction: "resume-original", tokenState: "present", freshRequired: false, reattach: { sessionId: "s1", sessionName: "person-shell" }, reason: "reattaches its adopted session person-shell, which rig down left running; nothing is started" }));
    expect(screen.getByTestId("plan-verdict-dev.adopted").textContent).toBe("reattach");
    expect(screen.getByTestId("plan-verdict-orch.advisor").textContent).toContain("resume-original");
    const execute = screen.getByTestId<HTMLButtonElement>("launch-execute");
    expect(execute.disabled).toBe(false);
    expect(execute.textContent).toContain("Restore original");
  });

  // workspaces-o9o.116: the plan table's headers render as the TableHead primitive defines them, 12px label-md in the muted
  // header colour like every other table (Jim, 2026-11-17). They used to add text-[9px], and cn() dropped their muted colour.
  it("the plan table's headers are label-md in the muted header colour, with no size of their own", async () => {
    await openWith(MIXED_PLAN);
    const heads = screen.getByTestId("launch-plan-table").querySelectorAll("th");
    expect(heads.length).toBe(4);
    for (const th of heads) {
      const classes = th.className.split(/\s+/);
      expect(classes, th.textContent ?? "").toContain("text-label-md");
      expect(classes, th.textContent ?? "").toContain("text-foreground-muted");
      expect(classes.filter((c) => c.startsWith("text-[")), th.textContent ?? "").toEqual([]);
    }
  });

  // workspaces-o9o.112: a plan node carries `warning` (o9o.111): apply reports it for this seat while still starting it, today
  // when the seat's leases could not be read. `rig up --plan` prints it under the seat; the modal showed only the prompt or the
  // reason and dropped it. It is shown on that seat's row, beside its reason, and on no other row.
  it("a seat's plan warning (its leases could not be read) is shown on that seat's row, with its reason, and on no other", async () => {
    const warning = "Node dev.leased: its leases were not judged: the seat's leases could not be read: EACCES: permission denied";
    await openWith(planWith({ logicalId: "dev.leased", intendedAction: "fresh-primed", tokenState: "missing", freshRequired: true, reason: "no token recorded", warning }));
    const row = screen.getByTestId("plan-row-dev.leased");
    expect(row.textContent).toContain("no token recorded");
    expect(screen.getByTestId("plan-warning-dev.leased").textContent).toBe(`warning: ${warning}`);
    expect(screen.queryByTestId("plan-warning-orch.advisor")).toBeNull();
    expect(screen.getByTestId("plan-row-orch.advisor").textContent).not.toContain("warning");
  });

  // OF-62 (review B2): a damaged saved row makes restore refuse the WHOLE rig. The damaged seat's own status is `failed`
  // (which means "removed seat, the rest restore"), so the plan carries a rig-level restoreRefusal the modal must honour.
  const REFUSAL = { reason: "restore would refuse the whole rig and start no seat: its pre-restore snapshot cannot be taken because dev.damaged's saved row is damaged (package_refs is not JSON). Repair the row first.", seats: ["dev.damaged"] };
  it("a rig-level restoreRefusal keeps Execute disabled under restore-original, with the daemon's reason, though the other seats are resume-original", async () => {
    await openWith({ ...planWith({ logicalId: "dev.damaged", intendedAction: "awaiting-decision", restoreStatus: "failed", tokenState: "present", freshRequired: false }), restoreRefusal: REFUSAL });
    const execute = screen.getByTestId<HTMLButtonElement>("launch-execute");
    expect(execute.disabled).toBe(true);
    expect(execute.textContent).toContain("Restore refused");
    expect(screen.getByTestId("launch-refused-banner").textContent).toContain("package_refs is not JSON");
    expect(screen.getByTestId("plan-verdict-orch.advisor").textContent).toContain("resume-original");
    expect(screen.queryByTestId("launch-will-fail-note")).toBeNull();
  });

  it("the refusal holds under the fresh policy too (the pre-restore snapshot is taken either way)", async () => {
    mockFetch.mockImplementation((rawUrl?: unknown) => {
      const url = typeof rawUrl === "string" ? rawUrl : String((rawUrl as { url?: string })?.url ?? "");
      if (url.includes("/launch-plan")) return jsonResponse({ ...ALL_FRESH_PLAN, restoreRefusal: REFUSAL });
      return jsonResponse({});
    });
    renderWithClient(<LaunchRecoveryModal rigId="rig1" rigName="openrig-delivery" open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("launch-plan-table")).toBeTruthy());
    fireEvent.click(screen.getByTestId("launch-policy-fresh"));
    await waitFor(() => expect(screen.getByTestId("launch-refused-banner")).toBeTruthy());
    expect(screen.getByTestId<HTMLButtonElement>("launch-execute").disabled).toBe(true);
  });

  it("control: a removed seat with no restoreRefusal still leaves Restore original available", async () => {
    await openWith(planWith({ logicalId: "dev.gone", intendedAction: "awaiting-decision", restoreStatus: "failed", tokenState: "present", freshRequired: false }));
    expect(screen.getByTestId<HTMLButtonElement>("launch-execute").disabled).toBe(false);
    expect(screen.queryByTestId("launch-refused-banner")).toBeNull();
  });

  it("control: a seat that needs a decision (restoreStatus awaiting-decision) still blocks Restore original", async () => {
    await openWith(planWith({ logicalId: "dev1.guard", intendedAction: "awaiting-decision", restoreStatus: "awaiting-decision", tokenState: "missing", freshRequired: true }));
    expect(screen.getByTestId<HTMLButtonElement>("launch-execute").disabled).toBe(true);
    expect(screen.getByTestId("launch-blocked-banner")).toBeTruthy();
    expect(screen.queryByTestId("launch-will-fail-note")).toBeNull();
  });

  it("choosing fresh re-fetches the forecast, labels it identity-changing, enables execute, and posts freshLogicalIds to /up", async () => {
    mockFetch.mockImplementation((rawUrl?: unknown, init?: RequestInit) => {
      const url = typeof rawUrl === "string" ? rawUrl : String((rawUrl as { url?: string })?.url ?? "");
      if (url.includes("/launch-plan")) {
        const body = (init?.body ? JSON.parse(init.body as string) : {}) as { freshLogicalIds?: string[] };
        return jsonResponse(body.freshLogicalIds ? ALL_FRESH_PLAN : MIXED_PLAN);
      }
      if (url.endsWith("/up")) return jsonResponse({ status: "restored" });
      return jsonResponse({});
    });

    renderWithClient(<LaunchRecoveryModal rigId="rig1" rigName="openrig-delivery" open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("launch-plan-table")).toBeTruthy());

    // Switch to the fresh policy (explicit, labeled identity-changing choice).
    fireEvent.click(screen.getByTestId("launch-policy-fresh"));

    await waitFor(() => {
      const execute = screen.getByTestId<HTMLButtonElement>("launch-execute");
      expect(execute.disabled).toBe(false);
      expect(execute.textContent).toContain("Fresh-prime all seats");
    });

    // Execute → posts to /up with per-seat freshLogicalIds (never a global flip).
    fireEvent.click(screen.getByTestId("launch-execute"));
    await waitFor(() => {
      const upCall = mockFetch.mock.calls.find((c) => String(c[0]).endsWith("/up"));
      expect(upCall).toBeTruthy();
      if (!upCall) throw new Error("expected /up fetch call");
      const body = JSON.parse((upCall[1] as RequestInit).body as string) as { freshLogicalIds?: string[] };
      expect(body.freshLogicalIds).toEqual(["orch.advisor", "dev2.driver", "dev1.guard"]);
    });
  });
});

describe("KernelStatusCard — kernel-status not /healthz; consumes the kernel verdict", () => {
  beforeEach(() => mockFetch.mockReset());
  afterEach(cleanup);

  it("reads /api/kernel/status, renders a down kernel non-green, and NEVER calls /healthz", async () => {
    mockFetch.mockImplementation((rawUrl?: unknown) => {
      const url = typeof rawUrl === "string" ? rawUrl : String((rawUrl as { url?: string })?.url ?? "");
      if (url.includes("/api/kernel/status")) {
        return jsonResponse({
          kernel_state: "auth_blocked",
          agents: [{ session_name: "advisor.lead@kernel", runtime: "claude-code", startup_status: "pending" }],
          first_unready_since: null,
          variant: "rig.yaml",
          detail: "both runtimes unauthenticated",
        });
      }
      if (url.includes("/api/rigs/summary")) {
        return jsonResponse([{ id: "rig_kernel", name: "kernel", nodeCount: 1, latestSnapshotAt: null, latestSnapshotId: null }]);
      }
      return jsonResponse({});
    });

    renderWithClient(<KernelStatusCard />);

    await waitFor(() => {
      const card = screen.getByTestId("kernel-status-card");
      expect(card.getAttribute("data-status")).toBe("blocked");
    });
    // The verdict is rendered (non-green) and the source cites kernel_state (not /healthz).
    expect(screen.getByTestId("rig-status-src-rig_kernel").textContent).toContain("kernel-status.kernel_state=auth_blocked");
    // NEVER inferred from daemon /healthz.
    expect(mockFetch.mock.calls.some((c) => String(c[0]).includes("/healthz"))).toBe(false);
  });

  it("a 503 (tracker unavailable) renders unknown, never green", async () => {
    mockFetch.mockImplementation((rawUrl?: unknown) => {
      const url = typeof rawUrl === "string" ? rawUrl : String((rawUrl as { url?: string })?.url ?? "");
      if (url.includes("/api/kernel/status")) {
        return jsonResponse({ error: "kernel_boot_tracker_unavailable", message: "not wired" }, 503);
      }
      if (url.includes("/api/rigs/summary")) return jsonResponse([]);
      return jsonResponse({});
    });

    renderWithClient(<KernelStatusCard />);
    await waitFor(() => {
      const card = screen.getByTestId("kernel-status-card");
      expect(card.getAttribute("data-status")).toBe("unknown");
    });
  });
});

describe("mutations — no useStartRig regression; useLaunchRig carries policy", () => {
  beforeEach(() => mockFetch.mockReset());

  it("useStartRig still POSTs a BODYLESS /up (default restore behavior unchanged)", async () => {
    mockFetch.mockImplementation(() => jsonResponse({ status: "restored" }));
    const { result } = renderHook(() => useStartRig("rig1"), { wrapper: wrapper() });
    await act(async () => {
      await result.current.mutateAsync();
    });
    const upCall = mockFetch.mock.calls.find((c) => String(c[0]).endsWith("/up"));
    expect(upCall).toBeTruthy();
    if (!upCall) throw new Error("expected /up fetch call");
    const init = (upCall[1] ?? {}) as RequestInit;
    expect(init.method).toBe("POST");
    // The regression guard: useStartRig sends NO body.
    expect(init.body).toBeUndefined();
  });

  it("useLaunchRig POSTs /up WITH freshLogicalIds (the policy-carrying path, distinct from useStartRig)", async () => {
    mockFetch.mockImplementation(() => jsonResponse({ status: "restored" }));
    const { result } = renderHook(() => useLaunchRig("rig1"), { wrapper: wrapper() });
    await act(async () => {
      await result.current.mutateAsync(["a", "b"]);
    });
    const upCall = mockFetch.mock.calls.find((c) => String(c[0]).endsWith("/up"));
    expect(upCall).toBeTruthy();
    if (!upCall) throw new Error("expected /up fetch call");
    const init = (upCall[1] ?? {}) as RequestInit;
    const body = JSON.parse(init.body as string) as { freshLogicalIds?: string[] };
    expect(body.freshLogicalIds).toEqual(["a", "b"]);
  });
});
