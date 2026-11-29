import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FilesWorkspace } from "../src/components/files/FilesWorkspace.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("shows the protected-path refusal when a user opens the runtime conversation folder", async () => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://fixture");
    if (url.pathname === "/api/files/roots") return Response.json({ roots: [{ name: "home", path: "/home/test" }] });
    if (url.pathname === "/api/files/list") {
      const path = url.searchParams.get("path");
      if (path === ".codex/sessions") return Response.json({ error: "path_protected", message: "protected" }, { status: 403 });
      const name = path === "" ? ".codex" : "sessions";
      return Response.json({ entries: [{ name, type: "dir" }] });
    }
    return new Response("unexpected", { status: 500 });
  });
  vi.stubGlobal("fetch", fetchSpy);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FilesWorkspace /></QueryClientProvider>);
  fireEvent.click(await screen.findByTestId("files-entry-.codex"));
  fireEvent.click(await screen.findByTestId("files-entry-.codex/sessions"));
  expect((await screen.findByTestId("files-list-error")).textContent).toContain("HTTP 403");
  expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("path=.codex%2Fsessions"))).toBe(true);
});
