// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the UI's preview fetches carry no Authorization, even with a
// token a pairing left in localStorage. Replaces terminal-token-carry (whose terminalAuthHeaders rows went with missionControlAuth.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const TOKEN = "leftover-terminal-token-xyz";

beforeEach(() => {
  window.localStorage.setItem("openrig.terminalBearerToken", TOKEN);
});

afterEach(() => {
  window.localStorage.removeItem("openrig.terminalBearerToken");
  vi.restoreAllMocks();
});

function stubFetch(): { calls: { url: string; init?: RequestInit | undefined }[] } {
  const calls: { url: string; init?: RequestInit | undefined }[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify({ content: "test", lines: 1, ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
  });
  return { calls };
}

describe("UI preview fetches carry no token", () => {
  it("fetchNodePreview sends no Authorization", async () => {
    const { calls } = stubFetch();
    const { fetchNodePreview } = await import("../src/hooks/useNodePreview.js");
    await fetchNodePreview("rig-1", "dev.impl", 20);
    expect(calls.length).toBe(1);
    const call = calls[0];
    if (!call) throw new Error("expected fetch call");
    expect(call.url).toContain("/preview");
    expect(new Headers(call.init?.headers).has("authorization")).toBe(false);
  });

  it("fetchSessionPreview sends no Authorization", async () => {
    const { calls } = stubFetch();
    const { fetchSessionPreview } = await import("../src/hooks/useNodePreview.js");
    await fetchSessionPreview("dev-impl@test-rig", 20);
    expect(calls.length).toBe(1);
    const call = calls[0];
    if (!call) throw new Error("expected fetch call");
    expect(call.url).toContain("/preview");
    expect(new Headers(call.init?.headers).has("authorization")).toBe(false);
  });

  it("source guard: no UI source calls the removed cmux routes (open-cmux, cmux/launch, adapters/cmux)", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const srcDir = path.resolve(import.meta.dirname, "../src");
    const files = (fs.readdirSync(srcDir, { recursive: true }) as string[])
      .filter((f) => /\.(ts|tsx)$/.test(f));
    expect(files.length, "positive control: the walk saw the UI source tree").toBeGreaterThan(50);
    const offenders = files.filter((f) => /open-cmux|cmux\/launch|adapters\/cmux/.test(fs.readFileSync(path.join(srcDir, f), "utf-8")));
    expect(offenders).toEqual([]);
  });
});
