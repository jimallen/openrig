import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { DaemonClient, DaemonConnectionError, formatDaemonHostForUrl } from "../src/client.js";
import { NO_HOME_DAEMON_URL } from "../src/home-daemon-address.js";
import { must } from "./helpers/must.js";

// Lightweight test server that echoes request info as JSON
function createEchoServer(): { server: http.Server; port: number; close: () => Promise<void> } {
  const server = http.createServer((req, res) => {
    const url = new URL(must(req.url, "req.url"), `http://localhost`);

    // POST /api/conflict -> 409 (for non-2xx test)
    if (req.method === "POST" && url.pathname === "/api/conflict") {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "already exists" }));
      return;
    }

    // GET /api/rigs/:id/spec -> text/yaml (for getText test)
    if (req.method === "GET" && url.pathname.endsWith("/spec")) {
      res.writeHead(200, { "Content-Type": "text/yaml" });
      res.end("schema_version: 1\nname: test-rig\n");
      return;
    }

    // POST /api/echo-raw -> echoes content-type and raw body (for postText test)
    if (req.method === "POST" && url.pathname === "/api/echo-raw") {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ contentType: req.headers["content-type"], body }));
      });
      return;
    }

    // Collect body for POST
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        method: req.method,
        path: url.pathname,
        body: body || null,
      }));
    });
  });

  return {
    server,
    port: 0,
    close: () => new Promise<void>((resolve) => server.close(() => { resolve(); })),
  };
}

describe("DaemonClient", () => {
  let echoServer: ReturnType<typeof createEchoServer>;
  let baseUrl: string;

  beforeAll(async () => {
    echoServer = createEchoServer();
    await new Promise<void>((resolve) => {
      echoServer.server.listen(0, "127.0.0.1", () => {
        const addr = echoServer.server.address();
        if (addr && typeof addr === "object") {
          echoServer.port = addr.port;
          baseUrl = `http://localhost:${String(addr.port)}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await echoServer.close();
  });

  // Test 1: Client constructs correct URLs from base
  it("constructs correct URLs from base", () => {
    const client = new DaemonClient("http://localhost:9999");
    expect(client.baseUrl).toBe("http://localhost:9999");
  });

  // Issue #425: bare IPv6 literals must bracket for URL hosts.
  it("formatDaemonHostForUrl brackets bare IPv6 literals only", () => {
    expect(formatDaemonHostForUrl("::1")).toBe("[::1]");
    expect(formatDaemonHostForUrl("2001:db8::1")).toBe("[2001:db8::1]");
    expect(formatDaemonHostForUrl("[::1]")).toBe("[::1]");
    expect(formatDaemonHostForUrl("127.0.0.1")).toBe("127.0.0.1");
    expect(formatDaemonHostForUrl("localhost")).toBe("localhost");
    expect(formatDaemonHostForUrl("daemon.internal")).toBe("daemon.internal");
  });

  // Issue #425 end-to-end at the URL layer: native fetch rejects unbracketed
  // http://::1:port before contacting anyone, so assert the helper-built
  // URL parses with the right host (a live socket is covered by repo CI).
  it("builds a parseable URL from an IPv6 host", () => {
    const built = `http://${formatDaemonHostForUrl("::1")}:7433`;
    expect(() => new URL("http://::1:7433")).toThrow();
    expect(new URL(built).hostname).toBe("[::1]");
    expect(new URL(built).port).toBe("7433");
  });

  // Test 2: Client GET returns { status, data } with parsed JSON
  it("GET returns { status, data } with parsed JSON", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.get("/api/rigs");

    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      method: "GET",
      path: "/api/rigs",
      body: null,
    });
  });

  // Test 3: Client POST sends body, returns { status, data }
  it("POST sends body and returns { status, data }", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.post("/api/rigs", { name: "test-rig" });

    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      method: "POST",
      path: "/api/rigs",
      body: JSON.stringify({ name: "test-rig" }),
    });
  });

  it("preserves body and content-type behavior for empty and JSON requests", async () => {
    const client = new DaemonClient(baseUrl);
    expect((await client.post("/api/echo-raw")).data).toEqual({ body: "" });
    expect((await client.post("/api/echo-raw", null)).data).toEqual({
      contentType: "application/json",
      body: "null",
    });
    expect(JSON.parse((await client.postExpectText("/api/echo-raw")).data)).toEqual({ body: "" });
    expect((await client.put("/api/rigs")).data).toEqual({ method: "PUT", path: "/api/rigs", body: null });
    expect((await client.delete("/api/rigs")).data).toEqual({ method: "DELETE", path: "/api/rigs", body: null });
  });

  // Test 4: Client handles connection refused -> throws DaemonConnectionError
  it("connection refused throws DaemonConnectionError", async () => {
    const client = new DaemonClient("http://localhost:1");
    await expect(client.get("/api/rigs")).rejects.toThrow(DaemonConnectionError);
  });

  it("bounded timeout throws DaemonConnectionError instead of hanging forever", async () => {
    const neverFetch: typeof fetch = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"));
      }, { once: true });
    }));
    const client = new DaemonClient("http://localhost:9999", { fetchImpl: neverFetch, timeoutMs: 20 });

    await expect(client.get("/api/rigs")).rejects.toThrow(DaemonConnectionError);
    await expect(client.get("/api/rigs")).rejects.toThrow(/timed out/i);
  });

  it("per-request timeout override can extend a long-running call", async () => {
    const delayedFetch: typeof fetch = ((url: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        resolve(new Response(JSON.stringify({ ok: true, url: urlStr }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      }, 40);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"));
      }, { once: true });
    }));
    const client = new DaemonClient("http://localhost:9999", { fetchImpl: delayedFetch, timeoutMs: 20 });

    await expect(client.get("/api/rigs")).rejects.toThrow(/timed out/i);

    const res = await client.get<{ ok: boolean; url: string }>("/api/rigs", { timeoutMs: 100 });
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(res.data.url).toContain("/api/rigs");
  });

  // Test 5: Client uses OPENRIG_URL env, falls back to http://127.0.0.1:7433
  // workspaces-o9o.181: the fallback half used to expect 127.0.0.1:7433 here. This runs in the hermetic fixture home, which is not
  // the default home, and a non-default home that names no daemon no longer falls back to the built-in address (that is how a
  // probe with a temporary OPENRIG_HOME reached the live daemon). The default home's fallback is pinned in home-daemon-address.test.ts.
  it("uses OPENRIG_URL env when set; a non-default home naming no daemon gets the no-daemon address, never 127.0.0.1:7433", () => {
    // Default (no env)
    const saved = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"];
    const defaultClient = new DaemonClient();
    expect(defaultClient.baseUrl).toBe(NO_HOME_DAEMON_URL);
    expect(defaultClient.baseUrl).not.toContain("127.0.0.1:7433");

    // With env
    process.env["OPENRIG_URL"] = "http://custom:9000";
    const envClient = new DaemonClient();
    expect(envClient.baseUrl).toBe("http://custom:9000");

    // Cleanup
    if (saved !== undefined) {
      process.env["OPENRIG_URL"] = saved;
    } else {
      delete process.env["OPENRIG_URL"];
    }
  });

  // Test 6: CLI --version prints version string
  it("CLI --version prints version string", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const path = await import("node:path");

    const cliEntry = path.resolve(import.meta.dirname, "../dist/index.js");
    const result = await execFileAsync("node", [cliEntry, "--version"], {
      cwd: path.resolve(import.meta.dirname, ".."),
    });

    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?: \([0-9a-f]{8}(?:, dirty)?\))?$/);
  });

  // Test 7: Client non-2xx (409) -> returns { status: 409, data: errorBody }
  it("non-2xx response returns { status, data } without throwing", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.post("/api/conflict", {});

    expect(res.status).toBe(409);
    expect(res.data).toEqual({ error: "already exists" });
  });

  // Test 8: postText sends raw text body with correct Content-Type
  it("postText sends raw text body with text/yaml Content-Type", async () => {
    const client = new DaemonClient(baseUrl);
    const yaml = "schema_version: 1\nname: test\n";
    const res = await client.postText<{ contentType: string; body: string }>("/api/echo-raw", yaml);

    expect(res.status).toBe(200);
    expect(res.data.contentType).toBe("text/yaml");
    expect(res.data.body).toBe(yaml); // Raw text, NOT JSON-stringified
  });

  it("applies per-call header overrides case-insensitively", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.postText<{ contentType: string }>("/api/echo-raw", "data", "text/yaml", undefined,
      { headers: { "content-type": "text/plain" } });
    expect(res.data.contentType).toBe("text/plain");
  });

  // Test 9: getText returns raw text body for non-JSON content (YAML export)
  it("getText returns raw text body for text/yaml response", async () => {
    const client = new DaemonClient(baseUrl);
    const res = await client.getText("/api/rigs/r1/spec");

    expect(res.status).toBe(200);
    expect(res.data).toBe("schema_version: 1\nname: test-rig\n");
  });
});
