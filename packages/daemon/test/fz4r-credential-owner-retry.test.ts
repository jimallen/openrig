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
} from "../src/domain/connection-ownership.js";
import { verifiedHomeFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";

const SEAT_CRED = "synthetic-fz4r-seat-credential";

afterEach(() => {
  vi.restoreAllMocks();
});

async function startPrivateListener(): Promise<{
  port: number;
  received: Array<string | undefined>;
  close: () => Promise<void>;
}> {
  const received: Array<string | undefined> = [];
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
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

/** Start a private listener that delays server-side socket visibility in lsof (simulating macOS accept() lag
 *  under event-loop starvation with zero busy-loop CPU load). */
async function startDelayedAcceptDarwinListener(acceptDelayMs: number, ownerUid = 501): Promise<{
  port: number;
  received: Array<string | undefined>;
  lsofCalls: () => number;
  ownership: ReturnType<typeof connectionOwnership>;
  close: () => Promise<void>;
}> {
  const received: Array<string | undefined> = [];
  const acceptedPeers = new Map<number, number>(); // clientPort -> serverFd
  const timers = new Set<ReturnType<typeof setTimeout>>();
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
        lines.push("p100", `u${ownerUid}`);
        for (const [clientPort, fd] of acceptedPeers.entries()) {
          lines.push(`f${fd}`, `n${peer.address}:${serverPort}->127.0.0.1:${clientPort}`);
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
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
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
      const res = await guarded(`http://127.0.0.1:${listener.port}/api/send`, {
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
      let inspectCalls = 0;
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          inspectCalls++;
          // First attempt returns client-only / empty (no server row yet); second attempt returns matching server row.
          if (inspectCalls === 1) return "";
          return `p100\nu501\nf20\nn${peer.address}:${peer.port}->127.0.0.1:${lastClientPort}\n`;
        },
      });
      let lastClientPort = 0;
      const wrappedOwnership = {
        ownedByCurrentUser: (conn: Parameters<typeof ownership.ownedByCurrentUser>[0]) => {
          lastClientPort = conn.local.port;
          return ownership.ownedByCurrentUser(conn);
        },
        inspect: (conn: Parameters<typeof ownership.ownedByCurrentUser>[0]) => ownership.inspect!(conn),
        lastInspection: (conn: Parameters<typeof ownership.ownedByCurrentUser>[0]) => ownership.lastInspection?.(conn),
      };
      const guarded = verifiedLocalFetch(fetch, wrappedOwnership, { isLocal: () => true }, false);
      const res = await guarded(`http://127.0.0.1:${listener.port}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(listener.received).toEqual([SEAT_CRED]);
      // Exactly 2 lsof inspections total (1 on attempt 0 -> no-matching-socket, 1 on attempt 1 -> verified).
      // Base spawned lsof twice on attempt 0, flipping attempt 0 into false inspection-unavailable!
      expect(inspectCalls).toBe(2);
    } finally {
      await listener.close();
    }
  });

  it("rides out a 250ms delayed server accept() (past the old 30ms budget) with one lsof call per attempt", async () => {
    const listener = await startDelayedAcceptDarwinListener(250);
    try {
      const guarded = verifiedLocalFetch(fetch, listener.ownership, { isLocal: () => true }, false);
      const res = await guarded(`http://127.0.0.1:${listener.port}/api/send`, {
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
      const res = await guarded(`http://127.0.0.1:${listener.port}/api/send`, {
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
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false);
      const started = Date.now();
      await expect(guarded(`http://127.0.0.1:${listener.port}/api/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      })).rejects.toMatchObject({
        code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
        reason: "no-matching-socket",
      });
      const elapsed = Date.now() - started;
      expect(listener.received).toEqual([]);
      // Budget is bounded (~3000ms, never unbounded and never the old 30ms).
      expect(elapsed).toBeGreaterThanOrEqual(2500);
      expect(elapsed).toBeLessThan(4500);
      // One inspection per attempt (1 initial + ~11 retries = <= 14).
      expect(inspectCalls).toBeGreaterThanOrEqual(6);
      expect(inspectCalls).toBeLessThanOrEqual(16);
    } finally {
      await listener.close();
    }
  }, 15_000);

  it("fails closed immediately with zero retries on foreign-UID or broken inspection results", async () => {
    const listener = await startPrivateListener();
    try {
      const cases: Array<{ label: string; reason: string; inspectDarwin: (peer: { address: string; port: number }) => string }> = [
        {
          label: "uid-mismatch",
          reason: "uid-mismatch",
          inspectDarwin: (peer) => `p200\nu9999\nf20\nn${peer.address}:${peer.port}->127.0.0.1:${lastClientPort}\n`,
        },
        {
          label: "ambiguous-socket",
          reason: "ambiguous-socket",
          inspectDarwin: (peer) =>
            `p100\nu501\nf20\nn${peer.address}:${peer.port}->127.0.0.1:${lastClientPort}\n` +
            `p101\nu501\nf21\nn${peer.address}:${peer.port}->127.0.0.1:${lastClientPort}\n`,
        },
        {
          label: "inspection-stderr",
          reason: "inspection-stderr",
          inspectDarwin: () => checkedLsofOutput({ status: 0, stdout: "", stderr: "lsof: WARNING: denied\n" }),
        },
        {
          label: "inspection-timeout",
          reason: "inspection-timeout",
          inspectDarwin: () => checkedLsofOutput({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }),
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
          inspect: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.inspect!(conn),
          lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
        };
        const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false);
        await expect(guarded(`http://127.0.0.1:${listener.port}/api/send`, {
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
      await expect(guarded(`http://127.0.0.1:${listener.port}/api/send`, {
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
      const abortTimer = setTimeout(() => controller.abort(), 80);
      abortTimer.unref();
      const started = Date.now();
      await expect(guarded(`http://127.0.0.1:${listener.port}/api/send`, {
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
      const res = await guarded(`http://localhost.:${delayed.port}/api/send`, {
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
        inspectDarwin: (peer) => `p200\nu9999\nf20\nn${peer.address}:${peer.port}->127.0.0.1:${lastPort}\n`,
      });
      let lastPort = 0;
      const guarded = verifiedHomeFetch(fetch, {
        ownedByCurrentUser: (conn) => {
          lastPort = conn.local.port;
          return wrongUid.ownedByCurrentUser(conn);
        },
        lastInspection: (conn) => wrongUid.lastInspection?.(conn),
      });
      await expect(guarded(`http://localhost.:${foreign.port}/api/send`, {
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

  it("computes pure bounded exponential backoff delays for no-matching-socket", () => {
    expect(NO_MATCHING_SOCKET_RETRY_BUDGET_MS).toBe(3_000);
    expect(NO_MATCHING_SOCKET_INITIAL_DELAY_MS).toBe(25);
    expect(NO_MATCHING_SOCKET_MAX_DELAY_MS).toBe(400);
    expect(nextNoMatchingSocketRetryDelayMs(0, 0)).toBe(25);
    expect(nextNoMatchingSocketRetryDelayMs(1, 25)).toBe(50);
    expect(nextNoMatchingSocketRetryDelayMs(2, 75)).toBe(100);
    expect(nextNoMatchingSocketRetryDelayMs(3, 175)).toBe(200);
    expect(nextNoMatchingSocketRetryDelayMs(4, 375)).toBe(400);
    expect(nextNoMatchingSocketRetryDelayMs(5, 775)).toBe(400);
    expect(nextNoMatchingSocketRetryDelayMs(10, 2_850)).toBe(150);
    expect(nextNoMatchingSocketRetryDelayMs(11, 3_000)).toBeNull();
    expect(nextNoMatchingSocketRetryDelayMs(0, 3_001)).toBeNull();
  });
});
