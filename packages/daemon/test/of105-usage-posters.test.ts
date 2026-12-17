// OF-105: Pi's usage and charge posters respect the daemon's per-post limits.
// Overlapping refreshes must not start a second post loop; charges post in bounded chunks.
import { describe, it, expect } from "vitest";
import { RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";
import { instantOf } from "../src/domain/time-values.js";
import { OpenRouterChargeLookup } from "../src/adapters/pi-openrouter-charge.js";

const settleAll = async () => { for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const BASE = Date.UTC(2026, 9, 26, 10, 0, 0);

// ── 1. pi runner: one post loop in flight, a rerun flag for what arrived meanwhile ─────────────────────────────
const entry = (i: number) => ({
  type: "message", id: `e${String(i)}`, parentId: null, timestamp: new Date(BASE + 1000 + i).toISOString(),
  message: { role: "assistant", provider: "openrouter", model: "m-1", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 }, stopReason: "stop" },
});
const entries = (n: number) => Array.from({ length: n }, (_, i) => entry(i));
const HEADER = JSON.stringify({ type: "session", version: 3, id: "0197a2f0", timestamp: new Date(BASE).toISOString(), cwd: "/w" });

function gatedRunner() {
  const posts: string[][] = [];
  const releases: (() => void)[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const io: RunnerIo = {
    sendRpc: () => { return; }, mirrorLine: () => { return; }, mirrorAppend: () => { return; }, postActivity: () => { return; }, writeSidecar: () => { return; },
    sessionFileExists: () => true, clock: { now: () => instantOf(new Date(BASE)) }, readFirstLine: () => HEADER,
    postUsageFacts: async (payload) => {
      posts.push((payload as { facts: { entryId: string }[] }).facts.map((f) => f.entryId));
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => releases.push(resolve));
      inFlight -= 1;
      return true;
    },
  };
  const core = new RunnerCore(io, { sessionName: "devpi-a@rig", nodeId: "node-1", generation: "gen-2" }, { usageFacts: true, runtime: "pi" });
  core.start();
  core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", success: true, data: { sessionFile: "/s/f.jsonl", sessionId: "0197a2f0" } }));
  const refresh = async (list: unknown[]) => {
    core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-cursor-refresh", success: true, command: "get_entries", data: { entries: list, leafId: null } }));
    await settleAll();
  };
  const release = async () => { releases.shift()?.(); await settleAll(); };
  return { refresh, release, posts, maxInFlight: () => maxInFlight, waiting: () => releases.length };
}

describe("OF-105 pi runner: overlapping refreshes never post at the same time", () => {
  it("a refresh that arrives while a post is in flight posts nothing yet; once the post settles it sends only what is new", async () => {
    const r = gatedRunner();
    await r.refresh(entries(3));
    expect(r.posts).toEqual([["e0", "e1", "e2"]]);
    await r.refresh(entries(5)); // arrives while the first post is still in flight
    expect(r.posts).toEqual([["e0", "e1", "e2"]]); // base: a second post of e0..e4 is already out
    expect(r.waiting()).toBe(1);
    await r.release();
    await r.release();
    expect(r.posts).toEqual([["e0", "e1", "e2"], ["e3", "e4"]]); // the rerun: e0..e2 are settled, not sent twice
    expect(r.maxInFlight()).toBe(1);
  });

  it("control: no refresh arrived meanwhile, so no rerun is posted", async () => {
    const r = gatedRunner();
    await r.refresh(entries(3));
    await r.release();
    await settleAll();
    expect(r.posts).toEqual([["e0", "e1", "e2"]]);
  });

  it("three overlapping refreshes collapse into one rerun", async () => {
    const r = gatedRunner();
    await r.refresh(entries(2));
    await r.refresh(entries(3));
    await r.refresh(entries(4));
    await r.release();
    await r.release();
    await r.release();
    expect(r.posts).toEqual([["e0", "e1"], ["e2", "e3"]]);
    expect(r.maxInFlight()).toBe(1);
  });
});

// ── 3. charges poster: chunking pinned ─────────────────────────────────────────────────────────────────────────
describe("OF-105 charges poster: more than 5000 unposted outcomes post in chunks", () => {
  it("5001 unposted outcomes in one session post as 5000 + 1, in order, and each is posted once", async () => {
    const posted: string[][] = [];
    const l = new OpenRouterChargeLookup({
      fetchGeneration: () => Promise.resolve({ error: "network" }),
      postCharges: (_s, charges) => { posted.push(charges.map((c) => c.entryId)); return Promise.resolve(new Set(charges.map((c) => c.entryId))); },
      schedule: () => { return; },
    });
    // The pump keeps `unposted` to a handful, so the branch cannot be reached through enqueue(); seed the backlog.
    const unposted = Reflect.get(l, "unposted") as Map<string, unknown>;
    for (let i = 0; i < 5001; i += 1) {
      unposted.set(`s1\u0000e${String(i)}`, { piSessionId: "s1", posts: 0, charge: { entryId: `e${String(i)}`, generationId: `gen-${String(i)}`, status: "unavailable", totalCostUsd: null, upstreamInferenceCostUsd: null,
        cacheDiscountUsd: null, isByok: null, providerName: null, model: null, apiType: null, workspaceId: null, generationCreatedAt: null, credentialSource: "env", reason: "x" } });
    }
    await (Reflect.get(l, "flushAlone") as () => Promise<void>).call(l);
    expect(posted.map((p) => p.length)).toEqual([5000, 1]); // unchunked: one post of 5001 (the daemon answers 413)
    expect(posted.flat()).toEqual(Array.from({ length: 5001 }, (_, i) => `e${String(i)}`));
    expect(unposted.size).toBe(0);
  });
});
