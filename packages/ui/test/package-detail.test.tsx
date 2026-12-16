import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import { createAppTestRouter } from "./helpers/test-router.js";
import { PackageDetail } from "../src/components/PackageDetail.js";
import type { PackageInfo, InstallSummary, JournalEntry } from "../src/hooks/usePackageDetail.js";

const MOCK_PACKAGE: PackageInfo = {
  id: "pkg-1",
  name: "acme-standards",
  version: "2.0.0",
  sourceKind: "local_path",
  sourceRef: "/packages/acme",
  manifestHash: "abc123",
  summary: "ACME engineering standards",
  createdAt: "2026-03-25 10:00:00",
};

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

// API returns newest-first (deterministic ordering by created_at DESC, rowid DESC)
const MOCK_INSTALLS: [InstallSummary, InstallSummary] = [
  {
    id: "inst-2",
    packageId: "pkg-1",
    targetRoot: "/repo-b",
    scope: "user",
    status: "rolled_back",
    riskTier: null,
    createdAt: "2026-03-25 12:00:00",
    appliedAt: "2026-03-25 12:01:00",
    rolledBackAt: "2026-03-25 13:00:00",
    appliedCount: 1,
    deferredCount: null,
  },
  {
    id: "inst-1",
    packageId: "pkg-1",
    targetRoot: "/repo-a",
    scope: "user",
    status: "applied",
    riskTier: null,
    createdAt: "2026-03-25 10:00:00",
    appliedAt: "2026-03-25 10:01:00",
    rolledBackAt: null,
    appliedCount: 3,
    deferredCount: null,
  },
];

const MOCK_JOURNAL: JournalEntry[] = [
  {
    id: "j-1",
    installId: "inst-1",
    seq: 1,
    action: "copy",
    exportType: "skill",
    classification: "safe_projection",
    targetPath: "/repo-a/.claude/skills/tool.md",
    status: "applied",
    createdAt: "2026-03-25 10:01:00",
  },
  {
    id: "j-2",
    installId: "inst-1",
    seq: 2,
    action: "copy",
    exportType: "guidance",
    classification: "managed_merge",
    targetPath: "/repo-a/CLAUDE.md",
    status: "applied",
    createdAt: "2026-03-25 10:01:01",
  },
];

let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockFetch(opts: {
  pkg?: PackageInfo;
  installs?: InstallSummary[];
  journal?: JournalEntry[];
  rollbackOk?: boolean;
}) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "POST" && typeof url === "string" && url.includes("/rollback")) {
      if (opts.rollbackOk) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
      }
      return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    }
    if (typeof url === "string" && url.includes("/journal")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(opts.journal ?? []) });
    }
    if (typeof url === "string" && url.includes("/installs")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(opts.installs ?? []) });
    }
    if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(opts.pkg ?? MOCK_PACKAGE) });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  });
}

function renderDetail() {
  return render(
    createAppTestRouter({
      routes: [
        { path: "/packages/$packageId", component: PackageDetail },
        { path: "/packages", component: () => <div data-testid="packages-page">Packages</div> },
      ],
      initialPath: "/packages/pkg-1",
    })
  );
}

describe("PackageDetail", () => {
  // Test 1: Renders package header
  it("renders package header", async () => {
    mockFetch({ pkg: MOCK_PACKAGE, installs: MOCK_INSTALLS });
    renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId("package-header")).toBeTruthy();
    });

    expect(screen.getByText("acme-standards (Legacy)")).toBeTruthy();
    expect(screen.getByText("v2.0.0")).toBeTruthy();
    expect(screen.getByTestId("package-source").textContent).toBe("/packages/acme");
  });

  // Test 2: Install history in reverse chronological order
  it("install history in reverse chronological order", async () => {
    mockFetch({ pkg: MOCK_PACKAGE, installs: MOCK_INSTALLS });
    renderDetail();

    await waitFor(() => {
      const rows = screen.getAllByTestId("install-row");
      expect(rows).toHaveLength(2);
    });

    const rows = screen.getAllByTestId("install-row");
    // inst-2 (2026-03-25 12:00:00) should appear before inst-1 (2026-03-25 10:00:00)
    expect(must(rows[0], "rows[0]").textContent).toContain("/repo-b");
    expect(must(rows[1], "rows[1]").textContent).toContain("/repo-a");
  });

  // Test 3: Status badges have correct colors
  it("status badges have correct colors", async () => {
    const threeInstalls: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied", createdAt: "2026-03-25 13:00:00" },
      { ...MOCK_INSTALLS[1], id: "inst-3", status: "rolled_back", createdAt: "2026-03-25 12:00:00" },
      { ...MOCK_INSTALLS[1], id: "inst-4", status: "failed", createdAt: "2026-03-25 11:00:00" },
    ];
    mockFetch({ pkg: MOCK_PACKAGE, installs: threeInstalls });
    renderDetail();

    await waitFor(() => {
      const badges = screen.getAllByTestId("install-status-badge");
      expect(badges).toHaveLength(3);
    });

    const badges = screen.getAllByTestId("install-status-badge");
    expect(must(badges[0], "badges[0]").className).toContain("bg-success");
    expect(must(badges[1], "badges[1]").className).toContain("bg-warning");
    // workspaces-o9o.115: the rolled-back label sits on the amber fill, so it takes the on-amber text colour, and the badge
    // keeps its size (a text colour merged into the same cn() call drops text-label-sm).
    const labels = screen.getAllByTestId("install-status-label");
    expect(must(labels[1], "labels[1]").className.split(/\s+/)).toContain("text-on-warning");
    expect(must(labels[0], "labels[0]").className.split(/\s+/)).not.toContain("text-on-warning");
    for (const badge of badges) expect(badge.className.split(/\s+/)).toContain("text-label-sm");
    expect(must(badges[2], "badges[2]").className).toContain("bg-destructive");
    // workspaces-o9o.117: APPLIED and FAILED sit on solid success and destructive fills and take their on-tone inks.
    expect(must(labels[0], "labels[0]").className.split(/\s+/)).toContain("text-on-success");
    expect(must(labels[2], "labels[2]").className.split(/\s+/)).toContain("text-on-tertiary");
  });

  // Test 4: Expand install shows journal entries
  it("expand install shows journal entries", async () => {
    mockFetch({ pkg: MOCK_PACKAGE, installs: MOCK_INSTALLS, journal: MOCK_JOURNAL });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(2);
    });

    // Click expand on the second row (inst-1, which has appliedCount: 3)
    const expandBtns = screen.getAllByTestId("expand-btn");
    act(() => { fireEvent.click(must(expandBtns[1], "expandBtns[1]")); });

    await waitFor(() => {
      expect(screen.getByTestId("journal-entries")).toBeTruthy();
    });

    const entries = screen.getAllByTestId("journal-entry");
    expect(entries).toHaveLength(2);
  });

  // Test 5: Rollback button opens confirmation dialog
  it("rollback button opens confirmation dialog", async () => {
    // inst-1 is "applied" — will appear second (older)
    mockFetch({ pkg: MOCK_PACKAGE, installs: MOCK_INSTALLS });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(2);
    });

    // The "applied" install is the second row (inst-1, older date)
    const rollbackBtns = screen.getAllByTestId("rollback-btn");
    expect(rollbackBtns.length).toBeGreaterThan(0);

    act(() => { fireEvent.click(must(rollbackBtns[0], "rollbackBtns[0]")); });

    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });
  });

  // Test 6: Rollback success updates status
  it("rollback success updates status", async () => {
    const appliedOnly: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied" },
    ];
    mockFetch({ pkg: MOCK_PACKAGE, installs: appliedOnly, rollbackOk: true });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    // Click rollback
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });

    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });

    // Confirm rollback
    act(() => { fireEvent.click(screen.getByTestId("rollback-confirm")); });

    // After mutation, the fetch mock is called again for installs (invalidation)
    // The mock will return the same data since it's a static mock,
    // but the mutation itself should have completed successfully
    await waitFor(() => {
      // Dialog should close
      expect(screen.queryByTestId("rollback-dialog")).toBeNull();
    });
  });

  // Test 7: Empty install history
  it("empty install history", async () => {
    mockFetch({ pkg: MOCK_PACKAGE, installs: [] });
    renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId("empty-installs")).toBeTruthy();
    });

    expect(screen.getByTestId("empty-installs").textContent).toContain("No installs yet");
  });

  // Test 8: Install row shows appliedCount and deferred placeholder
  it("install row shows appliedCount and deferred placeholder (deferredCount not yet persisted)", async () => {
    const installWithCounts: InstallSummary[] = [
      {
        ...MOCK_INSTALLS[0],
        appliedCount: 3,
        deferredCount: null,
      },
    ];
    mockFetch({ pkg: MOCK_PACKAGE, installs: installWithCounts });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    const appliedCount = screen.getByTestId("applied-count");
    expect(appliedCount.textContent).toContain("3");
    expect(appliedCount.textContent).toContain("applied");

    const deferredPlaceholder = screen.getByTestId("deferred-placeholder");
    expect(deferredPlaceholder.textContent).toContain("deferred");
  });

  // Test 9: Failed install history fetch shows error, not empty state (R2-M5)
  it("failed install history fetch shows error state, not false empty state", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("/installs")) {
        return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
      }
      if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MOCK_PACKAGE) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId("installs-error")).toBeTruthy();
    });

    expect(screen.getByTestId("installs-error").textContent).toContain("Failed to load install history");
    expect(screen.queryByTestId("empty-installs")).toBeNull();
  });

  // Test 10: Failed journal fetch shows error, not empty state (R2-M5)
  it("failed journal fetch shows error state, not false empty state", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("/journal")) {
        return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
      }
      if (typeof url === "string" && url.includes("/installs")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MOCK_INSTALLS) });
      }
      if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MOCK_PACKAGE) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(2);
    });

    // Expand the second row (inst-1, applied) to trigger journal fetch
    const expandBtns = screen.getAllByTestId("expand-btn");
    act(() => { fireEvent.click(must(expandBtns[1], "expandBtns[1]")); });

    await waitFor(() => {
      expect(screen.getByTestId("journal-error")).toBeTruthy();
    });

    expect(screen.getByTestId("journal-error").textContent).toContain("Failed to load journal");
  });

  // Test 11: Rollback failure shows error in dialog (R2-M6)
  it("rollback failure shows error in dialog, dialog stays open", async () => {
    const appliedOnly: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied" },
    ];
    mockFetch({ pkg: MOCK_PACKAGE, installs: appliedOnly, rollbackOk: false });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    // Open rollback dialog
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });

    // Confirm rollback (will fail with 500)
    act(() => { fireEvent.click(screen.getByTestId("rollback-confirm")); });

    // Dialog should stay open and show error
    await waitFor(() => {
      expect(screen.getByTestId("rollback-error")).toBeTruthy();
    });

    expect(screen.getByTestId("rollback-error").textContent).toContain("Rollback failed");
    // Dialog is still open
    expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
  });

  // Test 12: Rollback confirm button disabled during pending (R2-M6)
  it("rollback confirm button disabled during pending state", async () => {
    const appliedOnly: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied" },
    ];
    // Return a never-resolving promise so the mutation stays pending
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && typeof url === "string" && url.includes("/rollback")) {
        return new Promise(() => { /* noop */ }); // Never resolves
      }
      if (typeof url === "string" && url.includes("/installs")) {
        return { ok: true, status: 200, json: () => Promise.resolve(appliedOnly) };
      }
      if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
        return { ok: true, status: 200, json: () => Promise.resolve(MOCK_PACKAGE) };
      }
      return { ok: false, status: 404, json: () => Promise.resolve({}) };
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    // Open rollback dialog
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });

    // Confirm — enters pending state
    act(() => { fireEvent.click(screen.getByTestId("rollback-confirm")); });

    await waitFor(() => {
      const btn = screen.getByTestId("rollback-confirm");
      expect(btn.hasAttribute("disabled")).toBe(true);
      expect(btn.textContent).toContain("ROLLING BACK");
    });
  });

  // Test 13: Dialog non-dismissible during pending rollback (R2-M6 regression)
  it("dialog cannot be dismissed via Escape or overlay during pending rollback", async () => {
    const appliedOnly: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied" },
    ];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && typeof url === "string" && url.includes("/rollback")) {
        return new Promise(() => { /* noop */ }); // Never resolves — stays pending
      }
      if (typeof url === "string" && url.includes("/installs")) {
        return { ok: true, status: 200, json: () => Promise.resolve(appliedOnly) };
      }
      if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
        return { ok: true, status: 200, json: () => Promise.resolve(MOCK_PACKAGE) };
      }
      return { ok: false, status: 404, json: () => Promise.resolve({}) };
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    // Open dialog and confirm rollback to enter pending state
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });
    act(() => { fireEvent.click(screen.getByTestId("rollback-confirm")); });

    // Wait for pending state
    await waitFor(() => {
      expect(screen.getByTestId("rollback-confirm").hasAttribute("disabled")).toBe(true);
    });

    // Try Escape — dialog should remain open
    act(() => { fireEvent.keyDown(screen.getByTestId("rollback-dialog"), { key: "Escape" }); });
    expect(screen.getByTestId("rollback-dialog")).toBeTruthy();

    // Cancel button should be disabled during pending
    expect(screen.getByTestId("rollback-cancel").hasAttribute("disabled")).toBe(true);
  });

  // Test 14: Close-after-error clears stale error on reopen (R2-M6 regression)
  it("cancel after rollback error clears error on dialog reopen", async () => {
    const appliedOnly: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied" },
    ];
    mockFetch({ pkg: MOCK_PACKAGE, installs: appliedOnly, rollbackOk: false });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    // Open dialog and trigger failed rollback
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });
    act(() => { fireEvent.click(screen.getByTestId("rollback-confirm")); });

    // Wait for error
    await waitFor(() => {
      expect(screen.getByTestId("rollback-error")).toBeTruthy();
    });

    // Cancel to close
    act(() => { fireEvent.click(screen.getByTestId("rollback-cancel")); });
    await waitFor(() => {
      expect(screen.queryByTestId("rollback-dialog")).toBeNull();
    });

    // Reopen dialog — error should be cleared
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });

    expect(screen.queryByTestId("rollback-error")).toBeNull();
  });

  // Test 15: Rollback mutation invalidates journal cache (R2-M4)
  it("rollback mutation invalidates journal queries on success", async () => {
    const appliedOnly: InstallSummary[] = [
      { ...MOCK_INSTALLS[0], status: "applied" },
    ];
    // Track fetch calls to detect journal refetch
    let journalFetchCount = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && typeof url === "string" && url.includes("/rollback")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
      }
      if (typeof url === "string" && url.includes("/journal")) {
        journalFetchCount++;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MOCK_JOURNAL) });
      }
      if (typeof url === "string" && url.includes("/installs")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(appliedOnly) });
      }
      if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MOCK_PACKAGE) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getAllByTestId("install-row")).toHaveLength(1);
    });

    // Expand to trigger initial journal fetch
    act(() => { fireEvent.click(screen.getByTestId("expand-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("journal-entries")).toBeTruthy();
    });
    const countBeforeRollback = journalFetchCount;

    // Rollback
    act(() => { fireEvent.click(screen.getByTestId("rollback-btn")); });
    await waitFor(() => {
      expect(screen.getByTestId("rollback-dialog")).toBeTruthy();
    });
    act(() => { fireEvent.click(screen.getByTestId("rollback-confirm")); });

    // Wait for mutation to complete and invalidation to trigger refetch
    await waitFor(() => {
      expect(journalFetchCount).toBeGreaterThan(countBeforeRollback);
    });
  });

  // Test 16: HTTP 200 with JSON null package body renders install history without crashing
  it("renders install history safely when /api/packages/:id returns HTTP 200 with JSON null", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("/installs")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }
      if (typeof url === "string" && (/\/api\/packages\/[^/]+$/.exec(url))) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(null) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    renderDetail();

    await waitFor(() => {
      expect(screen.getByText("INSTALL HISTORY")).toBeTruthy();
    });

    expect(screen.queryByTestId("package-header")).toBeNull();
    expect(screen.getByTestId("empty-installs")).toBeTruthy();
  });
});
