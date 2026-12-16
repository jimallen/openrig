// User Settings v0 — System drawer Settings tab tests.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { createTestRouter } from "./helpers/test-router.js";
import { SettingsTab } from "../src/components/system/SettingsTab.js";

const mockFetch = vi.fn();

beforeEach(() => {
  globalThis.fetch = mockFetch;
  mockFetch.mockReset();
});

afterEach(() => { cleanup(); });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSettingsResponse() {
  return {
    settings: {
      "daemon.port": { value: 7433, source: "default", defaultValue: 7433 },
      "daemon.host": { value: "127.0.0.1", source: "default", defaultValue: "127.0.0.1" },
      "db.path": { value: "/Users/me/.openrig/openrig.sqlite", source: "default", defaultValue: "/Users/me/.openrig/openrig.sqlite" },
      "transcripts.enabled": { value: true, source: "default", defaultValue: true },
      "transcripts.path": { value: "/Users/me/.openrig/transcripts", source: "default", defaultValue: "/Users/me/.openrig/transcripts" },
      "workspace.root": { value: "/Users/me/.openrig/workspace", source: "default", defaultValue: "/Users/me/.openrig/workspace" },
      "workspace.slices_root": { value: "/Users/me/.openrig/workspace/missions", source: "default", defaultValue: "/Users/me/.openrig/workspace/missions" },
      "workspace.steering_path": { value: "/Users/me/.openrig/workspace/STEERING.md", source: "default", defaultValue: "/Users/me/.openrig/workspace/STEERING.md" },
      "workspace.specs_root": { value: "/Users/me/.openrig/workspace/specs", source: "default", defaultValue: "/Users/me/.openrig/workspace/specs" },
      "workspace.projects_root": { value: "/Users/me/.openrig/workspace/projects", source: "default", defaultValue: "/Users/me/.openrig/workspace/projects" },
      "workspace.catalog_path": { value: "/Users/me/.openrig/workspace/workspace.yaml", source: "default", defaultValue: "/Users/me/.openrig/workspace/workspace.yaml" },
      "files.allowlist": { value: "", source: "default", defaultValue: "" },
      "progress.scan_roots": { value: "ws:/Users/me/work", source: "env", defaultValue: "" },
    },
  };
}

describe("SettingsTab — User Settings v0", () => {
  it("renders workspace catalog settings with source badges", async () => {
    mockFetch.mockResolvedValue(jsonResponse(makeSettingsResponse()));
    render(createTestRouter({ component: () => <SettingsTab />, path: "/" }));

    await waitFor(() => { expect(screen.getByTestId("settings-tab")).toBeDefined(); });
    expect(screen.getByTestId("setting-workspace.root")).toBeDefined();
    expect(screen.getByTestId("setting-workspace.slices_root")).toBeDefined();
    expect(screen.getByTestId("setting-workspace.steering_path")).toBeDefined();
    expect(screen.getByTestId("setting-workspace.projects_root")).toBeDefined();
    expect(screen.getByTestId("setting-workspace.catalog_path")).toBeDefined();
    expect(screen.getByTestId("setting-files.allowlist")).toBeDefined();
    expect(screen.getByTestId("setting-progress.scan_roots")).toBeDefined();
    expect(screen.getByTestId("setting-daemon.port")).toBeDefined();
    expect(screen.getByTestId("setting-db.path")).toBeDefined();

    // Source badge surfaces the env-resolved row honestly.
    expect(screen.getByTestId("setting-progress.scan_roots").textContent).toContain("source: env");
    expect(screen.getByTestId("setting-workspace.root").textContent).toContain("source: default");
  });

  // workspaces-o9o.159: a daemon can omit a key (another version; the UI twin sent 3 of 13). The page crashed on the first
  // missing one ("Cannot read properties of undefined (reading 'value')"). Now that row says the daemon did not report it,
  // offers no Edit (there is nothing to edit against), and every other row renders as usual.
  it("a key the daemon does not report renders an honest row, not a crash, and the other rows render", async () => {
    const response = makeSettingsResponse();
    delete (response.settings as Record<string, unknown>)["workspace.catalog_path"];
    delete (response.settings as Record<string, unknown>)["daemon.host"];
    mockFetch.mockResolvedValue(jsonResponse(response));
    render(createTestRouter({ component: () => <SettingsTab />, path: "/" }));

    await waitFor(() => { expect(screen.getByTestId("settings-tab")).toBeDefined(); });
    for (const key of ["workspace.catalog_path", "daemon.host"]) {
      const row = screen.getByTestId(`setting-${key}`);
      expect(row.textContent, key).toContain("Not reported by this daemon");
      expect(screen.queryByTestId(`setting-${key}-edit`), key).toBeNull();
    }
    expect(screen.getByTestId("setting-workspace.root").textContent).toContain("source: default");
    expect(screen.getByTestId("setting-workspace.root-edit")).toBeDefined();
  });

  it("Edit + Save sends POST to /api/config/:key with the value", async () => {
    const toUrl = (u: RequestInfo | URL) => typeof u === "string" ? u : u instanceof URL ? u.toString() : u.url;
    const calls: { url: string; init?: RequestInit | undefined }[] = [];
    mockFetch.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = toUrl(url);
      calls.push({ url: urlStr, init });
      if (init?.method === "POST" && urlStr.includes("/api/config/workspace.slices_root")) {
        return Promise.resolve(jsonResponse({ ok: true, key: "workspace.slices_root", resolved: { value: "/custom/slices", source: "file", defaultValue: "" } }));
      }
      return Promise.resolve(jsonResponse(makeSettingsResponse()));
    });

    render(createTestRouter({ component: () => <SettingsTab />, path: "/" }));
    await waitFor(() => { expect(screen.getByTestId("setting-workspace.slices_root")).toBeDefined(); });

    fireEvent.click(screen.getByTestId("setting-workspace.slices_root-edit"));
    const input = screen.getByTestId<HTMLInputElement>("setting-workspace.slices_root-input");
    fireEvent.change(input, { target: { value: "/custom/slices" } });
    fireEvent.click(screen.getByTestId("setting-workspace.slices_root-save"));

    await waitFor(() => {
      expect(calls.some((c) =>
        c.url.includes("/api/config/workspace.slices_root")
        && c.init?.method === "POST"
        && (c.init.body as string).includes("/custom/slices")
      )).toBe(true);
    });
  });

  it("Reset button is hidden for default-source rows; visible for non-default", async () => {
    mockFetch.mockResolvedValue(jsonResponse(makeSettingsResponse()));
    render(createTestRouter({ component: () => <SettingsTab />, path: "/" }));
    await waitFor(() => { expect(screen.getByTestId("setting-workspace.root")).toBeDefined(); });

    // workspace.root is source=default → no reset
    expect(screen.queryByTestId("setting-workspace.root-reset")).toBeNull();
    // progress.scan_roots is source=env → reset visible (env still counts as overridden)
    expect(screen.queryByTestId("setting-progress.scan_roots-reset")).toBeDefined();
  });

  it("Init Workspace button POSTs to /api/config/init-workspace", async () => {
    let initCalled = false;
    mockFetch.mockImplementation((url: RequestInfo | URL) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (urlStr.includes("/api/config/init-workspace")) {
        initCalled = true;
        return Promise.resolve(jsonResponse({
          root: "/Users/me/.openrig/workspace",
          rootCreated: true,
          subdirs: [
            { name: "missions", path: "/x/missions", created: true },
            { name: "progress", path: "/x/progress", created: true },
            { name: "field-notes", path: "/x/field-notes", created: true },
            { name: "specs", path: "/x/specs", created: true },
          ],
          files: [],
          dryRun: false,
        }));
      }
      return Promise.resolve(jsonResponse(makeSettingsResponse()));
    });

    render(createTestRouter({ component: () => <SettingsTab />, path: "/" }));
    await waitFor(() => { expect(screen.getByTestId("settings-init-workspace")).toBeDefined(); });
    fireEvent.click(screen.getByTestId("settings-init-workspace"));

    await waitFor(() => { expect(initCalled).toBe(true); });
    await waitFor(() => { expect(screen.getByTestId("settings-init-result")).toBeDefined(); });
    expect(screen.getByTestId("settings-init-result").textContent).toContain("created 4 subdir");
  });

  it("renders a friendly error when the daemon route 503s", async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: "settings_unavailable" }, 503));
    render(createTestRouter({ component: () => <SettingsTab />, path: "/" }));
    await waitFor(() => { expect(screen.getByTestId("settings-error")).toBeDefined(); });
  });
});
