// workspaces-d1og: an `ambiguous-socket` owner check is retried within the same bounded budget, because on Linux one read of
// /proc/net/tcp is several read() calls and the kernel resumes its walk by bucket and offset between them, so a socket table that
// changes mid-read can list the same established socket twice. The verdict is unchanged: only exactly one matching socket held
// by this user verifies, so the credential is never sent while the owner is unverified, and a socket that stays ambiguous for the
// whole budget fails closed with a message that says what to do. Deterministic fake socket tables; never the live daemon.
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionOwnership } from "../src/adapters/connection-ownership.js";
import { isTransientOwnershipReason, type WithheldReason } from "../src/domain/connection-ownership.js";
import { PeerUidUnverifiedError, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";
import { must } from "./helpers/must.js";

const SEAT_CRED = "synthetic-d1og-seat-credential";
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";

afterEach(() => {
  vi.restoreAllMocks();
});

async function startPrivateListener(): Promise<{ port: number; received: (string | undefined)[]; close: () => Promise<void> }> {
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

function procHexIPv4(ip: string, port: number): string {
  const octets = ip.split(".").map((part) => Number(part));
  const addr = [must(octets[3]), must(octets[2]), must(octets[1]), must(octets[0])].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join("");
  return `${addr}:${port.toString(16).padStart(4, "0").toUpperCase()}`;
}

/** One established /proc/net/tcp row for the daemon's side of the connection, held by `uid`. */
function serverRow(daemonPort: number, clientPort: number, uid: number, slot: number): string {
  return `  ${String(slot)}: ${procHexIPv4("127.0.0.1", daemonPort)} ${procHexIPv4("127.0.0.1", clientPort)} 01 00000000:00000000 00:00000000 00000000  ${String(uid)}        0 ${String(12_345 + slot)} 1 0000000000000000 100 0 0 10 0\n`;
}

/** A linux ownership whose /proc/net/tcp is `table(read, clientPort)`; it counts the reads of the IPv4 table. */
function fakeLinuxOwnership(table: (read: number, clientPort: number) => string) {
  const state = { reads: 0, clientPort: 0 };
  const inner = connectionOwnership({
    platform: "linux",
    uid: () => 1000,
    readTable: (path) => {
      if (path === "/proc/net/tcp6") return HEADER;
      state.reads++;
      return table(state.reads, state.clientPort);
    },
    inspectDarwin: () => "",
  });
  const ownership = {
    ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
      state.clientPort = conn.local.port;
      return inner.ownedByCurrentUser(conn, timeoutMs);
    },
    lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
  };
  return { ownership, state };
}

async function send(port: number, ownership: ReturnType<typeof fakeLinuxOwnership>["ownership"], budgetMs: number) {
  const guarded = verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, undefined, budgetMs);
  return guarded(`http://127.0.0.1:${String(port)}/api/transport/send`, {
    method: "POST",
    headers: { [SEAT_CREDENTIAL_HEADER]: SEAT_CRED },
    body: "{}",
  });
}

describe("workspaces-d1og: an ambiguous socket-owner check is retried within the budget and still fails closed", () => {
  it("recovers when one read lists the daemon's socket twice (the table changed mid-read) and the next lists it once", async () => {
    const listener = await startPrivateListener();
    try {
      const { ownership, state } = fakeLinuxOwnership((read, client) =>
        read === 1
          ? HEADER + serverRow(listener.port, client, 1000, 0) + serverRow(listener.port, client, 1000, 1)
          : HEADER + serverRow(listener.port, client, 1000, 0));
      const res = await send(listener.port, ownership, 2_000);
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect(state.reads).toBe(2);
      expect(listener.received).toEqual([SEAT_CRED]);
    } finally {
      await listener.close();
    }
  });

  it("a socket listed twice for the whole budget fails closed: nothing sent, retried, and the message says what to do", async () => {
    const listener = await startPrivateListener();
    try {
      const { ownership, state } = fakeLinuxOwnership((_read, client) =>
        HEADER + serverRow(listener.port, client, 1000, 0) + serverRow(listener.port, client, 1000, 1));
      const error = await send(listener.port, ownership, 300).then(
        () => { throw new Error("expected the send to be refused"); },
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(PeerUidUnverifiedError);
      const refused = error as PeerUidUnverifiedError;
      expect(refused.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      expect(refused.reason).toBe("ambiguous-socket");
      expect(refused.attempts).toBeGreaterThan(1);
      expect(state.reads).toBe(refused.attempts);
      expect(refused.budgetMs).toBe(300);
      expect(refused.message).toContain("matched more than one socket on every check");
      expect(refused.message).toContain("then repeat the command");
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("duplicate rows where one is not this user's never verify, however long it retries (nothing widened)", async () => {
    const listener = await startPrivateListener();
    try {
      const { ownership } = fakeLinuxOwnership((_read, client) =>
        HEADER + serverRow(listener.port, client, 1000, 0) + serverRow(listener.port, client, 0, 1));
      const error = await send(listener.port, ownership, 300).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(PeerUidUnverifiedError);
      expect((error as PeerUidUnverifiedError).reason).toBe("ambiguous-socket");
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("on macOS, a socket lsof lists under two processes for the whole budget fails closed after retrying (fz4r's shape)", async () => {
    const listener = await startPrivateListener();
    try {
      let calls = 0;
      let clientPort = 0;
      const inner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          calls++;
          return `p100\nu501\nf20\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(clientPort)}\n`
            + `p101\nu501\nf21\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(clientPort)}\n`;
        },
      });
      const ownership = {
        ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          clientPort = conn.local.port;
          return inner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
      };
      const error = await send(listener.port, ownership, 300).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(PeerUidUnverifiedError);
      expect((error as PeerUidUnverifiedError).reason).toBe("ambiguous-socket");
      expect(calls).toBeGreaterThan(1);
      expect(calls).toBe((error as PeerUidUnverifiedError).attempts);
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it("ambiguous-socket joins the transient reasons; a foreign uid and every broken inspection still refuse at once", () => {
    expect(isTransientOwnershipReason("ambiguous-socket")).toBe(true);
    const immediate: WithheldReason[] = ["uid-mismatch", "uid-unavailable", "inspection-stderr", "inspection-nonzero",
      "inspection-spawn-failed", "inspection-malformed", "inspection-unavailable", "socket-coordinates-missing", "cross-origin-redirect",
      "peer-proof-failed", "peer-proof-unknown-credential", "peer-proof-timeout", "peer-proof-connection-lost"];
    for (const reason of immediate) expect(isTransientOwnershipReason(reason), reason).toBe(false);
  });
});
