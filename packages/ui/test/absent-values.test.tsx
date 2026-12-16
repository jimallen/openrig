// workspaces-oi4t.21.4: where a value can be absent, the page names the absence. Before the strict template rules these
// two printed the JavaScript word for it ("null") as if it were the value.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createAppTestRouter } from "./helpers/test-router.js";
import { LibraryReview } from "../src/components/LibraryReview.js";
import { ProjectTreeView } from "../src/components/project/ProjectTreeView.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const urlOf = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

describe("an absent value is named, never printed as null", () => {
  it("a context-pack file with a size and no token estimate reads '~? tokens'", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url === "/api/context-packs/library") {
        return json([{
          id: "context-pack:pack", kind: "context-pack", name: "pack", version: "1", purpose: "p", sourceType: "user_file",
          sourcePath: "/packs/pack", relativePath: "pack", updatedAt: "2026-05-04T00:00:00Z", manifestEstimatedTokens: null,
          derivedEstimatedTokens: 0, files: [{ path: "a.md", role: "r", summary: null, absolutePath: "/abs/a.md", bytes: 10, estimatedTokens: null }],
        }]);
      }
      return json({ id: "context-pack:pack", name: "pack", version: "1", bundleText: "body", bundleBytes: 4, estimatedTokens: 1, files: [], missingFiles: [] });
    }));
    render(createAppTestRouter({
      initialPath: "/specs/library/context-pack:pack",
      routes: [{ path: "/specs/library/context-pack:pack", component: () => <LibraryReview entryId="context-pack:pack" /> }],
    }));
    const row = await screen.findByTestId("lib-pack-file-a.md");
    expect(row.textContent).toContain("10B · ~? tokens");
  });

  it("mission discovery, while the settings are still loading, says the workspace root is not read yet", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url.includes("/api/config")) return new Promise<Response>(() => { /* noop */ });
      if (url.includes("/api/hosts")) return json({ ownName: "localhost", selected: "local", hosts: [] });
      if (url.includes("/api/files/roots")) return json({ roots: [{ name: "workspace", path: "/w" }] });
      if (url.includes("/api/slices")) return json({ slices: [], totalCount: 0, filter: "all" });
      return json([]);
    }));
    render(createAppTestRouter({ initialPath: "/", routes: [{ path: "/", component: () => <ProjectTreeView /> }] }));
    await waitFor(() => { expect(screen.getByTestId("project-discovery-degraded").getAttribute("title")).toContain("workspace.root (not read yet)"); });
  });
});
