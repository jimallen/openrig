import { getEventListeners } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { DaemonClient } from "../src/client.js";
import { fetchWithTimeout } from "../src/fetch-with-timeout.js";
import { FETCH_HEADERS_TIMEOUT_MS, httpFetch } from "../src/http-fetch.js";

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
    url: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("workspaces-08q9: short and long budgets share one redirect behaviour", () => {
  it("unguided 302 follows to the target identically under short and long budgets", async () => {
    const seen: { path: string; connection: string | undefined }[] = [];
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
    const seen: { method: string | undefined; path: string; body: string }[] = [];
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
    const foreignHeaders: { auth: string | undefined; seat: string | undefined }[] = [];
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

  // workspaces-y98w (08q9 review nit L3): per-hop abort listeners on the caller's AbortSignal must be removed
  // once each hop's headers arrive and its body closes, so a multi-hop long-budget chain leaves 0 listeners.
  it("httpFetch removes every abort listener on the caller's signal after a multi-hop redirect chain (workspaces-y98w)", async () => {
    const hops = 5;
    const seen: string[] = [];
    const srv = await startServer((req, res) => {
      const urlPath = req.url ?? "";
      seen.push(urlPath);
      const match = /^\/hop\/(\d+)$/.exec(urlPath);
      const index = match ? Number(match[1]) : hops;
      if (index < hops) {
        res.writeHead(302, { location: `/hop/${String(index + 1)}` });
        res.end(`redirect ${String(index)}`);
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("landed");
      }
    });
    try {
      const controller = new AbortController();
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      const res = await httpFetch(`${srv.url}/hop/0`, { signal: controller.signal });
      expect([res.status, await res.text()]).toEqual([200, "landed"]);
      // Allow the final IncomingMessage 'close' event to fire its once-listener cleanup.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(seen).toEqual(["/hop/0", "/hop/1", "/hop/2", "/hop/3", "/hop/4", "/hop/5"]);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  // workspaces-y98w (08q9 review nit L5): a redirect loop on a long-budget DaemonClient request must fail
  // at the 20-hop cap (21 requests total) identically to the short-budget path, never looping past the cap.
  it("redirect loop rejects at the 20-hop cap under both short and long budgets (workspaces-y98w)", async () => {
    let hits = 0;
    const srv = await startServer((_req, res) => {
      hits += 1;
      // Stop redirecting after 30 hits so a mutant raising the cap fails fast instead of looping 1000 times.
      if (hits <= 30) {
        res.writeHead(302, { location: "/loop", "content-type": "application/json" });
        res.end('{"error":"loop"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"escaped":true}');
      }
    });
    try {
      const client = new DaemonClient(srv.url);

      hits = 0;
      await expect(client.get("/loop", { timeoutMs: SHORT_BUDGET_MS })).rejects.toThrow(/redirect refused/i);
      const shortHits = hits;

      hits = 0;
      await expect(client.get("/loop", { timeoutMs: LONG_BUDGET_MS })).rejects.toThrow(/redirect refused/i);
      const longHits = hits;

      expect(shortHits).toBe(21);
      expect(longHits).toBe(21);
    } finally {
      await srv.close();
    }
  });
});
