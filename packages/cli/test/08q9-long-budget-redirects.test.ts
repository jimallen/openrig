import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { DaemonClient } from "../src/client.js";
import { fetchWithTimeout } from "../src/fetch-with-timeout.js";
import { FETCH_HEADERS_TIMEOUT_MS } from "../src/http-fetch.js";

const SHORT_BUDGET_MS = 5_000;
const LONG_BUDGET_MS = FETCH_HEADERS_TIMEOUT_MS + 1;

interface LocalServer {
  url: string;
  close: () => Promise<void>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<LocalServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a private loopback TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("workspaces-08q9: short and long budgets share one redirect behaviour", () => {
  it("unguided 302 follows to the target identically under short and long budgets", async () => {
    const seen: Array<{ path: string; connection: string | undefined }> = [];
    const srv = await startServer((req, res) => {
      seen.push({ path: req.url ?? "", connection: req.headers.connection });
      if (req.url === "/first") {
        res.writeHead(302, { location: "/next", "content-type": "application/json" });
        res.end('{"error":"redirect"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"reached":true}');
      }
    });
    try {
      const client = new DaemonClient(srv.url);
      const shortRes = await client.get("/first", { timeoutMs: SHORT_BUDGET_MS });
      const shortHits = seen.splice(0);
      const longRes = await client.get("/first", { timeoutMs: LONG_BUDGET_MS });
      const longHits = seen.splice(0);

      expect(shortRes).toEqual({ status: 200, data: { reached: true } });
      expect(longRes).toEqual(shortRes);
      expect(shortHits.map((h) => h.path)).toEqual(["/first", "/next"]);
      expect(longHits.map((h) => h.path)).toEqual(["/first", "/next"]);
      expect(longHits.every((h) => h.connection === "close")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it("guided 302 stops with its guidance and never hits Location under both short and long budgets", async () => {
    const seen: string[] = [];
    const srv = await startServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/first") {
        res.writeHead(302, { location: "/next", "content-type": "application/json" });
        res.end('{"error":"outside_tailnet","what_to_do":"Connect to the trusted tailnet."}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"reached":true}');
      }
    });
    try {
      const client = new DaemonClient(srv.url);
      const shortRes = await client.get("/first", { timeoutMs: SHORT_BUDGET_MS });
      const shortHits = seen.splice(0);
      const longRes = await client.get("/first", { timeoutMs: LONG_BUDGET_MS });
      const longHits = seen.splice(0);

      expect(shortRes).toEqual({
        status: 302,
        data: { error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." },
      });
      expect(longRes).toEqual(shortRes);
      expect(shortHits).toEqual(["/first"]);
      expect(longHits).toEqual(["/first"]);
    } finally {
      await srv.close();
    }
  });

  it("2-hop chain (unguided 302 -> guided 302 -> target) follows hop 1 and stops at hop 2 under both budgets", async () => {
    const seen: string[] = [];
    const srv = await startServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/hop1") {
        res.writeHead(302, { location: "/hop2", "content-type": "application/json" });
        res.end('{"error":"moved"}');
      } else if (req.url === "/hop2") {
        res.writeHead(302, { location: "/final", "content-type": "application/json" });
        res.end('{"error":"outside_tailnet","what_to_do":"Reconnect on tailnet."}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"final":true}');
      }
    });
    try {
      const client = new DaemonClient(srv.url);
      const shortRes = await client.get("/hop1", { timeoutMs: SHORT_BUDGET_MS });
      const shortHits = seen.splice(0);
      const longRes = await client.get("/hop1", { timeoutMs: LONG_BUDGET_MS });
      const longHits = seen.splice(0);

      expect(shortRes).toEqual({
        status: 302,
        data: { error: "outside_tailnet", what_to_do: "Reconnect on tailnet." },
      });
      expect(longRes).toEqual(shortRes);
      expect(shortHits).toEqual(["/hop1", "/hop2"]);
      expect(longHits).toEqual(["/hop1", "/hop2"]);
    } finally {
      await srv.close();
    }
  });

  it("POST -> 302 rewrites to GET and POST -> 307 preserves POST + body identically across budgets", async () => {
    const seen: Array<{ method: string | undefined; path: string; body: string }> = [];
    const srv = await startServer((req, res) => {
      void readBody(req).then((body) => {
        seen.push({ method: req.method, path: req.url ?? "", body });
        if (req.url === "/post-302") {
          res.writeHead(302, { location: "/done", "content-type": "application/json" });
          res.end("{}");
        } else if (req.url === "/post-307") {
          res.writeHead(307, { location: "/done", "content-type": "application/json" });
          res.end("{}");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ method: req.method, body }));
        }
      });
    });
    try {
      const client = new DaemonClient(srv.url);
      const short302 = await client.post("/post-302", { payload: 1 }, { timeoutMs: SHORT_BUDGET_MS });
      seen.length = 0;
      const long302 = await client.post("/post-302", { payload: 1 }, { timeoutMs: LONG_BUDGET_MS });
      expect(short302).toEqual({ status: 200, data: { method: "GET", body: "" } });
      expect(long302).toEqual(short302);

      seen.length = 0;
      const short307 = await client.post("/post-307", { payload: 2 }, { timeoutMs: SHORT_BUDGET_MS });
      seen.length = 0;
      const long307 = await client.post("/post-307", { payload: 2 }, { timeoutMs: LONG_BUDGET_MS });
      expect(short307).toEqual({ status: 200, data: { method: "POST", body: JSON.stringify({ payload: 2 }) } });
      expect(long307).toEqual(short307);
    } finally {
      await srv.close();
    }
  });

  it("DaemonClient with redirectPolicy: null follows unguided 302 under both short and long budgets", async () => {
    const seen: string[] = [];
    const srv = await startServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/first") {
        res.writeHead(302, { location: "/next", "content-type": "application/json" });
        res.end('{"error":"redirect"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      }
    });
    try {
      const client = new DaemonClient(srv.url, { redirectPolicy: null });
      const shortRes = await client.get("/first", { timeoutMs: SHORT_BUDGET_MS });
      const shortHits = seen.splice(0);
      const longRes = await client.get("/first", { timeoutMs: LONG_BUDGET_MS });
      const longHits = seen.splice(0);

      expect(shortRes).toEqual({ status: 200, data: { ok: true } });
      expect(longRes).toEqual(shortRes);
      expect(shortHits).toEqual(["/first", "/next"]);
      expect(longHits).toEqual(["/first", "/next"]);
    } finally {
      await srv.close();
    }
  });

  it("cross-origin unguided 302 strips credentials under both short and long budgets", async () => {
    const foreignHeaders: Array<{ auth: string | undefined; seat: string | undefined }> = [];
    const foreign = await startServer((req, res) => {
      foreignHeaders.push({
        auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        seat: typeof req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] === "string"
          ? String(req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()])
          : undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    const home = await startServer((_req, res) => {
      res.writeHead(302, { location: `${foreign.url}/land`, "content-type": "application/json" });
      res.end("{}");
    });
    try {
      vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", "synthetic-seat-cred");
      const client = new DaemonClient(home.url, {
        connectionOwnership: { ownedByCurrentUser: () => true },
      });
      const shortRes = await client.get("/start", {
        timeoutMs: SHORT_BUDGET_MS,
        headers: { authorization: "Bearer synthetic" },
      });
      const longRes = await client.get("/start", {
        timeoutMs: LONG_BUDGET_MS,
        headers: { authorization: "Bearer synthetic" },
      });
      expect(shortRes).toEqual({ status: 200, data: { ok: true } });
      expect(longRes).toEqual(shortRes);
      expect(foreignHeaders).toEqual([
        { auth: undefined, seat: undefined },
        { auth: undefined, seat: undefined },
      ]);
    } finally {
      await home.close();
      await foreign.close();
    }
  });

  it("fetchWithTimeout matches follow, manual, and error redirect modes across short and long budgets", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/go") {
        res.writeHead(302, { location: "/land" });
        res.end("moved");
      } else {
        res.writeHead(200);
        res.end("landed");
      }
    });
    try {
      const shortFollow = await fetchWithTimeout(globalThis.fetch, `${srv.url}/go`, {}, { timeoutMs: SHORT_BUDGET_MS, timeoutMessage: "t" });
      const longFollow = await fetchWithTimeout(globalThis.fetch, `${srv.url}/go`, {}, { timeoutMs: LONG_BUDGET_MS, timeoutMessage: "t" });
      expect([shortFollow.status, await shortFollow.text()]).toEqual([200, "landed"]);
      expect([longFollow.status, await longFollow.text()]).toEqual([200, "landed"]);

      const shortManual = await fetchWithTimeout(globalThis.fetch, `${srv.url}/go`, { redirect: "manual" }, { timeoutMs: SHORT_BUDGET_MS, timeoutMessage: "t" });
      const longManual = await fetchWithTimeout(globalThis.fetch, `${srv.url}/go`, { redirect: "manual" }, { timeoutMs: LONG_BUDGET_MS, timeoutMessage: "t" });
      expect(shortManual.status).toBe(302);
      expect(longManual.status).toBe(302);

      await expect(
        fetchWithTimeout(globalThis.fetch, `${srv.url}/go`, { redirect: "error" }, { timeoutMs: SHORT_BUDGET_MS, timeoutMessage: "t" }),
      ).rejects.toThrow(TypeError);
      await expect(
        fetchWithTimeout(globalThis.fetch, `${srv.url}/go`, { redirect: "error" }, { timeoutMs: LONG_BUDGET_MS, timeoutMessage: "t" }),
      ).rejects.toThrow(TypeError);
    } finally {
      await srv.close();
    }
  });
});
