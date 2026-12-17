import fs from "node:fs";
import { createServer, get as httpGet } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { closeHttpServer, createDaemonShutdown, DAEMON_SHUTDOWN_TIMEOUT_MS, openHttpRequests, trackHttpServerResponses, type DaemonShutdownReceipt } from "../src/daemon-shutdown.js";
import { must } from "./helpers/must.js";

const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const p of dirs.splice(0)) fs.rmSync(p, { recursive: true, force: true }); });
function fixture(phases: [string, () => unknown][], timeoutMs?: number, openWork?: (phase: string) => string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-unit-")); dirs.push(dir);
  const receiptPath = path.join(dir, "result.json");
  const markClean = vi.fn(); const exit = vi.fn(); const log = vi.fn();
  const shutdown = createDaemonShutdown({ phases, markClean, exit, log, receiptPath, timeoutMs, ...(openWork ? { openWork } : {}) });
  return { shutdown, exit, markClean, log, receipt: (): DaemonShutdownReceipt => JSON.parse(fs.readFileSync(receiptPath, "utf8")) as DaemonShutdownReceipt };
}
it.each(["object", "array", "reason", "cached"])("closes active event streams with %s headers after a short grace period", async (headers) => {
  const server = createServer((_request, response) => {
    if (headers === "array") response.writeHead(200, ["Content-Type", "text/event-stream"]);
    else if (headers === "reason") response.writeHead(200, "OK", { "Content-Type": "text/event-stream" });
    else if (headers === "cached") { response.setHeader("Content-Type", "text/event-stream"); response.writeHead(200); }
    else response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: connected\n\n");
  });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");

  let responseClosed: Promise<unknown> | undefined;
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpGet(`http://127.0.0.1:${String(address.port)}/events`);
    request.once("error", reject);
    request.once("response", (response) => {
      response.on("error", () => { return; });
      response.resume();
      responseClosed = new Promise<void>((resolve) => response.once("close", resolve));
      resolve(response);
    });
  });

  await closeHttpServer(server, 20);
  await responseClosed;
  expect(response.complete).toBe(true);
  expect(server.listening).toBe(false);
});

it("ends an SSE response whose headers arrive after the shutdown grace period", async () => {
  let releaseHeaders!: () => void;
  let accepted!: () => void;
  const acceptedRequest: Promise<void> = new Promise((resolve) => { accepted = resolve; });
  const server = createServer((_request, response) => {
    releaseHeaders = () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("data: delayed\n\n");
    };
    accepted();
  });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const request = httpGet(`http://127.0.0.1:${String(address.port)}/events`);
  request.on("error", () => { return; });
  const responseDone: Promise<import("node:http").IncomingMessage> = new Promise((resolve) => request.once("response", (response) => {
    response.on("error", () => { return; }); response.resume(); response.once("end", () => { resolve(response); });
  }));
  await acceptedRequest;
  const f = fixture([["connections", () => closeHttpServer(server, 20)]], 500);
  try {
    f.shutdown("SIGTERM");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(f.markClean).not.toHaveBeenCalled();
    releaseHeaders();
    await vi.waitFor(() => { expect(f.exit).toHaveBeenCalledWith(0); });
    expect((await responseDone).complete).toBe(true);
    expect(f.receipt().outcome).toBe("clean");
  } finally { request.destroy(); server.closeAllConnections(); server.close(); }
});

it.each([false, true])("does not report clean shutdown before an ordinary request completes (budget expires: %s)", async (budgetExpires) => {
  let ordinaryResponse: import("node:http").ServerResponse | undefined;
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": request.url === "/events" ? "text/event-stream; charset=utf-8" : "text/plain" });
    response.write(request.url === "/events" ? "data: connected\n\n" : "pending");
    if (request.url !== "/events") ordinaryResponse = response;
  });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const openResponse = (route: string) => new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpGet(`http://127.0.0.1:${String(address.port)}${route}`);
    request.once("error", reject);
    request.once("response", response => { response.on("error", () => { return; }); response.resume(); resolve(response); });
  });
  const eventStream = await openResponse("/events");
  const ordinary = await openResponse("/write");
  const eventsClosed: Promise<void> = new Promise(resolve => eventStream.once("close", resolve));
  const ordinaryClosed: Promise<void> = new Promise(resolve => ordinary.once("close", resolve));
  const f = fixture([["connections", () => closeHttpServer(server, 20)]], budgetExpires ? 100 : undefined);
  try {
    f.shutdown("SIGTERM");
    await eventsClosed;
    expect(f.markClean).not.toHaveBeenCalled();
    expect(f.exit).not.toHaveBeenCalled();
    expect(ordinary.destroyed).toBe(false);
    if (budgetExpires) {
      await vi.waitFor(() => { expect(f.exit).toHaveBeenCalledWith(1); });
      expect(f.markClean).not.toHaveBeenCalled();
      expect(f.receipt()).toMatchObject({ outcome: "timed-out", phase: "connections" });
      return;
    }
    must(ordinaryResponse).end(" saved");
    await ordinaryClosed;
    await vi.waitFor(() => { expect(f.exit).toHaveBeenCalledWith(0); });
    expect(ordinary.complete).toBe(true);
    expect(f.markClean).toHaveBeenCalledOnce();
    expect(f.receipt().outcome).toBe("clean");
  } finally {
    ordinaryResponse?.end();
    server.closeAllConnections();
    server.close();
  }
});

it("writes clean lifecycle evidence only after every phase has drained", async () => {
  vi.useFakeTimers(); let release!: () => void;
  const f = fixture([["connections", () => new Promise<void>(r => { release = r; })], ["recorder", () => { return; }]]);
  f.shutdown("SIGTERM"); await Promise.resolve();
  expect(f.markClean).not.toHaveBeenCalled(); expect(f.exit).not.toHaveBeenCalled();
  release(); await vi.runAllTimersAsync();
  expect(f.markClean).toHaveBeenCalledOnce(); expect(f.exit).toHaveBeenCalledWith(0);
  expect(f.receipt()).toMatchObject({ outcome: "clean", phase: "complete", failures: [] });
});
it.each(["health-diagnosis", "watchdog", "wake-ladder", "connections", "recorder"])("bounds an unresolved %s phase from the first await", async (phase) => {
  vi.useFakeTimers(); const f = fixture([[phase, () => new Promise(() => { return; })]]);
  f.shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(DAEMON_SHUTDOWN_TIMEOUT_MS - 1);
  expect(f.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.exit).toHaveBeenCalledExactlyOnceWith(1); expect(f.markClean).not.toHaveBeenCalled();
  expect(f.receipt()).toMatchObject({ outcome: "timed-out", phase });
});
it.each([undefined, null, new Error("service failed")])("records even falsey rejections and still attempts subsequent drains: %s", async (error) => {
  vi.useFakeTimers(); const drain = vi.fn();
  const rejectWith = (reason: unknown): Promise<never> =>
    new Promise((_, reject) => { Reflect.apply(reject, undefined, [reason]); });
  const f = fixture([["watchdog", () => rejectWith(error)], ["recorder", drain]]);
  f.shutdown("SIGTERM"); await vi.runAllTimersAsync();
  expect(drain).toHaveBeenCalledOnce(); expect(f.exit).toHaveBeenCalledWith(1);
  expect(f.markClean).not.toHaveBeenCalled();
  expect(f.receipt()).toMatchObject({ outcome: "failed", phase: "watchdog" });
});
it("repeat signals and late completion cannot write conflicting cleanup or clean evidence", async () => {
  vi.useFakeTimers(); let release!: () => void;
  const late = vi.fn(); const first = vi.fn(() => new Promise<void>(r => { release = r; }));
  const f = fixture([["watchdog", first], ["recorder", late]]);
  f.shutdown("SIGTERM"); f.shutdown("SIGINT"); f.shutdown("SIGTERM");
  await vi.runAllTimersAsync(); release(); await Promise.resolve(); await Promise.resolve();
  expect(first).toHaveBeenCalledOnce(); expect(late).not.toHaveBeenCalled();
  expect(f.exit).toHaveBeenCalledExactlyOnceWith(1); expect(f.markClean).not.toHaveBeenCalled();
  expect(f.receipt().outcome).toBe("timed-out");
});
it("a lifecycle stop-write failure cannot yield a clean receipt", async () => {
  vi.useFakeTimers(); const f = fixture([]);
  f.markClean.mockImplementation(() => { throw new Error("DB write failed"); });
  f.shutdown("SIGTERM"); await vi.runAllTimersAsync();
  expect(f.exit).toHaveBeenCalledWith(1);
  expect(f.receipt()).toMatchObject({ outcome: "failed", phase: "lifecycle-stop" });
});

it("enforces the whole-shutdown deadline with no other referenced handles", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-process-")); dirs.push(dir);
  const receiptPath = path.join(dir, "receipt.json");
  const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/daemon-shutdown.ts")).href;
  const source = `
    import { createDaemonShutdown } from ${JSON.stringify(moduleUrl)};
    createDaemonShutdown({
      phases: [["health-diagnosis", () => new Promise(() => {})]], timeoutMs: 150,
      markClean: () => { throw new Error("must not mark clean"); },
      receiptPath: ${JSON.stringify(receiptPath)},
    })("SIGTERM");
  `;
  const result: { code?: number } = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", source], {
      // Hang guard only: the child exits by itself as soon as its 150 ms shutdown deadline fires, so a
      // quiet machine never waits on this. It must outlast tsx start-up under heavy host load (an
      // earlier 5 s kill reported the killed child as `code: null`, a false failure of the pin).
      timeout: 60_000,
      env: { PATH: process.env["PATH"], HOME: dir, OPENRIG_HOME: dir, OPENRIG_DB: path.join(dir, "unused.sqlite"),
        CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir, TMPDIR: dir, TSX_DISABLE_CACHE: "1" },
    }).then(() => ({}), (err: unknown) => (err as { code?: number }));
  expect(result.code).toBe(1);
  expect(JSON.parse(fs.readFileSync(receiptPath, "utf8"))).toMatchObject({ outcome: "timed-out", phase: "health-diagnosis" });
  expect(fs.readdirSync(dir).filter((entry) => entry.startsWith("tsx-")), "shutdown probe leaves the shared cache alone").toEqual([]);
}, 70_000);

// workspaces-wcwk: a release restart timed out in phase=connections on stu and Sparky, and the receipt could not say what was open.
it("wcwk: a shutdown that times out while a request is open names the request in its receipt (method and path, no query)", async () => {
  let held: import("node:http").ServerResponse | undefined;
  const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "text/plain" }); response.write("pending"); held = response; });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const ordinary = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpGet(`http://127.0.0.1:${String(address.port)}/api/slow/thing?token=secret-value`);
    request.once("error", reject);
    request.once("response", (response) => { response.on("error", () => { return; }); response.resume(); resolve(response); });
  });
  const f = fixture([["connections", () => closeHttpServer(server, 20)]], 150,
    (phase) => (phase === "connections" ? openHttpRequests(server) : []));
  try {
    f.shutdown("SIGTERM");
    await vi.waitFor(() => { expect(f.exit).toHaveBeenCalledWith(1); });
    const receipt = f.receipt();
    expect(receipt).toMatchObject({ outcome: "timed-out", phase: "connections" });
    const error = receipt.failures.map((x) => x.error).join("\n");
    expect(error).toMatch(/still open: GET \/api\/slow\/thing \(\d+(\.\d)? s\)/);
    expect(error).not.toContain("secret-value");
    expect(error).not.toContain("?");
  } finally { held?.end(); ordinary.destroy(); server.closeAllConnections(); server.close(); }
});

// wcwk N1 (verify-sec): a client may send an absolute-form request target; the receipt names its path only, never its userinfo.
it("wcwk N1: an open request with an absolute-form target and userinfo is named by its path only", async () => {
  let held: import("node:http").ServerResponse | undefined;
  const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "text/plain" }); response.write("pending"); held = response; });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const client = connect(address.port, "127.0.0.1");
  try {
    await once(client, "connect");
    client.write("GET http://user:SECRET@127.0.0.1/api/abs?token=x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await once(client, "data");
    const open = openHttpRequests(server);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatch(/^GET \/api\/abs \(\d+(\.\d)? s\)$/);
    expect(open.join("\n")).not.toContain("SECRET");
  } finally { held?.end(); client.destroy(); server.closeAllConnections(); server.close(); }
});

it("wcwk: a finished request is not listed as open, and a server with nothing open lists nothing", async () => {
  const server = createServer((_request, response) => { response.end("done"); });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  try {
    expect(openHttpRequests(server)).toEqual([]);
    await new Promise<void>((resolve, reject) => {
      const request = httpGet(`http://127.0.0.1:${String(address.port)}/api/quick`);
      request.once("error", reject);
      request.once("response", (response) => { response.resume(); response.once("end", () => { resolve(); }); });
    });
    expect(openHttpRequests(server)).toEqual([]);
  } finally { server.closeAllConnections(); server.close(); }
});

it("wcwk: the daemon passes its servers' open requests to the shutdown for the connections phase", () => {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const call = source.slice(source.indexOf("createDaemonShutdown({"));
  expect(call).toMatch(/openWork: \(phase\) => \(phase === "connections" \? servers\.flatMap\(\(srv\) => openHttpRequests\(srv\)\) : \[\]\)/);
});

it("wcwk: an open upgraded connection (the terminal WebSocket) is ended after the grace period, and the shutdown is clean", async () => {
  const server = createServer((_request, response) => { response.end("x"); });
  trackHttpServerResponses(server);
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => { sockets.handleUpgrade(request, socket, head, (ws) => { ws.send("attached"); }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const client = new WebSocket(`ws://127.0.0.1:${String(address.port)}/api/terminal/seat`);
  client.on("error", () => { return; });
  await once(client, "message");
  const clientClosed = once(client, "close");
  const f = fixture([["connections", () => closeHttpServer(server, 20)]], 1_000);
  try {
    f.shutdown("SIGTERM");
    await vi.waitFor(() => { expect(f.exit).toHaveBeenCalled(); }, { timeout: 2_000 });
    expect(f.receipt()).toMatchObject({ outcome: "clean", phase: "complete", failures: [] });
    expect(f.exit).toHaveBeenCalledWith(0);
    await clientClosed;
  } finally { client.terminate(); sockets.close(); server.closeAllConnections(); server.close(); }
});

it("wcwk: an open upgraded connection is listed as open until it closes", async () => {
  const server = createServer((_request, response) => { response.end("x"); });
  trackHttpServerResponses(server);
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => { sockets.handleUpgrade(request, socket, head, (ws) => { ws.send("attached"); }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const client = new WebSocket(`ws://127.0.0.1:${String(address.port)}/api/terminal/seat?token=secret-value`);
  client.on("error", () => { return; });
  await once(client, "message");
  try {
    expect(openHttpRequests(server)).toEqual([expect.stringMatching(/^upgrade GET \/api\/terminal\/seat \(\d+(\.\d)? s\)$/)]);
    const closed = once(client, "close");
    client.close();
    await closed;
    await vi.waitFor(() => { expect(openHttpRequests(server)).toEqual([]); });
  } finally { client.terminate(); sockets.close(); server.closeAllConnections(); server.close(); }
});

it("wcwk: an upgrade that arrives after the grace period is ended at once", async () => {
  let held: import("node:http").ServerResponse | undefined;
  const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "text/plain" }); response.write("pending"); held = response; });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const ordinary = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpGet(`http://127.0.0.1:${String(address.port)}/api/write`);
    request.once("error", reject);
    request.once("response", (response) => { response.on("error", () => { return; }); response.resume(); resolve(response); });
  });
  const closing = closeHttpServer(server, 20);
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    const destroy = vi.fn();
    const late = { destroy, once: () => late };
    server.emit("upgrade", { method: "GET", url: "/api/terminal/seat" }, late, Buffer.alloc(0));
    await vi.waitFor(() => { expect(destroy).toHaveBeenCalledOnce(); });
  } finally { held?.end(); ordinary.destroy(); server.closeAllConnections(); await closing; }
});
