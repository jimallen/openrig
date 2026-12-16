// @vitest-environment jsdom
//
// OPR.0.4.4.15 S15-5/6 — multi-host feed legs (unit tier; the DOM-level
// chips/filter/status walk is the QA browser proof per the ux-change
// standard).
//
// Load-bearing pins here: (1) NO-BEARER negative — every URL the attention
// hook touches is local-daemon-relative, no Authorization header, in BOTH
// modes; (2) zero-config wire parity — aggregation off keeps today's
// endpoint; (3) the SAME classifier path stamps hostId (no parallel remote
// card model).

import { describe, it, expect, afterEach, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAttentionItems } from "../src/hooks/useAttentionItems.js";
import { attentionItemToFeedCard } from "../src/lib/attention-feed.js";
import type { AttentionQueueItem } from "../src/hooks/useAttentionItems.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function item(qitemId: string, hostId?: string): AttentionQueueItem {
  return {
    qitemId,
    tsCreated: "2026-07-05T00:00:00.000Z",
    tsUpdated: "2026-07-05T00:00:00.000Z",
    sourceSession: "a@h",
    destinationSession: "human@host",
    state: "pending",
    priority: "urgent",
    tier: "human-gate",
    tags: null,
    blockedOn: null,
    handedOffTo: null,
    handedOffFrom: null,
    body: "b",
    ...(hostId !== undefined ? { hostId } : {}),
  };
}

describe("useAttentionItems — endpoint selection + the no-bearer negative (FR-1)", () => {
  it("zero-config (aggregated=false): today's endpoint, bare-array wire, hosts normalized empty; no bearer, local-relative URL only", async () => {
    const calls: { url: string; init?: RequestInit | undefined }[] = [];
    vi.stubGlobal("fetch", ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url, init });
      return Promise.resolve(new Response(JSON.stringify([item("q-1")]), { status: 200, headers: { "Content-Type": "application/json" } }));
    }));
    const { result } = renderHook(() => useAttentionItems(50, false), { wrapper });
    await waitFor(() => { expect(result.current.data).toBeDefined(); });
    expect(result.current.data).toEqual({ items: [item("q-1")], hosts: [] });
    expect(calls).toHaveLength(1);
    const firstCall = must(calls[0], "first fetch call");
    expect(firstCall.url).toBe("/api/queue/list?attention=1&limit=50"); // today's wire, byte-for-byte
    expect(firstCall.url.startsWith("/")).toBe(true); // local-daemon-relative — never a remote origin
    expect(firstCall.init?.headers).toBeUndefined(); // NO Authorization / bearer material in the browser
  });

  it("aggregated=true: polls the local aggregate endpoint (still relative, still bearer-free) and returns items + per-host statuses", async () => {
    const calls: { url: string; init?: RequestInit | undefined }[] = [];
    vi.stubGlobal("fetch", ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url, init });
      return Promise.resolve(new Response(
        JSON.stringify({
          items: [item("q-1", "local"), item("r-1", "vps-b")],
          hosts: [
            { hostId: "local", status: "ok" },
            { hostId: "vps-b", status: "ok" },
            { hostId: "vps-c", status: "unreachable", error: "ECONNREFUSED" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ));
    }));
    const { result } = renderHook(() => useAttentionItems(50, true), { wrapper });
    await waitFor(() => { expect(result.current.data).toBeDefined(); });
    const firstCall = must(calls[0], "first fetch call");
    const data = must(result.current.data, "attention items data");
    expect(firstCall.url).toBe("/api/queue/attention-aggregate");
    expect(firstCall.init?.headers).toBeUndefined();
    expect(data.items.map((i) => i.hostId)).toEqual(["local", "vps-b"]);
    expect(data.hosts).toHaveLength(3);
    expect(data.hosts[2]).toMatchObject({ hostId: "vps-c", status: "unreachable" });
  });
});

describe("attentionItemToFeedCard — origin rides the SAME classifier path (FR-3)", () => {
  it("stamps hostId on remote items; local/absent stays absent-or-local (zero-config card model unchanged)", () => {
    const remote = attentionItemToFeedCard(item("r-1", "vps-b"));
    expect(remote.hostId).toBe("vps-b");
    expect(remote.kind).toMatch(/action-required|approval/); // classified through the SAME path
    expect(remote.id).toBe("queue-attention-r-1"); // same id scheme — no parallel remote model
    const local = attentionItemToFeedCard(item("q-1"));
    expect(local.hostId).toBeUndefined();
    const explicit = attentionItemToFeedCard(item("q-2", "local"));
    expect(explicit.hostId).toBe("local");
  });
});
