// workspaces-ng4h: bounded recovery for transient socket-ownership scan misses
// (no-matching-socket and inspection-timeout) on loaded hosts, with fail-closed
// timing diagnostics and immediate zero-retry refusal for foreign UIDs.
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkedLsofOutput, connectionOwnership } from "../src/adapters/connection-ownership.js";
import {
  DARWIN_LSOF_DEFAULT_TIMEOUT_MS,
  NO_MATCHING_SOCKET_RETRY_BUDGET_MS,
  OWNER_VERIFICATION_HTTP_HEADROOM_MS,
  OWNER_VERIFICATION_RETRY_BUDGET_MS,
  isTransientOwnershipReason,
  normalizeOwnershipRetryBudgetMs,
  ownerVerificationBudgetForClientTimeout,
  type WithheldReason,
} from "../src/domain/connection-ownership.js";
import { PeerUidUnverifiedError, verifiedHomeFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";
import { must } from "./helpers/must.js";

const SEAT_CRED = "synthetic-ng4h-seat-credential";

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
    close: () => new Promise<void>((resolve, reject) => server.close((err) => {
      if (err) reject(err);
      else resolve();
    })),
  };
}

function toProcHexIPv4(ip: string, port: number): string {
  const octets = ip.split(".").map((part) => Number(part));
  // Little-endian hex word matching /proc/net/tcp on x86_64/arm64 Linux.
  const addrHex = [must(octets[3]), must(octets[2]), must(octets[1]), must(octets[0])]
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join("");
  const portHex = port.toString(16).padStart(4, "0").toUpperCase();
  return `${addrHex}:${portHex}`;
}

describe("workspaces-ng4h: transient socket-owner scan recovery and bounded fail-closed diagnostics", () => {
  it("recovers within the bound when a fake darwin scanner misses N times with no-matching-socket then matches", async () => {
    const listener = await startPrivateListener();
    try {
      let calls = 0;
      let lastClientPort = 0;
      const inner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          calls++;
          // Miss 4 times (only client-side row visible while daemon hasn't called accept()), then match on attempt 5.
          if (calls <= 4) {
            return `p900\nu501\nf4\nn127.0.0.1:${String(lastClientPort)}->${peer.address}:${String(peer.port)}\n`;
          }
          return `p194\nu501\nf22\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      const ownership = {
        ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return inner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
      };
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, 2_000);
      const res = await guarded(`http://127.0.0.1:${String(listener.port)}/api/transport/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(calls).toBe(5);
      expect(listener.received).toEqual([SEAT_CRED]);
    } finally {
      await listener.close();
    }
  });

  it("recovers within the bound when a fake linux /proc/net/tcp scanner misses N times then matches", async () => {
    const listener = await startPrivateListener();
    try {
      let reads = 0;
      let lastClientPort = 0;
      const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
      const inner = connectionOwnership({
        platform: "linux",
        uid: () => 1000,
        readTable: (tablePath) => {
          if (tablePath === "/proc/net/tcp6") return header;
          reads++;
          if (reads <= 3) return header;
          const localHex = toProcHexIPv4("127.0.0.1", listener.port);
          const remoteHex = toProcHexIPv4("127.0.0.1", lastClientPort);
          return `${header}   0: ${localHex} ${remoteHex} 01 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0\n`;
        },
        inspectDarwin: () => "",
      });
      const ownership = {
        ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return inner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
      };
      const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, 2_000);
      const res = await guarded(`http://127.0.0.1:${String(listener.port)}/api/transport/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(reads).toBe(4);
      expect(listener.received).toEqual([SEAT_CRED]);
    } finally {
      await listener.close();
    }
  });

  it("recovers within the bound when transient inspection-timeout and no-matching-socket precede a verified match", async () => {
    const listener = await startPrivateListener();
    try {
      let calls = 0;
      let lastClientPort = 0;
      const inner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          calls++;
          if (calls === 1) {
            return checkedLsofOutput({
              status: null,
              stdout: "",
              stderr: "",
              error: Object.assign(new Error("lsof timed out"), { code: "ETIMEDOUT" }),
            });
          }
          if (calls === 2) return "";
          if (calls === 3) {
            return checkedLsofOutput({
              status: null,
              stdout: "",
              stderr: "",
              error: Object.assign(new Error("lsof timed out"), { code: "ETIMEDOUT" }),
            });
          }
          return `p194\nu501\nf22\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      const ownership = {
        ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return inner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
      };
      const guarded = verifiedHomeFetch(fetch, ownership, undefined, 2_000);
      const res = await guarded(`http://localhost.:${String(listener.port)}/api/transport/send`, {
        method: "POST",
        headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(calls).toBe(4);
      expect(listener.received).toEqual([SEAT_CRED]);
    } finally {
      await listener.close();
    }
  });

  const persistentTransientCases: {
    label: string;
    expectedReason: "no-matching-socket" | "inspection-timeout";
    inspectDarwin: () => string;
  }[] = [
    {
      label: "persistent no-matching-socket",
      expectedReason: "no-matching-socket",
      inspectDarwin: () => "",
    },
    {
      label: "persistent inspection-timeout",
      expectedReason: "inspection-timeout",
      inspectDarwin: () => checkedLsofOutput({
        status: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("lsof timed out"), { code: "ETIMEDOUT" }),
      }),
    },
  ];

  it.each(persistentTransientCases)("refuses after the bound on $label with ERR_CREDENTIAL_OWNER_UNVERIFIED and reports how long it tried", async ({ expectedReason, inspectDarwin }) => {
    const listener = await startPrivateListener();
    try {
      let calls = 0;
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: () => {
          calls++;
          return inspectDarwin();
        },
      });
      const budgetMs = 250;
      const guarded = verifiedHomeFetch(fetch, ownership, undefined, budgetMs);
      let caught: unknown;
      try {
        await guarded(`http://localhost.:${String(listener.port)}/api/transport/send`, {
          method: "POST",
          headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
          body: "{}",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PeerUidUnverifiedError);
      if (!(caught instanceof PeerUidUnverifiedError)) throw new Error("expected PeerUidUnverifiedError");
      expect(caught.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      expect(caught.reason).toBe(expectedReason);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(caught.attempts).toBe(calls);
      expect(caught.budgetMs).toBe(budgetMs);
      expect(typeof caught.elapsedMs).toBe("number");
      expect(must(caught.elapsedMs)).toBeGreaterThanOrEqual(budgetMs - 20);
      expect(caught.message).toMatch(new RegExp(`tried ${String(calls)} attempts over \\d+ms \\(budget ${String(budgetMs)}ms\\)`));
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("refuses foreign UID immediately (attempt 0 or mid-retry) and never retries non-transient failures (threat-line pin)", async () => {
    const listener = await startPrivateListener();
    try {
      let lastClientPort = 0;

      // 1. Foreign UID on attempt 0 -> 1 call, 0 retries, 0 requests delivered.
      let uidMismatchCalls = 0;
      const foreignInner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          uidMismatchCalls++;
          return `p200\nu9999\nf20\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      const foreignOwnership = {
        ownedByCurrentUser: (conn: Parameters<typeof foreignInner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return foreignInner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof foreignInner.ownedByCurrentUser>[0]) => foreignInner.lastInspection?.(conn),
      };
      let foreignErr: unknown;
      try {
        await verifiedLocalFetch(fetch, foreignOwnership, { isLocal: () => true }, false, undefined, 2_000)(
          `http://127.0.0.1:${String(listener.port)}/api/transport/send`,
          { method: "POST", headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED }, body: "{}" },
        );
      } catch (err) {
        foreignErr = err;
      }
      expect(foreignErr).toBeInstanceOf(PeerUidUnverifiedError);
      if (!(foreignErr instanceof PeerUidUnverifiedError)) throw new Error("expected PeerUidUnverifiedError");
      expect(foreignErr.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      expect(foreignErr.reason).toBe("uid-mismatch");
      expect(uidMismatchCalls).toBe(1);
      expect(foreignErr.attempts).toBe(1);
      expect(foreignErr.message).toMatch(/tried 1 attempt over \d+ms \(budget 2000ms\)/);

      // 2. Miss once (no-matching-socket), then foreign UID on attempt 1 -> stops IMMEDIATELY at 2 calls.
      let delayedMismatchCalls = 0;
      const delayedForeignInner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          delayedMismatchCalls++;
          if (delayedMismatchCalls === 1) return "";
          return `p200\nu9999\nf20\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      const delayedForeignOwnership = {
        ownedByCurrentUser: (conn: Parameters<typeof delayedForeignInner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return delayedForeignInner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof delayedForeignInner.ownedByCurrentUser>[0]) => delayedForeignInner.lastInspection?.(conn),
      };
      await expect(
        verifiedLocalFetch(fetch, delayedForeignOwnership, { isLocal: () => true }, false, undefined, 2_000)(
          `http://127.0.0.1:${String(listener.port)}/api/transport/send`,
          { method: "POST", headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED }, body: "{}" },
        ),
      ).rejects.toMatchObject({
        code: "ERR_CREDENTIAL_OWNER_UNVERIFIED",
        reason: "uid-mismatch",
        attempts: 2,
      });
      expect(delayedMismatchCalls).toBe(2);
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("enforces pure domain transient-reason allowlist, bounded budget normalization, and client timeout coordination", () => {
    expect(OWNER_VERIFICATION_RETRY_BUDGET_MS).toBe(10_000);
    expect(NO_MATCHING_SOCKET_RETRY_BUDGET_MS).toBe(10_000);
    expect(DARWIN_LSOF_DEFAULT_TIMEOUT_MS).toBe(5_000);
    expect(OWNER_VERIFICATION_HTTP_HEADROOM_MS).toBe(5_000);

    const transient: WithheldReason[] = ["no-matching-socket", "inspection-timeout", "ambiguous-socket"]; // ambiguous: workspaces-d1og
    const failImmediately: WithheldReason[] = [
      "uid-mismatch",
      "uid-unavailable",
      "inspection-stderr",
      "inspection-nonzero",
      "inspection-spawn-failed",
      "inspection-malformed",
      "inspection-unavailable",
      "socket-coordinates-missing",
      "cross-origin-redirect",
      "peer-proof-failed",
      "peer-proof-unknown-credential",
      "peer-proof-timeout", // workspaces-xzed4: retried by the caller on a new connection, never inside one verification
      "peer-proof-connection-lost",
    ];
    for (const reason of transient) expect(isTransientOwnershipReason(reason), reason).toBe(true);
    for (const reason of failImmediately) expect(isTransientOwnershipReason(reason), reason).toBe(false);

    expect(normalizeOwnershipRetryBudgetMs(undefined)).toBe(10_000);
    expect(normalizeOwnershipRetryBudgetMs(Number.POSITIVE_INFINITY)).toBe(10_000);
    expect(normalizeOwnershipRetryBudgetMs(Number.NaN)).toBe(10_000);
    expect(normalizeOwnershipRetryBudgetMs(999_999)).toBe(10_000);
    expect(normalizeOwnershipRetryBudgetMs(0)).toBe(1);
    expect(normalizeOwnershipRetryBudgetMs(-50)).toBe(1);
    expect(normalizeOwnershipRetryBudgetMs(250)).toBe(250);

    // Default DaemonClient (5s, caller did not specify timeout) expands outer timeout so owner verification gets full 10s.
    expect(ownerVerificationBudgetForClientTimeout(5_000, false)).toEqual({
      effectiveTimeoutMs: 15_000,
      verifyBudgetMs: 10_000,
    });
    // Explicit long timeout (e.g. rig send 45s) keeps 45s outer timeout and full 10s verify budget.
    expect(ownerVerificationBudgetForClientTimeout(45_000, true)).toEqual({
      effectiveTimeoutMs: 45_000,
      verifyBudgetMs: 10_000,
    });
    // Explicit short timeout never exceeds caller's timeout and leaves headroom so ERR_CREDENTIAL_OWNER_UNVERIFIED surfaces before FetchTimeoutError.
    expect(ownerVerificationBudgetForClientTimeout(1_000, true)).toEqual({
      effectiveTimeoutMs: 1_000,
      verifyBudgetMs: 800,
    });
    expect(ownerVerificationBudgetForClientTimeout(5_000, true)).toEqual({
      effectiveTimeoutMs: 5_000,
      verifyBudgetMs: 4_500,
    });
  });
});
