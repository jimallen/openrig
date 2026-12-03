import React from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useNodePreview, useSessionPreview } from "../src/hooks/useNodePreview.js";

vi.mock("../src/hooks/useSettings.js", () => ({ useSettings: () => ({ data: undefined }) }));
afterEach(() => { cleanup(); focusManager.setFocused(undefined); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["node", "session"] as const)("%s preview stops polling and reports outside_tailnet after 403 (workspaces-06u5)", async (kind) => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  const fetcher = vi.fn(() => Promise.resolve(new Response('{}', { status: 403, headers: { 'content-type': 'application/json' } })));
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => kind === "node" ? useNodePreview({ rigId: "r", logicalId: "s" }) : useSessionPreview({ sessionName: "s@r" }), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  expect(result.current.data).toMatchObject({ unavailable: true, reason: "outside_tailnet" });
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  client.clear();
});

it("continues polling after a successful preview (control)", async () => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  const fetcher = vi.fn(() => Promise.resolve(new Response('{"content":"ok"}', { status: 200 })));
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  renderHook(() => useNodePreview({ rigId: "r", logicalId: "s" }), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(9_100); });
  expect(fetcher.mock.calls.length).toBeGreaterThan(1);
  client.clear();
});
