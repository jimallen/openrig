// workspaces-ng4h: CLI DaemonClient end-to-end recovery for transient owner-scan misses
// (rig send / rig queue update path) and fail-closed refusal reporting how long it tried.
import http from "node:http";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { runProgram } from "../src/cli-error.js";
import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { checkedLsofOutput, connectionOwnership } from "../src/adapters/connection-ownership.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { must } from "./helpers/must.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function startListener(): Promise<{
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
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  return {
    port: address.port,
    received,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => { if (err) reject(err); else resolve(); })),
  };
}

describe("workspaces-ng4h: CLI DaemonClient owner-check recovery and bounded refusal", () => {
  it("recovers inside DaemonClient.post when the socket scanner transiently misses and times out before matching", async () => {
    const listener = await startListener();
    try {
      vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-ng4h-cli-secret");
      let calls = 0;
      let lastClientPort = 0;
      const inner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          calls++;
          if (calls === 1) return "";
          if (calls === 2) {
            return checkedLsofOutput({
              status: null,
              stdout: "",
              stderr: "",
              error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
            });
          }
          if (calls === 3) return "";
          return `p194\nu501\nf15\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      const ownership = {
        ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return inner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
      };
      const client = new DaemonClient(`http://localhost.:${String(listener.port)}`, {
        homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: listener.port },
        connectionOwnership: ownership,
      });
      const res = await client.post<{ ok: boolean }>("/api/queue/qitem-1/update", { state: "in-progress" });
      expect(res.status).toBe(200);
      expect(res.data).toEqual({ ok: true });
      expect(calls).toBe(4);
      expect(listener.received).toEqual(["synthetic-ng4h-cli-secret"]);
    } finally {
      await listener.close();
    }
  });

  it.each([true, false])("refuses cleanly with ERR_CREDENTIAL_OWNER_UNVERIFIED (never DaemonTimeoutError) and states how long it tried (json=%s)", async (json) => {
    const listener = await startListener();
    try {
      vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-ng4h-cli-secret");
      let calls = 0;
      const ownership = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: () => {
          calls++;
          return "";
        },
      });
      // Explicit short timeout (600ms) must cap the verification budget below timeoutMs so
      // ERR_CREDENTIAL_OWNER_UNVERIFIED fires cleanly instead of FetchTimeoutError/DaemonTimeoutError.
      const client = new DaemonClient(`http://localhost.:${String(listener.port)}`, {
        homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: listener.port },
        connectionOwnership: ownership,
        timeoutMs: 600,
      });
      const program = new Command().option("--json").action(async () => {
        await client.post("/api/queue/qitem-1/update", { state: "in-progress" });
      });
      const out: string[] = [];
      const err: string[] = [];
      const rc = await runProgram(program, ["node", "rig", ...(json ? ["--json"] : [])], {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        exit: () => { /* noop */ },
      });
      expect(rc).toBe(1);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(listener.received).toEqual([]);
      const combined = [...out, ...err].join(" ");
      expect(combined).not.toContain("synthetic-ng4h-cli-secret");
      expect(combined).toMatch(/tried \d+ attempts over \d+ms \(budget 480ms\)/);
      if (json) {
        const parsed = JSON.parse(must(out[0], "JSON stdout line")) as { error: { code: string; reason: string; message: string } };
        expect(parsed.error.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
        expect(parsed.error.reason).toBe("no-matching-socket");
        expect(parsed.error.message).toMatch(/tried \d+ attempts over \d+ms \(budget 480ms\)/);
      } else {
        expect(err.join(" ")).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
        expect(err.join(" ")).toContain("no-matching-socket");
      }
    } finally {
      await listener.close();
    }
  });

  it("refuses foreign UID immediately on attempt 0 inside DaemonClient.post", async () => {
    const listener = await startListener();
    try {
      vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-ng4h-cli-secret");
      let calls = 0;
      let lastClientPort = 0;
      const inner = connectionOwnership({
        platform: "darwin",
        uid: () => 501,
        readTable: () => "",
        inspectDarwin: (peer) => {
          calls++;
          return `p200\nu9999\nf15\nn${peer.address}:${String(peer.port)}->127.0.0.1:${String(lastClientPort)}\n`;
        },
      });
      const ownership = {
        ownedByCurrentUser: (conn: Parameters<typeof inner.ownedByCurrentUser>[0], timeoutMs?: number) => {
          lastClientPort = conn.local.port;
          return inner.ownedByCurrentUser(conn, timeoutMs);
        },
        lastInspection: (conn: Parameters<typeof inner.ownedByCurrentUser>[0]) => inner.lastInspection?.(conn),
      };
      const client = new DaemonClient(`http://localhost.:${String(listener.port)}`, {
        homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: listener.port },
        connectionOwnership: ownership,
      });
      let caught: unknown;
      try {
        await client.post("/api/transport/send", { text: "hello" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PeerUidUnverifiedError);
      if (!(caught instanceof PeerUidUnverifiedError)) throw new Error("expected PeerUidUnverifiedError");
      expect(caught.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      expect(caught.reason).toBe("uid-mismatch");
      expect(calls).toBe(1);
      expect(listener.received).toEqual([]);
    } finally {
      await listener.close();
    }
  });
});
