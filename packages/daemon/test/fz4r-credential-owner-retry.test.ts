// workspaces-fz4r: single socket-owner inspection per attempt (no double lsof / false
// inspection-unavailable flip) and a bounded no-matching-socket retry budget that rides out
// delayed server accept() while failing closed for any unverified or foreign-owned peer.
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkedLsofOutput, connectionOwnership, localConnectionOwnership } from "../src/adapters/connection-ownership.js";
import {
  nextNoMatchingSocketRetryDelayMs,
  NO_MATCHING_SOCKET_INITIAL_DELAY_MS,
  NO_MATCHING_SOCKET_MAX_DELAY_MS,
  NO_MATCHING_SOCKET_RETRY_BUDGET_MS,
  remainingInspectionTimeoutMs,
} from "../src/domain/connection-ownership.js";
import { verifiedHomeFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";
import { must } from "./helpers/must.js";

const SEAT_CRED = "synthetic-fz4r-seat-credential";

afterEach(() => {
  vi.restoreAllMocks();
});

async function startPrivateListener(): Promise<{
  port: number;
  received: (string | undefined)[];
  close: () => Promise<void>;
}> {
  const received: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    const header = req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()];
    received.push(typeof header === "string" ? header : undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  return {
    port: address.port,
    received,
    close: () => new Promise<void>((resolve, reject) => { server.close((err) => { if (err) reject(err); else resolve(); }); }),
  };
}

/** Start a private listener that delays server-side socket visibility in lsof (simulating macOS accept() lag
 *  under event-loop starvation with zero busy-loop CPU load). */
async function startDelayedAcceptDarwinListener(acceptDelayMs: number, ownerUid = 501): Promise<{
  port: number;
  received: (string | undefined)[];
  lsofCalls: () => number;
  ownership: ReturnType<typeof connectionOwnership>;
  close: () => Promise<void>;
}> {
  const received: (string | undefined)[] = [];
  const acceptedPeers: Map<number, number> = new Map(); // clientPort -> serverFd
  const timers: Set<ReturnType<typeof setTimeout>> = new Set();
  let nextFd = 30;
  let calls = 0;

  const server = http.createServer((req, res) => {
    const header = req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()];
    received.push(typeof header === "string" ? header : undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  server.on("connection", (socket) => {
    const clientPort = socket.remotePort;
    if (!clientPort) return;
    const fd = nextFd++;
    const timer = setTimeout(() => {
      timers.delete(timer);
      acceptedPeers.set(clientPort, fd);
    }, acceptDelayMs);
    timer.unref();
    timers.add(timer);
    socket.once("close", () => {
      clearTimeout(timer);
      timers.delete(timer);
      acceptedPeers.delete(clientPort);
    });
  });

  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  const serverPort = address.port;

  const ownership = connectionOwnership({
    platform: "darwin",
    uid: () => ownerUid,
    readTable: () => "",
    inspectDarwin: (peer) => {
      calls++;
      // Real macOS lsof -nP -iTCP@<host>:<port> -sTCP:ESTABLISHED -Fpun output:
      // before accept(), only client sockets (or none) exist; after accept(), the server socket row appears.
      const lines: string[] = [];
      if (acceptedPeers.size > 0) {
        lines.push("p100", `u${String(ownerUid)}`);
        for (const [clientPort, fd] of acceptedPeers.entries()) {
          lines.push(`f${String(fd)}`, `n${peer.address}:${String(serverPort)}->127.0.0.1:${String(clientPort)}`);
        }
      }
      return lines.join("\n") + (lines.length > 0 ? "\n" : "");
    },
  });

  return {
    port: serverPort,
    received,
    lsofCalls: () => calls,
    ownership,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await new Promise<void>((resolve, reject) => { server.close((err) => { if (err) reject(err); else resolve(); }); });
    },
  };
}

describe("workspaces-fz4r: single socket inspection per attempt and bounded accept-lag retry", () => {
  it("verifies instead of failing with inspection-unavailable when a second inspection proves same-user ownership", async () => {
    const listener = await startPrivateListener();
    try {
      let ownedCalls = 0;
      let inspectCalls = 0;
      const ownership = {
        ownedByCurrentUser: () => {
          ownedCalls++;
          return false;
        },
        inspect: () => {
          inspectCalls++;
          return { ok: true as const };
        },
      };
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false);
      const res = await guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(listener.received).toEqual([SEAT_CRED]);
      expect(ownedCalls).toBe(1);
      expect(inspectCalls).toBe(1);
    } finally {
      await listener.close();
    }
  });

  it("inspects strictly once per attempt (never spawns lsof twice on a single attempt)", async () => {
    const listener = await startPrivateListener();
    try {
      let ownedCalls = 0;
      let inspectCalls = 0;
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          inspectCalls++;
          // First two inspections return empty (no server row yet); third inspection returns the matching server row.
          // If a mutant inspects twice on attempt 0, attempt 1 verifies on inspection 3 with ownedCalls=2 != 3, killing M6.
          if (inspectCalls <= 2) return "";
          return `p100\nu501\nf20\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      let lastClientPort = 0;
      const wrappedOwnership = {
        ownedByCurrentUser: (conn: Parameters<typeof ownership.ownedByCurrentUser>[0], timeoutMs?: number) => {
          ownedCalls++;
          lastClientPort = conn.local.port;
          return ownership.ownedByCurrentUser(conn, timeoutMs);
        },
        inspect: (conn: Parameters<typeof ownership.ownedByCurrentUser>[0], timeoutMs?: number) => {
          if (!ownership.inspect) throw new Error("Expected ownership.inspect");
          return ownership.inspect(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof ownership.ownedByCurrentUser>[0]) => ownership.lastInspection?.(conn),
      };
      const guarded = verifiedLocalFetch(fetch, wrappedOwnership, { isLocal: () => true }, false);
      const res = await guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(listener.received).toEqual([SEAT_CRED]);
      // Strictly 1 inspection per attempt: attempt 0 -> empty, attempt 1 -> empty, attempt 2 -> verified.
      expect(ownedCalls).toBe(3);
      expect(inspectCalls).toBe(3);
    } finally {
      await listener.close();
    }
  });

  it("caps each slow darwin lsof inspection at the remaining budget so total wait stays inside the budget (nit 2)", async () => {
    const listener = await startPrivateListener();
    const waitWord = new Int32Array(new SharedArrayBuffer(4));
    try {
      const seenTimeouts: (number | undefined)[] = [];
      const simulatedLsofLatencyMs = 900;
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (_peer, timeoutMs) => {
          seenTimeouts.push(timeoutMs);
          const effectiveTimeout = timeoutMs ?? 3_000;
          if (effectiveTimeout < simulatedLsofLatencyMs) {
            // Simulate spawnSync killing lsof at the capped remaining-budget timeout (zero CPU spin).
            Atomics.wait(waitWord, 0, 0, Math.max(1, effectiveTimeout));
            return checkedLsofOutput({
              status: null,
              stdout: "",
              stderr: "",
              error: Object.assign(new Error("lsof timed out"), { code: "ETIMEDOUT" }),
            });
          }
          Atomics.wait(waitWord, 0, 0, simulatedLsofLatencyMs);
          return "";
        },
      });
      const budgetMs = 3_000;
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, budgetMs);
      const started = Date.now();
      await expect(guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      })).rejects.toMatchObject({
        code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
      });
      const elapsed = Date.now() - started;
      expect(listener.received).toEqual([]);
      // Every inspection received an explicit remaining-budget cap <= budgetMs, shrinking strictly across retries.
      expect(seenTimeouts.length).toBeGreaterThanOrEqual(3);
      for (const t of seenTimeouts) {
        expect(typeof t).toBe("number");
        expect(must(t)).toBeGreaterThan(0);
        expect(must(t)).toBeLessThanOrEqual(budgetMs);
      }
      expect(must(seenTimeouts[seenTimeouts.length - 1])).toBeLessThan(simulatedLsofLatencyMs);
      // Total elapsed stays capped near the configured budget rather than overshooting.
      expect(elapsed).toBeLessThan(3_800);
    } finally {
      await listener.close();
    }
  }, 15_000);

  it("rides out a 250ms delayed server accept() (past the old 30ms budget) with one lsof call per attempt", async () => {
    const listener = await startDelayedAcceptDarwinListener(250);
    try {
      const guarded = verifiedLocalFetch(fetch, listener.ownership, { isLocal: () => true }, false);
      const res = await guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(listener.received).toEqual([SEAT_CRED]);
      // With exponential backoff (25, 50, 100, 200 -> 375ms), 250ms accept lag resolves in ~5 single-lsof attempts.
      expect(listener.lsofCalls()).toBeGreaterThanOrEqual(2);
      expect(listener.lsofCalls()).toBeLessThanOrEqual(8);
    } finally {
      await listener.close();
    }
  });

  it("rides out a 650ms delayed server accept() without busy-loop load", async () => {
    const listener = await startDelayedAcceptDarwinListener(650);
    try {
      const guarded = verifiedLocalFetch(fetch, listener.ownership, { isLocal: () => true }, false);
      const res = await guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(listener.received).toEqual([SEAT_CRED]);
      expect(listener.lsofCalls()).toBeLessThanOrEqual(10);
    } finally {
      await listener.close();
    }
  });

  it("fails closed once the bounded retry budget is exhausted for a daemon that never verifies (threat-line pin)", async () => {
    const listener = await startPrivateListener();
    try {
      let inspectCalls = 0;
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: () => {
          inspectCalls++;
          return "";
        },
      });
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, 3_000);
      const started = Date.now();
      await expect(guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      })).rejects.toMatchObject({
        code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
        reason: "no-matching-socket",
      });
      const elapsed = Date.now() - started;
      expect(listener.received).toEqual([]);
      // Budget is bounded (~3000ms for this explicit budget, never unbounded and never the old 30ms).
      expect(elapsed).toBeGreaterThanOrEqual(2500);
      expect(elapsed).toBeLessThan(4500);
      // One inspection per attempt (1 initial + bounded exponential retries).
      expect(inspectCalls).toBeGreaterThanOrEqual(6);
      expect(inspectCalls).toBeLessThanOrEqual(16);
    } finally {
      await listener.close();
    }
  }, 15_000);

  it("fails closed immediately with zero retries on foreign-UID or broken inspection results", async () => {
    const listener = await startPrivateListener();
    try {
      const cases: { label: string; reason: string; inspectDarwin: (peer: { address: string; port: number }) => string }[] = [
        {
          label: "uid-mismatch",
          reason: "uid-mismatch",
          inspectDarwin: (peer) => `p200\nu9999\nf20\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`,
        },
        // ambiguous-socket left this list in workspaces-d1og: it retries within the budget and still fails closed
        // (test/d1og-credential-owner-ambiguous.test.ts, including this same two-process lsof shape).
        {
          label: "inspection-stderr",
          reason: "inspection-stderr",
          inspectDarwin: () => checkedLsofOutput({ status: 0, stdout: "", stderr: "lsof: WARNING: denied\n" }),
        },
        {
          label: "inspection-nonzero",
          reason: "inspection-nonzero",
          inspectDarwin: () => checkedLsofOutput({ status: 1, stdout: "", stderr: "" }),
        },
        {
          label: "inspection-spawn-failed",
          reason: "inspection-spawn-failed",
          inspectDarwin: () => checkedLsofOutput({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) }),
        },
      ];

      let lastClientPort = 0;
      for (const c of cases) {
        let calls = 0;
        const inner = connectionOwnership({
          platform: "darwin",
          uid: () => 501,
          readTable: () => "",
          inspectDarwin: (peer) => {
            calls++;
            return c.inspectDarwin(peer);
          },
        });
        const ownership = {
          ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => {
            lastClientPort = conn.local.port;
            return inner.ownedByCurrentUser(conn);
          },
          inspect: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => {
            if (!inner.inspect) throw new Error("Expected inner.inspect");
            return inner.inspect(conn);
          },
          lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
        };
        const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false);
        await expect(guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
          method: "POST",
          headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
          body: "{}",
        })).rejects.toMatchObject({
          code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
          reason: c.reason,
        });
        // Strictly 1 inspection call and 0 retries for every non-no-matching-socket refusal.
        expect(calls, `${c.label} should inspect once with 0 retries`).toBe(1);
      }
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("preserves ownedByCurrentUser spy authority (mockReturnValue(false) still refuses without running inspect)", async () => {
    const listener = await startPrivateListener();
    const spy = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
    try {
      const guarded = verifiedLocalFetch();
      await expect(guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      })).rejects.toMatchObject({
        code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
        reason: "inspection-unavailable",
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(listener.received).toEqual([]);
    } finally {
      spy.mockRestore();
      await listener.close();
    }
  });

  it("cancels immediately when AbortSignal aborts during no-matching-socket backoff", async () => {
    const listener = await startPrivateListener();
    try {
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: () => "",
      });
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false);
      const controller = new AbortController();
      const abortTimer = setTimeout(() => { controller.abort(); }, 80);
      abortTimer.unref();
      const started = Date.now();
      await expect(guarded(`http://127.0.0.1:${String(listener.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
        signal: controller.signal,
      })).rejects.toMatchObject({ name: "AbortError" });
      clearTimeout(abortTimer);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("verifiedHomeFetch rides out a 250ms delayed accept on a non-loopback host and still refuses a foreign UID", async () => {
    const delayed = await startDelayedAcceptDarwinListener(250);
    try {
      const guarded = verifiedHomeFetch(fetch, delayed.ownership);
      const res = await guarded(`http://localhost.:${String(delayed.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(delayed.received).toEqual([SEAT_CRED]);
    } finally {
      await delayed.close();
    }

    const foreign = await startDelayedAcceptDarwinListener(0, 9999);
    try {
      const wrongUid = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => `p200\nu9999\nf20\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastPort)}\n`,
      });
      let lastPort = 0;
      const guarded = verifiedHomeFetch(fetch, {
        ownedByCurrentUser: (conn) => {
          lastPort = conn.local.port;
          return wrongUid.ownedByCurrentUser(conn);
        },
        lastInspection: (conn) => wrongUid.lastInspection?.(conn),
      });
      await expect(guarded(`http://localhost.:${String(foreign.port)}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      })).rejects.toMatchObject({
        code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
        reason: "uid-mismatch",
      });
      expect(foreign.received).toEqual([]);
    } finally {
      await foreign.close();
    }
  });

  it("computes pure bounded exponential backoff delays for transient ownership misses", () => {
    expect(NO_MATCHING_SOCKET_RETRY_BUDGET_MS).toBe(10_000);
    expect(NO_MATCHING_SOCKET_INITIAL_DELAY_MS).toBe(25);
    expect(NO_MATCHING_SOCKET_MAX_DELAY_MS).toBe(800);
    expect(nextNoMatchingSocketRetryDelayMs(0, 0)).toBe(25);
    expect(nextNoMatchingSocketRetryDelayMs(1, 25)).toBe(50);
    expect(nextNoMatchingSocketRetryDelayMs(2, 75)).toBe(100);
    expect(nextNoMatchingSocketRetryDelayMs(3, 175)).toBe(200);
    expect(nextNoMatchingSocketRetryDelayMs(4, 375)).toBe(400);
    expect(nextNoMatchingSocketRetryDelayMs(5, 775)).toBe(800);
    expect(nextNoMatchingSocketRetryDelayMs(6, 1_575)).toBe(800);
    expect(nextNoMatchingSocketRetryDelayMs(10, 9_850)).toBe(150);
    expect(nextNoMatchingSocketRetryDelayMs(11, 10_000)).toBeNull();
    expect(nextNoMatchingSocketRetryDelayMs(0, 10_001)).toBeNull();
    expect(remainingInspectionTimeoutMs(0)).toBe(10_000);
    expect(remainingInspectionTimeoutMs(9_400)).toBe(600);
    expect(remainingInspectionTimeoutMs(9_999.5)).toBe(1);
    expect(remainingInspectionTimeoutMs(10_000)).toBe(0);
    expect(remainingInspectionTimeoutMs(10_500)).toBe(0);
  });
});
