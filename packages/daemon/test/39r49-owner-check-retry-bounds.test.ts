// workspaces-39r49 batch A (L470 B2, L468 M6): the owner check's two bounds that no test observed.
// B2: the diagnostic listener lookup after a no-matching-socket expiry is bounded by its own 1 s timeout (workspaces-0xcq).
// M6: an abort while the check waits to retry clears that retry timer, so nothing of the aborted request stays scheduled.
// Listeners bind loopback (test-listen-loopback-census); loopback trust is off so the ownership port decides.
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeerUidUnverifiedError, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import type { ConnectionOwnership, ListenerObservation } from "../src/domain/connection-ownership.js";
import { SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";

/** The port a listening server bound, without a cast. */
function portOf(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server is not listening on a TCP port");
  return address.port;
}

const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => { r(undefined); }))));
});

async function daemon(): Promise<{ base: string; requests: number[] }> {
  const requests: number[] = [];
  const server = http.createServer((_req, res) => { requests.push(Date.now()); res.end("ok"); });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
  return { base: `http://127.0.0.1:${String(portOf(server))}`, requests };
}

/** A credentialed POST through the owner-checked fetch; resolves with what it rejected with, or null. */
async function post(base: string, ownership: ConnectionOwnership, budgetMs: number, signal?: AbortSignal): Promise<unknown> {
  const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, budgetMs);
  return guarded(`${base}/api/messages`, { method: "POST", headers: { [SEAT_CREDENTIAL_HEADER]: "probe" }, body: "{}", ...(signal ? { signal } : {}) })
    .then(() => null, (e: unknown) => e);
}

describe("39r49: the owner check's listener and retry bounds", () => {
  it("bounds the diagnostic listener lookup with its own 1000 ms timeout (L470 B2)", async () => {
    const d = await daemon();
    const timeouts: (number | undefined)[] = [];
    const ownership: ConnectionOwnership = {
      ownedByCurrentUser: () => false,
      inspect: () => ({ ok: false, reason: "no-matching-socket" }),
      listeners: (_peer: { address: string; port: number }, timeoutMs?: number): ListenerObservation => {
        timeouts.push(timeoutMs);
        return { kind: "observed", listeners: [] };
      },
    };
    expect(await post(d.base, ownership, 200)).toBeInstanceOf(PeerUidUnverifiedError);
    expect(timeouts).toEqual([1000]);
    expect(d.requests).toEqual([]);
  });

  it("clears the pending retry timer when the request is aborted while the check waits to retry (L468 M6)", async () => {
    const d = await daemon();
    const controller = new AbortController();
    let inspected = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let watching = false;
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const timer = realSetTimeout(fn, ms);
      if (watching) { retryTimer = timer; watching = false; }
      return timer;
    }));
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const ownership: ConnectionOwnership = {
      ownedByCurrentUser: () => false,
      inspect: () => {
        inspected++;
        // The first scan misses transiently, so the very next setTimeout is the check's retry timer.
        if (inspected === 1) { watching = true; setImmediate(() => { controller.abort(); }); }
        return { ok: false, reason: "no-matching-socket" };
      },
    };
    const outcome = await post(d.base, ownership, 5_000, controller.signal);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome instanceof Error ? outcome.name : null).toBe("AbortError");
    expect(inspected).toBe(1);
    expect(retryTimer).toBeDefined();
    expect(cleared).toHaveBeenCalledWith(retryTimer);
    expect(d.requests).toEqual([]);
  });
});
