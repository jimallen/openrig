import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, DaemonTimeoutError, remoteDaemonClient } from "../src/client.js";
import { NO_HOME_DAEMON_URL } from "../src/home-daemon-address.js";
import { proofCommand } from "../src/commands/proof.js";
import { parkedCommand } from "../src/commands/parked.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { must } from "./helpers/must.js";



describe("default client endpoint selection", () => {
  let root: string;
  let home: string;
  const servers: http.Server[] = [];
  const fallback = "http://configured.invalid:28123";
  const state = (port = 27451, extra = {}) => ({ pid: process.pid, port, host: "127.0.0.1", ...extra });
  const writeState = (value: unknown, target = home) => { fs.writeFileSync(path.join(target, "daemon.json"), JSON.stringify(value)); };
  const configure = (target = home) => { fs.writeFileSync(path.join(target, "config.json"), JSON.stringify({ daemon: { host: "configured.invalid", port: 28123 } })); };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "client-endpoint-"));
    home = path.join(root, "a");
    fs.mkdirSync(home);
    for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST", "RIGGED_HOST", "OPENRIG_PORT", "RIGGED_PORT", "RIGGED_HOME", "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME", "OPENRIG_TERMINAL_BEARER_TOKEN"]) vi.stubEnv(key, undefined);
    vi.stubEnv("OPENRIG_HOME", home);
    configure();
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(e => { if (e) reject(e); else resolve(); }));
    }
    vi.restoreAllMocks();
    resetFetchAllowlist();
    vi.unstubAllEnvs();
    process.exitCode = 0;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps synthetic URL userinfo out of connection errors", async () => {
    const client = new DaemonClient("http://alice:synthetic-secret@remote.invalid:7433", {
      fetchImpl: () => Promise.reject(new Error("network down")),
    });
    client.remoteTarget = true;
    const error = await client.get("/healthz").then(() => null, (reason: unknown) => reason as Error);
    expect(error?.message).toContain("remote.invalid:7433");
    expect(error?.message).not.toContain("alice");
    expect(error?.message).not.toContain("synthetic-secret");
  });

  it("keeps synthetic URL userinfo out of timeout errors", async () => {
    const client = new DaemonClient("http://alice:synthetic-secret@remote.invalid:7433", {
      timeoutMs: 20,
      fetchImpl: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { reject(new DOMException("request aborted", "AbortError")); }, { once: true });
      }),
    });
    client.remoteTarget = true;
    const error = await client.get("/healthz").then(() => null, (reason: unknown) => reason as Error);
    expect(error).toBeInstanceOf(DaemonTimeoutError);
    expect(error?.message).toContain("remote.invalid:7433");
    expect(error?.message).not.toContain("synthetic-secret");
  });

  it("uses the actual live-home endpoint ahead of configured startup defaults without rewriting either file", () => {
    writeState(state());
    const before = fs.readFileSync(path.join(home, "daemon.json"));
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27451");
    expect(fs.readFileSync(path.join(home, "daemon.json"))).toEqual(before);
    expect((JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")) as { daemon: { port: number } }).daemon.port).toBe(28123);
  });

  it("preserves explicit baseUrl, primary URL and legacy URL precedence over state", () => {
    writeState(state());
    vi.stubEnv("RIGGED_URL", "http://legacy.invalid:28001");
    expect(new DaemonClient().baseUrl).toBe("http://legacy.invalid:28001");
    vi.stubEnv("OPENRIG_URL", "http://explicit.invalid:28002");
    expect(new DaemonClient().baseUrl).toBe("http://explicit.invalid:28002");
    expect(new DaemonClient("http://argument.invalid:28003").baseUrl).toBe("http://argument.invalid:28003");
  });

  it("uses host/port config and its env overrides when no state exists", () => {
    expect(new DaemonClient().baseUrl).toBe(fallback);
    vi.stubEnv("OPENRIG_HOST", "env.invalid");
    vi.stubEnv("OPENRIG_PORT", "28004");
    expect(new DaemonClient().baseUrl).toBe("http://env.invalid:28004");
    vi.stubEnv("OPENRIG_HOST", undefined);
    vi.stubEnv("OPENRIG_PORT", undefined);
    vi.stubEnv("RIGGED_HOST", "legacy-config.invalid");
    vi.stubEnv("RIGGED_PORT", "28005");
    expect(new DaemonClient().baseUrl).toBe("http://legacy-config.invalid:28005");
  });

  // workspaces-o9o.181: this home is not the default ~/.openrig, so with neither state nor config it names no daemon. It used to
  // fall back to the built-in 127.0.0.1:7433, which on a seat's host is the live daemon.
  it("a non-default home with neither state nor config names no daemon: never the built-in 127.0.0.1:7433 (no network request)", () => {
    fs.unlinkSync(path.join(home, "config.json"));
    expect(new DaemonClient().baseUrl).toBe(NO_HOME_DAEMON_URL);
    expect(new DaemonClient().baseUrl).not.toContain("127.0.0.1:7433");
  });

  it("keeps a live endpoint when startup host/port configuration changes", () => {
    writeState(state());
    vi.stubEnv("OPENRIG_PORT", "28004");
    vi.stubEnv("OPENRIG_HOST", "future.invalid");
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27451");
  });

  it("keeps the recorded endpoint for a dead PID without rewriting state", () => {
    writeState(state());
    const before = fs.readFileSync(path.join(home, "daemon.json"));
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27451");
    expect(fs.readFileSync(path.join(home, "daemon.json"))).toEqual(before);
  });

  it("does not mistake a permission-denied liveness check for a dead endpoint", () => {
    writeState(state());
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27451");
  });

  it.each([null, [], {}, { pid: -1, port: 27451 }, { pid: "12", port: 27451 }, { pid: process.pid, port: "27451" }, { pid: process.pid, port: 0 }, { pid: process.pid, port: 65536 }, { pid: process.pid, port: 1.5 }, { pid: process.pid, port: 27451, host: 12 }])("falls back on unusable state shape: %j", value => {
    writeState(value);
    expect(new DaemonClient().baseUrl).toBe(fallback);
  });

  it("falls back on malformed JSON", () => {
    fs.writeFileSync(path.join(home, "daemon.json"), "{");
    expect(new DaemonClient().baseUrl).toBe(fallback);
  });

  it("supports old state without a host and honors a persisted custom host", () => {
    writeState({ pid: process.pid, port: 27451 });
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27451");
    writeState(state(27451, { host: "custom.invalid" }));
    expect(new DaemonClient().baseUrl).toBe("http://custom.invalid:27451");
  });

  it("resolves home per construction, accepts RIGGED_HOME, and never discovers a sibling", () => {
    writeState(state());
    const first = new DaemonClient();
    const other = path.join(root, "b");
    fs.mkdirSync(other);
    configure(other);
    vi.stubEnv("OPENRIG_HOME", other);
    expect(new DaemonClient().baseUrl).toBe(fallback);
    writeState(state(27452), other);
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27452");
    expect(first.baseUrl).toBe("http://127.0.0.1:27451");
    vi.stubEnv("OPENRIG_HOME", undefined);
    vi.stubEnv("RIGGED_HOME", home);
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:27451");
  });

  it("preserves remote destination and origin identity while local state exists", async () => {
    writeState(state());
    vi.stubEnv("OPENRIG_SESSION_NAME", "author@fixture");
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
    const client = remoteDaemonClient(url => new DaemonClient(url, { fetchImpl }), "http://remote.invalid:28006", "origin-fixture");
    await client.post("/api/proof/judge", { fixture: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = must(fetchImpl.mock.calls[0], "fetch call");
    expect(calledUrl).toBe("http://remote.invalid:28006/api/proof/judge");
    expect(new Headers(calledInit?.headers).get("X-OpenRig-Session")).toBe("author@fixture@origin-fixture");
  });

  it("routes actual proof reads, intercepted judgments and parked to each selected home's server", async () => {
    const received: { server: string; method: string; url: string; body: unknown; sender?: string | undefined }[] = [];
    const start = async (name: string, port: number) => {
      const server = http.createServer((req, res) => { void (async () => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of req) {
          if (chunk instanceof Uint8Array) chunks.push(chunk);
          else if (typeof chunk === "string") chunks.push(Buffer.from(chunk, "utf8"));
        }
        const text = Buffer.concat(chunks).toString("utf8");
        received.push({ server: name, method: must(req.method, "req.method"), url: must(req.url, "req.url"), body: text ? JSON.parse(text) : null, sender: req.headers["x-openrig-session"] as string | undefined });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(req.url?.startsWith("/api/proof?")
          ? { items: [{ id: "fixture-item", index: 1, text: "fixture", revision: "r1", judgment: null }] }
          : { ok: true, fixture: name }));
      })(); });
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
      servers.push(server);
      const actualPort = (server.address() as { port: number }).port;
      allowFetchTarget(`http://127.0.0.1:${String(actualPort)}`);
      return actualPort;
    };
    const a = await start("A", Number(process.env["F1_SERVER_A_PORT"] ?? 0));
    const b = await start("B", Number(process.env["F1_SERVER_B_PORT"] ?? 0));
    const other = path.join(root, "b"); fs.mkdirSync(other);
    writeState(state(a)); writeState(state(b), other);
    // Deliberately conflicting startup config exposes a wrong-home write on the old client.
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { host: "127.0.0.1", port: b } }));
    fs.writeFileSync(path.join(other, "config.json"), JSON.stringify({ daemon: { host: "127.0.0.1", port: a } }));
    vi.stubEnv("OPENRIG_SESSION_NAME", "author@fixture");
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const selected: string[] = [];
    for (const target of [home, other]) {
      vi.stubEnv("OPENRIG_HOME", target);
      selected.push(new DaemonClient().baseUrl);
      await proofCommand().parseAsync(["show", "fixture", "--json"], { from: "user" });
      await proofCommand().parseAsync(["judge", "fixture#1", "--verdict", "accept", "--reason", "routing fixture only", "--json"], { from: "user" });
      await parkedCommand().parseAsync(["author@fixture", "--json"], { from: "user" });
      expect(process.exitCode ?? 0).toBe(0);
    }
    process.stdout.write(`F1 routing receipt ${JSON.stringify({ endpoints: { A: a, B: b }, selected, received })}\n`);
    expect(selected).toEqual([`http://127.0.0.1:${String(a)}`, `http://127.0.0.1:${String(b)}`]);
    expect(received.map(r => [r.server, r.method, r.url])).toEqual(["A", "B"].flatMap(name => [
      [name, "GET", "/api/proof?scope=fixture"], [name, "GET", "/api/proof?scope=fixture"],
      [name, "POST", "/api/proof/judge"], [name, "GET", "/api/activity/parked?seat=author%40fixture"],
    ]));
    const postBodies = received.filter(r => r.method === "POST").map(r => r.body);
    expect(postBodies).toHaveLength(2);
    for (const postBody of postBodies) {
      expect(postBody).toMatchObject({ item: "fixture-item", expectedRevision: "r1", verdict: "accept" });
    }
    expect(received.every(r => r.sender === "author@fixture")).toBe(true);

    // S1: the recorded daemon stops while the configured other daemon remains up.
    const stopped = must(servers.shift(), "first server");
    stopped.closeAllConnections();
    await new Promise<void>((resolve, reject) => stopped.close(e => { if (e) reject(e); else resolve(); }));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    const staleClient = new DaemonClient();
    const count = received.length;
    const results = await Promise.allSettled([staleClient.get("/api/proof"), staleClient.post("/api/proof/judge", { fixture: "stale" })]);
    process.stdout.write(`F1 stale routing receipt ${JSON.stringify({ selected: staleClient.baseUrl, stoppedPort: a, otherPort: b, results: results.map(r => r.status === "rejected" ? { status: r.status, error: String(r.reason) } : r), extraRequests: received.slice(count) })}\n`);
    expect(staleClient.baseUrl).toBe(`http://127.0.0.1:${String(a)}`);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(String(result.reason)).toContain(`Cannot connect to the OpenRig daemon at http://127.0.0.1:${String(a)}`);
    }
    expect(received).toHaveLength(count); // no read or judgment reaches B
  });
});
